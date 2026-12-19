import { test, expect } from '@playwright/test';

const OUT = process.env.BACKSPLASH_SHOTS;

test('backsplash: new layout from the tracker, edit it, draw an area and outlet, save a PNG, survive a reload', async ({ page }) => {
  page.on('dialog', (d) => d.accept(d.type() === 'prompt' ? 'Kitchen test' : undefined));
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));

  await page.goto('/priced-catalog/tracker.html');
  await page.getByRole('link', { name: 'Backsplash' }).click();
  await expect(page).toHaveTitle(/Backsplash/);
  await expect(page.getByText('No backsplash yet')).toBeVisible();

  await page.getByRole('button', { name: 'New backsplash' }).first().click();
  await expect(page.locator('#final')).toBeVisible();
  await expect(page.locator('#cuts')).toContainText(/buy \d+ tiles/);
  // template: 3 areas + 2 outlets
  await expect(page.locator('#sketch rect[data-id]')).toHaveCount(5);
  const buy = async () => Number(/buy (\d+) tiles/.exec((await page.locator('#cuts').textContent()) ?? '')?.[1]);
  const before = await buy();
  expect(before).toBeGreaterThan(30);
  await expect(page.locator('#cuts')).toContainText('cut around outlet box');
  if (OUT) await page.screenshot({ path: `${OUT}/backsplash-template.png`, fullPage: true });

  // bad tape text is rejected and does not change the layout
  const tileW = page.locator('[data-tape="tileW"]');
  await tileW.fill('abc');
  await tileW.press('Tab');
  await expect(tileW).toHaveCSS('border-color', 'rgb(255, 107, 107)');
  expect(await buy()).toBe(before);
  await tileW.fill('0');
  await tileW.press('Tab');
  await expect(tileW).toHaveCSS('border-color', 'rgb(255, 107, 107)');
  expect(await buy()).toBe(before);

  // a 12" tile needs fewer tiles; stacked pattern accepted
  await tileW.fill('12');
  await tileW.press('Tab');
  await expect.poll(buy).toBeLessThan(before);
  await page.locator('[data-spec="pattern"]').selectOption('stacked');

  // draw a new area by dragging in the sketch
  await page.getByRole('button', { name: 'Draw area' }).click();
  const box = (await page.locator('#sketch').boundingBox())!;
  await page.mouse.move(box.x + box.width * 0.3, box.y + box.height * 0.2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.5, box.y + box.height * 0.3, { steps: 5 });
  await page.mouse.up();
  await expect(page.locator('#sketch rect[data-id]')).toHaveCount(6);
  await expect(page.locator('#editor [data-tape="w"]')).toBeVisible();

  // place an outlet, then remove it
  await page.getByRole('button', { name: 'Place outlet' }).click();
  await page.mouse.click(box.x + box.width * 0.2, box.y + box.height * 0.4);
  await expect(page.locator('#sketch rect[data-id]')).toHaveCount(7);
  await page.locator('#del-item').click();
  await expect(page.locator('#sketch rect[data-id]')).toHaveCount(6);

  await page.getByRole('button', { name: 'Select / move' }).click();
  await page.getByRole('button', { name: /Add range/ }).click();
  await expect(page.locator('#sketch rect[data-id]')).toHaveCount(7);

  // PNG download
  const [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Save picture (PNG)' }).click()]);
  expect(dl.suggestedFilename()).toBe('Kitchen test.png');
  if (OUT) {
    await dl.saveAs(`${OUT}/backsplash-download.png`);
    await page.screenshot({ path: `${OUT}/backsplash-edited.png`, fullPage: true });
  }

  // survive reload
  await page.waitForTimeout(500);
  await page.reload();
  await expect(page.locator('#sketch rect[data-id]')).toHaveCount(7);
  await expect(page.locator('[data-tape="tileW"]')).toHaveValue('12');
  await expect(page.locator('[data-spec="pattern"]')).toHaveValue('stacked');
  await expect(page.locator('#docs option')).toHaveText(/Kitchen test/);

  // delete
  await page.locator('#delete').click();
  await expect(page.getByText('No backsplash yet')).toBeVisible();
  expect(errors).toEqual([]);
});
