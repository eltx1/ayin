import { webAdvertisingAllowed } from "./mobile-web-ads";
import {
  getAdvertisingConsentSnapshot,
  normalizeAdvertisingConsent,
  type AdvertisingConsentSnapshot,
} from "./advertising-consent";
import type {
  VideoAdCallbacks,
  VideoAdPlaybackIntent,
  VideoAdService,
  VideoAdSlot,
} from "./video-ads";
import { fillVastRequestMacros } from "./vast-request-macros";

const IMA_SDK_URL = "https://imasdk.googleapis.com/js/sdkloader/ima3.js";
const IMA_SDK_TIMEOUT_MS = 10_000;
const IMA_REQUEST_TIMEOUT_MS = 10_000;
const IMA_STALL_TIMEOUT_MS = 15_000;

interface ImaAdsRequest {
  adTagUrl: string;
  linearAdSlotWidth: number;
  linearAdSlotHeight: number;
  nonLinearAdSlotWidth: number;
  nonLinearAdSlotHeight: number;
  setAdWillAutoPlay(value: boolean): void;
  setAdWillPlayMuted(value: boolean): void;
}

interface ImaAdsManager {
  addEventListener(type: string, listener: (event: unknown) => void): void;
  init(width: number, height: number, viewMode: string): void;
  start(): void;
  setVolume?(volume: number): void;
  destroy(): void;
}

interface ImaAdsLoader {
  addEventListener(type: string, listener: (event: unknown) => void): void;
  removeEventListener(type: string, listener: (event: unknown) => void): void;
  requestAds(request: ImaAdsRequest): void;
  contentComplete(): void;
  destroy(): void;
}

interface ImaNamespace {
  settings?: { setDisableCustomPlaybackForIOS10Plus?(value: boolean): void };
  AdDisplayContainer: new (container: HTMLDivElement) => {
    initialize(): void;
    destroy?(): void;
  };
  AdsLoader: new (displayContainer: { initialize(): void }) => ImaAdsLoader;
  AdsRequest: new () => ImaAdsRequest;
  AdsManagerLoadedEvent: { Type: { ADS_MANAGER_LOADED: string } };
  AdErrorEvent: { Type: { AD_ERROR: string } };
  AdEvent: {
    Type: {
      AD_PROGRESS?: string;
      ALL_ADS_COMPLETED?: string;
      CONTENT_RESUME_REQUESTED: string;
      LOADED: string;
      IMPRESSION: string;
      STARTED: string;
      FIRST_QUARTILE: string;
      MIDPOINT: string;
      THIRD_QUARTILE: string;
      COMPLETE: string;
      CLICK: string;
    };
  };
  ViewMode: { NORMAL: string };
}

interface ImaLoadedEvent {
  getAdsManager(content: HTMLVideoElement): ImaAdsManager;
}

interface ImaErrorEvent {
  getError(): { getErrorCode?(): number; toString(): string };
}

type ImaWindow = Window & { google?: { ima?: ImaNamespace } };

let sdkPromise: Promise<ImaNamespace> | null = null;

export class ImaRuntimeError extends Error {
  constructor(readonly diagnosticCode: string) {
    super(diagnosticCode);
    this.name = "ImaRuntimeError";
  }
}

export function classifyImaErrorCode(code: number | null | undefined) {
  if (code === 1009 || code === 303) return `IMA_NO_FILL_${code}`;
  return `IMA_TECHNICAL_${code ?? "UNKNOWN"}`;
}

export function applyGoogleImaConsent(tagUrl: string, consent: AdvertisingConsentSnapshot) {
  let parsed: URL;
  try {
    parsed = new URL(tagUrl);
  } catch {
    return tagUrl;
  }
  if (!isGoogleAdTagHost(parsed.hostname)) return tagUrl;
  const resolved = normalizeAdvertisingConsent(consent);
  // Positive age restrictions already on the server tag are retained. CHILD
  // dominates TEEN, including legacy tags; never emit tfat=0 to clear them.
  const existingAge = parsed.searchParams.getAll("tfat");
  const child =
    resolved.ageTreatment === "CHILD" ||
    existingAge.includes("1") ||
    parsed.searchParams.getAll("tfcd").includes("1") ||
    parsed.searchParams.getAll("tfua").includes("1");
  const teen = resolved.ageTreatment === "TEEN" || existingAge.includes("2");
  if (child || teen) {
    parsed.searchParams.set("tfat", child ? "1" : "2");
    parsed.searchParams.set("npa", "1");
  }
  // Tag restrictions can originate from server policy or the publisher. A
  // client consent decision can add restrictions, never remove existing ones.
  if (resolved.mode === "LIMITED_ADS") {
    parsed.searchParams.set("ltd", "1");
  } else if (resolved.mode === "NON_PERSONALIZED") {
    parsed.searchParams.set("npa", "1");
  }
  return parsed.toString();
}

