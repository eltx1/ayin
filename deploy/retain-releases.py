"""Remove only clean, inactive AYIN build trees with recoverable source."""
from collections import Counter
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import stat
import subprocess
import sys
import http.client

HOME = Path("/home/ayin")
NAME = re.compile(r"[0-9]{8}T[0-9]{6}Z-([0-9a-f]{12})")
SHA = re.compile(r"[0-9a-f]{40}")
GENERATED = re.compile(r"(?:node_modules|apps/(?:web/\.next|[\w-]+/(?:node_modules|dist))|packages/[\w-]+/(?:node_modules|dist)|packages/db/(?:src/)?generated)")
KEEP = 5
BATCH = 20
ROTATE = 3
RECORD = ".git/ayin-retention-v1.json"
# Only the runtime image optimizer is expected to add files to an immutable build.
IMAGE = re.compile(r"apps/web/\.next/cache/images/[\w-]{32,64}/\d+\.\d+\.[\w-]+\.[\w-]+\.(?:webp|png|jpe?g|gif|avif)")
DATA = re.compile(r"(?:^\.env(?:\..*)?$|^backups?$|^uploads?$|^\.ayin-scratch-owner\.json$|\.(?:dump|age|sql|sqlite3?|db|bak|backup|mp4|m4v|mov|avi|mkv|webm|m3u8|m4s|mp3|key|pem|m2ts|3gp|3g2|mpeg|mpd|part|aac|mxf|source|flv|wmv|ogv|tmp|mp4\.thumbnail\.jpg)(?:\.gz)?$|^segment-\d+\.ts$)", re.I)


def require(condition):
    if not condition:
        raise RuntimeError("retention guard failed")


def git(directory, *args, timeout=45):
    env = dict({k: v for k, v in os.environ.items() if not k.startswith("GIT_")}, GIT_TERMINAL_PROMPT="0", GIT_NO_LAZY_FETCH="1", GIT_NO_REPLACE_OBJECTS="1")
    return subprocess.run(["git", "-C", str(directory), *args], check=True, env=env, timeout=timeout,
                          stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL).stdout


def owned_directory(path):
    meta = path.lstat()
    return stat.S_ISDIR(meta.st_mode) and meta.st_uid == os.getuid() and path.resolve() == path


def history(store, current):
    # This private bare mirror contains source only. No deployment credentials are stored.
    store.mkdir(exist_ok=True, mode=0o700)
    require(owned_directory(store) and not store.stat().st_mode & 0o077)
    if not (store / "HEAD").exists():
        require(not any(store.iterdir()))
        git(store, "init", "-q", "--bare", "-b", "main")
    require(git(store, "rev-parse", "--is-bare-repository").strip() == b"true")
    # Never import a deployed clone's hooks, filters or partial-clone settings.
    # Local fixtures use their own origin. The production recovery source is pinned.
    source = ("https://github.com/eltx1/ayin.git" if store.parent == HOME else
              git(current, "config", "--local", "--get", "remote.origin.url").decode().strip())
    require(not (store / "objects/info/alternates").exists())
    git(store, "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", source,
        "refs/heads/main:refs/heads/main", timeout=180)
    require(not list(store.glob("objects/pack/*.promisor")))
    require(git(store, "rev-parse", "--is-shallow-repository").strip() == b"false")
    git(store, "fsck", "--no-progress", "--full", "--no-dangling", timeout=240)
    return set(git(store, "rev-list", "refs/heads/main").decode().splitlines())


def commit(path):
    head = path / ".git/HEAD"
    require(head.resolve() == head and head.is_file() and head.stat().st_size < 100)
    sha = head.read_text().strip()
    match = NAME.fullmatch(path.name)
    require(match and SHA.fullmatch(sha) and sha.startswith(match[1]))
    return sha


def build_present(path):
    # An old path can reappear containing only a cache. It must neither count
    # towards the rollback reserve nor become a recursive removal candidate.
    try:
        commit(path)
        for name in ("apps/web/.next/BUILD_ID", "apps/api/dist/main.js",
                     "apps/api/dist/media-worker.js", "apps/api/dist/analytics-worker.js",
                     "apps/api/dist/warehouse-worker.js"):
            file = path / name
            info = file.lstat()
            if not stat.S_ISREG(info.st_mode) or info.st_size == 0 or file.resolve() != file:
                return False
        return True
    except (OSError, RuntimeError, ValueError):
        return False


