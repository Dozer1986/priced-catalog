import { test, expect, type Locator, type Page } from '@playwright/test';
import fs from 'node:fs';

// Minimal valid 1x1 PNG (67 bytes)
const PNG_A = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const PNG_B = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
};

interface MockJobState {
  id: string;
  job: {
    title: string;
    client: string;
    wishes: string;
    area: string;
    taped_lengths: { what: string; inches: number }[];
    pays_travel: boolean;
    created: string;
  };
  status: {
    step: string;
    state: string;
    message: string;
    updated: string;
    confirmed?: boolean;
    history: { step: string; started: string; ended: string; ok: boolean; message: string }[];
  };
  photos: string[];
  uploadedBytes: Record<string, Buffer>;
  room: Record<string, unknown> | null;
  design: Record<string, unknown> | null;
  proof: string[];
  preview: string | null;
}

function sampleRoomJson() {
  return {
    version: 1,
    kind: 'room',
    name: 'Sample laundry',
    ceiling: { value: 96, source: 'taped' },
    walls: [
      { id: 'back', name: 'Back Wall', length: { value: 96, source: 'taped' }, turn: 90 },
      { id: 'right', name: 'Window Wall', length: { value: 84, source: 'fitted', pm: 1.8 }, turn: 90 },
      { id: 'front', name: 'Door Wall', length: { value: 96, source: 'fitted', pm: 0.6 }, turn: 90 },
    ],
    openings: [
      {
        id: 'door',
        kind: 'door',
        wall: 'front',
        at: 30,
        width: 32,
        height: 80,
        z: 0,
        source: 'fitted',
        guessed: ['at'],
        pm: { at: 0.4, width: 0.5, height: 0.4 },
      },
    ],
    things: [
      {
        id: 'sink',
        part: 'laundry_sink',
        wall: 'back',
        at: 4,
        z: 0,
        size: [24, 24, 34],
        source: 'fitted',
        pm: { at: 0.3, z: 0.1, size: [0.4, 0.4, 0.4] },
      },
    ],
  };
}

function sampleDesignJson() {
  return {
    version: 1,
    title: 'Sample laundry',
    options: [
      {
        id: 'shelf',
        group: 'over_sink',
        name: 'Two open shelves',
        text: 'Natural wood on black brackets.',
        hours: 2,
        materials: 110,
        work: 'skilled',
        drying_days: 0,
        parts: [{ part: 'shelf', wall: 'back', at: 4, z: 54, size: [24, 10, 1.5] }],
      },
      {
        id: 'tile',
        name: 'Backsplash tile',
        text: 'White subway tile behind the sink.',
        hours: 4,
        materials: 240,
        work: 'specialty',
        drying_days: 1,
      },
    ],
    looks: [{ name: 'Base', options: ['shelf', 'tile'] }],
    views: [{ id: 'main', name: 'Main', eye: [48, 70, 60], look_at: [48, 0, 44], fov: 75, size: [1200, 900] }],
    stops: [{ id: 'mid', name: 'Center', eye: [48, 42, 60] }],
  };
}

async function assertNoSidewaysScroll(page: Page) {
  const dims = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
  expect(dims.scrollWidth).toBeLessThanOrEqual(dims.innerWidth);
}

async function assertInputsAtLeast16px(page: Page) {
  const sizes = await page.locator('#studio-root input, #studio-root select, #studio-root textarea').evaluateAll((els) =>
    els
      .filter((el) => (el as HTMLElement).offsetParent !== null)
      .map((el) => parseFloat(getComputedStyle(el).fontSize)),
  );
  for (const size of sizes) {
    expect(size).toBeGreaterThanOrEqual(16);
  }
}

async function assertAllButtonsCornerHitboxes(page: Page) {
  const buttons = page.locator('header .tabs button, #studio-root button, #studio-root a.btn, #studio-root summary');
  const count = await buttons.count();
  for (let i = 0; i < count; i++) {
    const btn = buttons.nth(i);
    if (!(await btn.isVisible()) || (await btn.isDisabled())) continue;
    await btn.scrollIntoViewIfNeeded();
    const box = await btn.boundingBox();
    expect(box).not.toBeNull();
    if (!box || box.width < 10 || box.height < 10) continue;
    const corners: [number, number][] = [
      [box.x + 3, box.y + 3],
      [box.x + box.width - 3, box.y + 3],
      [box.x + 3, box.y + box.height - 3],
      [box.x + box.width - 3, box.y + box.height - 3],
    ];
    for (const [cx, cy] of corners) {
      const hit = await btn.evaluate(
        (el, [x, y]) => {
          const target = document.elementFromPoint(x, y);
          return target !== null && (target === el || el.contains(target));
        },
        [cx, cy] as const,
      );
      expect(hit, `corner (${cx}, ${cy}) missed button ${await btn.innerText()}`).toBe(true);
    }
  }
}

