import { after, before } from 'node:test';
import { chromium } from 'playwright';
import { owner, startEditor } from './harness.js';

/* An editor and a browser for one test file. The files run at the same time, each with its own. */

/** @type {Awaited<ReturnType<typeof startEditor>>} */
export let editor;
/** @type {import('playwright').Browser} */
export let browser;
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
export async function signedIn(from = browser) {
  const context = await from.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  await page.goto(`${editor.origin}/editor/auth/login`);
  await page.locator('#new-draft').waitFor();
  return { context, page };
}

/** @param {import('playwright').Page} page @param {string} title @param {string} body @returns {Promise<string>} */
export async function newDraft(page, title, body) {
  await page.locator('#new-draft').click();
  await page.locator('#title').fill(title);
  await page.locator('#body').fill(body);
  await page.locator('#save-state', { hasText: /^Saved$/ }).waitFor();
  return /** @type {string} */ (/[0-9a-f]{16}/.exec(page.url())?.[0]);
}

/** @param {import('playwright').Page} page @param {string} id */
export const stored = (page, id) => page.evaluate(async (draft) => (await (await fetch(`/editor/api/drafts/${draft}`)).json()).draft, id);
