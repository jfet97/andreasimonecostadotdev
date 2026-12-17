import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright';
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

/** The copy has the text, its height and its place. @param {import('playwright').Page} page @param {string} when */
async function aligned(page, when) {
  const at = await page.evaluate(async () => {
    // browsers tell about a scroll just before they draw the next frame
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const field = /** @type {HTMLTextAreaElement} */ (document.getElementById('body'));
    const copy = /** @type {HTMLElement} */ (document.getElementById('body-colors'));
    const lines = /** @type {HTMLElement[]} */ ([...copy.children]);
    const padding = 2 * parseFloat(getComputedStyle(field).paddingTop);
    const height = lines[lines.length - 1].getBoundingClientRect().bottom - lines[0].getBoundingClientRect().top + padding;
    return { copy: copy.textContent, text: `${field.value}\n`, height, need: field.scrollHeight, room: field.clientHeight, top: copy.scrollTop, scrolled: field.scrollTop };
  });
  assert.equal(at.copy, at.text, when);
  assert.ok(Math.abs(Math.max(at.height, at.room) - at.need) <= 1, `${when}: the copy is ${at.height} high, the text ${at.need}`);
  assert.equal(at.top, at.scrolled, `${when}: both are scrolled to the same place`);
}

/** The largest difference of one color channel. @param {import('playwright').Page} page @param {Buffer[]} pictures */
const difference = (page, pictures) => page.evaluate(async (encoded) => {
  const [a, b] = await Promise.all(encoded.map(async (data) => {
    const image = new Image();
    image.src = `data:image/png;base64,${data}`;
    await image.decode();
    const canvas = /** @type {OffscreenCanvasRenderingContext2D} */ (new OffscreenCanvas(image.width, image.height).getContext('2d'));
    canvas.drawImage(image, 0, 0);
    return canvas.getImageData(0, 0, image.width, image.height).data;
  }));
  return a.reduce((most, value, index) => Math.max(most, Math.abs(value - b[index])), 0);
}, pictures.map((picture) => picture.toString('base64')));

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
  assert.ok(await page.locator('#body').evaluate((field) => field.scrollTop + field.clientHeight > field.scrollHeight - 30), 'the line being written is in view');
  await context.close();
});

test('the copy is drawn exactly where the text area has its text, also with a scroll bar', async (t) => {
  const bars = await chromium.launch({ ignoreDefaultArgs: ['--hide-scrollbars'] });
  t.after(() => bars.close());
  const { context, page } = await signedIn(bars);
  const paragraph = 'Words of many lengths, a\tb, non\u00a0breaking\u00a0spaces\u00a0here, \u{1f9f5} \u7e4a\u7dad, trailing   \n' + 'long'.repeat(30);
  await newDraft(page, 'Drawn', Array.from({ length: 30 }, (_, index) => `${index} ${paragraph}`).join('\n\n'));
  const field = page.locator('#body');
  await page.locator('#body-colors > div').first().waitFor();
  for (const top of [0, 333, 1e6]) {
    await field.evaluate((area, to) => { area.scrollTop = to; }, top);
    await aligned(page, `scrolled to ${top}`);
    const copy = await field.screenshot();
    await field.evaluate((area) => {
      area.style.color = 'var(--ink)';
      /** @type {HTMLElement} */ (area.previousElementSibling).style.visibility = 'hidden';
    });
    // blending the same color on two layers can round differently
    assert.ok(await difference(page, [copy, await field.screenshot()]) <= 2, `scrolled to ${top}: the same picture`);
    await field.evaluate((area) => {
      area.style.color = '';
      /** @type {HTMLElement} */ (area.previousElementSibling).style.visibility = '';
    });
  }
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
  // as the browser's search does
  await page.locator('#body-colors').evaluate((copy) => { copy.scrollTop += 500; });
  await aligned(page, 'after the copy scrolled by itself');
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
