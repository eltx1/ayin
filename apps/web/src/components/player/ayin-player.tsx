"use client";

import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";

import { useI18n } from "@/components/i18n/i18n-provider";
import { requestMobile, supportsMobile } from "@/lib/mobile-bridge";
import { formatPlayerTime, translatePlayer, type PlayerTranslationKey } from "@/lib/i18n/player";
import { type TranslationValues } from "@/lib/i18n/translator";
import { TvFocusScope } from "@/components/tv/tv-focus-scope";
import {
  hasLegacyAndroidAudioFocus,
  notifyNativePlaybackState,
  toggleShellAwareFullscreen,
} from "@/lib/native-shell-bridge";
import {
  type AyinAdaptivePlaybackSession,
  type AyinHlsFailureReason,
  type AyinPlaybackRendition,
  releaseHtmlMediaElement,
  startAdaptiveHlsPlayback,
} from "@/lib/adaptive-playback";
import {
  type AyinCaptionTrack,
  type AyinPlayerAdModeState,
  type AyinPlayerAnalytics,
  type AyinPlayerChapter,
  type AyinPlayerInitialPreferences,
  type AyinPlayerUpNext,
  noopPlayerAnalytics,
} from "@/lib/ayin-player";
import { monitorVodStalls, playWithAutoplayFallback } from "@/lib/vod-playback";
import { type PlayerProgressPolicy } from "@/lib/player-progress";
import type { AdBreakKey } from "@/lib/video-ad-schedule";
import { useWatchProgress, type PlayerProgressIdentity } from "./use-watch-progress";

import styles from "./ayin-player.module.css";

export interface AyinPlayerProps {
  videoId: string;
  sourceUrl: string;
  adaptiveSourceUrl?: string | null | undefined;
  title: string;
  durationMs?: number | null | undefined;
  posterUrl?: string | null | undefined;
  captions?: AyinCaptionTrack[] | undefined;
  chapters?: AyinPlayerChapter[] | undefined;
  initialPositionMs?: number | undefined;
  initialPreferences?: AyinPlayerInitialPreferences | undefined;
  completedAdBreaks?: Set<AdBreakKey> | undefined;
  progressEnabled?: boolean | undefined;
  profileId?: string | undefined;
  progressIdentity?: PlayerProgressIdentity | null | undefined;
  onProgressIdentityInvalid?: (() => void) | undefined;
  progressPolicy?: PlayerProgressPolicy | undefined;
  upNext?: AyinPlayerUpNext | null | undefined;
  onNext?: (() => void) | undefined;
  analytics?: AyinPlayerAnalytics | undefined;
  adMode?: AyinPlayerAdModeState | undefined;
  onAdContainerReady?: ((element: HTMLDivElement | null) => void) | undefined;
  onPlaybackReady?: (() => void) | undefined;
  onPlaybackReleaseReady?: ((release: (() => void) | null) => void) | undefined;
  onPositionAuthorityReady?: ((read: (() => boolean) | null) => void) | undefined;
  autoPlay?: boolean | undefined;
  muted?: boolean | undefined;
  className?: string | undefined;
  footer?: ReactNode;
}

