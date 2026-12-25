import { test, expect } from '@playwright/test';

test.beforeEach(async ({ page, browserName }) => {
  // Playwright's Linux WebKit can't store a Blob in IndexedDB and PouchDB's startup probe for that never settles,
  // so every db call hangs. iOS Safari stores Blobs fine; make the probe fail fast so PouchDB uses base64 instead.
  if (browserName === 'webkit')
    await page.addInitScript(() => {
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value, key) {
        if (value instanceof Blob) throw new DOMException('no Blob support in this test browser', 'DataCloneError');
        return put.call(this, value, key);
      };
    });
});

test('measure: enter a flight on the phone, get checks and a cut list, survive a reload', async ({ page }) => {
  const answers = ['Cottage test', '12']; // job name, then timbers in the flight
  page.on('dialog', (d) => d.accept(answers.shift()));

  await page.goto('/priced-catalog/tracker.html');
  await page.getByRole('link', { name: 'Measure' }).click();
  await expect(page).toHaveTitle(/Handrail Measure/);
  await expect(page.getByText('No measure jobs yet')).toBeVisible();

  await page.getByRole('button', { name: 'New', exact: true }).click();
  await page.getByRole('button', { name: '2 Enter' }).click();
  await page.getByRole('button', { name: '+ Add flight' }).click();

  const rows = page.locator('table tr');
  await expect(rows).toHaveCount(13); // header + 12 timbers
  for (let i = 1; i <= 12; i++) {
    const rise = page.getByLabel(`Timber ${i} rise`, { exact: true });
    await rise.fill('5-5/8');
    await rise.press('Tab');
    if (i > 1) {
      const run = page.getByLabel(`Timber ${i} run`, { exact: true });
      await run.fill('19-7/8');
      await run.press('Tab');
    }
  }
  await expect(page.getByText(/Slope 15\.8°/)).toBeVisible();
  await expect(page.getByText('Rail height OK at every nosing')).toBeVisible();

  // A typo turns the box red and the flight waits for a real number
  const rise2 = rows.nth(2).locator('input').first();
  await rise2.fill('5 5/ 8');
  await rise2.press('Tab');
  await expect(rise2).toHaveClass(/badin/);
  await expect(page.getByText('Fill in every rise and run')).toBeVisible();
  await rise2.fill('5-5/8');
  await rise2.press('Tab');
  await expect(page.getByText(/Slope 15\.8°/)).toBeVisible();

  // The first click straight from a box counts, also while the box is still being saved
  const timbers = await rows.count();
  await rise2.fill('5-3/4');
  await page.getByRole('button', { name: '+ timber' }).click({ delay: 100 });
  await expect(rows).toHaveCount(timbers + 1);
  await rise2.fill('5-5/8');
  await page.getByRole('button', { name: '- timber' }).click({ delay: 100 });
  await expect(rows).toHaveCount(timbers);
  await expect(page.getByText(/Slope 15\.8°/)).toBeVisible();

  // A tap near any corner of a Post cell ticks its box
  const post3 = page.getByLabel('Timber 3 post', { exact: true });
  const cell = page.getByRole('cell').filter({ has: post3 });
  const { width, height } = (await cell.boundingBox())!;
  for (const [i, position] of [{ x: 2, y: 2 }, { x: width - 2, y: 2 }, { x: 2, y: height - 3 }, { x: width - 2, y: height - 3 }].entries()) {
    await cell.click({ position });
    await expect(post3).toBeChecked({ checked: i % 2 === 0 });
  }
  await post3.check();
  await page.getByRole('button', { name: 'Auto posts' }).click();
  await expect(post3).not.toBeChecked();

  // Saved in the app's database, not just on screen
  await expect(page.getByText('Sync not set up')).toBeVisible();
  await page.reload();
  await page.getByRole('button', { name: '2 Enter' }).click();
  await expect(page.getByLabel('Measure job')).toContainText('Cottage test');
  await expect(page.getByText(/Slope 15\.8°/)).toBeVisible();
  await expect(page.getByLabel('KAMO Services job')).toContainText('Not linked');

  await page.getByRole('button', { name: '3 Shop cut list' }).click();
  await expect(page.getByRole('heading', { name: /rail cut/ })).toBeVisible();
  await expect(page.getByText('Lag screws + flat washers')).toBeVisible();

  // Nothing wider than the phone screen
  for (const t of ['1 What to measure', '2 Enter', '3 Shop cut list']) {
    await page.getByRole('button', { name: t }).click();
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), t).toBeLessThanOrEqual(0);
  }

  await page.getByRole('link', { name: /KAMO Services/ }).click();
  await expect(page).toHaveTitle('KAMO Services');
});

