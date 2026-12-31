"""The socket to Emperor: hello/welcome, inventory, heartbeats, jobs, and reconnects.

When the daemon gives up for good (exit 78: systemd does not restart it, RestartPreventExitStatus):
- Emperor closed an UPGRADED socket with 4401: it revoked this host. Nothing else is permanent.
- The handshake answers HTTP 401 without a break for 30 minutes (a token Emperor no longer knows).
  Until then it retries slowly (up to 5 minutes apart) and logs loudly: a proxy or a database
  hiccup must not take a host offline for good.

Everything else retries: HTTP 403/5xx and network errors with backoff (1-60 s, jitter); 4403 (the
fingerprint does not match the paired machine) slowly; 4409 (a newer connection of this host
replaced this one) after a minute, and after 3 replacements in 10 minutes (two daemons share the
token) after 15 minutes. An unexpected error in a session is logged and retried, never fatal.
"""
from __future__ import annotations

import asyncio
import dataclasses
import logging
import random
import re
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Optional, Protocol

from . import commands
from .commands import CommandRefused
from .config import HostdConfig, HostPaths
from .inventory import build_hello, build_inventory, heartbeat
from .protocol import (CLOSE_FINGERPRINT, CLOSE_RATE_LIMITED, CLOSE_REPLACED, CLOSE_REVOKED, EXIT_REVOKED, Redactor, Welcome, ack,
                       decode, encode)
from .runner import JobRunner
from .version import USER_AGENT

log = logging.getLogger("emperor_hostd")

UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", re.I)
WELCOME_TIMEOUT_SEC = 20
REPLACED_WAIT_SEC = 60
#: Three replacements within this window mean another daemon uses the same token.
DUPLICATE_WINDOW_SEC = 10 * 60
DUPLICATE_WAIT_SEC = 15 * 60
BACKOFF_MIN_SEC = 1.0
BACKOFF_MAX_SEC = 60.0
#: Slow retries: a handshake 401 or a 4403 fingerprint mismatch (at most this far apart).
SLOW_BACKOFF_MAX_SEC = 300.0
#: A handshake 401 that persists this long ends the daemon (exit 78).
UNAUTHORIZED_GIVE_UP_SEC = 30 * 60
#: Jobs after which a fresh inventory is sent (a profile was added or removed, or stopped/started).
INVENTORY_AFTER = frozenset({"provision_agent", "remove_agent", "stop_agent", "start_agent"})
#: Pause between progress frames: at most ~14 frames/s, well inside the server's 20/s (burst 100) budget,
#: together with runner.MAX_FRAMES_PER_POLL = 50 per poll.
PROGRESS_PACE_SEC = 0.07
#: Poll gap of the startup reconcile worker while it waits for the job slot or a job to end.
RECONCILE_POLL_SEC = 0.5
#: After a host command was refused busy during reconcile, the worker yields this long before the next stop.
RECONCILE_YIELD_SEC = 45.0


class HostClosed(Exception):
    """The socket closed (or the handshake was refused); ``code`` is the websocket close code."""

    def __init__(self, code: int, reason: str = "") -> None:
        super().__init__(f"closed {code} {reason}".strip())
        self.code = code
        self.reason = reason


class HandshakeRefused(Exception):
    """The upgrade was answered with an HTTP status instead of a socket."""

    def __init__(self, status: int) -> None:
        super().__init__(f"handshake refused (HTTP {status})")
        self.status = status


class Transport(Protocol):
    async def send(self, text: str) -> None: ...
    async def recv(self) -> str: ...
    async def close(self, code: int = 1000, reason: str = "") -> None: ...


def backoff_delay(attempt: int, rng: Callable[[], float] = random.random) -> float:
    """Exponential backoff with jitter: 1, 2, 4 ... capped at 60 s, each scaled by 0.5-1.0, never below 1 s."""
    base = min(BACKOFF_MAX_SEC, BACKOFF_MIN_SEC * (2 ** max(0, attempt)))
    return max(BACKOFF_MIN_SEC, min(BACKOFF_MAX_SEC, base * (0.5 + 0.5 * rng())))


def slow_backoff_delay(attempt: int, rng: Callable[[], float] = random.random) -> float:
    """15, 30, 60 ... capped at 5 minutes, jittered: for refusals that a retry storm cannot fix."""
    base = min(SLOW_BACKOFF_MAX_SEC, 15.0 * (2 ** max(0, attempt)))
    return max(BACKOFF_MIN_SEC, base * (0.75 + 0.25 * rng()))


