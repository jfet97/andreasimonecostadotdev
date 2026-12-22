/*
 * Runs deploy/site-analytics.py with real Docker: a disposable registry, releases made from the site image, and the
 * site and analytics projects under random names. Usage: node scripts/analytics/update-e2e.mjs <site image>.
 * On Linux without root the tool runs through sudo, because it hands the token to the collector's user.
 * Everything in it is synthetic and goes away at the end, also after a failure.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { request } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';

const image = process.argv[2];
assert.ok(image, 'name the site image to test');
const deploy = resolve(import.meta.dirname, '../../deploy');
const script = join(deploy, 'site-analytics.py');
const imageUpdate = join(deploy, 'image-update.py');
const run = `site-update-e2e-${randomBytes(3).toString('hex')}`;
const dir = realpathSync(mkdtempSync(join(tmpdir(), `${run}-`)));
const elevate = process.platform === 'linux' && process.getuid() !== 0;

const siteDir = join(dir, 'site');
const editorDir = join(dir, 'editor');
const notes = join(dir, 'notes');
const stateDir = join(dir, 'state');
const toolTmp = join(dir, 'tmp');
const context = join(dir, 'context');
const config = join(dir, 'site-analytics.conf');
const tokenFile = join(stateDir, 'collector-token');
const project = { site: `${run}-site`, analytics: `${run}-analytics` };
const password = randomBytes(12).toString('hex');
const email = 'owner@analytics.test';
const browser = 'Mozilla/5.0 (X11; Linux aarch64) Gecko/20100101 Firefox/150.0';
const registryImage = 'registry:3@sha256:41d26afe8fcc6a4207477775043700b6a3af939268b9d5b44b8af9bd6aeef2c0';
const oldGoatcounter =
  'arp242/goatcounter:2.6.0@sha256:66d079ab7604e4c72bd844862f0caad4955019e4c0b8a0565f10cd5216ef0cae';
const mountTargets = ['/etc/nginx/conf.d/analytics.conf', '/var/spool/analytics'];
const bundleNames = [
  'analytics-settings.sql', 'analytics.nginx.conf', 'collector.mjs', 'compose.analytics-site.yaml',
  'compose.analytics.yaml', 'site-analytics.py',
];

const [registryPort, sitePort, analyticsPort] = [await freePort(), await freePort(), await freePort()];
const registry = `127.0.0.1:${registryPort}`;
const repository = `${registry}/${run}`;
const releases = [];
const history = [];
const secrets = [password];
const thirdParty = [];
let expected = {};
let index = '';

function freePort() {
  return new Promise((done) => {
    const server = createServer().listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
}

const docker = (...args) =>
  execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 180_000 });
const list = (...args) => docker(...args).split('\n').filter(Boolean);

/** Files of the tool belong to root on Linux. */
const asRoot = (program, ...args) =>
  execFileSync(elevate ? 'sudo' : program, elevate ? ['-n', program, ...args] : args, { maxBuffer: 64 * 1024 * 1024 });
const python = (code, ...args) => asRoot('python3', '-c', code, ...args).toString().trim();
const read = (path) => asRoot('cat', path);
const ls = (path) => python('import os, sys; print(*sorted(os.listdir(sys.argv[1])), sep="\\n")', path)
  .split('\n').filter(Boolean);
const exists = (path) => python('import os, sys; print(os.path.lexists(sys.argv[1]))', path) === 'True';
function stat(path) {
  const code = 'import os, sys; s = os.stat(sys.argv[1]); print(s.st_mode & 0o7777, s.st_uid, s.st_ino, s.st_mtime_ns)';
  const [mode, uid, inode, changed] = python(code, path).split(' ');
  return { mode: Number(mode), uid: Number(uid), stamp: `${inode} ${changed}` };
}
/** Integrity and total page loads of a database file. */
const database = (path) => python(`
import sqlite3, sys
db = sqlite3.connect('file:' + sys.argv[1] + '?mode=ro&immutable=1', uri=True)
print(db.execute('pragma integrity_check').fetchone()[0], db.execute('select sum(total) from hit_counts').fetchone()[0])
`, path);
const state = () => JSON.parse(read(join(stateDir, 'state.json')).toString());
function token() {
  const value = read(tokenFile).toString().trim();
  secrets.push(value);
  return value;
}

// the tool gets no site variable from this shell: its config file has to be enough
const passed = ['PATH', 'DOCKER_HOST', 'DOCKER_CONFIG', ...(elevate ? [] : ['HOME', 'DOCKER_CONTEXT'])];
const toolEnv = Object.fromEntries(passed.filter((name) => process.env[name]).map((name) => [name, process.env[name]]));
toolEnv.TMPDIR = toolTmp;

function command(...args) {
  const call = ['python3', script, '--config', config, ...args];
  const pairs = Object.entries(toolEnv).map(([name, value]) => `${name}=${value}`);
  return elevate ? ['sudo', '-n', 'env', ...pairs, ...call] : call;
}

function record(status, args, result) {
  const output = `${result.stdout}${result.stderr}`;
  history.push({ args, status: result.status, output });
  assert.ok(!result.error, `site-analytics ${args.join(' ')}: ${result.error}`);
  assert.equal(result.status, status, `site-analytics ${args.join(' ')}\n${output}`);
  assert.doesNotMatch(output, /Traceback/, args.join(' '));
  return output;
}

/** Runs the tool without a terminal and checks its exit status. */
function tool(status, ...args) {
  const [program, ...rest] = command(...args);
  const result = spawnSync(program, rest, { cwd: dir, env: toolEnv, encoding: 'utf8', input: '', timeout: 200_000 });
  const output = record(status, args, result);
  if (status) assert.ok(result.stderr.trim(), `${args[0]} fails without saying why`);
  return output;
}
const ok = (...args) => tool(0, ...args);
const fails = (...args) => tool(1, ...args);
/** The release did not start, which has its own exit status. */
const rejects = (...args) => tool(3, ...args);