async function clickBottomRightCorner(page: Page, locator: Locator) {
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.click(box!.x + box!.width - 3, box!.y + box!.height - 3);
}

async function clickTopLeftCorner(page: Page, locator: Locator) {
  await locator.scrollIntoViewIfNeeded();
  const box = await locator.boundingBox();
  expect(box).not.toBeNull();
  await page.mouse.click(box!.x + 3, box!.y + 3);
}

test('studio: full flow on 390px phone with failed upload retry, screenshots, corner clicks, and rebuild', async ({ page }) => {
  fs.mkdirSync('/tmp/studio-shots', { recursive: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    localStorage.setItem(
      'kamotec_sync_creds',
      JSON.stringify({ url: 'http://127.0.0.1:59999/kamotec-time', username: 'kamotec', password: 'pw' }),
    );
  });

  const jobs = new Map<string, MockJobState>();
  let failNextSlot2 = true;
  let lastConfirmPayload: unknown = null;
  let lastDesignPut: unknown = null;
  let workingPolls = 0;

  await page.route('http://127.0.0.1:8470/**', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const method = req.method();
    if (method === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: CORS });
      return;
    }
    expect(req.headers()['authorization']).toBe(`Basic ${Buffer.from('kamotec:pw').toString('base64')}`);

    const path = url.pathname;
    if (method === 'POST' && path === '/jobs') {
      const body = req.postDataJSON() as MockJobState['job'];
      const id = 'sample-laundry-20261230-abcd';
      const st: MockJobState = {
        id,
        job: {
          title: body.title,
          client: '',
          wishes: body.wishes ?? '',
          area: body.area,
          taped_lengths: body.taped_lengths ?? [],
          pays_travel: body.pays_travel ?? true,
          created: '2026-12-30T12:00:00Z',
        },
        status: { step: 'intake', state: 'waiting', message: 'Upload at least 4 photos and start the job.', updated: '2026-12-30T12:00:00Z', history: [] },
        photos: [],
        uploadedBytes: {},
        room: null,
        design: null,
        proof: [],
        preview: null,
      };
      jobs.set(id, st);
      await route.fulfill({ status: 201, headers: CORS, json: { id, job: st.job, status: st.status } });
      return;
    }

    const photoPut = path.match(/^\/jobs\/([^/]+)\/photos\/([^/]+)$/);
    if (method === 'PUT' && photoPut) {
      const job = jobs.get(photoPut[1]!)!;
      const slot = photoPut[2]!;
      if (slot === '2' && failNextSlot2) {
        failNextSlot2 = false;
        await route.fulfill({ status: 500, headers: CORS, json: { error: 'Temporary upload error.' } });
        return;
      }
      const fname = `photo_${slot.padStart(2, '0')}.png`;
      const raw = req.postDataBuffer() ?? Buffer.alloc(0);
      job.uploadedBytes[fname] = raw;
      if (!job.photos.includes(fname)) job.photos.push(fname);
      await route.fulfill({ status: 200, headers: CORS, json: { photo: fname, size: [1, 1], count: job.photos.length } });
      return;
    }

    const jobMatch = path.match(/^\/jobs\/([^/]+)$/);
    if (jobMatch) {
      const job = jobs.get(jobMatch[1]!);
      if (!job) {
        await route.fulfill({ status: 404, headers: CORS, json: { error: 'Job not found.' } });
        return;
      }
      if (method === 'GET') {
        if (job.status.state === 'queued' || job.status.state === 'running') {
          workingPolls++;
          if (job.status.step === 'observe') {
            job.status = {
              step: 'confirm',
              state: 'waiting',
              message: 'Review proof pictures and confirm measurements.',
              updated: '2026-12-30T12:01:00Z',
              history: [{ step: 'observe', started: '2026-12-30T12:00:10Z', ended: '2026-12-30T12:00:40Z', ok: true, message: 'Observed.' }],
            };
            job.room = sampleRoomJson();
            job.proof = ['photo_01.png', 'photo_02.png'];
          } else if (job.status.step === 'design') {
            job.status = {
              step: 'ready',
              state: 'ready',
              message: 'Preview is ready.',
              updated: '2026-12-30T12:05:00Z',
              confirmed: true,
              history: job.status.history,
            };
            job.design = sampleDesignJson();
            job.preview = 'site/index.html';
          }
        }
        await route.fulfill({
          status: 200,
          headers: CORS,
          json: {
            id: job.id,
            job: job.job,
            status: job.status,
            photos: job.photos,
            room: job.room,
            design: job.design,
            proof: job.proof,
            files: {
              proof: job.proof,
              site: job.status.state === 'ready' ? ['index.html'] : [],
              doc: job.status.state === 'ready' ? ['proposal.pdf'] : [],
            },
            preview: job.preview,
          },
        });
        return;
      }
      if (method === 'PUT') {
        const body = req.postDataJSON() as MockJobState['job'];
        job.job = { ...job.job, ...body };
        await route.fulfill({ status: 200, headers: CORS, json: { id: job.id, job: job.job, status: job.status } });
        return;
      }
    }

    const startMatch = path.match(/^\/jobs\/([^/]+)\/start$/);
    if (method === 'POST' && startMatch) {
      const job = jobs.get(startMatch[1]!)!;
      job.status = { step: 'observe', state: 'queued', message: 'Queued for observation.', updated: '2026-12-30T12:00:05Z', history: [] };
      await route.fulfill({ status: 200, headers: CORS, json: { status: job.status } });
      return;
    }

    const confirmMatch = path.match(/^\/jobs\/([^/]+)\/confirm$/);
    if (method === 'POST' && confirmMatch) {
      const job = jobs.get(confirmMatch[1]!)!;
      lastConfirmPayload = req.postDataJSON();
      job.status = {
        step: 'design',
        state: 'queued',
        message: 'Re-solving room with updated measurements.',
        updated: '2026-12-30T12:02:00Z',
        confirmed: true,
        history: job.status.history,
      };
      await route.fulfill({ status: 200, headers: CORS, json: { status: job.status, room: job.room, re_solve: true } });
      return;
    }

    const designPutMatch = path.match(/^\/jobs\/([^/]+)\/design$/);
    if (method === 'PUT' && designPutMatch) {
      const job = jobs.get(designPutMatch[1]!)!;
      lastDesignPut = req.postDataJSON();
      job.design = lastDesignPut as Record<string, unknown>;
      job.status = { step: 'prices', state: 'queued', message: 'Design saved; updating prices and rendering.', updated: '2026-12-30T12:06:00Z', history: job.status.history };
      await route.fulfill({ status: 200, headers: CORS, json: { status: job.status, design: job.design } });
      return;
    }

    if (method === 'GET' && path.includes('/files/proof/')) {
      await route.fulfill({ status: 200, headers: { ...CORS, 'Content-Type': 'image/png' }, body: PNG_B });
      return;
    }
    if (method === 'GET' && path.endsWith('/files/site/index.html')) {
      await route.fulfill({
        status: 200,
        headers: { ...CORS, 'Content-Type': 'text/html; charset=utf-8' },
        body: '<!doctype html><html><body><h1>Sample Laundry Preview</h1><p>$1,250 · 2 working days</p></body></html>',
      });
      return;
    }
    if (method === 'GET' && path.endsWith('/files/doc/proposal.pdf')) {
      await route.fulfill({
        status: 200,
        headers: { ...CORS, 'Content-Type': 'application/pdf' },
        body: Buffer.from('%PDF-1.4\n%Mock PDF\n'),
      });
      return;
    }

    await route.fulfill({ status: 404, headers: CORS, json: { error: 'Not found.' } });
  });

  const dialogAnswer = 'Sample laundry';
  const confirmDialogs: string[] = [];
  page.on('dialog', (d) => {
    if (d.type() === 'confirm') {
      confirmDialogs.push(d.message());
      return d.dismiss();
    }
    return d.accept(dialogAnswer);
  });
  await page.goto('/priced-catalog/room-design.html');
  await page.getByRole('button', { name: 'New room' }).click();
  await clickTopLeftCorner(page, page.getByRole('button', { name: '5 Studio' }));

  // State 1: refuse Start when photos and taped length are missing
  await clickBottomRightCorner(page, page.getByRole('button', { name: 'Start', exact: true }));
  await expect(page.getByRole('alert')).toContainText('Add at least one taped length before starting.');

  await page.getByLabel('Wishes').fill('Open shelves above the sink');
  await page.getByLabel('What was taped').fill('Back wall');
  await page.getByLabel('Taped length').fill(`8' 0"`);

  // Upload 4 photos at once; slot 2 fails first and is retried
  const fileInput = page.locator('#studio-root input[type="file"][multiple]');
  await fileInput.setInputFiles([
    { name: 'shot1.png', mimeType: 'image/png', buffer: PNG_A },
    { name: 'shot2.png', mimeType: 'image/png', buffer: PNG_B },
    { name: 'shot3.png', mimeType: 'image/png', buffer: PNG_A },
    { name: 'shot4.png', mimeType: 'image/png', buffer: PNG_B },
  ]);

  const retryBtn = page.getByRole('button', { name: 'Retry' });
  await expect(retryBtn).toBeVisible();
  await expect(page.getByText('3 of 4 minimum photos uploaded')).toBeVisible();
  await clickBottomRightCorner(page, retryBtn);
  await expect(page.getByText('4 of 4 minimum photos uploaded')).toBeVisible();

  // Verify original bytes (no re-encoding / shrinking)
  const storedJob = Array.from(jobs.values())[0]!;
  expect(storedJob.uploadedBytes['photo_01.png']).toEqual(PNG_A);
  expect(storedJob.uploadedBytes['photo_02.png']).toEqual(PNG_B);

  await assertNoSidewaysScroll(page);
  await assertInputsAtLeast16px(page);
  await assertAllButtonsCornerHitboxes(page);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: '/tmp/studio-shots/01-intake.png', fullPage: true });

  // Half-finished upload survives reloading the page
  await page.reload();
  await clickTopLeftCorner(page, page.getByRole('button', { name: '5 Studio' }));
  await expect(page.getByText('4 of 4 minimum photos uploaded')).toBeVisible();

  // Start -> State 2 (Working)
  await clickBottomRightCorner(page, page.getByRole('button', { name: 'Start', exact: true }));
  await expect(page.getByText('Queued — since')).toBeVisible();
  await expect(page.getByText('Read photos')).toBeVisible();
  await assertNoSidewaysScroll(page);
  await assertAllButtonsCornerHitboxes(page);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: '/tmp/studio-shots/02-working.png', fullPage: true });

  // Wait for 5s poll to advance into State 3 (Confirm)
  await expect(page.getByRole('heading', { name: 'Please tape these' })).toBeVisible({ timeout: 9000 });
  expect(workingPolls).toBeGreaterThanOrEqual(1);

  // Guessed and >1" pm come first under "Please tape these"
  const tapeSection = page.locator('#studio-root section', { has: page.getByRole('heading', { name: 'Please tape these' }) });
  await expect(tapeSection).toContainText('door (door) — from wall start');
  await expect(tapeSection).toContainText('Window Wall (right)');
  await expect(tapeSection).toContainText('guessed');
  await expect(tapeSection).toContainText('± 1.8"');

  // Tap proof picture (3px inside corner) to enlarge, then close
  const proofTile = page.locator('.studio-proof-tile').first();
  await expect(proofTile.locator('img')).toBeVisible();
  await clickBottomRightCorner(page, proofTile);
  await expect(page.getByRole('dialog')).toBeVisible();
  await clickTopLeftCorner(page, page.getByRole('button', { name: 'Close' }));
  await expect(page.getByRole('dialog')).toHaveCount(0);

  await assertNoSidewaysScroll(page);
  await assertInputsAtLeast16px(page);
  await assertAllButtonsCornerHitboxes(page);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: '/tmp/studio-shots/03-confirm.png', fullPage: true });

  // The long list stays folded until any point of its bar is tapped
  const fold = page.locator('#studio-root summary');
  await expect(page.getByLabel('Ceiling height')).toBeHidden();
  await clickBottomRightCorner(page, fold);
  await expect(page.getByLabel('Ceiling height')).toBeVisible();
  await clickBottomRightCorner(page, fold);

  // Lines are off: back to the photos and details, which are still there, and out again
  await clickBottomRightCorner(page, page.getByRole('button', { name: 'Change photos or details' }));
  await expect(page.getByRole('button', { name: 'Start again' })).toBeVisible();
  await expect(page.getByText('4 of 4 minimum photos uploaded')).toBeVisible();
  await assertAllButtonsCornerHitboxes(page);
  await clickTopLeftCorner(page, page.getByRole('button', { name: 'Back', exact: true }));

  // Clicking Confirm with nothing typed asks once and stays if cancelled
  await clickBottomRightCorner(page, page.getByRole('button', { name: 'Confirm', exact: true }));
  expect(confirmDialogs).toEqual(['Go on with fitted numbers? The price stays an estimate.']);
  await expect(page.getByRole('heading', { name: 'Please tape these' })).toBeVisible();

  // Confirm only one typed number
  await page.getByLabel('Window Wall (right)').fill(`7' 10"`);
  await clickBottomRightCorner(page, page.getByRole('button', { name: 'Confirm', exact: true }));
  await expect(page.getByText('Queued — since')).toBeVisible();
  expect(lastConfirmPayload).toEqual({ numbers: { 'wall.right': 94 } });

  // Poll advances into State 5 (Ready)
  const previewLink = page.getByRole('link', { name: 'Open preview' });
  await expect(previewLink).toBeVisible({ timeout: 9000 });
  await expect(previewLink).toHaveAttribute('href', /^blob:/);
  const pdfLink = page.getByRole('link', { name: 'PDF' });
  await expect(pdfLink).toHaveAttribute('href', /^blob:/);
  await expect(page.getByText('A rebuild takes 10 to 60 minutes.')).toBeVisible();

  await assertNoSidewaysScroll(page);
  await assertInputsAtLeast16px(page);
  await assertAllButtonsCornerHitboxes(page);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: '/tmp/studio-shots/05-ready.png', fullPage: true });

  // Open preview link via corner click
  const [popup] = await Promise.all([
    page.waitForEvent('popup'),
    clickBottomRightCorner(page, previewLink),
  ]);
  await expect(popup.locator('h1')).toHaveText('Sample Laundry Preview');
  await popup.close();

  // Edit an option and Save and rebuild -> State 2
  await page.getByLabel('Hours').first().fill('3.5');
  await clickBottomRightCorner(page, page.getByRole('button', { name: 'Save and rebuild' }));
  await expect(page.getByText('Queued — since')).toBeVisible();
  expect((lastDesignPut as { options: { hours: number }[] }).options[0]!.hours).toBe(3.5);
});