class WebsocketTransport:
    """websockets (asyncio client, >= 13; the Hermes venv ships 15.0.1)."""

    def __init__(self, ws: Any) -> None:
        self.ws = ws

    async def send(self, text: str) -> None:
        from websockets.exceptions import ConnectionClosed
        try:
            await self.ws.send(text)
        except ConnectionClosed as exc:
            raise _closed(exc) from exc

    async def recv(self) -> str:
        from websockets.exceptions import ConnectionClosed
        try:
            data = await self.ws.recv()
        except ConnectionClosed as exc:
            raise _closed(exc) from exc
        return data.decode("utf-8", "replace") if isinstance(data, bytes) else data

    async def close(self, code: int = 1000, reason: str = "") -> None:
        try:
            await self.ws.close(code, reason)
        except Exception:  # noqa: BLE001 - already closed
            pass


def _closed(exc: Any) -> HostClosed:
    rcvd = getattr(exc, "rcvd", None)
    code = getattr(rcvd, "code", None) or getattr(exc, "code", None) or 1006
    reason = getattr(rcvd, "reason", "") or ""
    return HostClosed(int(code), str(reason))


async def open_websocket(config: HostdConfig) -> Transport:
    """Connect with the host token in the Authorization header (never in the URL)."""
    from websockets.asyncio.client import connect
    from websockets.exceptions import InvalidStatus
    try:
        ws = await connect(config.socket_url, additional_headers={"Authorization": f"Bearer {config.host_token}"},
                           user_agent_header=USER_AGENT, max_size=1024 * 1024, open_timeout=20,
                           ping_interval=25, ping_timeout=20)
    except InvalidStatus as exc:
        raise HandshakeRefused(int(getattr(getattr(exc, "response", None), "status_code", 0) or 0)) from exc
    return WebsocketTransport(ws)


@dataclass
class DaemonContext:
    paths: HostPaths
    config: HostdConfig
    runner: JobRunner
    redactor: Redactor
    hello: Callable[[list[dict[str, Any]]], dict[str, Any]] = field(default=None)  # type: ignore[assignment]
    inventory: Callable[[], dict[str, Any]] = field(default=None)  # type: ignore[assignment]
    poll_interval: float = 1.0
    #: True while the startup reconcile owns the single job slot (host commands answer busy).
    reconcile_running: bool = False
    #: A host command answered busy during reconcile: the worker yields before its next stop.
    host_command_pending: bool = False
    #: Created on the running loop: checks and starts of both paths are atomic.
    _job_lock: Optional[asyncio.Lock] = field(default=None, init=False, repr=False)

    def __post_init__(self) -> None:
        if self.hello is None:
            self.hello = lambda jobs: build_hello(self.paths, jobs)
        if self.inventory is None:
            self.inventory = lambda: build_inventory(self.paths, self.config.origin, self.redactor)

    def job_lock(self) -> asyncio.Lock:
        if self._job_lock is None:
            self._job_lock = asyncio.Lock()
        return self._job_lock


class _Stop(Exception):
    pass


