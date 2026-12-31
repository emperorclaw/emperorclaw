"""Mid-turn follow-ups (steering.py): eligibility, framing, pump, receipts and recovery."""
from __future__ import annotations

import asyncio
import sys
import tempfile
import time
import unittest
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))
from test_multi_agent import Fleet, result  # noqa: E402
from test_turns import Harness as FixtureHarness  # noqa: E402

from emperor_bridge import intake, recovery  # noqa: E402
from emperor_bridge.emperor_api import EmperorUnavailable, clear_retry, remember_seen, retry_entries  # noqa: E402
from emperor_bridge.events import EventMapper  # noqa: E402
from emperor_bridge.interfaces import (AgentIdentity, GatewayUnavailable, RecoveredTurn, RpcError, RpcTimeout,  # noqa: E402
                                       SchedulerConfig, SessionPolicy, ThreadSession, Turn, TurnConfig,
                                       TurnOutcome, TurnResult, UsageLedger)
from emperor_bridge.outbox import Outbox  # noqa: E402
from emperor_bridge.scheduler import InboundMessage, Scheduler  # noqa: E402
from emperor_bridge.steering import (MAX_STEERED_PER_TURN, STEER_REPLIES_CAPABILITY, Steering,  # noqa: E402
                                     eligible, ref_of, steer_text)
from emperor_bridge.turns import TurnRunner  # noqa: E402

TIMEOUT = 10.0


def human(mid: str, thread: str = "t1", sender: str = "u1", created: str = "2026-10-22T10:00:00.000Z",
          **extra: Any) -> dict[str, Any]:
    raw: dict[str, Any] = {"id": mid, "threadId": thread, "threadType": "direct", "targetAgentId": "agent-a",
                           "senderType": "human", "senderId": sender, "senderName": "Jose",
                           "text": f"text {mid}", "createdAt": created, "deliveryState": "queued"}
    raw.update(extra)
    return raw


def live_ids(rt: Any) -> set[str]:
    """Ids of the steered messages that are not dropped."""
    return {e["message"]["id"] for d in rt.state.data["dispatches"].values()
            for e in d.get("steered") or [] if not e["dropped"]}


async def wait_until(predicate, timeout: float = TIMEOUT, what: str = "condition") -> None:
    deadline = time.monotonic() + timeout
    while not predicate():
        if time.monotonic() > deadline:
            raise AssertionError(f"timed out waiting for {what}")
        await asyncio.sleep(0.005)


def receipt_row(mid: str) -> dict[str, Any]:
    return {"result": {"messages": [{"role": "user", "display_kind": "steer",
                                     "content": f"[emperor msg={mid} from=Jose (human)] Follow-up"}]}}


def receipt_pending(mid: str) -> dict[str, Any]:
    return {"result": {"pending_steer": f"[emperor msg={mid} from=Jose (human)] Follow-up"}}


class EligibleTests(unittest.TestCase):
    def test_ref_of_uses_the_full_id(self):
        self.assertEqual(ref_of("1111-2222"), "msg=1111-2222")

    def test_eligible_table(self):
        base = human("m1")
        trigger = human("m0")
        self.assertTrue(eligible(base, trigger))
        cases = {
            "other sender": (human("m1", sender="u2"), trigger),
            "agent sender": (human("m1", senderType="agent"), trigger),
            "agent trigger": (base, human("m0", senderType="agent")),
            "empty sender": (human("m1", sender=""), trigger),
            "goal raw": (human("m1", goalTurn=True), trigger),
            "goal trigger": (base, human("m0", goalTurn=True)),
            "voice raw": (human("m1", metadataJson={"voiceLive": {"context": "hi"}}), trigger),
            "voice trigger": (base, human("m0", metadataJson={"voiceLive": {"context": "hi"}})),
            "followup queue": (human("m1", metadataJson={"followup": "queue"}), trigger),
            "control action": (human("m1", metadataJson={"controlAction": "replace"}), trigger),
            "too long": (human("m1", text="x" * 8001), trigger),
        }
        for label, (raw, trig) in cases.items():
            with self.subTest(label):
                self.assertFalse(eligible(raw, trig))

    def test_steer_text_keeps_attachments_and_sender_on_one_line(self):
        raw = human("1111-2222", senderName="Jose\n  Perez " + "x" * 100,
                    metadataJson={"attachments": [{"id": "art-1", "name": "report.xlsx",
                                                   "contentType": "application/vnd.ms-excel", "sizeBytes": 2048}]})
        text = steer_text(raw)
        self.assertTrue(text.startswith("[emperor msg=1111-2222 from=Jose Perez "))
        self.assertIn("(human)] Follow-up sent while you are working:", text)
        self.assertIn("text 1111-2222", text)
        self.assertIn("Attached files:", text)
        self.assertIn("- report.xlsx (application/vnd.ms-excel, 2.0 KB) [artifact art-1]", text)
        self.assertIn("Do not start over.)", text)
        self.assertEqual(len(text.splitlines()[0]), len(text.splitlines()[0].strip()))
        self.assertLessEqual(len(text.splitlines()[0]), 160)
        self.assertNotIn("\n  Perez", text.splitlines()[1])


class SchedulerSteerTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.batches: list[Any] = []
        self.gates: dict[str, asyncio.Event] = {}

        async def dispatch(batch):
            self.batches.append(batch)
            gate = self.gates.setdefault(batch.thread_id, asyncio.Event())
            await gate.wait()
            return None

        self.scheduler = Scheduler(dispatch, SchedulerConfig())

    async def test_take_for_steer_refuses_sync_repeat_and_give_back_keeps_id_known(self):
        self.scheduler.submit(InboundMessage("m0", "t1"))
        await wait_until(lambda: self.batches)
        self.scheduler.submit(InboundMessage("m1", "t1"))
        taken = self.scheduler.take_for_steer("t1", lambda m: m.id == "m1")
        self.assertIsNotNone(taken)
        self.assertEqual(taken.id, "m1")
        self.assertFalse(self.scheduler.submit(InboundMessage("m1", "t1")).accepted,
                         "a sync repeat is still refused while the turn runs")
        self.scheduler.give_back("t1", [taken])
        self.assertTrue(self.scheduler.has_pending("t1"))
        self.assertFalse(self.scheduler.submit(InboundMessage("m1", "t1")).accepted,
                         "give_back keeps the id known")
        self.gates["t1"].set()
        await wait_until(lambda: len(self.batches) >= 2)
        self.assertEqual(self.batches[1].message_ids, ("m1",))
        self.assertTrue(await self.scheduler.drain(1))

    async def test_take_for_steer_only_checks_the_head_and_requires_busy_thread(self):
        self.scheduler.submit(InboundMessage("m0", "t1"))
        await wait_until(lambda: self.batches)
        self.scheduler.submit(InboundMessage("m1", "t1"))
        self.scheduler.submit(InboundMessage("m2", "t1"))
        self.assertIsNone(self.scheduler.take_for_steer("t1", lambda m: m.id == "m2"),
                          "a later message cannot jump over an ineligible head")
        self.assertIsNone(self.scheduler.take_for_steer("t2", lambda m: True))
        self.scheduler.pause()
        self.scheduler.give_back("t1", [InboundMessage("m3", "t1")])
        self.assertTrue(self.scheduler.has_pending("t1"))
        self.scheduler.clear_pending()
        self.gates["t1"].set()


class TurnRunnerSteerTests(unittest.IsolatedAsyncioTestCase):
    def make_runner(self):
        class Turns:
            def __init__(self):
                self.calls = []
                self.answer: Any = {"status": "queued"}
                self.error: BaseException | None = None

            async def call(self, method, params=None, *, timeout=30.0):
                self.calls.append((method, params, timeout))
                if self.error is not None:
                    raise self.error
                return self.answer

        class Link:
            connected = True

            def __init__(self):
                self.turns = Turns()
                self.identity = None

            def add_event_listener(self, listener):
                self.listener = listener

            def add_reconnect_listener(self, listener):
                pass

        class Sessions:
            def add_resync_listener(self, listener):
                pass

            def mark_active(self, thread_id, active):
                pass

        class Store:
            def put_turn(self, submission_id, record):
                pass

            async def save(self):
                pass

        class Sink:
            def open_run(self, *a, **k):
                pass

            def emit(self, *a, **k):
                pass

        link = Link()
        runner = TurnRunner(link, Sessions(), Store(), Sink(),
                            agent=AgentIdentity("a1", "Agent", "rt", "0.43.7", None),
                            config=TurnConfig(rpc_timeout_s=7), logger=__import__("logging").getLogger("test"))
        turn = Turn(thread_id="t1", trigger_id="m0", text="hi", api_text="hi", policy=SessionPolicy(system_prompt="x"),
                    message_ids=("m0",), agent_id="a1")
        rec = ThreadSession(thread_id="t1", generation=1, create_params={}, policy_hash="", session_id="sess-1")
        tracker = runner._track(turn, rec, {})
        tracker.execution_generation = 5
        tracker.active_tools = {"call_1"}
        return runner, link, tracker, turn

    async def test_steerable_conditions_and_listeners(self):
        runner, link, tracker, turn = self.make_runner()
        self.assertIs(runner.steerable("t1"), turn)
        calls: list[str] = []
        runner.on_tool_start = calls.append
        runner.on_step = calls.append
        tracker.active_tools.clear()
        self.assertIsNone(runner.steerable("t1"))
        tracker.active_tools.add("call_1")
        tracker.restart_path = True
        self.assertIsNone(runner.steerable("t1"), "recovered turns are not steered")
        tracker.restart_path = False
        tracker.interrupt_reason = "stop"
        self.assertIsNone(runner.steerable("t1"))
        tracker.interrupt_reason = None
        tracker.voice_context = "ctx"
        turn = Turn(thread_id="t1", trigger_id="m0", text="hi", api_text="hi", policy=SessionPolicy(system_prompt="x"),
                    message_ids=("m0",), agent_id="a1", voice_context="ctx")
        tracker.turn = turn
        self.assertIsNone(runner.steerable("t1"))
        tracker.turn = Turn(thread_id="t1", trigger_id="g0", text="hi", api_text="hi",
                            policy=SessionPolicy(system_prompt="x"), agent_id="a1", trigger_kind="objective")
        self.assertIsNone(runner.steerable("t1"))
        tracker.turn = Turn(thread_id="t1", trigger_id="m0", text="hi", api_text="hi",
                            policy=SessionPolicy(system_prompt="x"), message_ids=("m0",), agent_id="a1")
        tracker.done.set()
        self.assertIsNone(runner.steerable("t1"))
        tracker.done.clear()
        link.connected = False
        self.assertIsNone(runner.steerable("t1"))
        link.connected = True
        tracker.active_tools.clear()
        # _process maintains active_tools and calls the listeners; events replay through the same path.
        from emperor_bridge.interfaces import GatewayEvent
        runner._process(tracker, GatewayEvent(type="tool.start", payload={"tool_call_id": "c1"},
                                             session_id="sess-1", admission_id="adm", execution_generation=5))
        self.assertEqual(tracker.active_tools, {"c1"})
        self.assertEqual(calls[-1], "t1")

        def boom(_thread_id):
            raise RuntimeError("listener broke")
        runner.on_step = boom
        runner._process(tracker, GatewayEvent(type="agent.step", payload={"iteration": 2},
                                             session_id="sess-1", admission_id="adm", execution_generation=5))
        self.assertEqual(tracker.active_tools, set(), "agent.step clears active tools")
        self.assertIsNone(runner.steerable("t1"))

    async def test_steer_answers(self):
        runner, link, tracker, turn = self.make_runner()
        tracker.active_tools.clear()
        self.assertTrue(await runner.steer("t1", turn.submission_id, "hello"),
                        "steer does not require an active tool")
        method, params, timeout = link.turns.calls[-1]
        self.assertEqual((method, params["session_id"], params["execution_generation"], params["text"], timeout),
                         ("session.steer", "sess-1", 5, "hello", 7))
        link.turns.answer = {"status": "rejected"}
        self.assertFalse(await runner.steer("t1", turn.submission_id, "hello"))
        link.turns.error = RpcError(4001, "stale", {"reason": "stale_generation"})
        self.assertFalse(await runner.steer("t1", turn.submission_id, "hello"))
        for error in (GatewayUnavailable("down"), RpcTimeout("slow")):
            link.turns.error = error
            self.assertIsNone(await runner.steer("t1", turn.submission_id, "hello"))
        link.turns.error = None
        self.assertFalse(await runner.steer("t1", "other-submission", "hello"))
        tracker.done.set()
        self.assertFalse(await runner.steer("t1", turn.submission_id, "hello"))
        tracker.done.clear()
        tracker.execution_generation = None
        self.assertFalse(await runner.steer("t1", turn.submission_id, "hello"))


