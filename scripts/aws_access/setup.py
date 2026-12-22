"""Install the local Codex AWS settings without replacing unrelated configuration."""
import json
import os
from pathlib import Path
import tempfile
import tomllib

ROOT = Path(__file__).resolve().parents[2]
PROFILE = "lash-her-deploy"
REGION = "us-east-1"
PROXY = "mcp-proxy-for-aws@2.0.1"
# The managed MCP runtime is separate from the target region of every AWS call.
ENDPOINT = "https://aws-mcp.us-west-2.api.aws/mcp"
ARGS = [PROXY, ENDPOINT, "--metadata", "INSTALL_SOURCE=aws-cli", f"AWS_REGION={REGION}", "--profile", PROFILE]
HEADER = "mcp_optional_startup_grace_ms = 15000\n"
SERVER = f"""
[mcp_servers.aws-mcp]
command = "uvx"
args = {json.dumps(ARGS)}
startup_timeout_sec = 30
required = false
"""


def install(root):
    directory = root / ".codex"
    path = directory / "config.toml"
    if directory.is_symlink() or path.is_symlink():
        raise ValueError("Refusing a linked Codex configuration")
    directory.mkdir(mode=0o700, exist_ok=True)
    original = path.read_bytes() if path.exists() else b""
    current = tomllib.loads(original.decode())
    server = current.get("mcp_servers", {}).get("aws-mcp")
    if server is not None and server != tomllib.loads(SERVER)["mcp_servers"]["aws-mcp"]:
        raise ValueError("Existing project aws-mcp settings differ. Review before merging.")
    grace = current.get("mcp_optional_startup_grace_ms")
    if grace is not None and grace != 0 and grace < 15000:
        raise ValueError("Existing project MCP grace period is under 15 seconds. Review before merging.")
    updated = (HEADER.encode() if grace is None else b"") + original
    if server is None:
        updated += SERVER.encode()
    if updated == original:
        return
    tomllib.loads(updated.decode())
    with tempfile.NamedTemporaryFile(dir=directory, delete=False) as handle:
        handle.write(updated)
    try:
        os.replace(handle.name, path)
    finally:
        Path(handle.name).unlink(missing_ok=True)


if __name__ == "__main__":
    try:
        install(ROOT)
    except (OSError, ValueError, TypeError) as error:
        if type(error) is ValueError:
            raise SystemExit(str(error)) from None
        raise SystemExit("Check write access and TOML syntax in .codex/config.toml") from None
    print("AWS MCP settings ready. Start a new Codex session in this trusted checkout.")