async function loadImaSdk(): Promise<ImaNamespace> {
  if (!webAdvertisingAllowed("video")) throw new ImaRuntimeError("IMA_NATIVE_INVENTORY_DISABLED");
  const existing = (window as ImaWindow).google?.ima;
  if (existing) return existing;
  if (!sdkPromise) {
    sdkPromise = new Promise<ImaNamespace>((resolve, reject) => {
      const existingScript = document.querySelector<HTMLScriptElement>(
        `script[src="${IMA_SDK_URL}"]`,
      );
      const script = existingScript ?? document.createElement("script");
      let timeout: number | null = window.setTimeout(() => {
        timeout = null;
        if (!existingScript) script.remove();
        reject(new ImaRuntimeError("IMA_SDK_LOAD_TIMEOUT"));
      }, IMA_SDK_TIMEOUT_MS);
      const clear = () => {
        if (timeout !== null) window.clearTimeout(timeout);
        timeout = null;
      };
      script.addEventListener(
        "load",
        () => {
          clear();
          const ima = (window as ImaWindow).google?.ima;
          if (ima) resolve(ima);
          else reject(new ImaRuntimeError("IMA_SDK_NAMESPACE_MISSING"));
        },
        { once: true },
      );
      script.addEventListener(
        "error",
        () => {
          clear();
          if (!existingScript) script.remove();
          reject(new ImaRuntimeError("IMA_SDK_LOAD_FAILED"));
        },
        { once: true },
      );
      if (!existingScript) {
        script.src = IMA_SDK_URL;
        script.async = true;
        script.crossOrigin = "anonymous";
        document.head.append(script);
      }
    }).catch((error) => {
      sdkPromise = null;
      throw error;
    });
  }
  return sdkPromise;
}

export class GoogleImaVideoAdService implements VideoAdService {
  private container: HTMLDivElement | null = null;
  private contentVideo: HTMLVideoElement | null = null;
  private displayContainer: { initialize(): void; destroy?(): void } | null = null;
  private adsLoader: ImaAdsLoader | null = null;
  private adsManager: ImaAdsManager | null = null;
  private ima: ImaNamespace | null = null;
  private initialized = false;
  private generation = 0;
  private cancelPlayback: (() => void) | null = null;

  async preload(): Promise<void> {
    await loadImaSdk();
  }

  async initialize(
    container: HTMLDivElement,
    contentVideo: HTMLVideoElement,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!webAdvertisingAllowed("video")) throw new ImaRuntimeError("IMA_NATIVE_INVENTORY_DISABLED");
    if (signal?.aborted) throw new ImaRuntimeError("IMA_INITIALIZATION_CANCELLED");
    if (this.container === container && this.contentVideo === contentVideo && this.adsLoader) {
      if (!this.initialized) {
        this.displayContainer?.initialize();
        this.initialized = true;
      }
      return;
    }

    this.destroy();
    const existing = (window as ImaWindow).google?.ima;
    if (existing) {
      // Mobile IMA requires AdDisplayContainer.initialize() to stay in the direct user gesture.
      this.attach(existing, container, contentVideo);
      if (signal?.aborted) {
        this.destroy();
        throw new ImaRuntimeError("IMA_INITIALIZATION_CANCELLED");
      }
      return;
    }

