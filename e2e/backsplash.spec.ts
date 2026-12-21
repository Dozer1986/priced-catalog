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

test('tiling floor non-penny cutout accounting, cut highlight toggle, and surface switching', async ({ page }) => {
  const names = ['Stacked floor test', 'Wall switch test'];
  let idx = 0;
  page.on('dialog', (d) => d.accept(d.type() === 'prompt' ? (names[idx++] ?? 'Layout') : undefined));
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));

  await page.goto('/priced-catalog/backsplash.html');
  await expect(page.getByText('No tile layouts yet')).toBeVisible();

  // 1. Create a floor and switch from penny to stacked 12x12 on an 80x80 room
  await page.getByRole('button', { name: 'New floor' }).first().click();
  await page.locator('[data-spec="pattern"]').selectOption('stacked');
  await expect(page.locator('[data-tape="tileW"]')).toHaveValue('12');
  await expect(page.locator('[data-tape="tileH"]')).toHaveValue('12');

  await page.locator('#sketch rect[data-id]').first().click();
  await page.locator('#editor [data-tape="w"]').fill('80');
  await page.locator('#editor [data-tape="w"]').press('Tab');
  await page.locator('#editor [data-tape="h"]').fill('80');
  await page.locator('#editor [data-tape="h"]').press('Tab');

  // Move the 5" round toilet flange inside the 80x80 floor (no whole 12x12 tile dropped) -> net 44.0 sq ft (not 44.2)
  await page.locator('#sketch polygon[data-id]').first().click();
  await page.locator('#editor [data-tape="x"]').fill('50');
  await page.locator('#editor [data-tape="x"]').press('Tab');
  await page.locator('#editor [data-tape="y"]').fill('60');
  await page.locator('#editor [data-tape="y"]').press('Tab');

  const flangeSqftText = await page.locator('#cuts p').first().textContent();
  const flangeSqft = Number(/([\d.]+) sq ft/.exec(flangeSqftText ?? '')?.[1]);
  expect(flangeSqft).toBeCloseTo(44.0, 1);

  // 2. Add a 41.92x41.92 corner shower cutout with 21.92" TR chamfer and caulk
  await page.getByRole('button', { name: 'Place cutout' }).click();
  const box = (await page.locator('#sketch').boundingBox())!;
  await page.mouse.click(box.x + box.width * 0.4, box.y + box.height * 0.6);
  await expect(page.locator('#sketch polygon[data-id]')).toHaveCount(2);

  await page.locator('#editor [data-item="label"]').fill('Shower');
  await page.locator('#editor [data-item="label"]').press('Tab');
  for (const [k, val] of [['x', '0'], ['y', '0'], ['w', '41.92'], ['h', '41.92']] as const) {
    const inp = page.locator(`#editor [data-tape="${k}"]`);
    await inp.fill(val);
    await inp.press('Tab');
  }
  await page.locator('[data-cutout="cornerAt"]').selectOption('tr');
  await page.locator('#editor [data-tape="cornerSize"]').fill('21.92');
  await page.locator('#editor [data-tape="cornerSize"]').press('Tab');
  await page.locator('[data-cutout="caulk"]').check();

  // Tiles inside the shower are dropped, fixture cuts are listed, and grout is non-zero
  const cuts = page.locator('#cuts');
  await expect(cuts).toContainText('cut around fixture');
  await expect(cuts).toContainText(/1 × 1 gal pail \(~[1-9]\d* in³/);
  await expect(cuts).toContainText('Cement board 1/4" (3×5 ft)');
  await expect(cuts).toContainText('Thin-set mortar (50 lb)');
  await expect(cuts).toContainText('10.5 oz tube');
  const showerSqft = Number(/([\d.]+) sq ft/.exec((await cuts.textContent()) ?? '')?.[1]);
  expect(showerSqft).toBeLessThan(35);

  if (OUT) await page.screenshot({ path: `${OUT}/floor-stacked-shower.png`, fullPage: true });

  // Toggle "Highlight cut pieces" off and back on
  await expect(page.locator('#final rect[fill="#ff9d3b"]').first()).toBeVisible();
  await page.locator('#show-cuts').uncheck();
  await expect(page.locator('#final rect[fill="#ff9d3b"]')).toHaveCount(0);
  await page.locator('#show-cuts').check();
  await expect(page.locator('#final rect[fill="#ff9d3b"]').first()).toBeVisible();

  // Removing the shower drops back to flange-only net area (44.0), and removing the flange reaches 44.2
  await page.locator('#del-item').click();
  await expect(cuts).toContainText('44.0 sq ft');
  await page.getByRole('button', { name: 'Select / move' }).click();
  await page.locator('#sketch polygon[data-id]').first().click();
  await page.locator('#del-item').click();
  await expect(cuts).toContainText('44.2 sq ft');

  // 3. Create a wall layout alongside the floor layout and switch between them via #docs
  await page.getByRole('button', { name: 'New wall' }).click();
  await expect(page.locator('#add-range')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Place outlet' })).toBeVisible();
  await expect(cuts).not.toContainText('Cement board');

  await page.locator('#docs').selectOption({ index: 0 }); // Stacked floor test
  await expect(page.locator('#add-range')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Place cutout' })).toBeVisible();
  await expect(cuts).toContainText('Cement board');

  // Clean up both docs
  await page.locator('#delete').click();
  await page.locator('#delete').click();
  await expect(page.getByText('No tile layouts yet')).toBeVisible();
  expect(errors).toEqual([]);
});

test('tiling floor guards: invalid sheetSqft/cornerSize rejected and round vs angled corner mutually exclusive', async ({ page }) => {
  page.on('dialog', (d) => d.accept(d.type() === 'prompt' ? 'Guard test' : undefined));
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(String(e)));

  await page.goto('/priced-catalog/backsplash.html');
  await page.getByRole('button', { name: 'New floor' }).first().click();

  // Invalid sheetSqft keeps previous sheet count and flags red border
  const sheetsBefore = await page.locator('#cuts').textContent();
  const sheetSqft = page.locator('[data-spec="sheetSqft"]');
  for (const bad of ['0', '-1']) {
    await sheetSqft.fill(bad);
    await sheetSqft.press('Tab');
    await expect(sheetSqft).toHaveCSS('border-color', 'rgb(255, 107, 107)');
    expect(await page.locator('#cuts').textContent()).toBe(sheetsBefore);
  }
  await sheetSqft.fill('2');
  await sheetSqft.press('Tab');
  await expect(sheetSqft).not.toHaveCSS('border-color', 'rgb(255, 107, 107)');
  await expect(page.locator('#cuts')).toContainText('2 sq ft/sheet');

  // Round vs angled corner mutual exclusion + invalid cornerSize guard
  await page.locator('#sketch polygon[data-id]').first().click();
  await expect(page.locator('[data-cutout="round"]')).toBeChecked();
  await page.locator('[data-cutout="cornerAt"]').selectOption('bl');
  await expect(page.locator('[data-cutout="round"]')).not.toBeChecked();
  const cornerSize = page.locator('#editor [data-tape="cornerSize"]');
  await expect(cornerSize).toBeVisible();

  const cutsBeforeBadCorner = await page.locator('#cuts').textContent();
  for (const bad of ['0', '-2', 'abc']) {
    await cornerSize.fill(bad);
    await cornerSize.press('Tab');
    await expect(cornerSize).toHaveCSS('border-color', 'rgb(255, 107, 107)');
    expect(await page.locator('#cuts').textContent()).toBe(cutsBeforeBadCorner);
  }

  // Checking Round clears angled corner
  await page.locator('[data-cutout="round"]').check();
  await expect(page.locator('[data-cutout="cornerAt"]')).toHaveValue('');
  await expect(page.locator('#editor [data-tape="cornerSize"]')).toHaveCount(0);

  await page.locator('#delete').click();
  await expect(page.getByText('No tile layouts yet')).toBeVisible();
  expect(errors).toEqual([]);
});

