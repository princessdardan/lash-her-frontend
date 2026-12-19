"""Extract the pinned Debian libc6 package without changing its package identity."""

import hashlib
import json
from pathlib import Path
import shutil
import subprocess
import tempfile


def main():
    lock = json.loads(Path(__file__).with_name("libc6-inputs.lock.json").read_text())
    for name, expected in lock["conversionScope"].items():
        if hashlib.sha256(Path(__file__).with_name(name).read_bytes()).hexdigest() != expected:
            raise SystemExit("libc6 converter scope input mismatch")
    architecture = subprocess.check_output(["dpkg", "--print-architecture"], text=True).strip()
    source = lock["architectures"].get(architecture)
    if source is None:
        raise SystemExit(f"No pinned Debian libc6 package for {architecture}")
    with tempfile.TemporaryDirectory(prefix="libc6-") as directory:
        archive = Path(directory) / "libc6.deb"
        control = Path(directory) / "control"
        subprocess.run([
            "curl", "--fail", "--silent", "--show-error", "--location",
            "--proto", "=https", "--proto-redir", "=https", "--retry", "2",
            "--max-time", "120", source["url"], "--output", str(archive),
        ], check=True)
        with archive.open("rb") as package:
            if hashlib.file_digest(package, "sha256").hexdigest() != source["sha256"]:
                raise SystemExit("Debian libc6 package checksum mismatch")
        identity = subprocess.check_output([
            "dpkg-deb", "--showformat=${Package} ${Version} ${Architecture}", "--show", archive,
        ], text=True).strip()
        if identity != f'libc6 {lock["version"]} {architecture}':
            raise SystemExit("Debian libc6 package identity mismatch")

        rootfs = Path("/rootfs")
        subprocess.run(["dpkg-deb", "--extract", archive, rootfs], check=True)
        subprocess.run(["dpkg-deb", "--control", archive, control], check=True)
        status = rootfs / "var/lib/dpkg/status.d"
        status.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(control / "control", status / "libc6")
        shutil.copyfile(control / "md5sums", status / "libc6.md5sums")


if __name__ == "__main__":
    main()
