"use client";

import { Fragment, useEffect, useState, type ReactNode } from "react";

import { useI18n } from "@/components/i18n/i18n-provider";
import { MediaCardSkeleton } from "@/components/viewer/media-card";
import { ManagedHero } from "@/components/viewer/managed-hero";
import { EmptyState } from "@/components/viewer/view-states";
import { useViewerProduct } from "@/components/viewer/viewer-product-context";
import { ActionButton, ActionLink } from "@/components/ui/design-system";
import type { AyinIdentity } from "@/lib/api";
import { mediaAssetUrl } from "@/lib/channel";
import { translatePublicDiscovery } from "@/lib/i18n/public-discovery";
import { discoveryRowTitle, homeSectionAnchor } from "@/lib/home-presentation";
import { sameViewerIdentity, withViewerReadDeadline } from "@/lib/viewer-bootstrap";
import {
  fetchDiscoveryHome,
  fetchKidsDiscoveryHome,
  getIdentity,
  type DiscoveryHomeResponse,
} from "@/lib/discovery";

import { fetchCategories, type CategorySummary } from "@/lib/category-discovery";

import { CategoryChipBar, CategoryRows, CategoryTiles } from "./category-browse";
import { DiscoveryRow } from "./discovery-row";
import { HomeSpotlight } from "./home-spotlight";
import styles from "./discovery.module.css";

