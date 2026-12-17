import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Previewer } from '../server/preview.js';
import { article, legacy, owner, startEditor } from './harness.js';

// renders with the site's real Astro build and Mermaid pipeline, so it needs Playwright's Chromium
/** @type {Awaited<ReturnType<typeof startEditor>>} */
let editor;
before(async () => { editor = await startEditor(); });
after(() => editor.close());

const body = `## Diagram

\`\`\`mermaid
flowchart LR
  accTitle: Writing flow
  accDescr: A draft becomes a pull request.
  Draft --> Pull[Pull request] --> Site
\`\`\`

\`\`\`mermaid
flowchart TB
  subgraph before [Before]
    direction LR
    a --> b --> c
  end
  subgraph after [After]
    direction LR
    d --> e
  end
  before ~~~ after
\`\`\`

> [!WARNING]
> Read *this* first.

> [!tip]\\
> After a hard break.

> [!NOTE] in a sentence

## Code

\`\`\`ts
const answer: number = 42;
\`\`\`

\`\`\`ocaml
let[@tail_mod_cons] rec reject (Cons cons_r : _ cons) value =
  if cons_r.value != value then
    match cons_r.next with
    | S Nil -> raise_notrace Not_found
    | S (Cons _ as cons) -> reject cons value
  else cons_r.next
\`\`\`

<script>window.parent.document.title = 'escaped';</script>
`;

/** @param {import('./harness.js').Client} client @param {Partial<import('../server/article.js').Fields>} fields */
async function draftWith(client, fields) {
  const created = await client.json('/editor/api/drafts', { method: 'POST' });
  const saved = await client.json(`/editor/api/drafts/${created.data.draft.id}`, {
    method: 'PUT', body: { revision: created.data.draft.revision, fields: article(fields) },
  });
  return saved.data.draft;
}

