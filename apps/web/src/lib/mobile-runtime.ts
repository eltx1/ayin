"use client";
import { apiBaseUrl } from "./api";
import {
  cachedMobileConfig,
  rememberMobileConfig,
  mobileConfigRevision,
  maxConfigAgeMs,
} from "./mobile-config-cache";
import {
  isMobileHost,
  mobileScreenName,
  requestMobile,
  supportsMobile,
  validMobileAnalytics,
  type MobileEventName,
  type MobileInfo,
  type MobileNativeEvent,
} from "./mobile-bridge";
import { hasLegacyAndroidAudioFocus } from "./native-shell-bridge";
import {
  emptyNotificationPreferences,
  parseMobileConfig,
  mobileConfigForCapabilities,
  type MobileConfig,
  type NotificationPreferences,
} from "./mobile-config";
export interface MobileState {
  adultAffirmed: boolean;
  ready: boolean;
  config: MobileConfig | null;
  info: MobileInfo | null;
  analyticsConsent: boolean;
  canRequestAds: boolean;
  preferences: NotificationPreferences;
  notificationsEnabled: boolean;
  error: boolean;
  configRevision: string | null;
  configAppliedAt: string | null;
  lastConfigCheckAt: string | null;
  configSource: "remote" | "cache" | null;
  configPending: boolean;
  configFetchFailed: boolean;
}
const initial: MobileState = {
  adultAffirmed: false,
  ready: false,
  config: null,
  info: null,
  analyticsConsent: false,
  canRequestAds: false,
  preferences: emptyNotificationPreferences(),
  notificationsEnabled: false,
  error: false,
  configRevision: null,
  configAppliedAt: null,
  lastConfigCheckAt: null,
  configSource: null,
  configPending: false,
  configFetchFailed: false,
};
let state = initial;
let lastSuccessfulConfigCheckAt = 0;
let generation = 0;
let accountId: string | null = null;
let profileId: string | null = null;
export const getMobileProfileId = () => profileId;
let identityEstablished = false;
// A transient auth lookup failure revokes SDK eligibility, not ownership of a
// retained source. Remember the last verified owner until logout/switch.
let uploadSourceAccountId: string | null | undefined;
let identityRefreshing = false;
export const mobileIdentityRefreshing = () => identityRefreshing;
export const getMobileAccountId = () => accountId;
let childProfile = true;
// A guest is a valid viewer. Keep pending SDK work scoped to one verified viewer.
let privacyCheck: { account: string | null; profile: string | null; allowed: boolean } | undefined;
let knownAgeRestriction = false;
export function mobileRestricted(): boolean {
  if (typeof window === "undefined") return true;
  return (
    state.error ||
    state.info?.runtimeAllowed === false ||
    knownAgeRestriction ||
    childProfile ||
    /(?:^|\/)kids(?:\/|$)/.test(window.location.pathname) ||
    new URLSearchParams(window.location.search).get("kids") === "1" ||
    state.config?.ads.audience !== "general"
  );
}
// The separate, optional analytics and diagnostic controls retain their opt-in requirements.
export function mobileDataRestricted(): boolean {
  return !state.adultAffirmed || mobileRestricted();
}
const listeners = new Set<() => void>();
export const getMobileState = () => state;
export const getMobileServerState = () => initial;
export const subscribeMobile = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};
function publish(patch: Partial<MobileState>) {
  state = { ...state, ...patch };
  listeners.forEach((listener) => listener());
}
const consentKey = "ayin.mobile.analytics.consent.v1";
let analyticsConsentEpoch = 0;
let analyticsConsentQueue: Promise<unknown> = Promise.resolve();
const analyticsConsentOverrides = new Map<string, boolean>();
function invalidateMobileAnalyticsConsent() {
  analyticsConsentEpoch++;
  publish({ analyticsConsent: false });
}
function rememberAnalyticsConsent(id: string | null, enabled: boolean) {
  const key = id ?? "guest";
  analyticsConsentOverrides.set(key, enabled);
  try {
    localStorage.setItem(consentKey + ":" + key, enabled ? "yes" : "no");
    return true;
  } catch {
    /* An explicit withdrawal still overrides previously stored consent this session. */
    return false;
  }
}
/** Serialize consent + user binding, fencing both sides of every native await. */
function applyNativeAnalyticsConsent(
  enabled: boolean,
  id: string | null,
  current: () => boolean,
): Promise<boolean> {
  const operation = analyticsConsentQueue.then(async () => {
    if (!current()) return false;
    try {
      const consent = await requestMobile<{ enabled?: boolean }>("analytics.consent", { enabled });
      if (!current()) {
        if (enabled) await clearNativeAnalyticsConsent();
        return false;
      }
      if (enabled && consent?.enabled === false) throw new Error("ANALYTICS_DISABLED");
      await requestMobile("analytics.user", { id: enabled ? id : null });
      if (!current()) {
        if (enabled) await clearNativeAnalyticsConsent();
        return false;
      }
      return true;
    } catch (error) {
      if (enabled) await clearNativeAnalyticsConsent();
      throw error;
    }
  });
  analyticsConsentQueue = operation.catch(() => undefined);
  return operation;
}
async function clearNativeAnalyticsConsent() {
  // Dispatch both revocations now; a delayed response must not send a stale
  // user-clear after a newer, serialized opt-in has already completed.
  await Promise.all([
    requestMobile("analytics.consent", { enabled: false }).catch(() => undefined),
    requestMobile("analytics.user", { id: null }).catch(() => undefined),
  ]);
}
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
function storedConsent(id: string | null) {
  const override = analyticsConsentOverrides.get(id ?? "guest");
  if (override !== undefined) return override;
  try {
    return localStorage.getItem(consentKey + ":" + (id ?? "guest")) === "yes";
  } catch {
    return false;
  }
}
const notificationOptOut = new Set<string>();
function notificationsLocallyDisabled(id: string) {
  if (notificationOptOut.has(id)) return true;
  try {
    return localStorage.getItem("ayin.mobile.notifications.off.v1:" + id) === "yes";
  } catch {
    return false;
  }
}
function rememberNotificationOptOut(id: string, disabled: boolean) {
  if (disabled) notificationOptOut.add(id);
  else notificationOptOut.delete(id);
  try {
    localStorage.setItem("ayin.mobile.notifications.off.v1:" + id, disabled ? "yes" : "no");
  } catch {
    /* This session still fails closed. */
  }
}
function readMobileViewer(signal?: AbortSignal) {
  return fetch(apiBaseUrl + "/auth/me", {
    credentials: "include",
    cache: "no-store",
    ...(signal ? { signal } : {}),
  }).catch(() => null);
}
export async function initializeMobile(signal: AbortSignal): Promise<void> {
  if (!isMobileHost()) return;
  try {
    // Do not use an identity prefetched across a logout, navigation or session refresh.
    const initialGeneration = generation;
    const initialPath = window.location.pathname;
    const viewer = readMobileViewer(signal);
    let hostedConfig: MobileConfig;
    let source: "remote" | "cache" = "remote";
    publish({ lastConfigCheckAt: new Date().toISOString() });
    try {
      const response = await fetch(apiBaseUrl + "/mobile/config", { cache: "no-store", signal });
      if (!response.ok) throw new Error("MOBILE_CONFIG_UNAVAILABLE");
      hostedConfig = parseMobileConfig(await response.json());
      lastSuccessfulConfigCheckAt = Date.now();
      rememberMobileConfig(hostedConfig, Date.now());
    } catch (error) {
      signal.throwIfAborted();
      const cached = cachedMobileConfig();
      if (!cached) throw error;
      hostedConfig = cached;
      source = "cache";
    }
    const revision = await mobileConfigRevision(hostedConfig);
    const config = mobileConfigForCapabilities(
      hostedConfig,
      supportsMobile("ads.gam") ? ["ads.gam"] : [],
    );
    signal.throwIfAborted();
    const info = await requestMobile<MobileInfo>("runtime.configure", { config });
    signal.throwIfAborted();
    if (
      !info ||
      !["ios", "android"].includes(info.platform) ||
      !uuid.test(info.installationId) ||
      !/^\d+\.\d+\.\d+$/.test(info.appVersion) ||
      typeof info.configured?.firebase !== "boolean" ||
      typeof info.configured?.ads !== "boolean" ||
      (info.boundAccountId !== undefined &&
        info.boundAccountId !== null &&
        !uuid.test(info.boundAccountId))
    )
      throw new Error("MOBILE_INVALID_INFO");
    privacyCheck = undefined;
    childProfile = true;
    publish({
      ready: true,
      info,
      config: {
        ...config,
        ...(hostedConfig.webViewAds ? { webViewAds: hostedConfig.webViewAds } : {}),
      },
      analyticsConsent: false,
      canRequestAds: false,
      error: false,
      configRevision: revision,
      configAppliedAt: new Date().toISOString(),
      configSource: source,
      configFetchFailed: source === "cache",
    });
    await reconcileViewer(
      signal,
      initialGeneration === generation && initialPath === window.location.pathname
        ? viewer
        : undefined,
    );
  } catch {
    if (!signal.aborted) publish({ ready: true, error: true, canRequestAds: false });
  }
}

