// Owner-only security.
//
// Layer 1, Cloudflare Access (when ACCESS_TEAM_DOMAIN and ACCESS_AUD are set): Cloudflare lets only the owner's
// verified identity reach the hostname, and this Worker verifies the signed Access token on every request, so the
// Worker cannot be reached around Access.
// Layer 2, passkeys (WebAuthn): the owner signs in with a passkey on each device (Face ID, Touch ID, Windows Hello,
// a security key). That creates a server-side session that the owner can see and revoke from any device.
// The static ADMIN_TOKEN is no longer a way in: it only allows registering the very first passkey, and it is the
// key from which the narrow machine tokens are derived.
// Machines (the scheduled runners) use HMAC-derived bearer tokens with fixed, narrow scopes.
import {
  generateAuthenticationOptions, generateRegistrationOptions, verifyAuthenticationResponse, verifyRegistrationResponse,
} from '@simplewebauthn/server';
import type { Store } from '../store/store.js';
import { now, uid } from '../util.js';

export interface SecurityEnv { ADMIN_TOKEN: string; ACCESS_TEAM_DOMAIN?: string; ACCESS_AUD?: string; OWNER_EMAIL?: string }
export type MachineScope = 'runner' | 'ci' | 'kernel' | 'verifier' | 'compute';
export type Who = { kind: 'owner'; sessionId: string } | { kind: 'machine'; scope: MachineScope };

const SESSION_COOKIE = '__Host-ie_sid';
const CHALLENGE_COOKIE = '__Host-ie_wa';
const SESSION_MAX_DAYS = 30, SESSION_IDLE_DAYS = 7;
const FAILS_PER_HOUR = 10;

const enc = new TextEncoder();
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
export const sha256hex = async (s: string) => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
const b64u = (u: Uint8Array) => btoa(String.fromCharCode(...u)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64u = (s: string) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));
const randomToken = (n = 32) => b64u(crypto.getRandomValues(new Uint8Array(n)));

export function safeEq(a: string, b: string) {
  if (!a || !b || a.length !== b.length) return false;
  let d = 0; for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

// ---------------------------------------------------------------- passwords
const GLOBAL_PASSWORD_FAILS_PER_HOUR = 30;   // across all addresses: stops distributed guessing
// PBKDF2-HMAC-SHA256 with a random 16-byte salt per password. 100,000 is the most iterations Cloudflare Workers'
// WebCrypto allows; the stored format records the count, so it can be raised later without breaking old hashes.
const PBKDF2_ITER = 100_000;
export const PASSWORD_MIN = 12;
const COMMON = /^(password|passw0rd|qwerty|letmein|welcome|admin|iloveyou|123456|12345678|123456789|1234567890|abc123|111111|000000)/i;

/** Why a password is too weak, or null. Long passphrases are encouraged; no composition rules beyond that. */
export function passwordProblem(pw: unknown): string | null {
  if (typeof pw !== 'string' || pw.length < PASSWORD_MIN) return `use at least ${PASSWORD_MIN} characters`;
  if (pw.length > 256) return 'use at most 256 characters';
  if (new Set(pw).size < 5) return 'too repetitive';
  if (COMMON.test(pw)) return 'too common';
  return null;
}
async function pbkdf2(pw: string, salt: Uint8Array, iter: number) {
  const key = await crypto.subtle.importKey('raw', enc.encode(pw.normalize('NFKC')), 'PBKDF2', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, key, 256));
}
export async function hashPassword(pw: string) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  return ['pbkdf2-sha256', PBKDF2_ITER, b64u(salt), b64u(await pbkdf2(pw, salt, PBKDF2_ITER))].join('$');
}
export async function verifyPassword(pw: string, stored: string) {
  const [alg, iter, salt, hash] = String(stored).split('$');
  if (alg !== 'pbkdf2-sha256' || !hash) return false;
  return safeEq(b64u(await pbkdf2(String(pw), unb64u(salt), Number(iter))), hash);
}

