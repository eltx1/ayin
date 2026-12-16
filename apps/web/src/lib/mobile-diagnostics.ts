import { apiBaseUrl } from "./api";
import { isMobileHost } from "./mobile-bridge";
import {
  getMobileState,
  getMobileAccountId,
  getMobileProfileId,
  mobileIdentityRefreshing,
  mobileRestricted,
  mobileDataRestricted,
  subscribeMobile,
} from "./mobile-runtime";

const capabilities = [
  "privacy",
  "analytics",
  "ads.gam",
  "ads.webview",
  "ads.banner",
  "ads.interstitial",
  "notifications",
  "session.reset",
  "share",
  "media.pip",
  "upload.recovery",
  "upload.sources",
];
type AdEvent = "none" | "ad_request" | "ad_loaded" | "ad_failed" | "ad_shown" | "ad_dismissed";
type AdResult = Readonly<{
  lastEvent: AdEvent;
  errorCode: number | null;
  failure: "NO_FILL" | "TIMEOUT" | "FAILED" | null;
}>;
const emptyResult: AdResult = { lastEvent: "none", errorCode: null, failure: null };
const emptyEvents = { latest: emptyResult, banner: emptyResult, interstitial: emptyResult };
// Only the existing aggregate goes into the server snapshot. Format results are
// bounded to this viewer's in-memory session and never persisted or uploaded.
let events = emptyEvents;
export const getMobileAdEvents = () => events;
export const getServerAdEvents = () => emptyEvents;
const adListeners = new Set<() => void>();
export function subscribeMobileAdEvents(listener: () => void) {
  adListeners.add(listener);
  return () => {
    adListeners.delete(listener);
  };
}
function publishAdEvents(next: typeof emptyEvents) {
  if (next === events) return;
  events = next;
  adListeners.forEach((listener) => listener());
}
let lastAttempt = 0,
  binding: string | null = null,
  reporting = false;
let consentVersion: number | null = null,
  consentEpoch = 0,
  consentLookup: string | null = null;
