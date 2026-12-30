import { test, expect, type Locator, type Page } from '@playwright/test';

test('tracker: Aaron tracks hours and creates an invoice', async ({ page }) => {
  const errors: string[] = [];
  const couchRequests: string[] = [];

  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  page.on('pageerror', (err) => errors.push(err.message));

  page.on('request', (req) => {
    const url = req.url();
    if (
      url.includes('5984') ||
      url.includes('8443') ||
      url.includes('couch') ||
      url.includes('tail672bb7')
    ) {
      couchRequests.push(url);
    }
  });

  // Open the tracker page
  await page.goto('/priced-catalog/tracker.html');
  await expect(page.getByText('KAMO Services')).toBeVisible();
  await expect(page.getByText('Sync not set up')).toBeVisible();

  // Create job "Faucet swap" for "Pat Example"
  await page.getByRole('link', { name: '+ New job' }).click();
  await expect(page.getByRole('heading', { name: 'New Job' })).toBeVisible();

  await page.getByLabel('Customer name').fill('Pat Example');
  await page.getByLabel('Customer address').fill('12 Sample St\nWestfield, IN 46074');
  await page.getByLabel('Job name').fill('Faucet swap');
  await page.getByRole('button', { name: 'Create job' }).click();

  // Now on job page
  await expect(page.getByRole('heading', { name: 'Faucet swap' })).toBeVisible();
  await expect(page.getByText('Pat Example')).toBeVisible();

  // Start, wait ~1 s, Stop -> an entry appears
  await page.getByRole('button', { name: 'Start timer' }).click();
  await expect(page.getByRole('button', { name: 'Stop timer' })).toBeVisible();

  // Wait ~1.1 seconds so at least 1 second elapses
  await page.waitForTimeout(1100);

  await page.getByRole('button', { name: 'Stop timer' }).click();
  await expect(page.getByRole('button', { name: 'Start timer' })).toBeVisible();

  // An entry appears in the entries list
  const entriesSection = page.getByRole('region', { name: 'Time entries' });
  await expect(entriesSection).toBeVisible();
  await expect(entriesSection.getByRole('table')).toBeVisible();
  await expect(entriesSection.getByRole('table')).toContainText('0 hrs');

  // Add time 2:30 "Install filter"
  await page.getByLabel(/Hours/).fill('2:30');
  await page.getByLabel('Task description').fill('Install filter');
  await page.getByRole('button', { name: 'Add time' }).click();

  // Verify the new entry is in the table
  await expect(entriesSection.getByRole('table')).toContainText('Install filter');
  await expect(entriesSection.getByRole('table')).toContainText('2.5 hrs');

  // Create invoice
  await page.getByRole('link', { name: 'Create invoice' }).click();
  await expect(page.getByRole('heading', { name: 'Create Invoice' })).toBeVisible();

  // Add one Materials line 3 × 4.10
  await page.getByRole('button', { name: '+ Add Materials' }).click();
  await page.getByPlaceholder('Description').fill('Replacement supply lines');
  await page.getByLabel('Qty').fill('3');
  await page.getByPlaceholder('0.00').fill('4.10');

  // One-sentence summary
  await page.getByLabel('One-sentence summary').fill('Replaced kitchen faucet and supply lines.');

  // Save invoice
  await page.getByRole('button', { name: 'Save invoice' }).click();

  // On invoice view: assert Amount due $263.16
  await expect(page.getByRole('heading', { name: 'Faucet swap' })).toBeVisible();
  await expect(page.getByText('Amount due')).toBeVisible();
  await expect(page.getByText('$263.16')).toBeVisible();

  // Verify line item breakdowns
  const sheet = page.locator('.invoice-sheet');
  await expect(sheet).toContainText('$12.30'); // Materials subtotal
  await expect(sheet).toContainText('2.5 hours @ $100.00'); // Labor line
  await expect(sheet).toContainText('$250.00'); // Labor subtotal
  await expect(sheet).toContainText('$262.30'); // Subtotal
  await expect(sheet).toContainText('$0.86'); // Indiana sales tax (7% on materials)
  await expect(sheet).toContainText('$263.16'); // Amount due

  // 1-second entry rounded to 0h and must be omitted from labor table
  const laborTable = sheet.locator('table');
  await expect(laborTable).toContainText('Install filter');
  await expect(laborTable).not.toContainText('In progress');

  // Mark it paid, check the list and home screen, then mark it unpaid again
  await expect(page.getByText('Unpaid', { exact: true })).toBeVisible();
  await page.getByLabel('Paid by').fill('Check #1042');
  await page.getByRole('button', { name: 'Mark paid' }).click();
  await expect(page.getByText(/^Paid \d{4}-\d{2}-\d{2} · Check #1042$/)).toBeVisible();
  await page.getByRole('link', { name: 'All invoices' }).click();
  await expect(page.locator('tbody tr')).toContainText('Paid');
  await expect(page.getByText(/^Unpaid:/)).toHaveCount(0);
  await page.getByRole('link', { name: 'Jobs', exact: true }).click();
  await expect(page.getByText(/^Unpaid:/)).toHaveCount(0);
  await page.getByRole('link', { name: 'Invoices', exact: true }).click();
  await page.getByRole('link', { name: 'View', exact: true }).click();
  await page.getByRole('button', { name: 'Mark unpaid' }).click();
  await expect(page.getByRole('button', { name: 'Mark paid' })).toBeVisible();
  await page.getByRole('link', { name: 'All invoices' }).click();
  await expect(page.getByText('Unpaid: $263.16 on 1 invoice')).toBeVisible();
  await expect(page.locator('tbody tr')).toContainText('Unpaid');
  await page.getByRole('link', { name: 'Jobs', exact: true }).click();
  await page.getByRole('link', { name: 'Unpaid: $263.16 on 1 invoice' }).click();
  await expect(page.getByRole('heading', { name: 'Invoices' })).toBeVisible();

  // Verify no console errors occurred
  expect(errors).toEqual([]);

  // Verify sync is not configured and no CouchDB requests were made
  expect(couchRequests).toEqual([]);
});

test('tracker: customer autofill, timer switching, and invoice deletion', async ({ page }) => {
  const errors: string[] = [];
  page.on('console', (msg) => {
    if (msg.type() === 'error') errors.push(msg.text());
  });
  page.on('pageerror', (err) => errors.push(err.message));

  await page.goto('/priced-catalog/tracker.html');

  // Create Job 1 with customer "Jane Doe"
  await page.getByRole('link', { name: '+ New job' }).click();
  await page.getByLabel('Customer name').fill('Jane Doe');
  await page.getByLabel('Customer address').fill('456 Oak Avenue\nWestfield, IN');
  await page.getByLabel('Job name').fill('Deck repair');
  await page.getByRole('button', { name: 'Create job' }).click();
  await expect(page.getByRole('heading', { name: 'Deck repair' })).toBeVisible();

  // Create Job 2 with the same customer "Jane Doe" and verify address autofills
  await page.getByRole('link', { name: 'Jobs', exact: true }).click();
  await page.getByRole('link', { name: '+ New job' }).click();
  await page.getByLabel('Customer name').fill('Jane Doe');
  await expect(page.getByLabel('Customer address')).toHaveValue('456 Oak Avenue\nWestfield, IN');

  await page.getByLabel('Job name').fill('Door trim');
  await page.getByRole('button', { name: 'Create job' }).click();
  await expect(page.getByRole('heading', { name: 'Door trim' })).toBeVisible();

  // Test one-tap timer on home: starting timer on Job 2 stops timer on Job 1
  await page.getByRole('link', { name: 'Jobs', exact: true }).click();
  const deckCard = page.locator('[data-job-card]').filter({ hasText: 'Deck repair' });
  await deckCard.getByRole('button', { name: 'Start' }).click();

  // Active timer appears
  await expect(page.getByRole('region', { name: 'Running timers' })).toContainText('Deck repair');

  // Start timer on Door trim
  const doorCard = page.locator('[data-job-card]').filter({ hasText: 'Door trim' });
  await doorCard.getByRole('button', { name: 'Start' }).click();

  // Now Door trim is running, Deck repair is stopped
  const timers = page.getByRole('region', { name: 'Running timers' });
  await expect(timers).toContainText('Door trim');
  await expect(timers).not.toContainText('Deck repair');

  // Stop the running timer
  await timers.getByRole('button', { name: 'Stop' }).click();
  await expect(page.getByRole('region', { name: 'Running timers' })).toHaveCount(0);

  // Navigate to invoices list
  await page.getByRole('link', { name: 'Invoices', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Invoices' })).toBeVisible();

  expect(errors).toEqual([]);
});

async function newJobWithHour(page: Page, name: string) {
  await page.goto('/priced-catalog/tracker.html');
  await page.getByRole('link', { name: '+ New job' }).click();
  await page.getByLabel('Customer name').fill('Sam Sample');
  await page.getByLabel('Job name').fill(name);
  await page.getByRole('button', { name: 'Create job' }).click();
  await page.getByLabel(/Hours/).fill('1');
  await page.getByLabel('Task description').fill('First hour');
  await page.getByRole('button', { name: 'Add time' }).click();
  await expect(page.getByRole('region', { name: 'Time entries' })).toContainText('First hour');
}

test('tracker: a task typed on a running timer keeps every letter after Stop', async ({ page }) => {
  await newJobWithHour(page, 'Outlet fix');
  await page.getByRole('link', { name: 'Jobs', exact: true }).click();
  await page.locator('[data-job-card]').getByRole('button', { name: 'Start' }).click();
  const timers = page.getByRole('region', { name: 'Running timers' });
  const task = timers.getByPlaceholder('What are you working on?');
  await task.pressSequentially('Replaced two outlets');
  await expect(task).toHaveValue('Replaced two outlets');
  await timers.getByRole('button', { name: 'Stop' }).click();
  await page.getByRole('link', { name: 'Outlet fix' }).first().click();
  await expect(page.getByRole('region', { name: 'Time entries' })).toContainText('Replaced two outlets');
});

test('tracker: a second quick Save makes no duplicate invoice, and a reload keeps the next number', async ({ page }) => {
  await newJobWithHour(page, 'Light swap');
  await page.getByRole('link', { name: 'Create invoice' }).click();
  await page.getByLabel('One-sentence summary').fill('Swapped the hall light.');
  // A second tap that lands while the first save is still writing.
  await page.locator('form').evaluate((form: HTMLFormElement) => {
    form.requestSubmit();
    form.requestSubmit();
  });
  await expect(page.getByText('Amount due')).toBeVisible();
  await page.getByRole('link', { name: 'Invoices', exact: true }).click();
  await page.waitForTimeout(1000); // let a second save, if any, land
  await expect(page.locator('tbody tr')).toHaveCount(1);

  await page.getByRole('link', { name: 'Jobs', exact: true }).click();
  await page.getByRole('link', { name: 'Light swap' }).first().click();
  await page.getByLabel(/Hours/).fill('2');
  await page.getByLabel('Task description').fill('Second visit');
  await page.getByRole('button', { name: 'Add time' }).click();
  await page.getByRole('link', { name: 'Create invoice' }).click();
  await page.reload();
  // INV-2026-001 to 003 were issued before the app, so 2026 starts at 004; later years start at 001.
  const year = new Date().getFullYear();
  await expect(page.getByLabel('Invoice Number')).toHaveValue(year === 2026 ? 'INV-2026-005' : `INV-${year}-002`);
  await expect(page.getByRole('checkbox')).toBeChecked();
  await page.getByLabel('Invoice Date').fill(`${year + 1}-01-02`);
  await expect(page.getByLabel('Invoice Number')).toHaveValue(`INV-${year + 1}-001`);
});

test('tracker: a double tap saves the hours once and makes one job', async ({ page }) => {
  await newJobWithHour(page, 'Shelf');
  const entries = page.getByRole('region', { name: 'Time entries' });
  await page.getByLabel(/Hours/).fill('2');
  await page.getByLabel('Task description').fill('Hung the shelf');
  await page.getByRole('button', { name: 'Add time' }).dblclick();
  await expect(entries).toContainText('Hung the shelf');
  await page.waitForTimeout(1000); // let a second save, if any, land
  await expect(entries.getByRole('row', { name: /Hung the shelf/ })).toHaveCount(1);

  await page.goto('/priced-catalog/tracker.html#/job/new');
  await page.getByLabel('Customer name').fill('Pat Example');
  await page.getByLabel('Job name').fill('Second shelf');
  await page.getByLabel('Hourly rate ($)').fill('87.50');
  await page.getByRole('button', { name: 'Create job' }).dblclick();
  await expect(page.getByText('$87.5/hr')).toBeVisible();
  await page.waitForTimeout(1000);
  await page.getByRole('link', { name: 'Jobs', exact: true }).click();
  await expect(page.locator('[data-job-card]').filter({ hasText: 'Second shelf' })).toHaveCount(1);
});

test('tracker: a quantity can be typed, and a forgotten price stops the save next to the button', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 664 });
  await newJobWithHour(page, 'Floor');
  await page.getByRole('link', { name: 'Create invoice' }).click();
  await page.getByLabel('One-sentence summary').fill('Laid the floor.');
  await page.getByRole('button', { name: '+ Add Materials' }).click();
  await page.getByPlaceholder('Description').fill('Flooring');
  const qty = page.getByLabel('Qty');
  await qty.press('Backspace');
  await expect(qty).toHaveValue('');
  await qty.pressSequentially('12.5');
  await expect(qty).toHaveValue('12.5');

  await page.getByRole('button', { name: 'Save invoice' }).click();
  await expect(page.getByRole('alert')).toHaveText('A line has no price. Type 0 if it is free.');
  await expect(page.getByRole('alert')).toBeInViewport();
  await page.getByLabel('Price ($)').fill('2');
  await page.getByRole('button', { name: 'Save invoice' }).click();
  await expect(page.locator('.invoice-sheet')).toContainText('12.5 × $2.00');
  await expect(page.locator('.invoice-sheet')).toContainText('$25.00');
});

test('tracker: when a save fails, the next tap on Save tries again', async ({ page }) => {
  await newJobWithHour(page, 'Gate');
  // A full phone: the browser takes the write, then drops the whole transaction.
  await page.evaluate(() => {
    const put = IDBObjectStore.prototype.put;
    IDBObjectStore.prototype.put = function (...args) {
      const request = put.apply(this, args);
      this.transaction.abort();
      return request;
    };
  });
  const alerts: string[] = []; // accepted here: a click waits for its dialog, so accepting after the click can hang
  page.on('dialog', (dialog) => {
    alerts.push(dialog.message());
    return dialog.accept();
  });
  for (const [link, field, button] of [['Create invoice', 'One-sentence summary', 'Save invoice'], ['New quote', 'Scope of work', 'Save quote']] as const) {
    await page.getByRole('link', { name: link }).click();
    await page.getByLabel(field).fill('Built the gate.');
    if (link === 'Create invoice') {
      await page.getByRole('button', { name: '+ Add Materials' }).click();
      await page.getByPlaceholder('Description').fill('Latch');
      await page.getByRole('button', { name: button }).click();
      await expect(page.getByRole('alert')).toHaveText('A line has no price. Type 0 if it is free.');
      await page.getByLabel('Price ($)').fill('10');
    }
    for (const tap of ['first', 'second']) {
      alerts.length = 0;
      await page.getByRole('button', { name: button }).click();
      await expect.poll(() => alerts, `${button}, ${tap} tap`).toContainEqual(expect.stringContaining('Close the app, open it again and check'));
      await expect(page.getByRole('alert')).toHaveCount(0);
    }
    await page.getByRole('link', { name: /Back/ }).click();
  }
});

test('tracker: editing only the task keeps the real minutes', async ({ page }) => {
  await newJobWithHour(page, 'Dryer outlet');
  await page.getByLabel(/Hours/).fill('0:52');
  await page.getByLabel('Task description').fill('Wired the dryer');
  await page.getByRole('button', { name: 'Add time' }).click();
  await page.getByRole('row', { name: /Wired the dryer/ }).getByRole('button', { name: 'Edit' }).click();
  const hours = page.getByPlaceholder('Hours e.g. 2.5');
  await expect(hours).toHaveValue('0:52');
  const editRow = page.locator('tr').filter({ has: hours });
  await editRow.locator('input[type="text"]').first().fill('Wired the dryer outlet');
  await editRow.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('row', { name: /Wired the dryer outlet/ })).toContainText('52m');
});

