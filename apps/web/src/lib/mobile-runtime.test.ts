import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import type * as MobileBridge from "./mobile-bridge";
const native = vi.hoisted(() => ({
  request: vi.fn(),
  supports: vi.fn<(capability: string) => boolean>(() => true),
  host: vi.fn(() => true),
}));
vi.mock("./mobile-bridge", async (original) => ({
  ...(await original<typeof MobileBridge>()),
  requestMobile: native.request,
  supportsMobile: native.supports,
  isMobileHost: native.host,
}));
const a = "11111111-1111-4111-8111-111111111111",
  b = "22222222-2222-4222-8222-222222222222",
  installation = "33333333-3333-4333-8333-333333333333";
let identity: unknown,
  config: Record<string, unknown>,
  nativeInfo: Record<string, unknown>,
  storage: Map<string, string>;
beforeEach(() => {
  vi.resetModules();
  native.request.mockReset();
  native.host.mockReturnValue(true);
  native.supports.mockImplementation((name) => name !== "ads.direct");
  config = JSON.parse(readFileSync("../../docs/MOBILE_RUNTIME_CONTRACT.json", "utf8"));
  config = {
    ...config,
    analytics: { enabled: true },
    ads: { ...(config.ads as object), audience: "general" },
  };
  identity = { account: { id: a }, profile: { isKids: false } };
  nativeInfo = {
    platform: "ios",
    appVersion: "1.1.0",
    installationId: installation,
    boundAccountId: a,
    configured: { firebase: true, ads: false },
  };
  storage = new Map();
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
  });
  vi.stubGlobal("window", { location: { pathname: "/", search: "" } });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      if (url.endsWith("/mobile/config")) return Response.json(config);
      if (url.endsWith("/auth/me"))
        return identity ? Response.json(identity) : new Response(null, { status: 401 });
      return new Response(null, { status: 404 });
    }),
  );
  native.request.mockImplementation(async (method: string) =>
    method === "runtime.configure" ? nativeInfo : {},
  );
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
function optIn(id: string) {
  storage.set("ayin.mobile.adult.v1:" + id, "yes");
  storage.set("ayin.mobile.analytics.consent.v1:" + id, "yes");
}
const boot = async () => {
  const runtime = await import("./mobile-runtime");
  await runtime.initializeMobile(new AbortController().signal);
  return runtime;
};
describe("expired config cannot regain optional service authority", () => {
  it("discards a deferred candidate older than 24h and cannot restore analytics on focus", async () => {
    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const dataset: Record<string, string> = {};
    vi.stubGlobal("document", {
      visibilityState: "visible",
      documentElement: { dataset },
      querySelectorAll: () => [],
    });
    optIn(a);
    const runtime = await boot();
    expect(runtime.getMobileState().analyticsConsent).toBe(true);
    dataset.ayinUploadActive = "true";
    config.analytics = { enabled: false };
    await runtime.refreshMobileConfig();
    expect(runtime.getMobileState().configPending).toBe(true);
    clock += 25 * 60 * 60 * 1000;
    config.schemaVersion = 99;
    await runtime.refreshMobileConfig();
    expect(runtime.getMobileState()).toMatchObject({
      configPending: false,
      error: true,
      analyticsConsent: false,
    });
    delete dataset.ayinUploadActive;
    native.request.mockClear();
    expect(await runtime.applyPendingMobileConfig()).toBe(false);
    await runtime.refreshMobileAccount();
    expect(native.request).not.toHaveBeenCalledWith("analytics.consent", { enabled: true });
    expect(runtime.getMobileState().analyticsConsent).toBe(false);
    runtime.trackMobileEvent("follow");
    expect(native.request).not.toHaveBeenCalledWith("analytics.event", expect.anything());
    await expect(runtime.setMobileAnalyticsConsent(true)).rejects.toThrow("ANALYTICS_UNAVAILABLE");
    config.schemaVersion = 1;
    config.analytics = { enabled: true };
    await runtime.refreshMobileConfig();
    expect(runtime.getMobileState().error).toBe(false);
  });
  it("refuses an expired deferred candidate even without a subsequent fetch", async () => {
    let clock = Date.now();
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const dataset: Record<string, string> = {};
    vi.stubGlobal("document", {
      visibilityState: "visible",
      documentElement: { dataset },
      querySelectorAll: () => [],
    });
    const runtime = await boot();
    dataset.ayinUploadActive = "true";
    config.analytics = { enabled: false };
    await runtime.refreshMobileConfig();
    clock += 25 * 60 * 60 * 1000;
    delete dataset.ayinUploadActive;
    native.request.mockClear();
    expect(await runtime.applyPendingMobileConfig()).toBe(false);
    expect(native.request).not.toHaveBeenCalledWith("runtime.configure", expect.anything());
    expect(runtime.getMobileState()).toMatchObject({ configPending: false, error: true });
  });
});
describe("live public config activation (bridge mocks, not SDK/device evidence)", () => {
  function idleDocument(
    dataset: Record<string, string> = {},
    media: { paused: boolean; ended: boolean }[] = [],
  ) {
    vi.stubGlobal("document", {
      visibilityState: "visible",
      documentElement: { dataset },
      querySelectorAll: () => media,
    });
    return dataset;
  }
  it("does not reconfigure native SDKs for an unchanged revision", async () => {
    idleDocument();
    const runtime = await boot();
    native.request.mockClear();
    await runtime.refreshMobileConfig();
    expect(native.request).not.toHaveBeenCalledWith("runtime.configure", expect.anything());
    expect(runtime.getMobileState().configPending).toBe(false);
  });
  it.each(["upload", "web-ad", "video"])(
    "defers changed units during %s and applies exactly once when safe",
    async (operation) => {
      const dataset = idleDocument();
      const runtime = await boot();
      const previous = runtime.getMobileState().configRevision;
      config.analytics = { enabled: false };
      if (operation === "upload") dataset.ayinUploadActive = "true";
      if (operation === "web-ad") dataset.ayinWebAdActive = "true";
      if (operation === "video") idleDocument(dataset, [{ paused: false, ended: false }]);
      native.request.mockClear();
      await runtime.refreshMobileConfig();
      expect(runtime.getMobileState().configRevision).toBe(previous);
      expect(runtime.getMobileState().configPending).toBe(true);
      expect(native.request).not.toHaveBeenCalledWith("runtime.configure", expect.anything());
      delete dataset.ayinUploadActive;
      delete dataset.ayinWebAdActive;
      idleDocument(dataset);
      expect(await runtime.applyPendingMobileConfig()).toBe(true);
      expect(await runtime.applyPendingMobileConfig()).toBe(false);
      expect(runtime.getMobileState().configRevision).not.toBe(previous);
      expect(
        native.request.mock.calls.filter(([method]) => method === "runtime.configure"),
      ).toHaveLength(1);
    },
  );
  it("retains a pending candidate after a native busy rejection", async () => {
    idleDocument();
    const runtime = await boot();
    config.analytics = { enabled: false };
    native.request.mockImplementation(async (method: string) => {
      if (method === "runtime.configure") throw new Error("BUSY");
      return {};
    });
    await runtime.refreshMobileConfig();
    expect(runtime.getMobileState().configPending).toBe(true);
    native.request.mockImplementation(async (method: string) =>
      method === "runtime.configure" ? nativeInfo : {},
    );
    expect(await runtime.applyPendingMobileConfig()).toBe(true);
  });
  it("keeps the last valid configuration after invalid remote data", async () => {
    idleDocument();
    const runtime = await boot(),
      previous = runtime.getMobileState().configRevision;
    config.schemaVersion = 99;
    await runtime.refreshMobileConfig();
    expect(runtime.getMobileState().configRevision).toBe(previous);
    expect(runtime.getMobileState().configFetchFailed).toBe(true);
    expect(runtime.getMobileState().error).toBe(false);
  });
  it("does not erase incoming sources during initial unbound login, but clears on a real account switch", async () => {
    nativeInfo.boundAccountId = null;
    const runtime = await boot();
    expect(native.request).not.toHaveBeenCalledWith("upload.clear");
    identity = { account: { id: b }, profile: { isKids: false } };
    await runtime.refreshMobileAccount();
    expect(native.request).toHaveBeenCalledWith("upload.clear");
  });
  it("does not erase a retained source on temporary identity/network failure or notification opt-out", async () => {
    const runtime = await boot();
    native.request.mockClear();
    await runtime.disableMobileNotifications().catch(() => undefined);
    expect(native.request).not.toHaveBeenCalledWith("upload.clear");
    vi.mocked(fetch).mockRejectedValueOnce(new Error("offline"));
    await runtime.refreshMobileAccount();
    expect(native.request).not.toHaveBeenCalledWith("upload.clear");
    await runtime.detachMobileSession();
    expect(native.request).toHaveBeenCalledWith("upload.clear");
  });
  it("retains source ownership through a transient lookup failure and clears before a later account switch", async () => {
    const runtime = await boot();
    native.request.mockClear();
    vi.mocked(fetch).mockRejectedValueOnce(new Error("offline"));
    await runtime.refreshMobileAccount();
    expect(native.request).not.toHaveBeenCalledWith("upload.clear");
    identity = { account: { id: b }, profile: { isKids: false } };
    await runtime.refreshMobileAccount();
    expect(native.request).toHaveBeenCalledWith("upload.clear");
  });
});
describe("mobile identity, consent and notification orchestration (bridge mocks, not device evidence)", () => {
  it("holds the web-ad lease until every active break ends and hides an existing native banner", async () => {
    vi.stubGlobal("document", { documentElement: { dataset: {} } });
    const { beginWebAdBreak } = await import("./mobile-web-ads");
    const endA = beginWebAdBreak(),
      endB = beginWebAdBreak();
    expect(document.documentElement.dataset.ayinWebAdActive).toBe("true");
    expect(native.request).toHaveBeenCalledWith("ads.hideBanner");
    endA();
    endA();
    expect(document.documentElement.dataset.ayinWebAdActive).toBe("true");
    endB();
    expect(document.documentElement.dataset.ayinWebAdActive).toBeUndefined();
  });
  it("revokes WebView eligibility synchronously throughout an in-flight identity refresh", async () => {
    optIn(a);
    config.webViewAds = {
      android: { pageAdsEnabled: true, videoAdsEnabled: true },
      ios: { pageAdsEnabled: true, videoAdsEnabled: true },
    };
    const runtime = await boot();
    const { webAdvertisingAllowed } = await import("./mobile-web-ads");
    const eligibility: boolean[] = [];
    const stop = runtime.subscribeMobile(() => eligibility.push(webAdvertisingAllowed("page")));
    expect(webAdvertisingAllowed("page")).toBe(true);
    const refreshing = runtime.refreshMobileAccount();
    expect(webAdvertisingAllowed("page")).toBe(false);
    expect(eligibility[0]).toBe(false);
    await refreshing;
    expect(webAdvertisingAllowed("page")).toBe(true);
    expect(eligibility.at(-1)).toBe(true);
    stop();
  });
  it.each(["android", "ios"] as const)(
    "enables explicit %s WebView inventory independently of native SDK delivery",
    async (platform) => {
      optIn(a);
      nativeInfo.platform = platform;
      config.webViewAds = {
        android: { pageAdsEnabled: platform === "android", videoAdsEnabled: false },
        ios: { pageAdsEnabled: platform === "ios", videoAdsEnabled: true },
      };
      const runtime = await boot();
      const { webAdvertisingAllowed } = await import("./mobile-web-ads");
      expect(runtime.nativeBannerEnabled()).toBe(false);
      expect(webAdvertisingAllowed("page")).toBe(true);
      expect(webAdvertisingAllowed("video")).toBe(platform === "ios");
      const sent = native.request.mock.calls.find(([method]) => method === "runtime.configure")?.[1]
        .config;
      expect(sent).not.toHaveProperty("webViewAds");
      expect(runtime.getMobileState().config?.webViewAds).toEqual(config.webViewAds);
      expect(native.request.mock.calls.some(([method]) => method === "privacy.request")).toBe(
        false,
      );
      // Removing registration capability must fail closed even with remote opt-in.
      native.supports.mockImplementation((capability) => capability !== "ads.webview");
      expect(webAdvertisingAllowed("page")).toBe(false);
    },
  );
  it("runs website and video ads inside the app in addition to native app ads", async () => {
    optIn(a);
    const ads = config.ads as {
      enabled: boolean;
      testMode: boolean;
      banner: { enabled: boolean };
      platforms: { android: { enabled: boolean; bannerUnitId: string } };
    };
    ads.enabled = true;
    ads.banner.enabled = true;
    ads.platforms.android.enabled = true;
    ads.platforms.android.bannerUnitId = "/23374456398/AYIN/android_banner";
    (nativeInfo.configured as { ads: boolean }).ads = true;
    nativeInfo.platform = "android";
    config.webViewAds = {
      android: { pageAdsEnabled: true, videoAdsEnabled: true },
      ios: { pageAdsEnabled: true, videoAdsEnabled: true },
    };
    const runtime = await boot();
    const { webAdvertisingAllowed } = await import("./mobile-web-ads");
    expect(runtime.nativeBannerEnabled()).toBe(true);
    expect(webAdvertisingAllowed("page")).toBe(true);
    expect(webAdvertisingAllowed("video")).toBe(true);
  });
  it("keeps WebView ads closed by default and after adult/profile eligibility is revoked", async () => {
    optIn(a);
    const runtime = await boot();
    const { webAdvertisingAllowed } = await import("./mobile-web-ads");
    expect(webAdvertisingAllowed("page")).toBe(false);
    config.webViewAds = {
      android: { pageAdsEnabled: true, videoAdsEnabled: true },
      ios: { pageAdsEnabled: true, videoAdsEnabled: true },
    };
    await runtime.initializeMobile(new AbortController().signal);
    expect(webAdvertisingAllowed("page")).toBe(true);
    await runtime.setMobileAdultAffirmation(false);
    expect(webAdvertisingAllowed("page")).toBe(false);
    identity = { account: { id: a }, profile: { isKids: true } };
    await runtime.refreshMobileAccount();
    expect(webAdvertisingAllowed("video")).toBe(false);
  });
  it("projects GAM from the other platform before configuring an older shell", async () => {
    optIn(a);
    const ads = config.ads as {
      enabled: boolean;
      platforms: { android: { bannerUnitId: string } };
    };
    ads.enabled = true;
    ads.platforms.android.bannerUnitId = "/1/banner";
    native.supports.mockImplementation((capability) => capability !== "ads.gam");
    const runtime = await boot();
    expect(runtime.getMobileState().config?.ads.enabled).toBe(false);
    expect(runtime.getMobileState().analyticsConsent).toBe(true);
    expect(
      native.request.mock.calls.find(([method]) => method === "runtime.configure")?.[1].config.ads
        .platforms.android.bannerUnitId,
    ).toBe("");
    expect(native.request.mock.calls.some(([method]) => method === "privacy.request")).toBe(false);
    expect(runtime.nativeBannerEnabled()).toBe(false);
  });
  it("offers interstitials only for distinct browse transitions with all gates satisfied", async () => {
    optIn(a);
    const ads = config.ads as {
      enabled: boolean;
      interstitial: { enabled: boolean };
      platforms: { ios: { enabled: boolean } };
    };
    ads.enabled = true;
    ads.interstitial.enabled = true;
    ads.platforms.ios.enabled = true;
    nativeInfo.configured = { firebase: true, ads: true };
    const runtime = await boot();
    runtime.updateMobilePrivacy(true);
    native.request.mockClear();
    for (const [previous, next] of [
      [null, "/"],
      ["/", "/"],
      ["/watch/a", "/"],
      ["/", "/clips"],
      ["/upload", "/search"],
    ])
      runtime.requestBrowseInterstitial(previous ?? null, next!);
    expect(native.request).not.toHaveBeenCalled();
    runtime.requestBrowseInterstitial("/", "/search");
    expect(native.request).toHaveBeenCalledExactlyOnceWith("ads.interstitial", {
      placement: "browse_transition",
      naturalTransition: true,
    });
    native.request.mockClear();
    runtime.updateMobilePrivacy(false);
    runtime.requestBrowseInterstitial("/search", "/");
    expect(native.request).not.toHaveBeenCalled();
    runtime.updateMobilePrivacy(true);
    identity = { account: { id: a }, profile: { isKids: true } };
    await runtime.refreshMobileAccount();
    native.request.mockClear();
    runtime.requestBrowseInterstitial("/search", "/");
    expect(native.request).not.toHaveBeenCalled();
  });
  it("keeps Firebase collection off until identity, adult choice and profile are verified", async () => {
    optIn(a);
    const runtime = await boot();
    const calls = native.request.mock.calls;
    const consentCalls = calls.filter(([method]) => method === "analytics.consent");
    // Revoke once at bootstrap, then restore only after confirming the profile.
    expect(consentCalls.map(([, params]) => params.enabled)).toEqual([false, true]);
    expect(runtime.getMobileState().analyticsConsent).toBe(true);
  });
  it("does not restore stored opt-in for a child, missing profile or unconfirmed adult", async () => {
    optIn(a);
    identity = { account: { id: a }, profile: { isKids: true } };
    const runtime = await boot();
    expect(
      native.request.mock.calls.some(
        ([method, value]) => method === "analytics.consent" && value.enabled === true,
      ),
    ).toBe(false);
    expect(runtime.getMobileState().analyticsConsent).toBe(false);
    identity = { account: { id: a } };
    await runtime.refreshMobileAccount();
    expect(runtime.getMobileState().analyticsConsent).toBe(false);
    identity = { account: { id: a }, profile: { isKids: false } };
    storage.delete("ayin.mobile.adult.v1:" + a);
    await runtime.refreshMobileAccount();
    expect(runtime.getMobileState().analyticsConsent).toBe(false);
  });
  it("preserves native push binding on verified same-owner reload", async () => {
    const runtime = await boot();
    expect(runtime.getMobileAccountId()).toBe(a);
    expect(native.request.mock.calls.some(([method]) => method === "session.reset")).toBe(false);
  });
  it("resets a different persisted owner before assigning any analytics identity", async () => {
    nativeInfo.boundAccountId = b;
    optIn(a);
    await boot();
    const reset = native.request.mock.calls.findIndex(([method]) => method === "session.reset");
    const user = native.request.mock.calls.findIndex(
      ([method, params]) => method === "analytics.user" && params?.id !== null,
    );
    expect(reset).toBeGreaterThan(-1);
    expect(user).toBeGreaterThan(reset);
  });
  it("turns off analytics on same-account child profile switch and does not inherit another account's consent", async () => {
    optIn(a);
    const runtime = await boot();
    identity = { account: { id: a }, profile: { isKids: true } };
    await runtime.refreshMobileAccount();
    expect(runtime.getMobileState().analyticsConsent).toBe(false);
    identity = { account: { id: b }, profile: { isKids: false } };
    await runtime.refreshMobileAccount();
    expect(runtime.getMobileAccountId()).toBe(b);
    expect(runtime.getMobileState().analyticsConsent).toBe(false);
    expect(native.request.mock.calls.some(([method]) => method === "session.reset")).toBe(true);
  });
  it("ignores late previous-account token and notification events", async () => {
    const runtime = await boot();
    identity = { account: { id: b }, profile: { isKids: false } };
    await runtime.refreshMobileAccount();
    expect(await runtime.registerMobileTokenEvent(a, "FCM_TOKEN_12345678901234567890")).toBe(false);
    expect(runtime.currentMobileRecipient(a)).toBe(false);
    expect(runtime.currentMobileRecipient(b)).toBe(true);
    expect(
      vi
        .mocked(fetch)
        .mock.calls.some(
          ([url, init]) => String(url).endsWith("/mobile/devices") && init?.method === "POST",
        ),
    ).toBe(false);
  });
  it("Firebase unavailable never invalidates verified AYIN authentication", async () => {
    nativeInfo.configured = { firebase: false, ads: true };
    native.request.mockImplementation(async (method: string) => {
      if (method.startsWith("analytics.")) throw new Error("FIREBASE_UNAVAILABLE");
      return method === "runtime.configure" ? nativeInfo : {};
    });
    const runtime = await boot();
    expect(runtime.getMobileAccountId()).toBe(a);
    expect(runtime.getMobileState().ready).toBe(true);
    expect(runtime.getMobileState().analyticsConsent).toBe(false);
  });
  it("failed config produces a nonblocking disabled native runtime", async () => {
    config.schemaVersion = 99;
    const runtime = await boot();
    expect(runtime.getMobileState()).toMatchObject({
      ready: true,
      error: true,
      canRequestAds: false,
      analyticsConsent: false,
    });
    expect(native.request).not.toHaveBeenCalled();
  });
  it("ordinary browser does not fetch native config or invoke native SDKs", async () => {
    native.host.mockReturnValue(false);
    await boot();
    expect(fetch).not.toHaveBeenCalled();
    expect(native.request).not.toHaveBeenCalled();
  });
  it("clears a persisted push owner when its authenticated session has expired", async () => {
    identity = null;
    const runtime = await boot();
    expect(runtime.getMobileAccountId()).toBeNull();
    expect(native.request.mock.calls.some(([method]) => method === "session.reset")).toBe(true);
  });
  it("does not undo a local notification opt-out after a failed server detach", async () => {
    config.notifications = { enabled: true, types: ["system"], richMedia: false };
    const runtime = await boot();
    await expect(runtime.disableMobileNotifications()).rejects.toThrow("DEVICE_DETACH_FAILED");
    expect(runtime.getMobileState().notificationsEnabled).toBe(false);
    vi.mocked(fetch).mockClear();
    native.request.mockClear();
    await runtime.refreshMobileAccount();
    expect(
      vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("/mobile/devices/")),
    ).toBe(false);
    expect(native.request.mock.calls.some(([method]) => method === "notifications.token")).toBe(
      false,
    );
  });
});

