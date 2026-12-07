import type { DiscoveryRowData } from "./discovery";
import type { Locale } from "./i18n/config";
import { translateKidsDiscoverySource } from "./i18n/kids";
import {
  translatePublicDiscovery,
  type PublicDiscoveryTranslationKey,
} from "./i18n/public-discovery";

const automaticTitles: Record<string, PublicDiscoveryTranslationKey> = {
  "auto-continue-watching": "home.continue",
  "auto-movies": "home.movies",
  "auto-documentaries": "home.documentaries",
  "auto-creator-videos": "home.creators",
  "auto-clips": "home.clips",
  "auto-discover": "home.recent",
  "auto-under-five": "home.underFive",
  "auto-take-your-time": "home.takeYourTime",
};

/**
 * Seeded English titles for admin-managed sources. When an admin keeps the
 * default title the row follows the viewer's language; a custom title an admin
 * typed is always shown exactly as written.
 */
const defaultSourceTitles: Record<string, string> = {
  CONTINUE_WATCHING: "continue watching",
  TRENDING_WORLDWIDE: "trending worldwide",
  POPULAR_NOW: "popular now",
  NEW_ON_AYIN: "new on ayin",
  BECAUSE_YOU_WATCHED: "because you watched",
  POPULAR_REGION: "popular near you",
  MOVIES: "movies",
  SERIES: "series",
  CREATOR_TV: "creator tv",
  CREATORS_YOU_FOLLOW: "creators you follow",
  RECENTLY_ADDED: "recently added",
  EDITOR_PICKS: "editor picks",
};

function defaultSourceTitleKey(row: DiscoveryRowData): PublicDiscoveryTranslationKey | null {
  const source = row.source;
  if (!source || !Object.hasOwn(defaultSourceTitles, source)) return null;
  const normalized = row.title.trim().toLowerCase().replaceAll(/[’']/g, "").replaceAll(/\s+/g, " ");
  return normalized === defaultSourceTitles[source]
    ? (`row.${source}` as PublicDiscoveryTranslationKey)
    : null;
}

export function discoveryRowTitle(
  locale: Locale,
  row: DiscoveryRowData,
  kidsMode = false,
  automatic = false,
): string {
  if (kidsMode) return translateKidsDiscoverySource(locale, row.source, row.title);
  const key = automatic ? automaticTitles[row.key] : defaultSourceTitleKey(row);
  return key ? translatePublicDiscovery(locale, key) : row.title;
}

export function homeSectionAnchor(key: string): string {
  // An ASCII fragment ID avoids URL-decoding mismatches for Unicode row keys.
  return `discover-${Array.from(key, (character) => character.codePointAt(0)!.toString(16)).join("-")}`;
}

export function formatMediaDuration(durationMs: number | null): string | null {
  if (durationMs === null || !Number.isFinite(durationMs) || durationMs <= 0) return null;
  const total = Math.floor(durationMs / 1000);
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = (total % 60).toString().padStart(2, "0");
  return hours > 0
    ? `${hours}:${minutes.toString().padStart(2, "0")}:${seconds}`
    : `${minutes}:${seconds}`;
}

/** Display the matching half only when the publisher supplied an Arabic/Latin pair. */
export function localizedMediaTitle(title: string, locale: Locale): string {
  const parts = title.split(/\s+\|\s+/);
  if (parts.length !== 2) return title;
  const arabic = parts.find((part) => /[\u0600-\u06ff]/u.test(part));
  const latin = parts.find((part) => /[a-z]/i.test(part) && !/[\u0600-\u06ff]/u.test(part));
  return arabic && latin ? (locale === "ar" ? arabic : latin) : title;
}