    const generation = this.generation;
    let cancel: (() => void) | undefined;
    try {
      const ima = await (signal
        ? Promise.race([
            loadImaSdk(),
            new Promise<never>((_resolve, reject) => {
              cancel = () => reject(new ImaRuntimeError("IMA_INITIALIZATION_CANCELLED"));
              signal.addEventListener("abort", cancel, { once: true });
            }),
          ])
        : loadImaSdk());
      if (signal?.aborted || generation !== this.generation)
        throw new ImaRuntimeError("IMA_INITIALIZATION_CANCELLED");
      this.attach(ima, container, contentVideo);
      if (signal?.aborted) {
        this.destroy();
        throw new ImaRuntimeError("IMA_INITIALIZATION_CANCELLED");
      }
    } finally {
      if (cancel) signal?.removeEventListener("abort", cancel);
    }
  }

  async play(
    _slot: VideoAdSlot,
    tagUrl: string,
    callbacks: VideoAdCallbacks,
    playbackIntent?: VideoAdPlaybackIntent,
    consent?: AdvertisingConsentSnapshot,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!webAdvertisingAllowed("video")) throw new ImaRuntimeError("IMA_NATIVE_INVENTORY_DISABLED");
    if (signal?.aborted) return;
    const ima = this.ima;
    const loader = this.adsLoader;
    const content = this.contentVideo;
    const container = this.container;
    if (!ima || !loader || !content || !container) {
      throw new ImaRuntimeError("IMA_NOT_INITIALIZED");
    }

    // One SDK request owns the loader and manager callbacks at a time.
    if (this.cancelPlayback) throw new ImaRuntimeError("IMA_REQUEST_IN_PROGRESS");
    callbacks.onEvent("REQUEST");
    return new Promise<void>((resolve) => {
      let settled = false;
      let started = false;
      let watchdog: number | undefined;
      let previousTime = -1;
      let manager: ImaAdsManager | null = null;
      const finish = () => {
        if (settled) return;
        settled = true;
        window.clearTimeout(watchdog);
        signal?.removeEventListener("abort", cancel);
        loader.removeEventListener(ima.AdErrorEvent.Type.AD_ERROR, fail);
        loader.removeEventListener(ima.AdsManagerLoadedEvent.Type.ADS_MANAGER_LOADED, loaded);
        manager?.destroy();
        if (this.adsManager === manager) this.adsManager = null;
        if (this.cancelPlayback === finish) this.cancelPlayback = null;
        resolve();
      };
      const fail = (error: unknown) => {
        if (settled) return;
        const imaError = error as Partial<ImaErrorEvent>;
        const detail = imaError.getError?.();
        const code = detail?.getErrorCode?.();
        const diagnosticCode =
          error instanceof ImaRuntimeError ? error.diagnosticCode : classifyImaErrorCode(code);
        callbacks.onEvent("ERROR", diagnosticCode);
        finish();
        if (!signal?.aborted) callbacks.onContentResume();
      };
      const armDeadline = () => {
        window.clearTimeout(watchdog);
        watchdog = window.setTimeout(
          () => {
            if (settled) return;
            // A timed-out loader may still dispatch its old request. Retire it
            // before another cue can register listeners on the same loader.
            fail(new ImaRuntimeError(started ? "IMA_AD_STALLED" : "IMA_REQUEST_TIMEOUT"));
            if (this.adsLoader === loader) this.destroy();
          },
          started ? IMA_STALL_TIMEOUT_MS : IMA_REQUEST_TIMEOUT_MS,
        );
      };
      const loaded = (event: unknown) => {
        if (settled || manager) return;
        try {
          const nextManager = (event as ImaLoadedEvent).getAdsManager(content);
          if (settled) {
            nextManager.destroy();
            return;
          }
          manager = nextManager;
          this.adsManager = manager;
          manager.addEventListener(ima.AdErrorEvent.Type.AD_ERROR, fail);
          const events = ima.AdEvent.Type;
          const resume = () => {
            if (settled) return;
            finish();
            if (!signal?.aborted) callbacks.onContentResume();
          };
          manager.addEventListener(events.CONTENT_RESUME_REQUESTED, resume);
          if (events.ALL_ADS_COMPLETED) manager.addEventListener(events.ALL_ADS_COMPLETED, resume);
          // IMA may request a pause before the creative buffers, or even
          // before a no-fill. With a separate decoder only STARTED owns a break.
          manager.addEventListener(events.STARTED, () => {
            if (settled) return;
            previousTime = -1;
            if (!started) callbacks.onContentPause();
            if (settled) return;
            started = true;
            armDeadline();
            callbacks.onEvent("START");
          });
          if (events.AD_PROGRESS) {
            manager.addEventListener(events.AD_PROGRESS, (event) => {
              if (settled || !started) return;
              const time = (event as { getAdData?(): { currentTime?: number } }).getAdData?.()
                ?.currentTime;
              if (typeof time === "number" && time > previousTime) {
                previousTime = time;
                armDeadline();
              }
            });
          }
          const eventMap: Array<[string, Parameters<VideoAdCallbacks["onEvent"]>[0]]> = [
            [ima.AdEvent.Type.LOADED, "FILL"],
            [ima.AdEvent.Type.IMPRESSION, "IMPRESSION"],
            [ima.AdEvent.Type.FIRST_QUARTILE, "QUARTILE_25"],
            [ima.AdEvent.Type.MIDPOINT, "MIDPOINT"],
            [ima.AdEvent.Type.THIRD_QUARTILE, "QUARTILE_75"],
            [ima.AdEvent.Type.COMPLETE, "COMPLETE"],
            [ima.AdEvent.Type.CLICK, "CLICK"],
          ];
          for (const [imaEvent, ayinEvent] of eventMap) {
            manager.addEventListener(imaEvent, () => {
              if (settled) return;
              if (started && ayinEvent !== "CLICK") armDeadline();
              callbacks.onEvent(ayinEvent);
            });
          }
          manager.init(
            Math.max(container.clientWidth, 1),
            Math.max(container.clientHeight, 1),
            ima.ViewMode.NORMAL,
          );
          if (!settled) {
            manager.setVolume?.(content.muted ? 0 : content.volume);
            manager.start();
          }
        } catch (error) {
          fail(error);
        }
      };
      const cancel = () => this.destroy();
      this.cancelPlayback = finish;
      signal?.addEventListener("abort", cancel, { once: true });
      loader.addEventListener(ima.AdErrorEvent.Type.AD_ERROR, fail);
      loader.addEventListener(ima.AdsManagerLoadedEvent.Type.ADS_MANAGER_LOADED, loaded);
      if (signal?.aborted) {
        cancel();
        return;
      }

      try {
        const request = new ima.AdsRequest();
        request.adTagUrl = applyGoogleImaConsent(
          fillVastRequestMacros(tagUrl),
          consent ?? getAdvertisingConsentSnapshot(),
        );
        request.linearAdSlotWidth = Math.max(container.clientWidth, 640);
        request.linearAdSlotHeight = Math.max(container.clientHeight, 360);
        request.nonLinearAdSlotWidth = Math.max(container.clientWidth, 640);
        request.nonLinearAdSlotHeight = 150;
        request.setAdWillAutoPlay(playbackIntent?.autoPlay ?? false);
        request.setAdWillPlayMuted(playbackIntent?.muted ?? content.muted);
        armDeadline();
        loader.requestAds(request);
      } catch (error) {
        fail(error);
      }
    });
  }

  contentComplete(): void {
    this.adsLoader?.contentComplete();
  }

  destroy(): void {
    this.generation += 1;
    this.cancelPlayback?.();
    this.adsManager?.destroy();
    this.adsLoader?.destroy();
    this.displayContainer?.destroy?.();
    this.adsManager = null;
    this.adsLoader = null;
    this.displayContainer = null;
    this.container = null;
    this.contentVideo = null;
    this.ima = null;
    this.initialized = false;
  }

  private attach(
    ima: ImaNamespace,
    container: HTMLDivElement,
    contentVideo: HTMLVideoElement,
  ): void {
    this.ima = ima;
    this.container = container;
    this.contentVideo = contentVideo;
    // Never lend IMA the content decoder: custom playback can replace the
    // film's src or call load() while a mobile VAST request is still pending.
    ima.settings?.setDisableCustomPlaybackForIOS10Plus?.(true);
    this.displayContainer = new ima.AdDisplayContainer(container);
    this.adsLoader = new ima.AdsLoader(this.displayContainer);
    this.displayContainer.initialize();
    this.initialized = true;
  }
}

function isGoogleAdTagHost(hostname: string) {
  const normalized = hostname.toLowerCase();
  return normalized === "securepubads.g.doubleclick.net" || normalized.endsWith(".doubleclick.net");
}
