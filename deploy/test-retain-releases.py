import importlib.util
import os
import sys
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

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
            route = path / "apps/web/.next/server/app/(viewer)/upload"
            route.mkdir(parents=True)
            (route / "page.js").write_text("generated")
            (path / "apps/web/.next/BUILD_ID").write_text("web-id")
            api = path / "apps/api/dist"
            api.mkdir(parents=True)
            for script in ("main", "media-worker", "analytics-worker", "warehouse-worker"):
                (api / (script + ".js")).write_text("generated")
            r.record_build(path, self.releases[-1] if self.releases else None)
            self.releases.append(path)
        self.current = self.root.parent / "current"
        self.current.symlink_to(self.releases[-1])
        self.enable = self.home / ".ayin-release-retention"
        self.enable.write_text("enable-v1-keep-5")
        self.enable.chmod(0o600)
        # Runner daemons may be non-dumpable even under our UID. Model the
        # fixture's process namespace here. Production still inspects all PIDs.
        processes = patch.object(r, "process_paths", lambda: [Path("/proc") / str(os.getpid())])
        processes.start()
        self.addCleanup(processes.stop)
        guard = patch.object(r, "healthy", lambda sha: None)
        guard.start()
        self.addCleanup(guard.stop)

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

    def test_unreadable_process_aborts_before_pruning(self):
        with patch.object(os, "readlink", side_effect=PermissionError), self.assertRaises(PermissionError):
            r.busy(self.root)
        with patch.object(r, "busy", side_effect=PermissionError), self.assertRaises(PermissionError):
            r.prune(self.home, apply=True)
        self.assertTrue(all(p.is_dir() for p in self.releases))

    def test_other_process_working_directory_protected(self):
        with subprocess.Popen([sys.executable, "-I", "-c", "import sys; sys.stdin.read()"],
                              cwd=self.releases[0], stdin=subprocess.PIPE) as child:
            with patch.object(r, "process_paths", lambda: [Path("/proc") / str(child.pid)]):
                self.assertIn(self.releases[0], r.busy(self.root))
            child.stdin.close()

    def test_rollback_and_open_files(self):
        self.current.unlink()
        self.current.symlink_to(self.releases[6])
        with (self.releases[0]/'server.js').open():
            r.prune(self.home, apply=True)
        self.assertTrue(self.releases[0].exists())
        self.assertFalse(self.releases[1].exists())
        self.assertTrue(all(x.exists() for x in self.releases[2:]))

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

    def test_automatic_convergence_and_generated_data(self):
        suspect = self.releases[0] / 'node_modules/dependency'
        suspect.mkdir()
        (suspect / "unnamed").write_bytes(b'foreign data')
        backup = self.releases[1] / ".git/db.dump"
        backup.write_bytes(b'backup')
        for folder in ("backup-runtime", "backup-status", "env", "media"):
            (self.home / folder).mkdir()
            (self.home / folder / "keep").write_text('keep')
        r.prune(self.home, apply=True, limit=r.ROTATE)
        self.assertEqual([p.exists() for p in self.releases], [True, True] + [False]*3 + [True]*5)
        self.assertEqual(backup.read_bytes(), b'backup')
        self.assertEqual((suspect / "unnamed").read_bytes(), b'foreign data')
        for folder in ("backup-runtime", "backup-status", "env", "media"):
            self.assertEqual((self.home / folder / "keep").read_text(), 'keep')

    def test_cache_only_directory_and_missing_worker_do_not_consume_rollback_slots(self):
        leftover = self.root / ("20261211T010203Z-" + self.sha[:12])
        cache = leftover / "apps/web/.next/cache/.tsbuildinfo"
        cache.parent.mkdir(parents=True)
        cache.write_text("old cache")
        (self.releases[7] / "apps/api/dist/media-worker.js").write_text("")
        self.assertFalse(r.build_present(leftover))
        self.assertFalse(r.build_present(self.releases[7]))
        r.prune(self.home, apply=True)
        self.assertEqual(cache.read_text(), "old cache")
        self.assertEqual(set(self.root.iterdir()), {leftover, *self.releases[4:]})

    def test_loss_of_protected_web_build_during_final_check_aborts(self):
        def health(sha):
            health.calls += 1
            if health.calls == 3:
                (self.releases[5] / "apps/web/.next/BUILD_ID").write_text("")
        health.calls = 0
        with patch.object(r, "healthy", health), self.assertRaises(RuntimeError):
            r.prune(self.home, apply=True)
        self.assertTrue(all(x.exists() for x in self.releases))

    def test_unknown_media_and_upload_parts_block_even_a_legacy_preview(self):
        for path, name in zip(self.releases[:4], ["input.source", "capture.mxf", "movie.part", "segment-000001.ts.tmp"]):
            (path / r.RECORD).unlink()
            (path / "node_modules" / name).write_bytes(b"private")
        r.prune(self.home, preview=True)
        names = (self.home / ".release-sources.git/retention-plan").read_text().split()[1:]
        self.assertEqual(names, [self.releases[4].name])

    def test_rotation_limit_and_persistent_rollback_chain(self):
        r.prune(self.home, apply=True, limit=r.ROTATE)
        self.assertEqual(len(list(self.root.iterdir())), 7)
        r.prune(self.home, apply=True, limit=r.ROTATE)
        self.assertEqual(set(self.root.iterdir()), set(self.releases[5:]))
        r.prune(self.home, apply=True, limit=r.ROTATE)
        self.assertEqual(len(list(self.root.iterdir())), 5)

    def test_unmarked_legacy_requires_review_and_unchanged_inventory(self):
        legacy = self.releases[0]
        (legacy / r.RECORD).unlink()
        r.prune(self.home, apply=True)
        self.assertTrue(legacy.exists())
        r.prune(self.home, preview=True)
        digest = (self.home / ".release-sources.git/retention-plan").read_text().split()[0]
        (legacy / "node_modules/new").write_text("post-preview change")
        with self.assertRaises(RuntimeError):
            r.prune(self.home, apply=True, batch=digest)
        self.assertTrue(legacy.exists())

    def test_manual_proof_rechecked_after_recovery_fetch(self):
        legacy = self.releases[0]
        (legacy / r.RECORD).unlink()
        r.prune(self.home, preview=True)
        digest = (self.home / ".release-sources.git/retention-plan").read_text().split()[0]
        fetch = r.history
        def change_while_fetching(store, current):
            (legacy / "node_modules/new").write_text("after selection")
            return fetch(store, current)
        with patch.object(r, "history", change_while_fetching):
            r.prune(self.home, apply=True, batch=digest)
        self.assertTrue((legacy / "node_modules/new").exists())

    def test_disabled_insecure_or_revoked_approval_never_deletes(self):
        self.enable.chmod(0o644)
        with self.assertRaises(RuntimeError):
            r.prune(self.home, apply=True)
        self.enable.rename(self.home / "inactive")
        self.assertFalse(r.approval(self.home))
        with self.assertRaises(RuntimeError):
            r.prune(self.home, apply=True)
        self.enable.symlink_to(self.home / "inactive")
        with self.assertRaises(RuntimeError):
            r.prune(self.home, apply=True)
        self.assertTrue(all(p.exists() for p in self.releases))

    def test_link_or_mount_appearing_at_last_health_check_blocks_removal(self):
        def verify(sha):
            if not (self.root.parent / "pinned").exists() and getattr(verify, 'calls', 0) == 2:
                (self.root.parent / "pinned").symlink_to(self.releases[0] / "server.js")
            verify.calls = getattr(verify, 'calls', 0) + 1
        with patch.object(r, "healthy", verify), patch.object(r, "mounted", lambda p: p == self.releases[1]):
            r.prune(self.home, apply=True)
        self.assertTrue(self.releases[0].exists() and self.releases[1].exists())

    def test_health_requires_current_api_database_r2_and_matching_worker(self):
        checks = dict(database=dict(status='ok'), configuration=dict(status='ok', mediaStorageMode='r2'),
                      worker=dict(status='ok', releaseMatchesApi=True))
        data = dict(checks=checks, status='ready', releaseSha=self.sha)
        r.ready(data, self.sha)
        with self.assertRaises(RuntimeError):
            r.ready(data, '0'*40)
        for check, field, value in [('database', 'status', 'down'), ('worker', 'releaseMatchesApi', False),
                                    ('configuration', 'mediaStorageMode', 'development')]:
            with patch.dict(checks[check], {field: value}), self.assertRaises(RuntimeError):
                r.ready(data, self.sha)

    def test_real_cli_requires_inherited_lock_and_approval(self):
        tool = Path(__file__).with_name("retain-releases.py").resolve()
        wrapper = """
import runpy, sys, pathlib, os
module = runpy.run_path(sys.argv.pop(1))
scope = module["main"].__globals__
scope["HOME"] = pathlib.Path(sys.argv.pop(1))
scope["healthy"] = lambda sha: None
scope["process_paths"] = lambda: [pathlib.Path("/proc") / str(os.getpid())]
scope["history"] = lambda store, current: {module["commit"](current)}
scope["clean_tree"] = lambda *args: True
module["main"]()
"""
        command = [sys.executable, "-I", "-B", "-c", wrapper, str(tool), str(self.home),
                   "--in-deploy", "--apply", "--keep", "5", "--limit", "3",
                   "--previous", str(self.releases[-2])]
        lock = self.home / ".deploy.lock"
        lock.touch(mode=0o600)
        def exercise(inherit):
            prefix = ['bash','-c','exec 9>"$1"; shift; flock -n 9 || exit 75; exec "$@"',
                      'test-lock', str(lock)] if inherit else []
            return subprocess.run(prefix + command, cwd=self.releases[-1], capture_output=True, timeout=20)
        self.assertNotEqual(exercise(False).returncode, 0)
        self.enable.write_text('disabled')
        self.assertEqual(exercise(True).returncode, 0)
        self.assertTrue(all(p.exists() for p in self.releases))
        self.enable.write_text('enable-v1-keep-5')
        result = exercise(True)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(len(list(self.root.iterdir())), 7)
        self.assertTrue(self.releases[-2].exists())

    def test_unavailable_history_or_health(self):
        (self.repo / ".git").rename(self.repo / "offline")
        with self.assertRaises(Exception):
            r.prune(self.home, apply=True)
        self.assertTrue(all(x.exists() for x in self.releases))
        r.healthy = lambda sha: r.require(False)
        with self.assertRaises(RuntimeError):
            r.prune(self.home, apply=True)
        self.assertTrue(all(x.exists() for x in self.releases))


if __name__ == "__main__":
    unittest.main()
