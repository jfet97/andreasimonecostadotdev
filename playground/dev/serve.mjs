#!/usr/bin/env node
/*
 * Local two-origin setup for the playground, with no dependencies:
 *
 *   node playground/dev/serve.mjs
 *
 * Runner  http://localhost:8787  playground/app/ with the headers of app/_headers;
 *                                only frame-ancestors is replaced by dev origins.
 * Site    http://127.0.0.1:8788  a stand-in for the blog that embeds the runner.
 *
 * localhost and 127.0.0.1 are different sites, so like the blog and the runner
 * in production they share neither origin nor cookies. Astro dev runs on
 * 127.0.0.1:4321, the same site as the stand-in. Environment:
 *   PLAYGROUND_RUNNER_PORT, PLAYGROUND_SITE_PORT   the two ports
 *   PLAYGROUND_FRAME_ANCESTORS  origins allowed to embed the runner
 *                               (default: Astro dev and the stand-in site)
 *   PLAYGROUND_RUNNER_ORIGIN    use a runner served elsewhere (e.g. the nginx
 *                               container) and start only the stand-in site
 */

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const playgroundDir = fileURLToPath(new URL('..', import.meta.url));
const appDir = join(playgroundDir, 'app');
const runnerPort = Number(process.env.PLAYGROUND_RUNNER_PORT ?? 8787);
const sitePort = Number(process.env.PLAYGROUND_SITE_PORT ?? 8788);
const externalRunner = process.env.PLAYGROUND_RUNNER_ORIGIN;
const runnerOrigin = externalRunner ?? `http://localhost:${runnerPort}`;
const siteOrigin = `http://127.0.0.1:${sitePort}`;
const frameAncestors = process.env.PLAYGROUND_FRAME_ANCESTORS ?? `http://127.0.0.1:4321 ${siteOrigin}`;

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

/* The _headers format: an unindented path pattern, then indented "Name: value"
   lines. A pattern ending in /* matches every path under it. */
function parseHeaders(text) {
  const rules = [];
  for (const line of text.split('\n')) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    if (!/^\s/.test(line)) {
      rules.push({ pattern: line.trim(), headers: [] });
    } else {
      const colon = line.indexOf(':');
      rules.at(-1).headers.push([line.slice(0, colon).trim(), line.slice(colon + 1).trim()]);
    }
  }
  return rules;
}

function matches(pattern, path) {
  return pattern.endsWith('/*') ? path.startsWith(pattern.slice(0, -1)) : pattern === path;
}

/* Resolve a URL path inside root; null for anything outside it or hidden. */
function resolveFile(root, urlPath, index) {
  let path;
  try {
    path = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (path.endsWith('/')) path += index;
  const file = normalize(join(root, path));
  if (!file.startsWith(root + sep)) return null;
  if (file.slice(root.length).split(sep).some((part) => part.startsWith('_') || part.startsWith('.'))) return null;
  return TYPES[extname(file)] ? file : null;
}

async function send(res, file, headers) {
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'Content-Type': TYPES[extname(file)], 'Cache-Control': 'no-cache', ...headers });
    res.end(body);
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found\n');
  }
}

const rules = parseHeaders(await readFile(join(appDir, '_headers'), 'utf8'));

async function serveRunner(req, res) {
  const { pathname } = new URL(req.url, runnerOrigin);
  const headers = {};
  for (const rule of rules) {
    if (!matches(rule.pattern, pathname)) continue;
    for (const [name, value] of rule.headers) {
      headers[name] = name.toLowerCase() === 'content-security-policy'
        ? value.replace(/frame-ancestors [^;]*/, `frame-ancestors ${frameAncestors}`)
        : value;
    }
  }
  const file = resolveFile(appDir, pathname, 'index.html');
  if (!file) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found\n');
    return;
  }
  await send(res, file, headers);
}

/* A strict blog-like policy: the site itself has no eval and frames only the runner. */
const siteHeaders = {
  'Content-Security-Policy': `default-src 'self'; script-src 'self'; style-src 'self'; frame-src ${runnerOrigin}/; object-src 'none'; base-uri 'none'`,
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'X-Content-Type-Options': 'nosniff',
};

const site = createServer(async (req, res) => {
  const { pathname } = new URL(req.url, siteOrigin);
  if (pathname === '/') {
    const page = await readFile(join(playgroundDir, 'dev', 'host.html'), 'utf8');
    res.writeHead(200, { 'Content-Type': TYPES['.html'], 'Cache-Control': 'no-cache', ...siteHeaders });
    res.end(page.replaceAll('%RUNNER_URL%', `${runnerOrigin}/`));
    return;
  }
  const file = pathname.startsWith('/embed/')
    ? resolveFile(join(playgroundDir, 'embed'), pathname.slice('/embed'.length), 'index.html')
    : resolveFile(join(playgroundDir, 'dev'), pathname, 'host.html');
  if (!file) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found\n');
    return;
  }
  await send(res, file, siteHeaders);
});

if (externalRunner) {
  console.log(`runner  ${runnerOrigin}/  (external)`);
} else {
  // browsers may resolve localhost to either loopback address
  await Promise.all(['127.0.0.1', '::1'].map((host) => new Promise((resolve) => {
    const server = createServer(serveRunner);
    server.once('error', (error) => {
      if (host === '::1' && error.code === 'EADDRNOTAVAIL') resolve();
      else throw error;
    });
    server.listen(runnerPort, host, resolve);
  })));
  console.log(`runner  ${runnerOrigin}/  (frame-ancestors ${frameAncestors})`);
}
site.listen(sitePort, '127.0.0.1', () => console.log(`site    ${siteOrigin}/`));
