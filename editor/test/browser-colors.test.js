import assert from 'node:assert/strict';
import test from 'node:test';
import { editor, newDraft, signedIn } from './browser-harness.js';

const body = `## A title

Some **bold** text.

\`\`\`ts
const answer = 'forty-two';
\`\`\`

\`\`\`mermaid
flowchart LR
  a[Write] --> b
\`\`\`

\`\`\`nothing-like-this
const plain = 1;
\`\`\`
`;

/** The words that have this color in the light theme. @param {import('playwright').Page} page @param {string} color */
const colored = (page, color) => page.locator('#body-colors span').evaluateAll((spans, wanted) => spans
  .filter((span) => getComputedStyle(span).color === wanted).map((span) => span.textContent?.trim()), color);

/** The copy has the text, and takes the height that the text area needs. @param {import('playwright').Page} page @param {string} when */
async function aligned(page, when) {
  const { copy, text, need, height } = await page.evaluate(() => {
    const field = /** @type {HTMLTextAreaElement} */ (document.getElementById('body'));
    const colors = /** @type {HTMLElement} */ (document.getElementById('body-colors'));
    return { copy: colors.textContent, text: `${field.value}\n`, need: field.scrollHeight, height: field.clientHeight };
  });
  assert.equal(copy, text, when);
  assert.equal(height, need, `${when}: the text area shows all its lines`);
}

test('the Markdown, its code and its diagrams have colors that follow the text', async () => {
  const { context, page } = await signedIn();
  await page.locator('#theme').selectOption('light');
  await newDraft(page, 'Colors', body);
  await page.locator('#body-colors span', { hasText: /^const$/ }).waitFor();
  const red = 'rgb(215, 58, 73)';
  const keywords = await colored(page, red);
  assert.ok(keywords.includes('const') && keywords.includes('flowchart') && keywords.includes('-->'), String(keywords));
  assert.equal(keywords.filter((word) => word === 'const').length, 1, 'an unknown language stays plain');
  assert.ok((await colored(page, 'rgb(0, 92, 197)')).includes('## A title'));
  await aligned(page, 'a whole text');

  // a fence that nothing closes: every line after it is its code
  await page.locator('#body').fill(body.replace('## A title', '~~~'));
  assert.ok(!(await colored(page, red)).includes('flowchart'));
  await page.locator('#body').fill(body);
  assert.ok((await colored(page, red)).includes('flowchart'));

  // equal lines, added and removed at several places
  await page.locator('#body').press('ControlOrMeta+Home');
  for (const key of ['Enter', 'Enter', 'ArrowDown', 'ArrowDown', 'Enter', 'Enter', 'Backspace', 'ArrowDown', 'ArrowDown', 'Enter', 'Delete']) {
    await page.keyboard.press(key);
    await aligned(page, `after ${key}`);
  }
  await page.locator('#body').press('ControlOrMeta+End');
  for (let count = 0; count < 40; count++) await page.keyboard.press('Enter');
  await page.keyboard.type('The end');
  await aligned(page, 'at the end');
  const below = await page.evaluate(() => {
    const line = /** @type {HTMLElement} */ (document.querySelector('#body-colors > :last-child'));
    return line.getBoundingClientRect().bottom - /** @type {HTMLElement} */ (document.getElementById('body-box')).getBoundingClientRect().bottom;
  });
  // browsers keep the caret in view, not the space under its line
  assert.ok(below < 8, `the line being written is in view: ${below}`);
  await context.close();
});

test('another draft opens with its own text in color', async () => {
  const { context, page } = await signedIn();
  await newDraft(page, 'Other', 'Other line.\n\n'.repeat(80));
  await page.locator('#draft-view a.back').click();
  await newDraft(page, 'Long', 'Line.\n\n'.repeat(80));
  await page.locator('#draft-view a.back').click();
  await page.locator('#drafts a', { hasText: 'Other' }).click();
  await page.locator('#body-colors', { hasText: 'Other line.' }).waitFor();
  await aligned(page, 'the other draft');
  await context.close();
});

test('without its colors, the text stays readable and editable', async () => {
  const { context, page } = await signedIn();
  await page.route('**/editor/assets/colors.js', (route) => route.abort());
  await page.goto(`${editor.origin}/editor/`);
  await newDraft(page, 'Plain', body);
  assert.notEqual(await page.locator('#body').evaluate((field) => getComputedStyle(field).color), 'rgba(0, 0, 0, 0)');
  assert.ok(await page.locator('#body-colors').isHidden());
  await context.close();
});
