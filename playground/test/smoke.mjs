/*
 * Smoke test: starts dev/serve.mjs on spare ports, then drives an installed
 * Chrome through the runner and its embedding. It needs the toplevel assets in
 * app/vendor/ocaml/ (scripts/toplevel.sh) and no browser download.
 *
 *   cd playground/test && npm ci && npm run smoke
 *
 * CHROME_PATH selects the browser binary; the default is the Chrome channel.
 * PLAYGROUND_RUNNER_ORIGIN tests a runner served elsewhere, such as the nginx
 * container; its frame-ancestors must include the stand-in site origin.
 * PLAYGROUND_SMOKE_SCREENSHOTS=<dir> saves screenshots of the narrow layout.
 * Every OCaml snippet here is inert and bounded.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const RUNNER_PORT = Number(process.env.PLAYGROUND_RUNNER_PORT ?? 18787);
const SITE_PORT = Number(process.env.PLAYGROUND_SITE_PORT ?? 18788);
const RUNNER = process.env.PLAYGROUND_RUNNER_ORIGIN ?? `http://localhost:${RUNNER_PORT}`;
const SITE = `http://127.0.0.1:${SITE_PORT}`;
const SCREENSHOTS = process.env.PLAYGROUND_SMOKE_SCREENSHOTS;

function startServer() {
  const server = spawn(process.execPath, [fileURLToPath(new URL('../dev/serve.mjs', import.meta.url))], {
    env: { ...process.env, PLAYGROUND_RUNNER_PORT: String(RUNNER_PORT), PLAYGROUND_SITE_PORT: String(SITE_PORT) },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  return new Promise((resolve, reject) => {
    let out = '';
    server.on('error', reject);
    server.on('exit', (code) => reject(new Error(`dev server exited with ${code}`)));
    server.stdout.on('data', (chunk) => {
      out += chunk;
      if (out.includes('runner') && out.includes('site')) resolve(server);
    });
  });
}

/* Run code in the top-level runner page and wait until the run settles. */
async function runCode(page, code, timeout = 30_000) {
  await page.locator('#editor').fill(code);
  await page.locator('#run').click();
  await page.waitForFunction(
    () => document.getElementById('run').textContent === 'Run'
      && !/^(Running|Loading)/.test(document.getElementById('status').textContent),
    null,
    { timeout },
  );
  return page.evaluate(() => ({
    status: document.getElementById('status').textContent,
    output: document.getElementById('output').textContent,
  }));
}

const checks = [];
const check = (name, fn, contextOptions = {}) => checks.push({ name, fn, contextOptions });

check('response headers isolate the page and confine eval to the worker', async () => {
  const page = await fetch(`${RUNNER}/`);
  const pageCsp = page.headers.get('content-security-policy');
  assert.match(pageCsp, /script-src 'self';/);
  assert.doesNotMatch(pageCsp, /unsafe-eval/);
  assert.ok(pageCsp.includes(`frame-ancestors `) && pageCsp.includes(SITE), 'frame-ancestors allows the site');
  assert.match(pageCsp, /require-trusted-types-for 'script'/);
  const worker = await fetch(`${RUNNER}/vendor/ocaml/worker.js`);
  assert.equal(worker.headers.get('content-security-policy'), "default-src 'none'; script-src 'self' 'unsafe-eval'");
  assert.equal((await fetch(`${RUNNER}/_headers`)).status, 404);
});

check('the embedding page keeps a same-origin runner static', async ({ page }) => {
  await page.goto(`${SITE}/`);
  const figure = page.locator('#example-misconfigured');
  assert.equal(await figure.getAttribute('data-ocaml-playground-state'), 'disabled');
  assert.equal(await figure.locator('button').isHidden(), true);
  assert.equal(await page.locator('iframe').count(), 0, 'no iframe before a click');
});

