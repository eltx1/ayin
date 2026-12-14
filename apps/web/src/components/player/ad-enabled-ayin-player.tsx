"use client";

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { webAdvertisingAllowed, beginWebAdBreak } from "@/lib/mobile-web-ads";
import { subscribeMobile } from "@/lib/mobile-runtime";

import { useI18n } from "@/components/i18n/i18n-provider";
import { GoogleImaVideoAdService } from "@/lib/google-ima-video-ad-service";
import { translatePlayer } from "@/lib/i18n/player";
import {
  createAdvertisingConsentScope,
  ADVERTISING_CONSENT_CHANGED,
  type AdvertisingConsentSnapshot,
} from "@/lib/advertising-consent";
import { useAdvertisingConsent } from "@/lib/use-advertising-consent";
import {
  cuesBefore,
  decisionMidRollCues,
  dueMidRollCue,
  midRollBreakKey,
  type AdBreakKey,
} from "@/lib/video-ad-schedule";
import {
  canServeSessionAd,
  fetchVideoAdDecision,
  getVideoAdSessionId,
  markSessionAdServed,
  recordVideoAdEvent,
  type VideoAdDecision,
  type VideoAdEventType,
  type VideoAdPlaybackIntent,
  type VideoAdSlot,
} from "@/lib/video-ads";

import { type AyinPlayerProps, AyinPlayer } from "./ayin-player";
import { playWithAutoplayFallback } from "@/lib/vod-playback";

export function AdEnabledAyinPlayer(props: AyinPlayerProps) {
  // Creator TV replaces programs in the same tree. A new video needs fresh
  // decisions, media references and break state; token/URL refreshes do not.
  return <AdEnabledPlayerSession key={props.videoId} {...props} />;
}

