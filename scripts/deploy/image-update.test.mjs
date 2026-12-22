/* Runs deploy/image-update.py against a registry and a "docker" that only exist here. */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';

const script = resolve(import.meta.dirname, '../../deploy/image-update.py');
const [oldDigest, newDigest] = ['a', 'b'].map((digit) => `sha256:${digit.repeat(64)}`);
const stored = Buffer.from('someone:stored-password').toString('base64');

let dir;
let server;
let registry;
let requests;
let answer;

const listen = (handler) => new Promise((done) => {
  const started = createServer(handler).listen(0, '127.0.0.1', () => done(started));
});
const send = (response, status, headers = {}, body = '') => response.writeHead(status, headers).end(body);

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'image-update-'));
  requests = [];
  answer = (_, response) => send(response, 200, { 'Docker-Content-Digest': oldDigest });
  server = await listen((call, response) => {
    requests.push(`${call.method} ${call.url}`);
    answer(call, response);
  });
  registry = `127.0.0.1:${server.address().port}`;
  writeFileSync(join(dir, 'config.json'), JSON.stringify({ auths: { [registry]: { auth: stored } } }));
  // records its calls and answers from the variables of the test
  writeFileSync(join(dir, 'docker'), `#!/bin/sh
echo "$*" >> "$CALLS"
case "$*" in
  *"config --images"*) printf '%s\\n' $IMAGES ;;
  "image inspect"*) [ -n "$LOCAL" ] || exit 1; printf '["name@%s"]\\n' "$LOCAL" ;;
  *" up "*)
    echo " Container one $STATE" >&2
    if [ "$(grep -c ' up ' "$CALLS")" -le "\${UP_FAILS:-0}" ]; then echo 'one is unhealthy' >&2; exit 1; fi ;;
esac
`, { mode: 0o755 });
});
afterEach(() => {
  server.closeAllConnections();
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

function run(args, settings = {}) {
  const calls = join(dir, 'calls');
  writeFileSync(calls, '');
  const env = {
    PATH: `${dir}:${process.env.PATH}`, DOCKER_CONFIG: dir, CALLS: calls, LOCAL: oldDigest, STATE: 'Running',
    IMAGES: `${registry}/team/site:latest`, ...settings,
  };
  return new Promise((done) => {
    const child = spawn('python3', [script, ...args], { env });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => { output += chunk; });
    child.on('close', (status) => {
      assert.doesNotMatch(output, /Traceback|stored-password|secret-token/);
      assert.ok(!output.includes(stored));
      done({ status, output, calls: readFileSync(calls, 'utf8').split('\n').filter(Boolean) });
    });
  });
}
const update = (settings, ...flags) => run(['compose', ...flags, '--', '-p', 'demo', '-f', 'compose.yaml'], settings);
const digest = (settings) => run(['digest', `${registry}/team/site:latest`], settings);
const verbs = ({ calls }) => calls.map((call) => /\b(config|inspect|pull|up|ls|prune)\b/.exec(call)?.[0]);

test('asks with HEAD only, and says nothing when nothing changed', async () => {
  const result = await update();
  assert.deepEqual([result.status, result.output], [0, '']);
  assert.deepEqual(verbs(result), ['config', 'inspect', 'up']);
  assert.ok(result.calls[0].endsWith('config --images'), 'never the whole configuration, which can hold secrets');
  assert.deepEqual(requests, ['HEAD /v2/team/site/manifests/latest']);
});

test('shows that a stopped container was started', async () => {
  const result = await update({ STATE: 'Started' });
  assert.equal(result.status, 0);
  assert.match(result.output, /Container one Started/);
});

test('pulls when the tag moved, on the first run and when it has to', async () => {
  for (const [settings, ...flags] of [[{ LOCAL: newDigest }], [{ LOCAL: '' }], [{}, '--force']]) {
    const result = await update(settings, ...flags);
    assert.equal(result.status, 0);
    assert.match(result.output, /pulling .*team\/site:latest/);
    assert.deepEqual(verbs(result), ['config', ...(flags.length ? [] : ['inspect']), 'pull', 'up']);
  }
});

test('asks for every tag once, and never for an image with a digest', async () => {
  const images = [`${registry}/a:1`, `${registry}/b`, `${registry}/a:1`, `other.example/c:1@${oldDigest}`];
  await update({ IMAGES: images.join(' ') });
  assert.deepEqual(requests, ['HEAD /v2/a/manifests/1', 'HEAD /v2/b/manifests/latest']);
});

test('limits pull and up to the named services', async () => {
  const { calls } = await update({ LOCAL: '' }, '--service', 'website');
  assert.ok(calls.includes('compose -p demo -f compose.yaml pull website'));
  assert.ok(calls.includes('compose -p demo -f compose.yaml up -d --no-build --wait --wait-timeout 75 website'));
});

test('removes replaced images only after a pull', async () => {
  assert.ok(!verbs(await update({}, '--prune-title', 'demo')).includes('prune'));
  const { calls } = await update({ LOCAL: newDigest }, '--prune-title', 'demo');
  assert.equal(calls.at(-1), 'image prune --force --filter label=org.opencontainers.image.title=demo');
});

test('pulls nothing when the registry does not answer well, and still starts what stopped', async () => {
  const answers = {
    500: [500], '429 .*retry after 60': [429, { 'Retry-After': '60' }], 404: [404], 'no digest': [200],
    'gave no digest': [200, { 'Docker-Content-Digest': 'sha256:abc' }],
    302: [302, { Location: 'http://127.0.0.1:1/' }], 'does not know': [401, { 'WWW-Authenticate': 'Basic realm="x"' }],
  };
  for (const [message, [status, headers]] of Object.entries(answers)) {
    answer = (_, response) => send(response, status, headers);
    const result = await update();
    assert.equal(result.status, 1, message);
    assert.match(result.output, new RegExp(message));
    assert.equal(result.output.trim().split('\n').length, 1, 'one line');
    assert.deepEqual(verbs(result), ['config', 'up'], message);
    assert.match(result.calls[1], /--pull never$/);
  }
  server.close();
  server.closeAllConnections();
  const result = await update();
  assert.equal(result.status, 1);
  assert.match(result.output, /cannot ask/);
  assert.match((await update({ UP_FAILS: '1' })).output, /cannot ask.*; docker compose up failed: one is unhealthy/);
});

test('pulls once when containers do not start, and a service tries that at most every half hour', async () => {
  const repaired = await update({ UP_FAILS: '1' });
  assert.equal(repaired.status, 0);
  assert.deepEqual(verbs(repaired), ['config', 'inspect', 'up', 'pull', 'up']);

  const service = { UP_FAILS: '9', RUNTIME_DIRECTORY: dir };
  for (const expected of [['config', 'inspect', 'up', 'pull', 'up'], ['config', 'inspect', 'up']]) {
    const result = await update(service);
    assert.equal(result.status, 1);
    assert.deepEqual(verbs(result), expected);
    assert.equal(result.output.trim().split('\n').at(-1), 'image-update: docker compose up failed: one is unhealthy');
  }
  // a new image does not wait
  assert.deepEqual(verbs(await update({ ...service, LOCAL: newDigest })), ['config', 'inspect', 'pull', 'up']);
  writeFileSync(join(dir, 'repair'), 'cut off');
  assert.ok(verbs(await update(service)).includes('pull'));
});

/** A registry that wants a token, with a realm of the test's choice. */
function guarded(realm) {
  answer = (call, response) => {
    if (call.url.startsWith('/token?')) {
      assert.equal(call.headers.authorization, `Basic ${stored}`);
      assert.equal(new URL(call.url, 'http://x').searchParams.get('scope'), 'repository:team/site:pull');
      return send(response, 200, {}, '{"token":"secret-token"}');
    }
    if (call.headers.authorization === 'Bearer secret-token') {
      return send(response, 200, { 'Docker-Content-Digest': oldDigest });
    }
    assert.equal(call.headers.authorization, undefined, 'the first question holds no login');
    return send(response, 401, { 'WWW-Authenticate': `Bearer realm="${realm}",service="demo",scope="x"` });
  };
}

test('gets a token with the login of Docker', async () => {
  guarded(`http://${registry}/token`);
  const result = await digest();
  assert.deepEqual([result.status, result.output], [0, `${oldDigest}\n`]);
});

test('sends the login to no other place', async () => {
  let reached = false;
  const other = await listen((_, response) => { reached = true; send(response, 200, {}, '{"token":"x"}'); });
  try {
    guarded(`http://127.0.0.1:${other.address().port}/token`);
    assert.equal((await digest()).status, 1);
    answer = (call, response) => (call.url.startsWith('/token')
      ? send(response, 302, { Location: `http://127.0.0.1:${other.address().port}/token` })
      : send(response, 401, { 'WWW-Authenticate': `Bearer realm="http://${registry}/token",service="demo"` }));
    assert.equal((await digest()).status, 1);
    assert.ok(!reached);
  } finally {
    other.close();
  }
});
