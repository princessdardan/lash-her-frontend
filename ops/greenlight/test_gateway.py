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
        self.replay(refused + [retry, event(6, "again", "operation")],
                    ["allow", "allow", "allow", "deny"])


if __name__ == "__main__":
    unittest.main()