function AdEnabledPlayerSession(props: AyinPlayerProps) {
  const { locale } = useI18n();
  const consent = useAdvertisingConsent();
  const webAdsAllowed = useSyncExternalStore(
    subscribeMobile,
    () => webAdvertisingAllowed("video"),
    () => true,
  );
  const [decisionState, setDecisionState] = useState<{
    consent: AdvertisingConsentSnapshot;
    allowed: boolean;
    decision: VideoAdDecision | null;
  } | null>(null);
  const decisionLoaded =
    decisionState?.consent === consent && decisionState.allowed === webAdsAllowed;
  const decision = decisionLoaded ? decisionState.decision : null;
  const [adActive, setAdActive] = useState(false);
  const preRollRequested = useRef(false);
  const firstPosition = useRef<number | null>(null);
  const serviceRef = useRef<GoogleImaVideoAdService | null>(null);
  const adScopeRef = useRef<ReturnType<typeof createAdvertisingConsentScope> | null>(null);
  const decisionScopeRef = useRef<ReturnType<typeof createAdvertisingConsentScope> | null>(null);
  const adContainerRef = useRef<HTMLDivElement | null>(null);
  const contentVideoRef = useRef<HTMLVideoElement | null>(null);
  // Mid-roll cues (content seconds) that already played, failed or were skipped by resuming.
  const consumedMidRollsRef = useRef(new Set<number>());
  const postRollPlayedRef = useRef(false);
  const lifecycleRef = useRef({ active: false, busy: false });
  const onPlaybackReleaseReady = props.onPlaybackReleaseReady;
  const handlePlaybackReleaseReady = useCallback(
    (release: (() => void) | null) => {
      onPlaybackReleaseReady?.(
        release
          ? () => {
              lifecycleRef.current.active = false;
              decisionScopeRef.current?.release();
              adScopeRef.current?.release();
              serviceRef.current?.destroy();
              serviceRef.current = null;
              adContainerRef.current?.querySelectorAll("iframe").forEach((frame) => frame.remove());
              release();
            }
          : null,
      );
    },
    [onPlaybackReleaseReady],
  );

  useEffect(() => {
    const lifecycle = { active: true, busy: false };
    lifecycleRef.current = lifecycle;
    return () => {
      lifecycle.active = false;
      adScopeRef.current?.release();
      serviceRef.current?.destroy();
      serviceRef.current = null;
    };
  }, []);

  useEffect(() => {
    const scope = createAdvertisingConsentScope(consent);
    decisionScopeRef.current = scope;
    if (!scope.isCurrent()) return () => scope.release();
    const revoke = () => {
      if (scope.signal.reason !== ADVERTISING_CONSENT_CHANGED) return;
      if (adContainerRef.current) adContainerRef.current.hidden = true;
      adScopeRef.current?.release();
      serviceRef.current?.destroy();
      serviceRef.current = null;
      adContainerRef.current?.querySelectorAll("iframe").forEach((frame) => frame.remove());
    };
    scope.signal.addEventListener("abort", revoke, { once: true });
    void fetchVideoAdDecision(props.videoId, scope.signal)
      .then((result) => {
        if (!scope.isCurrent()) return;
        const decision = result.enabled ? result : null;
        setDecisionState({ consent, allowed: webAdsAllowed, decision });
        if (decision?.preRollEnabled && !preRollRequested.current) {
          const service = serviceRef.current ?? new GoogleImaVideoAdService();
          serviceRef.current = service;
          void service.preload().catch(() => undefined);
        }
      })
      .catch(() => {
        if (scope.isCurrent())
          setDecisionState({ consent, allowed: webAdsAllowed, decision: null });
      });
    return () => scope.release();
  }, [consent, props.videoId, webAdsAllowed]);

  const handleAdContainerReady = useCallback((element: HTMLDivElement | null) => {
    adContainerRef.current = element;
    contentVideoRef.current = element?.parentElement?.querySelector("video") ?? null;
  }, []);

  useEffect(() => {
    if (webAdsAllowed) return;
    // Runtime/account eligibility is independent from CMP. Cancel a web break even
    // when the browser consent snapshot itself has not changed.
    adScopeRef.current?.release();
    serviceRef.current?.destroy();
    serviceRef.current = null;
  }, [webAdsAllowed]);

  const emit = useCallback(
    (requestId: string, slot: VideoAdSlot, type: VideoAdEventType, errorCode?: string) => {
      if (!decision) return;
      try {
        if (type === "START") markSessionAdServed();
        void recordVideoAdEvent({
          videoId: props.videoId,
          slot,
          eventType: type,
          requestId,
          sessionId: getVideoAdSessionId(),
          provider: decision.provider,
          ...(errorCode ? { errorCode } : {}),
        }).catch(() => undefined);
      } catch {
        // Storage can be denied in a WebView. Accounting cannot own playback.
      }
    },
    [decision, props.videoId],
  );

  const playAd = useCallback(
    async (
      slot: VideoAdSlot,
      playbackIntent?: VideoAdPlaybackIntent,
      breakKey: AdBreakKey = slot,
    ) => {
      const lifecycle = lifecycleRef.current;
      const adContainer = adContainerRef.current;
      const contentVideo = contentVideoRef.current;
      if (!lifecycle.active || lifecycle.busy || !decision || !adContainer || !contentVideo)
        return false;
      if (props.completedAdBreaks?.has(breakKey)) return false;
      // Per-break tags (pre/mid/post) win; a decision without them uses its single tag.
      const breakTagUrl = decision.tagUrls ? decision.tagUrls[slot] : decision.tagUrl;
      if (!breakTagUrl) return false;
      try {
        if (!canServeSessionAd(decision.frequencyCapPerSession)) return false;
      } catch {
        // If the session cap cannot be checked, keep playing without an ad.
        return false;
      }
      const scope = createAdvertisingConsentScope(consent);
      if (!scope.isCurrent()) {
        scope.release();
        return false;
      }
      adScopeRef.current = scope;
      const requestId = crypto.randomUUID();
      let endWebAdBreak: (() => void) | undefined;
      lifecycle.busy = true;
      const service = serviceRef.current ?? new GoogleImaVideoAdService();
      serviceRef.current = service;
      let contentPausedForAd = false;
      let sawComplete = false;
      let sawError = false;
      let contentResumed = false;
      const isCurrent = () => lifecycle.active && adScopeRef.current === scope && scope.isCurrent();
      // A request never owns the playback controls. Hand off only once the
      // separate IMA media element starts, and resume only our own pause.
      const resume = () => {
        if (!endWebAdBreak) return;
        endWebAdBreak();
        endWebAdBreak = undefined;
        delete contentVideo.dataset.ayinAdContentIntent;
        if (!lifecycle.active) return;
        setAdActive(false);
        if (
          contentPausedForAd &&
          contentVideo.paused &&
          !contentVideo.ended &&
          document.visibilityState !== "hidden" &&
          !contentVideo.error
        ) {
          void playWithAutoplayFallback(
            contentVideo,
            () =>
              lifecycle.active &&
              contentVideoRef.current === contentVideo &&
              !contentVideo.dataset.ayinAdContentIntent,
          );
        }
      };
      const cancelAd = () => {
        adContainer.hidden = true;
        service.destroy();
        adContainer.querySelectorAll("iframe").forEach((frame) => frame.remove());
        if (serviceRef.current === service) serviceRef.current = null;
        if (adScopeRef.current === scope) {
          adScopeRef.current = null;
          lifecycle.busy = false;
        }
        resume();
      };
      const cancelPending = () => {
        if (!endWebAdBreak && (slot === "POST_ROLL" || contentVideo.paused || contentVideo.ended))
          scope.release();
      };
      scope.signal.addEventListener("abort", cancelAd, { once: true });
      if (slot === "POST_ROLL") {
        contentVideo.addEventListener("play", cancelPending);
      } else {
        contentVideo.addEventListener("pause", cancelPending);
        contentVideo.addEventListener("ended", cancelPending);
      }
      try {
        adContainer.hidden = false;
        await service.initialize(adContainer, contentVideo, scope.signal);
        if (!isCurrent()) return false;
        if (slot !== "POST_ROLL" && (contentVideo.paused || contentVideo.ended)) return false;
        await service.play(
          slot,
          breakTagUrl,
          {
            onEvent: (type, errorCode) => {
              if (!isCurrent()) return;
              if (type === "COMPLETE") sawComplete = true;
              if (type === "ERROR") sawError = true;
              emit(requestId, slot, type, errorCode);
            },
            onContentPause: () => {
              if (!isCurrent() || endWebAdBreak) return;
              if (
                !webAdvertisingAllowed("video") ||
                document.visibilityState === "hidden" ||
                (slot !== "POST_ROLL" &&
                  (contentVideo.paused || contentVideo.ended || contentVideo.error))
              ) {
                scope.release();
                return;
              }
              endWebAdBreak = beginWebAdBreak();
              contentPausedForAd = slot !== "POST_ROLL" && !contentVideo.paused;
              contentVideo.dataset.ayinAdContentIntent = contentPausedForAd ? "playing" : "paused";
              setAdActive(true);
              if (contentPausedForAd) contentVideo.pause();
            },
            onContentResume: () => {
              if (!isCurrent()) return;
              contentResumed = true;
              resume();
            },
          },
          playbackIntent,
          scope.snapshot,
          scope.signal,
        );
        // IMA COMPLETE describes one ad in a possible pod. Retain history only
        // after this live request resumes content without an error/cancellation.
        if (lifecycle.active && scope.isCurrent() && contentResumed && sawComplete && !sawError)
          props.completedAdBreaks?.add(breakKey);
        return true;
      } catch {
        if (!lifecycle.active || !scope.isCurrent()) return false;
        emit(requestId, slot, "ERROR", "IMA_PLAYBACK_EXCEPTION");
        return false;
      } finally {
        resume();
        contentVideo.removeEventListener("pause", cancelPending);
        contentVideo.removeEventListener("ended", cancelPending);
        contentVideo.removeEventListener("play", cancelPending);
        scope.signal.removeEventListener("abort", cancelAd);
        scope.release();
        if (adScopeRef.current === scope) {
          adScopeRef.current = null;
          lifecycle.busy = false;
        }
      }
    },
    [consent, decision, emit, props.completedAdBreaks],
  );

  useEffect(() => {
    const contentVideo = contentVideoRef.current;
    if (!contentVideo) return;
    const cues = decision ? decisionMidRollCues(decision) : [];
    const onPlaying = () => {
      if (contentVideo.paused || contentVideo.ended) return;
      firstPosition.current ??= Math.max(
        contentVideo.currentTime,
        (props.initialPositionMs ?? 0) / 1000,
      );
      if (!decision) return;
      for (const cue of cuesBefore(cues, firstPosition.current))
        consumedMidRollsRef.current.add(cue);
      if (preRollRequested.current || !decision.preRollEnabled) return;
      preRollRequested.current = true;
      void playAd("PRE_ROLL", { autoPlay: props.autoPlay === true, muted: contentVideo.muted });
    };
    const played = (cue: number) =>
      consumedMidRollsRef.current.has(cue) ||
      Boolean(props.completedAdBreaks?.has(midRollBreakKey(cue)));
    const onTimeUpdate = () => {
      if (!cues.length || lifecycleRef.current.busy || contentVideo.ended || contentVideo.paused)
        return;
      const now = contentVideo.currentTime;
      const cue = dueMidRollCue(cues, now, played);
      if (cue === null) return;
      // A forward seek across several cues owes one break; every passed cue is now consumed.
      for (const passed of cuesBefore(cues, now)) consumedMidRollsRef.current.add(passed);
      void playAd("MID_ROLL", { autoPlay: false, muted: contentVideo.muted }, midRollBreakKey(cue));
    };
    const onEnded = () => {
      if (contentVideo.dataset.ayinAdContentIntent) return;
      if (lifecycleRef.current.busy) adScopeRef.current?.release();
      serviceRef.current?.contentComplete();
      if (
        decision?.postRollEnabled &&
        !postRollPlayedRef.current &&
        !props.completedAdBreaks?.has("POST_ROLL")
      ) {
        postRollPlayedRef.current = true;
        void playAd("POST_ROLL", { autoPlay: false, muted: contentVideo.muted });
      }
    };
    // A first decision may arrive after playback began. Later consent or
    // configuration changes must not replay an already attempted pre-roll.
    if (firstPosition.current !== null) onPlaying();
    contentVideo.addEventListener("playing", onPlaying);
    contentVideo.addEventListener("timeupdate", onTimeUpdate);
    contentVideo.addEventListener("ended", onEnded);
    return () => {
      contentVideo.removeEventListener("playing", onPlaying);
      contentVideo.removeEventListener("timeupdate", onTimeUpdate);
      contentVideo.removeEventListener("ended", onEnded);
    };
  }, [decision, playAd, props.autoPlay, props.initialPositionMs, props.completedAdBreaks]);

  return (
    <AyinPlayer
      {...props}
      adMode={{
        active: adActive,
        controlsLocked: adActive,
        label: translatePlayer(locale, "player.advertisement"),
      }}
      onAdContainerReady={handleAdContainerReady}
      onPlaybackReleaseReady={handlePlaybackReleaseReady}
    />
  );
}