let pendingConfig: { value: MobileConfig; revision: string; checkedAt: number } | null = null;
let refreshingConfig = false;
let applyingConfig = false;
/** No configuration changes during media, upload, web ads or a hidden session. Native also checks fullscreen ads. */
export function mobileConfigurationBusy(): boolean {
  if (typeof document === "undefined") return true;
  return (
    document.visibilityState !== "visible" ||
    document.documentElement.dataset.ayinUploadActive === "true" ||
    document.documentElement.dataset.ayinWebAdActive === "true" ||
    [...document.querySelectorAll<HTMLMediaElement>("video,audio")].some(
      (media) => !media.paused && !media.ended,
    )
  );
}
export async function applyPendingMobileConfig(signal?: AbortSignal): Promise<boolean> {
  const pending = pendingConfig;
  if (pending && Date.now() - pending.checkedAt > maxConfigAgeMs) {
    expireMobileConfig();
    return false;
  }
  if (
    !pending ||
    !state.info ||
    applyingConfig ||
    mobileConfigurationBusy() ||
    identityRefreshing ||
    signal?.aborted
  )
    return false;
  applyingConfig = true;
  try {
    const projected = mobileConfigForCapabilities(
      pending.value,
      supportsMobile("ads.gam") ? ["ads.gam"] : [],
    );
    const info = await requestMobile<MobileInfo>("runtime.configure", { config: projected });
    if (signal?.aborted || pending !== pendingConfig) return false;
    if (Date.now() - pending.checkedAt > maxConfigAgeMs) {
      expireMobileConfig();
      return false;
    }
    if (
      !info ||
      info.installationId !== state.info.installationId ||
      info.platform !== state.info.platform ||
      typeof info.configured?.ads !== "boolean" ||
      typeof info.configured?.firebase !== "boolean" ||
      (info.runtimeAllowed !== undefined && typeof info.runtimeAllowed !== "boolean")
    )
      throw new Error("INVALID_MOBILE_INFO");
    pendingConfig = null;
    if (state.error || state.configSource === "cache") privacyCheck = undefined;
    publish({
      info,
      config: {
        ...projected,
        ...(pending.value.webViewAds ? { webViewAds: pending.value.webViewAds } : {}),
      },
      configRevision: pending.revision,
      configAppliedAt: new Date().toISOString(),
      configSource: "remote",
      configPending: false,
      configFetchFailed: false,
      error: false,
    });
    await refreshMobileAccount(signal);
    return true;
  } catch {
    return false;
  } finally {
    // Keep the pending validated candidate when native reports a sensitive operation.
    applyingConfig = false;
  }
}
function expireMobileConfig() {
  invalidateMobileAnalyticsConsent();
  pendingConfig = null;
  privacyCheck = undefined;
  publish({ error: true, canRequestAds: false, analyticsConsent: false, configPending: false });
  void requestMobile("ads.hideBanner").catch(() => undefined);
  // Immediate revocation plus a queued barrier also catches an already in-flight enable.
  void clearNativeAnalyticsConsent();
  const epoch = analyticsConsentEpoch;
  void applyNativeAnalyticsConsent(false, null, () => epoch === analyticsConsentEpoch).catch(
    () => undefined,
  );
}
export async function refreshMobileConfig(signal?: AbortSignal): Promise<void> {
  if (!isMobileHost() || !state.info || refreshingConfig || signal?.aborted) return;
  refreshingConfig = true;
  const checkedAt = Date.now();
  publish({ lastConfigCheckAt: new Date(checkedAt).toISOString() });
  try {
    const response = await fetch(apiBaseUrl + "/mobile/config", {
      cache: "no-store",
      ...(signal ? { signal } : {}),
    });
    if (!response.ok) throw new Error("MOBILE_CONFIG_UNAVAILABLE");
    const value = parseMobileConfig(await response.json());
    const revision = await mobileConfigRevision(value);
    if (signal?.aborted) return;
    lastSuccessfulConfigCheckAt = checkedAt;
    rememberMobileConfig(value, checkedAt);
    if (revision === state.configRevision && !state.error && state.configSource !== "cache") {
      pendingConfig = null;
      publish({ configPending: false, configFetchFailed: false });
      return;
    }
    pendingConfig = { value, revision, checkedAt };
    publish({ configPending: true, configFetchFailed: false });
    await applyPendingMobileConfig(signal);
  } catch {
    if (!signal?.aborted) {
      const expired =
        !lastSuccessfulConfigCheckAt || checkedAt - lastSuccessfulConfigCheckAt > maxConfigAgeMs;
      publish({
        configFetchFailed: true,
      });
      if (expired) expireMobileConfig();
    }
  } finally {
    refreshingConfig = false;
  }
}
/** User ID and tokens stay transient. Server session guards reject in-flight requests after a switch. */
export function refreshMobileAccount(signal?: AbortSignal): Promise<void> {
  return reconcileViewer(signal);
}

