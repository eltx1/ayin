import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import audit from "./audit-storage.cjs";

test("inventory reads counts without changing files or exposing private data", (t) => {
  const home = mkdtempSync(join(tmpdir(), "ayin-inventory-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const release = join(home, "htdocs/releases/20261209T173921Z-0123456789ab");
  mkdirSync(join(release, ".git"), { recursive: true });
  writeFileSync(join(release, ".git/HEAD"), "0123456789ab" + "0".repeat(28));
  mkdirSync(join(release, "apps/web/.next"), { recursive: true });
  writeFileSync(join(release, "apps/web/.next/BUILD_ID"), "web");
  mkdirSync(join(release, "apps/api/dist"), { recursive: true });
  for (const name of ["main", "media-worker", "warehouse-worker", "analytics-worker"]) {
    writeFileSync(join(release, "apps/api/dist", name + ".js"), "built");
  }
  mkdirSync(join(home, "htdocs/releases/20260905T215325Z-ca909276d1b0/apps/web/.next/cache"), {
    recursive: true,
  });
  symlinkSync(release, join(home, "htdocs/current"));
  const scratch = join(home, "scratch");
  const jobId = "00000000-0000-4000-8000-000000000000";
  const claimHash = "1234567890abcdef";
  const job = join(scratch, jobId + "-" + claimHash);
  mkdirSync(join(job, "hls", "360p"), { recursive: true });
  writeFileSync(
    join(job, ".ayin-scratch-owner.json"),
    JSON.stringify({ version: 1, jobId, claimHash, localWorkSettled: true }),
  );
  writeFileSync(join(job, "hls", "360p", "segment-000001.ts"), "123");
  symlinkSync(join(home, "backup-status"), join(job, "untrusted"));
  mkdirSync(join(home, "backup-status"));
  writeFileSync(
    join(home, "backup-status/latest.json"),
    JSON.stringify({ status: "success", objectKey: "forbidden" }),
  );
  const before = readdirSync(home, { recursive: true });
  const info = audit.inventory(home, scratch);
  assert.equal(info.releases.count, 1);
  assert.equal(info.releases.directories, 2);
  assert.equal(info.releases.incomplete, 1);
  assert.equal(info.releases.currentBuildPresent, true);
  assert.equal(info.backupConfigPresent, false);
  assert.equal(info.backupStatusPresent, true);
  assert.equal(info.lastBackupStatus, "success");
  assert.equal(info.media.sealed, 1);
  assert.equal(info.media.logicalBytes, 3);
  assert.equal(info.media.skipped, 1);
  assert.doesNotMatch(JSON.stringify(info), /forbidden|1234567890abcdef|untrusted/);
  assert.deepEqual(readdirSync(home, { recursive: true }), before);
  writeFileSync(join(scratch, "orphan.part"), "1234");
  assert.equal(audit.inventory(home, scratch).media.logicalBytes, 7);
  assert.equal(audit.inventory(home, scratch).media.unverified, 1);
});

test("timer inspection distinguishes missing, inactive and unconfirmed from active and enabled", () => {
  const read = (stdout, status = 0) =>
    audit.backupTimer((file, args) => {
      assert.equal(file, "/usr/bin/systemctl");
      assert.equal(args[0], "show");
      assert.equal(args.at(-1), "ayin-postgres-backup.timer");
      return { status, stdout };
    });
  assert.equal(read("LoadState=not-found\n", 4), "missing");
  assert.equal(read("", 1), "unknown");
  assert.equal(read("LoadState=loaded\nActiveState=inactive"), "inactive");
  assert.equal(read("LoadState=loaded\nActiveState=active"), "active-unconfirmed");
  assert.equal(
    read("LoadState=loaded\nActiveState=active\nUnitFileState=enabled"),
    "active-enabled",
  );
});