/** Runs "setup" at a terminal and returns all that the terminal showed. */
function setup(status, address) {
  const [program, ...args] = ['python3', '-c', terminal, ...command('setup', address)];
  const typed = { cwd: dir, env: toolEnv, encoding: 'utf8', input: `${password}\n`, timeout: 200_000 };
  return record(status, ['setup', address], spawnSync(program, args, typed));
}

// a terminal that types the password when GoatCounter asks for it, and keeps all that it shows
const terminal = `
import os, pty, re, select, signal, sys, time
password = sys.stdin.readline().strip()
pid, screen = pty.fork()
if pid == 0:
    os.execvp(sys.argv[1], sys.argv[1:])
output, answered, deadline = b'', 0, time.time() + 150
while True:
    if time.time() > deadline:
        os.kill(pid, signal.SIGKILL)
        break
    if not select.select([screen], [], [], 1)[0]:
        continue
    try:
        chunk = os.read(screen, 4096)
    except OSError:
        break
    if not chunk:
        break
    output += chunk
    if len(re.findall(rb'will not echo\\): |Confirm: ', output)) > answered:
        # the program turns the echo off right after it prints the question
        time.sleep(0.5)
        os.write(screen, password.encode() + b'\\r')
        answered += 1
status = os.waitpid(pid, 0)[1]
sys.stdout.buffer.write(output)
sys.exit(os.waitstatus_to_exitcode(status))
`;

function call(port, path, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((done, fail) => {
    const options = { host: '127.0.0.1', port, path, method, headers, agent: false, timeout: 10_000 };
    const outgoing = request(options, async (response) => {
      let text = '';
      for await (const chunk of response) text += chunk;
      done({ status: response.statusCode, text });
    });
    outgoing.on('timeout', () => outgoing.destroy(new Error('timeout'))).on('error', fail).end(body);
  });
}

// a request that the site does not count
const look = (path) => call(sitePort, path, { headers: { 'User-Agent': 'curl/8' } });

/** A reader opens a page. */
async function visit(path) {
  const { status } = await call(sitePort, encodeURI(path), { headers: { 'User-Agent': browser } });
  assert.equal(status, 200, path);
  // GoatCounter leaves the final slash out
  const name = path.replace(/(?<=.)\/$/, '');
  expected[name] = (expected[name] ?? 0) + 1;
}

function containers(name) {
  const ids = list('ps', '-aq', '--no-trunc', '--filter', `label=com.docker.compose.project=${name}`);
  return ids.length ? JSON.parse(docker('inspect', ...ids)) : [];
}
const serviceName = (container) => container.Config.Labels['com.docker.compose.service'];
function service(of, name) {
  const found = containers(of).filter((container) => serviceName(container) === name);
  assert.equal(found.length, 1, `one ${name} container`);
  return found[0];
}
const website = () => service(project.site, 'website');
const goatcounter = () => service(project.analytics, 'goatcounter');
const collector = () => service(project.analytics, 'collector');
const inside = (container, ...args) => docker('exec', container.Id, ...args);

/** Equal before and after: no container was recreated, restarted or stopped. */
const running = () => [...containers(project.site), ...containers(project.analytics)]
  .map((one) => `${serviceName(one)} ${one.Id} ${one.State.StartedAt} ${one.State.Status}`)
  .sort();
const unchanged = () => ({ containers: running(), state: stat(join(stateDir, 'state.json')).stamp });

const releaseTag = ({ id }) => id.slice('sha256:'.length, 'sha256:'.length + 16);
const releaseTags = () => list('image', 'ls', '--format', '{{.Tag}}', `${project.analytics}-release`).sort();

function hostSettings(container) {
  assert.ok(container.Config.Env.includes(`HOST_SETTING=${run}`), 'the host overlay sets its value');
  const published = [{ HostIp: '127.0.0.1', HostPort: String(sitePort) }];
  assert.deepEqual(container.HostConfig.PortBindings['8080/tcp'], published);
  assert.deepEqual(Object.keys(container.NetworkSettings.Networks), [`${run}-proxy`]);
}

async function serves(release) {
  const { status, text } = await look('/');
  assert.equal(status, 200);
  assert.ok(text.includes(release.mark), `the site serves ${release.name}`);
}

/** The site runs this release as the tool deploys it, and everything is healthy. */
async function counting(release) {
  const site = website();
  assert.equal(site.Image, release.id, `the site runs ${release.name}`);
  assert.equal(site.Config.Image, `${project.analytics}-release:${releaseTag(release)}`);
  assert.deepEqual(site.Mounts.map((mount) => mount.Destination).sort(), mountTargets);
  hostSettings(site);
  await serves(release);
  for (const container of [site, goatcounter(), collector()]) {
    assert.equal(container.State.Health.Status, 'healthy', serviceName(container));
  }
}

async function siteOnly(release) {
  const site = website();
  assert.equal(site.Image, release.id, `the site runs ${release.name}`);
  assert.deepEqual(site.Mounts.filter((mount) => mountTargets.includes(mount.Destination)), []);
  hostSettings(site);
  await serves(release);
  for (const name of bundleNames) {
    for (const path of [`/${name}`, `/site-analytics/${name}`, `/usr/share/site-analytics/${name}`]) {
      assert.notEqual((await look(path)).status, 200, `${path} is served`);
    }
  }
}

function stored() {
  const sql = 'select paths.path as name, sum(hit_counts.total) as total from hit_counts '
    + 'join paths on paths.path_id = hit_counts.path_id group by paths.path';
  const output = inside(goatcounter(), 'goatcounter', 'db', 'query', '-format=json', sql);
  return Object.fromEntries((JSON.parse(output.trim() || '[]') ?? []).map(({ name, total }) => [name, Number(total)]));
}
const total = () => Object.values(expected).reduce((sum, count) => sum + count, 0);

/** Waits for the page loads to arrive; `stay` waits long enough to see one that arrives twice. */
async function counted(what, stay = false) {
  // a page load just after the hour waits up to a minute for the collector to close the previous hour
  const deadline = Date.now() + 90_000;
  while (!isDeepStrictEqual(stored(), expected) && Date.now() < deadline) await sleep(250);
  // the collector reads and GoatCounter writes every second
  if (stay) await sleep(4000);
  assert.deepEqual(stored(), expected, what);
  console.log(`ok: ${what}`);
}

