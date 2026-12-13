"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type CSSProperties } from "react";

import { useI18n } from "@/components/i18n/i18n-provider";
import { ContentRow } from "@/components/viewer/content-row";
import { MediaArtwork } from "@/components/viewer/media-artwork";
import { MediaCardSkeleton } from "@/components/viewer/media-card";
import { fetchCategories, fetchCategoryPage, type CategorySummary } from "@/lib/category-discovery";
import { mediaAssetUrl } from "@/lib/channel";
import { getIdentity, type DiscoveryRowData } from "@/lib/discovery";
import { translatePublicDiscovery } from "@/lib/i18n/public-discovery";
import { withViewerReadDeadline } from "@/lib/viewer-bootstrap";
import {
  browseCategories,
  categoryColors,
  categoryLabel,
  categoryPath,
  type BrowseCategory,
} from "@/lib/video-categories";

import { DiscoveryCard } from "./discovery-row";
import styles from "./category-browse.module.css";

function tileStyle(category: BrowseCategory): CSSProperties {
  const [from, to] = categoryColors(category);
  return { "--category-from": from, "--category-to": to } as CSSProperties;
}

/**
 * YouTube-style topic chips. While the live list loads the bar keeps its
 * height with placeholders, so nothing below it moves.
 */
export function CategoryChipBar({
  categories,
  active,
}: {
  categories: readonly CategorySummary[] | null;
  active: BrowseCategory | "all";
}) {
  const { locale, href } = useI18n();
  const copy = (key: Parameters<typeof translatePublicDiscovery>[1]) =>
    translatePublicDiscovery(locale, key);
  const keys: readonly BrowseCategory[] = categories
    ? categories.length
      ? categories.map((category) => category.key)
      : browseCategories
    : [];
  const activeReference = useRef<HTMLAnchorElement>(null);
  useEffect(() => {
    if (active !== "all")
      activeReference.current?.scrollIntoView({ block: "nearest", inline: "center" });
  }, [active, categories]);

  return (
    <nav aria-label={copy("category.bar")} className={styles.chipBar}>
      <div className={styles.chips}>
        <Link
          aria-current={active === "all" ? "page" : undefined}
          className={styles.chip}
          data-tv-focusable="true"
          href={href("/")}
        >
          {copy("category.all")}
        </Link>
        {categories
          ? keys.map((key) => (
              <Link
                aria-current={active === key ? "page" : undefined}
                className={styles.chip}
                data-tv-focusable="true"
                href={href(categoryPath(key))}
                key={key}
                ref={active === key ? activeReference : undefined}
              >
                {categoryLabel(key, locale)}
              </Link>
            ))
          : Array.from({ length: 8 }, (_, index) => (
              <span aria-hidden="true" className={styles.chipSkeleton} key={index} />
            ))}
      </div>
    </nav>
  );
}

export function CategoryTiles({
  categories,
  layout = "rail",
  title,
  description,
}: {
  categories: readonly CategorySummary[];
  layout?: "rail" | "grid";
  title?: string;
  description?: string;
}) {
  const { locale, href } = useI18n();
  if (!categories.length) return null;
  const heading = title ?? translatePublicDiscovery(locale, "category.browseTitle");
  return (
    <section aria-label={heading} className={styles.tilesSection}>
      <header className={styles.tilesHeading}>
        <h2 dir="auto">{heading}</h2>
        {description ? <p dir="auto">{description}</p> : null}
      </header>
      <div className={layout === "grid" ? styles.tileGrid : styles.tileRail}>
        {categories.map((category) => {
          const artwork = mediaAssetUrl(category.artworkObjectKey);
          return (
            <Link
              className={styles.tile}
              data-tv-focusable="true"
              href={href(categoryPath(category.key))}
              key={category.key}
              style={tileStyle(category.key)}
            >
              {artwork ? (
                <MediaArtwork sizes="(max-width: 720px) 45vw, 220px" src={artwork} />
              ) : null}
              <span className={styles.tileLabel} dir="auto">
                {categoryLabel(category.key, locale)}
              </span>
            </Link>
          );
        })}
      </div>
    </section>
  );
}

/**
 * An endless home: one rail per non-empty category, added a few at a time as
 * the viewer nears the bottom. Each rail asks for a single bounded page.
 */