check('a click opens the runner on its own origin and runs the example', async ({ page }) => {
  await page.goto(`${SITE}/`);
  await page.locator('#example-en button').click();
  const iframe = page.locator('#example-en iframe');
  assert.equal(await iframe.getAttribute('sandbox'), 'allow-scripts allow-same-origin');
  const frame = await (await iframe.elementHandle()).contentFrame();
  assert.equal(new URL(frame.url()).origin, RUNNER);
  await frame.waitForFunction(() => /^Done in/.test(document.getElementById('status').textContent), null, { timeout: 30_000 });
  assert.match(await frame.locator('#output').textContent(), /10! = 3628800/);
  assert.equal(await frame.locator('#version').textContent(), '(5.5.2)');
  // the runner reports its height and the parent resizes the iframe
  await page.waitForFunction(() => parseFloat(document.querySelector('#example-en iframe').style.height) > 300);
  // a site theme change reaches the runner through postMessage
  for (const theme of ['dark', 'light']) {
    await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
    await frame.waitForFunction((value) => document.documentElement.dataset.theme === value, theme);
  }
});

check('the Italian embedding has Italian controls and UTF-8 output', async ({ page }) => {
  await page.goto(`${SITE}/`);
  await page.locator('#example-it button').click();
  const frame = await (await page.locator('#example-it iframe').elementHandle()).contentFrame();
  await frame.waitForFunction(() => /^Completato in/.test(document.getElementById('status').textContent), null, { timeout: 30_000 });
  assert.match(await frame.locator('#output').textContent(), /Ciao, caffè!/);
  assert.equal(await frame.locator('#run').textContent(), 'Esegui');
  assert.equal(await frame.evaluate(() => document.documentElement.lang), 'it');
});

check('controls are labelled and keyboard operable', async ({ page }) => {
  await page.goto(`${RUNNER}/`);
  await page.getByRole('button', { name: 'Run' }).waitFor();
  await page.getByRole('button', { name: 'Reset' }).waitFor();
  const editor = page.getByLabel('OCaml code');
  await editor.fill('let a = 1');
  await editor.press('End');
  await editor.press('Tab');
  assert.equal(await editor.inputValue(), 'let a = 1  ', 'Tab indents inside the editor');
  await editor.press('Escape');
  await editor.press('Tab');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'output', 'Esc then Tab leaves the editor');
  await editor.fill('let b = 2');
  await editor.press('Control+Enter');
  await page.waitForFunction(() => /^Done in/.test(document.getElementById('status').textContent), null, { timeout: 30_000 });
  assert.equal(await page.locator('#status').getAttribute('role'), 'status');
});

check('values, types, warnings and effects', async ({ page }) => {
  await page.goto(`${RUNNER}/`);
  let r = await runCode(page, 'let x = 1 + 1\nlet l = List.map (fun n -> n * 2) [1; 2; 3]');
  assert.match(r.output, /val x : int = 2/);
  assert.match(r.output, /val l : int list = \[2; 4; 6\]/);
  r = await runCode(page, 'let f x = let unused = 1 in x');
  assert.match(r.output, /Warning 26/);
  assert.match(r.status, /^Done in/);
  r = await runCode(page, [
    'open Effect',
    'open Effect.Deep',
    'type _ Effect.t += Ask : int Effect.t',
    'let v = try_with (fun () -> perform Ask + 1) ()',
    '  { effc = (fun (type a) (e : a Effect.t) -> match e with',
    '      | Ask -> Some (fun (k : (a, _) continuation) -> continue k 41)',
    '      | _ -> None) }',
  ].join('\n'));
  assert.match(r.output, /val v : int = 42/);
  // each run starts from a fresh environment
  r = await runCode(page, 'let y = x');
  assert.match(r.output, /Unbound value x/);
});

check('type errors point at the right UTF-8 range', async ({ page }) => {
  await page.goto(`${RUNNER}/`);
  const r = await runCode(page, 'let _ = "è" let w : int = "x"');
  assert.equal(r.status, 'The code does not compile.');
  assert.match(r.output, /Error: This (expression|constant) has type string/);
  await page.getByRole('button', { name: 'Go to line 1' }).click();
  const selected = await page.evaluate(() => {
    const e = document.getElementById('editor');
    return e.value.slice(e.selectionStart, e.selectionEnd);
  });
  assert.equal(selected, '"x"');
});

