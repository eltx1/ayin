import { Prisma } from "@ayin/db";
import { Inject, Injectable } from "@nestjs/common";

import { DatabaseService } from "../database/database.service.js";
import {
  KIDS_SURFACE_POLICY,
  isKidsDiscoverySourceAllowed,
  kidsSafeHref,
} from "../kids/kids-policy.js";
import { PlatformSettingsService } from "../platform-config/platform-settings.service.js";
import { SeriesCatalogService } from "../series-catalog/series-catalog.service.js";
import {
  availableVideoPolicySql,
  publicPlayableVideoSql,
} from "../video-policy/video-policy-query.js";
import { VideoPolicyService } from "../video-policy/video-policy.service.js";
import { directoryPage } from "../video-policy/catalog-directory-query.js";
import {
  AUTO_HOME_CANDIDATE_LIMIT,
  AUTO_HOME_ROW_LIMIT,
  composeAutomaticHome,
  resolveHomeMode,
  type HomeResponse,
} from "./home-composition.js";
import type { VIDEO_CATEGORIES } from "../creator/video-metadata.validation.js";

/** Browsing order: broad, high-demand topics first. "Other" is never a destination. */
export const BROWSE_CATEGORIES = [
  "ENTERTAINMENT",
  "MUSIC",
  "SPORTS",
  "GAMING",
  "COMEDY",
  "FILM_ANIMATION",
  "NEWS",
  "PODCASTS",
  "EDUCATION",
  "TECHNOLOGY",
  "SCIENCE",
  "FOOD",
  "TRAVEL",
  "LIFESTYLE",
  "HEALTH_FITNESS",
  "BEAUTY_FASHION",
  "KIDS_FAMILY",
  "AUTOS",
  "BUSINESS",
  "HOWTO_DIY",
  "ANIMALS",
  "ARTS_CULTURE",
] as const satisfies ReadonlyArray<(typeof VIDEO_CATEGORIES)[number]>;
export type BrowseCategory = (typeof BROWSE_CATEGORIES)[number];
export type CategorySort = "popular" | "latest";
const categoryPopularityWindowDays = 30;

const playableAssetStates = ["VALIDATED"] as const;
const completedThumbnailAssetStates = ["UPLOADED", "VALIDATED"] as const;
const firstPageSize = 8;
const maxPageSize = 24;

const publicVideoWhere = {
  status: "PUBLISHED",
  visibility: "PUBLIC",
  removedAt: null,
  channel: { status: "ACTIVE", removedAt: null },
  mediaAssets: {
    some: {
      kind: "SOURCE_VIDEO",
      status: { in: [...playableAssetStates] },
      removedAt: null,
      mimeType: "video/mp4",
    },
  },
} satisfies Prisma.VideoWhereInput;

const videoCardSelect = {
  id: true,
  slug: true,
  title: true,
  durationMs: true,
  publishedAt: true,
  channelId: true,
  channel: { select: { handle: true, name: true } },
  mediaAssets: {
    where: {
      kind: "THUMBNAIL",
      status: { in: [...completedThumbnailAssetStates] },
      removedAt: null,
    },
    orderBy: { createdAt: "desc" },
    take: 1,
    select: { r2ObjectKey: true },
  },
} satisfies Prisma.VideoSelect;

type VideoCardRecord = Prisma.VideoGetPayload<{ select: typeof videoCardSelect }>;

export type DiscoveryItemType = "VIDEO" | "CREATOR_TV" | "CHANNEL" | "PLAYLIST" | "SERIES";
export type DiscoveryAvailability = "AVAILABLE" | "EMPTY" | "UNAVAILABLE";

export interface DiscoveryItem {
  id: string;
  type: DiscoveryItemType;
  title: string;
  href: string;
  kicker: string;
  meta: string | null;
  artworkObjectKey: string | null;
  progress?: { positionMs: number; completedAt: string | null };
}

export interface DiscoveryPage {
  items: DiscoveryItem[];
  nextCursor: string | null;
  availability: DiscoveryAvailability;
  emptyMessage: string;
}

export interface DiscoveryContext {
  accountId?: string | undefined;
  profileId?: string | undefined;
  regionCode?: string | undefined;
  regionPersonalizationAllowed?: boolean | undefined;
  availabilityCountryCode?: string | undefined;
  isKidsProfile?: boolean | undefined;
}

export class DiscoveryError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode = 400,
  ) {
    super(message);
    this.name = "DiscoveryError";
  }
}

@Injectable()
export class HomeRowConfigService {
  constructor(@Inject(DatabaseService) private readonly database: DatabaseService) {}

  async hasConfiguredRows() {
    return Boolean(await this.database.client.homeRowConfig.findFirst({ select: { id: true } }));
  }

  async hasEnabledRows() {
    return Boolean(
      await this.database.client.homeRowConfig.findFirst({
        where: { enabled: true },
        select: { id: true },
      }),
    );
  }

  async listEnabled(authenticated: boolean) {
    return this.database.client.homeRowConfig.findMany({
      where: {
        enabled: true,
        audience: { in: authenticated ? ["ALL", "AUTHENTICATED"] : ["ALL", "ANONYMOUS"] },
      },
      orderBy: [{ position: "asc" }, { key: "asc" }],
    });
  }

  async getEnabled(key: string, authenticated: boolean) {
    return this.database.client.homeRowConfig.findFirst({
      where: {
        key,
        enabled: true,
        audience: { in: authenticated ? ["ALL", "AUTHENTICATED"] : ["ALL", "ANONYMOUS"] },
      },
    });
  }

  async listAll() {
    return this.database.client.homeRowConfig.findMany({
      orderBy: [{ position: "asc" }, { key: "asc" }],
      include: { manualItems: { orderBy: { position: "asc" } } },
    });
  }
}

@Injectable()
export class DiscoveryService {
  constructor(
    @Inject(DatabaseService) private readonly database: DatabaseService,
    @Inject(HomeRowConfigService) private readonly rows: HomeRowConfigService,
    @Inject(SeriesCatalogService) private readonly seriesCatalog: SeriesCatalogService,
    @Inject(VideoPolicyService) private readonly videoPolicy: VideoPolicyService,
    @Inject(PlatformSettingsService) private readonly settings: PlatformSettingsService,
  ) {}