test('the preview is the site article page, with diagrams and highlighted code, and runs no script', { timeout: 180_000 }, async () => {
  const client = editor.client();
  await client.signIn(owner.login);
  const draft = await draftWith(client, { title: 'Preview check', slug: 'preview-check', body });

  const response = await client.fetch(`/editor/preview/drafts/${draft.id}?theme=dark`, {
    headers: { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'iframe' },
  });
  const html = await response.text();
  assert.equal(response.status, 200, html);
  const csp = response.headers.get('content-security-policy') ?? '';
  assert.match(csp, /^sandbox allow-same-origin;/);
  assert.match(csp, /default-src 'none'/);
  assert.doesNotMatch(csp, /script-src/, 'no script source is allowed');
  assert.equal(response.headers.get('x-frame-options'), 'SAMEORIGIN');

  assert.match(html, /^<!DOCTYPE html><html data-theme="dark" lang="en">/i);
  assert.match(html, /<div class="article-page">/);
  assert.match(html, /<h1>Preview check<\/h1>/);
  assert.match(html, /class="contents"[\s\S]*href="#diagram"/, 'two sections give a table of contents');
  assert.match(html, /<link rel="canonical" href="https:\/\/andreasimonecosta\.dev\/posts\/preview-check\/">/);
  assert.match(html, /class="mermaid-diagram"[^>]*aria-label="Writing flow"/);
  assert.match(html, /<img class="mermaid-light" src="data:image\/svg\+xml,/);
  assert.match(html, /<img class="mermaid-dark" src="data:image\/svg\+xml,/);
  const [, , groups] = html.split('<img class="mermaid-light" src="');
  const widths = [...decodeURIComponent(groups.split('"')[0]).matchAll(/class="cluster[^>]*><rect[^>]* width="([\d.]+)"/g)].map(([, width]) => width);
  assert.ok(widths.length === 2 && widths[0] === widths[1], `groups in one column have one width: ${widths}`);
  assert.match(html, /<div class="callout callout-warning" role="note"><p class="callout-title">Warning<\/p>\s*<p>Read <em>this<\/em> first\.<\/p>\s*<\/div>/);
  assert.match(html, /<p class="callout-title">Tip<\/p>\s*<p>\s*After a hard break\.<\/p>/);
  assert.match(html, /<blockquote>\s*<p>\[!NOTE\] in a sentence<\/p>/);
  assert.match(html, /<pre class="astro-code[^"]*"[^>]*data-language="ts">/);
  assert.match(html, /--shiki-dark:/);
  // the OCaml grammar used to leave the entire body in the default color
  for (const token of ['reject', 'if', 'match', 'else']) {
    assert.match(html, new RegExp(`>\\s*${token}</span>`), `highlighted OCaml token: ${token}`);
  }

  const stylesheet = /<link rel="stylesheet" href="(\/editor\/preview\/_astro\/[^"]+\.css)">/.exec(html);
  assert.ok(stylesheet, 'the page links the site stylesheet');
  const css = await client.fetch(stylesheet[1]);
  assert.equal(css.status, 200);
  assert.equal(css.headers.get('content-type'), 'text/css; charset=utf-8');
  const font = /url\((\/editor\/preview\/_astro\/[^)]+\.woff2)\)/.exec(await css.text());
  assert.ok(font, 'the stylesheet uses the site fonts');
  assert.equal((await client.fetch(font[1])).status, 200);
  assert.equal((await editor.client().fetch(stylesheet[1])).status, 401, 'assets need the session too');
  assert.equal((await editor.client().fetch(`/editor/preview/drafts/${draft.id}`)).status, 401);
});

test('a preview after a change draws again only the diagrams that changed', { timeout: 180_000 }, async () => {
  const client = editor.client();
  await client.signIn(owner.login);
  let draft = await draftWith(client, { title: 'Diagram reuse', slug: 'diagram-reuse', body });
  const kept = () => readdir(join(editor.folder, 'tmp', 'preview', 'cache', 'mermaid')).then((names) => names.length);
  /** @param {string} text */
  const preview = async (text) => {
    const saved = await client.json(`/editor/api/drafts/${draft.id}`, {
      method: 'PUT', body: { revision: draft.revision, fields: article({ title: 'Diagram reuse', slug: 'diagram-reuse', body: text }) },
    });
    draft = saved.data.draft;
    const html = await (await client.fetch(`/editor/preview/drafts/${draft.id}`)).text();
    assert.equal(html.split('<img class="mermaid-light"').length - 1, 2, 'both diagrams are on the page');
  };
  await preview(body);
  const before = await kept();
  await preview(`${body}\nA new paragraph.\n`);
  assert.equal(await kept(), before, 'a change of the text draws no diagram again');
  await preview(body.replace('Draft --> Pull', 'Idea --> Draft --> Pull'));
  assert.equal(await kept(), before + 1, 'a changed diagram is drawn again');
});

test('a preview that nobody waits for any more is not built', async () => {
  const previewer = new Previewer(join(editor.folder, 'unused'));
  const left = AbortSignal.abort();
  await assert.rejects(previewer.render('---\ntitle: Gone\n---\n', left), (error) => error === left.reason);
});

test('a broken diagram or field shows why the preview failed', { timeout: 180_000 }, async () => {
  const client = editor.client();
  await client.signIn(owner.login);
  const broken = await draftWith(client, { slug: 'broken-diagram', body: '```mermaid\nflowchart LR\n  A --> \n```\n' });
  const response = await client.fetch(`/editor/preview/drafts/${broken.id}`);
  assert.equal(response.status, 422);
  assert.match(await response.text(), /Invalid Mermaid diagram/);

  const invalid = await draftWith(client, { slug: 'not a slug' });
  const page = await client.fetch(`/editor/preview/drafts/${invalid.id}`);
  assert.equal(page.status, 422);
  assert.match(await page.text(), /letters, digits and hyphens/);
});

test('a published article previews from its own file, with its address and details', { timeout: 180_000 }, async () => {
  const client = editor.client();
  await client.signIn(owner.login);
  const opened = await client.json('/editor/api/published/edit', { method: 'POST', body: { source: legacy.it } });
  const { draft } = opened.data;
  const saved = await client.json(`/editor/api/drafts/${draft.id}`, {
    // a blank line before the text, which the published file did not have
    method: 'PUT', body: { revision: draft.revision, fields: { ...draft.fields, title: 'Titolo rivisto', body: `\n${draft.fields.body}` } },
  });
  assert.equal(saved.status, 200);
  const response = await client.fetch(`/editor/preview/drafts/${draft.id}`);
  const html = await response.text();
  assert.equal(response.status, 200, html);
  assert.match(html, /<html[^>]* lang="it"/);
  assert.match(html, /<h1>Titolo rivisto<\/h1>/);
  assert.match(html, /<link rel="canonical" href="https:\/\/andreasimonecosta\.dev\/it\/posts\/che-diamine-%C3%A8-un-mapped-type-omomorfo\/">/);
  assert.equal((await editor.client().fetch(`/editor/preview/drafts/${draft.id}`)).status, 401);
});
