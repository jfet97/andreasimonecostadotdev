/*
 * Loads a native backup made by utterances-to-remark42.mjs into a Remark42 site that has no comments,
 * then checks every thread's count. A native import deletes the site's comments first, so this refuses
 * a site that has any. The admin password comes from ADMIN_PASSWD, never from the command line.
 */
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';

const { values } = parseArgs({ options: { server: { type: 'string' }, file: { type: 'string' } } });
const password = process.env.ADMIN_PASSWD;
if (!values.server || !values.file || !password) {
  console.error('Usage: ADMIN_PASSWD=... import-remark42.mjs --server URL --file BACKUP');
  process.exit(2);
}
const server = new URL(values.server).origin;
const backup = readFileSync(values.file, 'utf8');
const [meta, ...records] = backup.trimEnd().split('\n').map((line) => JSON.parse(line));
const site = meta.site;
if (!site || records.some(({ locator }) => locator.site !== site)) throw new Error('the backup must name one site');

const expected = new Map();
for (const { locator } of records) expected.set(locator.url, (expected.get(locator.url) ?? 0) + 1);

async function call(path, init = {}, status = 200) {
  const response = await fetch(new URL(path, server), {
    ...init,
    headers: { authorization: `Basic ${Buffer.from(`admin:${password}`).toString('base64')}`, ...init.headers },
    signal: AbortSignal.timeout(180_000),
  });
  if (response.status !== status) throw new Error(`${init.method ?? 'GET'} ${path}: HTTP ${response.status} ${await response.text()}`);
  return response;
}

// the comments the site holds, deleted ones included: every line of an export after its metadata
const stored = async () => (await (await call(`/api/v1/admin/export?site=${encodeURIComponent(site)}&mode=stream`)).text())
  .trimEnd().split('\n').slice(1).filter(Boolean).map((line) => JSON.parse(line));

const before = await stored();
if (before.length) {
  console.error(`Refused: site ${site} on ${server} holds ${before.length} comments, which an import would delete.`);
  process.exit(1);
}
await call(`/api/v1/admin/import?site=${encodeURIComponent(site)}&provider=native`, {
  method: 'POST', body: backup, headers: { 'content-type': 'application/json' },
}, 202);
await call(`/api/v1/admin/wait?site=${encodeURIComponent(site)}&timeout=2m`);

const after = new Set((await stored()).map(({ id }) => id));
const lost = records.filter(({ id }) => !after.has(id)).map(({ id }) => id);
const counts = [];
for (const [url, count] of expected) {
  const query = new URLSearchParams({ site, url });
  const { count: shown } = await (await call(`/api/v1/count?${query}`)).json();
  counts.push({ url, expected: count, shown });
}
console.log(JSON.stringify({ site, imported: after.size, expected: records.length, threads: counts }, null, 2));
if (lost.length || after.size !== records.length || counts.some(({ expected: count, shown }) => count !== shown)) {
  console.error(`Import check failed${lost.length ? `; missing ${lost.join(', ')}` : ''}. Keep the comments switch on Utterances.`);
  process.exit(1);
}
