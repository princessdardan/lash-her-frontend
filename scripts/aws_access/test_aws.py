"""Offline coverage only. No AWS access, Codex process or real credentials required."""
import contextlib
import io
import json
from pathlib import Path
import tempfile
import tomllib
import unittest
from unittest.mock import Mock, patch

import doctor
import setup

IDENTITY = {"Account": "691588646557",
            "Arn": "arn:aws:sts::691588646557:assumed-role/LashHerDeploymentRole/test"}
CALL = {"service": "sts", "operation": "GetCallerIdentity", "status": "success"}


def response(**overrides):
    data = {"status": "success", "return_value": IDENTITY, "api_calls": [CALL], **overrides}
    return {"content": [{"text": json.dumps(data)}]}


class SetupTests(unittest.TestCase):
    def test_private_configuration_preserved_and_idempotent(self):
        with tempfile.TemporaryDirectory() as base:
            root = Path(base)
            config = root / ".codex/config.toml"
            config.parent.mkdir()
            original = b'# existing\n[mcp_servers.example]\ncommand = "placeholder"\n'
            config.write_bytes(original)
            setup.install(root)
            first = config.read_bytes()
            setup.install(root)
            self.assertEqual(config.read_bytes(), first)
            self.assertIn(original, first)
            settings = tomllib.loads(first.decode())
            self.assertEqual(settings["mcp_optional_startup_grace_ms"], 15000)
            server = settings["mcp_servers"]["aws-mcp"]
            self.assertFalse(server["required"])
            self.assertIn("AWS_REGION=us-east-1", server["args"])
            self.assertIn("https://aws-mcp.us-west-2.api.aws/mcp", server["args"])
            self.assertIn('region_name="us-east-1"', doctor.IDENTITY_SCRIPT)
            cfg = {"enabled": True, "startup_timeout_sec": server["startup_timeout_sec"],
                   "transport": {"type": "stdio", **server}}
            doctor.check_settings(cfg)
            cfg["transport"]["args"][-1] = "default"
            with self.assertRaises(doctor.Failure):
                doctor.check_settings(cfg)

    def test_conflicting_or_invalid_settings_are_untouched(self):
        with tempfile.TemporaryDirectory() as base:
            config = Path(base) / ".codex/config.toml"
            config.parent.mkdir()
            for original in ["[mcp_servers.aws-mcp]", "bad toml", "mcp_optional_startup_grace_ms = 1"]:
                config.write_text(original)
                with self.assertRaises(ValueError):
                    setup.install(Path(base))
                self.assertEqual(config.read_text(), original)


class IdentityTests(unittest.TestCase):
    def test_wrong_role_or_account_refused(self):
        for old, new in [("691588646557", "000000000000"), ("DeploymentRole", "DeploymentRoleExtra")]:
            with self.assertRaises(doctor.Failure):
                doctor.verify_identity({**IDENTITY, "Arn": IDENTITY["Arn"].replace(old, new)})
        with self.assertRaises(doctor.Failure):
            doctor.verify_identity({**IDENTITY, "Account": "000000000000"})

    def test_api_evidence_required(self):
        for calls in [None, [], [dict(CALL, operation="AssumeRole")],
                      [dict(CALL, status="failed")], [CALL, CALL]]:
            with self.assertRaises(doctor.Failure):
                doctor.check_mcp(Mock(return_value=response(api_calls=calls)), "test")

    def test_bounded_transient_read_recovery(self):
        request = Mock(side_effect=[response(status="error", error="An internal error occurred."),
                                    {"isError": True, "content": [{"text": "timed out"}]}, response()])
        delays = []
        with contextlib.redirect_stdout(io.StringIO()):
            doctor.check_identity("MCP", lambda: doctor.check_mcp(request, "test"), delays.append)
        self.assertEqual(delays, [1, 2])
        self.assertEqual(request.call_count, 3)
        for call in request.call_args_list:
            method, params = call.args
            self.assertEqual(method, "mcpServer/tool/call")
            self.assertEqual(params["arguments"]["code"], doctor.IDENTITY_SCRIPT)
            self.assertIn(".get_caller_identity()", doctor.IDENTITY_SCRIPT)

    def test_no_unbounded_retries_or_denial_retries(self):
        for reason, expected in [("Throttling", 3), ("AccessDenied timeout", 1),
                                 ("Token expired", 1), ("unrecognized error", 1)]:
            request = Mock(return_value=response(status="error", error=reason))
            with self.assertRaises(doctor.Failure), contextlib.redirect_stdout(io.StringIO()):
                doctor.check_identity("MCP", lambda: doctor.check_mcp(request, "test"), Mock())
            self.assertEqual(request.call_count, expected)

    def test_cli_failure_does_not_hide_mcp_or_echo_diagnostics(self):
        output = io.StringIO()
        failed = Mock(returncode=1, stderr=b"Could not connect to the endpoint URL: PRIVATE")
        with patch("doctor.subprocess.run", return_value=failed) as run, patch("doctor.mcp") as mcp, \
                contextlib.redirect_stdout(output):
            self.assertEqual(doctor.main(), 1)
        self.assertIn("network", output.getvalue())
        self.assertNotIn("PRIVATE", output.getvalue())
        self.assertEqual(run.call_args.args[0][:3], ["aws", "sts", "get-caller-identity"])
        self.assertEqual(run.call_args.kwargs["env"]["AWS_MAX_ATTEMPTS"], "1")
        mcp.assert_called_once()

    def test_missing_project_skill_or_stale_tool_catalog(self):
        cwd = str(doctor.ROOT)
        skill = {"enabled": True, "name": "lash-her-aws",
                 "path": str(doctor.ROOT / ".agents/skills/lash-her-aws/SKILL.md")}
        for skills, tools in [([], {doctor.TOOL: {}}), ([skill], {})]:
            request = Mock(side_effect=[{}, {}, {"data": [{"skills": skills}]},
                                        {"thread": {"id": "test"}, "instructionSources": [cwd + "/AGENTS.md"]},
                                        {"data": [{"name": "aws-mcp", "tools": tools}]}])
            with self.assertRaises(doctor.Failure), contextlib.redirect_stdout(io.StringIO()):
                doctor.start_session(request)


if __name__ == "__main__":
    unittest.main()