export function CategoryRows({
  categories,
  authenticated,
  exclude = [],
}: {
  categories: readonly CategorySummary[];
  authenticated: boolean;
  exclude?: readonly string[];
}) {
  const { locale } = useI18n();
  const [count, setCount] = useState(3);
  const sentinel = useRef<HTMLDivElement>(null);
  const total = categories.length;
  useEffect(() => {
    const node = sentinel.current;
    if (!node || count >= total || typeof IntersectionObserver !== "function") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting))
          setCount((current) => Math.min(current + 3, total));
      },
      { rootMargin: "900px 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [count, total]);

  return (
    <>
      {categories.slice(0, count).map((category) => (
        <CategoryRow
          authenticated={authenticated}
          category={category.key}
          exclude={exclude}
          key={category.key}
        />
      ))}
      {count < total ? <div aria-hidden="true" className={styles.sentinel} ref={sentinel} /> : null}
      {total > 3 ? (
        <div className={styles.moreCategories}>
          <button
            aria-disabled={count >= total}
            data-tv-focusable="true"
            onClick={() => {
              if (count < total) setCount((current) => Math.min(current + 3, total));
            }}
            type="button"
          >
            {translatePublicDiscovery(
              locale,
              count < total ? "category.more" : "category.allShown",
            )}
          </button>
        </div>
      ) : null}
    </>
  );
}

function CategoryRow({
  category,
  authenticated,
  exclude,
}: {
  category: BrowseCategory;
  authenticated: boolean;
  exclude: readonly string[];
}) {
  const { locale, href } = useI18n();
  const [page, setPage] = useState<DiscoveryRowData | null | "error">(null);
  useEffect(() => {
    const controller = new AbortController();
    void withViewerReadDeadline(
      (signal) =>
        fetchCategoryPage(category, { sort: "popular", limit: 12, authenticated, signal }),
      controller.signal,
    )
      .then((result) => {
        if (!controller.signal.aborted) setPage(result);
      })
      .catch(() => {
        if (!controller.signal.aborted) setPage("error");
      });
    return () => controller.abort();
  }, [authenticated, category]);

  const label = categoryLabel(category, locale);
  if (page === "error") return null;
  if (!page) {
    return (
      <div aria-hidden="true" className={styles.rowSkeleton}>
        <span className={styles.rowSkeletonTitle} />
        <div className={styles.rowSkeletonCards}>
          {Array.from({ length: 5 }, (_, index) => (
            <MediaCardSkeleton key={index} variant="landscape" />
          ))}
        </div>
      </div>
    );
  }
  const hidden = new Set(exclude);
  const items = page.items.filter((item) => !hidden.has(item.id));
  if (items.length < 2) return null;
  return (
    <div className={styles.rowBlock}>
      <ContentRow
        action={
          <Link data-tv-focusable="true" href={href(categoryPath(category))}>
            {translatePublicDiscovery(locale, "home.seeAll")}
          </Link>
        }
        eyebrow={translatePublicDiscovery(locale, "category.eyebrow")}
        rowId={`category-${category}`}
        title={label}
        variant="landscape"
      >
        {items.map((item) => (
          <DiscoveryCard item={item} key={item.id} kicker="" variant="landscape" />
        ))}
      </ContentRow>
    </div>
  );
}

/**
 * Self-loading category grid for hubs such as Browse and Search. Before any
 * category has content it still lists every topic, so the hub is never blank.
 */
export function CategoryDirectory({
  title,
  description,
}: {
  title?: string;
  description?: string;
}) {
  const [categories, setCategories] = useState<CategorySummary[] | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void withViewerReadDeadline(async (signal) => {
      const viewer = await getIdentity(signal).catch(() => null);
      return fetchCategories(Boolean(viewer), signal);
    }, controller.signal)
      .then((list) => {
        if (!controller.signal.aborted) setCategories(list);
      })
      .catch(() => {
        if (!controller.signal.aborted) setCategories([]);
      });
    return () => controller.abort();
  }, []);
  if (!categories) return <div aria-hidden="true" className={styles.directoryPlaceholder} />;
  const shown = categories.length
    ? categories
    : browseCategories.map((key) => ({ key, artworkObjectKey: null }));
  return (
    <CategoryTiles
      categories={shown}
      layout="grid"
      {...(title ? { title } : {})}
      {...(description ? { description } : {})}
    />
  );
}
