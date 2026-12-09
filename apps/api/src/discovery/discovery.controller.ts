import {
  Controller,
  Get,
  Header,
  Headers,
  HttpException,
  Inject,
  Param,
  Query,
  Req,
  UseGuards,
} from "@nestjs/common";
import { z } from "zod";

import { AuthGuard, type AuthenticatedRequest } from "../auth/auth.guard.js";
import { TrustedRegionService, type HeaderBag } from "../video-policy/trusted-region.service.js";
import {
  BROWSE_CATEGORIES,
  DiscoveryError,
  DiscoveryService,
  type BrowseCategory,
  type DiscoveryContext,
} from "./discovery.service.js";
import { homeStatusAfterRows } from "./home-composition.js";
import { RegionalDiscoveryService } from "./regional-discovery.service.js";
import { TrendingService } from "./trending.service.js";
import { parseDirectoryQuery } from "../video-policy/catalog-directory-query.js";

const listQuerySchema = z
  .object({
    profileId: z.string().uuid().optional(),
    cursor: z.string().max(100).optional(),
    limit: z.coerce.number().int().min(1).max(24).optional(),
  })
  .strict();

const categoryQuerySchema = listQuerySchema.extend({
  sort: z.enum(["popular", "latest"]).optional(),
});

@Controller("public/discovery")
export class PublicDiscoveryController {
  constructor(
    @Inject(DiscoveryService) private readonly discovery: DiscoveryService,
    @Inject(RegionalDiscoveryService) private readonly regionalDiscovery: RegionalDiscoveryService,
    @Inject(TrendingService) private readonly trending: TrendingService,
    @Inject(TrustedRegionService) private readonly trustedRegion: TrustedRegionService,
  ) {}

  @Get("creators")
  @Header("Cache-Control", "private, no-store")
  async creators(@Query() query: unknown) {
    const { limit, cursor } = parseDirectoryQuery(query);
    return this.discovery.getCreatorDirectory("creators", limit, cursor);
  }

  @Get("tv")
  @Header("Cache-Control", "private, no-store")
  async tv(@Query() query: unknown) {
    const { limit, cursor } = parseDirectoryQuery(query);
    return this.discovery.getCreatorDirectory("tv", limit, cursor);
  }

  @Get("home")
  @Header("Cache-Control", "private, no-store")
  @Header("Pragma", "no-cache")
  async home(
    @Headers("x-ayin-region-personalization") regionalPermission: string | undefined,
    @Headers() headers: HeaderBag,
  ) {
    const countryCode = this.trustedRegion.countryFromHeaders(headers);
    const allowed = regionalPermissionAllowed(regionalPermission);
    const context = {
      ...regionContext(countryCode, regionalPermission),
      availabilityCountryCode: countryCode,
    };
    return runDiscovery(async () => {
      const home = await this.discovery.getHome(context);
      if (home.mode === "AUTO") return home;
      const trendingRows = await this.trending.applyRows(home.rows, context);
      const rows = await this.regionalDiscovery.rankAndTargetRows(
        countryCode,
        allowed,
        trendingRows,
      );
      return {
        ...home,
        status: homeStatusAfterRows(home, rows),
        rows,
      };
    });
  }

  @Get("categories")
  @Header("Cache-Control", "private, no-store")
  async categories(@Query() query: unknown, @Headers() headers: HeaderBag) {
    parseListQuery(query);
    return runDiscovery(() =>
      this.discovery.getCategories({
        availabilityCountryCode: this.trustedRegion.countryFromHeaders(headers),
      }),
    );
  }

  @Get("categories/:key")
  @Header("Cache-Control", "private, no-store")
  async category(
    @Param("key") key: string,
    @Query() query: unknown,
    @Headers() headers: HeaderBag,
  ) {
    const category = parseCategoryKey(key);
    const parsed = parseCategoryQuery(query);
    return runDiscovery(() =>
      this.discovery.getCategoryPage(
        category,
        parsed.sort ?? "popular",
        { availabilityCountryCode: this.trustedRegion.countryFromHeaders(headers) },
        parsed.cursor,
        parsed.limit,
      ),
    );
  }

  @Get("kids")
  @Header("Cache-Control", "private, no-store")
  @Header("Pragma", "no-cache")
  async kids(@Headers() headers: HeaderBag) {
    return runDiscovery(async () => {
      const context = {
        availabilityCountryCode: this.trustedRegion.countryFromHeaders(headers),
        isKidsProfile: true,
      };
      const home = await this.discovery.getKidsHome(context);
      if (home.mode === "AUTO") return home;
      const trendingRows = await this.trending.applyRows(home.rows, context);
      const rows = await this.regionalDiscovery.rankAndTargetRows(undefined, false, trendingRows);
      return {
        ...home,
        status: homeStatusAfterRows(home, rows),
        rows,
      };
    });
  }

