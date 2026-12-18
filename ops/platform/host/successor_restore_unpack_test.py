import io
from pathlib import Path
import tarfile
import tempfile
import unittest

from successor_restore_unpack import prepare


class RestoreUnpackTest(unittest.TestCase):
    def test_base_archive_extraction(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            archive = root / "base.tar.gz"
            entries = {"PG_VERSION": b"18\n", "backup_manifest": b"manifest", "backup_label": b"base-backup",
                       "global/pg_control": b"postgres-control", "base/1/2": b"postgres-page"}
            with tarfile.open(archive, "w:gz") as package:
                info = tarfile.TarInfo(".")
                info.type = tarfile.DIRTYPE
                package.addfile(info)
                for name, raw in entries.items():
                    item = tarfile.TarInfo("./" + name)
                    item.size = len(raw)
                    package.addfile(item, io.BytesIO(raw))
            data = root / "data"
            prepare(archive, data, postgres_uid=None)
            self.assertEqual({name: (data / name).read_bytes() for name in entries}, entries)
            self.assertEqual((data / "base/1/2").stat().st_mode & 0o777, 0o600)
            with self.assertRaises(FileExistsError):
                prepare(archive, data, postgres_uid=None)

    def test_archive_rejects_links_path_escape_special_files_and_limits(self):
        for name, kind, length in [("../escape", tarfile.REGTYPE, 1), ("/absolute", tarfile.REGTYPE, 1),
                                   ("data", tarfile.SYMTYPE, 0), ("data", tarfile.LNKTYPE, 0),
                                   ("fifo", tarfile.FIFOTYPE, 0), ("large", tarfile.REGTYPE, 11)]:
            with self.subTest(name=name, kind=kind), tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                archive = root / "base.tar.gz"
                with tarfile.open(archive, "w:gz") as package:
                    item = tarfile.TarInfo(name)
                    item.type = kind
                    item.size = length
                    item.linkname = "../escape"
                    package.addfile(item, io.BytesIO(b"x" * length))
                with self.assertRaisesRegex(ValueError, "Unsupported PostgreSQL archive entry"):
                    prepare(archive, root / "data", postgres_uid=None, limit=10)
                self.assertFalse((root / "escape").exists())


if __name__ == "__main__":
    unittest.main()