export function AyinPlayer({
  videoId,
  sourceUrl,
  adaptiveSourceUrl = null,
  title,
  durationMs: declaredDurationMs = null,
  posterUrl = null,
  captions = [],
  chapters = [],
  initialPositionMs,
  initialPreferences,
  progressEnabled = true,
  progressIdentity,
  onProgressIdentityInvalid,
  progressPolicy,
  upNext = null,
  onNext,
  analytics = noopPlayerAnalytics,
  adMode = { active: false },
  onAdContainerReady,
  onPlaybackReady,
  onPlaybackReleaseReady,
  onPositionAuthorityReady,
  autoPlay = false,
  muted: initiallyMuted = false,
  className,
  footer,
}: AyinPlayerProps) {
  const { locale, direction, formatNumber, t: translate } = useI18n();
  const t = (key: PlayerTranslationKey, values?: TranslationValues) =>
    translatePlayer(locale, key, values);
  const formatTime = (milliseconds: number) => formatPlayerTime(milliseconds, locale);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const adContainerRef = useRef<HTMLDivElement | null>(null);
  const adaptiveSessionRef = useRef<AyinAdaptivePlaybackSession | null>(null);
  const fallbackToMp4Ref = useRef<((reason: AyinHlsFailureReason) => void) | null>(null);
  const retrySourceRef = useRef<(() => void) | null>(null);
  const fallbackUsedRef = useRef(false);
  const protocolRef = useRef<"HLS" | "MP4">("MP4");
  const adActiveRef = useRef(adMode.active);
  const bufferingRef = useRef(false);
  const startupStartedAtRef = useRef<number | null>(null);
  const startupReportedForRef = useRef<string | null>(null);
  const lastQualityTelemetryRef = useRef<string | null>(null);
  const suppressPauseTelemetryRef = useRef(false);
  const suppressNextPlayTelemetryRef = useRef(false);
  const lastAdActiveRef = useRef(adMode.active);
  const defaultCaptionId = useMemo(
    () => captions.find((track) => track.default)?.id ?? null,
    [captions],
  );

  const initialCaptionId =
    initialPreferences?.captionId === null
      ? null
      : captions.some((track) => track.id === initialPreferences?.captionId)
        ? initialPreferences!.captionId
        : defaultCaptionId;
  const initialVolume = Number.isFinite(initialPreferences?.volume)
    ? Math.min(1, Math.max(0, initialPreferences!.volume))
    : 1;
  const initialRate = [0.5, 0.75, 1, 1.25, 1.5, 2].includes(initialPreferences?.playbackRate ?? 1)
    ? (initialPreferences?.playbackRate ?? 1)
    : 1;
  const initialMute = initialPreferences?.muted ?? initiallyMuted;
  const [playing, setPlaying] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [positionMs, setPositionMs] = useState(0);
  const [durationMs, setDurationMs] = useState(declaredDurationMs ?? 0);
  const [volume, setVolume] = useState(initialVolume);
  const [muted, setMuted] = useState(initialMute);
  const [rate, setRate] = useState(initialRate);
  const [captionSelection, setCaptionSelection] = useState<{
    videoId: string;
    trackId: string | null;
  }>({ videoId, trackId: initialCaptionId });
  const selectedCaptionId =
    captionSelection.videoId === videoId ? captionSelection.trackId : defaultCaptionId;
  const [qualities, setQualities] = useState<AyinPlaybackRendition[]>([]);
  const [selectedQuality, setSelectedQuality] = useState("AUTO");
  const [error, setError] = useState<"player.sourceError" | null>(null);

  const effectivePolicy = progressPolicy ?? {
    progressSaveIntervalMs: 15_000,
    completionThresholdPercent: 90,
  };
  const activeChapter = useMemo(() => {
    const ordered = [...chapters].sort((a, b) => a.startMs - b.startMs);
    return [...ordered].reverse().find((chapter) => chapter.startMs <= positionMs) ?? null;
  }, [chapters, positionMs]);

  useLayoutEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    video.volume = initialVolume;
    video.defaultPlaybackRate = initialRate;
    video.playbackRate = initialRate;
    video.muted = initialMute;
  }, [initialMute, initialRate, initialVolume, videoId]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    for (let index = 0; index < video.textTracks.length; index += 1) {
      const textTrack = video.textTracks[index];
      const sourceTrack = captions[index];
      if (textTrack)
        textTrack.mode = sourceTrack?.id === selectedCaptionId ? "showing" : "disabled";
    }
  }, [captions, selectedCaptionId, videoId]);

  useEffect(() => {
    onAdContainerReady?.(adContainerRef.current);
    return () => onAdContainerReady?.(null);
  }, [onAdContainerReady]);

  useEffect(() => {
    adActiveRef.current = adMode.active;
    if (lastAdActiveRef.current !== adMode.active) {
      analytics.emit({ type: "ad_mode", videoId, active: adMode.active });
      lastAdActiveRef.current = adMode.active;
    }
  }, [adMode.active, analytics, videoId]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    let cancelled = false;
    const sourceLifetime = new AbortController();
    let startupTimer: number | null = null;
    fallbackUsedRef.current = false;
    bufferingRef.current = false;
    startupStartedAtRef.current = null;
    startupReportedForRef.current = null;
    lastQualityTelemetryRef.current = null;
    setWaiting(false);
    setSelectedQuality("AUTO");
    setQualities([]);
    setError(null);
    adaptiveSessionRef.current?.destroy();
    adaptiveSessionRef.current = null;

    const clearStartupTimer = () => {
      if (startupTimer !== null) {
        window.clearTimeout(startupTimer);
        startupTimer = null;
      }
    };

    let requested = false;
    const canStart = () => !cancelled && !video.dataset.ayinAdContentIntent && !adActiveRef.current;
    const ready = () => {
      onPlaybackReady?.();
      if (requested) return;
      requested = true;
      // Let the owner's media listeners attach and React retire a strict-mode
      // probe before starting the decoder. No network or ad decision to await.
      if (autoPlay)
        queueMicrotask(() => {
          if (canStart() && video.paused && !video.ended && !video.error)
            void playWithAutoplayFallback(video, canStart);
        });
    };
    const reloadMp4 = () => {
      if (!canStart() || protocolRef.current !== "MP4") return;
      const position = video.currentTime;
      setError(null);
      video.load();
      // Setting the default playback start position before metadata avoids a
      // delayed play callback undoing the viewer's next pause or seek.
      if (Number.isFinite(position) && position > 0) {
        try {
          video.currentTime = position;
        } catch {
          /* Unseekable source. */
        }
      }
      void playWithAutoplayFallback(video, canStart);
    };
    retrySourceRef.current = reloadMp4;
    const release = () => {
      retrySourceRef.current = null;
      cancelled = true;
      sourceLifetime.abort();
      clearStartupTimer();
      adaptiveSessionRef.current?.destroy();
      adaptiveSessionRef.current = null;
      if (fallbackToMp4Ref.current === fallbackToMp4) fallbackToMp4Ref.current = null;
      releaseHtmlMediaElement(video);
    };
    onPlaybackReleaseReady?.(release);

    const fallbackToMp4 = (reason: AyinHlsFailureReason) => {
      if (cancelled || fallbackUsedRef.current || protocolRef.current !== "HLS") return;
      fallbackUsedRef.current = true;
      clearStartupTimer();

      const restoreTime = Number.isFinite(video.currentTime) ? Math.max(0, video.currentTime) : 0;
      const shouldResume = !video.paused && !adActiveRef.current;
      if (!video.paused) {
        suppressPauseTelemetryRef.current = true;
        video.pause();
      }
      adaptiveSessionRef.current?.destroy();
      adaptiveSessionRef.current = null;
      setQualities([]);
      setSelectedQuality("AUTO");
      protocolRef.current = "MP4";
      analytics.emit({ type: "hls_fatal", videoId, reason });
      analytics.emit({ type: "fallback_mp4", videoId, reason });
      analytics.emit({ type: "playback_protocol", videoId, protocol: "MP4" });

      const restore = () => {
        if (cancelled) return;
        if (restoreTime > 0) {
          try {
            const maxTime = Number.isFinite(video.duration)
              ? Math.max(0, video.duration - 0.25)
              : restoreTime;
            video.currentTime = Math.min(restoreTime, maxTime);
            setPositionMs(Math.floor(video.currentTime * 1000));
          } catch {
            // Range seeking is best-effort; MP4 playback must remain available from zero.
          }
        }
        if (shouldResume && !adActiveRef.current) {
          suppressNextPlayTelemetryRef.current = true;
          void video.play().catch(() => {
            suppressNextPlayTelemetryRef.current = false;
          });
        }
      };
      video.addEventListener("loadedmetadata", restore, {
        once: true,
        signal: sourceLifetime.signal,
      });
      video.src = sourceUrl;
      video.load();
      ready();
    };
    fallbackToMp4Ref.current = fallbackToMp4;
    monitorVodStalls(
      video,
      sourceLifetime.signal,
      () => {
        if (!canStart()) return;
        if (protocolRef.current === "HLS") fallbackToMp4("NETWORK");
        else reloadMp4();
      },
      () => {
        if (canStart() && protocolRef.current === "MP4") setError("player.sourceError");
      },
    );

    if (!adaptiveSourceUrl) {
      protocolRef.current = "MP4";
      analytics.emit({ type: "playback_protocol", videoId, protocol: "MP4" });
      if (video.src !== sourceUrl) {
        video.src = sourceUrl;
        video.load();
      } else if (video.error) {
        // A cached/fast source failure can precede hydration and its error listener.
        // Keep that native failure visible without reloading or repeating telemetry.
        setError("player.sourceError");
      }
      ready();
      return () => {
        release();
        onPlaybackReleaseReady?.(null);
      };
    }

    protocolRef.current = "HLS";
    analytics.emit({ type: "playback_protocol", videoId, protocol: "HLS" });
    video.removeAttribute("src");
    video.load();
    startupTimer = window.setTimeout(() => fallbackToMp4("STARTUP"), 10_000);

    void startAdaptiveHlsPlayback({
      video,
      hlsUrl: adaptiveSourceUrl,
      signal: sourceLifetime.signal,
      callbacks: {
        onReady: () => {
          if (cancelled || fallbackUsedRef.current) return;
          clearStartupTimer();
          ready();
        },
        onQualities: (available) => {
          if (!cancelled && !fallbackUsedRef.current) setQualities(available);
        },
        onQualitySwitch: ({ selection, rendition, automatic }) => {
          if (cancelled || fallbackUsedRef.current) return;
          const signature = `${selection}:${rendition?.id ?? "auto"}:${automatic}`;
          if (lastQualityTelemetryRef.current === signature) return;
          lastQualityTelemetryRef.current = signature;
          analytics.emit({
            type: "quality_switch",
            videoId,
            selection,
            automatic,
            rendition: rendition
              ? {
                  label: rendition.label,
                  height: rendition.height,
                  bitrateKbps: rendition.bitrateKbps,
                }
              : null,
          });
        },
        onFatal: fallbackToMp4,
      },
    })
      .then((session) => {
        if (cancelled) {
          session?.destroy();
          return;
        }
        if (fallbackUsedRef.current) {
          session?.destroy();
          return;
        }
        adaptiveSessionRef.current = session;
        if (!session) fallbackToMp4("UNSUPPORTED");
      })
      .catch(() => fallbackToMp4("OTHER"));

    return () => {
      release();
      onPlaybackReleaseReady?.(null);
    };
  }, [
    adaptiveSourceUrl,
    analytics,
    autoPlay,
    onPlaybackReady,
    onPlaybackReleaseReady,
    sourceUrl,
    videoId,
  ]);

  const { applyResume, markUserSeek, markUserPlay, isPositionAuthoritative, persist } =
    useWatchProgress({
      videoId,
      videoRef,
      identity: progressIdentity,
      enabled: progressEnabled,
      initialPositionMs: initialPositionMs ?? 0,
      initialPositionExplicit: initialPositionMs !== undefined,
      durationMs: declaredDurationMs,
      intervalMs: effectivePolicy.progressSaveIntervalMs,
      adActiveRef,
      analytics,
      onPosition: setPositionMs,
      onIdentityInvalid: onProgressIdentityInvalid,
    });

  useLayoutEffect(() => {
    onPositionAuthorityReady?.(isPositionAuthoritative);
    return () => onPositionAuthorityReady?.(null);
  }, [isPositionAuthoritative, onPositionAuthorityReady]);

  useEffect(() => {
    if (!adMode.active) applyResume();
  }, [adMode.active, applyResume]);

  useEffect(() => {
    const video = videoRef.current;
    return () => {
      notifyNativePlaybackState("paused");
      if (video) releaseHtmlMediaElement(video);
    };
  }, []);

  const togglePlay = useCallback(async () => {
    const video = videoRef.current;
    if (!video || (adMode.active && adMode.controlsLocked !== false)) return;
    if (video.paused) {
      markUserPlay();
      await video.play().catch(() => undefined);
    } else video.pause();
  }, [adMode.active, adMode.controlsLocked, markUserPlay]);

  const seekBy = useCallback(
    (seconds: number) => {
      const video = videoRef.current;
      if (!video || (adMode.active && adMode.controlsLocked !== false)) return;
      markUserSeek();
      const max = Number.isFinite(video.duration) ? video.duration : Number.MAX_SAFE_INTEGER;
      video.currentTime = Math.max(0, Math.min(max, video.currentTime + seconds));
      setPositionMs(Math.floor(video.currentTime * 1000));
      analytics.emit({ type: "seek", videoId, positionMs: Math.floor(video.currentTime * 1000) });
    },
    [adMode.active, adMode.controlsLocked, analytics, markUserSeek, videoId],
  );

  const seekTo = useCallback(
    (nextMs: number) => {
      const video = videoRef.current;
      if (!video || (adMode.active && adMode.controlsLocked !== false)) return;
      markUserSeek();
      video.currentTime = Math.max(0, nextMs) / 1000;
      setPositionMs(Math.max(0, nextMs));
      analytics.emit({ type: "seek", videoId, positionMs: Math.max(0, nextMs) });
    },
    [adMode.active, adMode.controlsLocked, analytics, markUserSeek, videoId],
  );

  const seekToChapter = useCallback(
    (chapter: AyinPlayerChapter) => {
      analytics.emit({
        type: "chapter_seek",
        videoId,
        chapterId: chapter.id,
        startMs: chapter.startMs,
      });
      seekTo(chapter.startMs);
    },
    [analytics, seekTo, videoId],
  );

  const toggleMute = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    video.muted = !video.muted;
    setMuted(video.muted);
  }, []);

  const toggleFullscreen = useCallback(async () => {
    const root = rootRef.current;
    if (!root) return;
    await toggleShellAwareFullscreen(root);
  }, []);

  const togglePip = useCallback(async () => {
    const video = videoRef.current;
    if (document.documentElement.dataset.ayinWebAdActive === "true") return;
    // Legacy native PiP requires the unsafe playing notification. Try browser
    // PiP directly there so a rejected request cannot force fullscreen.
    if (video && supportsMobile("media.pip") && !hasLegacyAndroidAudioFocus()) {
      try {
        if (!document.fullscreenElement) await toggleShellAwareFullscreen(rootRef.current!);
        const result = await requestMobile<{ entered: boolean }>("media.pip");
        if (result?.entered) return;
      } catch {
        /* Fall back to the platform's browser media API when available. */
      }
    }
    const webkitVideo = video as
      | (HTMLVideoElement & {
          webkitPresentationMode?: string;
          webkitSupportsPresentationMode?(mode: string): boolean;
          webkitSetPresentationMode?(mode: string): void;
        })
      | null;
    if (
      webkitVideo?.webkitSetPresentationMode &&
      webkitVideo.webkitSupportsPresentationMode?.("picture-in-picture")
    ) {
      webkitVideo.webkitSetPresentationMode(
        webkitVideo.webkitPresentationMode === "picture-in-picture"
          ? "inline"
          : "picture-in-picture",
      );
      return;
    }
    if (!video || !document.pictureInPictureEnabled || !("requestPictureInPicture" in video))
      return;
    if (document.pictureInPictureElement) await document.exitPictureInPicture();
    else await video.requestPictureInPicture();
  }, []);

  const selectCaption = useCallback(
    (trackId: string | null) => {
      const track = trackId ? captions.find((candidate) => candidate.id === trackId) : undefined;
      const nextId = track?.id ?? null;
      setCaptionSelection({ videoId, trackId: nextId });
      analytics.emit({
        type: "caption_change",
        videoId,
        trackId: nextId,
        language: track?.language ?? null,
        kind: track?.kind ?? null,
      });
    },
    [analytics, captions, videoId],
  );

  const toggleCaptions = useCallback(() => {
    selectCaption(selectedCaptionId ? null : (defaultCaptionId ?? captions[0]?.id ?? null));
  }, [captions, defaultCaptionId, selectCaption, selectedCaptionId]);

  const reportBuffering = useCallback(() => {
    if (bufferingRef.current) return;
    bufferingRef.current = true;
    analytics.emit({ type: "buffer", videoId, positionMs });
  }, [analytics, positionMs, videoId]);

  function onStageKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (
      event.target instanceof HTMLElement &&
      event.target.closest("button,input,select,textarea,a")
    ) {
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const key = event.key.toLowerCase();
    if (key === " " || key === "k" || key === "enter") {
      event.preventDefault();
      event.stopPropagation();
      void togglePlay();
    } else if (key === "arrowleft" || key === "j") {
      event.preventDefault();
      event.stopPropagation();
      seekBy(-10);
    } else if (key === "arrowright" || key === "l") {
      event.preventDefault();
      event.stopPropagation();
      seekBy(10);
    } else if (key === "m") {
      event.preventDefault();
      event.stopPropagation();
      toggleMute();
    } else if (key === "c" && captions.length > 0) {
      event.preventDefault();
      event.stopPropagation();
      toggleCaptions();
    } else if (key === "f") {
      event.preventDefault();
      event.stopPropagation();
      void toggleFullscreen();
    }
  }

  const locked = adMode.active && adMode.controlsLocked !== false;
  return (
    <TvFocusScope className={className}>
      <section
        className={styles.player}
        data-playing={playing}
        ref={rootRef}
        aria-label={t("player.label", { title })}
        dir={direction}
      >
        <div
          className={styles.stage}
          data-player-stage="true"
          data-tv-focusable="true"
          data-tv-focus-id={`player-stage-${videoId}`}
          onClick={(event) => {
            if (
              event.target instanceof HTMLElement &&
              event.target.closest("button,input,select")
            ) {
              return;
            }
            void togglePlay();
          }}
          onDoubleClick={() => void toggleFullscreen()}
          onKeyDown={onStageKeyDown}
          tabIndex={0}
        >
          <video
            className={styles.video}
            data-selected-caption-id={selectedCaptionId ?? ""}
            key={videoId}
            muted={muted}
            onCanPlay={() => {
              setWaiting(false);
              bufferingRef.current = false;
              setError(null);
              applyResume();
            }}
            onEnded={() => {
              setWaiting(false);
              notifyNativePlaybackState("ended");
              void persist(true);
              analytics.emit({ type: "complete", videoId });
              if (onNext) {
                analytics.emit({ type: "next", videoId });
                onNext();
              }
            }}
            onError={() => {
              setWaiting(false);
              if (protocolRef.current === "HLS" && !fallbackUsedRef.current) {
                fallbackToMp4Ref.current?.("OTHER");
                return;
              }
              const message = "AYIN could not play this MP4 source.";
              setError("player.sourceError");
              analytics.emit({ type: "error", videoId, message });
            }}
            onLoadedMetadata={(event) => {
              const nextDurationMs = Number.isFinite(event.currentTarget.duration)
                ? Math.floor(event.currentTarget.duration * 1000)
                : (declaredDurationMs ?? 0);
              setDurationMs(nextDurationMs);
              applyResume();
            }}
            onPause={() => {
              setWaiting(false);
              notifyNativePlaybackState("paused");
              setPlaying(false);
              if (videoRef.current?.dataset.ayinAdContentIntent) return;
              if (suppressPauseTelemetryRef.current) {
                suppressPauseTelemetryRef.current = false;
                return;
              }
              analytics.emit({ type: "pause", videoId, positionMs });
              void persist(true);
            }}
            onPlay={() => {
              bufferingRef.current = false;
              setPlaying(true);
              if (suppressNextPlayTelemetryRef.current) {
                suppressNextPlayTelemetryRef.current = false;
                return;
              }
              if (
                startupReportedForRef.current !== videoId &&
                startupStartedAtRef.current === null
              ) {
                startupStartedAtRef.current = performance.now();
              }
              analytics.emit({ type: "play", videoId });
            }}
            onPlaying={(event) => {
              if (event.currentTarget.paused || event.currentTarget.dataset.ayinAdContentIntent)
                return;
              setWaiting(false);
              setError(null);
              notifyNativePlaybackState("playing");
              bufferingRef.current = false;
              const startupStartedAt = startupStartedAtRef.current;
              if (startupReportedForRef.current !== videoId && startupStartedAt !== null) {
                startupReportedForRef.current = videoId;
                analytics.emit({
                  type: "startup",
                  videoId,
                  durationMs: Math.max(0, performance.now() - startupStartedAt),
                });
              }
            }}
            onWaiting={(event) => {
              if (!event.currentTarget.paused) setWaiting(true);
              reportBuffering();
            }}
            onStalled={reportBuffering}
            onVolumeChange={(event) => {
              setMuted(event.currentTarget.muted);
              setVolume(event.currentTarget.volume);
            }}
            onTimeUpdate={(event) => {
              bufferingRef.current = false;
              setPositionMs(Math.floor(event.currentTarget.currentTime * 1000));
              void persist(false);
            }}
            playsInline
            poster={posterUrl ?? undefined}
            preload={autoPlay ? "auto" : "metadata"}
            ref={videoRef}
            src={adaptiveSourceUrl ? undefined : sourceUrl}
          >
            {captions.map((track) => (
              <track
                default={track.id === selectedCaptionId}
                key={track.id}
                kind={track.kind === "CAPTIONS" ? "captions" : "subtitles"}
                label={track.label}
                src={track.src}
                srcLang={track.language}
              />
            ))}
          </video>

          <div
            className={`${styles.adContainer} ${adMode.active ? styles.adActive : ""}`}
            data-ayin-ad-container="true"
            ref={adContainerRef}
            aria-hidden={!adMode.active}
            inert={!adMode.active}
          >
            {adMode.active ? <span>{adMode.label ?? t("player.advertisement")}</span> : null}
          </div>

          <div className={styles.titleBar}>
            <strong dir="auto">{title}</strong>
            {activeChapter ? <span dir="auto">{activeChapter.title}</span> : null}
          </div>
          {waiting && playing && !locked && !error ? (
            <span className={styles.waiting} role="status">
              {translate("common.loading")}
            </span>
          ) : null}
          {!playing && !locked && !error ? (
            <button
              aria-label={t("player.playVideo")}
              className={styles.centerPlay}
              onClick={(event) => {
                event.stopPropagation();
                void togglePlay();
              }}
              type="button"
            >
              <svg aria-hidden="true" viewBox="0 0 24 24">
                <path d="M8 5.5v13l10-6.5z" />
              </svg>
            </button>
          ) : null}
          {playing && muted && !locked ? (
            <button
              className={styles.unmuteHint}
              onClick={(event) => {
                event.stopPropagation();
                toggleMute();
              }}
              type="button"
            >
              {t("player.tapToUnmute")}
            </button>
          ) : null}
        </div>

        <div
          className={`${styles.controls} ${selectedCaptionId ? styles.controlsDetached : ""}`}
          aria-label={t("player.controls")}
        >
          <div className={styles.scrubberWrap}>
            <input
              aria-label={t("player.seek")}
              aria-valuetext={t("player.seekPosition", {
                position: formatTime(positionMs),
                duration: formatTime(durationMs),
              })}
              className={styles.scrubber}
              data-tv-focusable="true"
              data-tv-focus-id={`player-seek-${videoId}`}
              disabled={locked}
              max={Math.max(durationMs, 1)}
              min={0}
              onChange={(event) => seekTo(Number(event.currentTarget.value))}
              type="range"
              value={Math.min(positionMs, Math.max(durationMs, 1))}
            />
            {durationMs > 0 && chapters.length > 0 ? (
              <div aria-label={t("player.chapterMarkers")} className={styles.chapterMarkers}>
                {chapters.map((chapter) => (
                  <button
                    aria-label={t("player.chapterMarker", {
                      title: chapter.title,
                      time: formatTime(chapter.startMs),
                    })}
                    className={styles.chapterMarker}
                    disabled={locked}
                    key={chapter.id}
                    onClick={(event) => {
                      event.stopPropagation();
                      seekToChapter(chapter);
                    }}
                    style={{
                      left: `${Math.min(100, Math.max(0, (chapter.startMs / durationMs) * 100))}%`,
                    }}
                    title={`${chapter.title} · ${formatTime(chapter.startMs)}`}
                    type="button"
                  />
                ))}
              </div>
            ) : null}
          </div>

          <div className={styles.controlRow}>
            <button
              aria-label={t(playing ? "player.pause" : "player.play")}
              className={`${styles.iconButton} ${styles.playButton}`}
              data-tv-focusable="true"
              data-tv-focus-id={`player-play-${videoId}`}
              disabled={locked}
              onClick={() => void togglePlay()}
              title={t(playing ? "player.pauseShortcut" : "player.playShortcut")}
              type="button"
            >
              <svg aria-hidden="true" viewBox="0 0 24 24">
                {playing ? <path d="M7 5h4v14H7zm6 0h4v14h-4z" /> : <path d="M8 5.5v13l10-6.5z" />}
              </svg>
            </button>

            <button
              aria-label={t("player.back")}
              className={styles.iconButton}
              data-tv-focusable="true"
              data-tv-focus-id={`player-back-${videoId}`}
              disabled={locked}
              onClick={() => seekBy(-10)}
              title={t("player.backShortcut")}
              type="button"
            >
              <span className={styles.seekGlyph}>
                ↶<small>{formatNumber(10)}</small>
              </span>
            </button>

            <button
              aria-label={t("player.forward")}
              className={styles.iconButton}
              data-tv-focusable="true"
              data-tv-focus-id={`player-forward-${videoId}`}
              disabled={locked}
              onClick={() => seekBy(10)}
              title={t("player.forwardShortcut")}
              type="button"
            >
              <span className={styles.seekGlyph}>
                ↷<small>{formatNumber(10)}</small>
              </span>
            </button>

            <button
              aria-label={t(muted ? "player.unmute" : "player.mute")}
              className={styles.iconButton}
              data-tv-focusable="true"
              data-tv-focus-id={`player-mute-${videoId}`}
              disabled={locked}
              onClick={toggleMute}
              title={t(muted ? "player.unmuteShortcut" : "player.muteShortcut")}
              type="button"
            >
              <svg aria-hidden="true" viewBox="0 0 24 24">
                <path d="M4 9v6h4l5 4V5L8 9z" />
                {muted ? (
                  <path d="m16 9 4 6m0-6-4 6" />
                ) : (
                  <path d="M16 8.5a5 5 0 0 1 0 7M18.5 6a8.5 8.5 0 0 1 0 12" />
                )}
              </svg>
            </button>

            <input
              aria-label={t("player.volume")}
              className={styles.volume}
              data-tv-focusable="true"
              data-tv-focus-id={`player-volume-${videoId}`}
              max={1}
              min={0}
              onChange={(event) => {
                const next = Number(event.currentTarget.value);
                setVolume(next);
                if (videoRef.current) {
                  videoRef.current.volume = next;
                  if (next > 0) videoRef.current.muted = false;
                  setMuted(videoRef.current.muted);
                }
              }}
              step={0.05}
              type="range"
              value={volume}
            />

            <span className={styles.time} dir="ltr">
              {formatTime(positionMs)} <i>/</i> {formatTime(durationMs)}
            </span>

            <span className={styles.controlSpacer} />

            {qualities.length > 0 ? (
              <select
                aria-label={t("player.quality")}
                dir={direction}
                className={styles.compactSelect}
                data-tv-focusable="true"
                data-tv-focus-id={`player-quality-${videoId}`}
                disabled={locked}
                onChange={(event) => {
                  const next = event.currentTarget.value;
                  setSelectedQuality(next);
                  adaptiveSessionRef.current?.setQuality(next === "AUTO" ? null : next);
                }}
                title={t("player.quality")}
                value={selectedQuality}
              >
                <option value="AUTO">{t("player.auto")}</option>
                {qualities.map((quality) => (
                  <option dir="auto" key={quality.id} value={quality.id}>
                    {quality.label}
                  </option>
                ))}
              </select>
            ) : null}

            <select
              aria-label={t("player.speed")}
              className={styles.compactSelect}
              data-tv-focusable="true"
              data-tv-focus-id={`player-speed-${videoId}`}
              onChange={(event) => {
                const next = Number(event.currentTarget.value);
                setRate(next);
                if (videoRef.current) videoRef.current.playbackRate = next;
              }}
              disabled={locked}
              title={t("player.speed")}
              value={rate}
            >
              {[0.5, 0.75, 1, 1.25, 1.5, 2].map((value) => (
                <option key={value} value={value}>
                  {formatNumber(value)}×
                </option>
              ))}
            </select>

            {captions.length > 0 ? (
              <select
                aria-label={t("player.captions")}
                dir={direction}
                className={styles.compactSelect}
                data-tv-focusable="true"
                data-tv-focus-id={`player-captions-${videoId}`}
                disabled={locked}
                onChange={(event) => selectCaption(event.currentTarget.value || null)}
                title={t("player.captionsShortcut")}
                value={selectedCaptionId ?? ""}
              >
                <option value="">{t("player.off")}</option>
                {captions.map((track) => (
                  <option dir="auto" key={track.id} value={track.id}>
                    {track.label}
                  </option>
                ))}
              </select>
            ) : null}

            {chapters.length > 0 ? (
              <select
                aria-label={t("player.chapters")}
                dir={direction}
                className={`${styles.compactSelect} ${styles.chapterSelect}`}
                data-tv-focusable="true"
                data-tv-focus-id={`player-chapters-${videoId}`}
                onChange={(event) => {
                  const startMs = Number(event.currentTarget.value);
                  const chapter = chapters.find((candidate) => candidate.startMs === startMs);
                  if (chapter) seekToChapter(chapter);
                }}
                value={activeChapter?.startMs ?? chapters[0]?.startMs ?? 0}
              >
                {[...chapters]
                  .sort((a, b) => a.startMs - b.startMs)
                  .map((chapter) => (
                    <option dir="auto" key={chapter.id} value={chapter.startMs}>
                      {chapter.title}
                    </option>
                  ))}
              </select>
            ) : null}

            <button
              aria-label={t("player.pip")}
              className={`${styles.iconButton} ${styles.pipButton}`}
              data-tv-focusable="true"
              data-tv-focus-id={`player-pip-${videoId}`}
              disabled={locked}
              onClick={() => void togglePip().catch(() => undefined)}
              title={t("player.pip")}
              type="button"
            >
              <svg aria-hidden="true" viewBox="0 0 24 24">
                <path d="M4 5h16v14H4z" />
                <path d="M12.5 12.5h5V16h-5z" />
              </svg>
            </button>

            <button
              aria-label={t("player.fullscreen")}
              className={styles.iconButton}
              data-tv-focusable="true"
              data-tv-focus-id={`player-fullscreen-${videoId}`}
              onClick={() => void toggleFullscreen()}
              title={t("player.fullscreenShortcut")}
              type="button"
            >
              <svg aria-hidden="true" viewBox="0 0 24 24">
                <path d="M5 9V5h4M15 5h4v4M19 15v4h-4M9 19H5v-4" />
              </svg>
            </button>

            {onNext ? (
              <button
                aria-label={
                  upNext ? t("player.nextTitle", { title: upNext.title }) : t("player.nextVideo")
                }
                className={styles.iconButton}
                data-tv-focusable="true"
                data-tv-focus-id={`player-next-${videoId}`}
                onClick={() => {
                  analytics.emit({ type: "next", videoId });
                  onNext();
                }}
                title={upNext ? t("player.nextTooltip", { title: upNext.title }) : t("player.next")}
                type="button"
              >
                <svg aria-hidden="true" viewBox="0 0 24 24">
                  <path d="m6 5 10 7L6 19zM18 5v14" />
                </svg>
              </button>
            ) : null}
          </div>
        </div>
        {error ? (
          <div className={styles.error} role="alert">
            {t(error)}
            <button type="button" onClick={() => retrySourceRef.current?.()}>
              {translate("common.retry")}
            </button>
          </div>
        ) : null}
        {upNext ? (
          <div className={styles.upNext}>
            <span>{t("player.upNext")}</span>
            <strong dir="auto">{upNext.title}</strong>
            {upNext.detail ? <small dir="auto">{upNext.detail}</small> : null}
          </div>
        ) : null}
        {footer}
      </section>
    </TvFocusScope>
  );
}
