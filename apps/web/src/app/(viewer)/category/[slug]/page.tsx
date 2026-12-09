import type { Metadata } from "next";
import { notFound } from "next/navigation";

import { CategoryFeed } from "@/components/discovery/category-feed";
import { localizedAlternates } from "@/lib/i18n/seo";
import { getRequestLocale } from "@/lib/i18n/server";
import { translatePublicDiscovery } from "@/lib/i18n/public-discovery";
import { metadataRobots } from "@/lib/seo";
import { categoryFromSlug, categoryLabel, categoryPath } from "@/lib/video-categories";

interface CategoryPageProperties {
  params: Promise<{ slug: string }>;
  searchParams: Promise<{ sort?: string | string[] }>;
}

export async function generateMetadata({ params }: CategoryPageProperties): Promise<Metadata> {
  const [{ slug }, locale] = await Promise.all([params, getRequestLocale()]);
  const category = categoryFromSlug(slug);
  if (!category) return {};
  const label = categoryLabel(category, locale);
  return {
    title: `${label} | AYIN`,
    description: translatePublicDiscovery(locale, "category.pageDescription").replace(
      "{category}",
      label,
    ),
    alternates: localizedAlternates(categoryPath(category), locale),
    robots: metadataRobots(true),
  };
}

export default async function CategoryPage({ params, searchParams }: CategoryPageProperties) {
  const [{ slug }, query] = await Promise.all([params, searchParams]);
  const category = categoryFromSlug(slug);
  if (!category) notFound();
  return (
    <CategoryFeed
      category={category}
      initialSort={query.sort === "latest" ? "latest" : "popular"}
      key={category}
    />
  );
}
