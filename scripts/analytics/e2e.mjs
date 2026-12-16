/*
 * Runs the real pipeline in disposable containers: site image, nginx fragment, collector and GoatCounter.
 * Usage: node scripts/analytics/e2e.mjs <site image>. Everything in it is synthetic and goes away at the end.
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const image = process.argv[2];
assert.ok(image, 'name the site image to test');
const deploy = resolve(import.meta.dirname, '../../deploy');
const run = `analytics-e2e-${randomBytes(3).toString('hex')}`;
const dir = mkdtempSync(join(tmpdir(), `${run}-`));
const password = randomBytes(12).toString('hex');
const tokenFile = join(dir, 'token');
const browser = 'Mozilla/5.0 (X11; Linux aarch64) Gecko/20100101 Firefox/150.0 marker-agent';
const spoolDir = '/var/spool/analytics';

writeFileSync(tokenFile, 'not-yet\n');
// the container's user reads it; the folder itself is private
chmodSync(tokenFile, 0o644);
writeFileSync(join(dir, 'analytics.yaml'), `
services:
  collector:
    environment: { INTERVAL_SECONDS: "1" }
volumes:
  data: { name: ${run}-data }
  spool: { name: ${run}-spool }
`);
writeFileSync(join(dir, 'site.yaml'), `
services:
  website:
    ports: ["127.0.0.1:0:8080"]
volumes:
  analytics-spool: { name: ${run}-spool }
networks:
  ingress: { external: false, name: ${run}-site }
`);

const env = { ...process.env, SITE_IMAGE: image, SITE_HOST: 'site.test', ANALYTICS_TOKEN_FILE: tokenFile, ANALYTICS_PORT: '0' };
const docker = (...args) => execFileSync('docker', args, { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const compose = (project, ...files) => (...args) => docker('compose', '-p', `${run}-${project}`, ...files.flatMap((file) => ['-f', resolve(deploy, file)]), ...args);
const analytics = compose('analytics', 'compose.analytics.yaml', join(dir, 'analytics.yaml'));
const site = compose('site', 'compose.yaml', 'compose.analytics-site.yaml', join(dir, 'site.yaml'));
// the same one-off container that the first installation uses
const goatcounter = (...args) => analytics('run', '--rm', '--no-deps', '-T', 'goatcounter', ...args);
const inWebsite = (...args) => site('exec', '-T', 'website', ...args);

function call(base, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((done, fail) => {
    const outgoing = request(`http://${base}${path}`, { method, headers, agent: false, timeout: 10_000 }, async (response) => {
      let text = '';
      for await (const chunk of response) text += chunk;
      done({ status: response.statusCode, headers: response.headers, text });
    });
    outgoing.on('timeout', () => outgoing.destroy(new Error('timeout'))).on('error', fail).end(body);
  });
}

const rows = (output) => JSON.parse(output.trim() || '[]') ?? [];
const query = (sql) => rows(analytics('exec', '-T', 'goatcounter', 'goatcounter', 'db', 'query', '-format=json', sql));

/** What the dashboard should hold. */
const expected = { pages: {}, sources: {} };
function expectLoad(page, source = '') {
  // GoatCounter leaves the final slash out
  const path = page.length > 1 ? page.replace(/\/$/, '') : page;
  expected.pages[path] = (expected.pages[path] ?? 0) + 1;
  expected.sources[source] = (expected.sources[source] ?? 0) + 1;
}

const tally = (found) => Object.fromEntries(found.map(({ name, total }) => [name, Number(total)]));
const stored = () => ({
  pages: tally(query('select path as name, sum(total) as total from hit_counts join paths using (path_id) group by path')),
  sources: tally(query('select ref as name, sum(total) as total from ref_counts join refs using (ref_id) group by ref')),
});

/** Waits for the page loads to arrive, then long enough to see one that arrives twice. */
async function settle(what) {
  const total = (counts) => Object.values(counts.pages).reduce((sum, count) => sum + count, 0);
  const deadline = Date.now() + 60_000;
  while (total(stored()) < total(expected) && Date.now() < deadline) await sleep(1000);
  // GoatCounter writes every 10 seconds
  await sleep(13_000);
  assert.deepEqual(stored(), expected, what);
  console.log(`ok: ${what}`);
}