export function DiscoveryHome({
  kidsMode = false,
  showHero = false,
  afterHero,
  betweenRows,
}: {
  kidsMode?: boolean;
  showHero?: boolean;
  afterHero?: ReactNode;
  /** Rendered once between the discovery rows (after the second row) outside kids mode. */
  betweenRows?: ReactNode;
}) {
  const { locale, href } = useI18n();
  const copy = (key: Parameters<typeof translatePublicDiscovery>[1]) =>
    translatePublicDiscovery(locale, key);
  const {
    bootstrapRevision,
    bootstrapSuspended,
    audienceStatus,
    identity,
    identityRevision,
    isAudienceCurrent,
    retryNavigation,
    controls,
    navigationStatus,
  } = useViewerProduct();
  const [read, setRead] = useState<{
    revision: number;
    kidsMode: boolean;
    identity: AyinIdentity | null;
    home: DiscoveryHomeResponse | null;
    categories: CategorySummary[];
    status: "ready" | "error";
  } | null>(null);

  useEffect(() => {
    if (bootstrapSuspended) return;
    const controller = new AbortController();
    void withViewerReadDeadline(async (readSignal) => {
      const viewer = kidsMode ? null : await getIdentity(readSignal);
      readSignal.throwIfAborted();
      // Categories are an enhancement: a failure there never blocks the home.
      const [home, categories] = await Promise.all([
        kidsMode
          ? fetchKidsDiscoveryHome(readSignal)
          : fetchDiscoveryHome(Boolean(viewer), readSignal),
        kidsMode || !showHero
          ? Promise.resolve([])
          : fetchCategories(Boolean(viewer), readSignal).catch(() => []),
      ]);
      if (!Array.isArray(home.rows)) throw new Error("Discovery unavailable");
      return { identity: viewer, home, categories };
    }, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted)
          setRead({ ...result, revision: bootstrapRevision, kidsMode, status: "ready" });
      })
      .catch(() => {
        if (!controller.signal.aborted)
          setRead({
            revision: bootstrapRevision,
            kidsMode,
            identity: null,
            home: null,
            categories: [],
            status: "error",
          });
      });
    return () => controller.abort();
  }, [bootstrapRevision, bootstrapSuspended, kidsMode, showHero]);

  const currentRead =
    !bootstrapSuspended && read?.revision === bootstrapRevision && read.kidsMode === kidsMode
      ? read
      : null;
  const unavailable =
    !bootstrapSuspended &&
    (currentRead?.status === "error" ||
      (!kidsMode &&
        (audienceStatus === "error" ||
          (currentRead?.status === "ready" &&
            audienceStatus === "ready" &&
            !sameViewerIdentity(currentRead.identity, identity)))));
  const home =
    !unavailable &&
    currentRead?.home &&
    (kidsMode || (audienceStatus === "ready" && isAudienceCurrent()))
      ? currentRead.home
      : null;
  const visibleRows = home?.rows.filter((row) => row.items.length > 0) ?? [];
  const spotlight = home?.mode === "AUTO" ? home.spotlight : null;
  const managedHero =
    home?.mode === "MANAGED" && navigationStatus === "ready" && controls?.resolvedHero;
  const stateKey = `${bootstrapRevision}:${identityRevision}:${kidsMode}`;
  const showCategories = showHero && !kidsMode;
  const categories = home ? (currentRead?.categories ?? []) : null;
  const tilesAfter = Math.min(1, visibleRows.length - 1);
  const artworkFor = (featuredHref: string | null): readonly string[] => {
    const items = visibleRows.flatMap((row) => row.items);
    if (featuredHref) {
      const featured = mediaAssetUrl(
        items.find((item) => item.href === featuredHref && item.artworkObjectKey)?.artworkObjectKey,
      );
      if (featured) return [featured];
    }
    const wall = new Set<string>();
    for (const item of items) {
      const url = mediaAssetUrl(item.artworkObjectKey);
      if (url) wall.add(url);
      if (wall.size >= 12) break;
    }
    return [...wall];
  };
  let content: ReactNode;
  if (unavailable) {
    content = (
      <section className={styles.authState} role="alert">
        <p>{copy("home.error")}</p>
        <ActionButton
          data-tv-focus-id="home-discovery-retry"
          data-tv-focusable="true"
          onClick={retryNavigation}
          tone="secondary"
          type="button"
        >
          {copy("home.retry")}
        </ActionButton>
        <ActionLink href={href(kidsMode ? "/search?kids=1" : "/search")} tone="quiet">
          {copy("home.search")}
        </ActionLink>
      </section>
    );
  } else if (!home) {
    content = <DiscoverySkeleton />;
  } else if (!visibleRows.length && !spotlight) {
    content = (
      <div className={styles.homeState}>
        <EmptyState
          title={copy(
            home.status === "DISABLED" || managedHero ? "home.disabledTitle" : "home.emptyTitle",
          )}
          description={copy(
            home.status === "DISABLED" || managedHero
              ? "home.disabledDescription"
              : "home.emptyDescription",
          )}
          action={
            <ActionLink
              data-tv-focusable="true"
              href={href(kidsMode ? "/search?kids=1" : "/search")}
            >
              {copy("home.search")}
            </ActionLink>
          }
        />
      </div>
    );
  } else {
    content = (
      <div className={styles.rows} data-private-viewer-state key={stateKey}>
        {visibleRows.length > 3 && showHero && !categories?.length ? (
          <nav aria-label={copy("home.sections")} className={styles.sectionLinks}>
            {visibleRows.map((row) => (
              <a data-tv-focusable="true" href={`#${homeSectionAnchor(row.key)}`} key={row.key}>
                {discoveryRowTitle(locale, row, kidsMode, home.mode === "AUTO")}
              </a>
            ))}
          </nav>
        ) : null}
        {visibleRows.map((row, index) => (
          <Fragment key={row.key}>
            <DiscoveryRow
              authenticated={Boolean(currentRead?.identity)}
              automatic={home.mode === "AUTO"}
              kidsMode={kidsMode}
              row={row}
            />
            {!kidsMode && index === Math.min(1, visibleRows.length - 1) ? betweenRows : null}
            {showCategories && index === tilesAfter && categories?.length ? (
              <CategoryTiles
                categories={categories}
                description={copy("category.browseDescription")}
              />
            ) : null}
          </Fragment>
        ))}
        {showCategories && categories?.length ? (
          <CategoryRows
            authenticated={Boolean(currentRead?.identity)}
            categories={categories}
            exclude={spotlight ? [spotlight.id] : []}
          />
        ) : null}
        {showHero ? (
          <section className={styles.exploreMore}>
            <div>
              <h2>{copy("home.moreTitle")}</h2>
              <p>{copy("home.moreDescription")}</p>
            </div>
            <ActionLink data-tv-focusable="true" href={href("/search")} tone="secondary">
              {copy("home.search")}
            </ActionLink>
          </section>
        ) : null}
      </div>
    );
  }

  return (
    <>
      {showCategories && !unavailable ? (
        <CategoryChipBar active="all" categories={categories} />
      ) : null}
      {showHero ? (
        spotlight ? (
          <div data-private-viewer-state key={`spotlight:${stateKey}`}>
            <HomeSpotlight item={spotlight} hasMore={visibleRows.length > 0} />
          </div>
        ) : (
          <ManagedHero
            allowEditorial={home?.mode === "MANAGED"}
            artworkFor={artworkFor}
            compactFallback
          />
        )
      ) : null}
      {afterHero}
      <section
        id={showHero ? "discovery" : undefined}
        className={showHero ? styles.homeDiscovery : undefined}
      >
        {content}
      </section>
    </>
  );
}

export function DiscoverySkeleton() {
  const { t } = useI18n();
  return (
    <div aria-label={t("home.loadingAria")} className={styles.skeletonRows} role="status">
      {Array.from({ length: 3 }, (_, rowIndex) => (
        <div className={styles.skeletonRow} key={`discovery-skeleton-${rowIndex}`}>
          <span className={styles.skeletonTitle} />
          <div className={styles.skeletonCards}>
            {Array.from({ length: 5 }, (_, cardIndex) => (
              <MediaCardSkeleton key={`card-${rowIndex}-${cardIndex}`} variant="landscape" />
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
