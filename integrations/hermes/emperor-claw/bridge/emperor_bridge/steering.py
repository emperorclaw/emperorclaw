"""Mid-turn follow-ups: hand a queued message to the running turn while a tool call is active.

The gateway RPC `session.steer` queues a text into the running admission. It is only accepted as
delivered when the final receipt shows the model read it (`result.messages` row with role user and
display_kind steer); a text listed in `result.pending_steer` or absent from an empty/failed
receipt goes back to the front of its thread's queue as a normal follow-up. Entries are persisted
in `data["dispatches"][submission_id]["steered"]` so a bridge crash can still settle them from the
receipt during recovery.
"""
from __future__ import annotations

import asyncio
import logging
import time
from contextlib import asynccontextmanager
from typing import Any, AsyncIterator, Callable, Mapping, Optional

from .context import clean_line, compose_api_text
from .emperor_api import field, sender_type_of
from .interfaces import TurnOutcome
from .scheduler import InboundMessage, _instant

STEER_REPLIES_CAPABILITY = "mid-turn-replies: 1"
MAX_STEER_TEXT = 8000
MAX_STEERED_PER_TURN = 20
WITHDRAWN_TEXT = "[emperor withdrawn msg={message_id}] The person cancelled this message. Ignore it."


def ref_of(message_id: str) -> str:
    return f"msg={message_id}"


def _meta(raw: Mapping[str, Any]) -> Mapping[str, Any]:
    meta = raw.get("metadataJson")
    return meta if isinstance(meta, Mapping) else {}


def steer_text(raw: Mapping[str, Any]) -> str:
    """The steered text: the message body with attachments, framed for the running turn."""
    body = compose_api_text([raw], "")[0]
    sender = clean_line(raw.get("senderName") or sender_type_of(raw) or "someone", 80)
    message_id = str(raw.get("id") or "")
    return (f"[emperor msg={message_id} from={sender} (human)] Follow-up sent while you are working:\n"
            f"{body}\n(Take it into account in the work in progress and cover it in your final reply. "
            "Do not start over.)")


def eligible(raw: Mapping[str, Any], trigger: Mapping[str, Any]) -> bool:
    """Whether `raw` may be steered into the turn triggered by `trigger` (pure, no I/O)."""
    if sender_type_of(raw) != "human" or sender_type_of(trigger) != "human":
        return False
    sender = field(raw, "senderId", "sender_id")
    if not sender or sender != field(trigger, "senderId", "sender_id"):
        return False
    if raw.get("goalTurn") or trigger.get("goalTurn"):
        return False
    raw_meta, trigger_meta = _meta(raw), _meta(trigger)
    if raw_meta.get("voiceLive") or trigger_meta.get("voiceLive"):
        return False
    if str(raw_meta.get("followup") or "").strip().lower() == "queue":
        return False
    if raw_meta.get("controlAction"):
        return False
    return len(steer_text(raw)) <= MAX_STEER_TEXT


