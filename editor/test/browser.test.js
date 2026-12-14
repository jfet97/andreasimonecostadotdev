import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { chromium } from 'playwright';
import { owner, startEditor } from './harness.js';

/** @type {Awaited<ReturnType<typeof startEditor>>} */
let editor;
/** @type {import('playwright').Browser} */
let browser;
before(async () => {
  editor = await startEditor();
  editor.github.defaultLogin = owner.login;
  browser = await chromium.launch();
});
after(async () => {
  await browser?.close();
  await editor?.close();
});

/** Signs in as the owner on a phone-sized screen, where only the Write pane shows and no preview builds. */
async function signedIn() {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await page.goto(`${editor.origin}/editor/auth/login`);
  await page.locator('#new-draft').waitFor();
  return { context, page };
}

/** @param {import('playwright').Page} page @param {string} title @param {string} body @returns {Promise<string>} */
async function newDraft(page, title, body) {
  await page.locator('#new-draft').click();
  await page.locator('#title').fill(title);
  await page.locator('#body').fill(body);
  await page.locator('#save-state', { hasText: 'Saved privately' }).waitFor();
  return /** @type {string} */ (/[0-9a-f]{16}/.exec(page.url())?.[0]);
}

/** @param {import('playwright').Page} page @param {string} id */
const stored = (page, id) => page.evaluate(async (draft) => (await (await fetch(`/editor/api/drafts/${draft}`)).json()).draft, id);

test('a failed save keeps the text: leaving and signing out ask first', async () => {
  const { context, page } = await signedIn();
  const id = await newDraft(page, 'Kept text', 'First words.');
  await page.route(`**/editor/api/drafts/${id}`, (route) => route.request().method() === 'PUT' ? route.abort() : route.continue());
  await page.locator('#body').fill('Words that cannot be saved.');
  await page.locator('#save-state', { hasText: 'Not saved' }).waitFor();

  const dialog = page.locator('#confirm');
  await page.locator('#draft-view a.back').click();
  await dialog.getByText('Leave without saving?').waitFor();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  await page.waitForURL(new RegExp(`#/drafts/${id}$`));
  assert.equal(await page.locator('#body').inputValue(), 'Words that cannot be saved.');

  await page.locator('#sign-out').click();
  await dialog.getByText('Leave without saving?').waitFor();
  await dialog.getByRole('button', { name: 'Cancel' }).click();
  assert.equal(await page.locator('#draft-view').isVisible(), true);
  assert.equal(await page.locator('#body').inputValue(), 'Words that cannot be saved.');

  // the owner can still choose to discard
  await page.locator('#draft-view a.back').click();
  await dialog.getByRole('button', { name: 'Leave and discard' }).click();
  await page.locator('#list-view').waitFor();
  assert.equal((await stored(page, id)).fields.body, 'First words.');
  await context.close();
});

test('when the session ends, the text stays until a new sign-in saves it', async () => {
  const { context, page } = await signedIn();
  const id = await newDraft(page, 'Long session', 'Before.');
  await page.evaluate(() => { /** @type {any} */ (window).sameDocument = true; });
  // a new editor process forgets every session
  await editor.restart();
  await page.locator('#body').fill('Written after the session ended.');
  await page.locator('#error-text', { hasText: 'session ended' }).waitFor();
  assert.equal(await page.evaluate(() => /** @type {any} */ (window).sameDocument), true, 'the page did not reload');
  assert.equal(await page.locator('#body').inputValue(), 'Written after the session ended.');

  const [signIn] = await Promise.all([context.waitForEvent('page'), page.locator('#error-action').click()]);
  await signIn.locator('#new-draft').waitFor();
  await signIn.close();
  await page.locator('#error-action', { hasText: 'Save now' }).click();
  await page.locator('#save-state', { hasText: 'Saved privately' }).waitFor();
  assert.equal((await stored(page, id)).fields.body, 'Written after the session ended.');
  await context.close();
});

test('a late publish result does not move the editor to another draft', async () => {
  const { context, page } = await signedIn();
  const second = await newDraft(page, 'Second draft', 'Text of the second draft.');
  await page.locator('#draft-view a.back').click();
  await page.locator('#list-view').waitFor();
  const first = await newDraft(page, 'First draft', 'Text of the first draft.');

  // hold the draft reload that follows the publish
  /** @type {() => void} */
  let release = () => {};
  const held = new Promise((resolve) => { release = () => resolve(undefined); });
  let publishing = false;
  await page.route(`**/editor/api/drafts/${first}`, async (route) => {
    if (publishing && route.request().method() === 'GET') await held;
    await route.continue();
  });
  page.on('request', (request) => { if (request.url().endsWith(`/drafts/${first}/publish`)) publishing = true; });

  await page.locator('#publish').click();
  await page.locator('#confirm').getByRole('button', { name: 'Publish' }).click();
  await page.waitForResponse((response) => response.url().endsWith(`/drafts/${first}/publish`));
  await page.evaluate((id) => { location.hash = `#/drafts/${id}`; }, second);
  await page.waitForFunction(() => /** @type {HTMLInputElement} */ (document.getElementById('title')).value === 'Second draft');
  const reloaded = page.waitForResponse((response) => response.url().endsWith(`/drafts/${first}`) && response.request().method() === 'GET');
  release();
  await reloaded;

  const save = page.waitForRequest((request) => request.method() === 'PUT');
  await page.locator('#body').fill('New text for the second draft.');
  assert.match((await save).url(), new RegExp(`/drafts/${second}$`), 'the save goes to the draft on screen');
  await page.locator('#save-state', { hasText: 'Saved privately' }).waitFor();
  assert.equal((await stored(page, second)).fields.body, 'New text for the second draft.');
  const kept = await stored(page, first);
  assert.equal(kept.fields.title, 'First draft');
  assert.equal(kept.fields.body, 'Text of the first draft.');
  await context.close();
});