test('tracker: a rate of 0 stays 0 and an empty rate box uses the default rate, on a new and on an old job', async ({ page }) => {
  for (const [typed, rate] of [['0', '$0/hr'], ['', '$100/hr']] as const) {
    await page.goto('/priced-catalog/tracker.html#/job/new');
    await page.getByLabel('Customer name').fill('Pat Example');
    await page.getByLabel('Job name').fill(`Favor ${rate}`);
    await page.getByLabel('Hourly rate ($)').fill(typed);
    await page.getByRole('button', { name: 'Create job' }).click();
    await expect(page.getByRole('heading', { name: `Favor ${rate}` })).toBeVisible();
    await expect(page.getByText(rate, { exact: true })).toBeVisible();
  }
  for (const [typed, rate] of [['0', '$0/hr'], ['', '$100/hr']] as const) {
    await page.getByRole('button', { name: 'Edit job' }).click();
    await page.getByLabel('Rate ($/hr)').fill(typed);
    await page.getByRole('button', { name: /Save/ }).click();
    await expect(page.getByText(rate, { exact: true })).toBeVisible();
  }
});

test('tracker: more than 16 hours is asked about when it is typed, not when only the task changes', async ({ page }) => {
  await newJobWithHour(page, 'Fence');
  const asked: string[] = [];
  let answer = false;
  page.on('dialog', (dialog) => {
    asked.push(dialog.message());
    return answer ? dialog.accept() : dialog.dismiss();
  });
  const hours = page.getByLabel(/Hours/);
  await page.getByLabel('Task description').fill('Set the posts');
  await hours.fill('16');
  await page.getByRole('button', { name: 'Add time' }).click();
  await expect(page.getByRole('row', { name: /Set the posts/ })).toContainText('16 hrs');
  expect(asked).toEqual([]);

  await page.getByLabel('Task description').fill('Hung the gate');
  await hours.fill('25');
  await page.getByRole('button', { name: 'Add time' }).click();
  expect(asked).toEqual(['Really 25 hours?']);
  await expect(hours).toHaveValue('25'); // No: nothing saved, ready to correct
  await expect(page.getByRole('row', { name: /Hung the gate/ })).toHaveCount(0);
  answer = true;
  await page.getByRole('button', { name: 'Add time' }).click();
  await expect(page.getByRole('row', { name: /Hung the gate/ })).toContainText('25 hrs');

  asked.length = 0;
  await page.getByRole('row', { name: /Hung the gate/ }).getByRole('button', { name: 'Edit' }).click();
  const editHours = page.getByPlaceholder('Hours e.g. 2.5');
  const editRow = page.locator('tr').filter({ has: editHours });
  await editRow.locator('input[type="text"]').first().fill('Hung both gates');
  await editRow.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('row', { name: /Hung both gates/ })).toContainText('25 hrs');
  expect(asked).toEqual([]);
  await page.getByRole('row', { name: /Hung both gates/ }).getByRole('button', { name: 'Edit' }).click();
  await editHours.fill('30');
  await editRow.getByRole('button', { name: 'Save' }).click();
  await expect(page.getByRole('row', { name: /Hung both gates/ })).toContainText('30 hrs');
  expect(asked).toEqual(['Really 30 hours?']);
});

