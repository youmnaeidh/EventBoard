import { expect, test, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";

const apiOrigin = process.env.E2E_API_URL ?? "http://localhost:4000";
const tokenKey = "eventboard-demo-access-token";

// Before cutover, serve only the built frontend in the browser's expected Pages
// origin. API requests still reach the real Render services and Neon database.
test.beforeEach(async ({ page, baseURL }) => {
  if (!process.env.E2E_PAGES_ARTIFACT) return;
  const root = resolve(process.env.E2E_PAGES_ARTIFACT);
  const base = new URL(baseURL!);
  const types: Record<string, string> = {
    ".html": "text/html", ".js": "application/javascript", ".css": "text/css",
    ".json": "application/json", ".svg": "image/svg+xml", ".png": "image/png",
    ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp",
    ".woff": "font/woff", ".woff2": "font/woff2", ".mp4": "video/mp4",
    ".ico": "image/x-icon"
  };
  await page.route(`${base.origin}${base.pathname}**`, async route => {
    const pathname = decodeURIComponent(new URL(route.request().url()).pathname);
    const file = resolve(root, pathname.slice(base.pathname.length) || "index.html");
    if (!file.startsWith(root + sep)) {
      await route.fulfill({ status: 403 });
      return;
    }
    try {
      const body = await readFile(file);
      await route.fulfill({ status: 200, contentType: types[extname(file)] ?? "application/octet-stream", body });
    } catch {
      await route.fulfill({ status: 404, body: "Asset not found" });
    }
  });
});

async function login(page: Page, role: "attendee" | "organizer" = "attendee") {
  await page.goto("#/login");
  await page.getByRole("button", { name: role === "organizer" ? "جرّب كمنظّم" : "جرّب كحاضر" }).click();
  await expect(page.locator(".avatar-btn")).toBeVisible();
}

test("Pages base path loads images, video, fonts and hash deep links", async ({ page }, info) => {
  const failedAssets: string[] = [];
  page.on("response", r => {
    if (r.url().includes("/EventBoard/assets/") && r.status() >= 400) failedAssets.push(r.url());
  });
  await page.goto("./");
  await expect(page.getByRole("heading", { level: 1 })).toContainText("المدينة المنورة");
  await expect(page.locator(".hero video source")).toHaveAttribute("src", "/EventBoard/assets/video/madinah-intro.mp4");
  expect(await page.evaluate(async () => (await fetch("assets/video/madinah-intro.mp4")).ok)).toBeTruthy();
  await expect(page.locator(".row:not(.row-skel)").first()).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: info.outputPath("home-desktop.png"), fullPage: true });
  await page.goto("#/events/madinah-nights");
  await expect(page.locator(".detail-title")).toBeVisible();
  await page.reload();
  await expect(page.locator(".detail-title")).toContainText("ليالي");
  expect(failedAssets).toEqual([]);
});

test("bearer login persists after reload and logout clears it without cookies", async ({ page }) => {
  const calls: { authorization?: string; cookie?: string }[] = [];
  page.on("request", r => {
    if (r.url() === `${apiOrigin}/api/auth/me`) calls.push(r.headers());
  });
  await login(page);
  await page.reload();
  await expect(page.locator(".avatar-btn")).toBeVisible();
  expect(calls.some(h => h.authorization?.startsWith("Bearer "))).toBeTruthy();
  expect(calls.every(h => !h.cookie)).toBeTruthy();
  await page.locator(".avatar-btn").click();
  await page.getByRole("button", { name: "تسجيل الخروج" }).click();
  await expect(page.locator(".avatar-btn")).toHaveCount(0);
  expect(await page.evaluate(k => sessionStorage.getItem(k) === null, tokenKey)).toBe(true);
  await page.reload();
  await expect(page.locator(".avatar-btn")).toHaveCount(0);
});

