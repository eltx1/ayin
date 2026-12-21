"use strict";

// Read-only local evidence. Never print media titles, ids, object keys or credentials.
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { loadEnvFile } = require("./env-file.cjs");

const releaseName = /^\d{8}T\d{6}Z-[a-f0-9]{12}$/;
const claimName = /^[a-f0-9-]{36}-[a-f0-9]{16}$/;

function metadata(file) {
  return fs.lstatSync(file, { throwIfNoEntry: false });
}

function plainDirectory(dir) {
  return metadata(dir)?.isDirectory() && fs.realpathSync(dir) === dir;
}

function readStatus(file) {
  const info = metadata(file);
  if (!info?.isFile() || info.size > 16384 || fs.realpathSync(file) !== file) return null;
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function regular(file) {
  const info = metadata(file);
  return !!(info?.isFile() && info.size && fs.realpathSync(file) === file);
}

function buildRevision(dir) {
  const head = path.join(dir, ".git/HEAD");
  if (!regular(head) || metadata(head).size > 100) return null;
  const sha = fs.readFileSync(head, "utf8").trim();
  if (!/^[a-f0-9]{40}$/.test(sha) || !sha.startsWith(path.basename(dir).slice(-12))) return null;
  const files = [
    "apps/web/.next/BUILD_ID",
    "apps/api/dist/main.js",
    "apps/api/dist/media-worker.js",
    "apps/api/dist/analytics-worker.js",
    "apps/api/dist/warehouse-worker.js",
  ];
  return files.every((file) => regular(path.join(dir, file))) ? sha : null;
}

function backupTimer(run = spawnSync) {
  const result = run(
    "/usr/bin/systemctl",
    [
      "show",
      "--no-pager",
      "--property=LoadState,ActiveState,UnitFileState",
      "ayin-postgres-backup.timer",
    ],
    { timeout: 3000, encoding: "utf8", env: { PATH: "/usr/bin:/bin", LC_ALL: "C" } },
  );
  const fields = new Set((result.stdout || "").split("\n"));
  if (fields.has("LoadState=not-found")) return "missing";
  if (result.status !== 0 || !fields.has("LoadState=loaded")) return "unknown";
  if (!fields.has("ActiveState=active")) return "inactive";
  return fields.has("UnitFileState=enabled") ? "active-enabled" : "active-unconfirmed";
}

function inventory(home, scratch) {
  const root = path.join(home, "htdocs/releases");
  const live = path.join(home, "htdocs/current");
  if (!plainDirectory(root) || !metadata(live)?.isSymbolicLink())
    throw new Error("Cannot identify the AYIN deployment");
  const current = fs.realpathSync(live);
  if (path.dirname(current) !== root || !releaseName.test(path.basename(current)))
    throw new Error("Unrecognized live release");
  const releases = {
    directories: 0,
    count: 0,
    incomplete: 0,
    recorded: 0,
    otherEntries: 0,
    current: path.basename(current),
    currentBuildPresent: false,
  };
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !releaseName.test(entry.name)) {
      releases.otherEntries++;
      continue;
    }
    releases.directories++;
    const dir = path.join(root, entry.name);
    const sha = buildRevision(dir);
    if (!sha) {
      releases.incomplete++;
      continue;
    }
    releases.count++;
    if (dir === current) releases.currentBuildPresent = true;
    const record = readStatus(path.join(dir, ".git/ayin-retention-v1.json"));
    if (record?.sha === sha && /^[0-9a-f]{64}$/.test(record.generated)) releases.recorded++;
  }
  const media = {
    present: false,
    marked: 0,
    sealed: 0,
    unverified: 0,
    files: 0,
    logicalBytes: 0,
    skipped: 0,
  };
  // Bound the inspection even if a work root is misconfigured.
  let budget = 100000;
  function inspect(dir, depth, device) {
    const handle = fs.opendirSync(dir);
    try {
      let item;
      while ((item = handle.readSync())) {
        if (--budget < 0) {
          media.skipped++;
          break;
        }
        const file = path.join(dir, item.name);
        const info = metadata(file);
        if (!info || info.dev !== device || info.isSymbolicLink()) {
          media.skipped++;
          continue;
        }
        if (!depth) {
          const owner =
            info.isDirectory() && claimName.test(item.name)
              ? readStatus(path.join(file, ".ayin-scratch-owner.json"))
              : null;
          if (owner?.version === 1 && owner.jobId + "-" + owner.claimHash === item.name) {
            media.marked++;
            if (owner.localWorkSettled === true) media.sealed++;
          } else media.unverified++;
        }
        if (info.isDirectory() && depth < 3) inspect(file, depth + 1, device);
        else if (info.isFile()) {
          if (item.name !== ".ayin-scratch-owner.json") {
            media.files++;
            media.logicalBytes += info.size;
          }
        } else media.skipped++;
      }
    } finally {
      handle.closeSync();
    }
  }
  if (metadata(scratch)) {
    if (!plainDirectory(scratch)) throw new Error("Unsafe work root");
    media.present = true;
    inspect(scratch, 0, fs.statSync(scratch).dev);
  }
  const last = readStatus(path.join(home, "backup-status/latest.json"));
  const disk = fs.statfsSync(root);
  return {
    releaseVolumeAvailableBytes: disk.bsize * disk.bavail,
    releases,
    media,
    backupConfigPresent: regular(path.join(home, "env/backup.env")),
    backupStatusPresent: !!last,
    lastBackupStatus: ["success", "failure"].includes(last?.status) ? last.status : "unknown",
    lastBackupTime: /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(last?.completedAt)
      ? last.completedAt
      : null,
  };
}

module.exports = { inventory, backupTimer };
if (require.main === module) {
  try {
    const home = "/home/ayin";
    const env = loadEnvFile(path.join(home, "env/api.env"));
    const scratch = env.MEDIA_PROCESSING_WORKDIR?.trim() || "/tmp/ayin-media-processing";
    if (!path.isAbsolute(scratch) || ["/", "/tmp", "/home", home].includes(path.resolve(scratch)))
      throw new Error("Invalid work root");
    const report = inventory(home, path.resolve(scratch));
    console.log(JSON.stringify({ ...report, backupTimer: backupTimer() }));
  } catch {
    console.error(
      "AYIN read-only storage inventory incomplete. Check local permissions and paths.",
    );
    process.exitCode = 1;
  }
}
