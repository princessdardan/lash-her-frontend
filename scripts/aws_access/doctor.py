"""Read-only AWS access checks. Never print child-process output or configuration."""
import json
import os
import queue
import re
import shutil
import subprocess
import sys
import threading
import time

from setup import ARGS, PROFILE, REGION, ROOT

ACCOUNT = "691588646557"
ROLE = "LashHerDeploymentRole"
SERVER = "aws-mcp"
TOOL = "aws___run_script"
IDENTITY_SCRIPT = f"""import boto3
result = boto3.client("sts", region_name="{REGION}").get_caller_identity()
result = {{"Account": result["Account"], "Arn": result["Arn"]}}
result"""
CLI = ["aws", "sts", "get-caller-identity", "--profile", PROFILE, "--region", REGION,
       "--output", "json", "--no-cli-pager", "--no-cli-auto-prompt"]


class Failure(Exception):
    """Only safe, locally defined messages may reach the terminal."""


class Transient(Failure):
    pass


def diagnose(message):
    text = str(message).lower()
    if any(s in text for s in ("accessdenied", "access denied", "unauthorized", "forbidden", "403")):
        raise Failure("Access denied. Check role and action permissions.")
    if any(s in text for s in ("expired", "invalidgrant", "aws login", "refresh token", "invalidclienttokenid")):
        raise Failure("Check the source login session before renewing it.")
    if any(s in text for s in ("profile", "unable to locate credentials", "nocredentials")):
        raise Failure("Check the named deployment profile and its source profile.")
    if any(s in text for s in ("operation not permitted", "permission denied", "endpoint url",
                               "could not connect", "dns", "name resolution", "network is unreachable")):
        raise Failure("Check sandbox, cache permissions and network access.")
    if "internal error" in text:
        raise Transient("Service returned an internal error.")
    if "timed out" in text or "timeout" in text:
        raise Transient("Transport timed out.")
    if "throttl" in text:
        raise Transient("Request throttled.")
    if any(s in text for s in ("temporarily unavailable", "connection reset", "serviceunavailable")):
        raise Transient("Transient connection failure.")
    raise Failure("Unexpected error. Check local tooling and the AWS service status.")


def verify_identity(data):
    prefix = f"arn:aws:sts::{ACCOUNT}:assumed-role/{ROLE}/"
    if (data.get("Account") != ACCOUNT or
            not re.fullmatch(re.escape(prefix) + r"[\w+=,.@-]{2,64}", data.get("Arn", ""), re.ASCII)):
        raise Failure("Unexpected AWS account or role. Stop AWS work.")


def run_json(command):
    try:
        result = subprocess.run(command, capture_output=True, timeout=25, check=False,
                                env={**os.environ, "AWS_MAX_ATTEMPTS": "1", "AWS_IGNORE_CONFIGURED_ENDPOINT_URLS": "true"})
    except subprocess.TimeoutExpired:
        raise Transient("Local command timed out.") from None
    if result.returncode:
        diagnose(result.stderr)
    return json.loads(result.stdout)


def check_settings(config):
    transport = config["transport"]
    if (not config["enabled"] or transport["type"] != "stdio" or transport["command"] != "uvx"
            or transport["args"] != ARGS
            or (config["startup_timeout_sec"] or 0) < 30):
        raise Failure("Unexpected Codex AWS configuration. Check project trust and npm run aws:setup.")