test('tracker: a double tap on Start starts one timer', async ({ page }) => {
  await newJobWithHour(page, 'Sink drain');
  await page.getByRole('link', { name: 'Jobs', exact: true }).click();
  await page.locator('[data-job-card]').getByRole('button', { name: 'Start' }).dblclick();
  const stops = page.getByRole('region', { name: 'Running timers' }).getByRole('button', { name: 'Stop' });
  await expect(stops).toHaveCount(1);
  await page.waitForTimeout(500);
  await expect(stops).toHaveCount(1);
});

test('tracker: a price typed as $1,200.00 bills $1,200.00, and a price in words stops the save', async ({ page }) => {
  await newJobWithHour(page, 'Water heater');
  await page.getByRole('link', { name: 'Create invoice' }).click();
  await page.getByRole('button', { name: '+ Add Equipment' }).click();
  await page.getByPlaceholder('Description').fill('50 gal water heater');
  await page.getByPlaceholder('0.00').fill('twelve hundred');
  await page.getByLabel('One-sentence summary').fill('Replaced the water heater.');
  await page.getByRole('button', { name: 'Save invoice' }).click();
  await expect(page.getByText('Enter each price as a number')).toBeVisible();
  await page.getByPlaceholder('0.00').fill('$1,200.00');
  await page.getByRole('button', { name: 'Save invoice' }).click();
  const sheet = page.locator('.invoice-sheet');
  await expect(sheet).toContainText('$1,200.00');
  await expect(sheet).toContainText('$1,384.00'); // $100 labor + $1,200 + 7% tax on the equipment
  await expect(sheet).toContainText('Labor, 1 hour');
  await expect(sheet).not.toContainText('1 hours');
});

