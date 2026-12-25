import { test, expect } from '@playwright/test';

test('room: walls typed as on a tape measure give the floor area, and survive a reload', async ({ page }) => {
  page.on('dialog', (d) => d.accept('Spare room'));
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
  await page.reload();
  await expect(page.locator('#app')).toContainText('125.0 sq ft');
  await expect(page.getByLabel('Length').last()).toHaveValue(`9' 11-3/4"`);
});
