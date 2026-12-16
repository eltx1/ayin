"use client";

import Link from "next/link";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { ActionLink } from "@/components/ui/design-system";
import { PageAdSlot } from "@/components/ads/page-ad-slot";
import { allowGeneralWatchPageAds } from "@/lib/page-ad-suppression";
import { CommentsPanel } from "@/components/comments/comments-panel";
import {
  AnalyticsAyinPlayer,
  createPlayerAnalyticsSession,
  type PlayerAnalyticsSession,
} from "@/components/player/analytics-ayin-player";
import { VideoSocialActions } from "@/components/social/video-social-actions";
import { useI18n } from "@/components/i18n/i18n-provider";
import { useViewerProduct } from "@/components/viewer/viewer-product-context";
import { EmptyState } from "@/components/viewer/view-states";
import type { PublicPlaybackResponse, AyinPlayerInitialPreferences } from "@/lib/ayin-player";
import { releaseHtmlMediaElement } from "@/lib/adaptive-playback";
import { mediaAssetUrl } from "@/lib/channel";
import { captionTrackPath } from "@/lib/caption-delivery";
import { localizePath } from "@/lib/i18n/routing";
import { formatNumber, formatDate } from "@/lib/i18n/format";
import { translatePublicDiscovery } from "@/lib/i18n/public-discovery";
import { localizedMediaTitle } from "@/lib/home-presentation";
import { WatchRecommendations } from "@/components/viewer/watch-recommendations";
import { AutoplaySwitch, UpNextOverlay } from "@/components/viewer/up-next";
import { categoryLabel, categoryPath, isBrowseCategory } from "@/lib/video-categories";
import { translateCatalogDetail } from "@/lib/i18n/catalog-detail";
import { readPlayback, PlaybackReadError } from "@/lib/playback-request";
import styles from "./page.module.css";