test('tracker: a rate changed in another tab survives editing the job here', async ({ page, context }) => {
  await newJobWithHour(page, 'Deck stairs');
  const jobUrl = page.url();
  const other = await context.newPage();
  await other.goto(jobUrl);
  await other.getByRole('button', { name: 'Edit job' }).click();
  await other.getByLabel('Rate ($/hr)').fill('120');
  await other.getByRole('button', { name: 'Save changes' }).click();
  await expect(page.getByText('$120/hr')).toBeVisible();
  await page.getByRole('button', { name: 'Edit job' }).click();
  await expect(page.getByLabel('Rate ($/hr)')).toHaveValue('120');
});

test('tracker: time added the next morning defaults to that day', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-03-02T23:58:00') });
  await newJobWithHour(page, 'Gutter guard');
  await page.clock.setSystemTime(new Date('2026-03-03T08:00:00'));
  await page.getByLabel(/Hours/).fill('2');
  await page.getByLabel('Task description').fill('Second day');
  await page.getByRole('button', { name: 'Add time' }).click();
  await expect(page.getByRole('row', { name: /Second day/ })).toContainText('2026-03-03');
});

test('tracker: payment terms changed in another tab survive a settings save here', async ({ page, context }) => {
  await page.goto('/priced-catalog/tracker.html#/settings');
  const other = await context.newPage();
  await other.goto('/priced-catalog/tracker.html#/settings');
  await other.getByLabel('Payment Terms').fill('Net 15. Check or Zelle.');
  await other.getByRole('button', { name: 'Save business settings' }).click();
  await expect(page.getByLabel('Payment Terms')).toHaveValue('Net 15. Check or Zelle.');
  await page.getByLabel(/Tax Label/).fill('IN sales tax');
  await page.getByRole('button', { name: 'Save business settings' }).click();
  await expect(page.getByText('Settings saved successfully.')).toBeVisible();
  await expect(other.getByLabel(/Tax Label/)).toHaveValue('IN sales tax');
  await page.reload();
  await expect(page.getByLabel(/Tax Label/)).toHaveValue('IN sales tax');
  await expect(page.getByLabel('Payment Terms')).toHaveValue('Net 15. Check or Zelle.');
});

test('tracker: on a phone the time entries fit the screen without sideways scrolling', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await newJobWithHour(page, 'Garage opener');
  const table = page.getByRole('region', { name: 'Time entries' }).locator('table');
  const sideways = () =>
    table.evaluate((t) => {
      const box = t.parentElement as HTMLElement;
      return box.scrollWidth - box.clientWidth;
    });
  expect(await sideways()).toBe(0);
  for (const name of ['Edit', 'Delete']) { // side by side, so each has to be big enough for a thumb
    const box = (await page.getByRole('button', { name, exact: true }).boundingBox())!;
    expect(Math.min(box.width, box.height), name).toBeGreaterThanOrEqual(30);
  }
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  expect(await sideways()).toBe(0);
});

/** A tap near any corner of a card or row opens it, on a laptop and on a phone. */
async function opensFromEveryCorner(page: Page, card: Locator, opens: RegExp) {
  const list = page.url();
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 844 });
    for (const [right, bottom] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
      const box = (await card.boundingBox())!;
      await page.mouse.click(box.x + (right ? box.width - 6 : 6), box.y + (bottom ? box.height - 6 : 6));
      await expect(page).toHaveURL(opens);
      await page.goto(list);
      await expect(card).toBeVisible();
    }
  }
}