test('measure: a job saved by the old localStorage-only page shows up once', async ({ page }) => {
  await page.goto('/priced-catalog/handrail-measure.html');
  await expect(page.getByText('No measure jobs yet')).toBeVisible();
  // The format the page used before sync (PR #4): { cur, projects } under 'handrail-measure-v1'
  await page.evaluate(() => {
    const steps = [...Array(12)].map((_, i) => ({ rise: '5-5/8', run: i ? '19-7/8' : '', post: null, note: '' }));
    const project = { name: 'Old phone job', site: 'Lake lot', date: '2026-11-01', width: '', inset: '', notes: '',
      settings: { H: '36', lo: '34', hi: '38', span: '72', back: '2-3/4', tail: '2-3/4', railH: '1-1/2', plate: '3/8', bracket: false, stack: '', trim: '1/2' },
      flights: [{ name: 'Flight 1', steps, totRise: '', totRun: '', notes: '' }] };
    // The old page made a blank 'Example job' on first open; it is not worth syncing
    const example = { ...project, name: 'Example job', site: '', flights: [] };
    localStorage.setItem('handrail-measure-v1', JSON.stringify({ cur: 0, projects: [example, project] }));
  });

  await page.reload();
  await page.getByRole('button', { name: '2 Enter' }).click();
  await expect(page.locator('select#proj option')).toHaveText(['Old phone job']);
  await expect(page.getByText(/Slope 15\.8°/)).toBeVisible();

  await expect(page.getByText('Sync not set up')).toBeVisible();
  await page.reload();
  await expect(page.locator('select#proj option')).toHaveText(['Old phone job']);
});

test('measure: what it cannot read is never called OK, and the cut list repeats a failed check', async ({ page }) => {
  const steps = [...Array(12)].map((_, i) => ({ rise: '5-5/8', run: i ? '19-7/8' : '', post: null, note: '' }));
  const flight = { name: 'Flight 1', steps, totRise: '', totRun: '', notes: '' };
  await page.goto('/priced-catalog/handrail-measure.html');
  await page.locator('input[type=file]').setInputFiles({ name: 'job.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ name: 'Porch', flights: [flight, { ...flight, name: 'Flight 2', steps: steps.map((s) => ({ ...s, rise: '' })) }] })) });
  await page.getByRole('button', { name: '2 Enter' }).click();
  const results = page.locator('#res-0');
  await expect(results).toContainText('Rail height OK at every nosing');

  // Inch mark before a fraction and leading-dot decimal are read; missing-space fraction is refused
  const trim = page.getByLabel('Post trim allowance');
  await trim.fill('.5');
  await trim.press('Tab');
  await expect(trim).not.toHaveClass(/badin/);
  const rise1 = page.locator('table tr').nth(1).locator('input').first();
  await rise1.fill('55/8');
  await rise1.press('Tab');
  await expect(rise1).toHaveClass(/badin/);
  await expect(results).toContainText('Fill in every rise and run');
  await rise1.fill('5"5/8');
  await rise1.press('Tab');
  await expect(rise1).not.toHaveClass(/badin/);
  await expect(results).toContainText('Slope 15.8°');

  await page.getByLabel('Check: total rise').first().fill('67 1/2 in');
  await page.getByLabel('Check: total rise').first().press('Tab');
  await expect(results).toContainText('re-measure');
  await expect(results).not.toContainText('Rise check OK');

  const highest = page.locator('label:has-text("Allowed") input').last();
  await highest.fill('');
  await highest.press('Tab');
  await expect(highest).toHaveClass(/badin/);
  await expect(results).toContainText('Rail height not checked');

  await page.locator('#pc-0-0').uncheck(); // no post on the bottom timber
  await page.locator('#pc-0-11').uncheck(); // no post on the top timber
  await expect(results).toContainText(/Rail runs .+ before the first post/);
  await expect(results).toContainText(/Rail runs 64-13\/16" past the last post/);

  await page.getByRole('button', { name: '3 Shop cut list' }).click();
  for (const text of ['re-measure', 'Rail height not checked', 'before the first post', 'past the last post', 'Not measured yet: Flight 2', 'Cut tube, at its centre']) await expect(page.locator('#app')).toContainText(text);
  await expect(page.getByRole('row', { name: /Rail end caps/ })).toContainText('2'); // one measured flight

  // Post-top bracket uses square top cuts, so "Cut tube" drops ", at its centre"
  await page.getByRole('button', { name: '2 Enter' }).click();
  await page.getByLabel('Rail sits on a post-top bracket').check();
  await page.getByLabel(/Bracket height/).fill('1-1/2');
  await page.getByLabel(/Bracket height/).press('Tab');
  await page.getByRole('button', { name: '3 Shop cut list' }).click();
  await expect(page.locator('th', { hasText: 'Cut tube' })).toHaveText('Cut tube');

  // A setting that goes into a length stops the list instead of counting as 0
  await page.getByRole('button', { name: '2 Enter' }).click();
  await trim.fill('1/2 in');
  await trim.press('Tab');
  await expect(results).toContainText('A design setting is blank or cannot be read');
  await page.getByRole('button', { name: '3 Shop cut list' }).click();
  await expect(page.locator('#app')).toContainText('A design setting is blank or cannot be read');
  await expect(page.locator('#app table')).toHaveCount(0);
});
