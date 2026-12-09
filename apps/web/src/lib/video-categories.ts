import type { Locale } from "./i18n/config";
import type { VideoCategory } from "./quick-upload";

interface CategoryPresentation {
  en: string;
  ar: string;
  /** Two-stop tile gradient; artwork is layered on top when available. */
  colors: readonly [string, string];
}

const presentation: Record<VideoCategory, CategoryPresentation> = {
  ENTERTAINMENT: { en: "Entertainment", ar: "ترفيه", colors: ["#7c3aed", "#db2777"] },
  MUSIC: { en: "Music", ar: "موسيقى", colors: ["#e11d48", "#f97316"] },
  SPORTS: { en: "Sports", ar: "رياضة", colors: ["#16a34a", "#0d9488"] },
  GAMING: { en: "Gaming", ar: "ألعاب", colors: ["#4f46e5", "#06b6d4"] },
  COMEDY: { en: "Comedy", ar: "كوميديا", colors: ["#f59e0b", "#ef4444"] },
  FILM_ANIMATION: {
    en: "Film & animation",
    ar: "أفلام ورسوم متحركة",
    colors: ["#b91c1c", "#7c2d12"],
  },
  NEWS: { en: "News", ar: "أخبار", colors: ["#1d4ed8", "#0f172a"] },
  PODCASTS: { en: "Podcasts", ar: "بودكاست", colors: ["#9333ea", "#4338ca"] },
  EDUCATION: { en: "Education", ar: "تعليم", colors: ["#0891b2", "#2563eb"] },
  TECHNOLOGY: { en: "Technology", ar: "تقنية", colors: ["#0ea5e9", "#6366f1"] },
  SCIENCE: { en: "Science", ar: "علوم", colors: ["#14b8a6", "#1e3a8a"] },
  FOOD: { en: "Food & cooking", ar: "طبخ وأكل", colors: ["#ea580c", "#ca8a04"] },
  TRAVEL: { en: "Travel", ar: "سفر ورحلات", colors: ["#0284c7", "#059669"] },
  LIFESTYLE: { en: "Lifestyle", ar: "أسلوب حياة", colors: ["#db2777", "#9333ea"] },
  HEALTH_FITNESS: { en: "Health & fitness", ar: "صحة ولياقة", colors: ["#65a30d", "#0f766e"] },
  BEAUTY_FASHION: { en: "Beauty & fashion", ar: "موضة وجمال", colors: ["#ec4899", "#f43f5e"] },
  KIDS_FAMILY: { en: "Kids & family", ar: "أطفال وعائلة", colors: ["#facc15", "#22c55e"] },
  AUTOS: { en: "Cars & vehicles", ar: "سيارات", colors: ["#475569", "#dc2626"] },
  BUSINESS: { en: "Business & finance", ar: "مال وأعمال", colors: ["#0f766e", "#334155"] },
  HOWTO_DIY: { en: "How-to & DIY", ar: "اعمل بنفسك", colors: ["#d97706", "#7c3aed"] },
  ANIMALS: { en: "Pets & animals", ar: "حيوانات", colors: ["#84cc16", "#a16207"] },
  ARTS_CULTURE: { en: "Arts & culture", ar: "فن وثقافة", colors: ["#a855f7", "#be123c"] },
  OTHER: { en: "Other", ar: "أخرى", colors: ["#3f3f46", "#18181b"] },
};

/** Browsing order: broad, high-demand topics first. "Other" is never a destination. */
export const browseCategories = [
  "ENTERTAINMENT",
  "MUSIC",
  "SPORTS",
  "GAMING",
  "COMEDY",
  "FILM_ANIMATION",
  "NEWS",
  "PODCASTS",
  "EDUCATION",
  "TECHNOLOGY",
  "SCIENCE",
  "FOOD",
  "TRAVEL",
  "LIFESTYLE",
  "HEALTH_FITNESS",
  "BEAUTY_FASHION",
  "KIDS_FAMILY",
  "AUTOS",
  "BUSINESS",
  "HOWTO_DIY",
  "ANIMALS",
  "ARTS_CULTURE",
] as const satisfies readonly VideoCategory[];

export type BrowseCategory = (typeof browseCategories)[number];

/** Every selectable category, in the order creators see them while uploading. */
export const uploadCategories: readonly VideoCategory[] = [...browseCategories, "OTHER"];

export function isBrowseCategory(value: unknown): value is BrowseCategory {
  return typeof value === "string" && (browseCategories as readonly string[]).includes(value);
}

export function categoryLabel(category: VideoCategory, locale: Locale): string {
  return presentation[category][locale === "ar" ? "ar" : "en"];
}

export function categoryColors(category: VideoCategory): readonly [string, string] {
  return presentation[category].colors;
}

/** URL slug: lowercase with dashes (e.g. HEALTH_FITNESS → health-fitness). */
export function categorySlug(category: BrowseCategory): string {
  return category.toLowerCase().replaceAll("_", "-");
}

export function categoryFromSlug(slug: string): BrowseCategory | null {
  const key = slug.toUpperCase().replaceAll("-", "_");
  return isBrowseCategory(key) ? key : null;
}

export function categoryPath(category: BrowseCategory): string {
  return `/category/${categorySlug(category)}`;
}