  @Get("kids/rows/:key")
  @Header("Cache-Control", "private, no-store")
  @Header("Pragma", "no-cache")
  async kidsRow(@Param("key") key: string, @Query() query: unknown, @Headers() headers: HeaderBag) {
    const parsed = parseListQuery(query);
    return runDiscovery(async () => {
      if (!(await this.regionalDiscovery.isMerchandisingRowAllowed(key, undefined, false))) {
        throw new DiscoveryError("ROW_NOT_FOUND", "This AYIN discovery row is not available.", 404);
      }
      const context = {
        availabilityCountryCode: this.trustedRegion.countryFromHeaders(headers),
        isKidsProfile: true,
      };
      const page = await this.discovery.getKidsRow(key, context, parsed.cursor, parsed.limit);
      return this.trending.applyPage(page.source, page, context, parsed.cursor, parsed.limit);
    });
  }

  @Get("rows/:key")
  @Header("Cache-Control", "private, no-store")
  @Header("Pragma", "no-cache")
  async row(
    @Param("key") key: string,
    @Query() query: unknown,
    @Headers("x-ayin-region-personalization") regionalPermission: string | undefined,
    @Headers() headers: HeaderBag,
  ) {
    const parsed = parseListQuery(query);
    const countryCode = this.trustedRegion.countryFromHeaders(headers);
    const allowed = regionalPermissionAllowed(regionalPermission);
    const context = {
      ...regionContext(countryCode, regionalPermission),
      availabilityCountryCode: countryCode,
    };
    return runDiscovery(async () => {
      if (!(await this.regionalDiscovery.isMerchandisingRowAllowed(key, countryCode, allowed))) {
        throw new DiscoveryError("ROW_NOT_FOUND", "This AYIN discovery row is not available.", 404);
      }
      const page = await this.discovery.getRow(key, context, parsed.cursor, parsed.limit);
      const trendingPage = await this.trending.applyPage(
        page.source,
        page,
        context,
        parsed.cursor,
        parsed.limit,
      );
      return this.regionalDiscovery.rankPage(
        countryCode,
        allowed,
        trendingPage.source,
        trendingPage,
      );
    });
  }
}

@Controller("discovery")
@UseGuards(AuthGuard)
export class DiscoveryController {
  constructor(
    @Inject(DiscoveryService) private readonly discovery: DiscoveryService,
    @Inject(RegionalDiscoveryService) private readonly regionalDiscovery: RegionalDiscoveryService,
    @Inject(TrendingService) private readonly trending: TrendingService,
    @Inject(TrustedRegionService) private readonly trustedRegion: TrustedRegionService,
  ) {}

  @Get("home")
  @Header("Cache-Control", "private, no-store")
  @Header("Pragma", "no-cache")
  async home(
    @Req() request: AuthenticatedRequest,
    @Query() query: unknown,
    @Headers("x-ayin-region-personalization") regionalPermission: string | undefined,
    @Headers() headers: HeaderBag,
  ) {
    const parsed = parseListQuery(query);
    const countryCode = this.trustedRegion.countryFromHeaders(headers);
    const allowed = regionalPermissionAllowed(regionalPermission);
    const context = {
      accountId: request.ayinAuth.accountId,
      profileId: parsed.profileId,
      ...regionContext(countryCode, regionalPermission),
      availabilityCountryCode: countryCode,
    };
    return runDiscovery(async () => {
      const home = await this.discovery.getHome(context);
      if (home.mode === "AUTO") return home;
      const trendingRows = await this.trending.applyRows(home.rows, context);
      const rows = await this.regionalDiscovery.rankAndTargetRows(
        countryCode,
        allowed,
        trendingRows,
      );
      return {
        ...home,
        status: homeStatusAfterRows(home, rows),
        rows,
      };
    });
  }