/** The route can proceed as soon as the viewer is known, even with slow push or analytics. */
export function refreshMobileNavigation(signal: AbortSignal): Promise<void> {
  return reconcileViewer(signal, undefined, true);
}

async function reconcileViewer(
  signal?: AbortSignal,
  preloaded?: ReturnType<typeof readMobileViewer>,
  backgroundServices = false,
): Promise<void> {
  if (!isMobileHost() || !state.info || signal?.aborted) return;
  const revision = ++generation;
  const consentEpoch = analyticsConsentEpoch;
  identityRefreshing = true;
  childProfile = true;
  publish({ analyticsConsent: false }); // Revoke eligibility before waiting for the new identity.
  // The analytics queue serializes revocation and restoration independently of ads.
  if (state.info.configured.firebase)
    void applyNativeAnalyticsConsent(
      false,
      null,
      () => revision === generation && consentEpoch === analyticsConsentEpoch && !signal?.aborted,
    ).catch(() => undefined);
  try {
    const response = await (preloaded ?? readMobileViewer(signal));
    if (signal?.aborted || revision !== generation) return;
    if (!response || (response.status !== 401 && !response.ok))
      throw new Error("IDENTITY_UNAVAILABLE");
    const identity: unknown = response.ok ? await response.json() : null;
    const next =
      identity &&
      typeof identity === "object" &&
      "account" in identity &&
      identity.account &&
      typeof identity.account === "object" &&
      "id" in identity.account &&
      typeof identity.account.id === "string" &&
      uuid.test(identity.account.id)
        ? identity.account.id
        : null;
    if (response.ok && !next) throw new Error("IDENTITY_INVALID");
    if (signal?.aborted || revision !== generation) return;
    const nextChildProfile =
      next !== null &&
      !(
        identity &&
        typeof identity === "object" &&
        "profile" in identity &&
        identity.profile &&
        typeof identity.profile === "object" &&
        "isKids" in identity.profile &&
        identity.profile.isKids === false
      );
    const nextProfileId =
      identity &&
      typeof identity === "object" &&
      "profile" in identity &&
      identity.profile &&
      typeof identity.profile === "object" &&
      "id" in identity.profile &&
      typeof identity.profile.id === "string" &&
      uuid.test(identity.profile.id)
        ? identity.profile.id
        : null;
    const switched = identityEstablished
      ? next !== accountId
      : next !== (state.info.boundAccountId ?? null);
    const previousSourceAccount =
      uploadSourceAccountId === undefined ? state.info.boundAccountId : uploadSourceAccountId;
    if (previousSourceAccount && previousSourceAccount !== next)
      await requestMobile("upload.clear").catch(() => undefined);
    if (signal?.aborted || revision !== generation) return;
    if (switched) {
      // Initial native binding must not discard a video just shared into the app.
      // Only an established account departure owns source cleanup.
      await requestMobile("session.reset");
      if (signal?.aborted || revision !== generation) return;
      privacyCheck = undefined;
      publish({
        notificationsEnabled: false,
        preferences: emptyNotificationPreferences(),
        canRequestAds: false,
      });
    }
    if (signal?.aborted || revision !== generation) return;
    accountId = next;
    uploadSourceAccountId = next;
    identityEstablished = true;
    profileId = nextProfileId;
    childProfile = nextChildProfile;
    let affirmation: string | null = null;
    try {
      affirmation = localStorage.getItem("ayin.mobile.adult.v1:" + (next ?? "guest"));
    } catch {
      /* No stored opt-in for optional collection. */
    }
    knownAgeRestriction = affirmation === "no";
    identityRefreshing = false;
    if (
      !nativeAdsConfigured() ||
      privacyCheck?.account !== next ||
      privacyCheck.profile !== profileId
    )
      privacyCheck = undefined;
    publish({
      adultAffirmed: affirmation === "yes",
      canRequestAds:
        nativeAdsConfigured() && (supportsMobile("ads.direct") || privacyCheck?.allowed === true),
    });
    startMobileAds();
    const services = restoreViewerServices(next, revision, consentEpoch, signal);
    if (!backgroundServices) await services;
  } catch {
    if (!signal?.aborted && revision === generation) {
      accountId = null;
      profileId = null;
      childProfile = true;
      privacyCheck = undefined;
      publish({ notificationsEnabled: false, canRequestAds: false, adultAffirmed: false });
      await requestMobile("session.reset").catch(() => undefined);
    }
  } finally {
    if (revision === generation && identityRefreshing) {
      identityRefreshing = false;
      publish({});
    }
  }
}