  async getHome(context: DiscoveryContext = {}): Promise<HomeResponse> {
    const normalized = await this.normalizeContext(context);
    const choice = await this.settings.get("homeDiscoveryMode");
    const mode = resolveHomeMode(
      choice,
      choice === "AUTO" || choice === "MANAGED" ? false : await this.rows.hasConfiguredRows(),
    );
    if (mode === "AUTO") return this.loadAutomaticHome(normalized);

    const rows = await this.rows.listEnabled(Boolean(normalized.profileId));
    const visibleRows = rows.filter(
      (row) =>
        (!row.regionPersonalizationRequired ||
          (normalized.regionPersonalizationAllowed === true && Boolean(normalized.regionCode))) &&
        (!normalized.isKidsProfile || isKidsDiscoverySourceAllowed(row.source)),
    );

    const loadedRows = await Promise.all(
      visibleRows.map(async (row) => ({
        row,
        page: await this.loadRowPage(row, normalized, 0, Math.min(firstPageSize, row.maxItems)),
      })),
    );
    const enforcedPages = await this.enforcePages(
      loadedRows.map((entry) => entry.page),
      normalized,
    );

    const homeRows = loadedRows.map(({ row }, index) => ({
      key: row.key,
      title: row.title,
      source: row.source,
      maxItems: row.maxItems,
      ...enforcedPages[index]!,
    }));
    const hasEnabledRows = rows.length > 0 || (await this.rows.hasEnabledRows());
    return {
      mode: "MANAGED",
      status: homeRows.some((row) => row.items.length > 0)
        ? "READY"
        : hasEnabledRows
          ? "EMPTY"
          : "DISABLED",
      spotlight: null,
      rows: homeRows,
    };
  }

  async getKidsHome(context: DiscoveryContext = {}) {
    const home = await this.getHome({ ...context, isKidsProfile: true });
    return {
      ...home,
      policy: KIDS_SURFACE_POLICY,
    };
  }

  async getKidsRow(
    key: string,
    context: DiscoveryContext = {},
    cursor?: string,
    requestedLimit?: number,
  ) {
    return this.getRow(key, { ...context, isKidsProfile: true }, cursor, requestedLimit);
  }

  async getRow(
    key: string,
    context: DiscoveryContext = {},
    cursor?: string,
    requestedLimit?: number,
  ) {
    const normalized = await this.normalizeContext(context);
    const row = await this.rows.getEnabled(key, Boolean(normalized.profileId));
    if (!row) {
      throw new DiscoveryError("ROW_NOT_FOUND", "This AYIN discovery row is not available.", 404);
    }
    if (
      row.regionPersonalizationRequired &&
      (!normalized.regionPersonalizationAllowed || !normalized.regionCode)
    ) {
      return {
        key: row.key,
        title: row.title,
        source: row.source,
        maxItems: row.maxItems,
        ...emptyPage(
          "Regional discovery is shown only when an approved location signal exists and personalization is allowed.",
          "UNAVAILABLE",
        ),
      };
    }

    const offset = decodeCursor(cursor);
    const limit = Math.min(
      Math.max(requestedLimit ?? firstPageSize, 1),
      maxPageSize,
      Math.max(row.maxItems - offset, 0),
    );
    if (limit === 0) {
      return {
        key: row.key,
        title: row.title,
        source: row.source,
        maxItems: row.maxItems,
        ...emptyPage("You reached the end of this row."),
      };
    }
    return {
      key: row.key,
      title: row.title,
      source: row.source,
      maxItems: row.maxItems,
      ...(await this.enforcePage(
        await this.loadRowPage(row, normalized, offset, limit),
        normalized,
      )),
    };
  }

  async getMyAyin(
    accountId: string,
    requestedProfileId?: string,
    availabilityCountryCode?: string,
  ) {
    const context = await this.normalizeContext({
      accountId,
      profileId: requestedProfileId,
      availabilityCountryCode,
    });
    if (!context.profileId) {
      throw new DiscoveryError("PROFILE_NOT_FOUND", "A viewer profile is required.", 403);
    }
    const profileId = context.profileId;
    const [continueWatching, myList, watchLater, history, liked, playlists] = await Promise.all([
      this.loadContinueWatching(profileId, 0, firstPageSize, context),
      this.loadMyList(profileId, 0, firstPageSize, context),
      this.loadWatchLater(profileId, 0, firstPageSize, context),
      this.loadHistory(profileId, 0, firstPageSize, context),
      this.loadLiked(profileId, 0, firstPageSize, context),
      this.loadOwnedPlaylists(accountId, 0, firstPageSize),
    ]);

    const [
      allowedContinueWatching,
      allowedMyList,
      allowedWatchLater,
      allowedHistory,
      allowedLiked,
    ] = await this.enforcePages([continueWatching, myList, watchLater, history, liked], context);

    return {
      profileId,
      sections: [
        {
          key: "continue-watching",
          title: "Continue Watching",
          ...allowedContinueWatching!,
        },
        { key: "my-list", title: "My List", ...allowedMyList! },
        {
          key: "watch-later",
          title: "Watch Later",
          ...allowedWatchLater!,
        },
        { key: "history", title: "Watch History", ...allowedHistory! },
        { key: "liked", title: "Liked Content", ...allowedLiked! },
        { key: "playlists", title: "Playlists", ...playlists },
      ],
    };
  }

