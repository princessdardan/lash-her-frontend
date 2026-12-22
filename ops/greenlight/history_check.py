"""Compare the six isolated calls with independently collected AgentCore log records."""
from collections import Counter

STEPS = [
    ("check", "ALLOW", "check"),
    ("other", "DENY", None),
    ("swap", "DENY", None),
    ("refuse", "ALLOW", "observed_operation"),
    ("retry", "ALLOW", "after_refusal"),
    ("third", "DENY", "attempt_ceiling"),
]


def compare_history(calls, events, *, actor_hash, policy_ids):
    """Input order is the probe order. Event delivery can be out of order."""
    if len(calls) != len(STEPS) or len(events) != len(STEPS):
        raise ValueError("Incomplete history")
    if not actor_hash or len(set(policy_ids.values())) != 4 or not all(policy_ids.values()):
        raise ValueError("Missing caller or rule pins")
    for key in ("requestId", "awsRequest"):
        values = Counter(call[key] for call in calls)
        if len(values) != len(STEPS) or not all(values) or values != Counter(e[key] for e in events):
            raise ValueError("Missing or ambiguous request identity")
    logged = {event["requestId"]: event for event in events}
    base = calls[0]
    last = 0
    mismatches = []
    for call, (phase, expected, rule) in zip(calls, STEPS):
        event = logged[call["requestId"]]
        if (not call["sessionId"] or not call["binding"]
                or (call["sessionId"] != base["sessionId"]) != (phase == "other")
                or (call["binding"] != base["binding"]) != (phase == "swap")
                or not call["requestId"].endswith("-" + phase)
                or call["awsRequest"] != event["awsRequest"]
                or call["sessionId"] != event["clientSuppliedPolicySessionId"]
                or event["actorHash"] != actor_hash
                or event["temporal_evaluation_invoked"] is not True
                or event["temporal_event_timestamp_ns"] <= last
                or event.get("evaluationErrors") or "evaluation error" in event.get("reason", "").lower()):
            raise ValueError("Invalid identity, timeline or evaluation at " + phase)
        last = event["temporal_event_timestamp_ns"]
        if event["decision"] != expected or event["determiningPolicies"] != ([policy_ids[rule]] if rule else []):
            mismatches.append(phase)
    return mismatches
