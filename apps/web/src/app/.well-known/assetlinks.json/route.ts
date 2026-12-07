import { androidAssetLinks } from "@/lib/mobile-app-links";

export const dynamic = "force-dynamic";

export function GET() {
  const links = [
    ...(androidAssetLinks(process.env.ANDROID_APP_LINKS_SHA256_FINGERPRINTS) ?? []),
    ...(androidAssetLinks(
      process.env.AYIN_PLAY_APP_LINKS_SHA256_FINGERPRINTS,
      "stream.ayin.live",
    ) ?? []),
  ];
  return links.length
    ? Response.json(links, {
        headers: { "Cache-Control": "public, max-age=300", "X-Content-Type-Options": "nosniff" },
      })
    : new Response(null, { status: 404, headers: { "Cache-Control": "no-store" } });
}
