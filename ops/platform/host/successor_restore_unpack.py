"""Unpack only ordinary PostgreSQL files into an exclusively owned work directory."""

import os
from pathlib import Path, PurePosixPath
import re
import sys
import tarfile


def prepare(archive, destination, postgres_uid=999, limit=32 * 1024 ** 3):
    destination.mkdir(mode=0o700)
    seen = set()
    total = 0
    with tarfile.open(archive, "r|gz") as package:
        for item in package:
            name = item.name.removeprefix("./")
            if name in (".", "") and item.isdir():
                continue
            path = PurePosixPath(name)
            if (path.is_absolute() or ".." in path.parts or str(path) != name or len(seen) >= 200_000
                    or not re.fullmatch(r"[A-Za-z0-9_./+-]{1,512}", name)
                    or name in seen or not (item.isdir() or item.isfile())
                    or item.sparse or item.size < 0 or (total := total + item.size) > limit):
                raise ValueError("Unsupported PostgreSQL archive entry")
            seen.add(name)
            output = destination / path
            if item.isdir():
                output.mkdir(mode=0o700, parents=True, exist_ok=True)
                continue
            output.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            with package.extractfile(item) as source, output.open("xb") as target:
                remaining = item.size
                while remaining:
                    block = source.read(min(remaining, 1024 * 1024))
                    if not block:
                        raise ValueError("Truncated PostgreSQL archive entry")
                    target.write(block)
                    remaining -= len(block)
            output.chmod(0o600)
    if not {"PG_VERSION", "global/pg_control", "backup_label", "backup_manifest"}.issubset(seen):
        raise ValueError("Incomplete PostgreSQL base backup")
    tablespaces = destination / "pg_tblspc"
    if ((destination / "PG_VERSION").read_bytes() != b"18\n" or
            (tablespaces.exists() and any(tablespaces.iterdir()))):
        raise ValueError("Unsupported PostgreSQL version or tablespaces")
    # The directory is owned exclusively by this process until the sandbox
    # starts. Refuse archive links above and preserve no supplied ownership.
    if postgres_uid is not None:
        for path in [*destination.rglob("*"), destination]:
            os.chown(path, postgres_uid, postgres_uid)


if __name__ == "__main__":
    if len(sys.argv) != 3 or os.geteuid() != 0:
        raise SystemExit(1)
    try:
        prepare(Path(sys.argv[1]), Path(sys.argv[2]))
    except (OSError, ValueError, tarfile.TarError):
        raise SystemExit("PostgreSQL restore archive refused") from None