test('studio: failed state at 390px and 1280px, plus Try again', async ({ page }) => {
  fs.mkdirSync('/tmp/studio-shots', { recursive: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    localStorage.setItem(
      'kamotec_sync_creds',
      JSON.stringify({ url: 'http://127.0.0.1:59999/kamotec-time', username: 'kamotec', password: 'pw' }),
    );
  });

  let state = 'failed';
  await page.route('http://127.0.0.1:8470/**', async (route) => {
    const req = route.request();
    const path = new URL(req.url()).pathname;
    if (req.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: CORS });
      return;
    }
    if (req.method() === 'GET' && path === '/jobs/failed-job-1') {
      await route.fulfill({
        status: 200,
        headers: CORS,
        json: {
          id: 'failed-job-1',
          job: {
            title: 'Sample bath',
            wishes: 'New vanity',
            area: 'Carmel',
            taped_lengths: [{ what: 'Ceiling', inches: 96 }],
            pays_travel: true,
          },
          status: {
            step: 'solve',
            state,
            message: 'Could not find enough corners in photo 3.',
            updated: '2026-12-30T12:10:00Z',
          },
          photos: ['photo_01.jpg', 'photo_02.jpg', 'photo_03.jpg', 'photo_04.jpg'],
        },
      });
      return;
    }
    if (req.method() === 'POST' && path === '/jobs/failed-job-1/retry') {
      state = 'queued';
      await route.fulfill({
        status: 200,
        headers: CORS,
        json: { status: { step: 'solve', state: 'queued', message: 'Retrying solve.', updated: '2026-12-30T12:11:00Z' } },
      });
      return;
    }
    await route.fulfill({ status: 404, headers: CORS, json: { error: 'Not found.' } });
  });

  await page.goto('/priced-catalog/room-design.html');
  await page.evaluate(async () => {
    const { db } = await import('/priced-catalog/src/tracker/db.ts');
    await db.put({
      _id: 'room:failed-sample',
      type: 'room',
      jobId: '',
      name: 'Sample bath',
      site: '',
      date: '2026-12-30',
      existing: { walls: [], openings: [], ceiling: { kind: 'drywall', height: 96 }, floorKind: '', points: [] },
      proposed: null,
      inspiration: [],
      requirements: [],
      decisions: [],
      design: null,
      studioJob: 'failed-job-1',
      createdAt: '2026-12-30T12:00:00Z',
    });
  });

  await expect(page.locator('#rooms')).toContainText('Sample bath');
  await clickTopLeftCorner(page, page.getByRole('button', { name: '5 Studio' }));
  await expect(page.getByText('Could not find enough corners in photo 3.')).toBeVisible();
  await assertNoSidewaysScroll(page);
  await assertInputsAtLeast16px(page);
  await assertAllButtonsCornerHitboxes(page);
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({ path: '/tmp/studio-shots/04-failed.png', fullPage: true });

  // Also verify 1280px desktop layout and button corners
  await page.setViewportSize({ width: 1280, height: 800 });
  await assertNoSidewaysScroll(page);
  await assertInputsAtLeast16px(page);
  await assertAllButtonsCornerHitboxes(page);

  await clickBottomRightCorner(page, page.getByRole('button', { name: 'Try again' }));
  await expect(page.getByText('Queued — since')).toBeVisible();
});

