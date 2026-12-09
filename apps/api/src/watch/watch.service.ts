import { randomUUID } from "node:crypto";

import { Inject, Injectable } from "@nestjs/common";

import { DatabaseService } from "../database/database.service.js";
import { FeatureFlagService } from "../platform-config/feature-flag.service.js";
import { kidsSafeHref } from "../kids/kids-policy.js";
import { PlatformSettingsService } from "../platform-config/platform-settings.service.js";
import { SeriesCatalogService } from "../series-catalog/series-catalog.service.js";
import { VideoPolicyService } from "../video-policy/video-policy.service.js";
import { Prisma } from "@ayin/db";
import { publicPlayableVideoSql } from "../video-policy/video-policy-query.js";
import { selectWatchRecommendations } from "./watch-recommendations.js";

const playableStates = ["VALIDATED"] as const;
const HLS_PLAYBACK_FLAG = "player.hls.enabled";

export class WatchError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode = 400,
  ) {
    super(message);
    this.name = "WatchError";
  }
}

export interface SaveWatchProgressInput {
  // Omitted for legacy clients; null means the row must still be absent.
  expectedRevision?: string | null | undefined;
  profileId?: string | undefined;
  positionMs: number;
  durationMs?: number | undefined;
}

@Injectable()
export class WatchService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(PlatformSettingsService) private readonly settings: PlatformSettingsService,
    @Inject(FeatureFlagService) private readonly featureFlags: FeatureFlagService,
    @Inject(SeriesCatalogService) private readonly seriesCatalog: SeriesCatalogService,
    @Inject(VideoPolicyService) private readonly videoPolicy: VideoPolicyService,
  ) {}

  async getPublicPlayback(slug: string, countryCode?: string, isKidsProfile = false) {
    const video = await this.database.client.video.findUnique({
      where: { slug },
      select: {
        id: true,
        slug: true,
        title: true,
        description: true,
        contentType: true,
        commentsEnabled: true,
        durationMs: true,
        publishedAt: true,
        status: true,
        visibility: true,
        removedAt: true,
        channel: {
          select: { id: true, handle: true, name: true, status: true, removedAt: true },
        },
        mediaAssets: {
          where: { removedAt: null, status: { in: [...playableStates] } },
          orderBy: { createdAt: "asc" },
          select: {
            id: true,
            kind: true,
            mimeType: true,
            r2ObjectKey: true,
            durationMs: true,
          },
        },
      },
    });

    if (
      !video ||
      video.status !== "PUBLISHED" ||
      video.visibility === "PRIVATE" ||
      video.removedAt ||
      video.channel.status !== "ACTIVE" ||
      video.channel.removedAt
    ) {
      throw new WatchError("VIDEO_NOT_FOUND", "This AYIN video could not be found.", 404);
    }

    const availability = await this.videoPolicy.decide(video.id, { countryCode, isKidsProfile });
    if (!availability.allowed) {
      throw new WatchError("VIDEO_NOT_FOUND", "This AYIN video could not be found.", 404);
    }

    const source = video.mediaAssets.find(
      (asset) => asset.kind === "SOURCE_VIDEO" && asset.mimeType === "video/mp4",
    );
    if (!source) {
      throw new WatchError(
        "VIDEO_NOT_PLAYABLE",
        "This video does not have a playable MP4 source available.",
        409,
      );
    }

    const hlsPlaybackEnabled = await this.featureFlags.isEnabled(HLS_PLAYBACK_FLAG);
    const playbackGeneration = hlsPlaybackEnabled
      ? await this.database.client.mediaPlaybackGeneration.findFirst({
          where: {
            videoId: video.id,
            status: "READY",
            fallbackStatus: "READY",
            hlsMasterStatus: "READY",
            renditions: { some: { status: "READY", protocol: "HLS" } },
          },
          orderBy: { generation: "desc" },
          select: {
            id: true,
            fallbackR2ObjectKey: true,
            hlsMasterR2ObjectKey: true,
            renditions: {
              where: { status: "READY", protocol: "HLS" },
              orderBy: [{ height: "asc" }, { videoBitrateKbps: "asc" }],
              select: {
                identity: true,
                width: true,
                height: true,
                videoBitrateKbps: true,
                audioBitrateKbps: true,
              },
            },
          },
        })
      : null;

    const [captionTracks, creatorMetadata] = await Promise.all([
      this.database.client.videoCaptionTrack.findMany({
        where: { videoId: video.id, isEnabled: true, mediaAssetId: { not: null } },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      }),
      this.database.client.videoCreatorMetadata.findUnique({
        where: { videoId: video.id },
        select: { chapters: true, category: true, tags: true },
      }),
    ]);
    const captionAssets = new Map(
      video.mediaAssets
        .filter((asset) => asset.kind === "CAPTION")
        .map((asset) => [asset.id, asset]),
    );
    const captions = captionTracks.flatMap((track) => {
      if (!track.mediaAssetId) return [];
      const asset = captionAssets.get(track.mediaAssetId);
      if (!asset || asset.mimeType !== "text/vtt") return [];
      return [
        {
          id: track.id,
          objectKey: asset.r2ObjectKey,
          mimeType: "text/vtt" as const,
          label: track.label,
          language: track.languageCode,
          kind: track.kind,
          default: track.isDefault,
        },
      ];
    });
    const playbackDurationMs = video.durationMs ?? source.durationMs;
    const chapters = playableChapters(creatorMetadata?.chapters, playbackDurationMs);

    const relatedSelect = {
      id: true,
      slug: true,
      title: true,
      durationMs: true,
      contentType: true,
      channel: { select: { id: true, name: true, handle: true } },
      mediaAssets: {
        where: {
          kind: "THUMBNAIL" as const,
          status: { in: ["UPLOADED" as const, "VALIDATED" as const] },
          removedAt: null,
        },
        orderBy: [{ createdAt: "desc" as const }, { id: "desc" as const }],
        take: 1,
        select: { r2ObjectKey: true },
      },
    };
    const latest = await this.database.client.video.findMany({
      where: {
        id: { not: video.id },
        status: "PUBLISHED",
        visibility: "PUBLIC",
        removedAt: null,
        channel: { status: "ACTIVE", removedAt: null },
        mediaAssets: {
          some: {
            kind: "SOURCE_VIDEO",
            status: { in: [...playableStates] },
            removedAt: null,
            mimeType: "video/mp4",
          },
        },
      },
      orderBy: [{ publishedAt: "desc" }, { id: "desc" }],
      take: 48,
      select: relatedSelect,
    });

    // Relevance pools: the same category, the same creator and what viewers
    // are watching this week. Each branch is bounded, so the cost stays flat
    // as the catalogue grows; the latest pool above keeps fresh fallbacks.
    const category =
      creatorMetadata?.category && creatorMetadata.category !== "OTHER"
        ? creatorMetadata.category
        : null;
    const pools = await this.database.client.$queryRaw<Array<{ id: string; pool: string }>>(
      Prisma.sql`
        (SELECT v.id, 'category' AS pool FROM "VideoCreatorMetadata" md
          JOIN "Video" v ON v.id = md."videoId"
          WHERE ${category ? Prisma.sql`md.category = ${category}::"VideoCategory"` : Prisma.sql`FALSE`}
            AND v.id <> ${video.id}::uuid AND ${publicPlayableVideoSql()}
          ORDER BY v."publishedAt" DESC NULLS LAST LIMIT 48)
        UNION ALL
        (SELECT v.id, 'channel' AS pool FROM "Video" v
          WHERE v."channelId" = ${video.channel.id}::uuid AND v.id <> ${video.id}::uuid
            AND ${publicPlayableVideoSql()}
          ORDER BY v."publishedAt" DESC NULLS LAST LIMIT 24)
        UNION ALL
        (SELECT h."videoId" AS id, 'popular' AS pool FROM "WatchHistory" h
          JOIN "Video" v ON v.id = h."videoId"
          WHERE h."lastWatchedAt" >= ${new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)}
            AND v.id <> ${video.id}::uuid AND ${publicPlayableVideoSql()}
          GROUP BY h."videoId" ORDER BY SUM(h."viewCount") DESC LIMIT 24)
      `,
    );
    const known = new Set(latest.map((item) => item.id));
    const missing = [...new Set(pools.map((entry) => entry.id))].filter((id) => !known.has(id));
    const extra = missing.length
      ? await this.database.client.video.findMany({
          where: {
            id: { in: missing },
            status: "PUBLISHED",
            visibility: "PUBLIC",
            removedAt: null,
            channel: { status: "ACTIVE", removedAt: null },
          },
          select: relatedSelect,
        })
      : [];
    const related = [...latest, ...extra];
    const sameCategory = new Set(
      pools.filter((entry) => entry.pool === "category").map((entry) => entry.id),
    );
    const popular = new Set(
      pools.filter((entry) => entry.pool === "popular").map((entry) => entry.id),
    );

    const allowedRelatedIds = await this.videoPolicy.filterAvailableVideoIds(
      related.map((item) => item.id),
      { countryCode, isKidsProfile },
    );
    const eligible = related.filter((item) => allowedRelatedIds.has(item.id));
    const toCard = (item: (typeof related)[number]) => ({
      id: item.id,
      title: item.title,
      href: isKidsProfile ? kidsSafeHref(`/watch/${item.slug}`) : `/watch/${item.slug}`,
      durationMs: item.durationMs,
      artworkObjectKey: item.mediaAssets[0]?.r2ObjectKey ?? null,
      channelName: item.channel.name,
      channelHandle: item.channel.handle,
    });
    const seriesContext = isKidsProfile
      ? null
      : await this.seriesCatalog.getPublicContextForVideo(video.id, countryCode);

    const adaptiveSource =
      playbackGeneration && playbackGeneration.renditions.length > 0
        ? {
            objectKey: playbackGeneration.hlsMasterR2ObjectKey,
            mimeType: "application/vnd.apple.mpegurl" as const,
            renditions: playbackGeneration.renditions.map((rendition) => ({
              id: rendition.identity,
              label: `${rendition.height}p`,
              width: rendition.width,
              height: rendition.height,
              bitrateKbps: rendition.videoBitrateKbps + rendition.audioBitrateKbps,
            })),
          }
        : null;

    return {
      // Controller-only selection fence, omitted from the public contract.
      mediaSelection: {
        sourceAssetId: source.id,
        generationId: playbackGeneration?.id ?? null,
      },
      video: {
        id: video.id,
        slug: video.slug,
        title: video.title,
        description: video.description,
        durationMs: playbackDurationMs,
        publishedAt: video.publishedAt,
        channel: {
          id: video.channel.id,
          handle: video.channel.handle,
          name: video.channel.name,
        },
        source: {
          objectKey: playbackGeneration?.fallbackR2ObjectKey ?? source.r2ObjectKey,
          mimeType: "video/mp4",
        },
        adaptiveSource,
        captions,
        chapters,
        category: creatorMetadata?.category ?? null,
        tags: creatorMetadata?.tags ?? [],
      },
      detail: {
        contentType: seriesContext ? ("SERIES_EPISODE" as const) : video.contentType,
        seriesContext,
        nextEpisode: seriesContext?.nextEpisode ?? null,
        saveHook: { action: "WATCH_LATER" as const, available: true },
        commentsSlot: { reserved: true, enabled: isKidsProfile ? false : video.commentsEnabled },
        externalAdPlacementKeys: ["watch_below_player", "content_detail"],
        adTargetingPolicy: isKidsProfile
          ? { inventoryClass: "KIDS" as const, personalizedTargetingAllowed: false }
          : { inventoryClass: "GENERAL" as const, personalizedTargetingAllowed: null },
        policy: {
          maturityLevel: availability.maturityLevel,
          ageRestriction: availability.ageRestriction,
          kidsEligible: availability.kidsEligible,
        },
        related: eligible
          .filter((item) => item.channel.id === video.channel.id)
          .slice(0, 12)
          .map(toCard),
        recommendations: selectWatchRecommendations(eligible, video, {
          limit: 24,
          affinity: (item) =>
            (sameCategory.has(item.id) ? 3 : 0) +
            (popular.has(item.id) ? 1 : 0) +
            (item.channel.id === video.channel.id ? 1 : 0),
        }).map(toCard),
      },
      playerPolicy: await this.getPlayerPolicy(),
    };
  }

  async assertPlaybackStillAvailable(
    selected: {
      id: string;
      source: { objectKey: string };
      adaptiveSource: { objectKey: string } | null;
    },
    selection: { sourceAssetId: string; generationId: string | null },
    countryCode?: string,
    isKidsProfile = false,
  ) {
    // Revalidate the exact disclosed object(s), not merely another playable
    // source for the same video. Replaced/revoked generations cannot escape a
    // held read. These are point-in-time checks, with no lock over media I/O.
    const currentGeneration =
      selected.adaptiveSource && selection.generationId
        ? await this.database.client.mediaPlaybackGeneration.findFirst({
            where: {
              id: selection.generationId,
              videoId: selected.id,
              fallbackR2ObjectKey: selected.source.objectKey,
              hlsMasterR2ObjectKey: selected.adaptiveSource.objectKey,
              status: "READY",
              fallbackStatus: "READY",
              hlsMasterStatus: "READY",
              renditions: { some: { status: "READY", protocol: "HLS" } },
            },
            select: { id: true },
          })
        : null;
    const currentSource = await this.database.client.mediaAsset.findFirst({
      where: {
        id: selection.sourceAssetId,
        videoId: selected.id,
        ...(selected.adaptiveSource ? {} : { r2ObjectKey: selected.source.objectKey }),
        kind: "SOURCE_VIDEO",
        status: "VALIDATED",
        removedAt: null,
        mimeType: "video/mp4",
      },
      select: { id: true },
    });
    const video = await this.findPlayableVideo(selected.id, countryCode, isKidsProfile);
    if (
      !currentSource ||
      (selected.adaptiveSource && !currentGeneration) ||
      !video.mediaAssets.length
    ) {
      throw new WatchError("VIDEO_NOT_FOUND", "This AYIN video could not be found.", 404);
    }
  }

  async getProgress(accountId: string, videoId: string, profileId?: string, countryCode?: string) {
    const profile = await this.resolveProfile(accountId, profileId);
    await this.assertPlayableVideo(videoId, countryCode, profile.isKids);
    const progress = await this.database.client.watchProgress.findUnique({
      where: { profileId_videoId: { profileId: profile.id, videoId } },
      select: {
        positionMs: true,
        completedAt: true,
        lastWatchedAt: true,
      },
    });

    return {
      profileId: profile.id,
      videoId,
      positionMs: progress?.positionMs ?? 0,
      completedAt: progress?.completedAt ?? null,
      lastWatchedAt: progress?.lastWatchedAt ?? null,
      revision: progress?.lastWatchedAt.toISOString() ?? null,
      policy: await this.getPlayerPolicy(),
    };
  }

  async saveProgress(
    accountId: string,
    videoId: string,
    input: SaveWatchProgressInput,
    countryCode?: string,
  ) {
    const profile = await this.resolveProfile(accountId, input.profileId);
    const [video, policy] = await Promise.all([
      this.findPlayableVideo(videoId, countryCode, profile.isKids),
      this.getPlayerPolicy(),
    ]);

    const sourceDurationMs = video.mediaAssets[0]?.durationMs ?? null;
    const knownDurationMs = video.durationMs ?? sourceDurationMs ?? input.durationMs ?? null;
    const rawPositionMs = Math.max(0, Math.floor(input.positionMs));
    const positionMs =
      knownDurationMs && knownDurationMs > 0
        ? Math.min(rawPositionMs, knownDurationMs)
        : rawPositionMs;
    const completed =
      knownDurationMs !== null &&
      knownDurationMs > 0 &&
      positionMs / knownDurationMs >= policy.completionThresholdPercent / 100;
    const now = new Date();

    const progress = await this.database.client.$transaction(async (tx) => {
      // TIMESTAMP(3) is already the persisted watch-state version. Advance it
      // even for same-millisecond/clock-backwards writes, including old clients.
      // The compare-and-write is one SQL statement, never a read-then-upsert.
      type SavedProgress = { positionMs: number; completedAt: Date | null; lastWatchedAt: Date };
      const completedAt = completed ? now.toISOString() : null;
      let saved: SavedProgress | undefined;
      if (typeof input.expectedRevision === "string") {
        [saved] = await tx.$queryRaw<SavedProgress[]>`
          UPDATE "WatchProgress"
          SET "positionMs" = ${positionMs},
              "lastWatchedAt" = GREATEST((clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3), "lastWatchedAt" + INTERVAL '1 millisecond'),
              "completedAt" = ${completedAt}::timestamp,
              "updatedAt" = GREATEST((clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3), "lastWatchedAt" + INTERVAL '1 millisecond')
          WHERE "profileId" = ${profile.id}::uuid AND "videoId" = ${videoId}::uuid
            AND "lastWatchedAt" = ${input.expectedRevision}::timestamp
          RETURNING "positionMs", "completedAt", "lastWatchedAt"
        `;
      } else if (input.expectedRevision === null) {
        [saved] = await tx.$queryRaw<SavedProgress[]>`
          INSERT INTO "WatchProgress"
            ("id", "profileId", "videoId", "positionMs", "lastWatchedAt", "completedAt", "createdAt", "updatedAt")
          VALUES (${randomUUID()}::uuid, ${profile.id}::uuid, ${videoId}::uuid, ${positionMs},
            (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3), ${completedAt}::timestamp, (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3), (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3))
          ON CONFLICT ("profileId", "videoId") DO NOTHING
          RETURNING "positionMs", "completedAt", "lastWatchedAt"
        `;
      } else {
        // Backward-compatible callers retain unconditional save semantics, but
        // must still invalidate every revision observed by a conditional caller.
        [saved] = await tx.$queryRaw<SavedProgress[]>`
          INSERT INTO "WatchProgress"
            ("id", "profileId", "videoId", "positionMs", "lastWatchedAt", "completedAt", "createdAt", "updatedAt")
          VALUES (${randomUUID()}::uuid, ${profile.id}::uuid, ${videoId}::uuid, ${positionMs},
            (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3), ${completedAt}::timestamp, (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3), (clock_timestamp() AT TIME ZONE 'UTC')::timestamp(3))
          ON CONFLICT ("profileId", "videoId") DO UPDATE
          SET "positionMs" = EXCLUDED."positionMs",
              "lastWatchedAt" = GREATEST(EXCLUDED."lastWatchedAt", "WatchProgress"."lastWatchedAt" + INTERVAL '1 millisecond'),
              "completedAt" = EXCLUDED."completedAt",
              "updatedAt" = GREATEST(EXCLUDED."updatedAt", "WatchProgress"."lastWatchedAt" + INTERVAL '1 millisecond')
          RETURNING "positionMs", "completedAt", "lastWatchedAt"
        `;
      }
      if (!saved)
        throw new WatchError(
          "WATCH_PROGRESS_CONFLICT",
          "Watch progress changed. Read its current revision before another checkpoint.",
          409,
        );

      await tx.watchHistory.upsert({
        where: { profileId_videoId: { profileId: profile.id, videoId } },
        create: {
          profileId: profile.id,
          videoId,
          firstWatchedAt: saved.lastWatchedAt,
          lastWatchedAt: saved.lastWatchedAt,
          viewCount: 1,
        },
        update: { lastWatchedAt: saved.lastWatchedAt },
      });
      return saved;
    });

    return {
      profileId: profile.id,
      videoId,
      positionMs: progress.positionMs,
      completedAt: progress.completedAt,
      lastWatchedAt: progress.lastWatchedAt,
      revision: progress.lastWatchedAt.toISOString(),
      completed,
      policy,
    };
  }

  async getPlayerPolicy() {
    const [saveIntervalSeconds, completionThresholdPercent] = await Promise.all([
      this.settings.get("watchProgressSaveIntervalSeconds"),
      this.settings.get("watchCompletionThresholdPercent"),
    ]);
    return {
      progressSaveIntervalMs: (saveIntervalSeconds as number) * 1000,
      completionThresholdPercent: completionThresholdPercent as number,
    };
  }

  private async resolveProfile(accountId: string, requestedProfileId?: string) {
    const profile = requestedProfileId
      ? await this.database.client.viewerProfile.findFirst({
          where: { id: requestedProfileId, accountId, deletedAt: null },
          select: { id: true, isKids: true },
        })
      : await this.database.client.viewerProfile.findFirst({
          where: { accountId, isDefault: true, deletedAt: null },
          orderBy: { createdAt: "asc" },
          select: { id: true, isKids: true },
        });

    if (!profile) {
      throw new WatchError(
        "VIEWER_PROFILE_NOT_FOUND",
        "This viewer profile is not available for the signed-in account.",
        403,
      );
    }
    return profile;
  }

  private async assertPlayableVideo(
    videoId: string,
    countryCode?: string,
    isKidsProfile?: boolean,
  ): Promise<void> {
    await this.findPlayableVideo(videoId, countryCode, isKidsProfile);
  }

  private async findPlayableVideo(videoId: string, countryCode?: string, isKidsProfile?: boolean) {
    const video = await this.database.client.video.findFirst({
      where: {
        id: videoId,
        status: "PUBLISHED",
        visibility: { in: ["PUBLIC", "UNLISTED"] },
        removedAt: null,
        channel: { status: "ACTIVE", removedAt: null },
      },
      select: {
        id: true,
        durationMs: true,
        mediaAssets: {
          where: {
            kind: "SOURCE_VIDEO",
            status: { in: [...playableStates] },
            removedAt: null,
            mimeType: "video/mp4",
          },
          orderBy: { createdAt: "desc" },
          take: 1,
          select: { durationMs: true },
        },
      },
    });
    if (!video) {
      throw new WatchError("VIDEO_NOT_FOUND", "This AYIN video could not be found.", 404);
    }
    const availability = await this.videoPolicy.decide(video.id, { countryCode, isKidsProfile });
    if (!availability.allowed) {
      throw new WatchError("VIDEO_NOT_FOUND", "This AYIN video could not be found.", 404);
    }
    return video;
  }
}

function playableChapters(value: unknown, durationMs: number | null) {
  if (!Array.isArray(value)) return [];
  const result: Array<{ id: string; title: string; startMs: number }> = [];
  let previousStartMs = -1;
  for (let index = 0; index < value.length; index += 1) {
    const item = value[index];
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const record = item as Record<string, unknown>;
    const title = typeof record.title === "string" ? record.title.trim() : "";
    const startSeconds = record.startSeconds;
    if (
      !title ||
      title.length > 100 ||
      typeof startSeconds !== "number" ||
      !Number.isInteger(startSeconds) ||
      startSeconds < 0
    ) {
      continue;
    }
    const startMs = startSeconds * 1000;
    if (startMs <= previousStartMs) continue;
    if (durationMs && durationMs > 0 && startMs >= durationMs) continue;
    result.push({ id: `chapter-${index}-${startMs}`, title, startMs });
    previousStartMs = startMs;
  }
  return result;
}
