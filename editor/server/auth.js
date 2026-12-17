import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { SessionFile } from './sessions.js';

export const sessionCookie = '__Host-editor-session';
export const loginCookie = '__Host-editor-login';
const hour = 60 * 60 * 1000;
/** from the last use */
const sessionLifetime = 30 * 24 * hour;
/** of a session that cannot renew its GitHub token, from the sign-in */
const fixedLifetime = 8 * hour;
/** how long before its end a GitHub token is renewed */
const renewal = 10 * 60 * 1000;
const loginLifetime = 10 * 60 * 1000;
const maxSessions = 10;
const maxLogins = 50;

const token = () => randomBytes(32).toString('base64url');

/** @param {string} a @param {string} b */
function same(a, b) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * @typedef {object} Session
 * @property {number} userId
 * @property {string} login
 * @property {string} token GitHub user access token, which leaves this process only to GitHub and encrypted to disk
 * @property {number} expiresAt
 * @property {string} [refreshToken] renews the token once, and is kept like it
 * @property {number} [tokenExpiresAt] the end of the token, when there is a refresh token
 */

/** @typedef {{ access_token?: string, expires_in?: number, refresh_token?: string, error?: string }} Grant */

/** What a session keeps of GitHub's answer. @param {Grant} grant @param {number} now */
const tokens = ({ access_token = '', expires_in = 0, refresh_token }, now) => ({
  token: access_token,
  ...(refresh_token ? { refreshToken: refresh_token, tokenExpiresAt: now + expires_in * 1000 } : {}),
});

/**
 * GitHub App user authorization: authorization code with state and PKCE, then a check that the
 * account's immutable numeric ID is the owner's. Sessions are opaque random IDs, which stay valid through a
 * restart and end when they are not used for a while. Their GitHub tokens are renewed meanwhile.
 * A sign-in that has not finished is held only in memory.
 */
export class Auth {
  /** @type {Map<string, { state: string, verifier: string, expiresAt: number }>} */
  #logins = new Map();
  /** @type {Map<string, Session>} */
  #sessions = new Map();
  /** the sessions from the disk that GitHub has not confirmed yet @type {WeakSet<Session>} */
  #restored = new WeakSet();
  /** the questions to GitHub about a session that are running: requests at the same time share one @type {WeakMap<Session, ReturnType<Auth['session']>>} */
  #checks = new WeakMap();

  /** @param {import('./config.js').Config} config */
  constructor(config) {
    this.config = config;
    this.redirectUri = `${config.origin}/editor/auth/callback`;
    this.file = new SessionFile(config);
  }

