"use client";

import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";

import { useI18n } from "@/components/i18n/i18n-provider";
import { MediaCardSkeleton } from "@/components/viewer/media-card";
import { EmptyState } from "@/components/viewer/view-states";
import { ActionButton } from "@/components/ui/design-system";
import {
  fetchCategories,
  fetchCategoryPage,
  type CategorySort,
  type CategorySummary,
} from "@/lib/category-discovery";
import { getIdentity, type DiscoveryItem } from "@/lib/discovery";
import { translatePublicDiscovery } from "@/lib/i18n/public-discovery";
import { withViewerReadDeadline } from "@/lib/viewer-bootstrap";
import { categoryColors, categoryLabel, type BrowseCategory } from "@/lib/video-categories";

import { CategoryChipBar, CategoryTiles } from "./category-browse";
import { DiscoveryCard } from "./discovery-row";
import styles from "./category-feed.module.css";

const pageSize = 24;

interface FeedState {
  /** The category/sort/audience/attempt this page belongs to. */
  key: string;
  items: DiscoveryItem[];
  cursor: string | null;
  status: "loading" | "ready" | "error";
  loadingMore: boolean;
}

export function CategoryFeed({
  category,
  initialSort = "popular",
}: {
  category: BrowseCategory;
  initialSort?: CategorySort;
}) {
  const { locale, t } = useI18n();
  const copy = (key: Parameters<typeof translatePublicDiscovery>[1]) =>
    translatePublicDiscovery(locale, key);
  const [sort, setSort] = useState<CategorySort>(initialSort);
  const [authenticated, setAuthenticated] = useState<boolean | null>(null);
  const [categories, setCategories] = useState<CategorySummary[] | null>(null);
  const [attempt, setAttempt] = useState(0);
  const feedKey = `${category}:${sort}:${String(authenticated)}:${attempt}`;
  const [stored, setFeed] = useState<FeedState | null>(null);
  const feed: FeedState =
    stored?.key === feedKey
      ? stored
      : { key: feedKey, items: [], cursor: null, status: "loading", loadingMore: false };
  const request = useRef<AbortController | null>(null);
  const sentinel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const controller = new AbortController();
    void withViewerReadDeadline(async (signal) => {
      const viewer = await getIdentity(signal).catch(() => null);
      return Boolean(viewer);
    }, controller.signal)
      .catch(() => false)
      .then((signedIn) => {
        if (controller.signal.aborted) return;
        setAuthenticated(signedIn);
        void fetchCategories(signedIn, controller.signal)
          .then((list) => {
            if (!controller.signal.aborted) setCategories(list);
          })
          .catch(() => {
            if (!controller.signal.aborted) setCategories([]);
          });
      });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (authenticated === null) return;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const key = feedKey;
    void withViewerReadDeadline(
      (signal) => fetchCategoryPage(category, { sort, limit: pageSize, authenticated, signal }),
      controller.signal,
    )
      .then((page) => {
        if (controller.signal.aborted) return;
        setFeed({
          key,
          items: page.items,
          cursor: page.nextCursor,
          status: "ready",
          loadingMore: false,
        });
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setFeed({ key, items: [], cursor: null, status: "error", loadingMore: false });
      })
      .finally(() => {
        if (request.current === controller) request.current = null;
      });
    return () => controller.abort();
  }, [authenticated, category, feedKey, sort]);

  const loadMore = useCallback(() => {
    if (!feed.cursor || feed.loadingMore || request.current || authenticated === null) return;
    const controller = new AbortController();
    request.current = controller;
    const cursor = feed.cursor;
    const key = feed.key;
    setFeed((current) => (current?.key === key ? { ...current, loadingMore: true } : current));
    void withViewerReadDeadline(
      (signal) =>
        fetchCategoryPage(category, { sort, cursor, limit: pageSize, authenticated, signal }),
      controller.signal,
    )
      .then((page) => {
        if (controller.signal.aborted) return;
        setFeed((current) => {
          if (current?.key !== key) return current;
          const seen = new Set(current.items.map((item) => item.id));
          return {
            key,
            items: [...current.items, ...page.items.filter((item) => !seen.has(item.id))],
            cursor: page.nextCursor,
            status: "ready",
            loadingMore: false,
          };
        });
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setFeed((current) =>
            current?.key === key ? { ...current, loadingMore: false } : current,
          );
      })
      .finally(() => {
        if (request.current === controller) request.current = null;
      });
  }, [authenticated, category, feed.cursor, feed.key, feed.loadingMore, sort]);

  // Endless scrolling, with the visible button as the keyboard and fallback path.
  useEffect(() => {
    const node = sentinel.current;
    if (!node || !feed.cursor) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) loadMore();
      },
      { rootMargin: "700px 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [feed.cursor, loadMore]);

  function changeSort(next: CategorySort) {
    if (next === sort) return;
    setSort(next);
    const url = new URL(window.location.href);
    if (next === "popular") url.searchParams.delete("sort");
    else url.searchParams.set("sort", next);
    window.history.replaceState(window.history.state, "", url);
  }

  const label = categoryLabel(category, locale);
  const [from, to] = categoryColors(category);
  const others = (categories ?? []).filter((entry) => entry.key !== category);

  return (
    <main className={styles.page}>
      <CategoryChipBar active={category} categories={categories} />
      <header
        className={styles.banner}
        style={{ "--category-from": from, "--category-to": to } as CSSProperties}
      >
        <p className={styles.eyebrow}>{copy("category.eyebrow")}</p>
        <h1 dir="auto">{label}</h1>
        <p className={styles.description} dir="auto">
          {copy("category.pageDescription").replace("{category}", label)}
        </p>
      </header>

      <div aria-label={copy("category.sort")} className={styles.sortBar} role="group">
        {(["popular", "latest"] as const).map((option) => (
          <button
            aria-pressed={sort === option}
            className={styles.sortButton}
            data-tv-focusable="true"
            key={option}
            onClick={() => changeSort(option)}
            type="button"
          >
            {copy(option === "popular" ? "category.popular" : "category.latest")}
          </button>
        ))}
      </div>

      <section aria-busy={feed.status === "loading" || feed.loadingMore} aria-label={label}>
        {feed.status === "error" ? (
          <div className={styles.state} role="alert">
            <p>{copy("category.error")}</p>
            <ActionButton
              data-tv-focusable="true"
              onClick={() => setAttempt((value) => value + 1)}
              tone="secondary"
              type="button"
            >
              {copy("category.retry")}
            </ActionButton>
          </div>
        ) : feed.status === "ready" && !feed.items.length ? (
          <div className={styles.state}>
            <EmptyState
              title={copy("category.emptyTitle")}
              description={copy("category.emptyDescription")}
            />
          </div>
        ) : (
          <div className={styles.grid}>
            {feed.items.map((item) => (
              <DiscoveryCard item={item} key={item.id} kicker="" variant="landscape" />
            ))}
            {feed.status === "loading" || feed.loadingMore
              ? Array.from({ length: feed.status === "loading" ? 12 : 4 }, (_, index) => (
                  <MediaCardSkeleton key={`skeleton-${index}`} variant="landscape" />
                ))
              : null}
          </div>
        )}
        {feed.cursor && feed.status === "ready" ? (
          <div className={styles.more} ref={sentinel}>
            <button
              className={styles.moreButton}
              data-tv-focusable="true"
              disabled={feed.loadingMore}
              onClick={loadMore}
              type="button"
            >
              {t("common.loadMore")}
            </button>
          </div>
        ) : feed.status === "ready" && feed.items.length > pageSize ? (
          <p className={styles.end}>{copy("category.end")}</p>
        ) : null}
      </section>

      {others.length ? (
        <div className={styles.others}>
          <CategoryTiles categories={others} layout="rail" title={copy("category.more")} />
        </div>
      ) : null}
    </main>
  );
}
