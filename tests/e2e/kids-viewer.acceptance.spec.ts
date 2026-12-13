import { execFileSync } from "node:child_process";
import path from "node:path";

import { expect, test } from "@playwright/test";

const API = "http://127.0.0.1:3001";
const DB_HELPER = path.resolve(process.cwd(), "tests/e2e/db-helper.mjs");

function db<T>(command: string, payload: Record<string, unknown> = {}): T {
  return JSON.parse(
    execFileSync(process.execPath, [DB_HELPER, command, JSON.stringify(payload)], {
      cwd: process.cwd(),
      env: process.env,
      encoding: "utf8",
    }),
  ) as T;
}

test.beforeEach(() => {
  db("reset");
});

test("Retired Kids hub is localized and the protected discovery API remains fail-closed", async ({
  page,
}, testInfo) => {
  db("seed-kids-surface");

  const response = await page.request.get(`${API}/public/discovery/kids`);
  expect(response.ok()).toBe(true);
  const home = (await response.json()) as {
    policy: { mode: string; socialCommunity: { enabled: boolean } };
    rows: Array<{
      key: string;
      source: string;
      nextCursor: string | null;
      items: Array<{ title: string; href: string }>;
    }>;
  };
  const titles = home.rows.flatMap((row) => row.items.map((item) => item.title));
  expect(titles).toContain("Kids Discovery Fixture 01");
  expect(titles).not.toContain("Ordinary Discovery Fixture");
  expect(home.policy).toMatchObject({
    mode: "KIDS",
    socialCommunity: { enabled: false },
  });
  for (const row of home.rows) {
    for (const item of row.items) expect(item.href).toContain("kids=1");
  }

  const newRow = home.rows.find((row) => row.source === "NEW_ON_AYIN");
  expect(newRow?.nextCursor).toBeTruthy();
  const secondPage = await page.request.get(
    `${API}/public/discovery/kids/rows/${newRow!.key}?cursor=${newRow!.nextCursor}&limit=8`,
  );
  expect(secondPage.ok()).toBe(true);
  const secondPayload = (await secondPage.json()) as {
    items: Array<{ title: string; href: string }>;
  };
  expect(secondPayload.items.map((item) => item.title)).toContain("Kids Discovery Fixture 10");
  expect(secondPayload.items.map((item) => item.title)).not.toContain("Ordinary Discovery Fixture");
  expect(secondPayload.items.every((item) => item.href.includes("kids=1"))).toBe(true);

  const retiredRouteRequests: string[] = [];
  page.on("request", (request) => {
    if (/\/public\/discovery\/|\/ads\/page\/|\/ads\/video\//.test(request.url())) {
      retiredRouteRequests.push(request.url());
    }
  });
  for (const { route, lang, dir, width, height, title, description } of [
    {
      route: "/kids",
      lang: "en",
      dir: "ltr",
      width: 1440,
      height: 1000,
      title: "AYIN Kids is no longer available",
      description: "The separate Kids section has been retired.",
    },
    {
      route: "/ar/kids",
      lang: "ar",
      dir: "rtl",
      width: 390,
      height: 844,
      title: "قسم AYIN Kids لم يعد متاحًا",
      description: "تم إيقاف قسم الأطفال المنفصل.",
    },
  ]) {
    await page.setViewportSize({ width, height });
    const retiredResponse = await page.goto(`${route}?lang=${lang}`);
    expect(retiredResponse?.ok()).toBe(true);
    expect(new URL(page.url()).pathname).toBe(route);
    await expect(page.locator("html")).toHaveAttribute("dir", dir);
    const main = page.getByRole("main");
    await expect(main.getByRole("heading", { level: 1, name: title })).toBeVisible();
    await expect(main.getByText(description, { exact: true })).toBeVisible();
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/);
    await expect(main.locator("video, iframe, a[href*='/watch/']")).toHaveCount(0);
    await expect(main.getByRole("button", { name: "Load more", exact: true })).toHaveCount(0);
    for (const absent of [
      "Kids Discovery Fixture 01",
      "Kids Discovery Fixture 10",
      "Ordinary Discovery Fixture",
      "Children's privacy compliance",
      "Personalized ad targeting",
      "backend policy",
      "age-restricted content",
      "New on AYIN",
      "Recently Added",
    ]) {
      await expect(main.getByText(absent, { exact: false })).toHaveCount(0);
    }
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            document.documentElement.scrollWidth <= window.document.documentElement.clientWidth + 1,
        ),
      )
      .toBe(true);
    await page.screenshot({
      path: testInfo.outputPath(`design-kids-${width}-${lang}.png`),
      fullPage: true,
    });
  }
  expect(retiredRouteRequests).toEqual([]);
});
