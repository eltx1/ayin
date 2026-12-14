import { afterEach, describe, expect, it, vi } from "vitest";
import { monitorVodStalls, playWithAutoplayFallback } from "./vod-playback";

function movie() {
  return Object.assign(new EventTarget(), {
    currentTime: 4,
    ended: false,
    paused: false,
    readyState: 2,
    muted: false,
    error: null,
    dataset: {},
    play: vi.fn().mockResolvedValue(undefined),
  });
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("VOD autoplay", () => {
  it("tries with sound, then once muted when autoplay policy requires it", async () => {
    const video = movie();
    const muted: boolean[] = [];
    video.play.mockImplementation(async () => {
      muted.push(video.muted);
      if (!video.muted) throw new DOMException("", "NotAllowedError");
    });
    expect(await playWithAutoplayFallback(video as unknown as HTMLVideoElement, () => true)).toBe(
      true,
    );
    expect(muted).toEqual([false, true]);
  });
  it.each(["AbortError", "NotSupportedError"])("does not override %s", async (name) => {
    const video = movie();
    video.play.mockRejectedValue(new DOMException("", name));
    expect(await playWithAutoplayFallback(video as unknown as HTMLVideoElement, () => true)).toBe(
      false,
    );
    expect(video.play).toHaveBeenCalledOnce();
    expect(video.muted).toBe(false);
  });
  it("never retries an expired playback session", async () => {
    const video = movie();
    let current = true;
    video.play.mockImplementation(async () => {
      current = false;
      throw new DOMException("", "NotAllowedError");
    });
    await playWithAutoplayFallback(video as unknown as HTMLVideoElement, () => current);
    expect(video.play).toHaveBeenCalledOnce();
  });
});

describe("VOD starvation", () => {
  function monitor() {
    vi.useFakeTimers();
    vi.stubGlobal("window", { setTimeout, clearTimeout });
    vi.stubGlobal("document", { visibilityState: "visible" });
    const video = movie(),
      controller = new AbortController(),
      recover = vi.fn();
    const retry = vi.fn();
    monitorVodStalls(video as unknown as HTMLVideoElement, controller.signal, recover, retry);
    video.dispatchEvent(new Event("waiting"));
    return { video, controller, recover, retry };
  }
  it("waits for a stationary clock and tries only once per source", () => {
    const { video, recover, retry } = monitor();
    video.currentTime += 1;
    vi.advanceTimersByTime(23_999);
    expect(recover).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    video.dispatchEvent(new Event("waiting"));
    vi.advanceTimersByTime(20_000);
    expect(recover).toHaveBeenCalledOnce();
    expect(retry).toHaveBeenCalledOnce();
  });
  it.each(["paused", "hidden", "ad", "buffered", "playing", "abort"])(
    "does not reload when %s",
    (condition) => {
      const { video, controller, recover } = monitor();
      if (condition === "paused") video.paused = true;
      if (condition === "hidden") vi.stubGlobal("document", { visibilityState: "hidden" });
      if (condition === "ad") Object.assign(video.dataset, { ayinAdContentIntent: "playing" });
      if (condition === "buffered") video.readyState = 4;
      if (condition === "playing") video.dispatchEvent(new Event("playing"));
      if (condition === "abort") controller.abort();
      vi.advanceTimersByTime(20_000);
      expect(recover).not.toHaveBeenCalled();
    },
  );
});