  @Get("rows/:key")
  async row(
    @Req() request: AuthenticatedRequest,
    @Param("key") key: string,
    @Query() query: unknown,
    @Headers("x-ayin-region-personalization") regionalPermission: string | undefined,
    @Headers() headers: HeaderBag,
  ) {
    const parsed = parseListQuery(query);
    const countryCode = this.trustedRegion.countryFromHeaders(headers);
    const allowed = regionalPermissionAllowed(regionalPermission);
    const context = {
      accountId: request.ayinAuth.accountId,
      profileId: parsed.profileId,
      ...regionContext(countryCode, regionalPermission),
      availabilityCountryCode: countryCode,
    };
    return runDiscovery(async () => {
      if (!(await this.regionalDiscovery.isMerchandisingRowAllowed(key, countryCode, allowed))) {
        throw new DiscoveryError("ROW_NOT_FOUND", "This AYIN discovery row is not available.", 404);
      }
      const page = await this.discovery.getRow(key, context, parsed.cursor, parsed.limit);
      const trendingPage = await this.trending.applyPage(
        page.source,
        page,
        context,
        parsed.cursor,
        parsed.limit,
      );
      return this.regionalDiscovery.rankPage(
        countryCode,
        allowed,
        trendingPage.source,
        trendingPage,
      );
    });
  }

  @Get("categories")
  async categories(
    @Req() request: AuthenticatedRequest,
    @Query() query: unknown,
    @Headers() headers: HeaderBag,
  ) {
    const parsed = parseListQuery(query);
    return runDiscovery(() =>
      this.discovery.getCategories({
        accountId: request.ayinAuth.accountId,
        profileId: parsed.profileId,
        availabilityCountryCode: this.trustedRegion.countryFromHeaders(headers),
      }),
    );
  }

  @Get("categories/:key")
  async category(
    @Req() request: AuthenticatedRequest,
    @Param("key") key: string,
    @Query() query: unknown,
    @Headers() headers: HeaderBag,
  ) {
    const category = parseCategoryKey(key);
    const parsed = parseCategoryQuery(query);
    return runDiscovery(() =>
      this.discovery.getCategoryPage(
        category,
        parsed.sort ?? "popular",
        {
          accountId: request.ayinAuth.accountId,
          profileId: parsed.profileId,
          availabilityCountryCode: this.trustedRegion.countryFromHeaders(headers),
        },
        parsed.cursor,
        parsed.limit,
      ),
    );
  }

  @Get("my-ayin")
  async myAyin(
    @Req() request: AuthenticatedRequest,
    @Query() query: unknown,
    @Headers() headers: HeaderBag,
  ) {
    const parsed = parseListQuery(query);
    return runDiscovery(() =>
      this.discovery.getMyAyin(
        request.ayinAuth.accountId,
        parsed.profileId,
        this.trustedRegion.countryFromHeaders(headers),
      ),
    );
  }

  @Get("my-ayin/:section")
  async myAyinSection(
    @Req() request: AuthenticatedRequest,
    @Param("section") section: string,
    @Query() query: unknown,
    @Headers() headers: HeaderBag,
  ) {
    const parsed = parseListQuery(query);
    return runDiscovery(() =>
      this.discovery.getMyAyinSection(
        request.ayinAuth.accountId,
        section,
        parsed.profileId,
        parsed.cursor,
        parsed.limit,
        this.trustedRegion.countryFromHeaders(headers),
      ),
    );
  }
}

function parseListQuery(query: unknown) {
  const parsed = listQuerySchema.safeParse(query);
  if (!parsed.success)
    throw discoveryHttpError(
      new DiscoveryError("INVALID_DISCOVERY_QUERY", "The discovery request is invalid."),
    );
  return parsed.data;
}

function parseCategoryQuery(query: unknown) {
  const parsed = categoryQuerySchema.safeParse(query);
  if (!parsed.success)
    throw discoveryHttpError(
      new DiscoveryError("INVALID_DISCOVERY_QUERY", "The discovery request is invalid."),
    );
  return parsed.data;
}

function parseCategoryKey(key: string): BrowseCategory {
  const normalized = key.trim().toUpperCase().replace(/-/g, "_");
  const category = BROWSE_CATEGORIES.find((value) => value === normalized);
  if (!category)
    throw discoveryHttpError(
      new DiscoveryError("CATEGORY_NOT_FOUND", "This AYIN category is not available.", 404),
    );
  return category;
}

function regionalPermissionAllowed(regionalPermission?: string): boolean {
  return regionalPermission?.toLowerCase() === "allow";
}

function regionContext(regionCode?: string, regionalPermission?: string): DiscoveryContext {
  return {
    ...(regionCode ? { regionCode } : {}),
    regionPersonalizationAllowed: regionalPermissionAllowed(regionalPermission),
  };
}

async function runDiscovery<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    throw discoveryHttpError(error);
  }
}

function discoveryHttpError(error: unknown): Error {
  if (error instanceof DiscoveryError)
    return new HttpException(
      { error: { code: error.code, message: error.message } },
      error.statusCode,
    );
  return error instanceof Error ? error : new Error("Unexpected discovery error.");
}