/** Machine tokens: HMAC-SHA256(ADMIN_TOKEN, label). Derivable by the owner's CI, useless outside their scope. */
export async function scopedToken(admin: string, scope: Exclude<MachineScope, 'compute'>) {
  const key = await crypto.subtle.importKey('raw', enc.encode(admin), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(scope === 'runner' ? 'evolution-runner' : scope === 'kernel' ? 'kernel-runner' : scope === 'verifier' ? 'verification-runner' : 'ci-runner')));
}

/** Short-lived compute lab tickets (src/compute/router.ts) for runners outside GitHub: stored as a hash, expire, and
 * give only the 'compute' scope. There is no HMAC token for that scope, so it cannot be derived from ADMIN_TOKEN. */
export const TICKET_PREFIX = 'compute:ticket:';
export async function ticketValid(store: Store, raw: string) {
  if (!/^[0-9a-f]{64}$/.test(raw)) return false;
  const t = JSON.parse((await store.getSystem(TICKET_PREFIX + await sha256hex(raw))) ?? 'null');
  return !!t && typeof t.expires === 'string' && t.expires > new Date().toISOString();
}

/** What each machine scope may call. Everything else, including all security and policy routes, is owner-only. */
export const MACHINE_ROUTES: Record<MachineScope, { get: RegExp[]; post: RegExp[] }> = {
  runner: {
    get: [/^\/api\/(state|evolution|strategies)$/],
    post: [/^\/api\/evolution\/(radar|proposals|evals|run|rollback)$/, /^\/api\/evolution\/proposals\/[\w-]+\/adopt$/, /^\/api\/strategies(\/[\w-]+\/benchmark)?$/],
  },
  ci: {
    get: [/^\/api\/(state|evolution|experiments\/ready|projects|lab\/queue|ticker|outputs|compute\/queue|compute\/benchmarks|compute\/tools|compute\/acquisitions)$/, /^\/api\/biolab\/[\w-]+$/],
    // Can create projects and missions and import material (used to seed real work), never archive, delete or change limits.
    post: [/^\/api\/missions$/, /^\/api\/tick$/, /^\/api\/experiments\/[\w-]+\/result$/, /^\/api\/lab\/runs\/[\w-]+\/report$/, /^\/api\/projects$/, /^\/api\/projects\/[\w-]+\/documents$/,
      // Compute lab: pre-register and write code (model calls inside the engine's budget), report measured runs.
      /^\/api\/compute\/(plan|benchmarks)$/, /^\/api\/compute\/[\w-]+\/(iteration|final)$/,
      // Biology lab: report whether an engine-designed study's data could be built on the runner.
      /^\/api\/compute\/studies\/[\w-]+\/prepared$/,
      // Capability acquisition: get the vetted install plan, report each install and sandbox import.
      /^\/api\/compute\/acquisitions\/plan$/, /^\/api\/compute\/acquisitions\/[\w.-]+\/trial$/],
  },
  // Compute lab runner on another provider (CircleCI): only the lab's own calls, nothing else.
  compute: {
    get: [/^\/api\/compute\/queue$/],
    post: [/^\/api\/compute\/(plan|benchmarks)$/, /^\/api\/compute\/[\w-]+\/(iteration|final)$/, /^\/api\/compute\/studies\/[\w-]+\/prepared$/,
      /^\/api\/compute\/acquisitions\/plan$/, /^\/api\/compute\/acquisitions\/[\w.-]+\/trial$/],
  },
  // Evolution Kernel watchdog: read health, record incidents, apply the fixed repair playbook, ask for patches.
  // It cannot touch security, settings, autonomy, budgets or approvals, and cannot change missions.
  kernel: {
    get: [/^\/api\/(state|ticker|evolution|outputs|failures|compute\/queue|compute\/tools|compute\/acquisitions|compute\/providers|kernel\/(incidents|budget|context|autonomy-test|models|missions|eval-profile))$/, /^\/api\/biolab\/[\w-]+$/],
    post: [/^\/api\/kernel\/(incidents|requeue|drill|patch|budget|weaknesses|autonomy-test|models)$/, /^\/api\/evolution\/(radar|proposals)$/, /^\/api\/tick$/],
  },
  // Capability Verification Framework grader: reads raw evidence and records the graded result, nothing else. It is a
  // separate identity so that no part of the system it grades (kernel, research runners, CI) can write its own grade.
  verifier: {
    get: [/^\/api\/(state|verification|verification\/evidence|kernel\/autonomy-test)$/],
    // ...and runs the scored evaluation suite: the kernel's patch writer on hidden tasks, metered separately.
    post: [/^\/api\/verification$/, /^\/api\/eval\/(patch|complete|results|gate)$/],
  },
};
export function machineAllowed(scope: MachineScope, method: string, path: string) {
  const r = MACHINE_ROUTES[scope];
  return (method === 'GET' ? r.get : method === 'POST' ? r.post : []).some(x => x.test(path));
}

