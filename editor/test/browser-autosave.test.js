import assert from 'node:assert/strict';
import { test } from 'node:test';
import { newDraft, signedIn, stored } from './browser-harness.js';

test('autosave keeps the preview position and contents disclosure for this draft', { timeout: 180_000 }, async () => {
  const { context, page } = await signedIn();
  // the editor waits before it saves and before it previews: the test skips those waits
  await page.clock.install();
  const save = async () => {
    await page.clock.fastForward(800);
    await page.locator('#save-state', { hasText: /^Saved$/ }).waitFor();
  };
  const body = '## First\n\n' + 'Long article paragraph.\n\n'.repeat(100) + '## Last\n';
  const id = await newDraft(page, 'Reading position', body);
  await page.setViewportSize({ width: 1440, height: 900 });
  const frame = page.frameLocator('#preview');
  const contents = frame.locator('#article-contents');
  await contents.click();
  const position = () => contents.evaluate((summary) => ({
    top: summary.ownerDocument.scrollingElement?.scrollTop,
    open: summary.closest('details')?.open,
  }));
  await contents.evaluate((summary) => summary.ownerDocument.defaultView?.scrollTo(0, 900));
  assert.deepEqual(await position(), { top: 900, open: false });
  await page.locator('#body').fill(body + '\nMore text.');
  await save();
  await page.clock.fastForward(1200);
  await frame.getByText('More text.').waitFor();
  assert.deepEqual(await position(), { top: 900, open: false });

  const savePosition = () => page.locator('#save-state').evaluate((node) => {
    const box = node.getBoundingClientRect();
    return [box.left, box.top + window.scrollY];
  });
  const savedAt = await savePosition();
  const refresh = page.locator('#refresh-preview');
  const toggle = page.locator('#toggle-preview');
  const first = await refresh.boundingBox();
  const next = await toggle.boundingBox();
  assert.ok(first && next);
  assert.equal(next.y, first.y);
  const gap = next.x - first.x - first.width;
  assert.ok(gap >= 0 && gap <= 8, 'Hide sits immediately after Refresh');
  await refresh.focus();
  await page.keyboard.press('Tab');
  assert.equal(await toggle.evaluate((node) => node === document.activeElement), true);
  await page.keyboard.press('Enter');
  assert.equal(await toggle.textContent(), 'Show preview');
  assert.deepEqual(await savePosition(), savedAt);
  assert.equal(await toggle.evaluate((node) => {
    const box = node.getBoundingClientRect();
    return node === document.activeElement && box.top >= 0 && box.bottom <= innerHeight;
  }), true);
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(await page.locator('#preview').isVisible(), false);
  assert.equal(await page.locator('#workspace').evaluate((node) => node.clientWidth === node.querySelector('form')?.clientWidth), true);
  let requests = 0;
  page.on('request', (request) => {
    if (request.url().includes('/preview/drafts/')) requests++;
  });
  await page.locator('#body').fill(body + '\nSaved while hidden.');
  assert.deepEqual(await savePosition(), savedAt);
  await save();
  assert.match((await stored(page, id)).fields.body, /Saved while hidden/);
  await page.locator('#theme').selectOption('dark');
  // past the automatic refresh delay
  await page.clock.fastForward(1500);
  // a request from the timers is reported after they ran
  await page.waitForTimeout(300);
  assert.equal(requests, 0);
  await page.getByRole('button', { name: 'Show preview' }).press('Space');
  assert.equal(await toggle.getAttribute('aria-expanded'), 'true');
  assert.deepEqual(await savePosition(), savedAt);
  assert.equal(await toggle.evaluate((node) => node === document.activeElement), true);
  await page.keyboard.press('Shift+Tab');
  assert.equal(await refresh.evaluate((node) => node === document.activeElement), true);
  await frame.getByText('Saved while hidden.').waitFor();
  assert.deepEqual(await position(), { top: 900, open: false });

  await page.route('**/preview/drafts/**', (route) => route.fulfill({
    status: 422, contentType: 'text/html', body: '<title>Preview failed</title><p>Invalid draft</p>',
  }), { times: 1 });
  await page.locator('#refresh-preview').click();
  await frame.getByText('Invalid draft').waitFor();
  await page.locator('#theme').selectOption('light');
  await frame.locator('html[data-theme="light"] [data-article]').waitFor();
  assert.deepEqual(await position(), { top: 900, open: false });

  await page.locator('#body').fill('## First\n\nShort.\n\n## Last');
  await save();
  await page.clock.fastForward(1200);
  await frame.getByText('Short.').waitFor();
  const bottom = await contents.evaluate((summary) => {
    const root = summary.ownerDocument.documentElement;
    return root.scrollHeight - root.clientHeight;
  });
  assert.ok(bottom < 900);
  assert.deepEqual(await position(), { top: bottom, open: false });
  await page.locator('#draft-view a.back').click();
  await page.locator('#list-view').waitFor();
  await newDraft(page, 'Another article', body);
  await contents.waitFor();
  assert.deepEqual(await position(), { top: 0, open: true });
  await context.close();
});