  async getMyAyinSection(
    accountId: string,
    section: string,
    requestedProfileId?: string,
    cursor?: string,
    requestedLimit?: number,
    availabilityCountryCode?: string,
  ) {
    const context = await this.normalizeContext({
      accountId,
      profileId: requestedProfileId,
      availabilityCountryCode,
    });
    if (!context.profileId) {
      throw new DiscoveryError("PROFILE_NOT_FOUND", "A viewer profile is required.", 403);
    }
    const offset = decodeCursor(cursor);
    const limit = Math.min(Math.max(requestedLimit ?? firstPageSize, 1), maxPageSize);
    switch (section) {
      case "continue-watching":
        return this.enforcePage(
          await this.loadContinueWatching(context.profileId, offset, limit, context),
          context,
        );
      case "watch-later":
        return this.enforcePage(
          await this.loadWatchLater(context.profileId, offset, limit, context),
          context,
        );
      case "history":
        return this.enforcePage(
          await this.loadHistory(context.profileId, offset, limit, context),
          context,
        );
      case "liked":
        return this.enforcePage(
          await this.loadLiked(context.profileId, offset, limit, context),
          context,
        );
      case "playlists":
        return this.loadOwnedPlaylists(accountId, offset, limit);
      case "my-list":
        return this.enforcePage(
          await this.loadMyList(context.profileId, offset, limit, context),
          context,
        );
      default:
        throw new DiscoveryError(
          "SECTION_NOT_FOUND",
          "This My AYIN section is not available.",
          404,
        );
    }
  }

  private async normalizeContext(context: DiscoveryContext): Promise<DiscoveryContext> {
    if (!context.accountId) {
      return {
        regionCode: normalizeRegionCode(context.regionCode),
        regionPersonalizationAllowed: context.regionPersonalizationAllowed === true,
        availabilityCountryCode: context.availabilityCountryCode,
        isKidsProfile: context.isKidsProfile === true,
      };
    }
    const profile = context.profileId
      ? await this.database.client.viewerProfile.findFirst({
          where: { id: context.profileId, accountId: context.accountId, deletedAt: null },
          select: { id: true, isKids: true },
        })
      : await this.database.client.viewerProfile.findFirst({
          where: { accountId: context.accountId, isDefault: true, deletedAt: null },
          orderBy: { createdAt: "asc" },
          select: { id: true, isKids: true },
        });
    if (!profile) {
      throw new DiscoveryError(
        "PROFILE_NOT_FOUND",
        "This viewer profile is not available for the signed-in account.",
        403,
      );
    }
    return {
      accountId: context.accountId,
      profileId: profile.id,
      regionCode: normalizeRegionCode(context.regionCode),
      regionPersonalizationAllowed: context.regionPersonalizationAllowed === true,
      availabilityCountryCode: context.availabilityCountryCode,
      isKidsProfile: profile.isKids,
    };
  }

  private async enforcePage(
    page: DiscoveryPage,
    context: DiscoveryContext,
  ): Promise<DiscoveryPage> {
    return (await this.enforcePages([page], context))[0]!;
  }

  private async enforcePages(
    pages: readonly DiscoveryPage[],
    context: DiscoveryContext,
  ): Promise<DiscoveryPage[]> {
    const videoIds = [
      ...new Set(
        pages.flatMap((page) =>
          page.items.filter((item) => item.type === "VIDEO").map((item) => item.id),
        ),
      ),
    ];
    if (!videoIds.length) return [...pages];
    const allowed = await this.videoPolicy.filterAvailableVideoIds(videoIds, {
      countryCode: context.availabilityCountryCode,
      isKidsProfile: context.isKidsProfile,
    });
    return pages.map((page) => {
      const items = page.items
        .filter((item) => item.type !== "VIDEO" || allowed.has(item.id))
        .map((item) =>
          context.isKidsProfile && item.type === "VIDEO"
            ? { ...item, href: kidsSafeHref(item.href) }
            : item,
        );
      return {
        ...page,
        items,
        availability:
          page.availability === "UNAVAILABLE"
            ? "UNAVAILABLE"
            : items.length
              ? "AVAILABLE"
              : "EMPTY",
      };
    });
  }

  private async loadAutomaticHome(context: DiscoveryContext): Promise<HomeResponse> {
    // Publication, validated media, territory, expiry, overrides and Kids policy
    // all constrain the pool BEFORE its bound. Blocked uploads cannot crowd out
    // older eligible titles, and a GET never creates or re-enables configuration.
    const [candidates, continueWatching] = await Promise.all([
      this.database.client.$queryRaw<Array<{ id: string }>>(Prisma.sql`
        SELECT v.id FROM "Video" v
        WHERE ${eligibleVideoSql(context)}
        ORDER BY v."publishedAt" DESC NULLS LAST, v.id DESC
        LIMIT ${AUTO_HOME_CANDIDATE_LIMIT}
      `),
      context.profileId && !context.isKidsProfile
        ? this.loadContinueWatching(context.profileId, 0, AUTO_HOME_ROW_LIMIT, context)
        : Promise.resolve(emptyPage("No unfinished videos are available.")),
    ]);
    const records = candidates.length
      ? await this.database.client.video.findMany({
          where: {
            AND: [publicVideoWhere, { id: { in: candidates.map((candidate) => candidate.id) } }],
          },
          select: { ...videoCardSelect, description: true, contentType: true, videoForm: true },
        })
      : [];
    const byId = new Map(records.map((record) => [record.id, record]));
    const ordered = candidates.flatMap(({ id }) => {
      const video = byId.get(id);
      return video ? [video] : [];
    });
    // Recheck in one batch at the serving boundary, including progress entries.
    // This also supplies the existing safe Kids watch links before composition.
    const [eligiblePage, resumePage] = await this.enforcePages(
      [
        {
          items: ordered.map((video) => toVideoItem(video, "Recently added")),
          nextCursor: null,
          availability: ordered.length ? "AVAILABLE" : "EMPTY",
          emptyMessage: "No eligible videos are available right now.",
        },
        continueWatching,
      ],
      context,
    );
    const allowedItems = new Map(eligiblePage!.items.map((item) => [item.id, item]));
    return composeAutomaticHome(
      ordered.flatMap((video) => {
        const item = allowedItems.get(video.id);
        return item
          ? [
              {
                item,
                creatorId: video.channelId,
                contentType: video.contentType,
                videoForm: video.videoForm,
                description: video.description,
                durationMs: video.durationMs,
                channelName: video.channel.name,
              },
            ]
          : [];
      }),
      resumePage!.items,
      { isKidsProfile: context.isKidsProfile === true },
    );
  }