describe("automatic app ads with a simulated mobile bridge", () => {
  function configureAds(platform: "android" | "ios" = "android") {
    const inventory = {
      enabled: true,
      bannerUnitId: "/21775744923/example/adaptive-banner",
      interstitialUnitId: "/21775744923/example/interstitial",
    };
    config.ads = {
      ...(config.ads as object),
      enabled: true,
      banner: { enabled: true },
      platforms: { android: inventory, ios: inventory },
    };
    config.webViewAds = {
      android: { pageAdsEnabled: true, videoAdsEnabled: true },
      ios: { pageAdsEnabled: true, videoAdsEnabled: true },
    };
    nativeInfo.platform = platform;
    nativeInfo.configured = { firebase: true, ads: true };
    native.request.mockImplementation(async (method: string) =>
      method === "runtime.configure"
        ? nativeInfo
        : method === "privacy.request"
          ? { canRequestAds: true }
          : {},
    );
  }
  const checks = () => native.request.mock.calls.filter(([method]) => method === "privacy.request");
  it.each(["android", "ios"] as const)(
    "dispatches %s placements directly with no privacy calls or stored consent",
    async (platform) => {
      configureAds(platform);
      native.supports.mockImplementation((name) => name !== "privacy");
      identity = null;
      nativeInfo.boundAccountId = null;
      vi.stubGlobal("document", { visibilityState: "visible" });
      const runtime = await boot();
      runtime.updateMobilePrivacy(false);
      expect(runtime.getMobileState()).toMatchObject({
        canRequestAds: true,
        analyticsConsent: false,
        adultAffirmed: false,
      });
      const detach = runtime.mountBrowseBanner("/");
      expect(native.request).toHaveBeenCalledWith("ads.banner", { placement: "browse_bottom" });
      expect(native.request.mock.calls.some(([name]) => name.startsWith("privacy."))).toBe(false);
      expect(storage.has("ayin.mobile.adult.v1:guest")).toBe(false);
      detach();
    },
  );

  it("gives the direct API priority when both capabilities exist and honors the kill switch", async () => {
    configureAds();
    native.supports.mockReturnValue(true);
    const runtime = await boot();
    expect(checks()).toHaveLength(0);
    expect(runtime.getMobileState().canRequestAds).toBe(true);
    config.ads = { ...(config.ads as object), enabled: false };
    await runtime.initializeMobile(new AbortController().signal);
    expect(runtime.getMobileState().canRequestAds).toBe(false);
    expect(checks()).toHaveLength(0);
  });
  it("resumes a deferred installed build when a playing preview stops", async () => {
    configureAds();
    const media = { paused: false, ended: false };
    vi.stubGlobal("document", {
      visibilityState: "visible",
      documentElement: { dataset: {} },
      querySelectorAll: () => [media],
    });
    const runtime = await boot();
    expect(checks()).toHaveLength(0);
    media.paused = true;
    runtime.startMobileAds();
    runtime.startMobileAds();
    expect(checks()).toHaveLength(1);
  });
  it("dismisses banners that finish native initialization after legacy playback starts", async () => {
    configureAds();
    const media = { paused: true, ended: false };
    vi.stubGlobal("document", {
      visibilityState: "visible",
      documentElement: { dataset: {} },
      querySelectorAll: () => [media],
    });
    window.AyinNative = { getPlatform: () => "android" };
    const runtime = await boot();
    const close = runtime.mountBrowseBanner("/");
    expect(native.request).toHaveBeenCalledWith("ads.banner", { placement: "browse_bottom" });
    const report = (type: string, format = "banner") =>
      runtime.suppressLatePlaybackBanner({ type, format });
    native.request.mockClear();
    report("ad.request");
    report("ad.loaded");
    expect(native.request).not.toHaveBeenCalled();
    close();
    native.request.mockClear();
    window.location.pathname = "/ar/watch/demo";
    report("ad.request");
    expect(native.request).toHaveBeenCalledWith("ads.hideBanner");
    window.location.pathname = "/";
    media.paused = false;
    report("ad.loaded");
    report("ad.request", "interstitial");
    report("ad.failed");
    expect(native.request.mock.calls).toEqual([["ads.hideBanner"], ["ads.hideBanner"]]);
    window.AyinNative = { getPlatform: () => "android", webViewOwnsAudioFocus: true };
    report("ad.loaded");
    expect(native.request).toHaveBeenCalledTimes(2);
  });

  it.each(["retry", "left", "video", "unmounted", "started"] as const)(
    "handles a rejected placement command once, without extra SDK requests on %s",
    async (scenario) => {
      configureAds();
      config.ads = { ...(config.ads as object), retryCount: 1, retryBackoffMs: 2000 };
      vi.stubGlobal("document", {
        visibilityState: "visible",
        documentElement: { dataset: {} },
        querySelectorAll: () => [],
      });
      const runtime = await boot();
      expect(runtime.getMobileState().canRequestAds).toBe(true);
      vi.useFakeTimers();
      try {
        native.request.mockImplementation(async (method: string) => {
          if (method === "ads.banner" && scenario !== "started")
            throw new Error("MOBILE_REQUEST_FAILED");
          return { state: "loading" };
        });
        const close = runtime.mountBrowseBanner("/");
        await vi.advanceTimersByTimeAsync(1);
        if (scenario === "left") window.location.pathname = "/ar/watch/demo";
        if (scenario === "unmounted") close();
        if (scenario === "video") document.documentElement.dataset.ayinWebAdActive = "true";
        await vi.advanceTimersByTimeAsync(10000);
        expect(native.request.mock.calls.filter(([name]) => name === "ads.banner")).toHaveLength(
          scenario === "retry" ? 2 : 1,
        );
        if (scenario !== "unmounted") close();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(["android", "ios"] as const)(
    "starts %s for a guest without preferences or sign-in",
    async (platform) => {
      configureAds(platform);
      identity = null;
      nativeInfo.boundAccountId = null;
      window.location.pathname = "/ar";
      const runtime = await boot();
      expect(checks()).toHaveLength(1);
      expect(runtime.getMobileState()).toMatchObject({
        ready: true,
        canRequestAds: true,
        adultAffirmed: false,
        analyticsConsent: false,
      });
      expect(runtime.nativeBannerEnabled()).toBe(true);
      const { webAdvertisingAllowed } = await import("./mobile-web-ads");
      expect(webAdvertisingAllowed("page")).toBe(true);
      expect(webAdvertisingAllowed("video")).toBe(true);
      await runtime.refreshMobileAccount();
      expect(checks()).toHaveLength(1);
      expect(storage.has("ayin.mobile.adult.v1:guest")).toBe(false);
      expect(native.request).not.toHaveBeenCalledWith("analytics.consent", { enabled: true });
    },
  );

  it("starts viewer and config reads together and lets ads proceed while Firebase is still busy", async () => {
    configureAds();
    const blocked = Promise.withResolvers<void>();
    native.request.mockImplementation(async (method: string) => {
      if (method === "runtime.configure") return nativeInfo;
      if (method === "analytics.consent") await blocked.promise;
      return { canRequestAds: true };
    });
    const runtime = await import("./mobile-runtime");
    const pending = runtime.initializeMobile(new AbortController().signal);
    expect(
      vi
        .mocked(fetch)
        .mock.calls.map(([url]) => String(url).split("/").slice(-2).join("/"))
        .sort(),
    ).toEqual(["auth/me", "mobile/config"]);
    try {
      await vi.waitFor(() => expect(runtime.getMobileState().canRequestAds).toBe(true));
      expect(runtime.mobileIdentityRefreshing()).toBe(false);
      expect(runtime.getMobileState().analyticsConsent).toBe(false);
      expect(checks()).toHaveLength(1);
    } finally {
      blocked.resolve();
      await pending;
    }
  });
  it("accepts no implied SDK permission while a request is slow and drops a stale grant on profile change", async () => {
    configureAds();
    const wait = Promise.withResolvers<{ canRequestAds: boolean }>();
    native.request.mockImplementation(async (method: string) =>
      method === "runtime.configure"
        ? nativeInfo
        : method === "privacy.request"
          ? wait.promise
          : {},
    );
    const runtime = await boot();
    expect(runtime.getMobileState().canRequestAds).toBe(false);
    await runtime.refreshMobileNavigation(new AbortController().signal);
    expect(checks()).toHaveLength(1);
    identity = { account: { id: a }, profile: { isKids: true } };
    await runtime.refreshMobileAccount();
    wait.resolve({ canRequestAds: true });
    await wait.promise;
    runtime.updateMobilePrivacy(true);
    expect(runtime.getMobileState().canRequestAds).toBe(false);
    expect(runtime.nativeBannerEnabled()).toBe(false);
    const { webAdvertisingAllowed } = await import("./mobile-web-ads");
    expect(webAdvertisingAllowed("page")).toBe(false);
    expect(webAdvertisingAllowed("video")).toBe(false);
  });
  it("leaves sign-in and banner eligibility intact on a push service failure", async () => {
    configureAds();
    config.notifications = { enabled: true, types: ["system"], richMedia: false };
    const original = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((url, options) =>
      String(url).includes("/mobile/devices/")
        ? Promise.reject(new Error("offline"))
        : original(url, options),
    );
    const runtime = await boot();
    expect(runtime.getMobileAccountId()).toBe(a);
    expect(runtime.getMobileState()).toMatchObject({
      canRequestAds: true,
      notificationsEnabled: false,
    });
    expect(native.request.mock.calls.some(([name]) => name === "session.reset")).toBe(false);
  });
  it("automatically retries a failed SDK read on resume and respects a negative result", async () => {
    configureAds();
    let failure = true;
    native.request.mockImplementation(async (method: string) => {
      if (method === "runtime.configure") return nativeInfo;
      if (method === "privacy.request" && failure) throw new Error("BACKGROUND");
      return { canRequestAds: false };
    });
    const runtime = await boot();
    expect(checks()).toHaveLength(1);
    failure = false;
    await runtime.refreshMobileAccount();
    await runtime.refreshMobileAccount();
    expect(checks()).toHaveLength(2);
    expect(runtime.getMobileState().canRequestAds).toBe(false);
    runtime.requestBrowseInterstitial("/", "/search");
    expect(native.request.mock.calls.some(([name]) => name === "ads.interstitial")).toBe(false);
  });
  it.each(["/ar/watch/demo", "/clips", "/ar/upload"])(
    "defers native forms on %s until browsing",
    async (path) => {
      configureAds();
      window.location.pathname = path;
      const runtime = await boot();
      expect(checks()).toHaveLength(0);
      window.location.pathname = "/ar/search";
      await runtime.refreshMobileNavigation(new AbortController().signal);
      expect(checks()).toHaveLength(1);
    },
  );
  it.each([
    "kids",
    "unknown profile",
    "explicit restriction",
    "disabled platform",
    "kids route",
    "offline",
  ])("does not ask the SDK for %s", async (kind) => {
    configureAds();
    if (kind === "kids") identity = { account: { id: a }, profile: { isKids: true } };
    if (kind === "unknown profile") identity = { account: { id: a } };
    if (kind === "explicit restriction") storage.set("ayin.mobile.adult.v1:" + a, "no");
    if (kind === "kids route") window.location.search = "?kids=1";
    if (kind === "disabled platform")
      (config.ads as { platforms: { android: { enabled: boolean } } }).platforms.android.enabled =
        false;
    if (kind === "offline") vi.mocked(fetch).mockRejectedValueOnce(new Error("offline"));
    const runtime = await boot();
    expect(checks()).toHaveLength(0);
    expect(runtime.getMobileState().canRequestAds).toBe(false);
    expect(runtime.nativeBannerEnabled()).toBe(false);
  });
});