// ---------------------------------------------------------------- Cloudflare Access token verification
let certCache: { at: number; team: string; keys: any[] } | null = null;
export function _setAccessCertsForTest(team: string, keys: any[]) { certCache = { at: Date.now(), team, keys }; }

export interface AccessResult { configured: boolean; ok: boolean; email?: string; service?: boolean; reason?: string }

export async function verifyAccess(req: Request, env: SecurityEnv): Promise<AccessResult> {
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return { configured: false, ok: true };
  const team = env.ACCESS_TEAM_DOMAIN.replace(/^https?:\/\//, '').replace(/\/$/, '');
  const token = req.headers.get('cf-access-jwt-assertion') ?? /(?:^|;\s*)CF_Authorization=([^;]+)/.exec(req.headers.get('cookie') ?? '')?.[1];
  if (!token) return { configured: true, ok: false, reason: 'no Cloudflare Access token' };
  try {
    const [h, p, s] = token.split('.');
    const header = JSON.parse(new TextDecoder().decode(unb64u(h))), payload = JSON.parse(new TextDecoder().decode(unb64u(p)));
    if (header.alg !== 'RS256') return { configured: true, ok: false, reason: 'unexpected algorithm' };
    if (!certCache || certCache.team !== team || Date.now() - certCache.at > 3600_000) {
      const r = await fetch(`https://${team}/cdn-cgi/access/certs`);
      certCache = { at: Date.now(), team, keys: ((await r.json()) as any).keys ?? [] };
    }
    const jwk = certCache.keys.find(k => k.kid === header.kid);
    if (!jwk) return { configured: true, ok: false, reason: 'unknown signing key' };
    const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
    if (!(await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, unb64u(s), enc.encode(`${h}.${p}`)))) return { configured: true, ok: false, reason: 'bad signature' };
    const t = Date.now() / 1000;
    const aud: string[] = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!aud.includes(env.ACCESS_AUD)) return { configured: true, ok: false, reason: 'wrong audience' };
    if (payload.iss !== `https://${team}`) return { configured: true, ok: false, reason: 'wrong issuer' };
    if (typeof payload.exp !== 'number' || payload.exp < t || (payload.nbf && payload.nbf > t + 60)) return { configured: true, ok: false, reason: 'expired' };
    const service = !payload.email && !!payload.common_name;
    if (!service && env.OWNER_EMAIL && String(payload.email).toLowerCase() !== env.OWNER_EMAIL.toLowerCase()) return { configured: true, ok: false, reason: 'not the owner' };
    return { configured: true, ok: true, email: payload.email, service };
  } catch (e) { return { configured: true, ok: false, reason: `invalid token (${(e as Error).message})` }; }
}