  private async loadRowPage(
    row: { id: string; source: string; maxItems: number },
    context: DiscoveryContext,
    offset: number,
    limit: number,
  ): Promise<DiscoveryPage> {
    const page = await this.loadSourcePage(row, context, offset, limit);
    return {
      ...page,
      nextCursor:
        page.nextCursor && decodeCursor(page.nextCursor) < row.maxItems ? page.nextCursor : null,
    };
  }

  private async loadSourcePage(
    row: { id: string; source: string; maxItems: number },
    context: DiscoveryContext,
    offset: number,
    limit: number,
  ): Promise<DiscoveryPage> {
    if (context.isKidsProfile && !isKidsDiscoverySourceAllowed(row.source)) {
      return emptyPage("This discovery source is disabled in Kids contexts.", "UNAVAILABLE");
    }
    switch (row.source) {
      case "CONTINUE_WATCHING":
        return context.profileId
          ? this.loadContinueWatching(context.profileId, offset, limit, context)
          : emptyPage("Sign in to continue watching across AYIN.", "UNAVAILABLE");
      case "TRENDING_WORLDWIDE":
        return this.loadRankedVideos(daysAgo(7), offset, limit, "Trending Worldwide", context);
      case "POPULAR_NOW":
        return this.loadRankedVideos(hoursAgo(24), offset, limit, "Popular Now", context);
      case "NEW_ON_AYIN":
        return this.loadRecentVideos(context, offset, limit, daysAgo(30), "New on AYIN");
      case "BECAUSE_YOU_WATCHED":
        return context.profileId
          ? this.loadBecauseYouWatched(context.profileId, offset, limit, context)
          : emptyPage("Sign in and watch something to unlock this row.", "UNAVAILABLE");
      case "POPULAR_REGION":
        return this.loadRankedVideos(
          hoursAgo(24),
          offset,
          limit,
          "Popular in your region",
          context,
        );
      case "MOVIES":
        return this.loadRecentVideos(context, offset, limit, undefined, "Movies", "MOVIE");
      case "SERIES":
        return this.loadSeries(context, offset, limit);
      case "CREATOR_TV":
        return this.loadCreatorTv(offset, limit);
      case "CREATORS_YOU_FOLLOW":
        return context.profileId
          ? this.loadCreatorsYouFollow(context.profileId, offset, limit)
          : emptyPage("Sign in to see creators you follow.", "UNAVAILABLE");
      case "RECENTLY_ADDED":
        return this.loadRecentVideos(context, offset, limit, undefined, "Recently Added");
      case "EDITOR_PICKS":
        return this.loadManualItems(row.id, offset, limit, context);
      default:
        return emptyPage("This discovery source is not available yet.", "UNAVAILABLE");
    }
  }

  private async loadSeries(
    context: DiscoveryContext,
    offset: number,
    limit: number,
  ): Promise<DiscoveryPage> {
    const records = await this.seriesCatalog.listPublic(
      Math.min(offset + limit + 1, 100),
      undefined,
      context.availabilityCountryCode,
    );
    const items: DiscoveryItem[] = records.slice(offset).map((series) => ({
      id: series.id,
      type: "SERIES",
      title: series.title,
      href: `/series/${series.slug}`,
      kicker: "Series",
      meta: `${series.episodeCount} episodes`,
      artworkObjectKey:
        series.artwork.find((item) => item.type === "POSTER")?.objectKey ??
        series.artwork.find((item) => item.type === "BACKDROP")?.objectKey ??
        null,
    }));
    return paged(items, offset, limit, "Published AYIN series will appear here.");
  }