export function WatchClient({ slug, explicitKids }: { slug: string; explicitKids: boolean }) {
  const { locale, t } = useI18n();
  const {
    identity,
    identityRevision,
    audienceStatus,
    isAudienceCurrent,
    retryNavigation,
    onAudienceInvalidated,
  } = useViewerProduct();
  const key = JSON.stringify([identityRevision, locale, slug, explicitKids]);
  const owner = JSON.stringify([identity?.account.id, identity?.profile.id, slug]);
  const root = useRef<HTMLDivElement | null>(null);
  const release = useRef<(() => void) | null>(null);
  const positionAuthority = useRef<(() => boolean) | null>(null);
  const timeline = useRef<{
    owner: string;
    videoId: string;
    positionMs: number | undefined;
    autoPlay: boolean;
    preferences: AyinPlayerInitialPreferences;
  } | null>(null);
  const revalidationAttempted = useRef(false);
  const accounting = useRef<{
    owner: string;
    videoId: string;
    session: PlayerAnalyticsSession;
  } | null>(null);
  const [read, setRead] = useState<{
    key: string;
    data: PublicPlaybackResponse | null;
    status: number;
    initialPositionMs?: number | undefined;
    autoPlay?: boolean | undefined;
    initialPreferences?: AyinPlayerInitialPreferences | undefined;
    analyticsSession?: PlayerAnalyticsSession | undefined;
  } | null>(null);
  const onPlaybackReleaseReady = useCallback((stop: (() => void) | null) => {
    release.current = stop;
  }, []);
  const onPositionAuthorityReady = useCallback((read: (() => boolean) | null) => {
    positionAuthority.current = read;
  }, []);

  useLayoutEffect(
    () =>
      onAudienceInvalidated(() => {
        const video = root.current?.querySelector("video");
        const videoId = root.current?.dataset.watchVideoId;
        const priorPosition =
          timeline.current?.owner === owner && timeline.current.videoId === videoId
            ? timeline.current.positionMs
            : undefined;
        if (video && videoId)
          timeline.current = {
            owner,
            videoId,
            positionMs:
              positionAuthority.current?.() &&
              video.readyState >= 1 &&
              Number.isFinite(video.currentTime)
                ? Math.max(0, Math.floor(video.currentTime * 1000))
                : priorPosition,
            preferences: {
              captionId: video.dataset.selectedCaptionId || null,
              playbackRate: video.playbackRate,
              volume: video.volume,
              muted: video.muted,
            },
            // Before metadata, paused is the native initial state, not proof
            // that the viewer deliberately paused this generation.
            autoPlay: video.ended
              ? false
              : video.dataset.ayinAdContentIntent
                ? video.dataset.ayinAdContentIntent === "playing"
                : video.readyState >= 1
                  ? !video.paused
                  : root.current?.dataset.watchAutoplay !== "false",
          };
        // The shell already conceals this root. Stop decoders/ads synchronously,
        // before a deferred React commit or an obsolete source callback can run.
        release.current?.();
        root.current
          ?.querySelectorAll("video,audio")
          .forEach((media) => releaseHtmlMediaElement(media as HTMLMediaElement));
      }),
    [onAudienceInvalidated, owner],
  );

  useEffect(() => {
    revalidationAttempted.current = false;
  }, [slug, locale, explicitKids]);
  const retryPlayback = useCallback(() => {
    revalidationAttempted.current = false;
    retryNavigation();
  }, [retryNavigation]);

  useEffect(() => {
    if (audienceStatus !== "ready" || !isAudienceCurrent()) return;
    // Retain only counters across a same-viewer recheck. A newly verified
    // account/profile must not inherit the previous viewer's accounting.
    if (accounting.current?.owner !== owner) accounting.current = null;
    if (timeline.current?.owner !== owner) timeline.current = null;
    const controller = new AbortController();
    let disposed = false;
    const deadline = window.setTimeout(() => controller.abort(), 15000);
    void readPlayback(
      { slug, locale, explicitKids },
      { identity, isCurrent: isAudienceCurrent },
      controller.signal,
    )
      .then((data) => {
        if (!disposed && !controller.signal.aborted && isAudienceCurrent()) {
          revalidationAttempted.current = false;
          if (!accounting.current || accounting.current.videoId !== data.video.id) {
            accounting.current = {
              owner,
              videoId: data.video.id,
              session: createPlayerAnalyticsSession(data.video.id),
            };
          }
          const priorTimeline =
            timeline.current?.owner === owner && timeline.current.videoId === data.video.id
              ? timeline.current
              : null;
          setRead({
            key,
            data,
            status: 200,
            analyticsSession: accounting.current.session,
            initialPositionMs: priorTimeline?.positionMs,
            autoPlay: priorTimeline?.autoPlay,
            initialPreferences: priorTimeline?.preferences,
          });
        }
      })
      .catch((error: unknown) => {
        if (disposed || !isAudienceCurrent()) return;
        const status = error instanceof PlaybackReadError ? error.status : 0;
        setRead({ key, data: null, status });
        if (
          (status === 409 || (status === 401 && identity !== null)) &&
          !revalidationAttempted.current
        ) {
          // A deleted/unavailable default profile can keep returning 409. One
          // fresh audience read is useful; repeated failures need explicit retry.
          revalidationAttempted.current = true;
          retryNavigation();
        }
      })
      .finally(() => window.clearTimeout(deadline));
    return () => {
      disposed = true;
      controller.abort();
      window.clearTimeout(deadline);
    };
  }, [
    audienceStatus,
    explicitKids,
    identity,
    isAudienceCurrent,
    key,
    locale,
    owner,
    retryNavigation,
    slug,
  ]);

  const current = read?.key === key && isAudienceCurrent() ? read : null;
  const generalPlayback = !explicitKids && current?.data?.viewer.isKids === false;
  useLayoutEffect(() => {
    if (!generalPlayback || !isAudienceCurrent()) return;
    const revoke = allowGeneralWatchPageAds();
    const unsubscribe = onAudienceInvalidated(revoke);
    return () => {
      unsubscribe();
      revoke();
    };
  }, [generalPlayback, isAudienceCurrent, key, onAudienceInvalidated]);
  if (audienceStatus === "error" || (current && !current.data))
    return (
      <main className={styles.page}>
        <EmptyState
          title={current?.status === 404 ? t("common.nothingHereYet") : t("watch.unavailable")}
          description={t("watch.loadError")}
          action={
            <button type="button" onClick={retryPlayback}>
              {t("common.retry")}
            </button>
          }
        />
      </main>
    );
  if (!current?.data)
    return (
      <main className={styles.page}>
        <p role="status">{t("common.loading")}</p>
      </main>
    );
  return (
    <main className={styles.page}>
      <div
        className={styles.audience}
        data-private-viewer-state
        data-watch-video-id={current.data.video.id}
        data-watch-autoplay={current.autoPlay ?? true}
        key={key}
        ref={root}
      >
        <WatchContent
          data={current.data}
          explicitKids={explicitKids}
          analyticsSession={current.analyticsSession}
          autoPlay={current.autoPlay}
          initialPreferences={current.initialPreferences}
          initialPositionMs={current.initialPositionMs}
          onPlaybackReleaseReady={onPlaybackReleaseReady}
          onPositionAuthorityReady={onPositionAuthorityReady}
        />
      </div>
    </main>
  );
}