// ---------------------------------------------------------------- sessions, passkeys, history
const cookieOf = (req: Request, name: string) => {
  const m = new RegExp(`(?:^|;\\s*)${name.replace(/[-]/g, '\\-')}=([^;]+)`).exec(req.headers.get('cookie') ?? '');
  return m ? decodeURIComponent(m[1]) : '';
};
export function clientInfo(req: Request) {
  const ua = req.headers.get('user-agent') ?? '';
  const os = /iPhone|iPad/.test(ua) ? 'iOS' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'unknown';
  const br = /Edg\//.test(ua) ? 'Edge' : /Chrome\//.test(ua) ? 'Chrome' : /Firefox\//.test(ua) ? 'Firefox' : /Safari\//.test(ua) ? 'Safari' : 'other';
  return { ip: req.headers.get('cf-connecting-ip') ?? 'unknown', country: (req as any).cf?.country ?? req.headers.get('cf-ipcountry') ?? null, device: `${br} on ${os}` };
}

export class Security {
  constructor(private store: Store, private env: SecurityEnv, private notify: (msg: string) => Promise<void> = async () => {}) {}

  async event(req: Request | null, kind: string, method: string | null, detail = '') {
    const c = req ? clientInfo(req) : { ip: null, country: null, device: null };
    await this.store.insert('login_events', { id: uid('lev'), kind, method, ip: c.ip, country: c.country, device: c.device, detail: detail.slice(0, 300), created_at: now() });
  }

  async rateLimited(req: Request) {
    const ip = clientInfo(req).ip;
    const since = new Date(Date.now() - 3600_000).toISOString();
    const n = (await this.store.list<any>('login_events', "ip=? AND kind='fail' AND created_at>=?", [ip, since])).length;
    return n >= FAILS_PER_HOUR;
  }

  async fail(req: Request, method: string, detail: string) {
    await this.event(req, 'fail', method, detail);
    if (await this.rateLimited(req)) {
      const since = new Date(Date.now() - 3600_000).toISOString();
      if (!(await this.store.list<any>('login_events', "ip=? AND kind='lockout' AND created_at>=?", [clientInfo(req).ip, since])).length) {
        await this.event(req, 'lockout', method, `${FAILS_PER_HOUR} failed attempts in an hour`);
        await this.notify(`Invention OS · تنبيه أمني: ${FAILS_PER_HOUR} محاولات دخول فاشلة خلال ساعة من ${clientInfo(req).ip} (${clientInfo(req).country ?? '?'}). أُوقف هذا العنوان لمدة ساعة.`);
      }
    }
  }

  async passkeys() { return this.store.list<any>('passkeys', 'revoked_at IS NULL'); }

  async identify(req: Request): Promise<Who | null> {
    const raw = cookieOf(req, SESSION_COOKIE);
    if (raw) {
      const row = (await this.store.list<any>('sessions', 'token_hash=?', [await sha256hex(raw)]))[0];
      const t = new Date().toISOString();
      const idleCut = new Date(Date.now() - SESSION_IDLE_DAYS * 864e5).toISOString();
      if (row && !row.revoked_at && row.expires_at > t && row.last_seen > idleCut) {
        if (Date.now() - Date.parse(row.last_seen) > 10 * 60_000) await this.store.update('sessions', row.id, { last_seen: t, ip: clientInfo(req).ip });
        return { kind: 'owner', sessionId: row.id };
      }
    }
    const bearer = req.headers.get('authorization')?.replace(/^Bearer /, '') ?? '';
    if (bearer.length === 64) {
      for (const scope of ['runner', 'ci', 'kernel', 'verifier'] as const) if (safeEq(bearer, await scopedToken(this.env.ADMIN_TOKEN, scope))) return { kind: 'machine', scope };
      if (await ticketValid(this.store, bearer)) return { kind: 'machine', scope: 'compute' };
    }
    return null;
  }