def mounted(path):
    for row in Path("/proc/self/mountinfo").read_text().splitlines():
        mount = re.sub(r"\\([0-7]{3})", lambda m: chr(int(m[1], 8)), row.split()[4])
        if Path(mount).is_relative_to(path):
            return True
    return False


def generated_digest(path):
    """Bind all build-only directories (including Git metadata) before activation."""
    require(owned_directory(path) and not mounted(path))
    digest = hashlib.sha256()
    device = path.stat().st_dev

    def walk(folder, generated=False):
        with os.scandir(folder) as entries:
            for entry in sorted(entries, key=lambda e: e.name):
                file = Path(entry.path)
                name = str(file.relative_to(path))
                info = entry.stat(follow_symlinks=False)
                require(info.st_dev == device and info.st_uid == os.getuid())
                if name == RECORD:
                    require(stat.S_ISREG(info.st_mode))
                    continue
                if stat.S_ISDIR(info.st_mode):
                    if generated and name != "apps/web/.next/server/app/(viewer)/upload":
                        require(not DATA.search(entry.name))
                    walk(file, generated or name == ".git" or bool(GENERATED.fullmatch(name)))
                    continue
                if not generated:
                    continue
                require(not DATA.search(entry.name))
                if IMAGE.fullmatch(name) and stat.S_ISREG(info.st_mode):
                    continue
                digest.update(os.fsencode(name) + b"\0" + str(info.st_mode).encode() + b"\0")
                if stat.S_ISLNK(info.st_mode):
                    digest.update(os.fsencode(os.readlink(file)) + b"\0")
                else:
                    require(stat.S_ISREG(info.st_mode))
                    fd = os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
                    with os.fdopen(fd, "rb") as stream:
                        require(os.path.samestat(info, os.fstat(fd)))
                        content = hashlib.sha256()
                        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                            content.update(chunk)
                        require(os.fstat(fd).st_mtime_ns == info.st_mtime_ns)
                        digest.update(content.digest())
    walk(path)
    return digest.hexdigest()


def record_build(path, previous):
    sha = commit(path)
    require(owned_directory(path / ".git") and build_present(path))
    prior = ""
    if previous:
        target = Path(previous).resolve(strict=True)
        require(target.parent == path.parent and target != path and owned_directory(target))
        commit(target)
        prior = target.name
    data = dict(sha=sha, previous=prior, generated=generated_digest(path))
    with (path / RECORD).open("x") as stream:
        json.dump(data, stream)
        stream.flush()
        os.fsync(stream.fileno())


def record(path):
    marker = path / RECORD
    try:
        info = marker.lstat()
    except FileNotFoundError:
        return None
    require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and info.st_size <= 1024)
    data = json.loads(marker.read_text())
    require(data["sha"] == commit(path) and re.fullmatch("[0-9a-f]{64}", data["generated"]))
    require(data["previous"] == "" or NAME.fullmatch(data["previous"]))
    return data


def approval(home):
    flag = home / ".ayin-release-retention"
    try:
        info = flag.lstat()
    except FileNotFoundError:
        return False
    require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and
            not info.st_mode & 0o077 and info.st_nlink == 1 and info.st_size < 64)
    return flag.read_text().strip() == "enable-v1-keep-5"


def clean_tree(path, store, sha):
    # Compare to the verified history, never to a potentially stale index.
    tracked = {}
    for item in git(store, "ls-tree", "-rz", sha).split(b"\0"):
        if not item:
            continue
        raw, name = item.split(b"\t", 1)
        mode, kind, oid = raw.split()
        if kind != b"blob":
            return False
        tracked[os.fsdecode(name)] = (mode, oid)
    def walk(folder):
        with os.scandir(folder) as entries:
            for entry in entries:
                file = Path(entry.path)
                name = str(file.relative_to(path))
                if entry.is_dir(follow_symlinks=False):
                    if name == ".git" or GENERATED.fullmatch(name):
                        continue
                    if not walk(file):
                        return False
                    continue
                if name not in tracked:
                    return False
                mode, oid = tracked.pop(name)
                if mode == b"120000" and entry.is_symlink():
                    content = os.fsencode(os.readlink(file))
                elif mode in (b"100755", b"100644") and entry.is_file(follow_symlinks=False):
                    if bool(entry.stat().st_mode & 0o111) != (mode == b"100755"):
                        return False
                    if entry.stat().st_size > 128*1024*1024:
                        return False
                    content = file.read_bytes()
                else:
                    return False
                got = hashlib.sha1(b"blob "+str(len(content)).encode()+b"\0"+content).hexdigest()
                if got.encode() != oid:
                    return False
        return True
    return walk(path) and not tracked