const eventsPath = join(dir, 'events');
/** What Docker created and mounted since the start; the daemon's own history is too short for this. */
const events = () => readFileSync(eventsPath, 'utf8').split('\n').slice(0, -1).map((line) => JSON.parse(line));
const containersFrom = async (digest) => {
  await sleep(1000);
  return events().filter(({ Type, Action, Actor }) =>
    Type === 'container' && Action === 'create' && Actor.Attributes.image.includes(digest)).length;
};

/**
 * The containers that this run made, and the anonymous volumes they mounted. With `unnamed`, GoatCounter runs outside
 * a Compose project count too: only the tool starts those. The cleanup keeps to what bears the name of this run.
 */
function made(unnamed = false) {
  const created = new Map();
  const mounts = [];
  for (const { Type, Action, Actor } of events()) {
    if (Type === 'container' && Action === 'create') created.set(Actor.ID, Actor.Attributes);
    if (Type === 'volume' && Action === 'mount') mounts.push([Actor.Attributes.container, Actor.ID]);
  }
  const own = new Set(mounts.filter(([, volume]) => volume.startsWith(run)).map(([container]) => container));
  for (const [id, { image: from, 'com.docker.compose.project': of = '' }] of created) {
    const named = of.startsWith(run) || from.includes(run) || releases.includes(from);
    if (named || (unnamed && !of && from.includes('goatcounter'))) own.add(id);
  }
  const volumes = mounts.filter(([container, volume]) => own.has(container) && /^[0-9a-f]{64}$/.test(volume))
    .map(([, volume]) => volume);
  return { containers: [...own], volumes: [...new Set(volumes)] };
}

const edit = (text, from, to) => {
  assert.match(text, from, 'a file of the bundle changed: update this test');
  return text.replace(from, to);
};
const add = (text, after, added) => edit(text, after, (match) => `${match}${added}`);

