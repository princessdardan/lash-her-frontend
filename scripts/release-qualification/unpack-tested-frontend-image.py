"""Read a single image tar from a size- and digest-pinned Actions archive."""
import hashlib
import os
import re
import shutil
import stat
import sys
from zipfile import ZipFile

MAX_BYTES = 512 * 1024 * 1024


def unpack(source, destination, checksum, size):
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", checksum) or not 0 < size <= MAX_BYTES:
        raise ValueError
    with open(source, "rb") as compressed:
        if os.fstat(compressed.fileno()).st_size != size:
            raise ValueError
        if hashlib.file_digest(compressed, "sha256").hexdigest() != checksum[7:]:
            raise ValueError
        compressed.seek(0)
        with ZipFile(compressed) as archive:
            members = archive.infolist()
            if len(members) != 1:
                raise ValueError
            member = members[0]
            if (member.filename != "image.tar" or member.flag_bits & 1
                    or stat.S_IFMT(member.external_attr >> 16) not in (0, stat.S_IFREG)
                    or not 0 < member.file_size <= MAX_BYTES):
                raise ValueError
            with archive.open(member) as contents, open(destination, "xb") as output:
                shutil.copyfileobj(contents, output)
                if output.tell() != member.file_size:
                    raise ValueError


if __name__ == "__main__":
    try:
        unpack(*sys.argv[1:4], int(sys.argv[4]))
    except Exception:
        sys.exit("TESTED_FRONTEND_IMAGE_DOWNLOAD_REFUSED")