test("cross-origin registration, favourites, booking, ticket and cancellation", async ({ page }) => {
  await page.goto("#/register");
  await page.getByLabel("الاسم", { exact: true }).fill("اختبار النشر");
  await page.getByLabel("البريد الإلكتروني").fill(`pages-${Date.now()}@example.test`);
  await page.getByLabel("كلمة المرور").fill("Pages-test-Password1!");
  await page.getByRole("button", { name: "إنشاء الحساب", exact: true }).click();
  await expect(page.locator(".avatar-btn")).toBeVisible();
  const token = await page.evaluate(k => sessionStorage.getItem(k), tokenKey);
  expect(token).toBeTruthy();
  await expect(page).not.toHaveURL(/#\/register/);
  const result = await page.request.get(`${apiOrigin}/api/events?booking=true&limit=100`, {
    headers: { authorization: `Bearer ${token}` }
  });
  expect(result.ok()).toBeTruthy();
  const events = (await result.json()).events as { slug: string; seatsLeft: number | null; status: string }[];
  const event = events.find(e => e.status === "upcoming" && (e.seatsLeft ?? 0) >= 2);
  expect(event, "the seeded catalogue must contain a bookable event").toBeTruthy();
  await page.goto(`#/events/${event!.slug}`);
  await expect(page.locator("h1.detail-title")).toBeVisible({ timeout: 20_000 });
  const fav = page.locator(".detail-actions .fav-labeled").first();
  await expect(fav).toHaveAttribute("aria-pressed", "false");
  const savedFavorite = page.waitForResponse(r => r.url().endsWith("/favorite") && r.request().method() === "PUT");
  await fav.click();
  expect((await savedFavorite).ok()).toBeTruthy();
  await expect(fav).toHaveAttribute("aria-pressed", "true");
  await page.reload();
  await expect(fav).toHaveAttribute("aria-pressed", "true");
  await page.getByRole("button", { name: "احجز الآن", exact: true }).click();
  await expect(page.getByText("حجزك مؤكد")).toBeVisible();
  await expect(page.locator(".ticket-code")).toHaveText(/EB-[A-Z0-9]{4}-[A-Z0-9]{4}/);
  await page.reload();
  await expect(page.getByText("حجزك مؤكد")).toBeVisible();
  page.once("dialog", d => d.accept());
  await page.getByRole("button", { name: "إلغاء الحجز" }).click();
  await expect(page.getByRole("button", { name: "احجز الآن", exact: true })).toBeVisible();
});

test("organizer dashboard and live AI forecast work across origins", async ({ page }, info) => {
  await login(page, "organizer");
  await expect(page.getByRole("heading", { name: "فعالياتي" })).toBeVisible();
  await expect(page.locator(".data-table tbody tr").first()).toBeVisible();
  await page.screenshot({ path: info.outputPath("organizer-desktop.png"), fullPage: true });
  const forecast = page.waitForResponse(r => r.url().endsWith("/api/organizer/forecast") && r.request().method() === "POST");
  await page.goto("#/organizer/events/new");
  const response = await forecast;
  expect(response.ok()).toBeTruthy();
  const body = await response.json();
  expect(body.expectedBookings).toBeGreaterThanOrEqual(0);
  await expect(page.locator(".forecast-hero > b")).toBeVisible();
  await expect(page.locator(".forecast-note")).toContainText("تجريبية");
});

test("@mobile Pages layout fits narrow screens and preserves navigation", async ({ page }, info) => {
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    for (const route of ["#/", "#/events", "#/events/madinah-nights", "#/login"]) {
      await page.goto(route);
      await expect(page.locator("main")).toBeVisible();
      if (route === "#/events") await expect(page.locator(".row:not(.row-skel)").first()).toBeVisible();
      if (route.includes("madinah-nights")) await expect(page.locator(".detail-title")).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), `${width} ${route}`).toBeLessThanOrEqual(1);
    }
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("#/events/madinah-nights");
  await page.locator(".mobile-cta a").click();
  await expect(page).toHaveURL(/#\/events\/madinah-nights$/);
  await expect(page.locator("#booking")).toBeFocused();
  const skip = page.getByRole("link", { name: "تخطّي إلى المحتوى" });
  await skip.focus();
  await skip.click();
  await expect(page.locator("main")).toBeFocused();
  await expect(page).toHaveURL(/#\/events\/madinah-nights$/);
  await page.goto("#/");
  await page.screenshot({ path: info.outputPath("home-mobile.png"), fullPage: true });
  await page.getByRole("button", { name: "القائمة" }).click();
  await page.getByRole("navigation", { name: "التنقل", exact: true }).getByRole("link", { name: "الفعاليات", exact: true }).click();
  await expect(page).toHaveURL(/#\/events$/);
});

test("workshop search separates unrelated alternatives from subject matches", async ({ page }) => {
  await page.goto("#/events?q=" + encodeURIComponent("ورشة فخار"));
  await expect(page.getByRole("heading", { name: "نتائج البحث" })).toBeVisible();
  await expect(page.locator(".events-page .rows article, .events-page .empty").first()).toBeVisible({ timeout: 20_000 });
  for (const title of ["ورشة الزراعة المنزلية", "ورشة الخط العربي للمبتدئين", "ورشة التصوير بالجوال"]) {
    await expect(page.getByRole("heading", { name: title, exact: true })).toHaveCount(0);
  }
});