class HostSession:
    """One connected socket: everything from hello until it closes."""

    def __init__(self, transport: Transport, ctx: DaemonContext) -> None:
        self.t = transport
        self.ctx = ctx
        self.welcome: Optional[Welcome] = None
        self.exit_code: Optional[int] = None
        self._send_lock = asyncio.Lock()

    async def send(self, frame: dict[str, Any]) -> None:
        async with self._send_lock:
            await self.t.send(encode(frame, self.ctx.redactor))

    async def send_inventory(self) -> None:
        frame = await asyncio.to_thread(self.ctx.inventory)
        await self.send(frame)

    async def run(self) -> int:
        """Run until the socket closes; returns the close code."""
        try:
            await self.send(self.ctx.hello(self.ctx.runner.store.reportable()))
            raw = await asyncio.wait_for(self.t.recv(), WELCOME_TIMEOUT_SEC)
            frame = decode(raw)
            if not frame or frame.get("type") != "welcome":
                await self.t.close(4400, "expected welcome")
                return 4400
            self.welcome = Welcome.parse(frame)
            if self.welcome.upgrade_required:
                log.warning("Emperor requires a newer host protocol: update this host (emperor-hermes update)")
            log.info("connected to %s as host %s (server %s)", self.ctx.config.origin, self.welcome.host_id, self.welcome.server_version)
            await self.send_inventory()
            for job in self.ctx.runner.store.running():
                for line in self.ctx.runner.recent_lines(job):
                    await self.send(line)
            tasks = [asyncio.create_task(c) for c in (self._reader(), self._heartbeats(), self._inventories(), self._monitor())]
            try:
                done, _ = await asyncio.wait(tasks, return_when=asyncio.FIRST_EXCEPTION)
                for task in done:
                    exc = task.exception()
                    if exc:
                        raise exc
                return 1000
            finally:
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
        except HostClosed as exc:
            return exc.code
        except _Stop:
            return 1000
        except asyncio.TimeoutError:
            await self.t.close(4400, "no welcome")
            return 4400

    async def _reader(self) -> None:
        while True:
            frame = decode(await self.t.recv())
            if not frame:
                continue
            kind = frame.get("type")
            if kind == "command":
                await self.handle_command(frame)
            elif kind == "inventory_request":
                await self.send_inventory()

    async def _heartbeats(self) -> None:
        assert self.welcome
        while True:
            await asyncio.sleep(self.welcome.heartbeat_sec)
            active = self.ctx.runner.active()
            if active and active.get("internal"):
                active = None
            await self.send(heartbeat(active["jobId"] if active else None))

    async def _inventories(self) -> None:
        assert self.welcome
        while True:
            await asyncio.sleep(self.welcome.inventory_sec)
            await self.send_inventory()
            await asyncio.to_thread(self.ctx.runner.store.prune)

    async def _monitor(self) -> None:
        while True:
            await asyncio.sleep(self.ctx.poll_interval)
            job = self.ctx.runner.active()
            if not job or job.get("internal"):
                continue
            frames, result, offset, seq = await asyncio.to_thread(self.ctx.runner.poll, job)
            for index, frame in enumerate(frames):
                if index:
                    await asyncio.sleep(PROGRESS_PACE_SEC)
                await self.send(frame)
            # Only now is the position remembered: frames lost to a failed send are read again.
            if not result:
                await asyncio.to_thread(self.ctx.runner.commit, job, offset, seq, frames)
            if result:
                await self.send(result)
                log.info("job %s finished: %s", job["jobId"], result.get("summary"))
                if job.get("command") == "remove_agent" and result.get("ok") and isinstance((job.get("args") or {}).get("profile"), str):
                    commands.drop_marker(self.ctx.paths, job["args"]["profile"])
                if job.get("command") in INVENTORY_AFTER:
                    # A profile came or went: Emperor sees it (and adopts or releases the agent) now.
                    await self.send_inventory()

    async def handle_command(self, frame: dict[str, Any]) -> None:
        job_id = str(frame.get("jobId", ""))
        if not UUID_RE.match(job_id):
            return
        job_id = job_id.lower()
        runner = self.ctx.runner
        known = runner.store.load(job_id)
        if known:
            # Never run a job twice: acknowledge it and replay what it did. A job whose file is
            # unreadable is reported as failed, never run again.
            await self.send(ack(job_id, True))
            if known.get("state") in ("done", "corrupt"):
                await self.send(runner.result_frame(known))
            if known.get("state") == "corrupt" and not known.get("retired"):
                # Reported: stop listing it in hello (a tombstone still keeps it from ever running).
                await asyncio.to_thread(runner.store.retire_corrupt, job_id)
            return
        if self.welcome and self.welcome.upgrade_required:
            await self.send(ack(job_id, False, "upgrade_required"))
            return
        async with self.ctx.job_lock():
            if runner.active() or self.ctx.reconcile_running:
                if self.ctx.reconcile_running:
                    self.ctx.host_command_pending = True
                busy = True
            else:
                busy = False
        if busy:
            await self.send(ack(job_id, False, "busy"))
            return
        command = str(frame.get("command", ""))
        raw_args = frame.get("args")
        if isinstance(raw_args, dict) and isinstance(raw_args.get("apiToken"), str):
            # A token minted for this job: never in a frame, a log line or a result, whatever happens next.
            self.ctx.redactor.add([raw_args["apiToken"]])
        try:
            plan = commands.plan(self.ctx.paths, command, raw_args)
        except CommandRefused as exc:
            log.warning("refused job %s (%s): %s", job_id, command[:40], exc)
            await self.send(ack(job_id, False, str(exc)[:200]))
            return
        try:
            deadline = max(10, min(3600, int(frame.get("deadlineSec", 300))))
        except (TypeError, ValueError):
            deadline = 300
        log.info("job %s: %s", job_id, plan.summary)
        inline = plan.argv is None
        job: Optional[dict[str, Any]] = None
        async with self.ctx.job_lock():
            # Re-check under the lock: the reconcile worker may have taken the slot meanwhile.
            if runner.active() or self.ctx.reconcile_running:
                if self.ctx.reconcile_running:
                    self.ctx.host_command_pending = True
                busy = True
            else:
                busy = False
                self.ctx.host_command_pending = False
                if inline:
                    ok = True
                    if plan.discard_profile:
                        # A profile a setup made but the installer never recorded: removed here, in-process.
                        try:
                            done = await asyncio.to_thread(commands.discard_profile, self.ctx.paths, plan.discard_profile, bool(plan.args.get("purge", True)))
                            plan = dataclasses.replace(plan, summary=f"{plan.summary}: {done}")
                        except OSError as exc:
                            ok = False
                            plan = dataclasses.replace(plan, summary=f"{plan.summary}: failed ({type(exc).__name__})")
                    job = runner.finish_inline(job_id, plan, ok=ok)
                else:
                    job = await asyncio.to_thread(runner.start, job_id, plan, deadline)
        if busy:
            await self.send(ack(job_id, False, "busy"))
            return
        if inline:
            await self.send(ack(job_id, True))
            if plan.command == "refresh_inventory" or plan.command in INVENTORY_AFTER:
                await self.send_inventory()
            await self.send(runner.result_frame(job))
            return
        await self.send(ack(job_id, True))
        if job is not None and job.get("state") == "done":
            await self.send(runner.result_frame(job))


