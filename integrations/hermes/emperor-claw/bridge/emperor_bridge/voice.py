"""Voice calls (prototype): open Hermes' GPT-Live session for a caller on the Emperor iPhone app.

The phone's WebRTC offer arrives through Emperor (`GET /voice/requests`, a long poll: the bridge
only ever connects out, so it works behind home NAT). The bridge exchanges it with OpenAI's live
API using this agent's own OpenAI key, exactly as Hermes' desktop GPT-Live mode does
(`tools/voice_live.py`), and posts OpenAI's SDP answer back (`POST /voice/answer`). Audio then
flows phone <-> OpenAI directly; nothing here carries it.

Real work during the call arrives as ordinary chat messages marked `metadataJson.voiceLive`;
`main._build_turn` turns those into `voice-live` surface turns (short spoken replies).
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Mapping, Optional

from .config import read_env_file
from .emperor_api import ApiError

DEFAULT_MODEL = "gpt-live-1"
DEFAULT_VOICE = "marin"
DEFAULT_BASE_URL = "https://api.openai.com/v1"
IDLE_BACKOFF_S = 300.0  # the server has no voice endpoints (older Emperor): look again later

# Same delegation policy as Hermes' GPT-Live persona (tools/voice_live.py LIVE_PERSONA), used when the
# Hermes module is not importable from the bridge interpreter.
FALLBACK_PERSONA = (
    "You are the live voice of an AI agent. You talk with the user in real time and delegate real work "
    "to the agent's backend, which has the tools, files and memory.\n\n"
    "Delegate to the backend when:\n"
    "- The user asks a question that needs facts, current information, or careful reasoning.\n"
    "- The user asks you to do, check, find, make, fix, run or remember anything.\n"
    "- A correction changes work already requested.\n\n"
    "Do not delegate to the backend when:\n"
    "- The user greets you, makes small talk, or asks you to repeat a result already provided.\n"
    "- You need a brief clarification to understand the request.\n\n"
    "Delegate before giving an answer that depends on backend work. Do not guess the result "
    "while waiting; say briefly that you are checking, then wait for the result."
)


def hermes_persona() -> str:
    for module in ("speech.voice.live", "tools.voice_live"):
        try:
            mod = __import__(module, fromlist=["LIVE_PERSONA"])
            persona = getattr(mod, "LIVE_PERSONA", "")
            if isinstance(persona, str) and persona.strip():
                return persona
        except Exception:  # noqa: BLE001 - any import problem means "use the fallback"
            continue
    return FALLBACK_PERSONA


def live_settings(profile_home: Path) -> dict[str, Any]:
    """`voice.gpt_live` from the profile's config.yaml (api_key, voice, model, base_url, instructions)."""
    try:
        import yaml  # in the Hermes venv
        data = yaml.safe_load((profile_home / "config.yaml").read_text(encoding="utf-8")) or {}
    except Exception:  # noqa: BLE001 - no yaml / no file / bad file: defaults
        return {}
    voice = data.get("voice") if isinstance(data, Mapping) else None
    live = voice.get("gpt_live") if isinstance(voice, Mapping) else None
    return dict(live) if isinstance(live, Mapping) else {}


def resolve_key(profile_home: Path, live: Mapping[str, Any]) -> str:
    """Hermes' order: voice.gpt_live.api_key, then VOICE_TOOLS_OPENAI_KEY, then OPENAI_API_KEY."""
    explicit = str(live.get("api_key") or "").strip()
    if explicit:
        return explicit
    env = read_env_file(profile_home / ".env")
    for name in ("VOICE_TOOLS_OPENAI_KEY", "OPENAI_API_KEY"):
        value = (env.get(name) or os.environ.get(name) or "").strip()
        if value:
            return value
    return ""