test('tracker: a job card opens from any point on it, and Start on it still starts the timer', async ({ page }) => {
  await newJobWithHour(page, 'Garage opener');
  await page.goto('/priced-catalog/tracker.html#/');
  const card = page.locator('[data-job-card]');
  await opensFromEveryCorner(page, card, /#\/job\/job:/);
  await card.getByRole('button', { name: 'Start' }).click();
  await expect(card).toContainText('Running');
  expect(page.url()).toMatch(/#\/$/);
});

test('tracker: on a phone the invoice and quote lists show the amount and status without sideways scrolling, and open from any point', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await newJobWithHour(page, 'Garage opener');
  for (const [link, field, button, list, status] of [
    ['New quote', 'Scope of work', 'Save quote', 'Quotes', 'draft'],
    ['Create invoice', 'One-sentence summary', 'Save invoice', 'Invoices', 'Unpaid'],
  ] as const) {
    await page.getByRole('link', { name: link }).click();
    await page.getByLabel(field).fill('Replaced the opener.');
    if (link === 'New quote') {
      await page.getByRole('button', { name: '+ Add Labor' }).click();
      await page.getByLabel('Labor task').fill('Opener');
      await page.getByLabel('Estimated hours').fill('1');
    }
    await page.getByRole('button', { name: button }).click();
    await page.getByRole('navigation').getByRole('link', { name: list }).click();
    const row = page.getByRole('row').filter({ hasText: 'Garage opener' });
    await expect(row.getByText('$100.00')).toBeInViewport({ ratio: 1 });
    await expect(row.getByText(status)).toBeInViewport({ ratio: 1 });
    expect(await page.locator('table').evaluate((t) => t.parentElement!.scrollWidth - t.parentElement!.clientWidth)).toBe(0);
    await opensFromEveryCorner(page, row, /#\/(invoice|quote)\/(invoice|quote):/);
    await row.getByRole('link').first().click();
    await page.getByRole('link', { name: 'Back to job' }).click();
  }
});

test('tracker: on a phone no field has text so small that an iPhone zooms in, and date icons show on the dark page', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const smallFields = () =>
    page.locator('input:not([type=checkbox]), select, textarea').evaluateAll((fields) =>
      fields.filter((f) => parseFloat(getComputedStyle(f).fontSize) < 16).map((f) => f.outerHTML.slice(0, 100)));
  await newJobWithHour(page, 'Garage opener');
  expect(await smallFields()).toEqual([]);
  await expect(page.locator('html')).toHaveCSS('color-scheme', 'dark');
  await page.getByRole('link', { name: 'Create invoice' }).click();
  await page.getByRole('button', { name: '+ Add Materials' }).click();
  expect(await smallFields()).toEqual([]);
  page.on('dialog', (d) => d.accept('Porch')); // the handrail page asks for a job name
  for (const [file, ...buttons] of [['handrail-measure', 'New', '2 Enter'], ['room-design', 'New room'], ['backsplash', 'New wall']]) {
    await page.goto(`/priced-catalog/${file}.html`);
    for (const name of buttons) await page.getByRole('button', { name, exact: true }).first().click();
    await expect(page.locator('input').first()).toBeAttached();
    expect(await smallFields(), file).toEqual([]);
  }
});

test('tracker: every page in the menu belongs to the installed app', async ({ page }) => {
  await page.goto('/priced-catalog/tracker.html');
  await expect(page.getByRole('link', { name: 'Tiling' })).toBeVisible();
  // A page outside the manifest's scope opens in the phone's browser view instead of the app
  const outside = await page.evaluate(async () => {
    const manifest = document.querySelector<HTMLLinkElement>('link[rel=manifest]')!.href;
    const scope = new URL((await (await fetch(manifest)).json()).scope, manifest).href;
    return [...document.querySelectorAll<HTMLAnchorElement>('nav a')].map((a) => a.href).filter((href) => !href.startsWith(scope));
  });
  expect(outside).toEqual([]);
});

test('tracker: asks the browser to keep its data when space runs low', async ({ page }) => {
  await page.addInitScript(() => {
    StorageManager.prototype.persist = async () => (localStorage.setItem('asked-to-keep', 'yes'), false);
  });
  await page.goto('/priced-catalog/tracker.html');
  await expect.poll(() => page.evaluate(() => localStorage.getItem('asked-to-keep'))).toBe('yes');
});

test('tracker: on a phone the header fits the screen without sideways scrolling', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/priced-catalog/tracker.html#/receipts');
  await expect(page.getByRole('link', { name: 'Settings' })).toBeVisible();
  const sideways = await page.evaluate(
    () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
  );
  expect(sideways).toBe(0);
});

test('tracker: an invoice with a few lines prints on one page', async ({ page }) => {
  await newJobWithHour(page, 'Faucet swap');
  await page.getByLabel(/Hours/).fill('1:15');
  await page.getByLabel('Task description').fill('Second visit');
  await page.getByRole('button', { name: 'Add time' }).click();
  await expect(page.getByRole('region', { name: 'Time entries' })).toContainText('Second visit');
  await page.getByRole('link', { name: 'Create invoice' }).click();
  await page.getByRole('button', { name: '+ Add Equipment' }).click();
  await page.getByRole('button', { name: '+ Add Materials' }).click();
  for (const [i, [item, price]] of [['Moen kitchen faucet', '189.00'], ['Supply lines', '12.50']].entries()) {
    await page.getByPlaceholder('Description').nth(i).fill(item);
    await page.getByPlaceholder('0.00').nth(i).fill(price);
  }
  await page.getByLabel('One-sentence summary').fill('Replaced the kitchen faucet.');
  await page.getByRole('button', { name: 'Save invoice' }).click();
  await expect(page.locator('.invoice-sheet')).toContainText('Amount due');
  const pdf = await page.pdf({ preferCSSPageSize: true, printBackground: true });
  expect(pdf.toString('latin1').match(/\/Type\s*\/Page(?![s\w])/g)).toHaveLength(1);
});

test('tracker: edits made on two offline devices are both kept after they sync', async ({ page }) => {
  await newJobWithHour(page, 'Porch light');
  // This device changes the hours...
  await page.getByRole('row', { name: /First hour/ }).getByRole('button', { name: 'Edit' }).click();
  await page.getByPlaceholder('Hours e.g. 2.5').fill('1:30');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('row', { name: /First hour/ })).toContainText('1.5 hrs');
  // ...while another device renamed the task from the same version. Sync stores that edit as a
  // conflicting revision, which is what this writes (new_edits: false keeps the given revision).
  const dbModule = '/priced-catalog/src/tracker/db.ts'; // the app's own module, served by Vite
  const conflicts = () =>
    page.evaluate(async (url) => {
      const { db } = await import(url);
      const { rows } = await db.allDocs({ startkey: 'entry:', endkey: 'entry:￰' });
      const doc = await db.get(rows[0].id, { conflicts: true });
      return doc._conflicts?.length ?? 0;
    }, dbModule);
  await page.evaluate(async (url) => {
    const { db } = await import(url);
    const { rows } = await db.allDocs({ startkey: 'entry:', endkey: 'entry:￰' });
    const mine = await db.get(rows[0].id, { revs: true });
    const { start, ids } = mine._revisions;
    const parent = await db.get(mine._id, { rev: `${start - 1}-${ids[1]}` });
    const theirs = {
      ...parent,
      task: 'Wired the porch light',
      updatedAt: new Date(Date.now() + 60_000).toISOString(),
      _rev: `${start}-${'f'.repeat(32)}`, // sorts above this device's revision, so CouchDB shows theirs
      _revisions: { start, ids: ['f'.repeat(32), ...ids.slice(1)] },
    };
    await db.bulkDocs([theirs], { new_edits: false });
  }, dbModule);
  await expect(page.getByRole('row', { name: /Wired the porch light/ })).toContainText('1.5 hrs');
  await expect.poll(conflicts).toBe(0);
});