  private async newSession(req: Request, passkeyId: string, method: string) {
    const token = randomToken();
    const c = clientInfo(req);
    const prior = await this.store.list<any>('login_events', "kind='success'", [], 'created_at DESC LIMIT 50');
    const id = uid('ses');
    await this.store.insert('sessions', { id, token_hash: await sha256hex(token), passkey_id: passkeyId, device: c.device, ip: c.ip, country: c.country, created_at: now(), last_seen: now(), expires_at: new Date(Date.now() + SESSION_MAX_DAYS * 864e5).toISOString(), revoked_at: null });
    await this.event(req, 'success', method, passkeyId);
    // Suspicious sign-in: a country or device never seen before (after the first sign-in).
    if (prior.length) {
      const newCountry = c.country && !prior.some(p => p.country === c.country);
      const newDevice = !prior.some(p => p.device === c.device);
      if (newCountry || newDevice) {
        await this.event(req, 'suspicious', method, `${newCountry ? `new country ${c.country}` : ''}${newCountry && newDevice ? ', ' : ''}${newDevice ? `new device ${c.device}` : ''}`);
        await this.notify(`Invention OS · دخول من ${newCountry ? `دولة جديدة (${c.country})` : 'جهاز جديد'}: ${c.device}، ${c.ip}. إن لم يكن هذا أنت فألغِ الجلسة من لوحة الأمان فورًا.`);
      }
    }
    return `${SESSION_COOKIE}=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${SESSION_MAX_DAYS * 86400}`;
  }

  async logout(req: Request) {
    const raw = cookieOf(req, SESSION_COOKIE);
    if (raw) await this.store.db.run('UPDATE sessions SET revoked_at=? WHERE token_hash=? AND revoked_at IS NULL', [now(), await sha256hex(raw)]);
    await this.event(req, 'logout', null);
    return `${SESSION_COOKIE}=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0`;
  }

  // ---------------- WebAuthn ceremonies
  private rp(req: Request) { const u = new URL(req.url); return { rpID: u.hostname, origin: u.origin }; }

  private async saveChallenge(data: Record<string, unknown>) {
    const nonce = randomToken(18);
    await this.store.setSystem(`wa:${nonce}`, JSON.stringify({ ...data, exp: Date.now() + 5 * 60_000 }));
    return `${CHALLENGE_COOKIE}=${nonce}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=300`;
  }
  private async takeChallenge(req: Request): Promise<any | null> {
    const nonce = cookieOf(req, CHALLENGE_COOKIE); if (!nonce) return null;
    const raw = await this.store.getSystem(`wa:${nonce}`);
    await this.store.db.run('DELETE FROM system WHERE key=?', [`wa:${nonce}`]);
    if (!raw) return null;
    const c = JSON.parse(raw); return c.exp > Date.now() ? c : null;
  }

