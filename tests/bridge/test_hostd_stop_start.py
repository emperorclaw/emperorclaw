"""emperor_hostd stop_agent / start_agent: validation, ownership, planning, inventory, redelivery."""
from __future__ import annotations

import asyncio
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parents[2]
BRIDGE_DIR = REPO / "integrations" / "hermes" / "emperor-claw" / "bridge"
for extra in (BRIDGE_DIR, Path(__file__).resolve().parent):
    if str(extra) not in sys.path:
        sys.path.insert(0, str(extra))

from emperor_hostd import commands  # noqa: E402
from emperor_hostd.commands import CommandRefused, Plan  # noqa: E402
from emperor_hostd.config import HostdConfig  # noqa: E402
from emperor_hostd.connection import DaemonContext, INVENTORY_AFTER, HostSession, _reconcile_worker, run_daemon  # noqa: E402
from emperor_hostd.inventory import build_hello, build_inventory  # noqa: E402
from emperor_hostd.protocol import Redactor  # noqa: E402
from emperor_hostd.runner import JobRunner, JobStore  # noqa: E402
from test_hostd import (AGENT, FakeHome, FakeTransport, HOST_TOKEN, InstantExecutor, JOB_A, JOB_B, WELCOME,  # noqa: E402
                        _ctx, _settle, write)
from emperor_hostd.connection import HostClosed  # noqa: E402

OTHER_AGENT = "44444444-4444-4444-8444-444444444444"


class ValidationTests(unittest.TestCase):
    def test_valid_arguments_are_normalized(self):
        self.assertEqual(commands.validate("stop_agent", {"profile": "viktor", "agentId": AGENT.upper()}),
                         {"profile": "viktor", "agentId": AGENT})
        self.assertEqual(commands.validate("start_agent", {"profile": "qa", "agentId": AGENT}),
                         {"profile": "qa", "agentId": AGENT})

    def test_unknown_and_extra_fields_are_refused(self):
        for command in ("stop_agent", "start_agent"):
            for bad in (
                {"profile": "viktor", "agentId": AGENT, "force": True},
                {"profile": "viktor", "agentId": AGENT, "target": "bridge"},
                {"profile": "viktor"},
                {"agentId": AGENT},
                {"profile": "../etc", "agentId": AGENT},
                {"profile": "a;rm", "agentId": AGENT},
                {"profile": "viktor", "agentId": "not-a-uuid"},
                {"profile": "viktor", "agentId": 42},
            ):
                with self.assertRaises(CommandRefused, msg=f"{command}: {bad!r}"):
                    commands.validate(command, bad)

    def test_the_daemon_advertises_and_runs_both_commands(self):
        for command in ("stop_agent", "start_agent"):
            self.assertIn(command, commands.ALL_COMMANDS)
            self.assertIn(command, commands.ENABLED_COMMANDS)
            self.assertIn(command, commands.PROCESS_COMMANDS)
            self.assertIn(command, INVENTORY_AFTER)
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            hello = build_hello(FakeHome(tmp).paths, [], fingerprint="f" * 64)
            self.assertEqual(hello["commands"], ["provision_agent", "refresh_inventory", "remove_agent", "restart_agent",
                                                 "start_agent", "stop_agent"])