/** What the registry sent for a pull since the start; the question for a digest sends nothing. */
const downloads = () => {
  const { stdout, stderr } = spawnSync('docker', ['logs', `${run}-registry`], { encoding: 'utf8' });
  const found = `${stdout}${stderr}`.split('\n').filter((line) => /"?(GET|HEAD) \/v2\/\S+\/(manifests|blobs)\//.test(line));
  assert.ok(found.length, 'the log of the registry has its requests');
  return found.filter((line) => /GET \/v2\//.test(line)).length;
};

/** An image FROM the site image with its own page and bundle, known to the registry only, as after a release. */
function build(name, files, label = '') {
  rmSync(context, { recursive: true, force: true });
  mkdirSync(join(context, 'bundle'), { recursive: true });
  const mark = `<!-- ${run} ${name} -->`;
  writeFileSync(join(context, 'index.html'), `${index}\n${mark}\n`);
  for (const [file, content] of Object.entries(files ?? {})) writeFileSync(join(context, 'bundle', file), content);
  writeFileSync(join(context, 'Dockerfile'), [
    `FROM ${image}`,
    'COPY index.html /usr/share/nginx/html/index.html',
    ...(files ? ['COPY bundle/ /usr/share/site-analytics/']
      : ['USER root', 'RUN rm -r /usr/share/site-analytics', 'USER 101:101']),
    ...(label ? [`LABEL org.opencontainers.image.title=${label}`] : []),
  ].join('\n'));
  const tag = `${repository}:${name}`;
  docker('build', '--provenance=false', '-q', '-t', tag, context);
  const id = docker('image', 'inspect', '-f', '{{.Id}}', tag).trim();
  releases.push(id);
  docker('push', '-q', tag);
  docker('image', 'rm', tag);
  return { name, id, mark, files };
}

/** A GoatCounter that can migrate the data and then does not start. */
async function buildStuckGoatcounter(from) {
  rmSync(context, { recursive: true, force: true });
  mkdirSync(context, { recursive: true });
  writeFileSync(join(context, 'Dockerfile'), `FROM ${from}\nENTRYPOINT ["false"]\n`);
  const tag = `${repository}:goatcounter`;
  docker('build', '--provenance=false', '-q', '-t', tag, context);
  releases.push(docker('image', 'inspect', '-f', '{{.Id}}', tag).trim());
  docker('push', '-q', tag);
  const accept = 'application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json';
  const found = await fetch(`http://${registry}/v2/${run}/manifests/goatcounter`, { headers: { Accept: accept } });
  return `${repository}@${found.headers.get('docker-content-digest')}`;
}

/** Moves the release tag, or another one, through the registry's API. */
async function publish({ name }, tag = 'latest') {
  const manifests = `http://${registry}/v2/${run}/manifests`;
  const accept = ['oci.image.index.v1', 'oci.image.manifest.v1', 'docker.distribution.manifest.v2']
    .map((type) => `application/vnd.${type}+json`).join(', ');
  const found = await fetch(`${manifests}/${name}`, { headers: { Accept: accept } });
  assert.equal(found.status, 200);
  const headers = { 'Content-Type': found.headers.get('content-type') };
  const body = Buffer.from(await found.arrayBuffer());
  assert.equal((await fetch(`${manifests}/${tag}`, { method: 'PUT', headers, body })).status, 201);
}

async function registryAnswers() {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (await fetch(`http://${registry}/v2/`).then(({ ok: up }) => up, () => false)) return;
    await sleep(200);
  }
  assert.fail('the registry does not answer');
}

function prepare() {
  for (const folder of [siteDir, editorDir, notes, toolTmp]) mkdirSync(folder);
  // what the site image holds
  const base = join(dir, 'base');
  const source = docker('create', '--network', 'none', image).trim();
  try {
    docker('cp', `${source}:/usr/share/site-analytics/.`, base);
    docker('cp', `${source}:/usr/share/nginx/html/index.html`, join(dir, 'index.html'));
  } finally {
    docker('rm', '-v', source);
  }
  assert.deepEqual(readdirSync(base).sort(), bundleNames, 'the site image holds the bundle and nothing else');
  index = readFileSync(join(dir, 'index.html'), 'utf8');
  const bundle = Object.fromEntries(bundleNames.map((name) => [name, readFileSync(join(base, name), 'utf8')]));
  // the bundle's copy of the tool is the running one, also when the image is older
  bundle['site-analytics.py'] = readFileSync(script, 'utf8');
  // GoatCounter writes every second here, not every 10
  bundle['compose.analytics.yaml'] = add(bundle['compose.analytics.yaml'], /^ {2}goatcounter:\n/m,
    '    environment:\n      GOATCOUNTER_STORE_EVERY: 1\n');

  writeFileSync(join(siteDir, 'compose.yaml'), readFileSync(join(deploy, 'compose.yaml')));
  writeFileSync(join(siteDir, 'host.yaml'), `
services:
  website:
    environment:
      HOST_SETTING: ${run}
    ports: ["127.0.0.1:${sitePort}:8080"]
networks:
  ingress:
    name: ${run}-proxy
`);
  writeFileSync(config, `# synthetic server
SITE_DIR=${siteDir}
SITE_COMPOSE_FILES=compose.yaml,host.yaml
SITE_PROJECT=${project.site}
SITE_IMAGE=${repository}:latest
SITE_HOST=site.test
ANALYTICS_PROJECT=${project.analytics}
ANALYTICS_STATE_DIR=${stateDir}
ANALYTICS_PORT=${analyticsPort}
ANALYTICS_VOLUMES=${run}
ANALYTICS_INTERVAL_SECONDS=1
IMAGE_UPDATE=${imageUpdate}
`);
  return bundle;
}

/**
 * Runs the command of an update service with other options, and returns what it said. It runs without the flock
 * prefix of the unit, as nothing else in the test removes images.
 */
function runUnit(name, cwd, variables, changes) {
  const unit = readFileSync(join(deploy, name), 'utf8');
  const commands = [...unit.matchAll(/^ExecStart=\/usr\/bin\/flock \S+ \/usr\/local\/sbin\/image-update (.+)$/gm)];
  assert.equal(commands.length, 1);
  let [[, line]] = commands;
  for (const [from, to] of changes) {
    assert.ok(line.includes(from), `${name} has ${from}`);
    line = line.replace(from, to);
  }
  const result = spawnSync('python3', [imageUpdate, ...line.split(' ')],
    { cwd, env: { ...process.env, ...variables }, encoding: 'utf8', timeout: 180_000 });
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  return `${result.stdout}${result.stderr}`;
}

/** The update service that a server runs before it opts in, with the host overlay. */
const plainUpdate = () => runUnit(
  'personal-site-update.service', siteDir, { SITE_HOST: 'site.test', SITE_IMAGE: `${repository}:latest` },
  [['--project-name personal-site', `--project-name ${project.site}`], ['-f compose.yaml', '-f compose.yaml -f host.yaml']]);

/** The update service of the editor, with two small services in place of the real ones. */
async function editorUpdates() {
  const name = `${run}-editor`;
  const services = [['editor', 'EDITOR_IMAGE'], ['drafts-backup', 'EDITOR_BACKUP_IMAGE']]
    .map(([service, variable]) => `  ${service}:\n    image: \${${variable}}\n    network_mode: none\n`);
  writeFileSync(join(editorDir, 'compose.yaml'), `services:\n${services.join('')}`);
  writeFileSync(join(editorDir, 'runtime.env'), '');
  const images = { EDITOR_IMAGE: `${repository}:editor`, EDITOR_BACKUP_IMAGE: `${repository}:editor-backup` };
  const update = () => runUnit('personal-editor-update.service', editorDir, images, [
    ['--prune-title personal-editor', `--prune-title ${name}`],
    ['--project-name personal-editor', `--project-name ${name}`],
    ['/etc/personal-site/editor/runtime.env', 'runtime.env'],
  ]);
  const [one, two, backup] = ['editor-one', 'editor-two', 'backup-one'].map((tag) => build(tag, undefined, name));
  await publish(one, 'editor');
  await publish(backup, 'editor-backup');
  assert.match(update(), /pulling/);
  assert.equal(service(name, 'editor').Image, one.id);

  const [created, sent, ids] = [events().length, downloads(), containers(name).map(({ Id }) => Id).sort()];
  assert.equal(update(), '');
  await sleep(1000);
  assert.deepEqual([events().length, downloads()], [created, sent], 'an unchanged update creates and downloads nothing');
  docker('stop', '-t', '1', service(name, 'editor').Id);
  assert.match(update(), /Started/);
  assert.ok(service(name, 'editor').State.Running);
  assert.deepEqual(containers(name).map(({ Id }) => Id).sort(), ids);
  console.log('ok: an unchanged update of the editor only starts what stopped');

  const other = service(name, 'drafts-backup').Id;
  await publish(two, 'editor');
  update();
  assert.equal(service(name, 'editor').Image, two.id);
  assert.equal(service(name, 'drafts-backup').Id, other);
  assert.notEqual(spawnSync('docker', ['image', 'inspect', one.id]).status, 0, 'the replaced image is gone');
  docker('rm', '-f', '-v', ...containers(name).map(({ Id }) => Id));
  console.log('ok: a new editor replaces the editor only, and its old image goes away');
}

async function main(bundle) {
  const pinned = /arp242\/goatcounter:[\w.-]+@sha256:[0-9a-f]{64}/;
  const [newGoatcounter] = bundle['compose.analytics.yaml'].match(pinned) ?? [];
  const [node] = bundle['compose.analytics.yaml'].match(/node:[\w.-]+@sha256:[0-9a-f]{64}/) ?? [];
  assert.ok(newGoatcounter && node, 'the bundle pins its images');
  const [oldDigest, newDigest] = [oldGoatcounter, newGoatcounter].map((reference) => reference.split('@')[1]);
  assert.notEqual(oldDigest, newDigest);
  for (const reference of [registryImage, oldGoatcounter, newGoatcounter, node]) {
    if (spawnSync('docker', ['image', 'inspect', reference]).status !== 0) thirdParty.push(reference);
  }

  docker('network', 'create', `${run}-proxy`);
  docker('run', '-d', '--name', `${run}-registry`, '-p', `${registry}:5000`, registryImage);
  await registryAnswers();

  const pages = list('run', '--rm', '--network', 'none', '--entrypoint', 'find', image, '/usr/share/nginx/html',
    '-name', 'index.html').map((file) => file.slice('/usr/share/nginx/html'.length, -'index.html'.length)).sort();
  const english = pages.find((path) => /^\/posts\/[^/]+\/$/.test(path));
  const italian = pages.find((path) => /^\/it\/posts\/[^/]+\/$/.test(path));
  assert.ok(english && italian, 'the site image has an article in each language');

  const nginx = bundle['analytics.nginx.conf'];
  const withOldGoatcounter = (files) =>
    ({ ...files, 'compose.analytics.yaml': edit(files['compose.analytics.yaml'], pinned, () => oldGoatcounter) });
  // passes "node --check" and stops as soon as it runs
  const crashing = (files) =>
    ({ ...files, 'collector.mjs': `throw new Error('synthetic');\n${files['collector.mjs']}` });
  const firstFiles = withOldGoatcounter(bundle);

  // 1. a server that has not opted in
  const before = build('before', bundle);
  await publish(before);
  plainUpdate();
  await siteOnly(before);
  const alone = running();
  assert.equal(plainUpdate(), '', 'an unchanged update of the site alone says nothing');
  assert.deepEqual(running(), alone);
  assert.deepEqual(containers(project.analytics), []);
  assert.deepEqual(list('volume', 'ls', '-q', '--filter', `name=${run}`), []);
  console.log('ok: without opt-in the site runs alone and the bundle is not served');
  await editorUpdates();

  // 2. first opt-in, with a release that pins the older GoatCounter
  const first = build('first', firstFiles);
  await publish(first);
  let containersBefore = running();
  assert.match(fails('update'), /setup/);
  assert.deepEqual(running(), containersBefore);
  assert.ok(!exists(join(stateDir, 'state.json')));
  await siteOnly(before);
  console.log('ok: update before setup changes nothing');

  // GoatCounter leaves a half made database behind, which the tool has to remove
  setup(1, 'not-an-address');
  assert.ok(!exists(tokenFile));
  const shown = setup(0, email);
  assert.match(shown, /will not echo/);
  assert.ok(!shown.includes(password), 'the password is echoed');
  assert.deepEqual(running(), containersBefore, 'setup starts nothing');
  assert.equal(stat(stateDir).mode, 0o700);
  assert.equal(stat(tokenFile).mode, 0o400);
  if (process.platform === 'linux') assert.equal(stat(tokenFile).uid, 10002);
  assert.ok(!shown.includes(token()), 'setup prints the token');
  fails('setup', email);
  console.log('ok: setup can be repeated after a failure, asks for a hidden password, starts nothing and runs once');

  const never = build('first-broken', crashing(firstFiles));
  await publish(never);
  rejects('update');
  assert.equal(state().rejected, never.id);
  assert.equal(state().current?.bundle ?? null, null);
  assert.deepEqual(containers(project.analytics).filter((container) => container.State.Running), []);
  await siteOnly(before);
  console.log('ok: a first start that fails leaves the site alone, without the analytics');

  await publish(first);
  const firstOutput = ok('update');
  await counting(first);
  assert.ok(goatcounter().Config.Image.includes(oldDigest));
  assert.match(ok('compose', 'ps', '--services'), /^goatcounter$/m);
  const statisticsEnv = ok('compose', 'config', '--environment');
  assert.match(statisticsEnv, /^ANALYTICS_PORT=/m);
  assert.doesNotMatch(statisticsEnv, /^SITE_HOST=/m, 'statistics Compose cannot interpolate host settings');
  const bundles = ls(join(stateDir, 'bundles'));
  assert.equal(bundles.length, 1, 'unused bundles go away');
  assert.deepEqual(releaseTags(), [releaseTag(before), releaseTag(first)].sort());
  const bundleFolder = join(stateDir, 'bundles', bundles[0]);
  assert.equal(stat(bundleFolder).mode, 0o755);
  assert.equal(stat(join(bundleFolder, 'collector.mjs')).mode, 0o644);
  await visit(english);
  await counted('the first update starts counting, and the host overlay stays');

  // 3. nothing new
  let still = unchanged();
  const [madeBefore, sentBefore] = [events().length, downloads()];
  assert.equal(ok('update'), '');
  await sleep(1000);
  assert.deepEqual([events().length, downloads()], [madeBefore, sentBefore], 'no helper container and no pull');
  assert.deepEqual(unchanged(), still);
  docker('stop', collector().Id);
  assert.match(ok('update'), /Started/);
  await counting(first);
  console.log('ok: an unchanged update pulls, creates, writes and says nothing, and starts what stopped');

  // an upgrade that changes the database and then fails
  const stuckGoatcounter = await buildStuckGoatcounter(newGoatcounter);
  const stuck = build('stuck', {
    ...firstFiles,
    'compose.analytics.yaml': edit(firstFiles['compose.analytics.yaml'], pinned, () => stuckGoatcounter),
  });
  await publish(stuck);
  assert.match(ok('update'), /upgrade-goatcounter/);
  await visit(italian);
  await counted('page loads before the upgrade');
  fails('upgrade-goatcounter');
  await counting(stuck);
  assert.ok(goatcounter().Config.Image.includes(oldDigest));
  assert.ok(state().current.goatcounter.includes(oldDigest));
  await visit(english);
  await counted('an upgrade that fails puts the database and GoatCounter back, and counting goes on');

  // 4. new analytics files and the newer GoatCounter
  const secondFiles = {
    ...bundle,
    'analytics.nginx.conf': `${nginx}# synthetic release two\n`,
    'collector.mjs': edit(bundle['collector.mjs'], /'collector ready'/, () => "'collector ready, release two'"),
    'compose.analytics.yaml': add(bundle['compose.analytics.yaml'], /^ +INTERVAL_SECONDS: .*$/m,
      '\n      SYNTHETIC_RELEASE: two'),
    'site-analytics.py': `${bundle['site-analytics.py']}\n# synthetic release two\n`,
  };
  const second = build('second', secondFiles);
  docker('stop', collector().Id);
  await visit(english);
  await visit(italian);
  const waiting = inside(website(), 'sh', '-c', 'cat /var/spool/analytics/*.log').trim().split('\n');
  assert.ok(waiting.length >= 2, 'page loads wait in the spool');
  const kept = token();
  let candidates = await containersFrom(newDigest);
  await publish(second);
  const held = ok('update');
  await counting(second);
  assert.match(held, /upgrade-goatcounter/);
  const aboutItself = /^(?=.*(site-analytics|tool))(?!.*upgrade-goatcounter).*(differ|newer|new version|install)/im;
  assert.match(held, aboutItself, 'update says that the release has another version of the tool');
  assert.doesNotMatch(firstOutput, aboutItself);
  assert.ok(goatcounter().Config.Image.includes(oldDigest), 'GoatCounter waits for its owner');
  assert.ok(state().held.image.includes(newDigest));
  assert.ok(state().current.goatcounter.includes(oldDigest));
  assert.equal(token(), kept);
  assert.ok(inside(website(), 'cat', mountTargets[0]).includes('synthetic release two'));
  assert.ok(inside(collector(), 'cat', '/app/collector.mjs').includes('release two'));
  assert.match(docker('logs', collector().Id), /collector ready, release two/);
  assert.ok(collector().Config.Env.includes('SYNTHETIC_RELEASE=two'));
  assert.ok(await containersFrom(newDigest) > candidates, 'the newer GoatCounter checked a copy of the data');
  await counted('a new release arrives as a whole; waiting page loads are kept and count once', true);

  candidates = await containersFrom(newDigest);
  still = unchanged();
  ok('update');
  assert.deepEqual(unchanged(), still);
  assert.equal(await containersFrom(newDigest), candidates, 'the next run does not check the held image again');
  console.log('ok: a pending migration holds GoatCounter back, once');

  ok('upgrade-goatcounter');
  const backups = ls(join(stateDir, 'backups'));
  // one more is from the upgrade that failed
  assert.equal(backups.length, 2);
  const latest = backups[1];
  assert.match(latest, /^before-.+\.sqlite3$/);
  assert.equal(stat(join(stateDir, 'backups')).mode, 0o700);
  assert.equal(stat(join(stateDir, 'backups', latest)).mode, 0o600);
  assert.equal(database(join(stateDir, 'backups', latest)), `ok ${total()}`);
  assert.ok(goatcounter().Config.Image.includes(newDigest));
  assert.equal(state().held, null);
  assert.ok(state().current.goatcounter.includes(newDigest));
  assert.ok(state().previous.goatcounter.includes(newDigest));
  await counting(second);
  await counted('upgrade-goatcounter backs up, migrates and keeps the counts');
  ok('upgrade-goatcounter');

  // 5. a new article, the same analytics files
  const third = build('third', secondFiles);
  await publish(third);
  const [site, dashboard, reader] = [website().Id, goatcounter().Id, collector().Id];
  ok('update');
  await counting(third);
  assert.notEqual(website().Id, site);
  assert.equal(goatcounter().Id, dashboard, 'GoatCounter is not replaced');
  assert.equal(collector().Id, reader, 'the collector is not replaced');
  assert.deepEqual(releaseTags(), [releaseTag(second), releaseTag(third)].sort());
  assert.equal(ls(join(stateDir, 'bundles')).length, 1, 'unused bundles go away');
  console.log('ok: a release with a new page replaces the website only');

  // a dashboard that can't start, here because its port is taken, must not hold back a new article
  const fourth = build('fourth', secondFiles);
  await publish(fourth);
  docker('stop', goatcounter().Id);
  const squatter = createServer();
  await new Promise((done, fail) => squatter.once('error', fail).listen(analyticsPort, '127.0.0.1', done));
  try {
    fails('update');
    assert.equal(website().Image, fourth.id, 'the site is updated anyway');
    await serves(fourth);
    assert.notEqual(state().rejected, fourth.id);
    await visit(english);
  } finally {
    squatter.close();
  }
  ok('update');
  await counting(fourth);
  await counted('a dashboard that does not start holds back no article, and loses no page load');

  // an older GoatCounter has no pending migration on a newer database, and must not run on it
  const olderFiles = withOldGoatcounter(secondFiles);
  const older = build('older', olderFiles);
  await publish(older);
  assert.match(ok('update'), /upgrade-goatcounter|newer|held|keep/i);
  await counting(older);
  assert.ok(goatcounter().Config.Image.includes(newDigest), 'GoatCounter is not downgraded');
  assert.ok(state().held.image.includes(oldDigest));
  console.log('ok: a release with an older GoatCounter keeps the newer one');

  // 6. releases that are refused before anything restarts
  const compose = olderFiles['compose.analytics.yaml'];
  const fragment = olderFiles['compose.analytics-site.yaml'];
  const goatcounterKey = /^ {2}goatcounter:\n/m;
  const refused = [
    ['an nginx syntax error', 'analytics.nginx.conf', `${nginx}analytics_broken_directive on;\n`],
    ['a collector syntax error', 'collector.mjs', `${olderFiles['collector.mjs']}\nconst = ;\n`],
    ['an extra bind mount', 'compose.analytics.yaml',
      add(compose, /^ +- spool:\/var\/spool\/analytics$/m, '\n      - /etc:/host-etc:ro')],
    ['a privileged container', 'compose.analytics.yaml', add(compose, goatcounterKey, '    privileged: true\n')],
    ['a public port', 'compose.analytics.yaml', edit(compose, /"127\.0\.0\.1:(?=\$\{ANALYTICS_PORT)/, '"0.0.0.0:')],
    ['other volume options', 'compose.analytics.yaml', edit(compose, /o: size=8m,.*$/m,
      'o: size=8m,uid=101,gid=101,mode=0777')],
    ['a Traefik label', 'compose.analytics.yaml',
      add(compose, goatcounterKey, '    labels:\n      traefik.enable: "true"\n')],
    ['another user for the website', 'compose.analytics-site.yaml',
      add(fragment, /^ {2}website:\n/m, '    user: "0:0"\n')],
    ['another file as the nginx fragment', 'compose.analytics-site.yaml',
      edit(fragment, /source: \$\{ANALYTICS_NGINX_CONF.*$/m, 'source: /etc/hostname')],
    ['a host variable in the website fragment', 'compose.analytics-site.yaml',
      edit(fragment, /name: \$\{ANALYTICS_VOLUMES.*$/m, 'name: ${SITE_PROJECT}-spool'),
      /only use its analytics mount variables/],
    ['no bundle'],
  ];
  still = unchanged();
  for (const [number, [what, file, content, message]] of refused.entries()) {
    await publish(build(`refused-${number}`, file && { ...olderFiles, [file]: content }));
    const failure = fails('update');
    if (message) assert.match(failure, message);
    assert.deepEqual(unchanged(), still, what);
  }
  await counting(older);
  console.log(`ok: ${refused.length} releases are refused before any restart`);

  // the service has a folder for what it must not repeat every minute
  toolEnv.RUNTIME_DIRECTORY = notes;
  fails('update');
  const sentOnce = downloads();
  docker('stop', collector().Id);
  assert.match(fails('update'), /lacks statistics files|half hour/);
  assert.equal(downloads(), sentOnce, 'a refused release is not pulled every minute');
  await counting(older);
  await publish(older);
  ok('update');
  await publish(fourth);
  ok('update');
  await counting(fourth);
  await publish(older);
  ok('update');
  await counting(older);
  delete toolEnv.RUNTIME_DIRECTORY;
  console.log('ok: a refused release waits for its next try, and a new release does not');

  // 7. a fault that only shows when the collector runs
  const faulty = build('faulty', crashing(olderFiles));
  await publish(faulty);
  docker('stop', collector().Id);
  await visit(english);
  await visit(italian);
  rejects('update');
  assert.equal(state().rejected, faulty.id);
  await counting(older);
  await counted('a release that fails at run time is rolled back, and waiting page loads are kept', true);
  still = unchanged();
  const sent = downloads();
  assert.match(ok('update'), /^site-analytics: .*rejected.*\n$/);
  assert.deepEqual(unchanged(), still);
  assert.equal(downloads(), sent, 'a rejected release is not pulled again');
  console.log('ok: the next update does not try the failed release again');

  // 8. without the registry
  docker('stop', `${run}-registry`);
  ok('rollback');
  await counting(fourth);
  assert.equal(state().rejected, older.id);
  assert.equal(state().previous, null);
  assert.equal(state().held, null, 'the rolled-back release cannot leave its database upgrade behind');
  assert.match(ok('upgrade-goatcounter'), /no GoatCounter upgrade waits/);
  still = unchanged();
  assert.match(fails('rollback'), /nothing|no (older|previous|earlier)/i);
  assert.deepEqual(unchanged(), still);
  fails('update');
  assert.deepEqual(unchanged(), still);
  await serves(fourth);
  docker('stop', collector().Id);
  fails('update');
  await counting(fourth);
  still = unchanged();
  console.log('ok: rollback needs no registry, and an update without it only starts what stopped');

  docker('start', `${run}-registry`);
  await registryAnswers();
  await publish(older);
  ok('update');
  assert.deepEqual(unchanged(), still, 'the release that the owner left stays away');
  ok('update', '--retry');
  await counting(older);
  assert.equal(state().rejected, null);
  console.log('ok: update --retry applies a rejected release');

  // 9. token, backup and restore
  const api = (value) => call(analyticsPort, '/api/v0/count', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${value}` },
    body: '{"no_sessions":true,"hits":[]}',
  }).then(({ status }) => status);
  await counted('the counts survive every release and rollback');
  const backup = join(dir, 'backup.sqlite3');
  ok('backup', backup);
  const atBackup = { ...expected };
  assert.equal(stat(backup).mode, 0o600);
  assert.equal(database(backup), `ok ${total()}`);
  const bytes = read(backup);
  fails('backup', backup);
  assert.ok(read(backup).equals(bytes), 'an existing backup is not overwritten');
  assert.deepEqual(inside(goatcounter(), 'ls', 'goatcounter-data').split('\n').filter(Boolean)
    .filter((name) => !/^db\.sqlite3(-wal|-shm)?$/.test(name)), [], 'no copy stays in the data volume');
  console.log('ok: a private backup that nothing overwrites');

  const oldToken = token();
  assert.notEqual(await api(oldToken), 401);
  const rotated = ok('new-token');
  const newToken = token();
  assert.notEqual(newToken, oldToken);
  assert.equal(await api(oldToken), 401);
  assert.equal(stat(tokenFile).mode, 0o400);
  if (process.platform === 'linux') assert.equal(stat(tokenFile).uid, 10002);
  assert.ok(!rotated.includes(oldToken) && !rotated.includes(newToken), 'new-token prints a token');
  const names = inside(goatcounter(), 'goatcounter', 'db', 'query', '-format=json',
    "select count(*) as total from api_tokens where name = 'collector'");
  assert.equal(Number(JSON.parse(names)[0].total), 1);
  await visit(english);
  await counted('a new token replaces the old one and counting goes on');

  let previousToken = newToken;
  for (const round of ['once', 'twice']) {
    ok('restore', backup);
    expected = { ...atBackup };
    const restored = token();
    assert.notEqual(restored, previousToken);
    assert.equal(await api(oldToken), 401, 'the token inside the backup does not work');
    assert.equal(await api(previousToken), 401);
    previousToken = restored;
    await counted(`restore ${round}: the counts of the backup`);
    await visit(italian);
    await counted(`restore ${round}: counting goes on`);
  }
  // the second restore replaced a database with one page load more than the backup
  const replaced = inside(goatcounter(), 'goatcounter', 'db', 'query', '-format=json',
    '-db=sqlite+goatcounter-data/before-restore/db.sqlite3', 'select sum(total) as total from hit_counts');
  assert.equal(Number(JSON.parse(replaced)[0].total), total());
  console.log('ok: the replaced database is kept');

  const damaged = join(dir, 'damaged.sqlite3');
  writeFileSync(damaged, Buffer.from(bytes).fill(0xa5, Math.floor(bytes.length / 2)));
  const empty = join(dir, 'empty.sqlite3');
  writeFileSync(empty, '');
  still = unchanged();
  for (const file of [damaged, empty]) {
    fails('restore', file);
    assert.deepEqual(unchanged(), still, file);
  }
  assert.equal(token(), previousToken);
  await counted('a damaged or empty file changes nothing');

  // a restore after which GoatCounter can't start, and then can't start again either
  await visit(english);
  await counted('page loads before the restore');
  docker('stop', goatcounter().Id);
  const blocker = createServer();
  await new Promise((done, fail) => blocker.once('error', fail).listen(analyticsPort, '127.0.0.1', done));
  try {
    fails('restore', backup);
  } finally {
    blocker.close();
  }
  ok('update');
  await visit(italian);
  await counted('a restore that fails keeps the database from before, and the next update starts it');

  // 10. opt out
  plainUpdate();
  await siteOnly(older);
  ok('compose', 'down');
  assert.deepEqual(containers(project.analytics), []);
  assert.deepEqual(list('volume', 'ls', '-q', '--filter', `name=${run}-data`), [`${run}-data`]);
  await siteOnly(older);
  console.log('ok: after opt-out the site runs alone, and the statistics are still there');

  const output = history.map((entry) => entry.output).join('\n');
  for (const secret of secrets) assert.ok(!output.includes(secret), 'the tool printed a password or a token');
  await sleep(1000);
  const { containers: created, volumes } = made(true);
  const existing = list('ps', '-aq', '--no-trunc');
  assert.ok(created.includes(website().Id), 'the events of Docker were not recorded');
  assert.deepEqual(created.filter((id) => existing.includes(id) && id !== website().Id), [], 'leftover containers');
  const allVolumes = list('volume', 'ls', '-q');
  assert.deepEqual(volumes.filter((name) => allVolumes.includes(name)), [], 'leftover anonymous volumes');
  assert.deepEqual(ls(toolTmp), [], 'leftover temporary files');
  console.log('ok: no secret in the output, and no container, volume or temporary file left behind');
}

function diagnose(error) {
  console.error(error.stderr ? `${error.message}\n${error.stderr}` : error);
  for (const { args, status, output } of history.slice(-3)) {
    console.error(`--- site-analytics ${args.join(' ')} -> ${status}\n${output}`);
  }
  for (const container of [...containers(project.site), ...containers(project.analytics)]) {
    const { stdout, stderr } = spawnSync('docker', ['logs', '--tail', '20', container.Id], { encoding: 'utf8' });
    console.error(`--- ${serviceName(container)} (${container.State.Status})\n${stdout}${stderr}`);
  }
}

/** Removes what this run made, step by step, so that one failure does not keep the rest. */
function cleanup() {
  const attempt = (...args) => spawnSync('docker', args, { encoding: 'utf8', timeout: 60_000 }).stdout ?? '';
  const found = (...args) => attempt(...args).split('\n').filter(Boolean);
  const { containers: created, volumes } = made();
  const existing = found('ps', '-aq', '--no-trunc');
  const own = [
    ...found('ps', '-aq', '--no-trunc', '--filter', `name=${run}`),
    ...created.filter((id) => existing.includes(id)),
  ];
  if (own.length) attempt('rm', '-f', '-v', ...new Set(own));
  const named = found('volume', 'ls', '-q', '--filter', `name=${run}`);
  for (const name of [...named, ...volumes]) attempt('volume', 'rm', name);
  for (const id of found('network', 'ls', '-q', '--filter', `name=${run}`)) attempt('network', 'rm', id);
  for (const reference of found('image', 'ls', '--format', '{{.Repository}}:{{.Tag}}')) {
    if (reference.startsWith(`${project.analytics}-release:`) || reference.startsWith(`${repository}:`)) {
      attempt('image', 'rm', reference);
    }
  }
  for (const id of releases) attempt('image', 'rm', '-f', id);
  // a reference with a digest and a tag is stored without the tag
  for (const reference of thirdParty) attempt('image', 'rm', reference.replace(/:[^/@]+@/, '@'));
  const left = [
    ...found('ps', '-aq', '--filter', `name=${run}`),
    ...found('volume', 'ls', '-q', '--filter', `name=${run}`),
    ...found('network', 'ls', '-q', '--filter', `name=${run}`),
    ...releases.filter((id) => spawnSync('docker', ['image', 'inspect', id]).status === 0),
  ];
  if (elevate) asRoot('chown', '-R', `${process.getuid()}:${process.getgid()}`, dir);
  rmSync(dir, { recursive: true, force: true });
  assert.deepEqual(left, [], 'the test could not remove all that it made');
}

const eventsFile = openSync(eventsPath, 'w');
const watcher = spawn('docker', ['events', '--format', '{{json .}}', '--filter', 'type=container', '--filter',
  'type=volume', '--filter', 'event=create', '--filter', 'event=mount'], { stdio: ['ignore', eventsFile, 'inherit'] });
const started = Date.now();
try {
  await main(prepare());
} catch (error) {
  process.exitCode = 1;
  diagnose(error);
} finally {
  watcher.kill();
  cleanup();
}
console.log(`${process.exitCode ? 'failed' : 'passed'} after ${Math.round((Date.now() - started) / 1000)} s`);
