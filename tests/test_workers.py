"""(ai) Checks that the sample server serves exactly as many visitors at once as asked: python3 -m unittest discover tests"""

import collections
import http.client
import shutil
import sys
import tempfile
import types
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

import loadtest as lt  # noqa: E402

PORT = 8899


def who_answers(_):
    c = http.client.HTTPConnection("127.0.0.1", PORT, timeout=30)
    c.request("GET", "/")
    body = c.getresponse().read().decode()
    c.close()
    return body


class Workers(unittest.TestCase):
    def test_count_is_exact(self):
        for workers in (1, 2, 3, 4, 8):
            with self.subTest(workers=workers):
                folder = Path(tempfile.mkdtemp(dir=str(lt.RUN)))
                servers = lt.Servers.__new__(lt.Servers)
                servers.a, servers.procs = types.SimpleNamespace(host="127.0.0.1"), []
                try:
                    router = folder / "vendor/laravel/framework/src/Illuminate/Foundation/resources/server.php"
                    router.parent.mkdir(parents=True)
                    router.write_text("<?php if ($_SERVER['REQUEST_URI'] !== '/up') { usleep(200000); } echo getmypid();")
                    (folder / "public").mkdir()
                    servers.spawn("site", folder, PORT, workers, {}, folder)
                    servers.wait_for(PORT, "/up")
                    with ThreadPoolExecutor(workers * 6) as pool:
                        seen = collections.Counter(pool.map(who_answers, range(workers * 6)))
                    self.assertEqual(len(seen), workers)
                finally:
                    servers.stop()
                    shutil.rmtree(str(folder))


if __name__ == "__main__":
    unittest.main()