async def _follow_internal_job(ctx: DaemonContext, job: dict[str, Any],
                               sleep: Callable[[float], Awaitable[None]]) -> tuple[bool, str]:
    """Follow one daemon internal job to its result without sending frames to Emperor."""
    if job.get("state") == "done":
        result = job.get("result") or {}
        return bool(result.get("ok")), str(result.get("summary") or "")
    while True:
        await sleep(RECONCILE_POLL_SEC)
        frames, result, offset, seq = await asyncio.to_thread(ctx.runner.poll, job)
        if result is None:
            await asyncio.to_thread(ctx.runner.commit, job, offset, seq, frames)
            continue
        return bool(result.get("ok")), str(result.get("summary") or "")


def _record_reconcile_outcome(profile: str, ok: bool, summary: str,
                              attempts: dict[str, int], retry_at: dict[str, float]) -> None:
    if ok:
        attempts.pop(profile, None)
        retry_at.pop(profile, None)
        log.info("startup reconcile: finished stopping %s", profile)
        return
    attempt = attempts.get(profile, 0)
    attempts[profile] = attempt + 1
    delay = commands.reconcile_backoff_delay(attempt)
    retry_at[profile] = time.monotonic() + delay
    log.warning("startup reconcile: could not finish stopping %s (%s); retrying in %.0f s",
                profile, summary or "failed", delay)