  /** Takes over the sessions of the last process that have not reached their end, and leaves only those on disk. */
  async init(now = Date.now()) {
    for (const [id, session] of await this.file.load()) {
      // an end further away than a new session's means that the clock went back
      if (session.expiresAt <= now || session.expiresAt > now + (session.refreshToken ? sessionLifetime : fixedLifetime)) continue;
      this.#sessions.set(id, session);
      this.#restored.add(session);
    }
    await this.file.save(this.#sessions);
  }

  /** Starts a sign-in. The nonce goes in a cookie that ties the callback to this browser. */
  begin(now = Date.now()) {
    for (const [key, login] of this.#logins) if (login.expiresAt <= now) this.#logins.delete(key);
    while (this.#logins.size >= maxLogins) this.#logins.delete(this.#logins.keys().next().value ?? '');
    const nonce = token();
    const state = token();
    const verifier = token();
    this.#logins.set(nonce, { state, verifier, expiresAt: now + loginLifetime });
    const url = new URL('/login/oauth/authorize', this.config.githubUrl);
    url.search = new URLSearchParams({
      client_id: this.config.clientId,
      redirect_uri: this.redirectUri,
      state,
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
      code_challenge_method: 'S256',
      allow_signup: 'false',
      prompt: 'select_account',
    }).toString();
    return { nonce, url: url.href, maxAge: loginLifetime / 1000 };
  }

  /**
   * Finishes a sign-in and returns a session ID, or the reason it failed.
   * @param {string | undefined} nonce @param {URLSearchParams} query
   * @returns {Promise<{ session: string, login: string, maxAge: number } | { error: 'expired' | 'denied' | 'failed' }>}
   */
  async finish(nonce, query, now = Date.now()) {
    const pending = nonce ? this.#logins.get(nonce) : undefined;
    if (nonce) this.#logins.delete(nonce);
    const state = query.get('state');
    if (!pending || pending.expiresAt <= now || !state || !same(state, pending.state)) return { error: 'expired' };
    const code = query.get('code');
    if (!code) return { error: 'failed' };

    const grant = await this.#grant({ code, redirect_uri: this.redirectUri, code_verifier: pending.verifier });
    if (!grant.access_token) return { error: 'failed' };

    const { user } = await this.#user(grant.access_token);
    if (!user) return { error: 'failed' };
    if (user.id !== this.config.ownerId) {
      // another account: keep nothing and revoke the token it just granted
      await this.revoke(grant.access_token);
      console.warn(`Editor sign-in refused for GitHub user ${user.id}.`);
      return { error: 'denied' };
    }

    const lifetime = grant.refresh_token ? sessionLifetime
      : Math.min(fixedLifetime, Number.isFinite(grant.expires_in) ? grant.expires_in * 1000 - 60_000 : fixedLifetime);
    for (const [key, session] of this.#sessions) if (session.expiresAt <= now) this.#sessions.delete(key);
    while (this.#sessions.size >= maxSessions) this.#sessions.delete(this.#sessions.keys().next().value ?? '');
    const id = token();
    this.#sessions.set(id, { userId: user.id, login: user.login, expiresAt: now + lifetime, ...tokens(grant, now) });
    // when this fails, the session still works until the next restart
    await this.file.save(this.#sessions);
    console.info(`Editor sign-in for GitHub user ${user.id}.`);
    return { session: id, login: user.login, maxAge: Math.floor(lifetime / 1000) };
  }

  /**
   * Asks GitHub for a user access token. An answer without one has the error that GitHub gave, if it gave any.
   * @param {Record<string, string>} proof @returns {Promise<Grant>}
   */
  async #grant(proof) {
    const response = await fetch(new URL('/login/oauth/access_token', this.config.githubUrl), {
      method: 'POST',
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', 'User-Agent': 'site-editor' },
      body: JSON.stringify({ client_id: this.config.clientId, client_secret: this.config.clientSecret, ...proof }),
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    const grant = await response.json().catch(() => null);
    if (!response.ok || !grant) return {};
    return typeof grant.access_token === 'string' ? grant : { error: grant.error };
  }

  /** @param {string} accessToken @returns {Promise<{ status: number, user: { id: number, login: string } | null }>} */
  async #user(accessToken) {
    const response = await fetch(new URL('/user', this.config.apiUrl), {
      headers: { Accept: 'application/vnd.github+json', Authorization: `Bearer ${accessToken}`, 'User-Agent': 'site-editor' },
      redirect: 'error',
      signal: AbortSignal.timeout(15_000),
    });
    const user = await response.json().catch(() => null);
    return { status: response.status, user: response.ok && Number.isSafeInteger(user?.id) && typeof user.login === 'string' ? user : null };
  }

  /** @param {string} accessToken */
  async revoke(accessToken) {
    try {
      await fetch(new URL(`/applications/${encodeURIComponent(this.config.clientId)}/token`, this.config.apiUrl), {
        method: 'DELETE',
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Basic ${Buffer.from(`${this.config.clientId}:${this.config.clientSecret}`).toString('base64')}`,
          'Content-Type': 'application/json',
          'User-Agent': 'site-editor',
        },
        body: JSON.stringify({ access_token: accessToken }),
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
    } catch {
      // revocation is best effort; the token is already discarded
    }
  }

  /** Whether a cookie names a session, also one that GitHub has not confirmed. @param {string | undefined} id */
  has(id) {
    return id !== undefined && this.#sessions.has(id);
  }

  /** The GitHub token that a session has now. @param {string | undefined} id */
  token(id) {
    return id === undefined ? undefined : this.#sessions.get(id)?.token;
  }

  /** Waits for a renewal that is running: GitHub refuses the old token before its answer arrives. @param {string | undefined} id */
  async settled(id) {
    const session = id === undefined ? undefined : this.#sessions.get(id);
    if (session) await this.#checks.get(session);
  }

  /**
   * Moves the end of a session that is in use, at most once an hour. One that cannot renew its token keeps its end.
   * @param {Session} session @returns {Promise<number | undefined>} the cookie's new age in seconds, when the end moved
   */
  async extend(session, now = Date.now()) {
    if (!session.refreshToken || session.expiresAt > now + sessionLifetime - hour) return undefined;
    session.expiresAt = now + sessionLifetime;
    await this.file.save(this.#sessions);
    return sessionLifetime / 1000;
  }

  /**
   * The session that a cookie names, with a GitHub token that is not about to end. One from the disk works only after GitHub accepted its token once in this
   * process: it may have ended while the disk accepted no change, or come back with an old copy of the file.
   * @param {string | undefined} id @returns {Promise<Session | null | undefined>} undefined when there is none,
   *   and null when GitHub gave no clear answer: the next request asks again
   */
  async session(id, now = Date.now()) {
    const session = id ? this.#sessions.get(id) : undefined;
    if (!id || !session) return undefined;
    if (session.userId !== this.config.ownerId || session.expiresAt <= now) {
      // on disk too, or a clock that goes back could bring it back after a restart
      await this.end(id);
      return undefined;
    }
    const renew = session.tokenExpiresAt !== undefined && session.tokenExpiresAt <= now + renewal;
    if (!renew && !this.#restored.has(session)) return session;
    const check = this.#checks.get(session)
      ?? (renew ? this.#renew(id, session) : this.#confirm(id, session)).finally(() => this.#checks.delete(session));
    this.#checks.set(session, check);
    return check;
  }

  /**
   * Replaces a session's GitHub token. GitHub then refuses the old token and the old refresh token.
   * @param {string} id @param {Session} session @returns {ReturnType<Auth['session']>}
   */
  async #renew(id, session) {
    const grant = await this.#grant({ grant_type: 'refresh_token', refresh_token: session.refreshToken ?? '' }).catch(() => /** @type {Grant} */ ({}));
    // signing out may have ended it meanwhile
    if (!this.#sessions.has(id)) {
      if (grant.access_token) await this.revoke(grant.access_token);
      return undefined;
    }
    if (grant.access_token) {
      Object.assign(session, tokens(grant, Date.now()));
      // only a token that GitHub still accepts can be renewed
      this.#restored.delete(session);
      await this.file.save(this.#sessions);
      return this.#sessions.has(id) ? session : undefined;
    }
    if (grant.error) {
      await this.end(id);
      return undefined;
    }
    // no clear answer: the token works until its end
    return !this.#restored.has(session) && (session.tokenExpiresAt ?? 0) > Date.now() ? session : null;
  }

  /** Asks GitHub about a session from the disk. @param {string} id @param {Session} session @returns {ReturnType<Auth['session']>} */
  async #confirm(id, session) {
    const { status, user } = await this.#user(session.token).catch(() => ({ status: 0, user: null }));
    // it may have reached its end while GitHub answered
    if (status === 401 || (user && user.id !== this.config.ownerId) || session.expiresAt <= Date.now()) await this.end(id);
    else if (user) this.#restored.delete(session);
    // signing out may have ended it meanwhile
    if (!this.#sessions.has(id)) return undefined;
    return user ? session : null;
  }

  /**
   * Ends a session: at once in this process, then on disk.
   * @param {string | undefined} id @returns {Promise<boolean>} false when a restart could bring it back
   */
  end(id) {
    if (id && this.#sessions.delete(id)) return this.file.save(this.#sessions);
    // another request may still be ending it
    return this.file.saved;
  }

  /** Ends a session and revokes its GitHub token. @param {string | undefined} id @returns {Promise<boolean>} as for end() */
  async signOut(id) {
    const session = id ? this.#sessions.get(id) : undefined;
    const [ended] = await Promise.all([this.end(id), session && this.revoke(session.token)]);
    return ended;
  }
}
