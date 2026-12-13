import type { Metadata } from "next";

import { PageHeader } from "@/components/ui/design-system";
import { getRequestLocale } from "@/lib/i18n/server";
import { translateKids } from "@/lib/i18n/kids";
import { absoluteUrl, metadataRobots } from "@/lib/seo";

import styles from "./kids.module.css";

export async function generateMetadata(): Promise<Metadata> {
  const locale = await getRequestLocale();
  return {
    title: translateKids(locale, "kids.retiredTitle"),
    description: translateKids(locale, "kids.retiredDescription"),
    alternates: { canonical: absoluteUrl("/kids") },
    robots: metadataRobots(false),
  };
}

export default async function KidsPage() {
  const locale = await getRequestLocale();
  const t = (key: Parameters<typeof translateKids>[1]) => translateKids(locale, key);

  return (
    <main className={styles.page}>
      <section className={styles.hero}>
        <PageHeader
          eyebrow={t("kids.eyebrow")}
          title={t("kids.retiredTitle")}
          description={t("kids.retiredDescription")}
        />
      </section>

    </main>
  );
}