async def _reconcile_worker(ctx: DaemonContext, sleep: Callable[[float], Awaitable[None]]) -> None:
    """Finish unfinished stops through the daemon's single job slot, retrying until done/unwanted.

    It never runs beside a host job (it waits until the runner has no active job and holds
    ``ctx.reconcile_running`` while its stop job occupies the slot) and the connection is never
    delayed by it. A profile whose stop fails stays pending with an exponential backoff until a
    stop completes or its record no longer asks for a stop (a start cleared ``stopped``).
    """
    attempts: dict[str, int] = {}
    retry_at: dict[str, float] = {}
    yield_deadline: Optional[float] = None
    while True:
        try:
            active = ctx.runner.active()
            if active is not None:
                # Adopt an internal job left running by a previous daemon process, or just wait.
                if active.get("internal") and not ctx.reconcile_running:
                    profile = str((active.get("args") or {}).get("profile") or "")
                    adopted = False
                    async with ctx.job_lock():
                        current = ctx.runner.active()
                        if (current is not None and current.get("jobId") == active.get("jobId")
                                and current.get("internal") and not ctx.reconcile_running):
                            ctx.reconcile_running = True
                            adopted = True
                    if adopted:
                        try:
                            ok, summary = await _follow_internal_job(ctx, active, sleep)
                        finally:
                            ctx.reconcile_running = False
                        if profile:
                            _record_reconcile_outcome(profile, ok, summary, attempts, retry_at)
                        if ctx.host_command_pending:
                            yield_deadline = time.monotonic() + RECONCILE_YIELD_SEC
                        continue
                await sleep(RECONCILE_POLL_SEC)
                continue
            if yield_deadline is not None:
                # A host command was refused busy during the last attempt: give the server's next send the slot.
                if not ctx.host_command_pending or time.monotonic() >= yield_deadline:
                    yield_deadline = None
                    ctx.host_command_pending = False
                else:
                    await sleep(RECONCILE_POLL_SEC)
                    continue
            pending = await asyncio.to_thread(commands.pending_stop_profiles, ctx.paths)
            for name in list(retry_at):
                if name not in pending:
                    retry_at.pop(name, None)
                    attempts.pop(name, None)
            if not pending:
                attempts.clear()
                retry_at.clear()
                await sleep(RECONCILE_POLL_SEC)
                continue
            now = time.monotonic()
            ready = [p for p in pending if retry_at.get(p, 0.0) <= now]
            if not ready:
                wait = min(retry_at.get(p, now) for p in pending) - now
                await sleep(max(RECONCILE_POLL_SEC, min(wait, commands.RECONCILE_BACKOFF_MAX_SEC)))
                continue
            profile = ready[0]
            ok = False
            summary = ""
            started_job: Optional[dict[str, Any]] = None
            async with ctx.job_lock():
                # Re-check under the lock: a host job may have arrived during the pending scan.
                if ctx.runner.active() is not None or ctx.reconcile_running:
                    started_job = None
                else:
                    ctx.reconcile_running = True
                    try:
                        plan = commands.reconcile_stop_plan(ctx.paths, profile)
                        if plan is not None:
                            job_id = str(uuid.uuid4())
                            started_job = await asyncio.to_thread(ctx.runner.start, job_id, plan, commands.RECONCILE_JOB_DEADLINE_SEC)
                            log.info("startup reconcile: queued stop of %s (job %s)", profile, job_id)
                        else:
                            attempts.pop(profile, None)
                            retry_at.pop(profile, None)
                    except BaseException:
                        ctx.reconcile_running = False
                        raise
                    if started_job is None:
                        ctx.reconcile_running = False
            if started_job is None:
                continue
            try:
                ok, summary = await _follow_internal_job(ctx, started_job, sleep)
            finally:
                ctx.reconcile_running = False
            if ctx.host_command_pending:
                yield_deadline = time.monotonic() + RECONCILE_YIELD_SEC
            _record_reconcile_outcome(profile, ok, summary, attempts, retry_at)
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001 - a reconcile problem must not keep the daemon down
            log.warning("startup reconcile failed: %s", exc)
            await sleep(RECONCILE_POLL_SEC)