def process_paths():
    return Path("/proc").iterdir()


def busy(root):
    protected = set()
    for p in process_paths():
        if not p.name.isdecimal():
            continue
        try:
            if p.stat().st_uid != os.getuid():
                continue
            for arg in (p / "cmdline").read_bytes().split(b"\0"):
                target = Path(os.fsdecode(arg))
                if target.is_relative_to(root) and target != root:
                    protected.add(root / target.relative_to(root).parts[0])
            for link in [p / "cwd", p / "exe", *(p / "fd").iterdir()]:
                try:
                    target = Path(os.readlink(link))
                    if target.is_relative_to(root) and target != root:
                        protected.add(root / target.relative_to(root).parts[0])
                except FileNotFoundError:
                    continue
        except (ProcessLookupError, FileNotFoundError):
            continue
    return protected


def ready(data, expected):
    checks = data["checks"]
    require(data["status"] == "ready" and data["releaseSha"] == expected)
    require(checks["database"]["status"] == "ok" and checks["configuration"]["status"] == "ok")
    require(checks["configuration"]["mediaStorageMode"] == "r2")
    require(checks["worker"]["status"] == "ok" and checks["worker"]["releaseMatchesApi"] is True)


def healthy(expected):
    for port, route in ((3000, "/"), (4000, "/ready")):
        client = http.client.HTTPConnection("127.0.0.1", port, timeout=6)
        try:
            client.request("GET", route)
            response = client.getresponse()
            status = response.status
            require(status == 200 or (port == 3000 and status in (301, 302, 307, 308)))
            if port == 4000:
                ready(json.loads(response.read(16384)), expected)
        finally:
            client.close()


def build_proof(path):
    info = path.lstat()
    return (path.name, commit(path), str(info.st_dev), str(info.st_ino), generated_digest(path))


def fingerprint(current, paths, proofs):
    names = [current.name, commit(current)]
    for path in paths:
        names.extend(proofs[path])
    return hashlib.sha256("\n".join(names).encode()).hexdigest()[:20]


def plan_batches(store, current, eligible, proofs):
    output = []
    for index in range(0, len(eligible), BATCH):
        group = eligible[index:index+BATCH]
        digest = fingerprint(current, group, proofs)
        output.append(" ".join([digest, *(x.name for x in group)]))
        print("Review batch", output[-1], flush=True)
    temp = store / "retention-plan.new"
    with temp.open("x") as stream:
        stream.write("\n".join(output))
    temp.replace(store / "retention-plan")


def select_batch(store, current, candidates, digest):
    require(re.fullmatch("[0-9a-f]{20}", digest))
    rows = (store / "retention-plan").read_text().splitlines()
    (selected,) = [r.split()[1:] for r in rows if r.startswith(digest+" ")]
    group = [p for p in candidates if p.name in selected]
    require(0 < len(group) == len(selected) <= BATCH)
    proofs = {path: build_proof(path) for path in group}
    require(fingerprint(current, group, proofs) == digest)
    return group, proofs


def links(root):
    targets = set()
    for item in root.parent.iterdir():
        if item.is_symlink():
            target = item.resolve()
            if target.is_relative_to(root) and target != root:
                targets.add(root / target.relative_to(root).parts[0])
    return targets


