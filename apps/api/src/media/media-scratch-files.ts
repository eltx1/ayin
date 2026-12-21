import { lstat, mkdir, opendir, readFile, realpath, rmdir, unlink } from "node:fs/promises";
import { dirname, join, sep } from "node:path";

// Only these files can be produced by the AYIN VOD worker. A directory name
// by itself never authorizes a recursive removal of its contents.
const output =
  /^(?:input\.(?:mp4|mov|mkv|webm|avi|mpeg|m2ts|3gp|3g2|m4v|wmv|flv|ogv|mxf|source)|canonical(?:-verified)?\.mp4|canonical\.mp4\.thumbnail\.jpg|\.ayin-settled-[a-f0-9-]{36}\.tmp)$/;
const rendition = /^hls\/(?:360|480|720|1080)p$/;
const segment = /^(?:index\.m3u8|segment-\d{6,}\.ts)(?:\.tmp)?$/;

export function hasScratchMount(directory: string, mountInfo: string): boolean {
  return mountInfo
    .trimEnd()
    .split("\n")
    .some((line) => {
      const field = line.split(" ")[4];
      if (!field?.startsWith("/")) return true;
      const mount = field.replace(/\\([0-7]{3})/g, (_, octal: string) =>
        String.fromCharCode(Number.parseInt(octal, 8)),
      );
      return mount === directory || mount.startsWith(directory + sep);
    });
}

export async function assertLocalDirectory(directory: string) {
  const info = await lstat(directory);
  if (
    !info.isDirectory() ||
    (await realpath(directory)) !== directory ||
    (process.getuid && info.uid !== process.getuid()) ||
    (info.mode & 0o022) !== 0
  )
    throw new Error("Unsafe media scratch directory");
  return info;
}

export async function assertNoMounts(directory: string) {
  if (
    process.platform === "linux" &&
    hasScratchMount(directory, await readFile("/proc/self/mountinfo", "utf8"))
  )
    throw new Error("Mounted media scratch path");
}

export async function createRenditionDirectory(directory: string) {
  const parent = dirname(directory);
  await mkdir(parent, { recursive: true, mode: 0o700 });
  await assertLocalDirectory(parent);
  await assertNoMounts(parent);
  // Each attempt has a fresh claim. Never clear or reuse a pre-existing destination.
  await mkdir(directory, { mode: 0o700 });
}

export async function removeScratchEntry(path: string, relative: string): Promise<void> {
  const info = await lstat(path);
  if (info.isDirectory() && (relative === "hls" || rendition.test(relative))) {
    await assertLocalDirectory(path);
    for await (const child of await opendir(path)) {
      await removeScratchEntry(join(path, child.name), relative + "/" + child.name);
    }
    await rmdir(path);
    return;
  }
  const parts = relative.split("/");
  const known =
    output.test(relative) ||
    relative === "hls/master.m3u8" ||
    (parts.length === 3 && rendition.test(parts.slice(0, 2).join("/")) && segment.test(parts[2]!));
  if (
    !known ||
    !info.isFile() ||
    info.nlink !== 1 ||
    (process.getuid && info.uid !== process.getuid())
  )
    throw new Error("Unrecognized scratch entry");
  await unlink(path);
}
