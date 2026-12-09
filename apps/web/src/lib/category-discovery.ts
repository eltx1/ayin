import { apiBaseUrl, readApiError } from "./api";
import type { DiscoveryRowData } from "./discovery";
import { parseDiscoveryRow } from "./my-ayin-contracts";
import { isBrowseCategory, type BrowseCategory } from "./video-categories";

export type CategorySort = "popular" | "latest";

export interface CategorySummary {
  key: BrowseCategory;
  artworkObjectKey: string | null;
}

function base(authenticated: boolean) {
  return `${apiBaseUrl}/${authenticated ? "discovery" : "public/discovery"}/categories`;
}

/** Categories that currently hold at least one video this viewer may watch. */
export async function fetchCategories(
  authenticated: boolean,
  signal?: AbortSignal,
): Promise<CategorySummary[]> {
  const response = await fetch(base(authenticated), {
    cache: "no-store",
    credentials: "include",
    signal: signal ?? null,
  });
  if (!response.ok) throw new Error(await readApiError(response));
  return parseCategories(await response.json());
}

export function parseCategories(value: unknown): CategorySummary[] {
  const list =
    value && typeof value === "object" ? (value as { categories?: unknown }).categories : null;
  if (!Array.isArray(list)) throw new Error("INVALID_CATEGORIES");
  const seen = new Set<string>();
  return list.flatMap((entry: unknown) => {
    if (!entry || typeof entry !== "object") return [];
    const { key, artworkObjectKey } = entry as Record<string, unknown>;
    if (!isBrowseCategory(key) || seen.has(key)) return [];
    seen.add(key);
    return [
      {
        key,
        artworkObjectKey:
          typeof artworkObjectKey === "string" && artworkObjectKey ? artworkObjectKey : null,
      },
    ];
  });
}

export async function fetchCategoryPage(
  category: BrowseCategory,
  options: {
    sort: CategorySort;
    cursor?: string | null;
    limit?: number;
    authenticated: boolean;
    signal?: AbortSignal;
  },
): Promise<DiscoveryRowData> {
  const parameters = new URLSearchParams({ sort: options.sort });
  if (options.cursor) parameters.set("cursor", options.cursor);
  if (options.limit) parameters.set("limit", String(options.limit));
  const response = await fetch(
    `${base(options.authenticated)}/${encodeURIComponent(category)}?${parameters}`,
    { cache: "no-store", credentials: "include", signal: options.signal ?? null },
  );
  if (!response.ok) throw new Error(await readApiError(response));
  const page = (await response.json()) as Record<string, unknown>;
  return parseDiscoveryRow({ ...page, key: `category-${category}`, title: category });
}