async function restoreViewerServices(
  next: string | null,
  revision: number,
  consentEpoch: number,
  signal?: AbortSignal,
) {
  if (!state.info) return;
  try {
    const analyticsConsent =
      storedConsent(next) &&
      state.info.configured.firebase &&
      state.config?.analytics.enabled === true &&
      !mobileDataRestricted();
    const consentCurrent = () =>
      revision === generation &&
      consentEpoch === analyticsConsentEpoch &&
      !signal?.aborted &&
      next === accountId &&
      (!analyticsConsent || !mobileDataRestricted());
    let analyticsApplied = false;
    if (state.info.configured.firebase)
      analyticsApplied = await applyNativeAnalyticsConsent(
        analyticsConsent,
        next,
        consentCurrent,
      ).catch(() => false);
    if (revision !== generation || signal?.aborted) return;
    if (consentEpoch === analyticsConsentEpoch)
      publish({ analyticsConsent: analyticsConsent && analyticsApplied });
    if (
      next &&
      !state.error &&
      state.info.configured.firebase &&
      state.config?.notifications.enabled &&
      !notificationsLocallyDisabled(next)
    ) {
      const device = await fetch(apiBaseUrl + "/mobile/devices/" + state.info.installationId, {
        credentials: "include",
        cache: "no-store",
        headers: { "x-ayin-expected-account": next },
        ...(signal ? { signal } : {}),
      });
      if (revision !== generation || signal?.aborted) return;
      if (device.ok) {
        const record = await device.json();
        if (revision !== generation || signal?.aborted) return;
        if (
          record?.enabled === true &&
          record.preferences &&
          Object.keys(emptyNotificationPreferences()).every(
            (key) => typeof record.preferences[key] === "boolean",
          )
        ) {
          publish({ notificationsEnabled: true, preferences: record.preferences });
          const token = await requestMobile<{ token: string | null }>("notifications.token", {
            accountId: next,
          });
          if (revision === generation && token?.token) await registerMobileToken(token.token);
        }
      }
    }
  } catch {
    // Push registration failures must not reset a verified viewer or their ad session.
    if (revision === generation && !signal?.aborted) publish({ notificationsEnabled: false });
  }
}
export async function detachMobileSession(): Promise<void> {
  if (!isMobileHost()) return;
  generation++;
  identityRefreshing = false;
  const previous = accountId,
    installation = state.info?.installationId;
  accountId = null;
  uploadSourceAccountId = null;
  profileId = null;
  privacyCheck = undefined;
  childProfile = true;
  publish({
    adultAffirmed: false,
    analyticsConsent: false,
    notificationsEnabled: false,
    canRequestAds: false,
    preferences: emptyNotificationPreferences(),
  });
  // Reset immediately even if detach cannot reach the server. Backend binds deliveries to live auth sessions.
  await requestMobile("upload.clear").catch(() => undefined);
  await requestMobile("session.reset").catch(() => undefined);
  if (previous && installation)
    await fetch(apiBaseUrl + "/mobile/devices/" + installation, {
      method: "DELETE",
      credentials: "include",
      headers: { "x-ayin-expected-account": previous },
      keepalive: true,
    }).catch(() => undefined);
}
export async function setMobileAnalyticsConsent(enabled: boolean): Promise<void> {
  if (
    enabled &&
    (identityRefreshing ||
      mobileDataRestricted() ||
      !state.config?.analytics.enabled ||
      !state.info?.configured.firebase ||
      !supportsMobile("analytics"))
  )
    throw new Error("ANALYTICS_UNAVAILABLE");
  const expected = accountId,
    revision = generation;
  invalidateMobileAnalyticsConsent();
  const epoch = analyticsConsentEpoch;
  let persisted = true;
  if (!enabled) {
    persisted = rememberAnalyticsConsent(expected, false);
    void clearNativeAnalyticsConsent();
  }
  const current = () =>
    revision === generation &&
    expected === accountId &&
    epoch === analyticsConsentEpoch &&
    (!enabled || (!identityRefreshing && !mobileDataRestricted()));
  if (!state.info?.configured.firebase || !supportsMobile("analytics")) {
    if (!persisted) throw new Error("ANALYTICS_CHOICE_NOT_PERSISTED");
    return;
  }
  const applied = await applyNativeAnalyticsConsent(enabled, expected, current);
  if (!persisted) throw new Error("ANALYTICS_CHOICE_NOT_PERSISTED");
  if (!applied || !current()) throw new Error("ANALYTICS_INTERRUPTED");
  if (enabled && !rememberAnalyticsConsent(expected, true)) {
    // Never confirm an opt-in that cannot survive a reload consistently. The
    // withdrawal path preserves an in-memory deny even if storage is unavailable.
    await setMobileAnalyticsConsent(false);
    throw new Error("ANALYTICS_CHOICE_NOT_PERSISTED");
  }
  publish({ analyticsConsent: enabled });
}
export function trackMobileEvent(
  name: MobileEventName,
  params: Record<string, string | number> = {},
): void {
  if (
    mobileDataRestricted() ||
    !state.analyticsConsent ||
    !state.config?.analytics.enabled ||
    !state.info?.configured.firebase ||
    !supportsMobile("analytics") ||
    !validMobileAnalytics(name, params)
  )
    return;
  void requestMobile("analytics.event", { name, params }).catch(() => undefined);
}
export async function setMobileAdultAffirmation(affirmed: boolean): Promise<void> {
  try {
    localStorage.setItem("ayin.mobile.adult.v1:" + (accountId ?? "guest"), affirmed ? "yes" : "no");
  } catch {
    /* Current session only. */
  }
  knownAgeRestriction = !affirmed;
  if (!affirmed) privacyCheck = undefined;
  publish({
    adultAffirmed: affirmed,
    ...(affirmed ? {} : { canRequestAds: false, analyticsConsent: false }),
  });
  if (affirmed) startMobileAds();
  if (!affirmed) {
    await requestMobile("analytics.consent", { enabled: false });
    await requestMobile("analytics.user", { id: null });
    await requestMobile("ads.hideBanner");
  }
}
function nativeAdsConfigured(): boolean {
  const { info, config } = state;
  return Boolean(
    state.ready &&
    !mobileRestricted() &&
    (supportsMobile("ads.direct") || supportsMobile("privacy")) &&
    info?.configured.ads &&
    config?.ads.enabled &&
    config.ads.platforms[info.platform].enabled &&
    (config.ads.banner.enabled || config.ads.interstitial.enabled),
  );
}

