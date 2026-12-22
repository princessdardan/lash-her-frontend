"""Offline No Target regressions. Run with Python 3 and Dogwood 1.1.0 on PATH."""

import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest


HERE = Path(__file__).resolve().parent
SCHEMA = HERE / "actions.cedarschema"
DRAFT = HERE / "draft.dw"
CHECK = 'Pilot::Action::"CheckExpiredLaunch"'
OPERATION = 'Pilot::Action::"RemoveExpiredLaunch"'
WORKSPACE = 'Pilot::Workspace::"frontend"'
PRINCIPAL = 'Pilot::Operator::"one"'
FLAGS = "identity signedRelease exactArn ownership inventory expired cleanupEnabled".split()


def dogwood(command, *args):
    result = subprocess.run(
        ["dogwood", command, str(DRAFT), "--policy-schema", str(SCHEMA), *args, "--format", "json"],
        capture_output=True, text=True, timeout=20, check=False,
    )
    if result.returncode:
        raise RuntimeError(result.stderr + result.stdout)
    return json.loads(result.stdout)


def event(second, request_id, *, action=CHECK, binding="launch-a", session="one", passed=None):
    payload = ('{ region: "us-east-1", target: "ephemeral-staging", binding: '
               + json.dumps(binding) + ' }')
    scope = f"@{second} scope(principal: {PRINCIPAL}, resource: {WORKSPACE}) "
    ids = (f"callerPrincipal: {PRINCIPAL}, callerResource: {WORKSPACE}, "
           f"sessionId: {json.dumps(session)}, requestId: {json.dumps(request_id)}")
    if passed is None:
        context = f"request_context(sessionId: {json.dumps(session)}, input: {payload}) "
        return f"{scope}{context}{action}::request(input: {payload}, {ids})"
    flags = ", ".join(f"{flag}: {json.dumps(passed or i != 0)}" for i, flag in enumerate(FLAGS))
    return f"{scope}{action}::response(input: {payload}, output: {{ {flags} }}, {ids})"


def check(start=0, request_id="a", passed=True, **scope):
    return [event(start, request_id, **scope), event(start + 1, request_id, passed=passed, **scope)]


def operation(second=10, request_id="op", **scope):
    return event(second, request_id, action=OPERATION, **scope)


class PolicyTests(unittest.TestCase):
    def replay(self, events, *expected):
        # Keep malformed inputs intact. A denied request may be followed by a
        # synthetic response to ensure that even that response cannot grant access.
        with tempfile.TemporaryDirectory() as directory:
            log = Path(directory) / "trace.log"
            log.write_text("\n".join(events) + "\n")
            decisions = dogwood("replay", "--trace", str(log))["verdicts"]
        self.assertEqual([d["errors"] for d in decisions], [[] for _ in expected])
        self.assertEqual([d["verdict"] for d in decisions], list(expected))

    def test_schema_and_qualified_operation(self):
        self.assertTrue(dogwood("validate")["passed_without_warnings"])
        self.replay(check() + [operation()], "allow", "allow")
        self.replay([operation()], "deny")

    def test_adapter_identifiers(self):
        # Run the real adapter against fixture providers. Only the identifiers
        # come from the adapter. The evidence flags are synthetic No Target data.
        result = subprocess.run(
            ["node", "--test", "--test-reporter=tap",
             "--test-name-pattern=expiry adapter identifiers", "ops/platform/ephemeral-expiry.test.mjs"],
            cwd=HERE.parents[1], env={"PATH": os.environ["PATH"]},
            text=True, capture_output=True, timeout=40, check=False,
        )
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        prefix = "# adapter-identifiers "
        rows = [json.loads(line[len(prefix):]) for line in result.stdout.splitlines()
                if line.startswith(prefix)]
        self.assertEqual(len(rows), 1)
        ids = rows[0]
        session, binding = ids["sessionId"], ids["binding"]
        inspection, action = ids["checkRequestId"], ids["operationRequestId"]
        self.assertRegex(session, r"^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$")
        self.assertRegex(binding, r"^[a-f0-9]{64}$")
        self.assertEqual(len({inspection, action, session, binding}), 4)
        for value in [inspection, action]:
            self.assertRegex(value, r"^[a-z0-9-]{1,128}$")
        scope = {"binding": binding, "session": session}
        proof = check(request_id=inspection, **scope)
        request = operation(request_id=action, **scope)
        self.replay(proof + [request], "allow", "allow")
        self.replay(proof + [operation(request_id=inspection, **scope)], "allow", "deny")
        self.replay(proof + check(3, inspection, False, **scope) + [request], "allow", "deny", "deny")
        self.replay(proof + [request, operation(11, action, **scope)], "allow", "allow", "deny")

    def test_empty_identifiers(self):
        for scope in ({"binding": ""}, {"session": ""}):
            with self.subTest(scope=scope):
                self.replay(check(**scope) + [operation(**scope)], "deny", "deny")
                self.replay(check() + [operation(**scope)], "allow", "deny")
        self.replay(check(request_id="") + [operation()], "deny", "deny")
        self.replay(check() + [operation(request_id="")], "allow", "deny")

    def test_reused_check_cannot_revive_or_replace_evidence(self):
        for first, second in [(True, False), (False, True), (True, True)]:
            with self.subTest(first=first, second=second):
                self.replay(check(passed=first) + check(3, passed=second) + [operation()],
                            "allow", "deny", "deny")
        self.replay(check() + [event(3, "a"), operation()], "allow", "deny", "deny")
        self.replay([event(0, "a")] + check(2, passed=False)
                    + [event(4, "a", passed=True), operation()], "allow", "deny", "deny")

    def test_bad_response_history(self):
        self.replay(check() + [event(4, "a", passed=False), operation()], "allow", "deny")
        self.replay([event(0, "a", passed=True), event(1, "a"), operation()], "allow", "deny")
        self.replay([event(0, "a"), event(1, "b", passed=True), operation()], "allow", "deny")

    def test_operation_id_cannot_collide(self):
        self.replay(check() + [operation(request_id="a")], "allow", "deny")
        self.replay(check() + [operation(2)] + check(3, "b", binding="other")
                    + [operation(binding="other")], "allow", "allow", "allow", "deny")

    def test_new_check_with_distinct_id_supersedes_previous_result(self):
        self.replay(check() + check(3, "b", False) + [operation()], "allow", "allow", "deny")
        self.replay(check(passed=False) + check(3, "b") + [operation()], "allow", "allow", "allow")
        self.replay(check() + [event(3, "b"), operation()], "allow", "allow", "deny")
        self.replay(check() + check(2, "a", False) + check(5, "c") + [operation()],
                    "allow", "deny", "allow", "allow")

    def test_scope_freshness_and_replay(self):
        self.replay(check() + [operation(session="another")], "allow", "deny")
        self.replay(check() + [operation(binding="another")], "allow", "deny")
        self.replay(check() + [operation(601)], "allow", "allow")
        self.replay(check() + [operation(602)], "allow", "deny")
        self.replay(check() + [operation(), operation(11, "retry")], "allow", "allow", "deny")


if __name__ == "__main__":
    unittest.main()