class PlanTests(unittest.TestCase):
    def test_plan_runs_the_installer_stop_and_start_for_the_owned_profile(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            home = FakeHome(tmp)
            p = commands.plan(home.paths, "stop_agent", {"profile": "viktor", "agentId": AGENT})
            self.assertEqual(p.command, "stop_agent")
            self.assertEqual(p.argv, ["/bin/bash", str(home.paths.installer), "stop", "viktor"])
            self.assertEqual(p.units, ())
            self.assertEqual(p.summary, "stop profile viktor")
            p = commands.plan(home.paths, "start_agent", {"profile": "viktor", "agentId": AGENT})
            self.assertEqual(p.command, "start_agent")
            self.assertEqual(p.argv, ["/bin/bash", str(home.paths.installer), "start", "viktor"])
            self.assertEqual(p.summary, "start profile viktor")

    def test_ownership_is_proven_like_removal_and_refused_otherwise(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            home = FakeHome(tmp)
            # viktor's .env names AGENT; another agent id is refused.
            for command in ("stop_agent", "start_agent"):
                with self.assertRaises(CommandRefused) as ctx:
                    commands.plan(home.paths, command, {"profile": "viktor", "agentId": OTHER_AGENT})
                self.assertEqual(ctx.exception.code, "agent_mismatch")
                # qa has neither an agent id in its .env nor our marker: unprovable, refused.
                with self.assertRaises(CommandRefused) as ctx:
                    commands.plan(home.paths, command, {"profile": "qa", "agentId": AGENT})
                self.assertEqual(ctx.exception.code, "agent_mismatch")
                # An unknown profile cannot be proven either.
                with self.assertRaises(CommandRefused):
                    commands.plan(home.paths, command, {"profile": "ghost", "agentId": AGENT})

    def test_redelivery_plans_both_commands_with_the_stopped_record_in_place(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            home = FakeHome(tmp)
            write(home.paths.records_dir / "viktor.env", 'status="active"\ntopology="standalone"\nstopped="1"\n')
            self.assertEqual(commands.plan(home.paths, "stop_agent", {"profile": "viktor", "agentId": AGENT}).command, "stop_agent")
            self.assertEqual(commands.plan(home.paths, "start_agent", {"profile": "viktor", "agentId": AGENT}).command, "start_agent")
            # An explicit restart of a stopped profile refuses and names the local start command.
            with self.assertRaises(CommandRefused) as ctx:
                commands.plan(home.paths, "restart_agent", {"profile": "viktor"})
            self.assertEqual(ctx.exception.code, "profile_stopped")
            self.assertIn("emperor-hermes start viktor", str(ctx.exception))


def fake_units(active: dict[str, str], enabled: dict[str, str]):
    def run(argv):
        cmd = argv[2] if len(argv) > 2 else ""
        units = list(argv[3:])
        if cmd == "is-active":
            out = "\n".join(active.get(u, "inactive") for u in units)
            rc = 0 if units and all(active.get(u) == "active" for u in units) else 3
            return subprocess.CompletedProcess(list(argv), rc, out + ("\n" if out else ""), "")
        if cmd == "is-enabled":
            out = "\n".join(enabled.get(u, "disabled") for u in units)
            rc = 0 if units and all(enabled.get(u) == "enabled" for u in units) else 1
            return subprocess.CompletedProcess(list(argv), rc, out + ("\n" if out else ""), "")
        return subprocess.CompletedProcess(list(argv), 0, "", "")
    return run


class InventoryTests(unittest.TestCase):
    def test_a_stopped_profile_is_reported_as_stopped_not_missing_or_broken(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            home = FakeHome(tmp)
            write(home.paths.records_dir / "viktor.env", 'status="active"\ntopology="standalone"\nstopped="1"\nstop_complete="1"\n')
            run = fake_units(
                active={"emperor-hermes-gateway@viktor.service": "inactive", "emperor-hermes-bridge@viktor.service": "inactive",
                        "emperor-hermes-gateway-shared.service": "active", "emperor-hermes-bridge-shared.service": "active"},
                enabled={"emperor-hermes-gateway@viktor.service": "disabled", "emperor-hermes-bridge@viktor.service": "disabled",
                         "emperor-hermes-gateway-shared.service": "enabled", "emperor-hermes-bridge-shared.service": "enabled"})
            inv = build_inventory(home.paths, "https://emperor.example.com", Redactor([HOST_TOKEN]), run=run)
            by = {p["profile"]: p for p in inv["profiles"]}
            self.assertEqual(by["viktor"]["status"], "stopped")
            self.assertEqual(by["viktor"]["gateway"], "stopped")
            self.assertEqual(by["viktor"]["bridge"], "stopped")
            self.assertEqual(by["viktor"]["topology"], "standalone")
            self.assertEqual(by["qa"]["status"], "active")
            self.assertEqual(by["qa"]["gateway"], "active")

    def test_a_stopped_profile_without_stop_complete_is_unfinished_even_when_units_are_down(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            home = FakeHome(tmp)
            write(home.paths.records_dir / "viktor.env", 'status="active"\ntopology="standalone"\nstopped="1"\n')
            run = fake_units(
                active={"emperor-hermes-gateway@viktor.service": "inactive", "emperor-hermes-bridge@viktor.service": "inactive"},
                enabled={"emperor-hermes-gateway@viktor.service": "disabled", "emperor-hermes-bridge@viktor.service": "disabled"})
            inv = build_inventory(home.paths, "https://emperor.example.com", Redactor([HOST_TOKEN]), run=run)
            by = {p["profile"]: p for p in inv["profiles"]}
            self.assertEqual(by["viktor"]["gateway"], "stopped")
            self.assertEqual(by["viktor"]["status"], "stop_unfinished", "no verified stop yet")

    def test_a_stopped_record_with_running_units_reports_the_real_states_and_unfinished(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            home = FakeHome(tmp)
            write(home.paths.records_dir / "viktor.env", 'status="active"\ntopology="standalone"\nstopped="1"\nstop_complete="1"\n')
            run = fake_units(
                active={"emperor-hermes-gateway@viktor.service": "active", "emperor-hermes-bridge@viktor.service": "active",
                        "emperor-hermes-gateway@qa.service": "active", "emperor-hermes-bridge@qa.service": "active"},
                enabled={"emperor-hermes-gateway@viktor.service": "enabled", "emperor-hermes-bridge@viktor.service": "enabled",
                         "emperor-hermes-gateway@qa.service": "enabled", "emperor-hermes-bridge@qa.service": "enabled"})
            inv = build_inventory(home.paths, "https://emperor.example.com", Redactor([HOST_TOKEN]), run=run)
            by = {p["profile"]: p for p in inv["profiles"]}
            self.assertEqual(by["viktor"]["gateway"], "active")
            self.assertEqual(by["viktor"]["bridge"], "active")
            self.assertEqual(by["viktor"]["status"], "stop_unfinished", "real state does not match a completed stop")

    def test_a_stopped_shared_profile_reports_the_real_shared_unit_states(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            home = FakeHome(tmp)
            write(home.paths.records_dir / "qa.env", 'status="active"\ntopology="shared"\nstopped="1"\nstop_complete="1"\n')
            write(home.paths.host_env, 'EMPEROR_HERMES_PROFILES="bo"\n')
            run = fake_units(
                active={"emperor-hermes-gateway-shared.service": "active", "emperor-hermes-bridge-shared.service": "active",
                        "emperor-hermes-gateway@viktor.service": "active", "emperor-hermes-bridge@viktor.service": "active"},
                enabled={"emperor-hermes-gateway-shared.service": "enabled", "emperor-hermes-bridge-shared.service": "enabled"})
            inv = build_inventory(home.paths, "https://emperor.example.com", Redactor([HOST_TOKEN]), run=run)
            by = {p["profile"]: p for p in inv["profiles"]}
            self.assertEqual(by["qa"]["gateway"], "active")
            self.assertEqual(by["qa"]["bridge"], "active")
            self.assertEqual(by["qa"]["status"], "stopped", "out of the shared list and verified: deactivated")

    def test_a_shared_stop_that_left_the_name_in_the_list_or_is_incomplete_is_unfinished(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            home = FakeHome(tmp)
            write(home.paths.records_dir / "qa.env", 'status="active"\ntopology="shared"\nstopped="1"\nstop_complete="1"\n')
            write(home.paths.host_env, 'EMPEROR_HERMES_PROFILES="qa,bo"\n')
            run = fake_units(
                active={"emperor-hermes-gateway-shared.service": "active", "emperor-hermes-bridge-shared.service": "active"},
                enabled={"emperor-hermes-gateway-shared.service": "enabled", "emperor-hermes-bridge-shared.service": "enabled"})
            inv = build_inventory(home.paths, "https://emperor.example.com", Redactor([HOST_TOKEN]), run=run)
            by = {p["profile"]: p for p in inv["profiles"]}
            self.assertEqual(by["qa"]["status"], "stop_unfinished", "still in the shared list: the old gateway serves it")
            write(home.paths.host_env, 'EMPEROR_HERMES_PROFILES="bo"\n')
            write(home.paths.records_dir / "qa.env", 'status="active"\ntopology="shared"\nstopped="1"\n')
            inv = build_inventory(home.paths, "https://emperor.example.com", Redactor([HOST_TOKEN]), run=run)
            by = {p["profile"]: p for p in inv["profiles"]}
            self.assertEqual(by["qa"]["status"], "stop_unfinished", "out of the list but no verified stop_complete")


class ReconcileTests(unittest.TestCase):
    def test_reconcile_stops_only_unfinished_active_records_and_writes_nothing_back_itself(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            home = FakeHome(tmp)
            write(home.paths.records_dir / "viktor.env", 'status="active"\ntopology="standalone"\nstopped="1"\n')
            write(home.paths.records_dir / "bo.env", 'status="active"\ntopology="shared"\nstopped="1"\n')
            write(home.paths.records_dir / "done.env", 'status="active"\ntopology="shared"\nstopped="1"\nstop_complete="1"\n')
            write(home.paths.records_dir / "removed.env", 'status="removed"\ntopology="standalone"\nstopped="1"\n')
            calls = []
            def run(argv):
                calls.append(list(argv))
                profile = argv[-1]
                record = home.paths.records_dir / f"{profile}.env"
                write(record, record.read_text(encoding="utf-8") + 'stop_complete="1"\n')
                return subprocess.CompletedProcess(list(argv), 0, "", "")
            done = commands.reconcile_stopped(home.paths, run=run)
            self.assertEqual(done, ["bo", "viktor"])
            self.assertEqual(calls, [
                ["/bin/bash", str(home.paths.installer), "stop", "bo"],
                ["/bin/bash", str(home.paths.installer), "stop", "viktor"],
            ], "only unfinished stopped active profiles; completed, qa and removed are untouched")
            # Once the installer recorded stop_complete, later daemon starts do nothing.
            self.assertEqual(commands.reconcile_stopped(home.paths, run=run), [])
            self.assertEqual(len(calls), 2)

    def test_reconcile_retries_when_the_installer_lock_is_taken(self):
        with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
            home = FakeHome(tmp)
            write(home.paths.records_dir / "bo.env", 'status="active"\ntopology="shared"\nstopped="1"\n')
            calls, sleeps = [], []
            def run(argv):
                calls.append(list(argv))
                if len(calls) < 3:
                    return subprocess.CompletedProcess(list(argv), 1, "", "error: another emperor-hermes run is in progress (pid 9)\n")
                record = home.paths.records_dir / "bo.env"
                write(record, record.read_text(encoding="utf-8") + 'stop_complete="1"\n')
                return subprocess.CompletedProcess(list(argv), 0, "", "")
            done = commands.reconcile_stopped(home.paths, run=run, sleep=sleeps.append)
            self.assertEqual(done, ["bo"])
            self.assertEqual(len(calls), 3)
            self.assertEqual(sleeps, [commands.reconcile_backoff_delay(0), commands.reconcile_backoff_delay(1)])

    def test_daemon_start_runs_reconcile_once_in_the_background_without_blocking_the_connection(self):
        import threading
        release = threading.Event()
        async def scenario():
            with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
                home = FakeHome(tmp)
                calls = []
                started = threading.Event()
                connected = asyncio.Event()
                def reconcile():
                    calls.append("reconcile")
                    started.set()
                    release.wait(5)
                    return ["viktor"]
                async def refused(cfg):
                    connected.set()
                    raise ConnectionError("offline")
                async def no_sleep(_):
                    return None
                task = asyncio.create_task(run_daemon(_ctx(home, InstantExecutor(home.paths)), open_transport=refused,
                                                      sleep=no_sleep, max_sessions=1, reconcile=reconcile))
                await asyncio.wait_for(connected.wait(), 2)
                self.assertTrue(started.wait(2), "reconcile started in the background")
                release.set()
                return await task, calls
        code, calls = asyncio.run(scenario())
        self.assertEqual(code, 0)
        self.assertEqual(calls, ["reconcile"], "once when the daemon starts, not once per reconnect attempt")


    def _daemon_ctx(self, home: FakeHome, executor: InstantExecutor):
        cfg = HostdConfig("https://emperor.example.com", JOB_B, HOST_TOKEN)
        red = Redactor([HOST_TOKEN])
        runner = JobRunner(JobStore(home.paths.jobs_dir), executor, red)
        return DaemonContext(paths=home.paths, config=cfg, runner=runner, redactor=red,
                             hello=lambda jobs: build_hello(home.paths, jobs, fingerprint="f" * 64),
                             inventory=lambda: build_inventory(home.paths, cfg.origin, red, run=fake_units({}, {})),
                             poll_interval=0.01), runner

    def test_reconcile_goes_through_the_runner_and_retries_until_the_stop_completes(self):
        async def scenario():
            with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
                home = FakeHome(tmp)
                write(home.paths.records_dir / "bo.env", 'status="active"\ntopology="shared"\nstopped="1"\n')
                executor = InstantExecutor(home.paths)
                calls = []

                def start(unit, argv, log_path, exit_path, keep_pythonpath=False):
                    calls.append(list(argv))
                    Path(log_path).write_text("", encoding="utf-8")
                    if len(calls) == 1:
                        Path(exit_path).write_text("1\n", encoding="utf-8")  # installer lock held
                    else:
                        record = home.paths.records_dir / "bo.env"
                        write(record, record.read_text(encoding="utf-8") + 'stop_complete="1"\n')
                        Path(exit_path).write_text("0\n", encoding="utf-8")
                executor.start = start  # type: ignore[method-assign]
                ctx, runner = self._daemon_ctx(home, executor)
                sleeps = []

                async def no_sleep(delay):
                    sleeps.append(delay)
                    await asyncio.sleep(0.001)

                async def offline(cfg):
                    loop = asyncio.get_running_loop()
                    end = loop.time() + 5
                    while loop.time() < end:
                        record = (home.paths.records_dir / "bo.env").read_text(encoding="utf-8")
                        if "stop_complete" in record and len(calls) >= 2 and runner.active() is None:
                            raise ConnectionError("offline")
                        await asyncio.sleep(0.01)
                    raise AssertionError("reconcile did not retry and finish")
                code = await run_daemon(ctx, open_transport=offline, max_sessions=1, reconcile_sleep=no_sleep)
                record = (home.paths.records_dir / "bo.env").read_text(encoding="utf-8")
                jobs = runner.store.all()
                reportable = runner.store.reportable()
                return code, calls, sleeps, str(home.paths.installer), record, jobs, reportable
        code, calls, sleeps, installer, record, jobs, reportable = asyncio.run(scenario())
        self.assertEqual(code, 0)
        self.assertEqual(calls, [["/bin/bash", installer, "stop", "bo"]] * 2,
                         "each attempt is a runner job; the failed lock is retried, not dropped")
        # The worker sleeps what is left of the backoff, so a clock tick may already have passed.
        backoff = commands.reconcile_backoff_delay(0)
        self.assertGreater(max(sleeps), backoff / 2, "the failed stop backed off before retrying")
        self.assertLessEqual(max(sleeps), backoff, "the first retry uses the first backoff step")
        self.assertIn('stop_complete="1"', record)
        self.assertEqual(len(jobs), 2)
        self.assertTrue(all(job.get("internal") for job in jobs), "internal reconcile jobs are marked internal")
        self.assertEqual(reportable, [], "internal reconcile jobs are never advertised to Emperor")

    def test_reconcile_waits_for_the_job_slot_and_rechecks_each_record_before_stopping(self):
        async def scenario():
            with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
                home = FakeHome(tmp)
                write(home.paths.records_dir / "bo.env", 'status="active"\ntopology="shared"\nstopped="1"\n')
                write(home.paths.records_dir / "viktor.env", 'status="active"\ntopology="standalone"\nstopped="1"\n')
                executor = InstantExecutor(home.paths)
                stop_calls = []

                def start(unit, argv, log_path, exit_path, keep_pythonpath=False):
                    executor.started.append((unit, list(argv)))
                    Path(log_path).write_text("", encoding="utf-8")
                    if list(argv) == ["true"]:
                        return  # a host job that is still running (no exit file yet)
                    stop_calls.append(list(argv))
                    if list(argv)[-1] == "bo":
                        # A start of viktor lands while bo's stop is running: viktor must be skipped.
                        viktor = home.paths.records_dir / "viktor.env"
                        write(viktor, 'status="active"\ntopology="standalone"\n')
                    record = home.paths.records_dir / f"{list(argv)[-1]}.env"
                    write(record, record.read_text(encoding="utf-8") + 'stop_complete="1"\n')
                    Path(exit_path).write_text("0\n", encoding="utf-8")
                executor.start = start  # type: ignore[method-assign]
                ctx, runner = self._daemon_ctx(home, executor)
                host_job = runner.start(JOB_A, Plan("restart_agent", {"profile": "qa"}, ["true"], "host job"), 300)
                self.assertEqual(runner.active()["jobId"], JOB_A)

                async def no_sleep(_):
                    await asyncio.sleep(0.001)

                async def offline(cfg):
                    await asyncio.sleep(0.1)  # the job slot is busy: reconcile must not start a stop
                    assert stop_calls == [], f"reconcile overlapped the host job: {stop_calls}"
                    write(runner.store.path(JOB_A, "exit"), "0\n")
                    _, result, *_ = runner.poll(runner.store.load(JOB_A))
                    assert result and result["ok"], result
                    loop = asyncio.get_running_loop()
                    end = loop.time() + 5
                    while loop.time() < end:
                        if stop_calls and runner.active() is None:
                            await asyncio.sleep(0.05)  # give a second stop a chance to (wrongly) start
                            raise ConnectionError("offline")
                        await asyncio.sleep(0.01)
                    raise AssertionError("reconcile did not stop bo after the slot was free")
                code = await run_daemon(ctx, open_transport=offline, max_sessions=1, reconcile_sleep=no_sleep)
                viktor_record = (home.paths.records_dir / "viktor.env").read_text(encoding="utf-8")
                return code, stop_calls, viktor_record, str(home.paths.installer)
        code, stop_calls, viktor_record, installer = asyncio.run(scenario())
        self.assertEqual(code, 0)
        self.assertEqual(stop_calls, [["/bin/bash", installer, "stop", "bo"]],
                         "the host job finishes first, then only the still-wanted profile is stopped")
        self.assertNotIn("stop_complete", viktor_record, "a record whose stopped flag was cleared is skipped")


class ReconcileRaceTests(unittest.TestCase):
    def _daemon_ctx(self, home: FakeHome, executor: InstantExecutor):
        cfg = HostdConfig("https://emperor.example.com", JOB_B, HOST_TOKEN)
        red = Redactor([HOST_TOKEN])
        runner = JobRunner(JobStore(home.paths.jobs_dir), executor, red)
        return DaemonContext(paths=home.paths, config=cfg, runner=runner, redactor=red,
                             hello=lambda jobs: build_hello(home.paths, jobs, fingerprint="f" * 64),
                             inventory=lambda: build_inventory(home.paths, cfg.origin, red, run=fake_units({}, {})),
                             poll_interval=0.01), runner

    def _staying_executor(self, home: FakeHome, starts: list[list[str]]) -> InstantExecutor:
        executor = InstantExecutor(home.paths)
        executor.active = True  # the unit is alive until its exit file appears
        def start(unit, argv, log_path, exit_path, keep_pythonpath=False):
            starts.append(list(argv))
            executor.started.append((unit, list(argv)))
            Path(log_path).write_text("", encoding="utf-8")
        executor.start = start  # type: ignore[method-assign]
        return executor

    def test_a_job_refused_as_busy_during_reconcile_is_accepted_before_a_second_reconcile_stop_starts(self):
        async def scenario():
            with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
                home = FakeHome(tmp)
                write(home.paths.records_dir / "bo.env", 'status="active"\ntopology="shared"\nstopped="1"\n')
                starts: list[list[str]] = []
                executor = self._staying_executor(home, starts)
                ctx, runner = self._daemon_ctx(home, executor)
                t = FakeTransport([])
                session = HostSession(t, ctx)

                async def no_sleep(_):
                    await asyncio.sleep(0.001)

                worker = asyncio.create_task(_reconcile_worker(ctx, no_sleep))
                try:
                    loop = asyncio.get_running_loop()
                    end = loop.time() + 2
                    while not starts and loop.time() < end:
                        await asyncio.sleep(0.01)
                    self.assertEqual(len(starts), 1, "reconcile started its stop")
                    reconcile_job = runner.active()
                    self.assertTrue(reconcile_job and reconcile_job.get("internal"))
                    frame = {"type": "command", "jobId": JOB_A, "command": "restart_agent",
                             "args": {"profile": "viktor"}, "deadlineSec": 300}
                    await session.handle_command(frame)
                    self.assertEqual(t.of("ack")[-1].get("accepted"), False)
                    self.assertEqual(t.of("ack")[-1].get("reason"), "busy")
                    self.assertTrue(ctx.host_command_pending)
                    # The reconcile stop ends; the worker yields instead of starting another stop.
                    write(runner.store.path(reconcile_job["jobId"], "exit"), "0\n")
                    end = loop.time() + 2
                    while ctx.reconcile_running and loop.time() < end:
                        await asyncio.sleep(0.01)
                    await asyncio.sleep(0.05)
                    self.assertEqual(len(starts), 1, "the yield window keeps the slot free")
                    # The server re-sends the host command: now it is accepted.
                    await session.handle_command(frame)
                    self.assertEqual(t.of("ack")[-1].get("accepted"), True, "accepted on its next send")
                    self.assertFalse(ctx.host_command_pending)
                    self.assertEqual(runner.active()["jobId"], JOB_A)
                    await asyncio.sleep(0.05)
                    self.assertEqual(len(starts), 2, "no second reconcile stop starts beside the host job")
                    self.assertIn("restart", starts[1])
                    self.assertTrue(any("viktor" in arg for arg in starts[1]))
                finally:
                    worker.cancel()
                    await asyncio.gather(worker, return_exceptions=True)
        asyncio.run(scenario())

    def test_a_host_job_arriving_while_the_worker_scans_pending_profiles_never_runs_beside_a_reconcile_stop(self):
        import threading
        async def scenario():
            with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
                home = FakeHome(tmp)
                write(home.paths.records_dir / "bo.env", 'status="active"\ntopology="shared"\nstopped="1"\n')
                starts: list[list[str]] = []
                executor = self._staying_executor(home, starts)
                ctx, runner = self._daemon_ctx(home, executor)
                t = FakeTransport([])
                session = HostSession(t, ctx)
                original_pending = commands.pending_stop_profiles
                scan_started = threading.Event()
                release_scan = threading.Event()
                def slow_pending(paths):
                    scan_started.set()
                    release_scan.wait(5)
                    return original_pending(paths)
                commands.pending_stop_profiles = slow_pending

                async def no_sleep(_):
                    await asyncio.sleep(0.001)

                worker = asyncio.create_task(_reconcile_worker(ctx, no_sleep))
                try:
                    loop = asyncio.get_running_loop()
                    end = loop.time() + 2
                    while not scan_started.is_set() and loop.time() < end:
                        await asyncio.sleep(0.01)
                    self.assertTrue(scan_started.is_set(), "the worker reached the pending scan")
                    frame = {"type": "command", "jobId": JOB_A, "command": "restart_agent",
                             "args": {"profile": "viktor"}, "deadlineSec": 300}
                    await session.handle_command(frame)
                    self.assertEqual(t.of("ack")[-1].get("accepted"), True, "the host job starts while the worker scans")
                    self.assertEqual(runner.active()["jobId"], JOB_A)
                    release_scan.set()
                    await asyncio.sleep(0.05)
                    self.assertEqual(len(starts), 1, "the worker does not start a reconcile stop beside the host job")
                    self.assertTrue(any("viktor" in arg for arg in starts[0]))
                    write(runner.store.path(JOB_A, "exit"), "0\n")
                    runner.poll(runner.store.load(JOB_A))
                    end = loop.time() + 2
                    while len(starts) < 2 and loop.time() < end:
                        await asyncio.sleep(0.01)
                    self.assertEqual(len(starts), 2, "the reconcile stop runs after the host job ended")
                    self.assertIn("bo", starts[1])
                finally:
                    commands.pending_stop_profiles = original_pending
                    worker.cancel()
                    await asyncio.gather(worker, return_exceptions=True)
        asyncio.run(scenario())


class SessionTests(unittest.TestCase):
    def test_stop_and_start_run_once_and_a_redelivered_job_replays_its_result(self):
        async def scenario():
            with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as tmp:
                home = FakeHome(tmp)
                execu = InstantExecutor(home.paths, "ok\n")
                t = FakeTransport([WELCOME])
                task = asyncio.create_task(HostSession(t, _ctx(home, execu)).run())
                await _settle(t, lambda: len(t.of("inventory")) >= 1)
                stop = {"type": "command", "jobId": JOB_A, "command": "stop_agent",
                        "args": {"profile": "viktor", "agentId": AGENT}, "deadlineSec": 300}
                t.incoming.put_nowait(stop)
                await _settle(t, lambda: len(t.of("result")) >= 1)
                t.incoming.put_nowait(dict(stop))  # a redelivery of the same job
                await _settle(t, lambda: len(t.of("result")) >= 2)
                t.incoming.put_nowait({"type": "command", "jobId": JOB_B, "command": "start_agent",
                                       "args": {"profile": "viktor", "agentId": AGENT}, "deadlineSec": 300})
                await _settle(t, lambda: len(t.of("result")) >= 3 and len(t.of("inventory")) >= 3)
                t.incoming.put_nowait(HostClosed(1006))
                code = await task
                return t, execu, code, str(home.paths.installer)

        t, execu, code, installer = asyncio.run(scenario())
        self.assertEqual(code, 1006)
        self.assertEqual([a["accepted"] for a in t.of("ack")], [True, True, True])
        results = t.of("result")
        self.assertTrue(all(r["ok"] for r in results), results)
        self.assertEqual(results[0], results[1], "the redelivered job replays the stored result")
        self.assertEqual(results[0]["summary"], "stop profile viktor: done")
        self.assertEqual(results[2]["summary"], "start profile viktor: done")
        self.assertEqual([s[1] for s in execu.started], [
            ["/bin/bash", installer, "stop", "viktor"],
            ["/bin/bash", installer, "start", "viktor"],
        ], "a known jobId never runs twice; the next job runs the start command")
        self.assertEqual(len(t.of("inventory")), 3, "a fresh inventory follows both stop_agent and start_agent")
        wire = json.dumps(t.sent)
        self.assertNotIn(HOST_TOKEN, wire)


if __name__ == "__main__":
    unittest.main()
