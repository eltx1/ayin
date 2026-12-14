"use client";

import Link from "next/link";
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type RefObject,
} from "react";

import { useI18n } from "@/components/i18n/i18n-provider";
import type { WatchRecommendation } from "@/lib/ayin-player";
import { mediaAssetUrl } from "@/lib/channel";
import { localizedMediaTitle } from "@/lib/home-presentation";
import { translatePublicDiscovery } from "@/lib/i18n/public-discovery";

import { MediaArtwork } from "./media-artwork";
import styles from "./up-next.module.css";

const storageKey = "ayin.autoplayNext";
const changeEvent = "ayin:autoplay-next";
const countdownSeconds = 8;

function readAutoplay(): boolean {
  try {
    return window.localStorage.getItem(storageKey) !== "off";
  } catch {
    return true;
  }
}

function subscribe(callback: () => void) {
  window.addEventListener(changeEvent, callback);
  window.addEventListener("storage", callback);
  return () => {
    window.removeEventListener(changeEvent, callback);
    window.removeEventListener("storage", callback);
  };
}

/** A per-device preference, like YouTube's autoplay switch. */
export function useAutoplayNext(): [boolean, (value: boolean) => void] {
  const enabled = useSyncExternalStore(subscribe, readAutoplay, () => true);
  const set = useCallback((value: boolean) => {
    try {
      window.localStorage.setItem(storageKey, value ? "on" : "off");
    } catch {
      // Storage can be unavailable (private mode); the switch still works for this page.
    }
    window.dispatchEvent(new Event(changeEvent));
  }, []);
  return [enabled, set];
}

export function AutoplaySwitch() {
  const { locale } = useI18n();
  const [enabled, setEnabled] = useAutoplayNext();
  return (
    <button
      aria-checked={enabled}
      className={styles.switch}
      data-tv-focusable="true"
      onClick={() => setEnabled(!enabled)}
      role="switch"
      title={translatePublicDiscovery(locale, enabled ? "watch.autoplayOn" : "watch.autoplayOff")}
      type="button"
    >
      <span>{translatePublicDiscovery(locale, "watch.autoplay")}</span>
      <span aria-hidden="true" className={styles.track}>
        <span className={styles.thumb} />
      </span>
    </button>
  );
}

function contentVideo(frame: HTMLElement): HTMLVideoElement | null {
  for (const video of frame.querySelectorAll("video")) {
    if (!video.closest("[data-ayin-ad-container]")) return video;
  }
  return null;
}

function adShowing(frame: HTMLElement): boolean {
  const container = frame.querySelector<HTMLElement>("[data-ayin-ad-container]");
  return Boolean(
    container && !container.hidden && container.getAttribute("aria-hidden") === "false",
  );
}

/**
 * End screen shown over the player when the video finishes: the next pick
 * with a countdown (when autoplay is on), "play now", cancel and replay.
 * It waits for any post-roll to finish and never covers an ad.
 */
