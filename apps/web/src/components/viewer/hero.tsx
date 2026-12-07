"use client";

import type { FocusEventHandler, ReactNode } from "react";
import Image from "next/image";
import Link from "next/link";
import { useState } from "react";

import styles from "./hero.module.css";

interface HeroAction {
  href: string;
  label: string;
  icon?: "play";
}

interface HeroProperties {
  /** One image renders a full-bleed billboard; several render a poster wall. */
  artwork?: readonly string[];
  children?: ReactNode;
  onFocusCapture?: FocusEventHandler<HTMLElement>;
  description: string;
  eyebrow?: string;
  primaryAction?: HeroAction;
  secondaryAction?: HeroAction;
  title: string;
  compact?: boolean;
}

function HeroImage({ src, priority }: { src: string; priority: boolean }) {
  const [failed, setFailed] = useState(false);
  if (failed) return null;
  return (
    <Image
      alt=""
      className={styles.image}
      data-hero-artwork="true"
      fetchPriority={priority ? "high" : "auto"}
      fill
      loading={priority ? "eager" : "lazy"}
      onError={() => setFailed(true)}
      sizes={priority ? "100vw" : "(max-width: 720px) 34vw, 18vw"}
      src={src}
      unoptimized
    />
  );
}

export function Hero({
  artwork = [],
  children,
  onFocusCapture,
  description,
  eyebrow,
  primaryAction,
  secondaryAction,
  title,
  compact = false,
}: HeroProperties) {
  const unique = [...new Set(artwork)];
  const layout = unique.length >= 3 ? "wall" : unique.length > 0 ? "billboard" : "brand";
  // Repeat a short list so the wall always fills its grid without gaps.
  const wall =
    layout === "wall"
      ? Array.from({ length: 12 }, (_, index) => unique[index % unique.length]!)
      : [];
  return (
    <section
      aria-labelledby="ayin-hero-title"
      className={`${styles.hero} ${compact ? styles.compact : ""}`}
      data-hero-layout={layout}
      onFocusCapture={onFocusCapture}
    >
      <div aria-hidden="true" className={styles.visual}>
        {layout === "billboard" ? (
          <div className={styles.billboard}>
            <HeroImage key={unique[0]} priority src={unique[0]!} />
          </div>
        ) : layout === "wall" ? (
          <div className={styles.wall}>
            {wall.map((source, index) => (
              <span className={styles.tile} key={`${source}-${index}`}>
                <HeroImage priority={false} src={source} />
              </span>
            ))}
          </div>
        ) : (
          <>
            <div className={styles.orbit} />
            <div className={styles.core} />
          </>
        )}
      </div>
      <div className={styles.copy}>
        {eyebrow ? <p className={styles.eyebrow}>{eyebrow}</p> : null}
        <h1
          data-long-title={title.length > 60 ? "true" : undefined}
          dir="auto"
          id="ayin-hero-title"
        >
          {title}
        </h1>
        <p className={styles.description} dir="auto">
          {description}
        </p>
        {primaryAction || secondaryAction ? (
          <div className={styles.actions}>
            {primaryAction ? (
              <Link
                className={styles.primary}
                data-icon={primaryAction.icon}
                data-tv-focus-id="hero-primary"
                data-tv-focusable="true"
                href={primaryAction.href}
              >
                {primaryAction.label}
              </Link>
            ) : null}
            {secondaryAction ? (
              <Link
                className={styles.secondary}
                data-tv-focus-id="hero-secondary"
                data-tv-focusable="true"
                href={secondaryAction.href}
              >
                {secondaryAction.label}
              </Link>
            ) : null}
          </div>
        ) : null}
        {children ? <div className={styles.status}>{children}</div> : null}
      </div>
    </section>
  );
}