test('tiling: a tap or slip only selects an area; dragging it once selected moves it', async ({ page }) => {
  page.on('dialog', (d) => d.accept(d.type() === 'prompt' ? 'Tap test' : undefined));
  await page.goto('/priced-catalog/backsplash.html');
  await page.getByRole('button', { name: 'New wall' }).first().click();
  const area = page.locator('#sketch rect[data-id][fill="#00e5a0"]').last();
  const id = await area.getAttribute('data-id');
  const sel = page.locator(`#sketch rect[data-id="${id}"]`);
  const drag = async (dy: number) => {
    const b = (await sel.boundingBox())!;
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
    await page.mouse.down();
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2 + dy, { steps: 5 });
    await page.mouse.up();
  };
  const y = page.locator('#editor [data-tape="y"]');

  await drag(60); // first touch with a big slip: selects only
  await expect(y).toHaveValue('0');
  await drag(4); // selected, but a jitter under the move threshold
  await expect(y).toHaveValue('0');
  await drag(60); // a deliberate drag of the selected area moves it
  await expect(y).not.toHaveValue('0');

  // a second finger during an active drag cannot clear selection, move the item, or end the drag
  const b = (await sel.boundingBox())!;
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2 + 40, { steps: 5 });
  const midSvgY = (await sel.getAttribute('y'))!;
  await page.locator('#sketch').dispatchEvent('pointerdown', { pointerId: 2, isPrimary: false, clientX: b.x + 2, clientY: b.y + 2 });
  await page.locator('#sketch').dispatchEvent('pointermove', { pointerId: 2, isPrimary: false, clientX: b.x + 2, clientY: b.y + 120 });
  await page.locator('#sketch').dispatchEvent('pointerup', { pointerId: 2, isPrimary: false, clientX: b.x + 2, clientY: b.y + 120 });
  await expect(y).toBeVisible();
  await expect(sel).toHaveAttribute('y', midSvgY);
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2 + 80, { steps: 5 });
  await expect(sel).not.toHaveAttribute('y', midSvgY);
  await page.mouse.up();
});