check('uncaught exceptions are reported', async ({ page }) => {
  await page.goto(`${RUNNER}/`);
  const r = await runCode(page, 'let () = failwith "boom"');
  assert.equal(r.status, 'Stopped by an uncaught exception.');
  assert.match(r.output, /Exception: Failure "boom"/);
});

check('output is rendered as text, never as markup', async ({ page }) => {
  await page.goto(`${RUNNER}/`);
  const r = await runCode(page, 'let () = print_string "<b>bold</b><img alt=\\"x\\">"');
  assert.match(r.output, /<b>bold<\/b><img alt="x">/);
  assert.equal(await page.locator('#output b, #output img').count(), 0);
});

check('a runaway loop hits the time limit and the next run recovers', async ({ page }) => {
  await page.goto(`${RUNNER}/`);
  await runCode(page, 'let warm = 1');
  const started = Date.now();
  let r = await runCode(page, 'let rec loop () = loop ()\nlet () = loop ()', 20_000);
  const elapsed = Date.now() - started;
  assert.match(r.status, /time limit exceeded/);
  assert.ok(elapsed >= 9_500 && elapsed < 15_000, `stopped after ${elapsed} ms`);
  r = await runCode(page, 'let ok = 1');
  assert.match(r.output, /val ok : int = 1/);
});

check('Stop kills a running program', async ({ page }) => {
  await page.goto(`${RUNNER}/`);
  await runCode(page, 'let warm = 1');
  await page.locator('#editor').fill('let rec loop () = loop ()\nlet () = loop ()');
  await page.locator('#run').click();
  await page.waitForTimeout(500);
  assert.equal(await page.locator('#run').textContent(), 'Stop');
  await page.locator('#run').click();
  await page.waitForFunction(() => /^Stopped\./.test(document.getElementById('status').textContent), null, { timeout: 5_000 });
  const r = await runCode(page, 'let again = 2');
  assert.match(r.output, /val again : int = 2/);
});

check('flooding output is cut at the limit', async ({ page }) => {
  await page.goto(`${RUNNER}/`);
  const r = await runCode(page, 'let () = for _ = 1 to 1_000_000 do print_endline "0123456789012345678901234567890123456789" done', 20_000);
  assert.match(r.status, /too much output/);
  assert.match(r.output, /\[output truncated\]\n$/);
  assert.ok(r.output.length <= 64 * 1024 + 40, `output length ${r.output.length}`);
});

check('a failed start is reported and the next run starts afresh', async ({ page }) => {
  const missing = (route) => route.fulfill({ status: 404, body: '' });
  await page.context().route('**/vendor/ocaml/stdlib.cmis.js', missing);
  await page.goto(`${RUNNER}/`);
  let r = await runCode(page, 'let a = 1');
  assert.match(r.status, /could not start/);
  await page.context().unroute('**/vendor/ocaml/stdlib.cmis.js', missing);
  r = await runCode(page, 'let a = List.length [1; 2]');
  assert.match(r.output, /val a : int = 2/);
});

check('the worker has no network access', async ({ page }) => {
  await page.goto(`${RUNNER}/`);
  const probe = [
    'external js_eval : string -> string = "caml_js_eval_string"',
    `let () = print_string (js_eval "(function () { try { var x = new XMLHttpRequest(); x.open('GET', '/index.html', false); x.send(); return 'network: allowed'; } catch (e) { return 'network: blocked'; } })()")`,
  ].join('\n');
  const r = await runCode(page, probe);
  assert.match(r.output, /network: blocked/);
});

check('the page enforces Trusted Types', async ({ page }) => {
  await page.goto(`${RUNNER}/`);
  await page.getByRole('button', { name: 'Run' }).waitFor();
  const result = await page.evaluate(() => {
    try {
      document.body.insertAdjacentHTML('beforeend', '<i></i>');
      return 'html sink: allowed';
    } catch {
      return 'html sink: blocked';
    }
  });
  assert.equal(result, 'html sink: blocked');
});

