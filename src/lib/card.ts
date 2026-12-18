/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { chromium, type Browser, type Page } from 'playwright';
import type { Language } from './site';

/** What a share card shows: the site's wordmark, an optional line above the title, the title, an optional text of 3 lines at most and a footer line. */
export type Card = { lang: Language; kicker?: string; title: string; text?: string; footer: string };

export const cardSize = { width: 1200, height: 630 };

const require = createRequire(import.meta.url);
// the site's own fonts, inlined, as the page loads nothing from the network
const fonts = ['@fontsource-variable/fraunces/wght.css', '@fontsource-variable/inter/wght.css'].map((name) => {
  const file = require.resolve(name);
  return readFileSync(file, 'utf8').replace(/url\(\.\/files\/([^)]+)\)/g, (_, font: string) =>
    `url(data:font/woff2;base64,${readFileSync(join(dirname(file), 'files', font)).toString('base64')})`);
}).join('\n');

// the light colors of site.css
const template = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
${fonts}
* { box-sizing: border-box; }
html, body { margin: 0; }
body {
  display: flex; flex-direction: column; width: ${cardSize.width}px; height: ${cardSize.height}px; padding: 64px 80px 56px;
  border-top: 12px solid #513ba2; background: #f8f6f1; color: #23241f; font-family: 'Inter Variable', sans-serif;
}
.wordmark { font: 620 56px/.9 'Fraunces Variable', serif; letter-spacing: -.075em; }
.wordmark span, .kicker { color: #513ba2; }
main { display: flex; flex: 1; flex-direction: column; justify-content: safe center; min-height: 0; padding: 36px 0; overflow: hidden; }
/* the fit below measures the overflow, which a shrinking child would hide */
main > * { flex-shrink: 0; }
.kicker { margin: 0 0 18px; font: 600 26px/1.2 'Inter Variable', sans-serif; }
h1 { margin: 0; font-family: 'Fraunces Variable', serif; font-weight: 540; line-height: 1.08; letter-spacing: -.01em; text-wrap: balance; }
.text {
  display: -webkit-box; margin: 22px 0 0; overflow: hidden; color: #5e5e56; font: 400 28px/1.4 'Inter Variable', sans-serif;
  text-wrap: pretty; -webkit-box-orient: vertical; -webkit-line-clamp: 3;
}
footer { padding-top: 24px; border-top: 2px solid #d5d0c4; color: #5e5e56; font: 500 24px/1.2 'Inter Variable', sans-serif; }
[hidden] { display: none; }
</style>
</head>
<body>
<div class="wordmark">asc<span>.</span></div>
<main><p class="kicker"></p><h1></h1><p class="text"></p></main>
<footer></footer>
</body>
</html>`;

// runs inside Chromium: fills the card and makes the title as large as the room allows, at 36 px at least
async function fill({ lang, kicker, title, text, footer }: Card) {
  document.documentElement.lang = lang;
  const set = (selector: string, value?: string) => {
    const element = document.querySelector<HTMLElement>(selector)!;
    element.textContent = value ?? '';
    element.hidden = !value;
  };
  set('.kicker', kicker);
  set('h1', title);
  set('.text', text);
  set('footer', footer);
  await document.fonts.ready;
  const [main, heading] = [document.querySelector('main')!, document.querySelector('h1')!];
  for (let size = 76; size >= 36; size -= 2) {
    heading.style.fontSize = `${size}px`;
    if (main.scrollHeight <= main.clientHeight) return;
  }
}

let session: Promise<{ browser: Browser; page: Page }> | undefined;
let queue: Promise<unknown> = Promise.resolve();
let pending = 0;
let idle: ReturnType<typeof setTimeout> | undefined;

async function open() {
  const browser = await chromium.launch().catch((error: Error) => {
    throw new Error(`Share cards need Playwright's Chromium. Run \`npx playwright install chromium-headless-shell\`.\n${error.message}`);
  });
  try {
    const page = await browser.newPage({ viewport: cardSize });
    await page.route('**', (route) => route.abort());
    await page.setContent(template);
    return { browser, page };
  } catch (error) {
    await browser.close().catch(() => {});
    throw error;
  }
}

function close() {
  const current = session;
  session = undefined;
  current?.then(({ browser }) => browser.close(), () => {}).catch(() => {});
}

/** Answers with the share card as a PNG image of {@link cardSize}. */
export async function cardResponse(card: Card) {
  return new Response(new Uint8Array(await render(card)), { headers: { 'Content-Type': 'image/png' } });
}

async function render(card: Card) {
  pending += 1;
  clearTimeout(idle);
  const task = queue.then(async () => {
    session ??= open();
    try {
      const { page } = await session;
      await page.evaluate(fill, card);
      return await page.screenshot({ type: 'png' });
    } catch (error) {
      // a failed launch or a crashed browser starts again with the next card
      close();
      throw error;
    }
  });
  queue = task.catch(() => {});
  try {
    return await task;
  } finally {
    pending -= 1;
    // close the browser once rendering goes quiet, so builds and checks can exit
    if (!pending) idle = setTimeout(close, 1000);
  }
}