async def run_daemon(ctx: DaemonContext,
                     open_transport: Callable[[HostdConfig], Awaitable[Transport]] = open_websocket,
                     sleep: Callable[[float], Awaitable[None]] = asyncio.sleep,
                     rng: Callable[[], float] = random.random,
                     max_sessions: Optional[int] = None,
                     clock: Callable[[], float] = time.monotonic,
                     reconcile: Optional[Callable[[], list[str]]] = None,
                     reconcile_sleep: Optional[Callable[[float], Awaitable[None]]] = None) -> int:
    """Connect, run, reconnect. Returns the process exit code (78 only when Emperor revoked the host)."""
    reconcile_sleeper = reconcile_sleep or asyncio.sleep
    if reconcile is not None:
        async def _run_reconcile() -> None:
            try:
                reconciled = await asyncio.to_thread(reconcile)
                if reconciled:
                    log.info("startup reconcile: finished stopping %s", ", ".join(reconciled))
            except Exception as exc:  # noqa: BLE001 - a reconcile problem must not keep the daemon down
                log.warning("startup reconcile failed: %s", exc)
        reconcile_task = asyncio.create_task(_run_reconcile())
    else:
        reconcile_task = asyncio.create_task(_reconcile_worker(ctx, reconcile_sleeper))

    # Finish unfinished stops in the background: the connection (and the inventory) must not wait
    # for a stop that may take the whole switch time budget.
    attempt = 0
    slow_attempt = 0
    unauthorized_since: Optional[float] = None
    replaced_at: list[float] = []
    sessions = 0
    try:
        while max_sessions is None or sessions < max_sessions:
            sessions += 1
            try:
                try:
                    transport = await open_transport(ctx.config)
                except HandshakeRefused as exc:
                    if exc.status == 401:
                        now = clock()
                        unauthorized_since = now if unauthorized_since is None else unauthorized_since
                        if now - unauthorized_since >= UNAUTHORIZED_GIVE_UP_SEC:
                            log.error("Emperor has refused this host's token for %d minutes; stopping (exit 78). "
                                      "Re-pair with: emperor-hermes host connect CODE", int((now - unauthorized_since) // 60))
                            return EXIT_REVOKED
                        delay = slow_backoff_delay(slow_attempt, rng)
                        slow_attempt += 1
                        log.error("EMPEROR REFUSED THIS HOST'S TOKEN (HTTP 401). Revoked? Retrying in %.0f s; "
                                  "the daemon stops if this lasts 30 minutes.", delay)
                    else:
                        unauthorized_since = None  # only an UNBROKEN run of 401s counts toward giving up
                        delay = backoff_delay(attempt, rng)
                        attempt += 1
                        log.warning("connection refused (HTTP %s); retrying in %.0f s", exc.status, delay)
                    await sleep(delay)
                    continue
                except Exception as exc:  # noqa: BLE001 - network errors of every kind: retry
                    unauthorized_since = None
                    delay = backoff_delay(attempt, rng)
                    attempt += 1
                    log.warning("cannot reach Emperor (%s); retrying in %.0f s", type(exc).__name__, delay)
                    await sleep(delay)
                    continue
                unauthorized_since = None  # the token was accepted
                session = HostSession(transport, ctx)
                code = await session.run()
                if session.exit_code is not None:
                    return session.exit_code
                if code == CLOSE_REVOKED:
                    log.error("this host was revoked in Emperor; stopping (exit 78). Re-pair with: emperor-hermes host connect CODE")
                    return EXIT_REVOKED
                # A session that got its welcome resets the backoff, except when Emperor closed it for
                # sending too fast: then keep backing off.
                if session.welcome is not None and code != CLOSE_RATE_LIMITED:
                    attempt = 0
                    slow_attempt = 0
                if code == CLOSE_REPLACED:
                    now = clock()
                    replaced_at = [t for t in replaced_at if now - t < DUPLICATE_WINDOW_SEC] + [now]
                    if len(replaced_at) >= 3:
                        replaced_at = []
                        delay = DUPLICATE_WAIT_SEC
                        log.error("ANOTHER DAEMON USES THIS HOST'S TOKEN (replaced 3 times in 10 minutes). Waiting 15 minutes. "
                                  "Run emperor-hermes host disconnect on the other machine, or revoke and re-pair.")
                    else:
                        delay = REPLACED_WAIT_SEC * (0.75 + 0.5 * rng())
                        log.warning("another connection of this host replaced this one; retrying in %.0f s", delay)
                elif code == CLOSE_FINGERPRINT:
                    delay = slow_backoff_delay(slow_attempt, rng)
                    slow_attempt += 1
                    log.error("EMPEROR SAYS THIS IS NOT THE MACHINE IT PAIRED (fingerprint mismatch: /etc/machine-id changed, "
                              "or hostd.env was copied). Retrying in %.0f s; re-pair this machine to fix it.", delay)
                else:
                    delay = backoff_delay(attempt, rng)
                    attempt += 1
                    log.warning("connection closed (%s); reconnecting in %.0f s", code, delay)
                await sleep(delay)
            except asyncio.CancelledError:
                raise
            except Exception:  # noqa: BLE001 - a bug in one session must not end the daemon
                delay = backoff_delay(attempt, rng)
                attempt += 1
                log.exception("unexpected error; reconnecting in %.0f s", delay)
                await sleep(delay)
        return 0
    finally:
        if reconcile is None:
            reconcile_task.cancel()
            await asyncio.gather(reconcile_task, return_exceptions=True)
