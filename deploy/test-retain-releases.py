import importlib.util
import os
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

spec = importlib.util.spec_from_file_location('retain', Path(__file__).with_name('retain-releases.py'))
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)


class Retention(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name).resolve()
        self.repo = self.home / "source"
        self.repo.mkdir()
        self.root = self.home / 'htdocs/releases'
        self.root.mkdir(parents=True)
        r.git(self.repo, 'init', '-q', '-b', 'main')
        (self.repo / "server.js").write_text('sample')
        (self.repo / "link").symlink_to('server.js')
        r.git(self.repo, 'add', '.')
        r.git(self.repo, '-c', 'user.name=Fixture', '-c', 'user.email=t@invalid.test', 'commit', '-qm', 'init')
        self.sha = r.git(self.repo, 'rev-parse', 'HEAD').strip().decode()
        self.releases = []
        for i in range(10):
            path = self.root / ('202612%02dT010203Z-' % (i+1) + self.sha[:12])
            r.git(self.home, "clone", "-q", "--no-local", str(self.repo), str(path))
            r.git(path, 'checkout', '--detach', self.sha)
            (path / "node_modules").mkdir()
            (path / "node_modules/link").symlink_to(self.repo)
            self.releases.append(path)
        self.current = self.root.parent / "current"
        self.current.symlink_to(self.releases[-1])
        r.healthy = lambda: None

    def test_history_safety_and_repeatability(self):
        (self.releases[1]/'.env').write_text('preserve')
        (self.releases[2]/'server.js').write_text('edited')
        (self.root/'20251201T010203Z-111111111111').symlink_to(self.repo)
        (self.root/'not-a-release').mkdir()
        r.prune(self.home, self.releases[4])
        self.assertTrue(all(x.exists() for x in self.releases))
        r.prune(self.home, self.releases[4], True, 1)
        self.assertFalse(self.releases[0].exists())
        self.assertTrue(self.releases[3].exists())
        r.prune(self.home, self.releases[4], True)
        self.assertFalse(self.releases[3].exists())
        self.assertTrue(all(self.releases[i].exists() for i in (1, 2, 4, 5, 6, 7, 8, 9)))
        self.assertTrue((self.repo/'server.js').is_file())
        self.assertEqual(r.git(self.home/'.release-sources.git','show',self.sha+':server.js'),b'sample')
        self.assertTrue((self.root/'not-a-release').exists())

    def test_rollback_and_open_files(self):
        self.current.unlink()
        self.current.symlink_to(self.releases[3])
        with (self.releases[0]/'server.js').open():
            r.prune(self.home, apply=True)
        self.assertTrue(self.releases[0].exists())
        self.assertFalse(self.releases[1].exists())
        self.assertTrue(all(x.exists() for x in self.releases[3:]))

    def test_batch_must_match_preview_and_active_version(self):
        r.prune(self.home, preview=True)
        plan = self.home / '.release-sources.git/retention-plan'
        digest = plan.read_text().split()[0]
        self.current.unlink()
        self.current.symlink_to(self.releases[8])
        with self.assertRaises(RuntimeError):
            r.prune(self.home, apply=True, batch=digest)
        self.current.unlink()
        self.current.symlink_to(self.releases[9])
        (self.releases[1]/'.env').write_text('protected')
        r.prune(self.home, apply=True, batch=digest)
        self.assertTrue(self.releases[1].is_dir())
        self.assertFalse(self.releases[0].exists())
        self.assertTrue(all(x.is_dir() for x in self.releases[5:]))
        with self.assertRaises(RuntimeError):
            r.prune(self.home, apply=True, batch=digest)

    def test_unavailable_history_or_health(self):
        (self.repo / ".git").rename(self.repo / "offline")
        with self.assertRaises(Exception):
            r.prune(self.home, apply=True)
        self.assertTrue(all(x.exists() for x in self.releases))
        r.healthy = lambda: r.require(False)
        with self.assertRaises(RuntimeError):
            r.prune(self.home, apply=True)
        self.assertTrue(all(x.exists() for x in self.releases))


if __name__ == "__main__":
    unittest.main()