// New shells accept the placement directly. Older installed builds reject even
// a valid unit until their own one-time SDK startup has finished.
export function startMobileAds() {
  if (identityRefreshing || !nativeAdsConfigured()) return;
  if (supportsMobile("ads.direct")) {
    if (!state.canRequestAds) publish({ canRequestAds: true });
    return;
  }
  if (privacyCheck) return;
  if (!["home", "search", "channel"].includes(mobileScreenName(window.location.pathname))) return;
  if (typeof document !== "undefined" && mobileConfigurationBusy()) return;
  void requestMobilePrivacy().catch(() => undefined);
}

async function requestMobilePrivacy(): Promise<void> {
  if (supportsMobile("ads.direct") || identityRefreshing || !nativeAdsConfigured()) return;
  const check = { account: accountId, profile: profileId, allowed: false };
  privacyCheck = check;
  try {
    const result = await requestMobile<{ canRequestAds: boolean }>(
      "privacy.request",
      { underAgeOfConsent: state.config?.ads.audience === "children" },
      120000,
    );
    if (privacyCheck === check) updateMobilePrivacy(result?.canRequestAds === true);
  } catch (error) {
    // A busy/background SDK can be tried again on the next foreground visit.
    if (privacyCheck === check && !check.allowed) privacyCheck = undefined;
    throw error;
  }
}
export function updateMobilePrivacy(canRequestAds: boolean) {
  if (supportsMobile("ads.direct")) return;
  const check = privacyCheck;
  if (!check || check.account !== accountId || check.profile !== profileId) return;
  check.allowed = canRequestAds;
  if (!identityRefreshing) publish({ canRequestAds: canRequestAds && nativeAdsConfigured() });
}
/** Inventory selection is separate from consent: never fall back to web ads to evade a native refusal. */
export function nativeDisplayInventoryActive() {
  return Boolean(
    isMobileHost() &&
    !state.error &&
    state.info?.configured.ads &&
    state.config?.ads.enabled &&
    state.config.ads.platforms[state.info.platform].enabled &&
    supportsMobile("ads.banner"),
  );
}
export function nativeBannerEnabled() {
  return (
    nativeDisplayInventoryActive() &&
    state.config?.ads.banner.enabled === true &&
    !mobileRestricted()
  );
}
// On installed Android shells a banner admitted on a browse page can finish
// SDK initialization *after* the player hid it. The native SDK emits ad.request
// before loading the view and ad.loaded when it becomes visible. Recheck both
// even if the original browse component or bridge promise is already gone.
export function suppressLatePlaybackBanner(event: MobileNativeEvent): void {
  if (
    event.format !== "banner" ||
    (event.type !== "ad.request" && event.type !== "ad.loaded") ||
    !hasLegacyAndroidAudioFocus()
  )
    return;
  if (
    mobileConfigurationBusy() ||
    !["home", "search", "channel"].includes(mobileScreenName(window.location.pathname))
  ) {
    void requestMobile("ads.hideBanner").catch(() => undefined);
  }
}

