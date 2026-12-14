/*
 * Loads a Remark42 v1.19 native backup into the comments-bootstrap service of deploy/compose.comments.yaml,
 * then checks every comment ID and the count of every thread. That server has no network, so each request
 * runs curl inside its container against the API on loopback, with the admin password the container keeps
 * in its private /tmp: the password never leaves it. An import or a restore deletes all comments of the site
 * first; deploy/comments.md tells when to run this.
 */
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gunzipSync } from 'node:zlib';

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function json(line, where) {
  try {
    return JSON.parse(line);
  } catch {
    throw new Error(`${where} is not JSON`);
  }
}

/*
 * Reads a native backup: the version 1 header of the site, then one comment of that site per line, each ID
 * once. Anything else, such as an empty body, an HTML page or a backup of another site, is refused.
 */
export function parseBackup(text, site, { allowEmpty = false } = {}) {
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  if (!lines.length) throw new Error('the backup is empty');
  const meta = json(lines[0], 'line 1');
  if (!isObject(meta) || meta.version !== 1 || meta.site !== site
    || Object.keys(meta).some((key) => !['version', 'site', 'users', 'posts'].includes(key))
    || ![meta.users, meta.posts].every((list) => list === null || Array.isArray(list))) {
    throw new Error(`line 1 is not the header of a version 1 backup of site ${site}`);
  }
  const ids = new Set();
  const records = lines.slice(1).map((line, index) => {
    const where = `line ${index + 2}`;
    const record = json(line, where);
    if (!isObject(record) || typeof record.id !== 'string' || !record.id || !isObject(record.user)
      || !isObject(record.locator) || record.locator.site !== site || !URL.canParse(record.locator.url)
      || typeof record.time !== 'string' || Number.isNaN(Date.parse(record.time))) {
      throw new Error(`${where} is not a comment of site ${site}`);
    }
    if (ids.has(record.id)) throw new Error(`comment ${record.id} appears twice`);
    ids.add(record.id);
    return record;
  });
  if (!records.length && !allowEmpty) throw new Error('the backup holds no comments');
  return { meta, records };
}

/*
 * request(path, body) answers { status, body } for a request to the server: a GET, or a POST of body. It
 * follows no redirect, so only the exact statuses below pass. Without replace, the site may hold only
 * comments of an earlier import, whose IDs start with "gh-". A failure after the import has started
 * throws an error whose message says so.
 */
export async function load({ backup, site, replace = false, request }) {
  const { records } = parseBackup(backup, site);
  const query = (params) => new URLSearchParams({ site, ...params });
  // mode=file prepares the whole export before it answers, so a failing export never answers 200
  const stored = async () => {
    const { status, body } = await request(`/api/v1/admin/export?${query({ mode: 'file' })}`);
    if (status !== 200) throw new Error(`the export answered HTTP ${status}`);
    let text;
    try {
      text = gunzipSync(body).toString('utf8');
    } catch {
      throw new Error('the export is not gzip data');
    }
    return parseBackup(text, site, { allowEmpty: true }).records;
  };

  const before = await stored();
  const foreign = before.filter(({ id }) => !id.startsWith('gh-'));
  if (foreign.length && !replace) {
    throw new Error(`site ${site} holds ${foreign.length} comments that no import made, such as ${foreign[0].id}; an import would delete them`);
  }
  const started = await request(`/api/v1/admin/import?${query({ provider: 'native' })}`, Buffer.from(backup));
  if (started.status !== 202) throw new Error(`the import answered HTTP ${started.status}: ${started.body}`);

  try {
    // the import runs in the background, and wait answers "completed" also when it failed
    const waited = await request(`/api/v1/admin/wait?${query({ timeout: '10m' })}`);
    if (waited.status !== 200 || json(waited.body.toString('utf8'), 'the wait answer').status !== 'completed') {
      throw new Error(`the wait answered HTTP ${waited.status}: ${waited.body}`);
    }
    const after = await stored();
    const expected = new Set(records.map(({ id }) => id));
    const present = new Set(after.map(({ id }) => id));
    const threads = new Map();
    for (const { locator, delete: deleted, pendingApproval } of records) {
      threads.set(locator.url, (threads.get(locator.url) ?? 0) + (deleted || pendingApproval ? 0 : 1));
    }
    const counts = [];
    for (const [url, count] of threads) {
      const { status, body } = await request(`/api/v1/count?${query({ url })}`);
      if (status !== 200) throw new Error(`the count of ${url} answered HTTP ${status}`);
      counts.push({ url, expected: count, shown: json(body.toString('utf8'), `the count of ${url}`).count });
    }
    const missing = [...expected].filter((id) => !present.has(id));
    const unexpected = [...present].filter((id) => !expected.has(id));
    return {
      site, replaced: before.length, imported: after.length, expected: records.length, missing, unexpected, threads: counts,
      ok: !missing.length && !unexpected.length && counts.every(({ expected: count, shown }) => count === shown),
    };
  } catch (error) {
    throw new Error(`the import started, but ${error.message}`, { cause: error });
  }
}

// runs curl in the container; its status code goes to stderr, which holds nothing else when curl succeeds
export const containerRequest = (container) => (path, body) => new Promise((resolve, reject) => {
  const args = ['exec', ...(body ? ['-i'] : []), container, 'curl', '--silent', '--show-error', '--max-time', '900',
    '--config', '/tmp/admin.curlrc', '--output', '-', '--write-out', '%{stderr}%{http_code}',
    ...(body ? ['--header', 'content-type: application/json', '--data-binary', '@-'] : []), `http://127.0.0.1:8080${path}`];
  const child = spawn('docker', args, { stdio: [body ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
  const out = [];
  const err = [];
  child.stdout.on('data', (chunk) => out.push(chunk));
  child.stderr.on('data', (chunk) => err.push(chunk));
  child.on('error', reject);
  child.on('close', (code) => {
    const status = Buffer.concat(err).toString('utf8').trim();
    if (code !== 0 || !/^\d{3}$/.test(status)) reject(new Error(`docker exec ${container} curl failed: ${status || `exit ${code}`}`));
    else resolve({ status: Number(status), body: Buffer.concat(out) });
  });
  if (body) child.stdin.end(body);
});

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({
    options: {
      file: { type: 'string' },
      site: { type: 'string', default: 'andreasimonecosta' },
      container: { type: 'string', default: 'personal-comments-comments-bootstrap-1' },
      replace: { type: 'boolean', default: false },
    },
  });
  if (!values.file) {
    console.error('Usage: import-remark42.mjs --file BACKUP[.gz] [--replace] [--site ID] [--container NAME]');
    process.exit(2);
  }
  const raw = readFileSync(values.file);
  const backup = (raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw).toString('utf8');
  try {
    const report = await load({ backup, site: values.site, replace: values.replace, request: containerRequest(values.container) });
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) {
      console.error('The check failed: the site does not hold the backup.');
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