class Steering:
    """Mid-turn follow-up delivery on top of the scheduler, TurnRunner and reply status."""

    def __init__(self, scheduler: Any, runner: Any, *, data: dict[str, Any], save: Callable[[], Any],
                 status: Callable[..., Any], enabled: Callable[[], bool], max_text: int = MAX_STEER_TEXT,
                 logger: Optional[logging.Logger] = None) -> None:
        self._scheduler = scheduler
        self._runner = runner
        self._data = data
        self._save = save
        self._status = status
        self._enabled = enabled
        self._max_text = max_text
        self._log = logger or logging.getLogger("emperor_bridge.steering")
        self._locks: dict[str, asyncio.Lock] = {}
        self._lock_users: dict[str, int] = {}
        self._tasks: set[asyncio.Task] = set()

    # ---- public -----------------------------------------------------------------------------

    def kick(self, thread_id: str) -> None:
        """Cheap sync hook (tool.start / intake): start a pump when something may be steered."""
        if not self._enabled() or not self._scheduler.has_pending(thread_id):
            return
        if self._runner.steerable(thread_id) is None:
            return
        self._spawn(self._pump(thread_id))

    def on_step(self, thread_id: str) -> None:
        """An agent.step of the running turn: entries already sent became read."""
        for dispatch in list(self._dispatches().values()):
            if not isinstance(dispatch, dict) or dispatch.get("threadId") != thread_id:
                continue
            entries = dispatch.get("steered")
            if not isinstance(entries, list):
                continue
            for entry in entries:
                if not isinstance(entry, dict) or entry.get("sentAt") is None or entry.get("read") \
                        or entry.get("dropped") or entry.get("uncertain"):
                    continue
                message_id = self._raw_id(entry)
                if not message_id:
                    continue
                entry["read"] = True
                self._spawn(self._status(thread_id, message_id, mark_read=True, execution_state="acting"))

    async def finish(self, turn: Any, result: Any) -> list[dict[str, Any]]:
        """Settle the turn's steered entries from the receipt; return the raws the model read."""
        async with self._thread_lock(turn.thread_id):
            dispatch = self._dispatches().get(turn.submission_id)
            if not isinstance(dispatch, dict):
                return []
            entries = dispatch.get("steered")
            entries = entries if isinstance(entries, list) else []
            dispatch.pop("steered", None)
            if not entries:
                return []
            receipt = result.receipt if isinstance(result.receipt, Mapping) else {}
            body = receipt.get("result") if isinstance(receipt.get("result"), Mapping) else {}
            pending = body.get("pending_steer")
            pending_text = pending if isinstance(pending, str) else (str(pending) if pending else "")
            rows = body.get("messages") if isinstance(body.get("messages"), list) else []
            completed = result.outcome is TurnOutcome.COMPLETED and bool(str(result.final_text or "").strip())

            def was_read(entry: dict[str, Any], raw: Mapping[str, Any]) -> bool:
                ref = ref_of(str(raw.get("id") or ""))
                if pending_text and ref in pending_text:
                    return False
                for row in rows:
                    if isinstance(row, Mapping) and row.get("role") == "user" \
                            and row.get("display_kind") == "steer" and ref in str(row.get("content") or ""):
                        return True
                return bool(entry.get("read"))

            read_raws: list[dict[str, Any]] = []
            give_back: list[InboundMessage] = []
            for entry in entries:
                if not isinstance(entry, dict) or entry.get("dropped"):
                    continue
                raw = entry.get("message")
                if not isinstance(raw, Mapping):
                    continue
                raw = raw if isinstance(raw, dict) else dict(raw)
                read = was_read(entry, raw)
                entry["read"] = read
                if completed and read:
                    read_raws.append(raw)
                else:
                    message = self._inbound(turn.thread_id, raw)
                    if message is not None:
                        give_back.append(message)
            if give_back:
                self._scheduler.give_back(turn.thread_id, give_back)
            return read_raws

    def release(self, thread_id: str) -> None:
        """Sync safety net for finally blocks: give back remaining non-dropped entries."""
        for dispatch in list(self._dispatches().values()):
            if not isinstance(dispatch, dict) or dispatch.get("threadId") != thread_id:
                continue
            entries = dispatch.get("steered")
            if not isinstance(entries, list):
                continue
            messages: list[InboundMessage] = []
            for entry in entries:
                if not isinstance(entry, dict) or entry.get("dropped"):
                    continue
                raw = entry.get("message")
                if isinstance(raw, Mapping):
                    message = self._inbound(thread_id, raw)
                    if message is not None:
                        messages.append(message)
            dispatch.pop("steered", None)
            if messages:
                self._scheduler.give_back(thread_id, messages)

    async def withdraw(self, message_id: str) -> bool:
        """The person cancelled a steered message: mark it dropped and tell the model to ignore it."""
        found = self._find_entry(message_id)
        if found is None:
            return False
        thread_id = found[0]
        async with self._thread_lock(thread_id):
            found = self._find_entry(message_id)
            if found is None:
                return False
            thread_id, submission_id, entry = found
            entry["dropped"] = True
            self._scheduler.forget(thread_id, message_id)  # the person may retry it while this turn runs
            try:
                await self._save()
            except Exception as exc:
                self._log.warning("steered message %s drop not saved: %s", message_id, exc)
            if entry.get("sentAt") is not None:
                raw = entry.get("message") if isinstance(entry.get("message"), Mapping) else {}
                text = WITHDRAWN_TEXT.format(message_id=str(raw.get("id") or message_id))
                try:
                    await self._runner.steer(thread_id, submission_id, text)
                except Exception as exc:
                    self._log.info("withdrawn steer for %s not sent: %s", message_id, exc)
            return True

    def drop(self, thread_id: Optional[str] = None, before: Any = None) -> list[str]:
        """Kill/replace: mark non-dropped entries (of a thread, older than `before`) dropped."""
        cutoff = _instant(before)
        dropped: list[str] = []
        for dispatch in list(self._dispatches().values()):
            if not isinstance(dispatch, dict):
                continue
            if thread_id is not None and dispatch.get("threadId") != thread_id:
                continue
            entries = dispatch.get("steered")
            if not isinstance(entries, list):
                continue
            for entry in entries:
                if not isinstance(entry, dict) or entry.get("dropped"):
                    continue
                raw = entry.get("message") if isinstance(entry.get("message"), Mapping) else {}
                if cutoff is not None and not ((_instant(raw.get("createdAt")) or 0.0) < cutoff):
                    continue
                entry["dropped"] = True
                mid = str(raw.get("id") or "")
                if mid:
                    dropped.append(mid)
        return dropped

    # ---- internals --------------------------------------------------------------------------

    async def _pump(self, thread_id: str) -> None:
        async with self._thread_lock(thread_id):
            while True:
                turn = self._runner.steerable(thread_id)
                if turn is None:
                    return
                dispatch = self._dispatches().get(turn.submission_id)
                if not isinstance(dispatch, dict):
                    return
                entries = dispatch.get("steered")
                if not isinstance(entries, list):
                    entries = dispatch["steered"] = []
                active = sum(1 for e in entries if isinstance(e, dict) and not e.get("dropped"))
                if active >= MAX_STEERED_PER_TURN:
                    return
                messages = dispatch.get("messages") or []
                if not messages or not isinstance(messages[-1], Mapping):
                    return
                trigger_raw = messages[-1]
                message = self._scheduler.take_for_steer(
                    thread_id, lambda m: self._eligible(m.raw, trigger_raw))
                if message is None:
                    return
                raw = message.raw if isinstance(message.raw, dict) else dict(message.raw)
                entry: dict[str, Any] = {"message": raw, "sentAt": None, "read": False, "dropped": False}
                entries.append(entry)
                try:
                    await self._save()
                except Exception as exc:
                    if dispatch.get("steered") is not entries:
                        return  # released meanwhile: the message is already back in the queue
                    if entry in entries:
                        entries.remove(entry)
                    if not entry.get("dropped"):
                        self._scheduler.give_back(thread_id, [message])
                    self._log.warning("steered message %s not saved: %s", message.id, exc)
                    return
                if entry.get("dropped"):
                    continue
                ok = await self._runner.steer(thread_id, turn.submission_id, steer_text(message.raw))
                if dispatch.get("steered") is not entries:
                    return  # released meanwhile: the message is already back in the queue
                if ok is False:
                    if entry in entries:
                        entries.remove(entry)
                    if not entry.get("dropped"):
                        self._scheduler.give_back(thread_id, [message])
                    return
                entry["sentAt"] = time.time()
                if ok is None:
                    entry["uncertain"] = True
                    return

    def _eligible(self, raw: Mapping[str, Any], trigger: Mapping[str, Any]) -> bool:
        return len(steer_text(raw)) <= self._max_text and eligible(raw, trigger)

    def _dispatches(self) -> Mapping[str, Any]:
        dispatches = self._data.get("dispatches")
        return dispatches if isinstance(dispatches, Mapping) else {}

    def _find_entry(self, message_id: str) -> Optional[tuple[str, str, dict[str, Any]]]:
        target = str(message_id)
        for submission_id, dispatch in list(self._dispatches().items()):
            if not isinstance(dispatch, dict):
                continue
            entries = dispatch.get("steered")
            if not isinstance(entries, list):
                continue
            for entry in entries:
                if not isinstance(entry, dict) or entry.get("dropped"):
                    continue  # cancelled earlier; a retried message has its own newer entry
                raw = entry.get("message")
                if isinstance(raw, Mapping) and str(raw.get("id") or "") == target:
                    return str(dispatch.get("threadId") or ""), str(submission_id), entry
        return None

    def _raw_id(self, entry: Mapping[str, Any]) -> str:
        raw = entry.get("message")
        return str(raw.get("id") or "") if isinstance(raw, Mapping) else ""

    def _inbound(self, thread_id: str, raw: Mapping[str, Any]) -> Optional[InboundMessage]:
        message_id = str(raw.get("id") or "")
        if not message_id:
            return None
        return InboundMessage(message_id, thread_id, raw=raw if isinstance(raw, dict) else dict(raw))

    @asynccontextmanager
    async def _thread_lock(self, thread_id: str) -> AsyncIterator[None]:
        lock = self._locks.get(thread_id)
        if lock is None:
            lock = self._locks[thread_id] = asyncio.Lock()
        self._lock_users[thread_id] = self._lock_users.get(thread_id, 0) + 1
        try:
            async with lock:
                yield
        finally:
            remaining = self._lock_users.get(thread_id, 1) - 1
            if remaining <= 0:
                self._lock_users.pop(thread_id, None)
                if self._locks.get(thread_id) is lock:
                    self._locks.pop(thread_id, None)
            else:
                self._lock_users[thread_id] = remaining

    def _spawn(self, coro: Any) -> None:
        task = asyncio.get_running_loop().create_task(coro)
        self._tasks.add(task)

        def _done(done: asyncio.Task) -> None:
            self._tasks.discard(done)
            if not done.cancelled() and done.exception() is not None:
                self._log.warning("steer task failed: %r", done.exception())

        task.add_done_callback(_done)