def prune(home, previous=None, apply=False, limit=0, batch=None, preview=False):
    root = home / "htdocs/releases"
    live = home / "htdocs/current"
    current = live.resolve(strict=True)
    require(owned_directory(root) and live.is_symlink() and current.parent == root)
    require(owned_directory(current) and shutil.rmtree.avoids_symlink_attacks)
    store = home / ".release-sources.git"
    expected = commit(current)
    healthy(expected)
    releases = sorted((x for x in root.iterdir() if NAME.fullmatch(x.name) and not x.is_symlink()
                       and owned_directory(x)), reverse=True)
    complete = [x for x in releases if build_present(x)]
    require(current in complete)
    incomplete = set(releases) - set(complete)
    protected = incomplete | set(complete[:KEEP]) | {current} | busy(root) | links(root)
    # Follow the real activation chain. Failed builds may sort ahead of working ones.
    target = current
    for _ in range(KEEP - 1):
        entry = record(target)
        if not entry or not entry["previous"]:
            break
        target = root / entry["previous"]
        require(owned_directory(target))
        commit(target)
        protected.add(target)
    if previous:
        protected.add(Path(previous).resolve(strict=True))
    if apply:
        require(approval(home) and record(current))
    candidates = [x for x in reversed(releases) if x not in protected and x < current]
    print("Found", len(releases), "Incomplete", len(incomplete),
          "Protected", len(releases)-len(candidates), flush=True)
    proofs = {}
    if batch:
        candidates, proofs = select_batch(store, current, candidates, batch)
        print("Batch", batch, len(candidates), flush=True)
    if not candidates:
        return
    revisions = history(store, current)
    require(commit(current) in revisions)
    print("Verified recovery history", len(revisions), flush=True)
    counts = Counter()
    eligible = []
    for i, path in enumerate(candidates):
        if limit and counts["eligible"] >= limit:
            break
        if i % BATCH == 0:
            healthy(expected)
            if i:
                print("Reviewed", i, dict(counts), flush=True)
        try:
            identity = path.lstat()
            sha = commit(path)
            entry = record(path)
            if not entry and not (preview or batch):
                counts["legacy_review"] += 1
                continue
            if sha not in revisions:
                counts["outside_history"] += 1
                continue
            if mounted(path) or path in busy(root):
                counts["in_use"] += 1
                continue
            proof = build_proof(path)
            if (entry and proof[-1] != entry["generated"]) or (batch and proof != proofs[path]):
                counts["build_changed"] += 1
                continue
            if preview:
                proofs[path] = proof
            if not clean_tree(path, store, sha):
                counts["local_changes"] += 1
                continue
        except (OSError, RuntimeError, subprocess.SubprocessError, ValueError, KeyError, TypeError):
            counts["unverified"] += 1
            continue
        counts["eligible"] += 1
        eligible.append(path)
        if apply:
            healthy(expected)
            require(approval(home) and live.resolve(strict=True) == current and commit(current) == expected)
            require(all(build_present(x) for x in complete[:KEEP]) and build_present(current))
            require(os.path.samestat(identity, path.lstat()) and owned_directory(path))
            require(path.parent == root and commit(path) == sha and path not in protected and build_present(path))
            if path in busy(root) or path in links(root) or mounted(path):
                counts["in_use"] += 1
                continue
            print("Removing verified build", path.name, flush=True)
            shutil.rmtree(path)
            counts["removed"] += 1
    healthy(expected)
    if preview:
        plan_batches(store, current, eligible, proofs)
    print("Complete", dict(counts), flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--limit", type=int, default=0)
    parser.add_argument("--previous")
    parser.add_argument("--record", type=Path)
    parser.add_argument("--in-deploy", action="store_true")
    parser.add_argument("--preview", action="store_true")
    parser.add_argument("--batch")
    parser.add_argument("--keep", type=int, default=KEEP, choices=[KEEP])
    args = parser.parse_args()
    require(os.getuid() != 0 and owned_directory(HOME) and 0 <= args.limit <= BATCH)
    if args.record:
        require(args.in_deploy and args.previous is not None and not
                (args.apply or args.preview or args.batch or args.limit))
    elif args.apply:
        require(not args.preview and bool(args.batch) != args.in_deploy)
        require(args.limit == (ROTATE if args.in_deploy else BATCH))
        if args.in_deploy:
            require(args.previous is not None)
    else:
        require(not args.in_deploy and not args.batch)
    os.umask(0o077)
    lock = HOME / ".deploy.lock"
    fd = 9 if args.in_deploy else os.open(lock, os.O_RDWR | os.O_NOFOLLOW)
    require(os.path.samestat(lock.lstat(), os.fstat(fd)) and stat.S_ISREG(os.fstat(fd).st_mode))
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    if args.record:
        require(args.record.parent == HOME / "htdocs/releases" and Path.cwd() == args.record)
        require((HOME / "htdocs/current").resolve() != args.record)
        record_build(args.record, args.previous)
        return
    if args.in_deploy and not approval(HOME):
        print("Release retention disabled pending explicit approval.")
        return
    if args.in_deploy:
        current = (HOME / "htdocs/current").resolve(strict=True)
        require(current == Path.cwd() and record(current)["previous"] == Path(args.previous).name)
    prune(HOME, args.previous, args.apply, args.limit, args.batch, args.preview)


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        tb = sys.exc_info()[2]
        while tb.tb_next and tb.tb_next.tb_frame.f_code.co_filename == __file__:
            tb = tb.tb_next
        print("Retention stopped", type(e).__name__, "line", tb.tb_lineno)
        raise SystemExit(1)
