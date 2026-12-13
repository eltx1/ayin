"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "@/components/i18n/i18n-provider";
import {
  ActionButton,
  ActionLink,
  DataBadge,
  MetricList,
  PageHeader,
  StatusNotice,
} from "@/components/ui/design-system";
import { studioOverviewAr, studioOverviewEn } from "@/lib/i18n/resources/studio-overview";
import { StudioRequestError } from "@/lib/studio";
import { getStudioOverviewSnapshot, type StudioOverviewSnapshot } from "@/lib/studio-overview";
import styles from "./studio-dashboard.module.css";
export function StudioDashboard() {
  const { locale, href, formatNumber } = useI18n();
  const copy = locale === "ar" ? studioOverviewAr : studioOverviewEn;
  const [data, setData] = useState<StudioOverviewSnapshot | null>(null);
  const [state, setState] = useState<"loading" | "ready" | "auth" | "error">("loading");
  const read = useRef<AbortController | null>(null);
  const load = useCallback(() => {
    read.current?.abort();
    const controller = new AbortController();
    read.current = controller;
    return getStudioOverviewSnapshot(controller.signal)
      .then((next) => {
        if (!controller.signal.aborted) {
          setData(next);
          setState("ready");
        }
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted)
          setState(error instanceof StudioRequestError && error.status === 401 ? "auth" : "error");
      });
  }, []);
  useEffect(() => {
    void load();
    return () => read.current?.abort();
  }, [load]);
  const refresh = () => {
    setData(null);
    setState("loading");
    void load();
  };
  const label = (key: string) => copy[key as keyof typeof copy];
  return (
    <div className={styles.dashboard}>
      <PageHeader
        density="compact"
        title={copy.overview}
        eyebrow={data?.channel.name ?? copy.title}
        description={copy.description}
        actions={
          state === "ready" || state === "error" ? (
            <>
              <ActionLink href={href("/upload")} tone="primary">
                {copy.upload}
              </ActionLink>
              {state === "ready" ? (
                <ActionButton tone="secondary" onClick={refresh}>
                  {copy.refresh}
                </ActionButton>
              ) : null}
            </>
          ) : undefined
        }
      />
      {state === "loading" && (
        <>
          <StatusNotice announce="polite">{copy.loading}</StatusNotice>
          <div className={styles.loadingPreview} aria-hidden="true">
            <div className={styles.loadingCounters}>
              {Array.from({ length: 5 }, (_, index) => (
                <span key={index} />
              ))}
            </div>
            <div className={styles.loadingList}>
              <span />
              <span />
              <span />
            </div>
          </div>
        </>
      )}
      {state === "auth" && (
        <StatusNotice announce="polite">
          {copy.signInRequired} <ActionLink href={href("/login")}>{copy.signIn}</ActionLink>
        </StatusNotice>
      )}
      {state === "error" && (
        <StatusNotice tone="danger" announce="assertive">
          {copy.error} <ActionButton onClick={refresh}>{copy.retry}</ActionButton>
        </StatusNotice>
      )}
      {data && (
        <>
          <div className={styles.counters}>
            <MetricList
              label={copy.counters}
              items={[
                [copy.videos, data.counters.videos],
                [copy.published, data.counters.publishedVideos],
                [copy.subscribers, data.counters.subscribers],
                [copy.comments, data.counters.comments],
                [copy.playlists, data.counters.playlists],
              ].map(([label, value]) => ({
                label: String(label),
                value: formatNumber(Number(value)),
              }))}
            />
          </div>
          <div className={styles.grid}>
            <section className={`${styles.panel} ${styles.recent}`} aria-label={copy.recent}>
              <PageHeader
                level={2}
                density="compact"
                title={copy.recent}
                actions={
                  <ActionLink tone="quiet" href={href("/studio/content")}>
                    {copy.content}
                  </ActionLink>
                }
              />
              {data.recentUploads.length ? (
                <ul className={styles.uploads}>
                  {data.recentUploads.map((video) => (
                    <li key={video.id}>
                      <span className={styles.videoMark} aria-hidden="true">
                        <svg viewBox="0 0 24 24" fill="none">
                          <rect x="3" y="5" width="18" height="14" rx="3" />
                          <path d="m10 9 5 3-5 3z" />
                        </svg>
                      </span>
                      <span dir="auto">{video.title}</span>
                      <DataBadge
                        tone={
                          video.status === "PUBLISHED"
                            ? "success"
                            : ["UPLOADING", "VALIDATING", "SCHEDULED"].includes(video.status)
                              ? "info"
                              : "neutral"
                        }
                      >
                        {label(video.status)}
                      </DataBadge>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className={styles.empty}>{copy.empty}</p>
              )}
            </section>
            <section className={styles.panel} aria-label={copy.audience}>
              <PageHeader
                level={2}
                density="compact"
                title={copy.audience}
                description={copy.audienceCopy}
              />
              <div className={styles.actions}>
                <ActionLink tone="secondary" href={href("/studio/comments")}>
                  {copy.comments}
                </ActionLink>
                <ActionLink tone="secondary" href={href("/studio/community")}>
                  {copy.community}
                </ActionLink>
                <ActionLink tone="secondary" href={href("/studio/live")}>
                  {copy.live}
                </ActionLink>
              </div>
            </section>
            <section className={styles.panel} aria-label={copy.analytics}>
              <PageHeader
                level={2}
                density="compact"
                title={copy.analytics}
                description={copy.analyticsCopy}
              />
              <ActionLink tone="secondary" href={href("/studio/analytics")}>
                {copy.analytics}
              </ActionLink>
            </section>
            <section className={styles.panel} aria-label={copy.monetization}>
              <PageHeader level={2} density="compact" title={copy.monetization} />
              <MetricList
                label={copy.monetization}
                items={[
                  { label: copy.contract, value: label(data.monetization.contractStatus) },
                  ...(data.monetization.revenueShareBps === null
                    ? []
                    : [
                        {
                          label: copy.share,
                          value: formatNumber(data.monetization.revenueShareBps / 10000, {
                            style: "percent",
                            maximumFractionDigits: 2,
                          }),
                        },
                      ]),
                ]}
              />
              <p>{copy.revenueCopy}</p>
              <ActionLink tone="secondary" href={href("/studio/monetization")}>
                {copy.monetization}
              </ActionLink>
            </section>
          </div>
          <details className={styles.panel}>
            <summary>{copy.advanced}</summary>
            <div className={styles.actions}>
              <ActionLink tone="secondary" href={href("/studio/tv")}>
                {copy.tv}
              </ActionLink>
              <ActionLink tone="secondary" href={href("/studio/channel")}>
                {copy.channel}
              </ActionLink>
              <ActionLink tone="secondary" href={href("/studio/playlists")}>
                {copy.playlists}
              </ActionLink>
              <ActionLink tone="secondary" href={href("/studio/support")}>
                {copy.support}
              </ActionLink>
            </div>
          </details>
        </>
      )}
    </div>
  );
}