class FixtureSteerTests(unittest.IsolatedAsyncioTestCase):
    async def test_listeners_run_on_recorded_tools_and_step(self):
        with tempfile.TemporaryDirectory() as tmp:
            async with FixtureHarness("tool_turn_three_tools", Path(tmp)) as h:
                starts: list[str] = []
                steps: list[str] = []
                steerable_at_start: list[Any] = []
                h.runner.on_tool_start = lambda tid: (starts.append(tid), steerable_at_start.append(h.runner.steerable(tid)))
                h.runner.on_step = steps.append
                turn = h.turn("fx-tools")
                res = await asyncio.wait_for(h.runner.run(turn), 10)
                self.assertIs(res.outcome, TurnOutcome.COMPLETED)
                self.assertEqual(starts, ["fx-tools"] * 3)
                self.assertTrue(all(item is not None for item in steerable_at_start))
                self.assertEqual(len(steps), 4)
                self.assertIsNone(h.runner.steerable("fx-tools"))


class RuntimeHarness(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.fleet = Fleet(self.tmp.name, {"a": "tok"})

    def tearDown(self) -> None:
        self.tmp.cleanup()

    async def make_runtime(self, *, caps=("run-events: 1", STEER_REPLIES_CAPABILITY), followup=None):
        if followup is not None:
            env = Path(self.tmp.name) / ".hermes" / "profiles" / "a" / ".env"
            env.write_text(env.read_text(encoding="utf-8") + f"EMPEROR_CLAW_HERMES_FOLLOWUP={followup}\n",
                           encoding="utf-8")
        rt = self.fleet.runtime("a")
        await rt.prepare()
        rt.context.set_capabilities(frozenset(caps), "")
        self.turns: list[Turn] = []
        self.current_turn: Turn | None = None
        self.tool_active = True
        self.steer_calls: list[tuple[str, str, str]] = []
        self.steer_answers: list[Any] = []
        self.steer_gate: asyncio.Event | None = None
        self.interrupts: list[tuple[str, str]] = []

        async def fake_steer(thread_id, submission_id, text):
            self.steer_calls.append((thread_id, submission_id, text))
            if self.steer_gate is not None:
                await self.steer_gate.wait()
            return self.steer_answers.pop(0) if self.steer_answers else True

        def steerable(thread_id):
            turn = self.current_turn
            return turn if self.tool_active and turn is not None and turn.thread_id == thread_id else None

        async def interrupt(thread_id, reason="stop"):
            self.interrupts.append((thread_id, reason))
            return True

        rt.runner.steer = fake_steer
        rt.runner.steerable = steerable
        rt.runner.interrupt = interrupt
        rt.runner.active_threads = lambda: ["t1"] if self.current_turn is not None else []
        return rt

    async def start_first_turn(self, rt, mid="m0", *, thread="t1", ready: asyncio.Event | None = None,
                               release: asyncio.Event):
        started = ready or asyncio.Event()

        async def run_turn(turn):
            self.turns.append(turn)
            self.current_turn = turn
            started.set()
            if turn.trigger_id == mid:
                await release.wait()
            if self.turns and turn.trigger_id == mid:
                return self.first_result
            return result()
        rt.runner.run = run_turn
        self.first_result = result()
        outcome = await intake.intake(rt, human(mid, thread))
        self.assertEqual(outcome, "dispatch")
        await wait_until(started.is_set, what="turn started")
        return started


class SteeringFlowTests(RuntimeHarness):
    def test_queued_during_tool_is_steered_once_and_sync_repeat_refused(self):
        async def go():
            rt = await self.make_runtime()
            release = asyncio.Event()
            await self.start_first_turn(rt, release=release)
            await intake.intake(rt, human("m1"))
            await wait_until(lambda: len(self.steer_calls) == 1, what="first steer")
            self.assertEqual(await intake.intake(rt, human("m1")), "repeat", "a sync repeat is not steered again")
            self.assertEqual(len(self.steer_calls), 1)
            self.assertIn("text m1", self.steer_calls[0][2])
            self.assertEqual(self.steer_calls[0][1], self.turns[0].submission_id)
            self.steer_gate = None
            self.first_result = result(receipt=receipt_row("m1"))
            release.set()
            await wait_until(lambda: rt.client.sent, what="reply delivered")
            self.assertNotIn("m1", retry_entries(rt.state.data))

        asyncio.run(go())

    def test_read_followup_is_reported_in_the_reply_and_not_rerun(self):
        async def go():
            rt = await self.make_runtime()
            release = asyncio.Event()
            await self.start_first_turn(rt, release=release)
            await intake.intake(rt, human("m1"))
            await wait_until(lambda: len(self.steer_calls) == 1, what="steer sent")
            await wait_until(lambda: (rt.state.data["dispatches"].get(self.turns[0].submission_id) or {})
                             .get("steered", [{}])[0].get("sentAt") is not None, what="sentAt")
            rt.steering.on_step("t1")
            await wait_until(lambda: any(s.get("execution_state") == "acting" and s.get("message_id") == "m1"
                                         for s in rt.client.statuses), what="acting status")
            acting = [s for s in rt.client.statuses if s.get("execution_state") == "acting"
                      and s.get("message_id") == "m1"]
            self.assertTrue(acting and acting[0].get("mark_read") is True)
            self.first_result = result(receipt=receipt_row("m1"))
            release.set()
            await wait_until(lambda: rt.client.sent, what="reply delivered")
            body = rt.client.sent[0][0]
            self.assertEqual(body.get("readDuringTurnMessageIds"), ["m1"])
            self.assertNotIn("alsoResolvesMessageIds", body)
            self.assertIn("m1", rt.state.data["seen"])
            self.assertNotIn("m1", retry_entries(rt.state.data))
            self.assertEqual(len(self.turns), 1, "a read follow-up never runs as its own turn")
            self.assertNotIn("m1", rt._accepted)
            for _ in range(3):
                await asyncio.sleep(0.01)
            self.assertEqual(len(self.turns), 1)

        asyncio.run(go())

    def test_unread_followup_runs_next_as_its_own_turn(self):
        async def go():
            rt = await self.make_runtime()
            release = asyncio.Event()
            await self.start_first_turn(rt, release=release)
            await intake.intake(rt, human("m1"))
            await wait_until(lambda: len(self.steer_calls) == 1, what="steer sent")
            self.first_result = result(receipt=receipt_pending("m1"))
            self.tool_active = False
            release.set()
            await wait_until(lambda: len(self.turns) >= 2, what="follow-up turn")
            self.assertEqual(self.turns[1].message_ids, ("m1",))
            await intake.intake(rt, human("m2"))
            await wait_until(lambda: len(self.turns) >= 3, what="later queued message turn")
            self.assertEqual(self.turns[2].message_ids, ("m2",))
            await wait_until(lambda: "m1" not in rt._accepted and "m2" not in rt._accepted, what="settled")

        asyncio.run(go())

    def test_no_receipt_result_falls_back_to_step_evidence(self):
        async def go():
            rt = await self.make_runtime()
            release = asyncio.Event()
            await self.start_first_turn(rt, release=release)
            await intake.intake(rt, human("m1"))
            await wait_until(lambda: len(self.steer_calls) == 1, what="steer sent")
            self.first_result = result(receipt={})
            release.set()
            await wait_until(lambda: len(self.turns) >= 2, what="unread rerun")
            self.assertEqual(self.turns[1].message_ids, ("m1",))

        asyncio.run(go())

        async def with_step():
            rt = await self.make_runtime()
            release = asyncio.Event()
            await self.start_first_turn(rt, release=release)
            await intake.intake(rt, human("m1"))
            await wait_until(lambda: len(self.steer_calls) == 1, what="steer sent")
            await wait_until(lambda: (rt.state.data["dispatches"].get(self.turns[0].submission_id) or {})
                             .get("steered", [{}])[0].get("sentAt") is not None, what="sentAt")
            rt.steering.on_step("t1")
            self.first_result = result(receipt={})
            release.set()
            await wait_until(lambda: rt.client.sent, what="reply delivered")
            self.assertEqual(rt.client.sent[0][0].get("readDuringTurnMessageIds"), ["m1"])
            for _ in range(3):
                await asyncio.sleep(0.01)
            self.assertEqual(len(self.turns), 1)

        asyncio.run(with_step())

    def test_rejected_rpc_stays_queued(self):
        async def go():
            rt = await self.make_runtime()
            self.steer_answers = [False]
            release = asyncio.Event()
            await self.start_first_turn(rt, release=release)
            await intake.intake(rt, human("m1"))
            await wait_until(lambda: len(self.steer_calls) == 1, what="steer rejected")
            await wait_until(lambda: rt.scheduler.has_pending("t1"), what="message back in queue")
            entries = (rt.state.data["dispatches"].get(self.turns[0].submission_id) or {}).get("steered")
            self.assertEqual(entries, [], "the rejected entry is removed")
            self.tool_active = False
            release.set()
            await wait_until(lambda: len(self.turns) >= 2, what="queued follow-up runs")
            self.assertEqual(self.turns[1].message_ids, ("m1",))

        asyncio.run(go())

    def test_timeout_unknown_then_receipt_read(self):
        async def go():
            rt = await self.make_runtime()
            self.steer_answers = [None]
            release = asyncio.Event()
            await self.start_first_turn(rt, release=release)
            await intake.intake(rt, human("m1"))
            await wait_until(lambda: len(self.steer_calls) == 1, what="steer call")
            await wait_until(lambda: (rt.state.data["dispatches"].get(self.turns[0].submission_id) or {})
                             .get("steered", [{}])[0].get("uncertain") is True, what="uncertain entry")
            rt.steering.on_step("t1")
            self.assertFalse((rt.state.data["dispatches"].get(self.turns[0].submission_id) or {})
                             .get("steered", [{}])[0].get("read"), "a step is not evidence for an unknown steer")
            self.first_result = result(receipt=receipt_row("m1"))
            release.set()
            await wait_until(lambda: rt.client.sent, what="reply delivered")
            self.assertEqual(rt.client.sent[0][0].get("readDuringTurnMessageIds"), ["m1"])
            for _ in range(3):
                await asyncio.sleep(0.01)
            self.assertEqual(len(self.turns), 1)

        asyncio.run(go())

    def test_timeout_unknown_then_receipt_pending_reruns(self):
        async def go():
            rt = await self.make_runtime()
            self.steer_answers = [None]
            release = asyncio.Event()
            await self.start_first_turn(rt, release=release)
            await intake.intake(rt, human("m1"))
            await wait_until(lambda: len(self.steer_calls) == 1, what="steer call")
            await wait_until(lambda: (rt.state.data["dispatches"].get(self.turns[0].submission_id) or {})
                             .get("steered", [{}])[0].get("uncertain") is True, what="uncertain entry")
            self.first_result = result(receipt=receipt_pending("m1"))
            self.tool_active = False
            release.set()
            await wait_until(lambda: len(self.turns) >= 2, what="unread rerun")
            self.assertEqual(self.turns[1].message_ids, ("m1",))

        asyncio.run(go())

    def fresh(self):
        self.tmp.cleanup()
        self.tmp = tempfile.TemporaryDirectory()
        self.fleet = Fleet(self.tmp.name, {"a": "tok"})

    def test_failed_cancelled_timed_out_and_empty_final_give_everything_back(self):
        for outcome in (TurnOutcome.FAILED, TurnOutcome.CANCELLED, TurnOutcome.TIMEOUT):
            with self.subTest(outcome.value):
                self.fresh()

                async def go():
                    rt = await self.make_runtime()
                    release = asyncio.Event()
                    await self.start_first_turn(rt, release=release)
                    await intake.intake(rt, human("m1"))
                    await wait_until(lambda: len(self.steer_calls) == 1, what="steer sent")
                    self.first_result = result(outcome, final_text="answer", receipt=receipt_row("m1"))
                    self.tool_active = False
                    release.set()
                    await wait_until(lambda: len(self.turns) >= 2, what="given back")
                    self.assertEqual(self.turns[1].message_ids, ("m1",))

                asyncio.run(go())

        self.fresh()

        async def go_empty():
            rt = await self.make_runtime()
            release = asyncio.Event()
            await self.start_first_turn(rt, release=release)
            await intake.intake(rt, human("m1"))
            await wait_until(lambda: len(self.steer_calls) == 1, what="steer sent")
            self.first_result = result(TurnOutcome.COMPLETED, final_text="", receipt=receipt_row("m1"))
            self.tool_active = False
            release.set()
            await wait_until(lambda: len(self.turns) >= 2, what="given back on empty final")
            self.assertEqual(self.turns[1].message_ids, ("m1",))

        asyncio.run(go_empty())

    def test_stop_withdraws_steered_message_without_interrupting_or_rerunning(self):
        async def go():
            rt = await self.make_runtime()
            release = asyncio.Event()
            await self.start_first_turn(rt, release=release)
            await intake.intake(rt, human("m1"))
            await wait_until(lambda: len(self.steer_calls) == 1, what="steer sent")
            self.assertIn("m1", rt._accepted)
            await rt._stop_message("m1")
            self.assertEqual(len(self.steer_calls), 2)
            self.assertEqual(self.steer_calls[1][2],
                             "[emperor withdrawn msg=m1] The person cancelled this message. Ignore it.")
            self.assertEqual(self.interrupts, [], "a steered follow-up stop does not interrupt the turn")
            self.assertNotIn("m1", rt._accepted)
            self.assertNotIn("m1", retry_entries(rt.state.data))
            self.first_result = result(receipt=receipt_row("m1"))
            release.set()
            await wait_until(lambda: rt.client.sent, what="main reply delivered")
            for _ in range(3):
                await asyncio.sleep(0.01)
            self.assertEqual(len(self.turns), 1, "a withdrawn message never runs")
            self.assertNotIn("m1", rt.client.sent[0][0].get("readDuringTurnMessageIds", []))

        asyncio.run(go())

    def test_a_withdrawn_message_can_be_retried_and_cancelled_again_in_the_same_turn(self):
        async def go():
            rt = await self.make_runtime()
            release = asyncio.Event()
            await self.start_first_turn(rt, release=release)
            await intake.intake(rt, human("m1"))
            await wait_until(lambda: len(self.steer_calls) == 1, what="steer sent")
            await rt._stop_message("m1")
            await intake.intake(rt, human("m1"))
            await wait_until(lambda: len(self.steer_calls) == 3, what="retried message steered again")
            self.assertIn("m1", rt._accepted)
            self.assertEqual(live_ids(rt), {"m1"})
            await rt._stop_message("m1")
            self.assertEqual(live_ids(rt), set())
            release.set()
            await wait_until(lambda: rt.client.sent, what="reply delivered")
            self.assertEqual(len(self.turns), 1)

        asyncio.run(go())

    def test_a_message_released_during_its_rpc_is_queued_once(self):
        async def go():
            rt = await self.make_runtime()
            release = asyncio.Event()
            await self.start_first_turn(rt, release=release)
            self.steer_gate, self.steer_answers = asyncio.Event(), [False]
            await intake.intake(rt, human("m1"))
            await wait_until(lambda: len(self.steer_calls) == 1, what="steer in progress")
            self.tool_active = False
            rt.steering.release("t1")
            self.assertEqual(rt.scheduler.cancel("m1"), True)
            self.steer_gate.set()
            await asyncio.sleep(0.01)
            self.assertEqual(rt.scheduler.queued_count(), 0, "the late answer does not queue a second copy")
            release.set()
            await wait_until(lambda: rt.client.sent, what="reply delivered")

        asyncio.run(go())

    def test_thread_kill_with_before_and_agent_wide_kill(self):
        async def go():
            rt = await self.make_runtime()
            release = asyncio.Event()
            await self.start_first_turn(rt, release=release)
            await intake.intake(rt, human("m_old", created="2026-10-23T11:59:00.000Z"))
            await wait_until(lambda: len(self.steer_calls) == 1, what="old steer")
            await intake.intake(rt, human("m_new", created="2026-10-23T12:00:01.000Z"))
            await wait_until(lambda: len(self.steer_calls) == 2, what="new steer")
            command = {"id": "c1", "threadId": "t1", "createdAt": "2026-10-23T12:00:00.000Z",
                       "metadataJson": {"runtimeControl": {"action": "kill", "scope": "thread"}}}
            seen_during_interrupt: list[set[str]] = []

            async def interrupt(thread_id, reason="stop"):
                self.interrupts.append((thread_id, reason))
                seen_during_interrupt.append(live_ids(rt))
                return True

            rt.runner.interrupt = interrupt
            outcome = await rt.controls.apply({"commands": [command]})
            self.assertEqual(outcome.dropped_messages, ["m_old"])
            self.assertEqual(live_ids(rt), {"m_new"})
            self.assertEqual(seen_during_interrupt, [{"m_new"}], "steered entries are dropped before interrupting")
            # Agent-wide kill drops the remaining one too.
            outcome2 = await rt.controls.apply({"commands": [{"id": "c2", "threadId": "t1",
                                                              "metadataJson": {"runtimeControl": {"action": "kill"}}}]})
            self.assertIn("m_new", outcome2.dropped_messages)
            self.assertEqual(live_ids(rt), set())
            self.assertEqual(seen_during_interrupt[-1], set())

        asyncio.run(go())

    def test_explicit_queue_followup_blocks_it_and_everything_after(self):
        async def go():
            rt = await self.make_runtime()
            release = asyncio.Event()
            await self.start_first_turn(rt, release=release)
            await intake.intake(rt, human("m_q", metadataJson={"followup": "queue"}))
            await intake.intake(rt, human("m_after"))
            for _ in range(4):
                await asyncio.sleep(0.01)
            self.assertEqual(self.steer_calls, [])
            self.tool_active = False
            release.set()
            await wait_until(lambda: len(self.turns) >= 2, what="queued batch runs")
            self.assertEqual(self.turns[1].message_ids, ("m_q", "m_after"))

        asyncio.run(go())

    def test_no_steer_without_capability_standby_coalesce_or_active_tool(self):
        async def no_steer(**kw):
            rt = await self.make_runtime(**kw["runtime"])
            if kw.get("standby"):
                rt.standby_reason = "duplicate runtime other"
            if not kw.get("active", True):
                self.tool_active = False
            release = asyncio.Event()
            await self.start_first_turn(rt, release=release)
            await intake.intake(rt, human("m1"))
            for _ in range(4):
                await asyncio.sleep(0.01)
            self.assertEqual(self.steer_calls, [], kw["label"])
            if kw.get("kick_after"):
                self.tool_active = True
                rt.runner.on_tool_start("t1")
                await wait_until(lambda: len(self.steer_calls) == 1, what="steer after tool.start")
            self.tool_active = False
            release.set()

        for label, opts in (
            ("no capability", {"runtime": {"caps": ("run-events: 1",)}}),
            ("standby", {"runtime": {}, "standby": True}),
            ("coalesce", {"runtime": {"followup": "coalesce"}}),
            ("no active tool", {"runtime": {}, "active": False}),
            ("tool starts later", {"runtime": {}, "active": False, "kick_after": True}),
        ):
            with self.subTest(label):
                self.fresh()
                asyncio.run(no_steer(label=label, **opts))

    def test_settle_waits_for_an_rpc_in_progress(self):
        async def go():
            rt = await self.make_runtime()
            self.steer_gate = asyncio.Event()
            release = asyncio.Event()
            await self.start_first_turn(rt, release=release)
            await intake.intake(rt, human("m1"))
            await wait_until(lambda: len(self.steer_calls) == 1, what="steer in progress")
            self.first_result = result(receipt=receipt_row("m1"))
            release.set()
            for _ in range(4):
                await asyncio.sleep(0.01)
            self.assertEqual(rt.client.sent, [], "finish waits for the steer RPC lock")
            self.steer_gate.set()
            await wait_until(lambda: rt.client.sent, what="reply after RPC")
            self.assertEqual(rt.client.sent[0][0].get("readDuringTurnMessageIds"), ["m1"])

        asyncio.run(go())

    def test_at_most_20_per_turn(self):
        async def go():
            rt = await self.make_runtime()
            release = asyncio.Event()
            await self.start_first_turn(rt, release=release)
            for index in range(MAX_STEERED_PER_TURN + 2):
                await intake.intake(rt, human(f"m{index + 1}"))
            await wait_until(lambda: len(self.steer_calls) >= MAX_STEERED_PER_TURN, what="20 steers")
            await asyncio.sleep(0.02)
            self.assertEqual(len(self.steer_calls), MAX_STEERED_PER_TURN)
            self.assertEqual(rt.scheduler.queued_count(), 2)
            self.tool_active = False
            release.set()

        asyncio.run(go())


class SettleFailureTests(RuntimeHarness):
    async def steered_turn(self, rt, release):
        await self.start_first_turn(rt, release=release)
        await intake.intake(rt, human("m1"))
        await wait_until(lambda: self.steer_calls, what="steer sent")
        self.first_result = result(receipt=receipt_row("m1"))

    def test_a_parked_reply_covers_the_followups_it_answers(self):
        async def go():
            rt = await self.make_runtime()
            release = asyncio.Event()
            await self.steered_turn(rt, release)
            real_send = rt.client.send_message

            async def outage(*_a, **_k):
                raise EmperorUnavailable("502")

            async def no_sleep(_s):
                await asyncio.sleep(0)
            rt.client.send_message, rt.outbox._sleep = outage, no_sleep
            release.set()
            await wait_until(lambda: not rt.scheduler.in_flight(), what="turn settled")
            self.assertNotEqual(await intake.intake(rt, human("m1", deliveryState="acting")), "dispatch")
            rebooted = Outbox(rt.outbox.dir)
            self.assertTrue(rebooted.has_parked("m1"), "also after a restart")
            rt.client.send_message = real_send
            for path in rt.outbox.files():
                await rt.outbox.deliver(rt.outbox.load(path), rt.replies.send, rt.replies.on_delivered)
            self.assertFalse(rt.outbox.has_parked("m1"))
            self.assertEqual(rt.client.sent[0][0]["readDuringTurnMessageIds"], ["m1"])
            self.assertEqual(len(self.turns), 1)

        asyncio.run(go())

    def test_a_failed_save_after_the_turn_keeps_the_followup(self):
        async def go():
            rt = await self.make_runtime()
            started, release = asyncio.Event(), asyncio.Event()

            async def run_turn(turn):
                self.turns.append(turn)
                self.current_turn = turn
                started.set()
                if len(self.turns) == 1:
                    await release.wait()
                    self.current_turn = None
                    raise OSError(28, "No space left on device")
                return result()
            rt.runner.run = run_turn
            await intake.intake(rt, human("m0"))
            await wait_until(started.is_set, what="turn started")
            await intake.intake(rt, human("m1"))
            await wait_until(lambda: self.steer_calls, what="steer sent")
            release.set()
            await wait_until(lambda: len(self.turns) == 2, what="follow-up answered on its own")
            self.assertEqual(self.turns[1].message_ids, ("m1",))

        asyncio.run(go())

    def test_a_reply_the_server_did_not_store_reopens_the_followups(self):
        async def go():
            rt = await self.make_runtime()
            release = asyncio.Event()
            await self.steered_turn(rt, release)

            async def swallowed(*_a, **_k):
                return None  # {"message_id": null, "cancelled": true}
            rt.client.send_message = swallowed
            release.set()
            await wait_until(lambda: not rt.scheduler.in_flight(), what="turn settled")
            self.assertNotIn("m1", rt.state.data["seen"])
            self.assertIn("m1", retry_entries(rt.state.data))
            shared = human("m1", threadType="team", targetAgentId="agent-a")
            self.assertEqual(await intake.intake(rt, shared), "dispatch")

        asyncio.run(go())


class RecoverySteerTests(RuntimeHarness):
    def test_shutdown_during_recovery_keeps_the_steered_list(self):
        async def go():
            rt = await self.make_runtime()
            sid, _record = await self.persisted_open_turn(rt, steered_read=True)
            waiting = asyncio.Event()

            async def recover(_records):
                waiting.set()
                await asyncio.sleep(999)
            rt.runner.recover = recover
            task = asyncio.create_task(recovery.recover(rt))
            await wait_until(waiting.is_set, what="recovery waiting")
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            self.assertEqual(live_ids(rt), {"m1"})
            self.assertIn(sid, rt.state.data["turns"])

        asyncio.run(go())

    def test_a_settled_turn_left_by_a_crash_gives_nothing_back_later(self):
        async def go():
            rt = await self.make_runtime()
            _sid, record = await self.persisted_open_turn(rt, steered_read=True)
            record["status"] = "settled"

            async def run_turn(turn):
                self.turns.append(turn)
                return result()
            rt.runner.run = run_turn
            await recovery.recover(rt)
            await intake.intake(rt, human("m9"))
            await wait_until(lambda: rt.client.sent and not rt.scheduler.in_flight(), what="m9 answered")
            await asyncio.sleep(0.02)
            self.assertEqual([t.message_ids for t in self.turns], [("m9",)])

        asyncio.run(go())

    async def persisted_open_turn(self, rt, *, steered_read: bool):
        sid = "emp-m0"
        raw0, raw1 = human("m0"), human("m1")
        rt.state.data["dispatches"][sid] = {
            "threadId": "t1", "attempt": 0, "messages": [raw0], "dispatchedAt": 1.0,
            "steered": [{"message": raw1, "sentAt": 1.0, "read": not steered_read, "dropped": False}],
        }
        record = {"threadId": "t1", "status": "running", "messageIds": ["m0"], "admissionId": "adm",
                  "triggerId": "m0", "triggerKind": "message", "attempt": 0, "executionGeneration": 5,
                  "nextEventSeq": 0, "startedAt": "2026-10-22T10:00:00.000Z"}
        rt.state.data["turns"][sid] = record
        rt.state.data["threads"]["t1"] = {"generation": 1, "createParams": {"request_id": "r1"},
                                          "policyHash": "h", "sessionId": "sess-1", "executionGeneration": 5}
        await rt.state.save()
        return sid, record

    def test_open_admission_marks_steered_ids_accepted_before_first_await(self):
        async def go():
            rt = await self.make_runtime()
            sid, record = await self.persisted_open_turn(rt, steered_read=True)
            gate, release = asyncio.Event(), asyncio.Event()
            real_save = rt.state.save

            async def gated_save():
                gate.set()
                await release.wait()
                await real_save()

            async def recover(records):
                return [RecoveredTurn(sid, records[sid], result(receipt=receipt_row("m1")))]
            rt.state.save = gated_save
            rt.runner.recover = recover
            task = asyncio.create_task(recovery.recover(rt))
            await wait_until(gate.is_set, what="recovery reached first save")
            self.assertIn("m0", rt._accepted)
            self.assertIn("m1", rt._accepted)
            release.set()
            await asyncio.wait_for(task, TIMEOUT)
            return rt

        rt = asyncio.run(go())
        self.assertNotIn("m1", rt._accepted)

    def test_crash_recovery_read_steered_message(self):
        async def go():
            rt = await self.make_runtime()
            sid, record = await self.persisted_open_turn(rt, steered_read=True)

            async def recover(records):
                return [RecoveredTurn(sid, records[sid], result(receipt=receipt_row("m1")))]
            rt.runner.recover = recover
            await recovery.recover(rt)
            await wait_until(lambda: rt.client.sent, what="reply delivered")
            self.assertEqual(rt.client.sent[0][0].get("readDuringTurnMessageIds"), ["m1"])
            self.assertNotIn("m1", rt._accepted)
            self.assertNotIn(sid, rt.state.data["dispatches"])

        asyncio.run(go())

    def test_crash_recovery_unread_steered_message_reruns(self):
        async def go():
            rt = await self.make_runtime()

            async def run_turn(turn):
                self.turns.append(turn)
                self.current_turn = turn
                return result()
            rt.runner.run = run_turn
            sid, record = await self.persisted_open_turn(rt, steered_read=False)

            async def recover(records):
                return [RecoveredTurn(sid, records[sid], result(receipt=receipt_pending("m1")))]
            rt.runner.recover = recover
            await recovery.recover(rt)
            await wait_until(lambda: self.turns, what="unread steered message reruns")
            self.assertEqual(self.turns[0].message_ids, ("m1",))
            await wait_until(lambda: "m1" not in rt._accepted, what="settled")

        asyncio.run(go())

    def test_never_admitted_dispatch_resubmits_steered_entries_after_the_batch(self):
        async def go():
            rt = await self.make_runtime()
            sid = "emp-m0"
            rt.state.data["dispatches"][sid] = {
                "threadId": "t1", "attempt": 0, "messages": [human("m0")],
                "steered": [{"message": human("m1"), "sentAt": 1.0, "read": False, "dropped": False}],
            }
            await rt.state.save()

            async def run_turn(turn):
                self.turns.append(turn)
                return result()
            rt.runner.run = run_turn
            await recovery.recover(rt)
            await wait_until(lambda: len(self.turns) >= 2, what="both turns run")
            self.assertEqual(self.turns[0].message_ids, ("m0",))
            self.assertEqual(self.turns[1].message_ids, ("m1",))

        asyncio.run(go())


if __name__ == "__main__":
    unittest.main()
