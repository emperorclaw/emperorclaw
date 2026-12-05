"""Voice calls: the bridge opens Hermes' GPT-Live session with the agent's own key (prototype)."""
from __future__ import annotations

import io
import json
import tempfile
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

from emperor_bridge import voice
from emperor_bridge.main import voice_context_of


class FakeResponse(io.BytesIO):
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class VoiceTest(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_no_key_fails_clearly_without_calling_openai(self) -> None:
        with mock.patch.dict("os.environ", {}, clear=True), mock.patch("urllib.request.urlopen") as urlopen:
            answer = voice.open_live_session(self.home, {"sdp": "v=0", "agentName": "Builder"})
        self.assertFalse(answer["ok"])
        self.assertIn("OpenAI API key", answer["error"])
        urlopen.assert_not_called()

    def test_opens_a_client_delegation_session_with_the_profile_key(self) -> None:
        (self.home / ".env").write_text("OPENAI_API_KEY=sk-test-profile\n", encoding="utf-8")
        seen = {}

        def fake_urlopen(req, timeout):
            seen["url"], seen["auth"], seen["body"] = req.full_url, req.headers["Authorization"], json.loads(req.data)
            return FakeResponse(json.dumps({"session": {"id": "sess_1"}, "transport": {"type": "webrtc", "sdp": "v=0 answer"}}).encode())

        with mock.patch.dict("os.environ", {}, clear=True), mock.patch("urllib.request.urlopen", fake_urlopen):
            answer = voice.open_live_session(self.home, {"sdp": "v=0 offer", "agentName": "Builder", "language": "es",
                                                         "history": [{"type": "message", "role": "user", "content": []}]})
        self.assertEqual(answer, {"ok": True, "sdp": "v=0 answer", "sessionId": "sess_1"})
        self.assertEqual(seen["url"], "https://api.openai.com/v1/live/sessions")
        self.assertEqual(seen["auth"], "Bearer sk-test-profile")
        session = seen["body"]["session"]
        self.assertEqual(session["delegation"], {"type": "client"})
        self.assertEqual(session["model"], "gpt-live-1")
        self.assertIn("You are the voice of Builder", session["instructions"])
        self.assertIn("(es)", session["instructions"])
        self.assertEqual(len(session["input"]), 1)
        self.assertEqual(seen["body"]["transport"], {"type": "webrtc", "sdp": "v=0 offer"})

    def test_openai_refusal_becomes_an_error_answer(self) -> None:
        (self.home / ".env").write_text("OPENAI_API_KEY=sk-x\n", encoding="utf-8")
        error = urllib.error.HTTPError("u", 401, "no", {}, io.BytesIO(b'{"error":"bad key"}'))
        with mock.patch("urllib.request.urlopen", side_effect=error):
            answer = voice.open_live_session(self.home, {"sdp": "v=0"})
        self.assertFalse(answer["ok"])
        self.assertIn("401", answer["error"])

    def test_voice_context_only_for_messages_spoken_in_a_call(self) -> None:
        self.assertIsNone(voice_context_of({"text": "hi"}))
        self.assertIsNone(voice_context_of({"metadataJson": {"attachments": []}}))
        self.assertEqual(voice_context_of({"metadataJson": {"voiceLive": {"callId": "c", "context": "user: hi"}}}), "user: hi")
        self.assertEqual(voice_context_of({"metadataJson": {"voiceLive": {"callId": "c"}}}), "")


if __name__ == "__main__":
    unittest.main()