export const mobileDiagnosticsEnabled = () => consentVersion !== null;
export const getMobileDiagnosticsServerState = () => false;
const consentListeners = new Set<() => void>();
export const subscribeMobileDiagnostics = (listener: () => void) => {
  consentListeners.add(listener);
  return () => {
    consentListeners.delete(listener);
  };
};
function setConsentVersion(value: number | null) {
  const changed = (consentVersion !== null) !== (value !== null);
  consentVersion = value;
  if (changed) consentListeners.forEach((listener) => listener());
}
const localChoices = new Map<string, "allow" | "deny">();
const choiceKey = (key: string) => "ayin.mobile.diagnostics.choice.v1:" + key;
function storedChoice(key: string) {
  if (localChoices.has(key)) return localChoices.get(key);
  try {
    const value = localStorage.getItem(choiceKey(key));
    return value === "allow" || value === "deny" ? value : null;
  } catch {
    return null;
  } // Without a durable local choice, never auto-restore a grant.
}
function rememberChoice(key: string, value: "allow" | "deny") {
  localChoices.set(key, value);
  try {
    localStorage.setItem(choiceKey(key), value);
  } catch {
    /* Current session still denies; next boot defaults to no automatic grant. */
  }
}
let lastWithdrawalAttempt = 0;
function context() {
  const state = getMobileState(),
    account = getMobileAccountId(),
    profile = getMobileProfileId();
  if (
    !isMobileHost() ||
    !account ||
    !profile ||
    !state.info ||
    !state.config?.analytics.enabled ||
    mobileDataRestricted() ||
    mobileIdentityRefreshing()
  )
    return null;
  return {
    state,
    account,
    profile,
    installation: state.info.installationId,
    key: account + ":" + state.info.installationId,
    headers: { "x-ayin-expected-account": account, "x-ayin-viewer-profile": profile },
  };
}
function bind(key: string) {
  if (binding !== key) {
    binding = key;
    lastAttempt = 0;
    setConsentVersion(null);
    consentLookup = null;
    consentEpoch++;
  }
}
async function readConsent() {
  const current = context();
  if (!current) throw new Error("DIAGNOSTICS_UNAVAILABLE");
  bind(current.key);
  const epoch = consentEpoch;
  consentLookup = current.key;
  const response = await fetch(apiBaseUrl + "/mobile/diagnostics/consent/" + current.installation, {
    credentials: "include",
    cache: "no-store",
    headers: current.headers,
  });
  if (!response.ok) throw new Error("DIAGNOSTICS_UNAVAILABLE");
  const value: unknown = await response.json();
  if (
    !value ||
    typeof value !== "object" ||
    !("consentVersion" in value) ||
    typeof value.consentVersion !== "number" ||
    !Number.isSafeInteger(value.consentVersion) ||
    value.consentVersion < 0 ||
    value.consentVersion > 1_000_000_000 ||
    !("enabled" in value) ||
    typeof value.enabled !== "boolean" ||
    (value.enabled && value.consentVersion === 0) ||
    epoch !== consentEpoch ||
    context()?.key !== current.key
  )
    throw new Error("DIAGNOSTICS_INTERRUPTED");
  setConsentVersion(value.enabled ? value.consentVersion : null);
  return { current, expectedConsentVersion: value.consentVersion, epoch };
}
export async function enableMobileDiagnostics(): Promise<void> {
  const { current, expectedConsentVersion, epoch } = await readConsent();
  if (epoch !== consentEpoch) throw new Error("DIAGNOSTICS_INTERRUPTED");
  const response = await fetch(apiBaseUrl + "/mobile/diagnostics/consent", {
    method: "PUT",
    credentials: "include",
    headers: { ...current.headers, "content-type": "application/json" },
    body: JSON.stringify({
      installationId: current.installation,
      enabled: true,
      expectedConsentVersion,
    }),
  });
  const value = response.ok ? await response.json() : null;
  if (
    epoch !== consentEpoch ||
    context()?.key !== current.key ||
    !Number.isSafeInteger(value?.consentVersion) ||
    value.consentVersion < 1 ||
    value.consentVersion > 1_000_000_000 ||
    value?.enabled !== true
  )
    throw new Error("DIAGNOSTICS_UNAVAILABLE");
  rememberChoice(current.key, "allow");
  setConsentVersion(value.consentVersion);
  await sendMobileDiagnostics();
}
export async function disableMobileDiagnostics(): Promise<void> {
  const state = getMobileState(),
    account = getMobileAccountId();
  consentEpoch++;
  setConsentVersion(null);
  if (!account || !state.info) return;
  consentLookup = account + ":" + state.info.installationId;
  rememberChoice(consentLookup, "deny");
  lastWithdrawalAttempt = Date.now();
  const response = await fetch(apiBaseUrl + "/mobile/diagnostics/" + state.info.installationId, {
    method: "DELETE",
    credentials: "include",
    headers: { "x-ayin-expected-account": account },
  });
  if (!response.ok) throw new Error("DIAGNOSTICS_WITHDRAWAL_UNCONFIRMED");
}