async function main() {
  // first installation, before anything listens
  goatcounter('db', 'create', 'site', '-createdb', '-vhost=analytics.test', '-user.email=owner@analytics.test', `-user.password=${password}`);
  goatcounter('db', 'query', '-format=exec', readFileSync(join(deploy, 'analytics-settings.sql'), 'utf8'));
  goatcounter('db', 'create', 'apitoken', '-user=1', '-name=collector', '-perm=count');
  goatcounter('db', 'create', 'apitoken', '-user=1', '-name=other', '-perm=site_read');
  const token = (name) => rows(goatcounter('db', 'query', '-format=json', `select token from api_tokens where name = '${name}'`))[0].token;
  const otherToken = token('other');
  const collectorToken = token('collector');
  writeFileSync(tokenFile, collectorToken);
  // "create" also makes the spool
  analytics('create');
  analytics('up', '-d', '--wait', 'goatcounter');
  site('up', '-d', '--no-build', '--wait', 'website');
  const website = () => site('port', 'website', '8080').trim();
  const dashboard = () => analytics('port', 'goatcounter', '8080').trim();
  const load = (path, headers = {}, method = 'GET') => call(website(), path, { method, headers: { 'User-Agent': browser, ...headers } });

  // the collector starts later, so the spool keeps every line until it has been checked
  const spool = () => inWebsite('sh', '-c', `cat ${spoolDir}/*.log 2>/dev/null || true`);
  let seen = 0;
  const newLines = () => {
    const lines = spool().split('\n').slice(0, -1);
    const added = lines.slice(seen);
    seen = lines.length;
    return added.map((text) => JSON.parse(text));
  };

  // every page of the sitemaps counts; every other page of the site (the redirects) does not
  const canonical = (await Promise.all(['/en/sitemap.xml', '/it/sitemap.xml'].map((path) => load(path))))
    .flatMap(({ text }) => [...text.matchAll(/<loc>([^<]+)<\/loc>/g)].map(([, url]) => decodeURI(new URL(url).pathname)));
  const root = '/usr/share/nginx/html';
  const built = inWebsite('find', root, '-name', 'index.html').trim().split('\n')
    .map((file) => file.slice(root.length, -'index.html'.length));
  assert.ok(canonical.includes('/') && canonical.includes('/it/') && canonical.length > 10);
  assert.deepEqual(canonical.filter((page) => !built.includes(page)), []);
  assert.deepEqual(newLines(), [], 'sitemaps do not count');
  for (const page of built) assert.equal((await load(encodeURI(page))).status, 200, page);
  assert.deepEqual(newLines().map(({ page }) => page).sort(), [...canonical].sort());
  for (const page of canonical) expectLoad(page);
  console.log(`ok: ${canonical.length} public pages count, ${built.length - canonical.length} redirects do not`);

  const english = canonical.find((page) => /^\/posts\/.+/.test(page));
  const italian = canonical.find((page) => /^\/it\/posts\/.+/.test(page));
  const { etag } = (await load(encodeURI(english))).headers;
  assert.ok(etag);
  expectLoad(english);
  newLines();
  // [what, path, headers, status, source in the spool or null when the request does not count, method]
  const cases = [
    ['a browser', italian, { 'Sec-Fetch-Dest': 'document', 'Sec-Fetch-Mode': 'navigate' }, 200, ''],
    ['a revalidation', english, { 'If-None-Match': etag }, 304, ''],
    ['a query string', english, {}, 200, '', 'GET', '?utm_source=marker-query&email=a@b.c'],
    ['an address without the final slash', english.slice(0, -1), {}, 301, null],
    ['an explicit index.html', `${english}index.html`, {}, 200, ''],
    ['HEAD', english, {}, 200, null, 'HEAD'],
    ['POST', english, {}, 405, null, 'POST'],
    ['a missing page', '/marker-missing/', {}, 404, null],
    ['the health check', '/healthz', {}, 200, null],
    ['the feed', '/index.xml', {}, 200, null],
    ['the article index', '/posts.json', {}, 200, null],
    ['a range', english, { Range: 'bytes=0-9' }, 206, null],
    ['a prefetch', english, { 'Sec-Purpose': 'prefetch' }, 200, null],
    ['a prerender', english, { 'Sec-Purpose': 'prefetch;prerender' }, 200, null],
    ['an old prefetch', english, { 'X-Moz': 'prefetch' }, 200, null],
    ['a link preview', english, { Purpose: 'preview' }, 200, null],
    ['a fetch by a script', english, { 'Sec-Fetch-Dest': 'empty' }, 200, null],
    ['a frame', english, { 'Sec-Fetch-Dest': 'iframe' }, 200, null],
    ['no User-Agent', english, { 'User-Agent': '' }, 200, null],
    ...[
      'Mozilla/5.0 (compatible; Googlebot/2.1)', 'Mozilla/5.0 (compatible; GPTBot/1.2)', 'curl/8.7', 'Wget/1.21',
      'Mozilla/5.0 HeadlessChrome/140', 'facebookexternalhit/1.1', 'python-requests/2.32', 'Uptime-Kuma/2.0', 'Example/1.0',
    ].map((agent) => [agent, english, { 'User-Agent': agent }, 200, null]),
    ['a Cubot phone', english, { 'User-Agent': 'Mozilla/5.0 (Linux; Android 14; CUBOT X70) Chrome/140 Mobile Safari/537.36' }, 200, ''],
    ...Object.entries({
      'https://andreasimonecosta.dev/it/?marker-ref': 'internal',
      'https://editor.andreasimonecosta.dev/marker-ref': 'internal',
      'https://www.example.org/marker-ref?q=marker-ref#x': 'www.example.org',
      'https://example.org:8443/marker-ref': 'example.org',
      'https://notandreasimonecosta.dev/': 'notandreasimonecosta.dev',
      'https://xn--caf-dma.example.com/': 'xn--caf-dma.example.com',
      'http://192.0.2.7/marker-ref': 'other',
      'http://[2001:db8::7]/marker-ref': 'other',
      'http://marker-intranet/': 'other',
      'http://marker-host.lan:8080/x': 'other',
      'https://marker-user:marker-pass@example.org/': 'other',
      'https://example.org": "marker-ref': 'other',
      'android-app://com.example.marker/': 'other',
      'marker-ref': 'other',
    }).map(([referrer, source]) => [`from ${referrer}`, italian, { Referer: referrer }, 200, source]),
  ];
  const labels = { internal: 'Internal navigation', other: 'Other' };
  for (const [what, path, headers, status, source, method, search = ''] of cases) {
    assert.equal((await load(encodeURI(path) + search, headers, method)).status, status, what);
    const page = path.replace(/index\.html$/, '');
    assert.deepEqual(newLines(), source === null ? [] : [{ page, source }], what);
    if (source !== null) expectLoad(page, labels[source] ?? source.replace(/^www\./, ''));
  }
  assert.doesNotMatch(spool(), /marker|\d+\.\d+\.\d+\.\d+|Mozilla|\?/);
  console.log(`ok: ${cases.length} kinds of request`);

  // the private side
  const post = (headers) => call(dashboard(), '/api/v0/count', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: '{"no_sessions":true,"hits":[{"path":"/marker-forged"}]}',
  });
  assert.equal((await post({})).status, 401);
  assert.equal((await post({ Authorization: 'Bearer wrong' })).status, 401);
  assert.equal((await post({ Authorization: `Bearer ${otherToken}` })).status, 403);
  for (const path of ['/', '/settings/main', '/api/v0/stats/hits', '/api/v0/export/1']) {
    const { status, text } = await call(dashboard(), path);
    assert.ok([303, 401, 403].includes(status), `${path} without a login: ${status}`);
    assert.doesNotMatch(text, /\/posts\//);
  }
  console.log('ok: the dashboard and the API refuse strangers');

  // a finished hour, as after a long stop of the collector
  const earlier = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString().slice(0, 13);
  inWebsite('sh', '-c', `echo '{"page":"/","source":"t.co"}' > ${spoolDir}/${earlier}.log`);
  expectLoad('/', 'X');

  analytics('up', '-d', '--wait', 'collector');
  await settle('each page load is stored once');
  assert.ok(!inWebsite('ls', spoolDir).includes(earlier), 'a finished hour is deleted');
  assert.equal(query(`select hour from hit_counts where hour like '${earlier.replace('T', ' ')}%'`).length, 1, 'it belongs to its own hour');

  analytics('restart', 'collector', 'goatcounter');
  analytics('up', '-d', '--wait');
  await settle('a restart repeats nothing and loses nothing');

  analytics('stop', 'goatcounter');
  for (const page of [english, italian]) {
    await load(encodeURI(page));
    expectLoad(page);
  }
  await sleep(3000);
  analytics('restart', 'collector');
  site('up', '-d', '--no-build', '--wait', '--force-recreate', 'website');
  await load('/it/');
  expectLoad('/it/');
  analytics('up', '-d', '--wait', 'goatcounter');
  await settle('page loads wait for GoatCounter, also when the site is replaced');

  const login = await call(dashboard(), '/user/requestlogin', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ email: 'owner@analytics.test', password }).toString(),
  });
  const [cookie] = login.headers['set-cookie'].map((value) => value.split(';')[0]);
  const overview = await call(dashboard(), '/', { headers: { Cookie: cookie } });
  assert.equal(overview.status, 200);
  assert.match(overview.text, /owner@analytics\.test|\/user\/logout/);
  const backup = 'goatcounter-data/backup.sqlite3';
  analytics('exec', '-T', 'goatcounter', 'goatcounter', 'db', 'query', '-format=exec', `vacuum into '${backup}'`);
  const copied = analytics('exec', '-T', 'goatcounter', 'goatcounter', 'db', 'query', `-db=sqlite+${backup}`, '-format=json', 'select sum(total) as total from hit_counts');
  assert.equal(Number(rows(copied)[0].total), Object.values(expected.pages).reduce((sum, count) => sum + count, 0));
  console.log('ok: the owner signs in, and a backup holds everything');

  // a new token: the old one stops working, and what came in between waits
  analytics('exec', '-T', 'goatcounter', 'goatcounter', 'db', 'query', '-format=exec', "delete from api_tokens where name = 'collector'");
  assert.equal((await post({ Authorization: `Bearer ${collectorToken}` })).status, 401);
  await load('/');
  expectLoad('/');
  await sleep(3000);
  analytics('exec', '-T', 'goatcounter', 'goatcounter', 'db', 'create', 'apitoken', '-user=1', '-name=collector', '-perm=count');
  const newToken = query("select token from api_tokens where name = 'collector'")[0].token;
  assert.notEqual(newToken, collectorToken);
  writeFileSync(tokenFile, newToken);
  analytics('up', '-d', '--wait', '--force-recreate', '--no-deps', 'collector');
  await settle('a new token loses nothing');

  // a full spool: the site serves, the collector restarts and goes on
  inWebsite('sh', '-c', `dd if=/dev/zero of=${spoolDir}/fill bs=64k 2>/dev/null || true`);
  assert.match(inWebsite('df', spoolDir), /100%/);
  for (let index = 0; index < 100; index += 1) assert.equal((await load('/', { 'User-Agent': 'curl/8' })).status, 200);
  analytics('restart', 'collector');
  analytics('up', '-d', '--wait', 'collector');
  inWebsite('sh', '-c', `: > ${spoolDir}/fill`);
  await load('/it/');
  expectLoad('/it/');
  await settle('a full spool stops nothing');

  // what the containers may do
  const owned = { goatcounter: ['1000', '1000'], collector: ['10002', '101'] };
  for (const [service, [uid, gid]] of Object.entries(owned)) {
    const status = analytics('exec', '-T', service, 'cat', '/proc/1/status');
    assert.match(status, new RegExp(`Uid:(\\s+${uid}){4}\\nGid:(\\s+${gid}){4}\\n`), service);
    assert.match(status, /CapEff:\s+0+\nCapBnd:\s+0+\n/);
    assert.match(status, /NoNewPrivs:\s+1\nSeccomp:\s+2\n/);
    assert.throws(() => analytics('exec', '-T', service, 'sh', '-c', 'echo > /etc/probe'), service);
    // Docker Desktop translates the addresses of GoatCounter's second network itself: only Linux can prove this one
    if (service === 'collector' || process.platform === 'linux') {
      assert.throws(() => analytics('exec', '-T', service, 'wget', '-q', '-T', '4', '-O', '/dev/null', 'http://1.1.1.1/'), service);
    } else console.log('skipped: the way out of GoatCounter (needs Linux)');
  }
  assert.throws(() => inWebsite('wget', '-q', '-T', '4', '-O', '/dev/null', 'http://goatcounter:8080/status'), 'the site cannot reach GoatCounter');
  const published = (service) => {
    const [container] = JSON.parse(docker('inspect', analytics('ps', '-q', service).trim()));
    return Object.values(container.NetworkSettings.Ports).flat().filter(Boolean).map(({ HostIp }) => HostIp);
  };
  assert.deepEqual(published('goatcounter'), ['127.0.0.1']);
  assert.deepEqual(published('collector'), []);
  console.log('ok: users, capabilities, networks and ports');

  // nothing personal is left behind
  const count = (sql) => Number(query(`select count(*) as total from ${sql}`)[0].total);
  // GoatCounter repeats the daily totals in the last three tables, with an empty value
  for (const rest of ['hits', 'browser_stats', 'system_stats', 'campaign_stats', "location_stats where location <> ''", "language_stats where language <> ''", 'size_stats where width <> 0']) {
    assert.equal(count(rest), 0, rest);
  }
  analytics('exec', '-T', 'goatcounter', 'sh', '-c', '! grep -l -e marker -e Mozilla -e 192.0.2.7 goatcounter-data/*');
  const logs = analytics('logs', '--no-color', 'goatcounter', 'collector');
  assert.doesNotMatch(logs, /marker|Mozilla|\/posts\/|example\.org/);
  for (const secret of [password, collectorToken, newToken, otherToken]) assert.ok(!logs.includes(secret), 'a log holds a credential');
  console.log('ok: no address, agent, query or referring path in the database and the logs');
}

try {
  await main();
} catch (error) {
  process.exitCode = 1;
  console.error(error.stderr || error);
  console.error(analytics('logs', '--no-color', '--tail', '30'));
} finally {
  site('down', '-v', '--timeout', '3');
  analytics('down', '-v', '--timeout', '3');
  rmSync(dir, { recursive: true });
}
