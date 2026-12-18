from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import release
from successor_runtime import changed_api_stages, overlay_bytes, review_upgrade


class SuccessorRuntimeTest(unittest.TestCase):
    def test_only_changed_api_services_are_recreated(self):
        with tempfile.TemporaryDirectory() as path:
            root = Path(path)
            source, prior = root / "new", root / "old"
            for base in (source, prior):
                (base / "configuration").mkdir(parents=True)
                for service in release.ENV_FILES:
                    (base / "configuration" / (service + ".env")).write_text("owned.fixture\n")
            old = {"artifacts": {"gateway": {"image": "old-gateway"}, "courseRuntime": {"image": "old-course"},
                                 "communityRuntime": {"image": "old-community"}}}
            new = {"artifacts": {**old["artifacts"], "courseRuntime": {"image": "new-course"}}}
            self.assertEqual(changed_api_stages(new, old, source, prior),
                             (("course-api",), ("course-snapshot", "course-media", "course-export-cleanup"), ("course-publisher",)))
            self.assertEqual(changed_api_stages(old, old, source, prior), ())
            (source / "configuration" / "community-worker.env").write_text("different.fixture\n")
            self.assertEqual(changed_api_stages(old, old, source, prior), (("community-worker",),))

    def test_predecessor_can_only_enroll_explicitly_and_gateway_change_refuses(self):
        import hashlib
        with tempfile.TemporaryDirectory() as path:
            root = Path(path)
            config = root / "configuration"
            config.mkdir()
            overlay = b"reviewed overlay"
            (root / "compose.production-postgres.yaml").write_bytes(overlay)
            (config / "gateway.json").write_bytes(b"reviewed gateway")
            images = {"gateway": "old-gateway", "courseRuntime": "old-course", "communityRuntime": "old-community"}
            old = {"releaseId": "p1-49943092182-1", "runtime": {}, "artifacts": {
                name: {"image": value} for name, value in images.items()}}
            pin = "sha256:" + hashlib.sha256(overlay).hexdigest()
            baseline = {"releaseId": old["releaseId"], "apiImages": images, "productionPostgresComposeSha256": pin,
                        "gatewayConfigSha256": hashlib.sha256(b"reviewed gateway").hexdigest()}
            self.assertEqual(overlay_bytes(root, old, baseline), overlay)
            with self.assertRaisesRegex(ValueError, "PREDECESSOR_OVERLAY"):
                overlay_bytes(root, old)
            with self.assertRaisesRegex(ValueError, "PREDECESSOR_OVERLAY"):
                overlay_bytes(root, {**old, "releaseId": "p1-100-1"}, baseline)
            new = {"runtime": {"productionPostgresComposeSha256": pin},
                   "artifacts": {**old["artifacts"], "gateway": {"image": "new-gateway"}}}
            with patch("successor_runtime.relay_bytes", return_value=b'[]'):
                with self.assertRaisesRegex(ValueError, "LIVE_GATEWAY_OR_RELAY_CHANGE"):
                    review_upgrade(new, root, old, root, baseline)


if __name__ == "__main__":
    unittest.main()