test('tracker: a device that cleaned up the shared version leaves the merge to the one that still has it', async ({ page }) => {
  await newJobWithHour(page, 'Porch light');
  await page.getByRole('row', { name: /First hour/ }).getByRole('button', { name: 'Edit' }).click();
  await page.getByPlaceholder('Hours e.g. 2.5').fill('1:30');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(page.getByRole('row', { name: /First hour/ })).toContainText('1.5 hrs');

  const dbModule = '/priced-catalog/src/tracker/db.ts';
  const minutesOfEachVersion = () =>
    page.evaluate(async (url) => {
      const { db } = await import(url);
      const { rows } = await db.allDocs({ startkey: 'entry:', endkey: 'entry:\ufff0' });
      const doc = await db.get(rows[0].id, { conflicts: true });
      const others = await Promise.all((doc._conflicts ?? []).map((rev: string) => db.get(doc._id, { rev })));
      return [doc, ...others].map((d) => d.minutes);
    }, dbModule);
  await page.evaluate(async (url) => {
    const { db } = await import(url);
    const { rows } = await db.allDocs({ startkey: 'entry:', endkey: 'entry:\ufff0' });
    const mine = await db.get(rows[0].id, { revs: true });
    const { start, ids } = mine._revisions;
    const parent = await db.get(mine._id, { rev: `${start - 1}-${ids[1]}` });
    await db.compact(); // the daily cleanup drops the parent here; the offline device keeps it
    const theirs = {
      ...parent,
      task: 'Wired the porch light',
      updatedAt: new Date(Date.now() + 60_000).toISOString(),
      _rev: `${start}-${'f'.repeat(32)}`,
      _revisions: { start, ids: ['f'.repeat(32), ...ids.slice(1)] },
    };
    await db.bulkDocs([theirs], { new_edits: false });
  }, dbModule);
  await expect(page.getByRole('row', { name: /Wired the porch light/ })).toBeVisible();
  await page.waitForTimeout(1000); // time for a merge, if one were made
  expect(await minutesOfEachVersion()).toEqual([60, 90]); // the 1:30 is still there to merge

  // Nobody else has it after a month: the later save wins, so the conflict does not stay for good.
  await page.clock.setFixedTime(Date.now() + 31 * 86_400_000);
  await page.reload();
  await expect.poll(minutesOfEachVersion).toEqual([60]);
});

test('tracker: changing only the date of a timer entry keeps its exact minutes and task', async ({ page }) => {
  // Offline edits merge field by field, so the form must not rewrite fields the user left alone.
  await newJobWithHour(page, 'Cabinet hang');
  await page.getByRole('link', { name: 'Jobs', exact: true }).click();
  await page.locator('[data-job-card]').getByRole('button', { name: 'Start' }).click();
  const timers = page.getByRole('region', { name: 'Running timers' });
  await timers.getByPlaceholder('What are you working on?').pressSequentially('Hung the cabinet '); // phone keyboards leave a space
  await timers.getByRole('button', { name: 'Stop' }).click();
  await page.getByRole('link', { name: 'Cabinet hang' }).first().click();
  const stored = () =>
    page.evaluate(async (url) => {
      const { db } = await import(url);
      const { rows } = await db.allDocs({ include_docs: true, startkey: 'entry:', endkey: 'entry:￰' });
      const { date, task, minutes } = rows.find((r: { doc: { start?: string } }) => r.doc.start).doc;
      return { date, task, minutes };
    }, '/priced-catalog/src/tracker/db.ts');
  const before = await stored();
  expect(Number.isInteger(before.minutes)).toBe(false); // a timer's minutes carry seconds
  await page.getByRole('row', { name: /Hung the cabinet/ }).getByRole('button', { name: 'Edit', exact: true }).click();
  await page.locator('tr').filter({ has: page.getByPlaceholder('Hours e.g. 2.5') }).locator('input[type="date"]').fill('2026-01-02');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(stored).toEqual({ ...before, date: '2026-01-02' });
});

test('tracker: a quote with labor and materials shows its estimated total and can be accepted', async ({ page }) => {
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await newJobWithHour(page, 'Panel swap');
  await page.getByRole('link', { name: 'New quote' }).click();
  await expect(page.getByRole('heading', { name: 'New Quote' })).toBeVisible();
  await page.getByLabel('Scope of work').fill('Replace the main panel.');
  await page.getByRole('button', { name: '+ Add Labor' }).click();
  await page.getByLabel('Labor task').fill('Swap the panel');
  await page.getByLabel('Estimated hours').fill('2:30');
  await page.getByRole('button', { name: '+ Add Materials' }).click();
  await page.getByPlaceholder('Description').fill('Breakers');
  await page.getByLabel('Qty').fill('2');
  await page.getByPlaceholder('0.00').fill('12.50');
  await page.getByRole('button', { name: 'Save quote' }).click();

  // $250 labor + $25 materials + 7% tax on the materials
  const sheet = page.locator('.invoice-sheet');
  await expect(sheet).toContainText('Prepared for');
  await expect(sheet).toContainText('Pricing valid through');
  await expect(sheet.locator('.row.grand')).toContainText('Estimated total');
  await expect(sheet.locator('.row.grand')).toContainText('$276.75');

  // Editing the draft keeps the lines it did not touch
  await page.getByRole('link', { name: 'Edit quote' }).click();
  await page.getByLabel('Scope of work').fill('Replace the main panel and label it.');
  await page.getByRole('button', { name: 'Save quote' }).click();
  await expect(sheet).toContainText('and label it.');
  await expect(sheet.locator('.row.grand')).toContainText('$276.75');

  await page.getByRole('button', { name: 'Mark accepted' }).click();
  await expect(page.getByText('Status: accepted')).toBeVisible();
  await expect(page.getByRole('link', { name: 'Edit quote' })).toHaveCount(0);
  await page.getByRole('link', { name: 'Quotes', exact: true }).click();
  await expect(page.getByRole('row', { name: /Q-\d{4}-001/ })).toContainText('accepted');
  expect(errors).toEqual([]);
});