export function resetMobileAdDiagnostic() {
  publishAdEvents(emptyEvents);
}
export function recordMobileAdDiagnostic(input: unknown): void {
  if (!input || typeof input !== "object") return;
  const value = input as Record<string, unknown>;
  if (typeof value.type !== "string" || !value.type.startsWith("ad.")) return;
  const event = (
    {
      "ad.request": "ad_request",
      "ad.loaded": "ad_loaded",
      "ad.failed": "ad_failed",
      "ad.shown": "ad_shown",
      "ad.dismissed": "ad_dismissed",
    } as Record<string, AdEvent>
  )[String(value.type)];
  if (!event) return;
  let errorCode: number | null = null;
  let failure: AdResult["failure"] = null;
  if (event === "ad_failed") {
    const numeric =
      typeof value.code === "number"
        ? value.code
        : typeof value.code === "string" && /^-?\d{1,4}$/.test(value.code)
          ? Number(value.code)
          : null;
    errorCode =
      numeric !== null && Number.isInteger(numeric) && numeric >= 0 && numeric <= 9999
        ? numeric
        : null;
    failure =
      numeric === -1 || value.code === "timeout"
        ? "TIMEOUT"
        : numeric === (getMobileState().info?.platform === "ios" ? 1 : 3)
          ? "NO_FILL"
          : "FAILED";
  }
  const latest = { lastEvent: event, errorCode, failure };
  publishAdEvents({
    latest,
    banner: value.format === "banner" ? latest : events.banner,
    interstitial: value.format === "interstitial" ? latest : events.interstitial,
  });
}
/** Safe local view: excludes unit IDs, user IDs, messages, token values and URLs. */
export function getMobileDiagnosticSnapshot() {
  const state = getMobileState();
  const { lastEvent, errorCode, failure } = events.latest;
  const status =
    state.error || !state.config
      ? "CONFIG_UNAVAILABLE"
      : state.info?.runtimeAllowed === false || !state.info?.configured.ads
        ? "UNSUPPORTED"
        : mobileRestricted() || mobileIdentityRefreshing()
          ? "RESTRICTED"
          : !state.config.ads.enabled || !state.config.ads.platforms[state.info.platform].enabled
            ? "DISABLED"
            : !state.canRequestAds
              ? "CONSENT_REQUIRED"
              : (failure ?? "READY");
  return {
    platform: state.info?.platform ?? "android",
    appVersion: state.info?.appVersion ?? "0.0.0",
    bridgeVersion: 1 as const,
    capabilities: isMobileHost()
      ? window
          .AyinMobile!.capabilities.filter((value) => capabilities.includes(value))
          .slice(0, capabilities.length)
      : [],
    configRevision: state.configRevision,
    configAppliedAt: state.configAppliedAt,
    lastConfigCheckAt: state.lastConfigCheckAt,
    ads: { status, lastEvent, errorCode },
    firebaseConfigured: state.info?.configured.firebase === true,
    runtimeAllowed: state.info?.runtimeAllowed !== false,
  };
}
export async function sendMobileDiagnostics(): Promise<boolean> {
  const state = getMobileState(),
    account = getMobileAccountId(),
    profile = getMobileProfileId();
  if (
    !isMobileHost() ||
    !account ||
    !profile ||
    !state.info ||
    consentVersion === null ||
    !state.config?.analytics.enabled ||
    mobileDataRestricted() ||
    mobileIdentityRefreshing() ||
    reporting
  )
    return false;
  const key = account + ":" + state.info.installationId;
  if (binding !== key) {
    bind(key);
    return false;
  }
  if (Date.now() - lastAttempt < 60_000) return false;
  lastAttempt = Date.now();
  reporting = true;
  try {
    const response = await fetch(apiBaseUrl + "/mobile/diagnostics", {
      method: "POST",
      credentials: "include",
      cache: "no-store",
      headers: {
        "content-type": "application/json",
        "x-ayin-expected-account": account,
        "x-ayin-viewer-profile": profile,
        "x-ayin-diagnostics-consent-version": String(consentVersion),
      },
      body: JSON.stringify({
        ...getMobileDiagnosticSnapshot(),
        installationId: state.info.installationId,
        diagnosticsConsent: true,
      }),
    });
    return response.ok && getMobileAccountId() === account && consentVersion !== null;
  } catch {
    return false;
  } finally {
    reporting = false;
  }
}
export function installMobileDiagnosticsLifecycle(signal: AbortSignal): () => void {
  let currentProfile = getMobileProfileId();
  const changed = () => {
    const state = getMobileState(),
      account = getMobileAccountId();
    const profile = getMobileProfileId();
    if (profile !== currentProfile) {
      currentProfile = profile;
      resetMobileAdDiagnostic();
    }
    const key = account && state.info ? account + ":" + state.info.installationId : null;
    if (key) {
      if (binding !== key) resetMobileAdDiagnostic();
      bind(key);
      if (storedChoice(key) === "deny") {
        if (Date.now() - lastWithdrawalAttempt >= 60_000)
          void disableMobileDiagnostics().catch(() => undefined);
      } else if (consentVersion !== null) void sendMobileDiagnostics();
      // Operational diagnostics require an explicit enable in this app session.
      // A server-side old grant (or an unreadable/unwritable local tombstone)
      // must never reactivate sharing after a restart.
    }
    // Keep a guest's last local result until the viewer changes. Never upload guest data.
    if (!account && binding !== null) {
      binding = null;
      setConsentVersion(null);
      consentEpoch++;
      consentLookup = null;
      resetMobileAdDiagnostic();
    }
  };
  const native = (event: Event) => {
    recordMobileAdDiagnostic((event as CustomEvent).detail);
    changed();
  };
  const unsubscribe = subscribeMobile(changed);
  const timer = setInterval(() => {
    if (document.visibilityState === "visible") changed();
  }, 60_000);
  window.addEventListener("ayin:mobile-event", native);
  const stop = () => {
    unsubscribe();
    clearInterval(timer);
    window.removeEventListener("ayin:mobile-event", native);
  };
  signal.addEventListener("abort", stop, { once: true });
  return () => {
    signal.removeEventListener("abort", stop);
    stop();
  };
}