/** A rejected bridge command can mean the SDK is still starting. Successful
 * handoff includes loading and no-fill; the native SDK owns network retries. */
export function mountBrowseBanner(path: string): () => void {
  let disposed = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const owner = accountId;
  const profile = profileId;
  const config = state.config;
  const valid = () =>
    !disposed &&
    !identityRefreshing &&
    accountId === owner &&
    profileId === profile &&
    state.config === config &&
    state.canRequestAds &&
    nativeBannerEnabled() &&
    document.visibilityState === "visible" &&
    window.location.pathname === path &&
    ["home", "search", "channel"].includes(mobileScreenName(path));
  const display = (attempt: number) => {
    if (!valid()) return;
    void requestMobile("ads.banner", { placement: "browse_bottom" }).catch((error: unknown) => {
      if (
        !valid() ||
        attempt !== 0 ||
        !config?.ads.retryCount ||
        !(error instanceof Error) ||
        error.message !== "MOBILE_REQUEST_FAILED"
      )
        return;
      retry = setTimeout(() => {
        if (valid() && !mobileConfigurationBusy()) display(1);
      }, config.ads.retryBackoffMs);
    });
  };
  display(0);
  return () => {
    disposed = true;
    clearTimeout(retry);
    void requestMobile("ads.hideBanner").catch(() => undefined);
  };
}

