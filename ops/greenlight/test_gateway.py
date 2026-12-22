"""Offline regression for the isolated AgentCore tool mapping. Requires Dogwood 1.1."""
import json
from pathlib import Path
import subprocess
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
CONTRACT = json.loads((HERE / "contract.json").read_text())
PRINCIPAL = 'AgentCore::IamEntity::"trial"'
GATEWAY = 'AgentCore::Gateway::"fixture"'


def event(at, request, phase, status=None, *, binding="example", session="one", ticket="proof"):
    tool = CONTRACT["name"] + "___" + CONTRACT[phase]
    params = json.dumps(dict(region="us-east-1", target=CONTRACT["target"], binding=binding,
                             sessionId=session, requestId=request, ticket=ticket))
    prefix = f"@{at} scope(principal: {PRINCIPAL}, resource: {GATEWAY}) "
    ids = (f'eventPrincipal: {PRINCIPAL}, eventResource: {GATEWAY}, '
           f'sessionId: "{session}", requestId: "event-{at // 2}"')
    action = f'AgentCore::Action::"{tool}"'
    if status is not None:
        return f'{prefix}{action}::response(input: {params}, output: {{status: "{status}"}}, {ids})'
    context = f'request_context(sessionId: "{session}", input: {params}, isOutput: false) '
    return f"{prefix}{context}{action}::request(input: {params}, {ids})"


class GatewayTests(unittest.TestCase):
    def replay(self, events, expected):
        with tempfile.TemporaryDirectory() as tmp:
            trace = Path(tmp) / "trace.log"
            trace.write_text("\n".join(events) + "\n")
            result = subprocess.run([
                "dogwood", "replay", str(HERE / "monitor.dw"),
                "--policy-schema", str(HERE / "gateway.cedarschema"),
                "--event-schema", str(HERE / "gateway.dwschema"),
                "--trace", str(trace), "--format", "json",
            ], capture_output=True, text=True, timeout=20, check=False)
            self.assertEqual(result.returncode, 0, result.stderr + result.stdout)
            decisions = json.loads(result.stdout)["verdicts"]
            self.assertEqual([d["errors"] for d in decisions], [[] for _ in expected])
            self.assertEqual([d["verdict"] for d in decisions], expected)

    def test_scope(self):
        proof = [event(0, "c", "check"), event(1, "c", "check", "checked")]
        for mismatch in ({"binding": "swapped"}, {"ticket": "other"}, {"session": "two"}):
            self.replay(proof + [event(2, "op", "operation", **mismatch)], ["allow", "deny"])
        self.replay(proof + [event(303, "op", "operation")], ["allow", "deny"])
        self.replay([proof[0], event(1, "c", "check", "rejected"), event(2, "op", "operation")],
                    ["allow", "deny"])

    def test_retry(self):
        start = [event(0, "c", "check"), event(1, "c", "check", "checked"),
                 event(2, "op", "operation")]
        retry = event(4, "retry", "operation")
        self.replay(start + [retry], ["allow", "allow", "deny"])
        for status in ("completed", "reconcile", "duplicate", "rejected"):
            self.replay(start + [event(3, "op", "operation", status), retry],
                        ["allow", "allow", "deny"])
        refused = start + [event(3, "op", "operation", "synthetic-429")]
        self.replay(refused + [event(4, "op", "operation")], ["allow", "allow", "deny"])
        second_refusal = event(5, "retry", "operation", "synthetic-429")
        self.replay(refused + [retry, second_refusal, event(6, "third", "operation")],
                    ["allow", "allow", "allow", "deny"])
        self.replay(refused + [retry, event(6, "again", "operation")],
                    ["allow", "allow", "allow", "deny"])

    def test_live_history_comparison(self):
        from history_check import compare_history, STEPS
        pins = {rule: "id-" + rule for _, _, rule in STEPS if rule}
        calls, events = [], []
        for i, (phase, verdict, rule) in enumerate(STEPS):
            call = dict(requestId="test-" + phase, awsRequest="aws-" + str(i),
                        sessionId="two" if phase == "other" else "one",
                        binding="changed" if phase == "swap" else "work")
            calls.append(call)
            events.append(dict(requestId=call["requestId"], awsRequest=call["awsRequest"],
                               clientSuppliedPolicySessionId=call["sessionId"], actorHash="trial",
                               temporal_evaluation_invoked=True, temporal_event_timestamp_ns=i + 1,
                               decision=verdict, determiningPolicies=[pins[rule]] if rule else []))

        def compare(rows):
            return compare_history(calls, rows, actor_hash="trial", policy_ids=pins)

        self.assertEqual(compare(events[::-1]), [])
        for rows in [events[:-1], events[:-1] + events[:1]]:
            with self.assertRaises(ValueError):
                compare(rows)
        for patch in [dict(actorHash="other"), dict(clientSuppliedPolicySessionId="wrong"),
                      dict(temporal_evaluation_invoked=False), dict(reason="Policy evaluation errors")]:
            with self.assertRaises(ValueError):
                compare([{**events[0], **patch}] + events[1:])
        self.assertEqual(compare(events[:-1] + [{**events[-1], "determiningPolicies": []}]), ["third"])
        events[3].update(decision="DENY", determiningPolicies=[])
        self.assertEqual(compare(events), ["refuse"])


if __name__ == "__main__":
    unittest.main()
