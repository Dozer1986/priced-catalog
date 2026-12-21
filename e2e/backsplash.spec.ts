import { test, expect } from '@playwright/test';

const OUT = process.env.BACKSPLASH_SHOTS;

test('backsplash: new layout from the tracker, edit it, draw an area and outlet, save a PNG, survive a reload', async ({ page }) => {
  page.on('dialog', (d) => d.accept(d.type() === 'prompt' ? 'Kitchen test' : undefined));
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));

  await page.goto('/priced-catalog/tracker.html');
  await page.getByRole('link', { name: 'Tiling' }).click();
  await expect(page).toHaveTitle(/Tiling/);
  await expect(page.getByText('No tile layouts yet')).toBeVisible();

  await page.getByRole('button', { name: 'New wall' }).first().click();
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
  await expect(page.getByText('No tile layouts yet')).toBeVisible();
  expect(errors).toEqual([]);
});

test('tiling floor: new floor with penny tile, add cutout with angled corner, change diameter, save PNG, survive reload', async ({ page }) => {
  page.on('dialog', (d) => d.accept(d.type() === 'prompt' ? 'Bathroom floor test' : undefined));
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));

  await page.goto('/priced-catalog/tracker.html');
  await page.getByRole('link', { name: 'Tiling' }).click();
  await expect(page).toHaveTitle(/Tiling/);
  await expect(page.getByText('No tile layouts yet')).toBeVisible();

  await page.getByRole('button', { name: 'New floor' }).first().click();
  await expect(page.locator('#final')).toBeVisible();
  await expect(page.locator('#cuts')).toContainText(/buy \d+ sheets/);
  await expect(page.locator('#sketch polygon[data-id]')).toHaveCount(1);
  if (OUT) await page.screenshot({ path: `${OUT}/floor-template.png`, fullPage: true });

  const buySheets = async () => Number(/buy (\d+) sheets/.exec((await page.locator('#cuts').textContent()) ?? '')?.[1]);
  const initialSheets = await buySheets();
  expect(initialSheets).toBeGreaterThan(20);

  // add a cutout and set an angled corner
  await page.getByRole('button', { name: 'Place cutout' }).click();
  const box = (await page.locator('#sketch').boundingBox())!;
  await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.5);
  await expect(page.locator('#sketch polygon[data-id]')).toHaveCount(2);

  await page.locator('[data-cutout="cornerAt"]').selectOption('tr');
  const cornerSize = page.locator('#editor [data-tape="cornerSize"]');
  await expect(cornerSize).toBeVisible();
  await cornerSize.fill('2');
  await cornerSize.press('Tab');
  await page.locator('[data-cutout="caulk"]').check();

  // switching patterns swaps in a sensible size
  const pattern = page.locator('[data-spec="pattern"]');
  await pattern.selectOption('stacked');
  await expect(page.locator('[data-tape="tileW"]')).toHaveValue('12');
  await pattern.selectOption('penny');
  await expect(page.locator('[data-tape="tileW"]')).toHaveValue('3/4');

  // change penny diameter
  const diameter = page.locator('[data-tape="tileW"]');
  await diameter.fill('1');
  await diameter.press('Tab');

  // PNG download
  const [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Save picture (PNG)' }).click()]);
  expect(dl.suggestedFilename()).toBe('Bathroom floor test.png');
  if (OUT) {
    await dl.saveAs(`${OUT}/floor-download.png`);
    await page.screenshot({ path: `${OUT}/floor-edited.png`, fullPage: true });
  }

  // survive reload
  await page.waitForTimeout(500);
  await page.reload();
  await expect(page.locator('#sketch polygon[data-id]')).toHaveCount(2);
  await expect(page.locator('[data-tape="tileW"]')).toHaveValue('1');
  await expect(page.locator('#docs option')).toHaveText(/Bathroom floor test/);

  // re-select the added cutout to confirm angled corner survived reload
  const secondCutout = page.locator('#sketch polygon[data-id]').nth(1);
  await secondCutout.click();
  await expect(page.locator('[data-cutout="cornerAt"]')).toHaveValue('tr');
  await expect(page.locator('#editor [data-tape="cornerSize"]')).toHaveValue('2');
  await expect(page.locator('[data-cutout="caulk"]')).toBeChecked();

  // delete
  await page.locator('#delete').click();
  await expect(page.getByText('No tile layouts yet')).toBeVisible();
  expect(errors).toEqual([]);
});