/** Called synchronously at navigation, never after asynchronous loading/consent completes. */
export function requestBrowseInterstitial(previous: string | null, next: string): void {
  const browse = (path: string) => ["home", "search", "channel"].includes(mobileScreenName(path));
  if (
    !previous ||
    previous === next ||
    !browse(previous) ||
    !browse(next) ||
    !state.ready ||
    state.error ||
    !isMobileHost() ||
    !state.canRequestAds ||
    mobileRestricted() ||
    !supportsMobile("ads.interstitial") ||
    !state.info?.configured.ads ||
    !state.config?.ads.enabled ||
    !state.config.ads.interstitial.enabled ||
    !state.config.ads.platforms[state.info.platform].enabled ||
    (typeof document !== "undefined" && document.visibilityState !== "visible")
  )
    return;
  // The native service loads on the first transition and shows only on a later transition.
  void requestMobile("ads.interstitial", {
    placement: "browse_transition",
    naturalTransition: true,
  }).catch(() => undefined);
}
export async function registerMobileToken(
  token: string,
  preferences = state.preferences,
): Promise<void> {
  const info = state.info,
    expected = accountId,
    revision = generation;
  if (
    !info ||
    !expected ||
    state.error ||
    state.info?.runtimeAllowed === false ||
    !state.config?.notifications.enabled ||
    !state.notificationsEnabled ||
    !/^[A-Za-z0-9_:.-]{20,4096}$/.test(token)
  )
    return;
  const response = await fetch(apiBaseUrl + "/mobile/devices", {
    method: "POST",
    credentials: "include",
    headers: { "content-type": "application/json", "x-ayin-expected-account": expected },
    body: JSON.stringify({
      installationId: info.installationId,
      token,
      platform: info.platform,
      appVersion: info.appVersion,
      preferences,
    }),
  });
  if (revision !== generation || expected !== accountId) return;
  if (!response.ok) throw new Error("DEVICE_REGISTRATION_FAILED");
  publish({ preferences });
}
export async function enableMobileNotifications(
  preferences: NotificationPreferences,
): Promise<void> {
  await refreshMobileAccount();
  if (
    !accountId ||
    state.error ||
    state.info?.runtimeAllowed === false ||
    !state.config?.notifications.enabled
  )
    throw new Error("NOTIFICATIONS_UNAVAILABLE");
  const expected = accountId;
  const permission = await requestMobile<{ granted: boolean }>(
    "notifications.request",
    { accountId: expected },
    120000,
  );
  if (accountId !== expected || !permission?.granted)
    throw new Error("NOTIFICATION_PERMISSION_REQUIRED");
  const result = await requestMobile<{ token: string | null }>("notifications.token", {
    accountId: expected,
  });
  if (accountId !== expected || !result?.token) throw new Error("FCM_TOKEN_UNAVAILABLE");
  publish({ notificationsEnabled: true });
  try {
    await registerMobileToken(result.token, preferences);
    if (accountId === expected) rememberNotificationOptOut(expected, false);
  } catch (error) {
    publish({ notificationsEnabled: false });
    throw error;
  }
}
export async function disableMobileNotifications(): Promise<void> {
  const installation = state.info?.installationId,
    expected = accountId;
  if (!installation || !expected) return;
  rememberNotificationOptOut(expected, true);
  publish({ notificationsEnabled: false, canRequestAds: false });
  await requestMobile("session.reset");
  privacyCheck = undefined;
  publish({ notificationsEnabled: false, canRequestAds: false });
  const response = await fetch(apiBaseUrl + "/mobile/devices/" + installation, {
    method: "DELETE",
    credentials: "include",
    headers: { "x-ayin-expected-account": expected },
  });
  if (!response.ok) throw new Error("DEVICE_DETACH_FAILED");
  publish({ notificationsEnabled: false, preferences: emptyNotificationPreferences() });
  await refreshMobileAccount();
}

/** Untrusted/delayed FCM events cannot rebind another account's installation. */
export async function registerMobileTokenEvent(
  recipient: unknown,
  token: unknown,
): Promise<boolean> {
  if (identityRefreshing || !accountId || recipient !== accountId || typeof token !== "string")
    return false;
  await registerMobileToken(token);
  return true;
}
export function currentMobileRecipient(recipient: unknown): boolean {
  return !identityRefreshing && !!accountId && recipient === accountId;
}