export function UpNextOverlay({
  frame,
  next,
}: {
  frame: RefObject<HTMLDivElement | null>;
  next: WatchRecommendation | null;
}) {
  const { href, locale } = useI18n();
  const [autoplay] = useAutoplayNext();
  const [visible, setVisible] = useState(false);
  const [timer, setRemaining] = useState<number | null>(null);
  // Turning autoplay off mid-countdown stops it immediately.
  const remaining = autoplay ? timer : null;
  // Navigation goes through a real link so it works with or without a router.
  const playNowReference = useRef<HTMLAnchorElement>(null);
  const target = next ? href(next.href) : null;

  useEffect(() => {
    const root = frame.current;
    if (!root || !target) return;
    let poll: number | undefined;
    const hide = () => {
      window.clearInterval(poll);
      setVisible(false);
      setRemaining(null);
    };
    const onEnded = (event: Event) => {
      const element = event.target;
      if (!(element instanceof HTMLVideoElement) || element.closest("[data-ayin-ad-container]"))
        return;
      showNext();
    };
    const showNext = () => {
      window.clearInterval(poll);
      // Let a post-roll start (and finish) before the end screen appears.
      poll = window.setInterval(() => {
        const video = contentVideo(root);
        if (!video || !video.ended) {
          window.clearInterval(poll);
          return;
        }
        if (adShowing(root)) return;
        window.clearInterval(poll);
        setVisible(true);
        setRemaining(readAutoplay() ? countdownSeconds : null);
      }, 700);
    };
    const onPlay = (event: Event) => {
      const element = event.target;
      if (element instanceof HTMLVideoElement && !element.closest("[data-ayin-ad-container]"))
        hide();
    };
    // A post-roll may become ready after the end screen was shown. Suspend
    // its countdown only for a real break, never while waiting for VAST.
    const observer = new MutationObserver((records) => {
      if (
        !records.some(
          ({ target }) =>
            target instanceof HTMLElement && target.hasAttribute("data-ayin-ad-container"),
        )
      )
        return;
      const video = contentVideo(root);
      if (!video?.ended) return;
      if (adShowing(root)) hide();
      else showNext();
    });
    observer.observe(root, {
      attributes: true,
      subtree: true,
      attributeFilter: ["aria-hidden", "hidden"],
    });
    root.addEventListener("ended", onEnded, true);
    root.addEventListener("play", onPlay, true);
    root.addEventListener("seeking", onPlay, true);
    return () => {
      observer.disconnect();
      window.clearInterval(poll);
      root.removeEventListener("ended", onEnded, true);
      root.removeEventListener("play", onPlay, true);
      root.removeEventListener("seeking", onPlay, true);
    };
  }, [frame, target]);

  useEffect(() => {
    if (!visible) return;
    playNowReference.current?.focus({ preventScroll: true });
  }, [visible]);

  useEffect(() => {
    if (!visible || remaining === null || !target) return;
    if (remaining <= 0) {
      playNowReference.current?.click();
      return;
    }
    const timer = window.setTimeout(() => setRemaining((value) => (value ?? 1) - 1), 1000);
    return () => window.clearTimeout(timer);
  }, [remaining, target, visible]);

  if (!visible || !next || !target) return null;
  const artwork = mediaAssetUrl(next.artworkObjectKey ?? null);
  const copy = (key: Parameters<typeof translatePublicDiscovery>[1]) =>
    translatePublicDiscovery(locale, key);
  const progress = remaining === null ? 0 : (countdownSeconds - remaining) / countdownSeconds;

  return (
    <div
      aria-live="polite"
      className={styles.overlay}
      role="dialog"
      aria-label={copy("watch.upNext")}
    >
      <div className={styles.card}>
        <p className={styles.eyebrow}>
          {remaining !== null
            ? copy("watch.upNextIn").replace("{seconds}", String(Math.max(remaining, 0)))
            : copy("watch.upNext")}
        </p>
        <Link aria-hidden="true" className={styles.preview} href={target} tabIndex={-1}>
          <span className={styles.thumbnail}>
            {artwork ? <MediaArtwork sizes="320px" src={artwork} /> : null}
            {remaining !== null ? (
              <span
                aria-hidden="true"
                className={styles.ring}
                style={{ "--progress": `${progress * 360}deg` } as CSSProperties}
              >
                <span>{Math.max(remaining, 0)}</span>
              </span>
            ) : null}
          </span>
          <span className={styles.copy}>
            <strong dir="auto">{localizedMediaTitle(next.title, locale)}</strong>
            {next.channelName ? <small dir="auto">{next.channelName}</small> : null}
          </span>
        </Link>
        <div className={styles.actions}>
          <Link
            className={styles.primary}
            data-tv-focusable="true"
            href={target}
            ref={playNowReference}
          >
            {copy("watch.playNow")}
          </Link>
          {remaining !== null ? (
            <button
              className={styles.secondary}
              data-tv-focusable="true"
              onClick={() => setRemaining(null)}
              type="button"
            >
              {copy("watch.cancel")}
            </button>
          ) : (
            <button
              className={styles.secondary}
              data-tv-focusable="true"
              onClick={() => {
                const video = frame.current ? contentVideo(frame.current) : null;
                if (!video) return;
                video.currentTime = 0;
                void video.play().catch(() => undefined);
              }}
              type="button"
            >
              {copy("watch.replay")}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
