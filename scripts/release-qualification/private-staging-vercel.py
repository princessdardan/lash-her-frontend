"""Bounded transport for the public Vercel prebuild. Never extract archive metadata directly."""

import hashlib
import os
import pathlib
import resource
import shutil
import stat
import sys
import tarfile

MAX_CONTENT = 3 * 1024**3 + 16384
MAX_ARCHIVE = 3 * 1024**3 + 192 * 1024**2
MAX_ENTRIES = 150000


def require(ok):
    if not ok:
        raise ValueError("Invalid staging prebuild")


def digest(handle):
    handle.seek(0)
    h = hashlib.sha256()
    for chunk in iter(lambda: handle.read(1024 * 1024), b""):
        h.update(chunk)
    handle.seek(0)
    return "sha256:" + h.hexdigest()


def pack(root, path):
    with path.open("xb+") as output:
        with tarfile.open(fileobj=output, mode="w") as archive:
            archive.add(root / "receipt.json", arcname="receipt.json")
            archive.add(root / "upload", arcname="upload")
        require(0 < output.tell() <= MAX_ARCHIVE)
        print(digest(output))


def unpack(root, path, expected):
    seen, links = set(), []
    total = 0
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as source:
        info = os.fstat(fd)
        require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and 0 < info.st_size <= MAX_ARCHIVE)
        require(digest(source) == expected)
        with tarfile.open(fileobj=source, mode="r:") as archive:
            for item in archive:
                name = item.name
                parts = name.split("/")
                require(0 < len(name) <= 4096 and len(parts) <= 128 and "\\" not in name)
                require(all(part not in ("", ".", "..") for part in parts))
                require(name not in seen and len(seen) < MAX_ENTRIES)
                require(item.mode & ~0o777 == 0 and not item.sparse)
                if name == "receipt.json":
                    require(item.isreg() and 0 < item.size <= 4096)
                else:
                    require(parts[0] == "upload")
                    if len(parts) == 1:
                        require(item.isdir() and item.mode == 0o700)
                target = root.joinpath(*parts)
                # Parents must already exist and be real directories. Link creation is deferred.
                require(target.parent.is_dir())
                seen.add(name)
                if item.isdir():
                    require(item.size == 0 and item.mode & 0o700 == 0o700)
                    target.mkdir(mode=0o700)
                    target.chmod(item.mode)
                elif item.issym():
                    require(parts[:3] == ["upload", ".vercel", "output"] and len(parts) > 3)
                    require(item.size == 0 and 0 < len(item.linkname) <= 4096 and not os.path.isabs(item.linkname))
                    links.append((target, item.linkname))
                else:
                    total += item.size
                    require(item.type in (tarfile.REGTYPE, tarfile.AREGTYPE) and item.size >= 0 and total <= MAX_CONTENT)
                    with archive.extractfile(item) as src, target.open("xb") as dst:
                        shutil.copyfileobj(src, dst, length=128 * 1024)
                    require(target.stat().st_size == item.size)
                    target.chmod(item.mode)
        require("receipt.json" in seen and "upload" in seen)
        require(digest(source) == expected)
    output = root / "upload" / ".vercel" / "output"
    for target, link in links:
        # No link may resolve outside the output tree, even before other links are installed.
        require(pathlib.Path(os.path.normpath(target.parent / link)).is_relative_to(output))
        target.symlink_to(link)
    for target, _ in links:
        require(target.resolve(strict=True).is_relative_to(output))


if __name__ == "__main__":
    try:
        os.umask(0o077)
        if sys.platform.startswith("linux"):
            resource.setrlimit(resource.RLIMIT_AS, (512 * 1024**2,) * 2)
        resource.setrlimit(resource.RLIMIT_FSIZE, (MAX_ARCHIVE,) * 2)
        action, directory, file, *args = sys.argv[1:]
        root = pathlib.Path(directory)
        if action == "pack" and not args:
            pack(root, pathlib.Path(file))
        elif action == "unpack" and len(args) == 1:
            unpack(root, pathlib.Path(file), args[0])
        else:
            raise ValueError()
    except Exception:
        sys.exit("Private Vercel transport refused")
