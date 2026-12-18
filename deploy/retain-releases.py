"""Remove only clean, inactive AYIN build trees with recoverable source."""
from collections import Counter
import argparse
import fcntl
import hashlib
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


def require(condition):
    if not condition:
        raise RuntimeError("retention guard failed")


def git(directory, *args, timeout=45):
    env = dict(os.environ, GIT_TERMINAL_PROMPT="0", GIT_NO_LAZY_FETCH="1", GIT_NO_REPLACE_OBJECTS="1")
    return subprocess.run(["git", "-C", str(directory), *args], check=True, env=env, timeout=timeout,
                          stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL).stdout


def owned_directory(path):
    meta = path.lstat()
    return stat.S_ISDIR(meta.st_mode) and meta.st_uid == os.getuid() and path.resolve() == path


def history(store, current):
    # Use only the live deployment's existing Git transport. No URL, key,
    # token or environment file is copied into the recovery repository.
    store.mkdir(exist_ok=True, mode=0o700)
    require(owned_directory(store) and not store.stat().st_mode & 0o077)
    if not (store / "HEAD").exists():
        require(not any(store.iterdir()))
        git(store, "init", "-q", "--bare", "-b", "main")
    require(git(store, "rev-parse", "--is-bare-repository").strip() == b"true")
    cfg = current / ".git/config"
    require(cfg.resolve() == cfg and cfg.is_file())
    git(store, "-c", "include.path="+str(cfg), "-c", "core.bare=true",
        "-c", "remote.origin.promisor=false", "fetch", "--quiet", "--no-filter",
        "--no-tags", "--no-write-fetch-head", "origin", "refs/heads/main:refs/heads/main", timeout=180)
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


def busy(root):
    protected = set()
    for p in Path("/proc").iterdir():
        if not p.name.isdecimal():
            continue
        try:
            if p.stat().st_uid != os.getuid():
                continue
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


def healthy():
    for port, route in ((3000, "/"), (4000, "/ready")):
        client = http.client.HTTPConnection("127.0.0.1", port, timeout=6)
        try:
            client.request("GET", route)
            status = client.getresponse().status
            require(status == 200 or (port == 3000 and status in (301, 302, 307, 308)))
        finally:
            client.close()


def fingerprint(current, paths):
    names = [current.name, *(p.name for p in paths)]
    return hashlib.sha256("\n".join(names).encode()).hexdigest()[:20]


def plan_batches(store, current, eligible):
    output = []
    for index in range(0, len(eligible), BATCH):
        group = eligible[index:index+BATCH]
        digest = fingerprint(current, group)
        output.append(" ".join([digest, *(x.name for x in group)]))
        print(digest, len(group), group[0].name[:8], group[-1].name[:8], flush=True)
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
    require(fingerprint(current, group) == digest)
    return group


def prune(home, previous=None, apply=False, limit=0, batch=None, preview=False):
    root = home / "htdocs/releases"
    live = home / "htdocs/current"
    current = live.resolve(strict=True)
    require(owned_directory(root) and live.is_symlink() and current.parent == root)
    require(owned_directory(current) and shutil.rmtree.avoids_symlink_attacks)
    store = home / ".release-sources.git"
    healthy()
    releases = sorted((x for x in root.iterdir() if NAME.fullmatch(x.name) and not x.is_symlink()
                       and owned_directory(x)), reverse=True)
    protected = set(releases[:KEEP]) | {current} | busy(root)
    if previous:
        protected.add(Path(previous).resolve())
    for item in root.parent.iterdir():
        if item.is_symlink():
            target = item.resolve()
            if target.is_relative_to(root) and target != root:
                protected.add(root / target.relative_to(root).parts[0])
    candidates = [x for x in reversed(releases) if x not in protected and x < current]
    print("Found", len(releases), "Protected", len(releases)-len(candidates), flush=True)
    if batch:
        candidates = select_batch(store, current, candidates, batch)
        print("Batch", batch, len(candidates), flush=True)
    if not candidates:
        return
    revisions = history(store, current)
    require(commit(current) in revisions)
    print("Verified recovery history", len(revisions), flush=True)
    counts = Counter()
    eligible = []
    mounts = [Path(row.split()[4]) for row in Path("/proc/self/mountinfo").read_text().splitlines()]
    for i, path in enumerate(candidates):
        if limit and counts["eligible"] >= limit:
            break
        if i % BATCH == 0:
            healthy()
            if i:
                print("Reviewed", i, dict(counts), flush=True)
        try:
            sha = commit(path)
            if sha not in revisions:
                counts["outside_history"] += 1
                continue
            if any(m.is_relative_to(path) for m in mounts) or path in busy(root):
                counts["in_use"] += 1
                continue
            if not clean_tree(path, store, sha):
                counts["local_changes"] += 1
                continue
        except (OSError, RuntimeError, subprocess.SubprocessError):
            counts["unverified"] += 1
            continue
        counts["eligible"] += 1
        eligible.append(path)
        if apply:
            require(live.resolve(strict=True) == current and owned_directory(path))
            require(path.parent == root and commit(path) == sha and path not in protected)
            if path in busy(root):
                counts["in_use"] += 1
                continue
            healthy()
            print("Removing verified build", path.name, flush=True)
            shutil.rmtree(path)
            counts["removed"] += 1
    healthy()
    if preview:
        plan_batches(store, current, eligible)
    print("Complete", dict(counts), flush=True)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--apply", action="store_true")
    parser.add_argument("--limit", type=int, default=0)
    parser.add_argument("--previous")
    parser.add_argument("--in-deploy", action="store_true")
    parser.add_argument("--preview", action="store_true")
    parser.add_argument("--batch")
    parser.add_argument("--keep", type=int, default=KEEP, choices=[KEEP])
    args = parser.parse_args()
    require(os.getuid() != 0 and owned_directory(HOME) and 0 <= args.limit <= BATCH)
    if args.apply:
        require(not args.preview and bool(args.batch) != args.in_deploy)
        require(args.limit == (1 if args.in_deploy else BATCH))
    else:
        require(not args.in_deploy and not args.batch)
    os.umask(0o077)
    lock = HOME / ".deploy.lock"
    fd = 9 if args.in_deploy else os.open(lock, os.O_RDWR | os.O_NOFOLLOW)
    require(os.path.samestat(lock.lstat(), os.fstat(fd)) and stat.S_ISREG(os.fstat(fd).st_mode))
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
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