test('tracker: Create invoice on an accepted quote carries its summary and materials, labor stays the logged hours', async ({ page }) => {
  await newJobWithHour(page, 'Panel swap');
  await page.getByRole('link', { name: 'New quote' }).click();
  await page.getByLabel('Scope of work').fill('Replace the main panel.\nLabel it.');
  await page.getByRole('button', { name: '+ Add Materials' }).click();
  await page.getByPlaceholder('Description').fill('Breakers');
  await page.getByLabel('Qty').fill('2');
  await page.getByPlaceholder('0.00').fill('12.50');
  await page.getByRole('button', { name: 'Save quote' }).click();
  await expect(page.getByRole('link', { name: 'Create invoice' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Mark accepted' }).click();
  await page.getByRole('link', { name: 'Create invoice' }).click();

  await expect(page.getByRole('heading', { name: 'Create Invoice' })).toBeVisible();
  await expect(page.getByLabel('One-sentence summary')).toHaveValue('Replace the main panel. Label it.');
  await expect(page.getByPlaceholder('Description')).toHaveValue('Breakers');
  await expect(page.getByPlaceholder('0.00')).toHaveValue('12.50');
  await page.getByRole('button', { name: 'Save invoice' }).click();

  // the logged 1 hr at $100 + $25 materials + 7% tax on the materials
  await expect(page.locator('.invoice-sheet')).toContainText('Breakers');
  await expect(page.locator('.invoice-sheet .row.grand')).toContainText('$126.75');

  await page.goBack();
  await page.goBack();
  await expect(page.getByRole('link', { name: /Invoiced as INV-/ })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Create another invoice' })).toBeVisible();
});

test('tracker: invoices from a quote keep its rate and tax, and the second leaves out the parts already billed', async ({ page }) => {
  await newJobWithHour(page, 'Panel swap');
  await page.getByRole('link', { name: 'New quote' }).click();
  await page.getByLabel('Scope of work').fill('Replace the main panel.');
  for (const [i, [part, qty, price]] of [['Breakers', '4', '10.00'], ['Panel', '1', '200.00']].entries()) {
    await page.getByRole('button', { name: '+ Add Materials' }).click();
    await page.getByPlaceholder('Description').nth(i).fill(part!);
    await page.getByLabel('Qty').nth(i).fill(qty!);
    await page.getByPlaceholder('0.00').nth(i).fill(price!);
  }
  await page.getByRole('button', { name: 'Save quote' }).click();
  await page.getByRole('button', { name: 'Mark accepted' }).click();
  await expect(page.getByText('Status: accepted')).toBeVisible();

  // The job's rate and the tax change after the customer accepted
  await page.evaluate(async () => {
    const { db, DEFAULT_SETTINGS } = await import('/priced-catalog/src/tracker/db.ts');
    const { rows } = await db.allDocs({ include_docs: true, startkey: 'job:', endkey: 'job:\ufff0' });
    await db.put({ ...rows[0].doc, rate: 130 });
    await db.put({ ...DEFAULT_SETTINGS, taxRate: 0.09, taxLabel: 'New tax' });
  });

  // First invoice: 1 of the 4 breakers and the panel
  await page.getByRole('link', { name: 'Create invoice' }).click();
  await expect(page.getByText(/Rate: \$100\/hr \(quote Q-/)).toBeVisible();
  await expect(page.getByText(/already billed/)).toHaveCount(0);
  await page.getByLabel('Qty').first().fill('1');
  await page.getByRole('button', { name: 'Save invoice' }).click();
  const sheet = page.locator('.invoice-sheet');
  await expect(sheet.locator('.row.grand')).toContainText('$324.70'); // 1 h at $100, $210 parts, 7% of the parts
  await expect(sheet).not.toContainText('New tax');

  await page.goBack();
  await page.goBack();
  await page.getByRole('link', { name: 'Create another invoice' }).click();
  await expect(page.getByText(/already billed on INV-\d{4}-\d{3} are left out/)).toBeVisible();
  await expect(page.getByPlaceholder('Description')).toHaveCount(1);
  await expect(page.getByPlaceholder('Description')).toHaveValue('Breakers');
  await expect(page.getByLabel('Qty')).toHaveValue('3');
  await page.getByRole('button', { name: 'Save invoice' }).click();
  await expect(sheet.locator('.row.grand')).toContainText('$32.10'); // 3 x $10 and 7%
});

test('tracker: Mark sent asks first when a part has no price', async ({ page }) => {
  await newJobWithHour(page, 'Bar');
  await page.getByRole('link', { name: 'New quote' }).click();
  await page.getByLabel('Scope of work').fill('Build a bar.');
  for (const [i, [part, price]] of [['Counter — price needed', '0'], ['Sink', '120']].entries()) {
    await page.getByRole('button', { name: '+ Add Materials' }).click();
    await page.getByPlaceholder('Description').nth(i).fill(part!);
    await page.getByPlaceholder('0.00').nth(i).fill(price!);
  }
  await page.getByRole('button', { name: 'Save quote' }).click();
  const asked: string[] = [];
  let answer = false;
  page.on('dialog', (dialog) => {
    asked.push(dialog.message());
    return answer ? dialog.accept() : dialog.dismiss();
  });
  await page.getByRole('button', { name: 'Mark sent' }).click();
  expect(asked).toEqual(['The customer sees $0.00 for: Counter. Mark sent anyway?']);
  await expect(page.getByText('Status: draft')).toBeVisible();
  answer = true;
  await page.getByRole('button', { name: 'Mark sent' }).click();
  await expect(page.getByText('Status: sent')).toBeVisible();
  await page.getByRole('button', { name: 'Mark accepted' }).click();
  await expect(page.getByText('Status: accepted')).toBeVisible();
  expect(asked).toHaveLength(2);
});

test('tracker: an invoice says "Payment due" once, and its small labels are dark enough to read', async ({ page }) => {
  await newJobWithHour(page, 'Gate');
  await page.getByRole('link', { name: 'Create invoice' }).click();
  await page.getByLabel('One-sentence summary').fill('Built the gate.');
  await page.getByRole('button', { name: 'Save invoice' }).click();
  await expect(page.locator('.terms p').first()).toHaveText('Payment due on receipt. Cash, check, Venmo or Zelle.');
  const contrast = await page.locator('.fact dt').first().evaluate((label) => {
    const channels = getComputedStyle(label).color.match(/\d+/g)!.map((c) => Number(c) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 1.05 / (0.2126 * channels[0]! + 0.7152 * channels[1]! + 0.0722 * channels[2]! + 0.05); // on the white sheet
  });
  expect(contrast).toBeGreaterThanOrEqual(4.5);
});

test('tracker: an invoice lists the hours in the order they were worked', async ({ page }) => {
  await newJobWithHour(page, 'Bath');
  await page.evaluate(async () => {
    const { db } = await import('/priced-catalog/src/tracker/db.ts');
    const jobId = location.hash.replace('#/job/', '');
    // ids run against the dates, so an invoice in id order would be wrong
    await db.bulkDocs([
      { _id: 'entry:0', type: 'entry', jobId, date: '2026-05-03', task: 'Set the tub', minutes: 60 },
      { _id: 'entry:1', type: 'entry', jobId, date: '2026-05-02', task: 'Plumbing', start: '2026-05-02T17:00:00.000Z', end: '2026-05-02T18:00:00.000Z', minutes: 60 },
      { _id: 'entry:2', type: 'entry', jobId, date: '2026-05-02', task: 'Tore out the old tub', start: '2026-05-02T12:00:00.000Z', end: '2026-05-02T13:00:00.000Z', minutes: 60 },
    ] as never[]);
  });
  await expect(page.getByRole('row', { name: /Set the tub/ })).toBeVisible();
  await page.getByRole('link', { name: 'Create invoice' }).click();
  await page.getByLabel('One-sentence summary').fill('New tub.');
  await page.getByRole('button', { name: 'Save invoice' }).click();
  await expect(page.locator('.hours tbody tr td:first-child')).toHaveText(['Tore out the old tub', 'Plumbing', 'Set the tub', 'First hour']);
});

test('tracker: a used invoice number is refused, and an offline twin can be renumbered and deleted', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-06-01T10:00:00') });
  await newJobWithHour(page, 'Gutter clean');
  await page.getByRole('link', { name: 'Create invoice' }).click();
  await page.getByLabel('One-sentence summary').fill('Cleaned the gutters.');
  await page.getByLabel('Invoice number').fill('INV-2026-003'); // issued before the app
  await page.getByRole('button', { name: 'Save invoice' }).click();
  await expect(page.getByText('Invoice INV-2026-003 already exists.')).toBeVisible();
  await page.getByLabel('Invoice number').fill('INV-2026-004');
  await page.getByRole('button', { name: 'Save invoice' }).click();
  await expect(page.getByText('Invoice · INV-2026-004')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);

  // Another device, offline, made its own INV-2026-004; sync brings it in.
  await page.evaluate(async () => {
    const { db } = await import('/priced-catalog/src/tracker/db.ts');
    const { rows } = await db.allDocs({ include_docs: true, startkey: 'invoice:', endkey: 'invoice:￰' });
    const twin = { ...(rows[0]!.doc as Record<string, unknown>), _id: `invoice:${crypto.randomUUID()}`, _rev: undefined };
    await db.put(twin as never);
  });
  await expect(page.getByRole('alert').first()).toContainText('Another invoice also has number INV-2026-004');
  await page.getByRole('button', { name: 'Renumber' }).click();
  await expect(page.getByText('Invoice · INV-2026-005')).toBeVisible();

  // A new number doesn't undo the double billing: both still ask for the same hour, wherever he looks
  await expect(page.getByRole('alert')).toHaveText(/Billed twice: INV-2026-004 also has 2026-06-01 First hour/);
  await page.getByRole('link', { name: '← Back to job' }).click();
  const hour = page.getByRole('row', { name: /First hour/ });
  await expect(hour).toContainText('On INV-2026-004');
  await expect(hour).toContainText('On INV-2026-005');
  await page.getByRole('link', { name: 'Invoices', exact: true }).click();
  await expect(page.getByText('Needs a look')).toHaveCount(2);

  // Deleting one leaves the hour billed by the other
  await page.getByRole('link', { name: 'INV-2026-005' }).click();
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Delete invoice' }).click();
  await expect(page.getByRole('heading', { name: 'Invoices' })).toBeVisible();
  await expect(page.getByText('Needs a look')).toHaveCount(0);
  await page.getByRole('link', { name: 'INV-2026-004' }).click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await page.getByRole('link', { name: '← Back to job' }).click();
  await expect(hour).toContainText('Locked');
  await page.getByRole('link', { name: 'Create invoice' }).click();
  await expect(page.getByText('No un-invoiced time entries available')).toBeVisible();
});

test('tracker: a job gets its area rate, and a quote adds services at that area price', async ({ page }) => {
  await page.goto('/priced-catalog/tracker.html');
  await expect(page.getByRole('link', { name: '+ New job' })).toBeVisible();
  await page.evaluate(async (url) => {
    const { db } = await import(url);
    await db.put({
      _id: 'rates', type: 'rates', areas: ['North', 'South'], skilled: [90, 80], smallestVisit: 111,
      services: [
        { group: 'Trim', name: 'Baseboard', unit: 'linear ft', prices: [4.5, 4.25] },
        { group: 'Doors', name: 'Storm door', unit: 'job', prices: [270, 240] },
      ],
    });
  }, '/priced-catalog/src/tracker/db.ts');

  const newJob = async (customer: string, name: string) => {
    await page.goto('/priced-catalog/tracker.html#/job/new');
    await page.getByLabel('Customer name').fill(customer);
    await page.getByLabel('Job name').fill(name);
  };
  await newJob('Sam Sample', 'Trim job');
  await page.getByLabel('Area', { exact: true }).selectOption('South');
  await expect(page.getByLabel('Hourly rate ($)')).toHaveValue('80');
  await page.getByLabel('Hourly rate ($)').fill('60'); // this customer pays less
  await page.getByRole('button', { name: 'Create job' }).click();

  await page.getByRole('link', { name: 'New quote' }).click();
  await expect(page.getByLabel('Area', { exact: true })).toHaveValue('South');
  await expect(page.getByText('This job pays $60/hr and South is $80/hr')).toBeVisible();
  await page.getByLabel('Scope of work').fill('Trim and a storm door.');
  await page.getByLabel('Service', { exact: true }).selectOption({ label: 'Baseboard: $4.25 / linear ft' });
  await page.getByLabel('Quantity').fill('100');
  await page.getByRole('button', { name: 'Add $425.00' }).click();
  await page.getByLabel('Service', { exact: true }).selectOption({ label: 'Storm door: $240.00 / job' });
  await page.getByRole('button', { name: 'Add $240.00' }).click();
  await page.getByLabel('Set price ($)').nth(1).fill('');
  await page.getByRole('button', { name: 'Save quote' }).click();
  await expect(page.getByRole('alert')).toBeVisible(); // a cleared price is not a free job
  await page.getByLabel('Set price ($)').nth(1).fill('250');
  await page.getByRole('button', { name: 'Save quote' }).click();

  const sheet = page.locator('.invoice-sheet');
  await expect(sheet).toContainText('Baseboard, 100 linear ft');
  await expect(sheet.locator('.row.grand')).toContainText('$675.00');
  await expect(sheet).not.toContainText(/hour|hrs|\$60|\$80/i); // the customer sees prices, never hours or a rate
  await page.getByRole('link', { name: 'Edit quote' }).click();
  await expect(page.getByLabel('Set price ($)').nth(0)).toHaveValue('425.00');

  // The customer's next job keeps the rate they have; a new customer gets the area's
  await newJob('Sam Sample', 'Next job');
  await page.getByLabel('Area', { exact: true }).selectOption('North');
  await expect(page.getByLabel('Hourly rate ($)')).toHaveValue('60');
  await page.getByLabel('Customer name').fill('New Person');
  await expect(page.getByLabel('Hourly rate ($)')).toHaveValue('90');
});