test('studio: poll while typing does not lose text, and worker down leaves other tabs working', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    localStorage.setItem(
      'kamotec_sync_creds',
      JSON.stringify({ url: 'http://127.0.0.1:59999/kamotec-time', username: 'kamotec', password: 'pw' }),
    );
  });

  // 1) Worker down: Studio shows plain sentence; other 4 tabs still work
  await page.route('http://127.0.0.1:8470/**', (route) => route.abort('connectionrefused'));
  await page.goto('/priced-catalog/room-design.html');
  await page.evaluate(async () => {
    const { db } = await import('/priced-catalog/src/tracker/db.ts');
    await db.put({
      _id: 'room:offline-sample',
      type: 'room',
      jobId: '',
      name: 'Offline test room',
      site: '',
      date: '2026-12-30',
      existing: { walls: [], openings: [], ceiling: { kind: 'drywall', height: 96 }, floorKind: '', points: [] },
      proposed: null,
      inspiration: [],
      requirements: [],
      decisions: [],
      design: null,
      studioJob: 'missing-worker-job',
      createdAt: '2026-12-30T12:00:00Z',
    });
  });

  await expect(page.locator('#rooms')).toContainText('Offline test room');
  await page.getByRole('button', { name: '5 Studio' }).click();
  await expect(page.getByRole('alert')).toContainText('Could not reach the Room Studio worker. Are you on the tailnet?');

  await page.getByRole('button', { name: '1 Existing room' }).click();
  await page.getByRole('button', { name: '+ Add wall' }).click();
  const wallLen = page.getByLabel('Length');
  await wallLen.fill(`10' 0"`);
  await wallLen.press('Tab');
  await expect(wallLen).toHaveValue(`10' 0"`);

  // 2) Typing in Studio is never cleared when PouchDB updates or background events arrive
  await page.getByRole('button', { name: '5 Studio' }).click();
  // Create a room with no studioJob yet so State 1 form opens
  page.on('dialog', (d) => d.accept('Typing room'));
  await page.getByRole('button', { name: 'New room' }).click();
  await page.getByRole('button', { name: '5 Studio' }).click();

  const wishes = page.getByLabel('Wishes');
  await wishes.fill('Built-in bench and coat hooks');
  // Simulate a DB update while typing
  await page.evaluate(async () => {
    const { db } = await import('/priced-catalog/src/tracker/db.ts');
    const docs = await db.allDocs({ include_docs: true, startkey: 'room:', endkey: 'room:\ufff0' });
    const target = docs.rows.find((r) => (r.doc as { name?: string })?.name === 'Typing room')?.doc as Record<string, unknown>;
    if (target) await db.put({ ...target, site: 'Updated site' });
  });
  await page.waitForTimeout(200);
  await expect(wishes).toHaveValue('Built-in bench and coat hooks');
});