class Codex:
    """A fresh app-server connection. No model turn or shell command is submitted."""
    def __init__(self):
        self.child = subprocess.Popen(["codex", "app-server"], cwd=ROOT, stdin=subprocess.PIPE,
                                      stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        self.lines = queue.Queue()
        self.seq = 0
        threading.Thread(target=self.read, daemon=True).start()

    def read(self):
        for line in self.child.stdout:
            self.lines.put(line)
        self.lines.put(None)

    def close(self):
        try:
            self.child.stdin.close()
        except BrokenPipeError:
            pass
        try:
            self.child.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.child.kill()
            self.child.wait()
        self.child.stdout.close()

    def request(self, method, params, timeout=45):
        self.seq += 1
        packet = {"method": method, "params": params}
        if method != "initialized":
            packet["id"] = self.seq
        self.child.stdin.write(json.dumps(packet).encode() + b"\n")
        self.child.stdin.flush()
        if "id" not in packet:
            return
        deadline = time.monotonic() + timeout
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise Transient("Codex request timed out.")
            try:
                line = self.lines.get(timeout=remaining)
            except queue.Empty:
                raise Transient("Codex request timed out.") from None
            if not line:
                raise Failure("Codex stopped. Check config and sandbox access.")
            response = json.loads(line)
            if "method" in response and "id" in response:
                raise Failure("Codex requested interaction. Check the MCP server in an interactive session.")
            if "method" in response or response.get("id") != self.seq:
                continue
            if "error" in response:
                diagnose(response["error"])
            return response["result"]


def start_session(request):
    request("initialize", {"clientInfo": {"name": "lash_aws_doctor", "version": "1.0"},
                           "capabilities": {"experimentalApi": True}})
    request("initialized", {})
    cwd = str(ROOT)
    skills = request("skills/list", {"cwds": [cwd], "forceReload": True})["data"][0]["skills"]
    path = ROOT / ".agents/skills/lash-her-aws/SKILL.md"
    if not any(s["enabled"] and s["name"] == "lash-her-aws" and s["path"] == str(path) for s in skills):
        raise Failure("Project skill missing or disabled. Check checkout trust and skill discovery.")
    print("PASS Codex discovered the project skill")
    thread = request("thread/start", {"cwd": cwd, "ephemeral": True, "sandbox": "read-only",
                                      "approvalPolicy": "never"})
    if str(ROOT / "AGENTS.md") not in thread["instructionSources"]:
        raise Failure("Codex did not load the project AGENTS.md.")
    thread_id = thread["thread"]["id"]
    servers = request("mcpServerStatus/list", {"threadId": thread_id, "serverName": SERVER})["data"]
    if not any(s["name"] == SERVER and TOOL in s["tools"] for s in servers):
        raise Failure("AWS tools unavailable. Check uvx, network, MCP startup and project trust.")
    print("PASS Fresh Codex thread discovered AWS MCP")
    return thread_id


def check_mcp(request, thread_id):
    reply = request("mcpServer/tool/call", {"threadId": thread_id, "server": SERVER,
                    "tool": TOOL, "arguments": {"code": IDENTITY_SCRIPT}}, timeout=65)
    if reply.get("isError"):
        diagnose(reply["content"])
    data = json.loads(reply["content"][0]["text"])
    if data.get("status") != "success" or data.get("error"):
        diagnose(data.get("error"))
    calls = data.get("api_calls") or []
    if len(calls) != 1 or any(calls[0].get(k) != v for k, v in
                              {"service": "sts", "operation": "GetCallerIdentity", "status": "success"}.items()):
        raise Failure("MCP did not confirm a successful STS identity read.")
    verify_identity(data["return_value"])


def check_identity(label, read, sleep=time.sleep):
    for attempt in range(1, 4):
        try:
            read()
            print(f"PASS {label} {ACCOUNT} {ROLE} {REGION} (attempt {attempt})")
            return
        except Transient as error:
            if attempt == 3:
                raise
            print(f"RETRY {label} {error} Waiting {attempt}s")
            sleep(attempt)


def cli():
    check_identity("CLI", lambda: verify_identity(run_json(CLI)))


def mcp():
    check_settings(run_json(["codex", "mcp", "get", SERVER, "--json"]))
    if not shutil.which("uvx"):
        raise Failure("uvx missing from PATH.")
    session = Codex()
    try:
        thread_id = start_session(session.request)
        check_identity("MCP", lambda: check_mcp(session.request, thread_id))
    finally:
        session.close()


def main():
    failed = False
    for name, check in [("CLI", cli), ("Codex/MCP", mcp)]:
        try:
            check()
            continue
        except Failure as error:
            print(f"FAIL {name} {error}")
        except FileNotFoundError:
            print(f"FAIL {name} Missing executable. Check PATH.")
        except (OSError, ValueError, KeyError, IndexError, TypeError, AttributeError):
            print(f"FAIL {name} Check sandbox access, tool versions and response format.")
        failed = True
    return int(failed)


if __name__ == "__main__":
    sys.exit(main())