  /**
   * Who may add a passkey: with no passkey yet, whoever holds ADMIN_TOKEN (first setup); afterwards only a signed-in
   * owner (adding a device) or someone with an unused recovery code (lost every device).
   */
  async registrationOptions(req: Request, who: Who | null, body: { admin_token?: string; recovery_code?: string; name?: string }) {
    if (await this.rateLimited(req)) return { status: 429, error: 'too many attempts' };
    const keys = await this.passkeys();
    let mode: 'bootstrap' | 'add' | 'recovery';
    if (who?.kind === 'owner') mode = 'add';
    else if ((await this.unconfigured()) && body.admin_token && safeEq(body.admin_token, this.env.ADMIN_TOKEN)) mode = 'bootstrap';
    else if (body.recovery_code && await this.checkRecoveryCode(body.recovery_code, false)) mode = 'recovery';
    else { await this.fail(req, 'passkey-register', keys.length ? 'no session or valid recovery code' : 'wrong setup token'); return { status: 403, error: keys.length ? 'sign in first, or use a recovery code' : 'wrong setup token' }; }
    const { rpID } = this.rp(req);
    const options = await generateRegistrationOptions({
      rpName: 'Invention OS', rpID, userName: 'owner', userDisplayName: 'Invention OS owner', userID: enc.encode('invention-os-owner'),
      attestationType: 'none', excludeCredentials: keys.map(k => ({ id: k.credential_id, transports: k.transports })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    });
    const cookie = await this.saveChallenge({ kind: 'register', challenge: options.challenge, mode, name: String(body.name ?? '').slice(0, 60), recovery_code: mode === 'recovery' ? body.recovery_code : null });
    return { status: 200, options, cookie };
  }

  async registrationVerify(req: Request, response: any) {
    const c = await this.takeChallenge(req);
    if (!c || c.kind !== 'register') { await this.fail(req, 'passkey-register', 'no or expired challenge'); return { status: 400, error: 'challenge expired, try again' }; }
    const { rpID, origin } = this.rp(req);
    let v;
    try { v = await verifyRegistrationResponse({ response, expectedChallenge: c.challenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true }); }
    catch (e) { await this.fail(req, 'passkey-register', (e as Error).message); return { status: 400, error: 'passkey could not be verified' }; }
    if (!v.verified || !v.registrationInfo) { await this.fail(req, 'passkey-register', 'not verified'); return { status: 400, error: 'passkey could not be verified' }; }
    if (c.mode === 'recovery' && !(await this.checkRecoveryCode(c.recovery_code, true))) return { status: 403, error: 'recovery code already used' };
    const cred = v.registrationInfo.credential;
    const id = uid('pky');
    const name = c.name || clientInfo(req).device;
    await this.store.insert('passkeys', { id, credential_id: cred.id, public_key: b64u(cred.publicKey), counter: cred.counter, transports: cred.transports ?? [], name, created_at: now(), last_used_at: now(), revoked_at: null });
    await this.event(req, 'passkey_added', c.mode, name);
    await this.store.insert('audit', { id: uid('aud'), actor: 'owner', action: `passkey added (${c.mode})`, target: id, detail: { name }, created_at: now() });
    if (c.mode !== 'add') await this.notify(`Invention OS · أُضيف مفتاح مرور جديد (${name}) عبر ${c.mode === 'bootstrap' ? 'الإعداد الأول' : 'رمز استرداد'}.`);
    const codes = c.mode !== 'add' ? await this.regenerateRecoveryCodes() : null;
    const cookie = await this.newSession(req, id, `passkey-${c.mode}`);
    return { status: 200, cookie, recovery_codes: codes };
  }

  async authenticationOptions(req: Request) {
    if (await this.rateLimited(req)) return { status: 429, error: 'too many attempts' };
    const keys = await this.passkeys();
    if (!keys.length) return { status: 409, error: 'no passkey yet: set one up first' };
    const options = await generateAuthenticationOptions({ rpID: this.rp(req).rpID, allowCredentials: keys.map(k => ({ id: k.credential_id, transports: k.transports })), userVerification: 'required' });
    return { status: 200, options, cookie: await this.saveChallenge({ kind: 'login', challenge: options.challenge }) };
  }

  async authenticationVerify(req: Request, response: any) {
    if (await this.rateLimited(req)) return { status: 429, error: 'too many attempts' };
    const c = await this.takeChallenge(req);
    if (!c || c.kind !== 'login') { await this.fail(req, 'passkey', 'no or expired challenge'); return { status: 400, error: 'challenge expired, try again' }; }
    const key = (await this.passkeys()).find(k => k.credential_id === response?.id);
    if (!key) { await this.fail(req, 'passkey', 'unknown or revoked passkey'); return { status: 403, error: 'this passkey is not authorised' }; }
    const { rpID, origin } = this.rp(req);
    let v;
    try {
      v = await verifyAuthenticationResponse({ response, expectedChallenge: c.challenge, expectedOrigin: origin, expectedRPID: rpID, requireUserVerification: true,
        credential: { id: key.credential_id, publicKey: unb64u(key.public_key), counter: key.counter, transports: key.transports } });
    } catch (e) { await this.fail(req, 'passkey', (e as Error).message); return { status: 403, error: 'passkey could not be verified' }; }
    if (!v.verified) { await this.fail(req, 'passkey', 'not verified'); return { status: 403, error: 'passkey could not be verified' }; }
    await this.store.update('passkeys', key.id, { counter: v.authenticationInfo.newCounter, last_used_at: now() });
    return { status: 200, cookie: await this.newSession(req, key.id, 'passkey') };
  }

  // ---------------- password (the primary sign-in; passkeys are optional extras)
  private async passwordRow(): Promise<{ hash: string; updated_at: string } | null> {
    const raw = await this.store.getSystem('auth:password'); return raw ? JSON.parse(raw) : null;
  }
  async hasPassword() { return !!(await this.passwordRow()); }
  /** Nothing set up yet: no password and no passkey. Only then does the setup token work. */
  async unconfigured() { return !(await this.hasPassword()) && !(await this.passkeys()).length; }

  private async globallyLocked() {
    const since = new Date(Date.now() - 3600_000).toISOString();
    return (await this.store.list<any>('login_events', "kind='fail' AND method='password' AND created_at>=?", [since])).length >= GLOBAL_PASSWORD_FAILS_PER_HOUR;
  }

  async passwordLogin(req: Request, body: { password?: string }) {
    if (await this.rateLimited(req)) return { status: 429, error: 'too many attempts from this address: try again in an hour' };
    if (await this.globallyLocked()) return { status: 429, error: 'password sign-in is paused for an hour after many failed attempts; use a passkey or try later' };
    const row = await this.passwordRow();
    if (!row) return { status: 409, error: 'no password yet: set one up first' };
    if (!(await verifyPassword(String(body.password ?? ''), row.hash))) {
      await this.fail(req, 'password', 'wrong password');
      if (await this.globallyLocked()) await this.notify(`Invention OS · تنبيه أمني: ${GLOBAL_PASSWORD_FAILS_PER_HOUR} محاولة كلمة مرور فاشلة خلال ساعة. أُوقف الدخول بكلمة المرور لمدة ساعة.`);
      return { status: 403, error: 'wrong password' };
    }
    return { status: 200, cookie: await this.newSession(req, 'password', 'password') };
  }

  /**
   * Set or change the password.
   * - First setup: nothing configured yet, with the setup token (ADMIN_TOKEN).
   * - Signed in: needs the current password, if one exists.
   * - Lost password: an unused recovery code. Every other session is signed out.
   */
  async setPassword(req: Request, who: Who | null, body: { admin_token?: string; recovery_code?: string; current_password?: string; new_password?: string }) {
    if (await this.rateLimited(req)) return { status: 429, error: 'too many attempts' };
    const weak = passwordProblem(body.new_password);
    if (weak) return { status: 400, error: `password too weak: ${weak}` };
    const row = await this.passwordRow();
    let mode: 'bootstrap' | 'change' | 'recovery';
    if (who?.kind === 'owner') {
      if (row && !(await verifyPassword(String(body.current_password ?? ''), row.hash))) { await this.fail(req, 'password-change', 'wrong current password'); return { status: 403, error: 'current password is wrong' }; }
      mode = 'change';
    } else if ((await this.unconfigured()) && body.admin_token && safeEq(body.admin_token, this.env.ADMIN_TOKEN)) mode = 'bootstrap';
    else if (body.recovery_code && await this.checkRecoveryCode(body.recovery_code, true)) mode = 'recovery';
    else { await this.fail(req, 'password-set', 'no session, setup token or valid recovery code'); return { status: 403, error: (await this.unconfigured()) ? 'wrong setup token' : 'sign in first, or use a recovery code' }; }
    await this.store.setSystem('auth:password', JSON.stringify({ hash: await hashPassword(String(body.new_password)), updated_at: now() }));
    await this.event(req, 'password_set', mode);
    await this.store.insert('audit', { id: uid('aud'), actor: 'owner', action: `password set (${mode})`, target: null, detail: {}, created_at: now() });
    if (mode === 'change') {
      // Other devices signed in with the old password are signed out; this one stays.
      await this.store.db.run("UPDATE sessions SET revoked_at=? WHERE passkey_id='password' AND id<>? AND revoked_at IS NULL", [now(), (who as any).sessionId]);
      return { status: 200, ok: true };
    }
    if (mode === 'recovery') { await this.store.db.run('UPDATE sessions SET revoked_at=? WHERE revoked_at IS NULL', [now()]); await this.notify('Invention OS · أُعيد تعيين كلمة المرور عبر رمز استرداد، وأُنهيت كل الجلسات الأخرى.'); }
    const codes = mode === 'bootstrap' || (await this.store.list<any>('recovery_codes', 'used_at IS NULL')).length < 3 ? await this.regenerateRecoveryCodes() : null;
    return { status: 200, cookie: await this.newSession(req, 'password', `password-${mode}`), recovery_codes: codes };
  }

  // ---------------- recovery codes
  async regenerateRecoveryCodes() {
    await this.store.db.run('DELETE FROM recovery_codes');
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const codes: string[] = [];
    for (let i = 0; i < 10; i++) {
      const r = crypto.getRandomValues(new Uint8Array(12));
      const s = [...r].map(x => alphabet[x % alphabet.length]).join('');
      const code = `${s.slice(0, 4)}-${s.slice(4, 8)}-${s.slice(8, 12)}`;
      codes.push(code);
      await this.store.insert('recovery_codes', { id: uid('rcv'), code_hash: await sha256hex(code), created_at: now(), used_at: null });
    }
    await this.store.insert('audit', { id: uid('aud'), actor: 'owner', action: 'recovery codes generated', target: null, detail: { count: 10 }, created_at: now() });
    return codes;
  }
  async checkRecoveryCode(code: string, consume: boolean) {
    const h = await sha256hex(String(code).trim().toUpperCase());
    const row = (await this.store.list<any>('recovery_codes', 'code_hash=? AND used_at IS NULL', [h]))[0];
    if (!row) return false;
    if (consume) await this.store.update('recovery_codes', row.id, { used_at: now() });
    return true;
  }

  // ---------------- owner controls
  async revokeSession(id: string) { await this.store.db.run('UPDATE sessions SET revoked_at=? WHERE id=? AND revoked_at IS NULL', [now(), id]); }
  async revokeAllExcept(id: string) { await this.store.db.run('UPDATE sessions SET revoked_at=? WHERE id<>? AND revoked_at IS NULL', [now(), id]); }
  async revokePasskey(id: string) {
    if (!(await this.hasPassword()) && (await this.passkeys()).filter(k => k.id !== id).length === 0) throw new Error('this is your last passkey: set a password or add another device first, so you cannot lock yourself out');
    await this.store.update('passkeys', id, { revoked_at: now() });
    await this.store.db.run('UPDATE sessions SET revoked_at=? WHERE passkey_id=? AND revoked_at IS NULL', [now(), id]);
  }

  async overview(current: string | null, access: AccessResult) {
    const t = new Date().toISOString();
    const sessions = (await this.store.list<any>('sessions', 'revoked_at IS NULL AND expires_at>?', [t], 'last_seen DESC'))
      .map(s => ({ id: s.id, device: s.device, ip: s.ip, country: s.country, created_at: s.created_at, last_seen: s.last_seen, passkey_id: s.passkey_id, current: s.id === current }));
    const passkeys = (await this.store.list<any>('passkeys', '1=1', [], 'created_at DESC')).map(k => ({ id: k.id, name: k.name, created_at: k.created_at, last_used_at: k.last_used_at, revoked_at: k.revoked_at }));
    return {
      sessions, passkeys,
      password: await (async () => { const r = await this.passwordRow(); return { set: !!r, updated_at: r?.updated_at ?? null, min_length: PASSWORD_MIN, hashing: `PBKDF2-SHA256, ${PBKDF2_ITER} iterations, per-password salt` }; })(),
      login_history: await this.store.list<any>('login_events', '1=1', [], 'created_at DESC LIMIT 100'),
      recovery_codes_left: (await this.store.list<any>('recovery_codes', 'used_at IS NULL')).length,
      cloudflare_access: { configured: access.configured, email: access.email ? access.email.replace(/^(.).*(@.*)$/, '$1***$2') : null },
      policy: { session_max_days: SESSION_MAX_DAYS, session_idle_days: SESSION_IDLE_DAYS, failed_attempts_per_hour: FAILS_PER_HOUR },
    };
  }
}
