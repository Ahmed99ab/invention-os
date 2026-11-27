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
export type MachineScope = 'runner' | 'ci';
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

/** Machine tokens: HMAC-SHA256(ADMIN_TOKEN, label). Derivable by the owner's CI, useless outside their scope. */
export async function scopedToken(admin: string, scope: MachineScope) {
  const key = await crypto.subtle.importKey('raw', enc.encode(admin), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return hex(await crypto.subtle.sign('HMAC', key, enc.encode(scope === 'runner' ? 'evolution-runner' : 'ci-runner')));
}

/** What each machine scope may call. Everything else, including all security and policy routes, is owner-only. */
export const MACHINE_ROUTES: Record<MachineScope, { get: RegExp[]; post: RegExp[] }> = {
  runner: {
    get: [/^\/api\/(state|evolution|strategies)$/],
    post: [/^\/api\/evolution\/(radar|proposals|evals|run|rollback)$/, /^\/api\/evolution\/proposals\/[\w-]+\/adopt$/, /^\/api\/strategies(\/[\w-]+\/benchmark)?$/],
  },
  ci: {
    get: [/^\/api\/(state|evolution|experiments\/ready|projects|lab\/queue|ticker)$/],
    // Can create projects and missions and import material (used to seed real work), never archive, delete or change limits.
    post: [/^\/api\/missions$/, /^\/api\/tick$/, /^\/api\/experiments\/[\w-]+\/result$/, /^\/api\/lab\/runs\/[\w-]+\/report$/, /^\/api\/projects$/, /^\/api\/projects\/[\w-]+\/documents$/],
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
      for (const scope of ['runner', 'ci'] as const) if (safeEq(bearer, await scopedToken(this.env.ADMIN_TOKEN, scope))) return { kind: 'machine', scope };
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
    else if (!keys.length && body.admin_token && safeEq(body.admin_token, this.env.ADMIN_TOKEN)) mode = 'bootstrap';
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
    if ((await this.passkeys()).filter(k => k.id !== id).length === 0) throw new Error('this is your last passkey: add another device first, so you cannot lock yourself out');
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
      login_history: await this.store.list<any>('login_events', '1=1', [], 'created_at DESC LIMIT 100'),
      recovery_codes_left: (await this.store.list<any>('recovery_codes', 'used_at IS NULL')).length,
      cloudflare_access: { configured: access.configured, email: access.email ? access.email.replace(/^(.).*(@.*)$/, '$1***$2') : null },
      policy: { session_max_days: SESSION_MAX_DAYS, session_idle_days: SESSION_IDLE_DAYS, failed_attempts_per_hour: FAILS_PER_HOUR },
    };
  }
}