  private async loadRecentVideos(
    context: DiscoveryContext,
    offset: number,
    limit: number,
    publishedAfter: Date | undefined,
    kicker: string,
    contentType?: "MOVIE",
    extraFilter: Prisma.Sql = Prisma.sql`TRUE`,
  ): Promise<DiscoveryPage> {
    // Policy tables deliberately have no ORM relation. Select only one bounded
    // page of eligible IDs in PostgreSQL, then hydrate cards in one batch.
    const candidates = await this.database.client.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT v.id FROM "Video" v
      WHERE ${publicPlayableVideoSql()} AND ${extraFilter}
        AND ${publishedAfter ? Prisma.sql`v."publishedAt" >= ${publishedAfter}` : Prisma.sql`TRUE`}
        AND ${contentType ? Prisma.sql`v."contentType" = ${contentType}::"VideoContentType"` : Prisma.sql`TRUE`}
        AND ${availableVideoPolicySql(Prisma.sql`v.id`, { countryCode: context.availabilityCountryCode, isKidsProfile: context.isKidsProfile })}
      ORDER BY v."publishedAt" DESC, v.id DESC
      LIMIT ${limit + 1} OFFSET ${offset}
    `);
    if (!candidates.length) return emptyPage("Nothing is available in this row yet.");
    const records = await this.database.client.video.findMany({
      where: {
        AND: [publicVideoWhere, { id: { in: candidates.map((candidate) => candidate.id) } }],
      },
      select: videoCardSelect,
    });
    const byId = new Map(records.map((record) => [record.id, record]));
    return paged(
      candidates.flatMap(({ id }) => {
        const video = byId.get(id);
        return video ? [toVideoItem(video, kicker)] : [];
      }),
      offset,
      limit,
    );
  }

  private async loadRankedVideos(
    since: Date,
    offset: number,
    limit: number,
    kicker: string,
    context: DiscoveryContext,
  ): Promise<DiscoveryPage> {
    const ranked = await this.database.client.$queryRaw<Array<{ videoId: string }>>(Prisma.sql`
      SELECT h."videoId" FROM "WatchHistory" h JOIN "Video" v ON v.id = h."videoId"
      WHERE h."lastWatchedAt" >= ${since} AND ${eligibleVideoSql(context)}
      GROUP BY h."videoId" ORDER BY SUM(h."viewCount") DESC, h."videoId" ASC
      LIMIT ${limit + 1} OFFSET ${offset}
    `);
    const ids = ranked.map((entry) => entry.videoId);
    if (ids.length === 0) {
      return emptyPage("Not enough real viewing activity exists for this ranking yet.");
    }
    const videos = await this.database.client.video.findMany({
      where: { AND: [publicVideoWhere, { id: { in: ids } }] },
      select: videoCardSelect,
    });
    const byId = new Map(videos.map((video) => [video.id, video]));
    const ordered = ranked
      .map((entry) => byId.get(entry.videoId))
      .filter((video): video is VideoCardRecord => Boolean(video))
      .map((video) => toVideoItem(video, kicker));
    return paged(ordered, offset, limit);
  }

  private async activityCandidates(
    source: "continue-watching" | "history" | "watch-later" | "my-list" | "liked",
    profileId: string,
    offset: number,
    limit: number,
    context: DiscoveryContext,
  ) {
    const table = {
      "continue-watching": Prisma.sql`"WatchProgress"`,
      history: Prisma.sql`"WatchHistory"`,
      "watch-later": Prisma.sql`"WatchLaterItem"`,
      "my-list": Prisma.sql`"MyListItem"`,
      liked: Prisma.sql`"Reaction"`,
    }[source];
    const time =
      source === "history" || source === "continue-watching"
        ? Prisma.sql`a."lastWatchedAt"`
        : Prisma.sql`a."createdAt"`;
    const filter =
      source === "continue-watching"
        ? Prisma.sql`a."completedAt" IS NULL AND a."positionMs" > 0`
        : source === "liked"
          ? Prisma.sql`a.type = 'LIKE'`
          : Prisma.sql`TRUE`;
    const rows = await this.database.client.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      SELECT a.id FROM ${table} a JOIN "Video" v ON v.id = a."videoId"
      WHERE a."profileId" = ${profileId}::uuid AND ${filter} AND ${eligibleVideoSql(context)}
      ORDER BY ${time} DESC, a.id DESC LIMIT ${limit + 1} OFFSET ${offset}
    `);
    return rows.map((row) => row.id);
  }

  private async loadContinueWatching(
    profileId: string,
    offset: number,
    limit: number,
    context: DiscoveryContext,
  ): Promise<DiscoveryPage> {
    const ids = await this.activityCandidates(
      "continue-watching",
      profileId,
      offset,
      limit,
      context,
    );
    const records = await this.database.client.watchProgress.findMany({
      where: {
        profileId,
        id: { in: ids },
        completedAt: null,
        positionMs: { gt: 0 },
        video: publicVideoWhere,
      },
      orderBy: [{ lastWatchedAt: "desc" }, { id: "desc" }],
      select: {
        positionMs: true,
        completedAt: true,
        video: { select: videoCardSelect },
      },
    });
    const contexts = await this.seriesCatalog.getPublicContextsForVideos(
      records.map((record) => record.video.id),
      context.availabilityCountryCode,
    );
    return paged(
      records.map((record) => {
        const context = contexts.get(record.video.id);
        return {
          ...toVideoItem(
            record.video,
            context
              ? `${context.series.title} · S${context.season.seasonNumber} E${context.episode.episodeNumber}`
              : "Continue Watching",
          ),
          ...(context ? { meta: context.episode.title, seriesContext: context } : {}),
          progress: {
            positionMs: record.positionMs,
            completedAt: record.completedAt?.toISOString() ?? null,
          },
        };
      }),
      offset,
      limit,
      "Start watching a video and it will appear here.",
    );
  }

  private async loadBecauseYouWatched(
    profileId: string,
    offset: number,
    limit: number,
    context: DiscoveryContext,
  ): Promise<DiscoveryPage> {
    const ids = await this.activityCandidates("history", profileId, 0, 0, context);
    const recent = await this.database.client.watchHistory.findFirst({
      where: { id: { in: ids }, profileId, video: publicVideoWhere },
      select: { videoId: true, video: { select: { channelId: true, title: true } } },
    });
    if (!recent)
      return emptyPage("Watch something first and AYIN will build this row from real activity.");
    return this.loadRecentVideos(
      context,
      offset,
      limit,
      undefined,
      `Because you watched ${recent.video.title}`,
      undefined,
      Prisma.sql`v."channelId" = ${recent.video.channelId}::uuid AND v.id <> ${recent.videoId}::uuid`,
    );
  }

  /**
   * Lists only categories that currently hold at least one eligible video for
   * this viewer. One indexed LATERAL probe per category keeps this bounded no
   * matter how large the catalogue grows; no counts are computed.
   */
  async getCategories(context: DiscoveryContext = {}) {
    const normalized = await this.normalizeContext(context);
    const keys = Prisma.join(BROWSE_CATEGORIES.map((key) => Prisma.sql`${key}`));
    const covers = await this.database.client.$queryRaw<
      Array<{ category: string; id: string }>
    >(Prisma.sql`
      SELECT c.category::text AS category, x.id
      FROM unnest(ARRAY[${keys}]::"VideoCategory"[]) AS c(category)
      CROSS JOIN LATERAL (
        -- Prefer artwork among a bounded window of the newest videos.
        SELECT recent.id FROM (
          SELECT v.id, v."publishedAt" FROM "VideoCreatorMetadata" md
          JOIN "Video" v ON v.id = md."videoId"
          WHERE md.category = c.category AND ${eligibleVideoSql(normalized)}
          ORDER BY v."publishedAt" DESC NULLS LAST, v.id DESC
          LIMIT 24
        ) recent
        ORDER BY EXISTS (
          SELECT 1 FROM "MediaAsset" t WHERE t."videoId" = recent.id AND t.kind = 'THUMBNAIL'
            AND t.status IN ('UPLOADED', 'VALIDATED') AND t."removedAt" IS NULL
        ) DESC, recent."publishedAt" DESC NULLS LAST, recent.id DESC
        LIMIT 1
      ) x
    `);
    if (!covers.length) return { categories: [] };
    const allowed = await this.videoPolicy.filterAvailableVideoIds(
      covers.map((cover) => cover.id),
      { countryCode: normalized.availabilityCountryCode, isKidsProfile: normalized.isKidsProfile },
    );
    const visible = covers.filter((cover) => allowed.has(cover.id));
    const videos = await this.database.client.video.findMany({
      where: { AND: [publicVideoWhere, { id: { in: visible.map((cover) => cover.id) } }] },
      select: videoCardSelect,
    });
    const byId = new Map(videos.map((video) => [video.id, video]));
    const byCategory = new Map(visible.map((cover) => [cover.category, cover.id]));
    return {
      categories: BROWSE_CATEGORIES.flatMap((key) => {
        const id = byCategory.get(key);
        const video = id ? byId.get(id) : undefined;
        return video ? [{ key, artworkObjectKey: video.mediaAssets[0]?.r2ObjectKey ?? null }] : [];
      }),
    };
  }

  async getCategoryPage(
    category: BrowseCategory,
    sort: CategorySort,
    context: DiscoveryContext = {},
    cursor?: string,
    requestedLimit?: number,
  ) {
    const normalized = await this.normalizeContext(context);
    const offset = decodeCursor(cursor);
    const limit = Math.min(Math.max(requestedLimit ?? maxPageSize, 1), maxPageSize);
    const kicker = "Category";
    const page =
      sort === "latest"
        ? await this.loadRecentVideos(
            normalized,
            offset,
            limit,
            undefined,
            kicker,
            undefined,
            Prisma.sql`EXISTS (SELECT 1 FROM "VideoCreatorMetadata" md WHERE md."videoId" = v.id AND md.category = ${category}::"VideoCategory")`,
          )
        : await this.loadPopularCategoryVideos(category, normalized, offset, limit, kicker);
    return {
      category,
      sort,
      ...(await this.enforcePage(
        page.items.length ? page : emptyPage("No videos have been published in this category yet."),
        normalized,
      )),
    };
  }

  private async loadPopularCategoryVideos(
    category: BrowseCategory,
    context: DiscoveryContext,
    offset: number,
    limit: number,
    kicker: string,
  ): Promise<DiscoveryPage> {
    // Recent real views rank first; unseen videos still fill the feed by
    // recency so a young category is never empty.
    const since = daysAgo(categoryPopularityWindowDays);
    const ranked = await this.database.client.$queryRaw<Array<{ id: string }>>(Prisma.sql`
      WITH views AS (
        SELECT h."videoId", SUM(h."viewCount") AS total
        FROM "WatchHistory" h
        JOIN "VideoCreatorMetadata" hm ON hm."videoId" = h."videoId"
        WHERE h."lastWatchedAt" >= ${since} AND hm.category = ${category}::"VideoCategory"
        GROUP BY h."videoId"
      )
      SELECT v.id FROM "VideoCreatorMetadata" md
      JOIN "Video" v ON v.id = md."videoId"
      LEFT JOIN views ON views."videoId" = v.id
      WHERE md.category = ${category}::"VideoCategory" AND ${eligibleVideoSql(context)}
      ORDER BY COALESCE(views.total, 0) DESC, v."publishedAt" DESC NULLS LAST, v.id DESC
      LIMIT ${limit + 1} OFFSET ${offset}
    `);
    if (!ranked.length) return emptyPage("No videos have been published in this category yet.");
    const videos = await this.database.client.video.findMany({
      where: { AND: [publicVideoWhere, { id: { in: ranked.map((entry) => entry.id) } }] },
      select: videoCardSelect,
    });
    const byId = new Map(videos.map((video) => [video.id, video]));
    return paged(
      ranked.flatMap(({ id }) => {
        const video = byId.get(id);
        return video ? [toVideoItem(video, kicker)] : [];
      }),
      offset,
      limit,
    );
  }

  async getCreatorDirectory(kind: "creators" | "tv", limit: number, cursor?: string) {
    if (kind === "creators") {
      const channels = await this.database.client.channel.findMany({
        where: { status: "ACTIVE", removedAt: null, ...(cursor ? { id: { gt: cursor } } : {}) },
        orderBy: { id: "asc" },
        take: limit + 1,
        select: { id: true, handle: true, name: true },
      });
      const page = directoryPage(channels, limit);
      return {
        ...page,
        items: page.items.map((channel) => ({
          id: channel.id,
          type: "CHANNEL" as const,
          title: channel.name,
          href: `/c/${encodeURIComponent(channel.handle)}`,
          kicker: "Creator",
          meta: `@${channel.handle}`,
          artworkObjectKey: null,
        })),
      };
    }
    // Public channel TV routes resolve the primary TV only. Never list a secondary
    // output under a primary route or label ACTIVE configuration as live playback.
    const channels = await this.database.client.$queryRaw<
      Array<{ id: string; handle: string; name: string; tvName: string }>
    >(Prisma.sql`
      SELECT c.id, c.handle, c.name, tv.name AS "tvName"
      FROM "Channel" c JOIN "CreatorTvChannel" tv ON tv.id = c."primaryTvChannelId" AND tv."channelId" = c.id
      WHERE c.status = 'ACTIVE' AND c."removedAt" IS NULL
        AND tv.status = 'ACTIVE' AND tv."disabledAt" IS NULL
        AND ${cursor ? Prisma.sql`c.id > ${cursor}::uuid` : Prisma.sql`TRUE`}
      ORDER BY c.id ASC LIMIT ${limit + 1}
    `);
    const page = directoryPage(channels, limit);
    return {
      ...page,
      items: page.items.map((channel) => ({
        id: channel.id,
        type: "CREATOR_TV" as const,
        title: channel.tvName,
        href: `/c/${encodeURIComponent(channel.handle)}/tv`,
        kicker: "Creator TV",
        meta: channel.name,
        artworkObjectKey: null,
      })),
    };
  }

  private async loadCreatorTv(offset: number, limit: number): Promise<DiscoveryPage> {
    const records = await this.database.client.creatorTvChannel.findMany({
      where: {
        status: "ACTIVE",
        disabledAt: null,
        channel: { status: "ACTIVE", removedAt: null },
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: offset,
      take: limit + 1,
      select: {
        id: true,
        name: true,
        slug: true,
        channel: { select: { handle: true, name: true } },
      },
    });
    return paged(
      records.map((tv) => ({
        id: tv.id,
        type: "CREATOR_TV" as const,
        title: tv.name,
        href: `/c/${tv.channel.handle}/tv`,
        kicker: "Creator TV",
        meta: tv.channel.name,
        artworkObjectKey: null,
      })),
      offset,
      limit,
      "Creator TV channels will appear here as creators join AYIN.",
    );
  }

  private async loadCreatorsYouFollow(
    profileId: string,
    offset: number,
    limit: number,
  ): Promise<DiscoveryPage> {
    const records = await this.database.client.subscription.findMany({
      where: { profileId, channel: { status: "ACTIVE", removedAt: null } },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: offset,
      take: limit + 1,
      select: { channel: { select: { id: true, handle: true, name: true } } },
    });
    return paged(
      records.map(({ channel }) => ({
        id: channel.id,
        type: "CHANNEL" as const,
        title: channel.name,
        href: `/c/${channel.handle}`,
        kicker: "Creator",
        meta: `@${channel.handle}`,
        artworkObjectKey: null,
      })),
      offset,
      limit,
      "Creators you follow will appear here when subscriptions are available in the consumer UI.",
    );
  }

  private async loadWatchLater(
    profileId: string,
    offset: number,
    limit: number,
    context: DiscoveryContext,
  ): Promise<DiscoveryPage> {
    const ids = await this.activityCandidates("watch-later", profileId, offset, limit, context);
    const records = await this.database.client.watchLaterItem.findMany({
      where: { id: { in: ids }, profileId, video: publicVideoWhere },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { video: { select: videoCardSelect } },
    });
    return paged(
      records.map(({ video }) => toVideoItem(video, "Watch Later")),
      offset,
      limit,
      "Your Watch Later list is empty.",
    );
  }

  private async loadMyList(
    profileId: string,
    offset: number,
    limit: number,
    context: DiscoveryContext,
  ): Promise<DiscoveryPage> {
    const ids = await this.activityCandidates("my-list", profileId, offset, limit, context);
    const records = await this.database.client.myListItem.findMany({
      where: { id: { in: ids }, profileId, video: publicVideoWhere },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { video: { select: videoCardSelect } },
    });
    return paged(
      records.map(({ video }) => toVideoItem(video, "My List")),
      offset,
      limit,
      "My List is empty.",
    );
  }

  private async loadHistory(
    profileId: string,
    offset: number,
    limit: number,
    context: DiscoveryContext,
  ): Promise<DiscoveryPage> {
    const ids = await this.activityCandidates("history", profileId, offset, limit, context);
    const records = await this.database.client.watchHistory.findMany({
      where: { id: { in: ids }, profileId, video: publicVideoWhere },
      orderBy: [{ lastWatchedAt: "desc" }, { id: "desc" }],
      select: { video: { select: videoCardSelect } },
    });
    return paged(
      records.map(({ video }) => toVideoItem(video, "Watch History")),
      offset,
      limit,
      "Videos you watch will appear in your history.",
    );
  }

  private async loadLiked(
    profileId: string,
    offset: number,
    limit: number,
    context: DiscoveryContext,
  ): Promise<DiscoveryPage> {
    const ids = await this.activityCandidates("liked", profileId, offset, limit, context);
    const records = await this.database.client.reaction.findMany({
      where: {
        id: { in: ids },
        profileId,
        type: "LIKE",
        videoId: { not: null },
        video: publicVideoWhere,
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: { video: { select: videoCardSelect } },
    });
    const items = records.flatMap((record) =>
      record.video ? [toVideoItem(record.video, "Liked")] : [],
    );
    return paged(items, offset, limit, "Videos you like will appear here.");
  }

  private async loadOwnedPlaylists(
    accountId: string,
    offset: number,
    limit: number,
  ): Promise<DiscoveryPage> {
    const records = await this.database.client.playlist.findMany({
      where: {
        deletedAt: null,
        channel: { members: { some: { accountId } } },
      },
      orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
      skip: offset,
      take: limit + 1,
      select: {
        id: true,
        name: true,
        slug: true,
        visibility: true,
        channel: { select: { handle: true, name: true } },
      },
    });
    return paged(
      records.map((playlist) => ({
        id: playlist.id,
        type: "PLAYLIST" as const,
        title: playlist.name,
        href:
          playlist.visibility === "PUBLIC"
            ? `/c/${playlist.channel.handle}/playlists/${playlist.slug}`
            : `/channel/playlists/${playlist.id}`,
        kicker: "Playlist",
        meta: `${playlist.channel.name} · ${playlist.visibility.toLowerCase()}`,
        artworkObjectKey: null,
      })),
      offset,
      limit,
      "Your creator playlists will appear here.",
    );
  }

  private async loadManualItems(
    rowId: string,
    offset: number,
    limit: number,
    context: DiscoveryContext,
  ): Promise<DiscoveryPage> {
    const manual = await this.database.client.$queryRaw<
      Array<{
        entityType: "VIDEO" | "CREATOR_TV" | "CHANNEL" | "PLAYLIST";
        entityId: string;
      }>
    >(Prisma.sql`
      SELECT pick."entityType", pick."entityId" FROM "HomeRowManualItem" pick
      WHERE pick."rowId" = ${rowId}::uuid AND (
        (pick."entityType" = 'VIDEO' AND EXISTS (
          SELECT 1 FROM "Video" v WHERE v.id = pick."entityId" AND ${eligibleVideoSql(context)}
        )) OR (pick."entityType" = 'CHANNEL' AND EXISTS (
          SELECT 1 FROM "Channel" c WHERE c.id = pick."entityId" AND c.status = 'ACTIVE' AND c."removedAt" IS NULL
        )) OR (pick."entityType" = 'CREATOR_TV' AND EXISTS (
          SELECT 1 FROM "CreatorTvChannel" tv JOIN "Channel" c ON c.id = tv."channelId"
          WHERE tv.id = pick."entityId" AND tv.status = 'ACTIVE' AND tv."disabledAt" IS NULL
            AND c.status = 'ACTIVE' AND c."removedAt" IS NULL
        )) OR (pick."entityType" = 'PLAYLIST' AND EXISTS (
          SELECT 1 FROM "Playlist" p JOIN "Channel" c ON c.id = p."channelId"
          WHERE p.id = pick."entityId" AND p.visibility = 'PUBLIC' AND p."deletedAt" IS NULL
            AND c.status = 'ACTIVE' AND c."removedAt" IS NULL
        ))
      ) ORDER BY pick.position ASC, pick.id ASC LIMIT ${limit + 1} OFFSET ${offset}
    `);
    if (manual.length === 0) {
      return emptyPage("No editor picks have been selected yet.");
    }

    const visible = manual.slice(0, limit + 1);
    const videoIds = visible
      .filter((item) => item.entityType === "VIDEO")
      .map((item) => item.entityId);
    const tvIds = visible
      .filter((item) => item.entityType === "CREATOR_TV")
      .map((item) => item.entityId);
    const channelIds = visible
      .filter((item) => item.entityType === "CHANNEL")
      .map((item) => item.entityId);
    const playlistIds = visible
      .filter((item) => item.entityType === "PLAYLIST")
      .map((item) => item.entityId);

    const [videos, tvs, channels, playlists] = await Promise.all([
      videoIds.length
        ? this.database.client.video.findMany({
            where: { AND: [publicVideoWhere, { id: { in: videoIds } }] },
            select: videoCardSelect,
          })
        : [],
      tvIds.length
        ? this.database.client.creatorTvChannel.findMany({
            where: {
              id: { in: tvIds },
              status: "ACTIVE",
              disabledAt: null,
              channel: { status: "ACTIVE", removedAt: null },
            },
            select: {
              id: true,
              name: true,
              channel: { select: { handle: true, name: true } },
            },
          })
        : [],
      channelIds.length
        ? this.database.client.channel.findMany({
            where: { id: { in: channelIds }, status: "ACTIVE", removedAt: null },
            select: { id: true, handle: true, name: true },
          })
        : [],
      playlistIds.length
        ? this.database.client.playlist.findMany({
            where: {
              id: { in: playlistIds },
              deletedAt: null,
              visibility: "PUBLIC",
              channel: { status: "ACTIVE", removedAt: null },
            },
            select: {
              id: true,
              slug: true,
              name: true,
              channel: { select: { handle: true, name: true } },
            },
          })
        : [],
    ]);

    const mapped = new Map<string, DiscoveryItem>();
    for (const video of videos) mapped.set(`VIDEO:${video.id}`, toVideoItem(video, "Editor Pick"));
    for (const tv of tvs) {
      mapped.set(`CREATOR_TV:${tv.id}`, {
        id: tv.id,
        type: "CREATOR_TV",
        title: tv.name,
        href: `/c/${tv.channel.handle}/tv`,
        kicker: "Editor Pick · Creator TV",
        meta: tv.channel.name,
        artworkObjectKey: null,
      });
    }
    for (const channel of channels) {
      mapped.set(`CHANNEL:${channel.id}`, {
        id: channel.id,
        type: "CHANNEL",
        title: channel.name,
        href: `/c/${channel.handle}`,
        kicker: "Editor Pick · Creator",
        meta: `@${channel.handle}`,
        artworkObjectKey: null,
      });
    }
    for (const playlist of playlists) {
      mapped.set(`PLAYLIST:${playlist.id}`, {
        id: playlist.id,
        type: "PLAYLIST",
        title: playlist.name,
        href: `/c/${playlist.channel.handle}/playlists/${playlist.slug}`,
        kicker: "Editor Pick · Playlist",
        meta: playlist.channel.name,
        artworkObjectKey: null,
      });
    }
    const items = visible.flatMap((entry) => {
      const item = mapped.get(`${entry.entityType}:${entry.entityId}`);
      return item ? [item] : [];
    });
    return paged(items, offset, limit, "No eligible editor picks are available right now.");
  }
}

function eligibleVideoSql(context: DiscoveryContext) {
  return Prisma.sql`(${publicPlayableVideoSql()}) AND (${availableVideoPolicySql(Prisma.sql`v.id`, {
    countryCode: context.availabilityCountryCode,
    isKidsProfile: context.isKidsProfile,
  })})`;
}

function toVideoItem(video: VideoCardRecord, kicker: string): DiscoveryItem {
  return {
    id: video.id,
    type: "VIDEO",
    title: video.title,
    href: `/watch/${video.slug}`,
    kicker,
    meta:
      [video.channel.name, formatDuration(video.durationMs)].filter(Boolean).join(" · ") || null,
    artworkObjectKey: video.mediaAssets[0]?.r2ObjectKey ?? null,
  };
}

function formatDuration(durationMs: number | null): string | null {
  if (!durationMs || durationMs <= 0) return null;
  const totalSeconds = Math.floor(durationMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}

function paged(
  input: DiscoveryItem[],
  offset: number,
  limit: number,
  emptyMessage = "Nothing is available in this row yet.",
): DiscoveryPage {
  const hasMore = input.length > limit;
  const items = input.slice(0, limit);
  return {
    items,
    nextCursor: hasMore ? encodeCursor(offset + items.length) : null,
    availability: items.length > 0 ? "AVAILABLE" : "EMPTY",
    emptyMessage,
  };
}

function emptyPage(
  emptyMessage: string,
  availability: DiscoveryAvailability = "EMPTY",
): DiscoveryPage {
  return { items: [], nextCursor: null, availability, emptyMessage };
}

function encodeCursor(offset: number): string {
  return Buffer.from(String(offset), "utf8").toString("base64url");
}

function decodeCursor(cursor?: string): number {
  if (!cursor) return 0;
  try {
    const value = Number.parseInt(Buffer.from(cursor, "base64url").toString("utf8"), 10);
    if (!Number.isSafeInteger(value) || value < 0 || value > 10_000) throw new Error();
    return value;
  } catch {
    throw new DiscoveryError("INVALID_CURSOR", "This discovery cursor is invalid.");
  }
}

function normalizeRegionCode(region?: string): string | undefined {
  if (!region) return undefined;
  const normalized = region.trim().toUpperCase();
  return /^[A-Z0-9-]{2,12}$/.test(normalized) ? normalized : undefined;
}

function daysAgo(days: number): Date {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000);
}

function hoursAgo(hours: number): Date {
  return new Date(Date.now() - hours * 60 * 60 * 1000);
}
