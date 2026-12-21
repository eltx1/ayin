import io
from pathlib import Path
import runpy
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import MagicMock

mod = runpy.run_path(str(Path(__file__).with_name("r2-archive.py")))
transfer = mod["transfer"]
bucket = mod["BUCKET"]
key = "postgresql/daily/2026/12/21/ayin-postgresql-20261221T031700Z-123456789abc.dump.age"


class Archive(unittest.TestCase):
    def test_scoped_ciphertext_and_sidecars(self):
        client = MagicMock()
        with TemporaryDirectory() as root:
            for suffix in ("", ".sha256", ".manifest.json"):
                file = Path(root) / ("data" + suffix)
                client.get_object.return_value = {"Body": io.BytesIO(b"fixture")}
                transfer(client, "get", bucket, key + suffix, file)
                self.assertEqual(file.read_bytes(), b"fixture")
                with self.assertRaises(FileExistsError):
                    transfer(client, "get", bucket, key + suffix, file)
                transfer(client, "put", bucket, key + suffix, file)
                event, handler = client.meta.events.register.call_args.args
                self.assertEqual(event, "before-sign.s3.PutObject")
                request = MagicMock()
                request.headers = {}
                handler(request)
                self.assertEqual(request.headers, {"If-None-Match": "*"})
            self.assertEqual(client.put_object.call_count, 3)

    def test_denied_operations(self):
        client = MagicMock()
        for op, target, name in [("get", "ayin-production-media", key),
                                 ("put", bucket, key + ".mp4"), ("delete", bucket, key),
                                 ("put", bucket, "../" + key)]:
            with self.assertRaises(ValueError):
                transfer(client, op, target, name, "unused")
        self.assertFalse(client.mock_calls)


if __name__ == "__main__":
    unittest.main()
