import { afterEach, describe, expect, it, vi } from "vitest";
import {
  allowGeneralWatchPageAds,
  pageAdsSuppressed,
  subscribePageAdSuppression,
} from "./page-ad-suppression";

afterEach(() => vi.unstubAllGlobals());

describe("Watch page ad decisions", () => {
  it("does not query placements before a general playback response or after invalidation", () => {
    const location = { pathname: "/ar/watch/one", search: "" };
    vi.stubGlobal("window", { location, addEventListener: vi.fn(), removeEventListener: vi.fn() });
    const changed = vi.fn();
    const stop = subscribePageAdSuppression(changed);
    expect(pageAdsSuppressed()).toBe(true);
    const revoke = allowGeneralWatchPageAds();
    expect(pageAdsSuppressed()).toBe(false);
    location.search = "?kids=1";
    expect(pageAdsSuppressed()).toBe(true);
    location.search = "";
    location.pathname = "/ar/watch/two";
    expect(pageAdsSuppressed()).toBe(true);
    location.pathname = "/ar/watch/one";
    revoke();
    expect(pageAdsSuppressed()).toBe(true);
    expect(changed).toHaveBeenCalledTimes(2);
    stop();
    location.pathname = "/ar/search";
    expect(pageAdsSuppressed()).toBe(false);
  });

  it("does not let a stale cleanup affect a subsequent viewer on the same video", () => {
    vi.stubGlobal("window", { location: { pathname: "/watch/one", search: "" } });
    const first = allowGeneralWatchPageAds();
    const second = allowGeneralWatchPageAds();
    first();
    expect(pageAdsSuppressed()).toBe(false);
    second();
    expect(pageAdsSuppressed()).toBe(true);
  });
});
