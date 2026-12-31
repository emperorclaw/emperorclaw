"""Bridge release identity. Bump together with plugin.yaml and the Hermes image label."""

BRIDGE_VERSION = "0.43.7"
BRIDGE_PROTOCOL = 1
"""Wire generation of the bridge <-> Emperor contract (run events, run-usage 2, register v2)."""

USER_AGENT = f"emperor-hermes-bridge/{BRIDGE_VERSION}"

BRIDGE_CAPABILITIES = ("hermes-agent", "thread-reply", "emperor-tools", "rich-replies", "run-events",
                       "coalesced-replies", "partial-replies-v1", "gateway-ws", "thread-kill-v1", "voice-call-v1")
"""Static capabilities. `thread-kill-v1`: a kill with `runtimeControl.scope == "thread"` stops only
that thread (controls.py); without it Emperor sends agent-wide kills. Registration also reports
`max-parallel-turns: <n>` (health.registration_body), the real limit the chat UI shows."""
MAX_PARALLEL_TURNS_CAPABILITY = "max-parallel-turns"
STEER_FOLLOWUPS_CAPABILITY = "steer-followups-v1"
"""Advertised only while followup_mode is steer (health.registration_body)."""
