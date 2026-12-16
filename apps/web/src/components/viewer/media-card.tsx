import Link from "next/link";

import styles from "./media-card.module.css";
import { MediaArtwork } from "./media-artwork";

export type MediaCardVariant = "poster" | "landscape";
export type MediaCardTone = 1 | 2 | 3 | 4 | 5;

interface MediaCardProperties {
  artworkUrl?: string;
  badge?: string;
  href: string;
  kicker?: string;
  meta?: string;
  title: string;
  tone?: MediaCardTone;
  variant?: MediaCardVariant;
}

function mediaFocusId(variant: MediaCardVariant, href: string, title: string) {
  return `media-${variant}-${href}-${title}`
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "");
}

export function MediaCard({
  artworkUrl,
  badge,
  href,
  kicker,
  meta,
  title,
  tone = 1,
  variant = "poster",
}: MediaCardProperties) {
  const imageSizes =
    variant === "landscape" ? "(max-width: 700px) 45vw, 352px" : "(max-width: 700px) 29vw, 176px";

  return (
    <Link
      aria-label={meta ? `${title}, ${meta}` : title}
      className={`${styles.card} ${styles[variant]}`}
      data-tv-focus-id={mediaFocusId(variant, href, title)}
      data-tv-focusable="true"
      href={href}
      title={title}
    >
      <div className={styles.art} data-tone={tone}>
        <span aria-hidden="true" className={styles.signal} data-artwork-fallback="true" />
        {artworkUrl ? <MediaArtwork src={artworkUrl} sizes={imageSizes} /> : null}
        {badge ? (
          <span className={styles.badge} dir="auto">
            {badge}
          </span>
        ) : null}
      </div>
      <div className={styles.copy}>
        {kicker ? (
          <span className={styles.kicker} dir="auto">
            {kicker}
          </span>
        ) : null}
        <strong dir="auto">{title}</strong>
        {meta ? (
          <span className={styles.meta} data-handle={meta.startsWith("@") || undefined} dir="auto">
            {meta}
          </span>
        ) : null}
      </div>
    </Link>
  );
}

export function MediaCardSkeleton({ variant = "poster" }: { variant?: MediaCardVariant }) {
  return (
    <article aria-hidden="true" className={`${styles.card} ${styles[variant]} ${styles.skeleton}`}>
      <div className={styles.art} />
      <div className={styles.copy}>
        <span className={styles.skeletonLine} />
        <span className={styles.skeletonLineShort} />
      </div>
    </article>
  );
}
