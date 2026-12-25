import { test, expect } from "@playwright/test";

test("David prices a toilet swap in the running estimate", async ({ page }) => {
  await page.goto("/");

  await page.getByRole("searchbox", { name: "Search services" }).fill("toilet");
  await expect(page.getByText("2 of 38 services")).toBeVisible();

  const row = page.getByRole("listitem").filter({ has: page.getByRole("button", { name: "Toilet replacement" }) });
  await row.getByRole("button", { name: "Add" }).click();

  const estimate = page.getByRole("complementary");
  await expect(estimate.getByRole("listitem")).toHaveText(/Toilet replacement\s*\$185/);
  await expect(estimate.getByRole("definition").nth(1)).toHaveText("$185");
  await expect(estimate.getByText(/^\$15 . \$40$/)).toBeVisible();

  await estimate.getByRole("button", { name: "Remove" }).click();
  await expect(estimate.getByRole("listitem")).toHaveCount(0);
});

for (const width of [390, 1280]) {
  test(`a tap anywhere on a service row opens its details, except on Add and the source link (${width} px)`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await page.goto("/");
    const details = page.getByRole("dialog");
    const rows = page.getByRole("listitem").filter({ has: page.getByRole("button", { name: "Add", exact: true }) });
    const source = page.locator('a[href^="sources.html"]');
    const withScale = rows.filter({ hasNot: source }).first();
    const withSource = rows.filter({ has: source }).first();
    for (const row of [withScale, withSource]) {
      const box = (await row.boundingBox())!;
      const [w, h] = [box.width, box.height];
      const spots = [[6, 6], [w - 6, 6], [6, h - 6], [w - 6, h - 6], [w / 2, 6], [w / 2, h - 6]];
      const scale = await row.locator("[aria-hidden=true].w-full").filter({ visible: true }).all();
      for (const s of scale) {
        const b = (await s.boundingBox())!;
        spots.push([b.x - box.x + b.width / 2, b.y - box.y + b.height / 2]);
      }
      for (const [x, y] of spots) {
        await row.click({ position: { x: x!, y: y! } });
        await expect(details, `${x},${y}`).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(details).toBeHidden();
      }
    }

    await withScale.getByRole("button", { name: "Add" }).click();
    await expect(details).toBeHidden();
    await expect(page.getByRole("button", { name: "Add again" })).toHaveCount(1);
    await withSource.locator(source).click();
    await expect(page).toHaveURL(/sources\.html#/);
  });
}
