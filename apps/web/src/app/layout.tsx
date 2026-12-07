import type { Metadata, Viewport } from "next";
import type { ReactNode } from "react";

import { MobileRuntime } from "@/components/mobile/mobile-runtime";
import { I18nProvider } from "@/components/i18n/i18n-provider";
import { ViewportFeedback } from "@/components/platform/viewport-feedback";
import { TvPlatformRuntime } from "@/components/platform/tv-platform-runtime";
import { ServiceWorkerRegistration } from "@/components/pwa/service-worker-registration";
import { getTextDirection } from "@/lib/i18n/config";
import { getRequestLocale } from "@/lib/i18n/server";
import {
  absoluteUrl,
  AYIN_DEFAULT_DESCRIPTION,
  AYIN_DEFAULT_IMAGE,
  AYIN_NAME,
  AYIN_SITE_URL,
  metadataRobots,
  serializeJsonLd,
} from "@/lib/seo";

// Self-hosted UI fonts (served from /_next, no third-party font requests).
import "@fontsource-variable/inter";
import "@fontsource/ibm-plex-sans-arabic/400.css";
import "@fontsource/ibm-plex-sans-arabic/500.css";
import "@fontsource/ibm-plex-sans-arabic/600.css";
import "@fontsource/ibm-plex-sans-arabic/700.css";
import "./globals.css";

export const metadata: Metadata = {
  metadataBase: new URL(AYIN_SITE_URL),
  applicationName: AYIN_NAME,
  category: "entertainment",
  description: AYIN_DEFAULT_DESCRIPTION,
  icons: {
    icon: "/brand/ayin-logo-restored.png",
    apple: "/brand/ayin-logo-restored.png",
  },
  manifest: "/manifest.webmanifest",
  openGraph: {
    type: "website",
    siteName: AYIN_NAME,
    title: AYIN_NAME,
    description: AYIN_DEFAULT_DESCRIPTION,
    url: AYIN_SITE_URL,
    images: [{ url: AYIN_DEFAULT_IMAGE, alt: "AYIN" }],
  },
  robots: metadataRobots(true),
  title: {
    default: "AYIN — Watch, Stream & Discover",
    template: "%s | AYIN",
  },
  twitter: {
    card: "summary_large_image",
    title: AYIN_NAME,
    description: AYIN_DEFAULT_DESCRIPTION,
    images: [AYIN_DEFAULT_IMAGE],
  },
  ...(process.env.NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION
    ? { verification: { google: process.env.NEXT_PUBLIC_GOOGLE_SITE_VERIFICATION } }
    : {}),
};

export const viewport: Viewport = {
  colorScheme: "dark",
  viewportFit: "cover",
  themeColor: "#03030a",
};

interface RootLayoutProperties {
  children: ReactNode;
}

const siteStructuredData = {
  "@context": "https://schema.org",
  "@graph": [
    {
      "@type": "Organization",
      "@id": absoluteUrl("/#organization"),
      name: AYIN_NAME,
      url: AYIN_SITE_URL,
      logo: {
        "@type": "ImageObject",
        url: absoluteUrl("/brand/ayin-logo-restored.png"),
      },
    },
    {
      "@type": "WebSite",
      "@id": absoluteUrl("/#website"),
      url: AYIN_SITE_URL,
      name: AYIN_NAME,
      description: AYIN_DEFAULT_DESCRIPTION,
      publisher: { "@id": absoluteUrl("/#organization") },
    },
  ],
};

export default async function RootLayout({ children }: RootLayoutProperties) {
  const locale = await getRequestLocale();

  return (
    <html dir={getTextDirection(locale)} lang={locale}>
      <body>
        <I18nProvider locale={locale}>
          <script
            type="application/ld+json"
            dangerouslySetInnerHTML={{ __html: serializeJsonLd(siteStructuredData) }}
          />
          <MobileRuntime />
          <ServiceWorkerRegistration />
          <ViewportFeedback />
          <TvPlatformRuntime />
          {children}
        </I18nProvider>
      </body>
    </html>
  );
}
