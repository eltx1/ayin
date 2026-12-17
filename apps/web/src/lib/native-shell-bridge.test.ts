import { afterEach, describe, expect, it, vi } from "vitest";

import {
  hasLegacyAndroidAudioFocus,
  nativeRemotePlayerCommand,
  normalizeAyinDeepLink,
  normalizePlatform,
  notifyNativePlaybackState,
} from "./native-shell-bridge";

describe("WebView audio focus", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("never asks an installed Android shell to compete with audible or muted playback", () => {
    const notifyPlaybackState = vi.fn();
    vi.stubGlobal("window", {
      AyinNative: { getPlatform: () => "android", notifyPlaybackState },
    });
    expect(hasLegacyAndroidAudioFocus()).toBe(true);
    for (const state of ["playing", "playing", "paused", "playing", "ended"] as const)
      notifyNativePlaybackState(state);
    expect(notifyPlaybackState.mock.calls).toEqual([["paused"], ["ended"]]);
  });

  it.each([
    ["android", true],
    ["ios", undefined],
    ["google-tv", undefined],
    ["fire-tv", undefined],
  ] as const)("keeps playback state for %s without a competing focus owner", (platform, safe) => {
    const notifyPlaybackState = vi.fn();
    vi.stubGlobal("window", {
      AyinNative: { getPlatform: () => platform, webViewOwnsAudioFocus: safe, notifyPlaybackState },
    });
    expect(hasLegacyAndroidAudioFocus()).toBe(false);
    for (const state of ["playing", "paused", "playing", "ended"] as const)
      notifyNativePlaybackState(state);
    expect(notifyPlaybackState.mock.calls).toEqual([
      ["playing"],
      ["paused"],
      ["playing"],
      ["ended"],
    ]);
  });

  it("does not require a bridge on the server or in a regular browser", () => {
    expect(hasLegacyAndroidAudioFocus()).toBe(false);
    notifyNativePlaybackState("playing");
    vi.stubGlobal("window", {});
    expect(hasLegacyAndroidAudioFocus()).toBe(false);
    notifyNativePlaybackState("playing");
  });
});

describe("native shell bridge", () => {
  it("accepts only supported shell platform identifiers", () => {
    expect(normalizePlatform(" Android-TV ")).toBe("android-tv");
    expect(normalizePlatform("fire-tv")).toBe("fire-tv");
    expect(normalizePlatform("unknown-tv")).toBeNull();
  });

  it("maps AYIN custom deep links onto internal web routes", () => {
    expect(normalizeAyinDeepLink("ayin://watch/example-video?autoplay=1")).toBe(
      "/watch/example-video?autoplay=1",
    );
  });

  it("accepts only the canonical HTTPS origin for app links", () => {
    expect(normalizeAyinDeepLink("https://ayin.stream/clips#next")).toBe("/clips#next");
    expect(normalizeAyinDeepLink("https://ayin.stream:443/live/example")).toBe("/live/example");
    expect(normalizeAyinDeepLink("https://ayin.stream:444/clips")).toBeNull();
    expect(normalizeAyinDeepLink("http://ayin.stream/clips")).toBeNull();
    expect(normalizeAyinDeepLink("https://example.com/clips")).toBeNull();
  });

  it("maps hardware media keys onto shared player commands", () => {
    expect(nativeRemotePlayerCommand("PLAY_PAUSE")).toBe("TOGGLE_PLAY");
    expect(nativeRemotePlayerCommand("PLAY")).toBe("PLAY");
    expect(nativeRemotePlayerCommand("PAUSE")).toBe("PAUSE");
    expect(nativeRemotePlayerCommand("REWIND")).toBe("SEEK_BACK");
    expect(nativeRemotePlayerCommand("FAST_FORWARD")).toBe("SEEK_FORWARD");
    expect(nativeRemotePlayerCommand("RIGHT")).toBeNull();
    expect(nativeRemotePlayerCommand("BACK")).toBeNull();
  });
});