export function WatchContent({
  data,
  explicitKids,
  analyticsSession,
  autoPlay = true,
  initialPreferences,
  initialPositionMs,
  onPlaybackReleaseReady,
  onPositionAuthorityReady,
}: {
  data: PublicPlaybackResponse;
  explicitKids: boolean;
  analyticsSession?: PlayerAnalyticsSession | undefined;
  autoPlay?: boolean | undefined;
  initialPreferences?: AyinPlayerInitialPreferences | undefined;
  initialPositionMs?: number | undefined;
  onPlaybackReleaseReady?: ((release: (() => void) | null) => void) | undefined;
  onPositionAuthorityReady?: ((read: (() => boolean) | null) => void) | undefined;
}) {
  const { locale, t } = useI18n();
  const kidsMode = explicitKids || data.viewer.isKids;
  const seriesContext =
    !kidsMode && data.detail.contentType === "SERIES_EPISODE" ? data.detail.seriesContext : null;
  const catalogText = (
    key: Parameters<typeof translateCatalogDetail>[1],
    values?: Parameters<typeof translateCatalogDetail>[2],
  ) => translateCatalogDetail(locale, key, values);
  const episodePosition = (seasonNumber: number, episodeNumber: number) =>
    `${catalogText("series.season", { count: formatNumber(seasonNumber, locale) })} · ${catalogText("series.episode", { count: formatNumber(episodeNumber, locale) })}`;
  const displayTitle = seriesContext?.episode.title ?? data.video.title;
  const displayDescription = seriesContext?.episode.synopsis || data.video.description;
  const playerFrame = useRef<HTMLDivElement>(null);
  const category = !kidsMode && isBrowseCategory(data.video.category) ? data.video.category : null;
  const tags = kidsMode
    ? []
    : [
        ...new Set(
          (Array.isArray(data.video.tags) ? data.video.tags : [])
            .filter((tag): tag is string => typeof tag === "string")
            .map((tag) => tag.trim())
            .filter((tag) => tag.length > 0 && tag.length <= 40),
        ),
      ].slice(0, 6);
  // A series continues with its next episode; everything else with the top pick.
  const upNext = kidsMode
    ? null
    : seriesContext
      ? seriesContext.nextEpisode
        ? {
            id: seriesContext.nextEpisode.video.slug,
            title: seriesContext.nextEpisode.title,
            href: `/watch/${encodeURIComponent(seriesContext.nextEpisode.video.slug)}`,
            durationMs: null,
            channelName: seriesContext.series.title,
          }
        : null
      : ((data.detail.recommendations ?? data.detail.related).find(
          (item) => item.id !== data.video.id,
        ) ?? null);
  const sourceUrl = mediaAssetUrl(data.video.source.objectKey);
  if (!sourceUrl) throw new Error(t("watch.deliveryError"));
  const adaptiveSourceUrl = data.video.adaptiveSource
    ? mediaAssetUrl(data.video.adaptiveSource.objectKey)
    : null;
  const captions = data.video.captions.flatMap((track) => {
    const src = captionTrackPath(track.objectKey) ?? mediaAssetUrl(track.objectKey);
    return src
      ? [
          {
            id: track.id,
            src,
            label: track.label,
            language: track.language,
            kind: track.kind,
            default: track.default,
          },
        ]
      : [];
  });

  return (
    <>
      <div className={styles.watchLayout}>
        <div className={styles.mainColumn}>
          <div className={styles.playerFrame} ref={playerFrame}>
            <AnalyticsAyinPlayer
              advertisingEnabled={!kidsMode}
              analytics={analyticsSession?.analytics}
              completedAdBreaks={analyticsSession?.completedAdBreaks}
              onContentImpression={analyticsSession?.recordImpression}
              initialPreferences={initialPreferences}
              initialPositionMs={initialPositionMs}
              onPlaybackReleaseReady={onPlaybackReleaseReady}
              onPositionAuthorityReady={onPositionAuthorityReady}
              adaptiveSourceUrl={adaptiveSourceUrl}
              autoPlay={autoPlay}
              captions={captions}
              chapters={data.video.chapters}
              durationMs={data.video.durationMs}
              progressPolicy={data.playerPolicy}
              sourceUrl={sourceUrl}
              title={localizedMediaTitle(displayTitle, locale)}
              videoId={data.video.id}
            />
            <UpNextOverlay frame={playerFrame} next={upNext} />
          </div>
          {!kidsMode ? <PageAdSlot placementKey="watch_below_player" /> : null}
          <section className={styles.details}>
            {seriesContext ? (
              <nav
                className={styles.seriesNavigation}
                aria-label={catalogText("series.episodeNavigation")}
              >
                <ActionLink
                  tone="secondary"
                  href={localizePath(
                    `/series/${encodeURIComponent(seriesContext.series.slug)}?season=${seriesContext.season.seasonNumber}`,
                    locale,
                  )}
                  data-tv-focusable="true"
                >
                  <span dir="auto">{seriesContext.series.title}</span>
                  <span>{catalogText("series.allEpisodes")}</span>
                </ActionLink>
                <p dir="auto">
                  {episodePosition(
                    seriesContext.season.seasonNumber,
                    seriesContext.episode.episodeNumber,
                  )}
                  {seriesContext.season.title ? ` · ${seriesContext.season.title}` : ""}
                </p>
                {seriesContext.nextEpisode ? (
                  <ActionLink
                    href={localizePath(
                      `/watch/${encodeURIComponent(seriesContext.nextEpisode.video.slug)}`,
                      locale,
                    )}
                    data-tv-focusable="true"
                    data-tv-focus-id="watch-next-episode"
                  >
                    <span>{catalogText("series.nextEpisode")}</span>
                    <span dir="auto">
                      {episodePosition(
                        seriesContext.nextEpisode.seasonNumber,
                        seriesContext.nextEpisode.episodeNumber,
                      )}{" "}
                      · {seriesContext.nextEpisode.title}
                    </span>
                  </ActionLink>
                ) : (
                  <p>{catalogText("series.lastAvailableEpisode")}</p>
                )}
              </nav>
            ) : null}
            <h1 dir="auto" title={displayTitle}>
              {localizedMediaTitle(displayTitle, locale)}
            </h1>
            {category || tags.length ? (
              <ul className={styles.topics}>
                {category ? (
                  <li>
                    <Link
                      className={styles.topicCategory}
                      data-tv-focusable="true"
                      href={localizePath(categoryPath(category), locale)}
                    >
                      {categoryLabel(category, locale)}
                    </Link>
                  </li>
                ) : null}
                {tags.map((tag) => (
                  <li key={tag}>
                    <Link
                      className={styles.topicTag}
                      data-tv-focusable="true"
                      dir="auto"
                      href={localizePath(`/search?q=${encodeURIComponent(tag)}`, locale)}
                    >
                      #{tag}
                    </Link>
                  </li>
                ))}
              </ul>
            ) : null}
            <div className={styles.creatorBar}>
              {!kidsMode ? (
                <Link
                  className={styles.channel}
                  data-tv-focusable="true"
                  data-tv-focus-id="watch-channel"
                  href={localizePath(`/c/${encodeURIComponent(data.video.channel.handle)}`, locale)}
                >
                  <span className={styles.avatar} aria-hidden="true">
                    {data.video.channel.name.slice(0, 1)}
                  </span>
                  <span>
                    <strong dir="auto">{data.video.channel.name}</strong>
                    <small dir="ltr">@{data.video.channel.handle}</small>
                  </span>
                </Link>
              ) : (
                <p dir="auto">{data.video.channel.name}</p>
              )}
              {!kidsMode ? (
                <VideoSocialActions className={styles.actions} videoId={data.video.id} />
              ) : null}
            </div>
            {displayDescription || data.video.publishedAt ? (
              <details className={styles.description}>
                <summary>
                  {translatePublicDiscovery(locale, "watch.about")}
                  {data.video.publishedAt && Number.isFinite(Date.parse(data.video.publishedAt)) ? (
                    <span>
                      {translatePublicDiscovery(locale, "watch.published")} ·{" "}
                      {formatDate(data.video.publishedAt, locale)}
                    </span>
                  ) : null}
                </summary>
                {displayDescription ? <p dir="auto">{displayDescription}</p> : null}
              </details>
            ) : null}
          </section>
        </div>
        <WatchRecommendations
          leading={
            !kidsMode ? (
              <>
                {upNext ? (
                  <div className={styles.autoplayRow}>
                    <AutoplaySwitch />
                  </div>
                ) : null}
                <PageAdSlot placementKey="desktop_sidebar" />
              </>
            ) : null
          }
          currentId={data.video.id}
          items={data.detail.recommendations ?? data.detail.related}
          related={data.detail.related}
          channelName={data.video.channel.name}
        />
        <div className={styles.discussion}>
          {!kidsMode ? <PageAdSlot placementKey="watch_above_comments" /> : null}
          {!kidsMode ? (
            <CommentsPanel enabled={data.detail.commentsSlot.enabled} videoId={data.video.id} />
          ) : null}
        </div>
      </div>
    </>
  );
}
