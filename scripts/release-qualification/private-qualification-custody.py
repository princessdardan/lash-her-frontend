"""Extract bounded private qualification evidence after OCI digest verification."""

import pathlib
import shutil
import sys
import tarfile


def unpack(archive, output):
    output = pathlib.Path(output)
    output.mkdir(mode=0o700)
    seen = set()
    total = 0
    with tarfile.open(archive, mode="r|gz") as stream:
        for member in stream:
            path = pathlib.PurePosixPath(member.name)
            if (path.is_absolute() or not path.parts or any(part in {".", ".."} for part in path.parts)
                    or path.parts[0] not in {"evidence", "sealed"} or path in seen or len(seen) >= 2048
                    or len(path.parts) > 12 or len(member.name) > 240):
                raise ValueError("Unsafe private custody entry")
            seen.add(path)
            target = output.joinpath(*path.parts)
            if member.isdir():
                target.mkdir(mode=0o700, parents=True, exist_ok=True)
                continue
            total += member.size
            if (not member.isfile() or member.size < 0 or member.size > 64 * 1024**2 or total > 512 * 1024**2):
                raise ValueError("Private custody size or type refused")
            target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
            with stream.extractfile(member) as source, target.open("xb") as handle:
                target.chmod(0o600)
                shutil.copyfileobj(source, handle, length=128 * 1024)
            if target.stat().st_size != member.size:
                raise ValueError("Private custody content length mismatch")
    if not seen:
        raise ValueError("Empty private custody archive")


if __name__ == "__main__":
    try:
        if len(sys.argv) != 3:
            raise ValueError("Invalid custody arguments")
        unpack(*sys.argv[1:])
    except Exception:
        sys.exit("Private qualification custody refused")
