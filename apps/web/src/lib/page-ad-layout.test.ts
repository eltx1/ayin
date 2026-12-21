import { afterEach, describe, expect, it, vi } from "vitest";

import nextConfig from "../../next.config";
import { fetchPageAdLayout } from "./page-ad-layout";

describe("public ad layout in an immutable release", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("keeps the one-minute public cache with no runtime incremental disk writes", async () => {
    expect(nextConfig.experimental?.isrFlushToDisk).toBe(false);
    expect(nextConfig.cacheMaxMemorySize).not.toBe(0);
    const valid = { key: "home_top", routePatterns: ["/"], mobile: 90, desktop: 80 };
    const request = vi.fn(async () =>
      Response.json({ slots: [valid, { ...valid, desktop: 1400 }] }),
    );
    vi.stubGlobal("fetch", request);
    expect(await fetchPageAdLayout()).toEqual([valid]);
    expect(request).toHaveBeenCalledWith(expect.stringMatching(/\/ads\/page\/layout$/), {
      next: { revalidate: 60 },
      signal: expect.any(AbortSignal),
    });
  });

  it("reserves no slot when the layout service is unavailable", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    expect(await fetchPageAdLayout()).toEqual([]);
  });
});
