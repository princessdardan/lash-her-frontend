"""Extract the single small canonical schema receipt transferred from trusted CI."""

import hashlib
import io
import pathlib
import re
import stat
import sys
import zipfile


def extract(archive, expected_digest, output, name="frontend-migration-public-schema.json"):
    if name not in {"frontend-migration-public-schema.json", "frontend-migration-reuse.json"}:
        raise ValueError("unreviewed archive subject")
    if not re.fullmatch(r"sha256:[a-f0-9]{64}", expected_digest):
        raise ValueError("invalid archive hash")
    with pathlib.Path(archive).open("rb") as handle:
        data = handle.read(131_073)
    if not 0 < len(data) <= 131_072 or hashlib.sha256(data).hexdigest() != expected_digest[7:]:
        raise ValueError("archive digest or size refused")
    with zipfile.ZipFile(io.BytesIO(data), "r") as zipped:
        files = zipped.infolist()
        if len(files) != 1:
            raise ValueError("exactly one receipt required")
        member = files[0]
        mode = stat.S_IFMT(member.external_attr >> 16)
        if (member.filename != name or member.flag_bits & 1
                or mode not in {0, stat.S_IFREG} or not 0 < member.file_size <= 16_384):
            raise ValueError("receipt entry refused")
        with zipped.open(member) as source:
            receipt = source.read(16_385)
        if len(receipt) != member.file_size:
            raise ValueError("receipt contents changed")
    with pathlib.Path(output).open("xb") as handle:
        handle.write(receipt)


if __name__ == "__main__":
    try:
        if len(sys.argv) not in {4, 5}:
            raise ValueError("exact arguments required")
        extract(*sys.argv[1:])
    except Exception:
        sys.exit("Public migration fixture receipt extraction refused")
