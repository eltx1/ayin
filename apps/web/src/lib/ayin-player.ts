import type { PublicSeriesContext } from "./series-catalog";

export interface AyinCaptionTrack {
  id: string;
  src: string;
  label: string;
  language: string;
  kind: "CAPTIONS" | "SUBTITLES";
  default?: boolean | undefined;
}

export interface AyinPlayerInitialPreferences {
  captionId: string | null;
  playbackRate: number;
  volume: number;
  muted: boolean;
}

export interface AyinPlayerChapter {
  id: string;
  title: string;
  startMs: number;
}

export interface AyinPlayerAdModeState {
  active: boolean;
  controlsLocked?: boolean | undefined;
  label?: string | undefined;
}

export interface AyinPlayerUpNext {
  title: string;
  detail?: string | undefined;
}

export interface AyinPlayerRenditionMetadata {
  label: string;
  height?: number | null | undefined;
  bitrateKbps?: number | null | undefined;
}

export type AyinPlayerAnalyticsEvent =
  | { type: "play"; videoId: string }
  | { type: "startup"; videoId: string; durationMs: number }
  | { type: "pause"; videoId: string; positionMs: number }
  | { type: "seek"; videoId: string; positionMs: number }
  | {
      type: "buffer";
      videoId: string;
      positionMs: number;
      durationMs?: number | undefined;
    }
  | { type: "progress_checkpoint"; videoId: string; positionMs: number }
  | { type: "complete"; videoId: string }
  | { type: "next"; videoId: string }
  | { type: "error"; videoId: string; message: string }
  | { type: "ad_mode"; videoId: string; active: boolean }
  | {
      type: "playback_protocol";
      videoId: string;
      protocol: "HLS" | "MP4";
    }
  | {
      type: "caption_change";
      videoId: string;
      trackId: string | null;
      language: string | null;
      kind: "CAPTIONS" | "SUBTITLES" | null;
    }
  | {
      type: "chapter_seek";
      videoId: string;
      chapterId: string;
      startMs: number;
    }
  | {
      type: "quality_switch";
      videoId: string;
      selection: "AUTO" | "MANUAL";
      automatic: boolean;
      rendition: AyinPlayerRenditionMetadata | null;
    }
  | {
      type: "hls_fatal";
      videoId: string;
      reason: "NETWORK" | "MEDIA" | "MANIFEST" | "STARTUP" | "UNSUPPORTED" | "OTHER";
    }
  | {
      type: "fallback_mp4";
      videoId: string;
      reason: "NETWORK" | "MEDIA" | "MANIFEST" | "STARTUP" | "UNSUPPORTED" | "OTHER";
    };

export interface AyinPlayerAnalytics {
  emit(event: AyinPlayerAnalyticsEvent): void;
}

export const noopPlayerAnalytics: AyinPlayerAnalytics = {
  emit: () => undefined,
};

export interface WatchRecommendation {
  id: string;
  title: string;
  href: string;
  durationMs: number | null;
  artworkObjectKey?: string | null;
  channelName?: string;
  channelHandle?: string;
}

export interface PublicPlaybackResponse {
  viewer: { isKids: boolean };
  video: {
    id: string;
    slug: string;
    title: string;
    description: string | null;
    durationMs: number | null;
    publishedAt: string | null;
    channel: { id: string; handle: string; name: string };
    source: { objectKey: string; mimeType: string };
    adaptiveSource: {
      objectKey: string;
      mimeType: "application/vnd.apple.mpegurl";
      renditions: Array<{
        id: string;
        label: string;
        width: number;
        height: number;
        bitrateKbps: number;
      }>;
    } | null;
    captions: Array<{
      id: string;
      objectKey: string;
      mimeType: string;
      label: string;
      language: string;
      kind: "CAPTIONS" | "SUBTITLES";
      default: boolean;
    }>;
    chapters: AyinPlayerChapter[];
    /** Creator-chosen category and tags; older API responses omit them. */
    category?: string | null;
    tags?: string[];
  };
  detail: {
    saveHook: { action: "WATCH_LATER"; available: boolean };
    commentsSlot: { reserved: boolean; enabled: boolean };
    externalAdPlacementKeys: string[];
    related: WatchRecommendation[];
    recommendations?: WatchRecommendation[];
  } & (
    | {
        contentType: "CREATOR_VIDEO" | "MOVIE" | "DOCUMENTARY";
        seriesContext?: null;
        nextEpisode?: null;
      }
    | {
        contentType: "SERIES_EPISODE";
        seriesContext: PublicSeriesContext;
        nextEpisode: PublicSeriesContext["nextEpisode"];
      }
  );
  playerPolicy: {
    progressSaveIntervalMs: number;
    completionThresholdPercent: number;
  };
}