check('a same-origin parent cannot run the playground', async ({ page }) => {
  // the runner's own origin is not in frame-ancestors, so the frame is refused
  await page.route(`${RUNNER}/__same-origin-host`, (route) =>
    route.fulfill({ contentType: 'text/html', body: '<iframe src="/"></iframe>' }));
  await page.goto(`${RUNNER}/__same-origin-host`);
  await page.waitForTimeout(1_000);
  const framed = page.frames().find((f) => f !== page.mainFrame());
  assert.ok(!framed || !(await framed.locator('#editor').count()), 'frame-ancestors blocks the frame');

  // with frame-ancestors removed, the runner's own guard still refuses to run
  await page.route(`${RUNNER}/`, async (route) => {
    const response = await route.fetch();
    const headers = { ...response.headers() };
    headers['content-security-policy'] = headers['content-security-policy'].replace(/frame-ancestors [^;]*;/, '');
    await route.fulfill({ response, headers });
  });
  await page.goto(`${RUNNER}/__same-origin-host`);
  const frame = await (await page.locator('iframe').elementHandle()).contentFrame();
  await frame.waitForFunction(() => /disabled/.test(document.getElementById('status').textContent));
  assert.equal(await frame.locator('#run').isDisabled(), true);
});

check('the embedding and the runner fit a 360 px touch screen', async ({ page }) => {
  await page.goto(`${SITE}/`);
  await page.locator('#example-en button').tap();
  const iframe = page.locator('#example-en iframe');
  const frame = await (await iframe.elementHandle()).contentFrame();
  await frame.waitForFunction(() => /^Done in/.test(document.getElementById('status').textContent), null, { timeout: 30_000 });
  await page.waitForFunction(() => parseFloat(document.querySelector('#example-en iframe').style.height) > 300);
  const overflow = () => document.documentElement.scrollWidth - document.documentElement.clientWidth;
  assert.equal(await page.evaluate(overflow), 0, 'no horizontal scroll on the site');
  assert.equal(await frame.evaluate(overflow), 0, 'no horizontal scroll in the runner');
  const frameWidth = await frame.evaluate(() => document.documentElement.clientWidth);
  for (const id of ['run', 'reset']) {
    const box = await frame.evaluate((i) => document.getElementById(i).getBoundingClientRect().toJSON(), id);
    assert.ok(box.left >= 0 && box.right <= frameWidth, `#${id} is fully visible`);
    assert.ok(box.height >= 44, `#${id} is at least 44 px tall`);
  }
  assert.equal(await frame.evaluate(() => getComputedStyle(document.getElementById('editor')).fontSize), '16px');
  if (SCREENSHOTS) {
    await page.screenshot({ path: join(SCREENSHOTS, 'narrow-light.png'), fullPage: true });
    await page.evaluate(() => { document.documentElement.dataset.theme = 'dark'; });
    await frame.waitForFunction(() => document.documentElement.dataset.theme === 'dark');
    await page.screenshot({ path: join(SCREENSHOTS, 'narrow-dark.png'), fullPage: true });
  }
}, { viewport: { width: 360, height: 740 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });

const server = await startServer();
const browser = await chromium.launch(
  process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chrome' },
);
let failed = 0;
try {
  for (const { name, fn, contextOptions } of checks) {
    const context = await browser.newContext(contextOptions);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    try {
      await fn({ page });
      assert.deepEqual(errors, [], 'no uncaught page errors');
      console.log(`ok    ${name}`);
    } catch (error) {
      failed++;
      console.log(`FAIL  ${name}\n      ${error.message.split('\n').join('\n      ')}`);
    } finally {
      await context.close();
    }
  }
} finally {
  await browser.close();
  server.kill();
}
console.log(failed ? `${failed} of ${checks.length} checks failed` : `all ${checks.length} checks passed`);
process.exitCode = failed ? 1 : 0;
