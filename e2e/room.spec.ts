import { test, expect } from '@playwright/test';

test('room: walls typed as on a tape measure give the floor area, and survive a reload', async ({ page }) => {
  const alerts: string[] = [];
  page.on('dialog', (d) => {
    if (d.type() === 'alert') alerts.push(d.message());
    return d.accept('Spare room');
  });
  await page.goto('/priced-catalog/room-design.html');
  await page.getByRole('button', { name: 'New room' }).click();
  for (const [i, length] of [`12' 6"`, `10'0"`, '150', `9' 11-3/4"`].entries()) {
    await page.getByRole('button', { name: '+ Add wall' }).click();
    const wall = page.locator('.card').filter({ has: page.getByRole('heading', { name: `Wall ${i + 1}` }) }).getByLabel('Length');
    await expect(wall).not.toHaveAttribute('inputmode'); // an iPhone's number pad has no foot mark, slash or space
    await wall.fill(length);
    await wall.press('Tab');
  }
  await expect(page.locator('#app')).toContainText('125.0 sq ft');

  // After a length, the next field takes the focus and the first click on a button counts
  const lengths = page.getByLabel('Length');
  await lengths.nth(0).fill(`12' 6"`);
  await lengths.nth(0).press('Tab');
  await expect(page.locator('#app :focus')).toHaveCount(1);
  await lengths.nth(1).fill(`11'`);
  await expect(page.locator('#app')).toContainText('125.0 sq ft');
  await lengths.nth(1).press('Tab');
  await expect(page.locator('#app')).not.toContainText('125.0 sq ft'); // the plan follows at once
  await lengths.nth(1).fill(`10'`);
  await page.getByRole('button', { name: '+ Add wall' }).click({ delay: 100 });
  await expect(lengths).toHaveCount(5);
  await page.getByRole('button', { name: 'Delete wall' }).last().click();
  await expect(page.locator('#app')).toContainText('125.0 sq ft');

  // Missing-space fraction is rejected and leaves the saved wall length intact
  const lastWall = page.getByLabel('Length').last();
  await lastWall.fill('55/8');
  await lastWall.press('Tab');
  expect(alerts).toHaveLength(1);
  await expect(lastWall).toHaveValue(`9' 11-3/4"`);

  await page.waitForTimeout(500);
  await page.reload();
  await expect(page.locator('#app')).toContainText('125.0 sq ft');
  await expect(page.getByLabel('Length').last()).toHaveValue(`9' 11-3/4"`);
});