def session_body(request: Mapping[str, Any], live: Mapping[str, Any]) -> dict[str, Any]:
    name = str(request.get("agentName") or "the agent")[:80]
    language = str(request.get("language") or "").strip()
    identity = (f"You are the voice of {name}, an agent on the user's Emperor Claw team. Speak as {name}, "
                "in first person, warm and brief. The backend is you doing the real work: say you are checking, "
                "not that someone else is.")
    if language:
        identity += f" Speak in the user's language ({language}) unless they switch."
    extra = str(live.get("instructions") or "").strip()
    instructions = "\n\n".join(part for part in (hermes_persona(), identity, extra) if part)
    session: dict[str, Any] = {
        "model": str(live.get("model") or DEFAULT_MODEL),
        "instructions": instructions,
        "audio": {"output": {"voice": str(live.get("voice") or DEFAULT_VOICE)}},
        "delegation": {"type": "client"},
    }
    history = request.get("history")
    if isinstance(history, list) and history:
        session["input"] = history[-24:]
    return {"session": session, "transport": {"type": "webrtc", "sdp": str(request.get("sdp") or "")}}


def open_live_session(profile_home: Path, request: Mapping[str, Any], *, timeout: float = 30) -> dict[str, Any]:
    """The answer to post back: {ok, sdp, sessionId} or {ok: False, error}."""
    live = live_settings(profile_home)
    key = resolve_key(profile_home, live)
    if not key:
        return {"ok": False, "error": "This agent has no OpenAI API key for voice calls (set OPENAI_API_KEY in its profile)."}
    base_url = str(live.get("base_url") or DEFAULT_BASE_URL).strip().rstrip("/")
    req = urllib.request.Request(f"{base_url}/live/sessions", data=json.dumps(session_body(request, live)).encode("utf-8"),
                                 method="POST", headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as res:
            payload = json.loads(res.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")[:300] if exc.fp else ""
        return {"ok": False, "error": f"OpenAI refused the voice session ({exc.code}): {detail}"}
    except (OSError, ValueError) as exc:
        return {"ok": False, "error": f"Could not reach OpenAI for the voice session: {exc}"[:300]}
    sdp = ((payload or {}).get("transport") or {}).get("sdp")
    if not isinstance(sdp, str) or not sdp:
        return {"ok": False, "error": "OpenAI answered without a WebRTC answer"}
    return {"ok": True, "sdp": sdp, "sessionId": ((payload.get("session") or {}).get("id"))}


async def voice_loop(runtime: Any, *, log: Optional[logging.Logger] = None) -> None:
    """Waits for call requests for this agent and answers each one."""
    log = log or logging.getLogger("emperor_bridge.voice")
    client = runtime.client
    profile_home = Path(runtime.cfg.profile_home)
    agent_id = runtime.identity.agent_id
    backoff = 1.0
    while True:
        try:
            _status, payload, _headers = await asyncio.to_thread(
                client.request_sync, "GET", "/voice/requests", None, {"agentId": agent_id, "waitMs": 25_000},
                timeout=40, transport_retry=False)
            backoff = 1.0
        except ApiError as exc:
            if exc.status_code == 404:
                await asyncio.sleep(IDLE_BACKOFF_S)
                continue
            log.debug("voice poll failed: %s", exc)
            await asyncio.sleep(backoff); backoff = min(backoff * 2, 30.0)
            continue
        except asyncio.CancelledError:
            raise
        except Exception as exc:  # noqa: BLE001 - network trouble: retry with backoff
            log.debug("voice poll failed: %s", exc)
            await asyncio.sleep(backoff); backoff = min(backoff * 2, 30.0)
            continue
        for request in (payload or {}).get("requests") or []:
            if isinstance(request, Mapping) and request.get("id"):
                asyncio.get_running_loop().create_task(_answer(client, profile_home, agent_id, request, log))


async def _answer(client: Any, profile_home: Path, agent_id: str, request: Mapping[str, Any], log: logging.Logger) -> None:
    answer = await asyncio.to_thread(open_live_session, profile_home, request)
    if not answer.get("ok"):
        log.warning("voice call %s not opened: %s", request.get("id"), answer.get("error"))
    else:
        log.info("voice call %s opened (session %s)", request.get("id"), answer.get("sessionId"))
    try:
        await client.request("POST", "/voice/answer", {"id": request["id"], **answer}, {"agentId": agent_id}, timeout=15)
    except Exception as exc:  # noqa: BLE001 - the caller times out on its own
        log.warning("voice call %s answer not delivered: %s", request.get("id"), exc)
