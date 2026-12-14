/** @typedef {import('node:http').IncomingMessage} Request */
/** @typedef {import('node:http').ServerResponse} Response */

export class HttpError extends Error {
  /** @param {number} status @param {string} message @param {Record<string, unknown>} [details] */
  constructor(status, message, details) {
    super(message);
    this.status = status;
    this.details = details;
  }
}

// every response: no caching of private data, no framing, no cross-origin reads or opener access
export const baseHeaders = {
  'Cache-Control': 'no-store',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'Referrer-Policy': 'no-referrer',
  'Vary': 'Cookie, Sec-Fetch-Site, Sec-Fetch-Mode, Sec-Fetch-Dest',
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
};

const pageCsp = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-src 'self'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "require-trusted-types-for 'script'",
  "trusted-types 'none'",
].join('; ');

/** @param {string} [styleHash] */
export const documentCsp = (styleHash) => styleHash
  ? pageCsp.replace("style-src 'self'", `style-src 'sha256-${styleHash}'`)
  : pageCsp;

/** @param {Response} res @param {number} status @param {Record<string, string | number | string[]>} headers @param {string | Buffer} [body] */
export function send(res, status, headers, body) {
  res.writeHead(status, { ...baseHeaders, ...headers });
  res.end(body);
}

/** @param {Response} res @param {number} status @param {unknown} value @param {Record<string, string | string[]>} [headers] */
export function sendJson(res, status, value, headers = {}) {
  send(res, status, { 'Content-Type': 'application/json; charset=utf-8', ...headers }, JSON.stringify(value));
}

/** @param {Request} req */
export function cookies(req) {
  /** @type {Map<string, string>} */
  const values = new Map();
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const index = part.indexOf('=');
    if (index > 0) values.set(part.slice(0, index).trim(), part.slice(index + 1).trim());
  }
  return values;
}

/** @param {string} name @param {string} value @param {{ maxAge: number, sameSite: 'Strict' | 'Lax' }} options */
export const cookie = (name, value, { maxAge, sameSite }) =>
  `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=${sameSite}`;

/** @param {Request} req @param {number} limit */
export async function readJson(req, limit = 1024 * 1024) {
  if (!/^application\/json(;|$)/i.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'Send JSON.');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'The request is too large.');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'The request is not valid JSON.');
  }
}

/** A small HTML form submission. @param {Request} req @param {number} limit */
export async function readForm(req, limit = 4096) {
  if (!/^application\/x-www-form-urlencoded(;|$)/i.test(req.headers['content-type'] ?? '')) throw new HttpError(415, 'Send a form.');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new HttpError(413, 'The request is too large.');
    chunks.push(chunk);
  }
  return new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
}

/** @param {string} value */
export const escapeHtml = (value) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
