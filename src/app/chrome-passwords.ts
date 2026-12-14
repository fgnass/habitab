// Passwords saved in Google Chrome (macOS), for the autofill list of login
// fields (see autofill.ts). Habitab reads Chrome's databases ("Login Data"
// and "Login Data For Account" of every profile) itself, read-only: the
// usernames are plain text there. A password is encrypted with Chrome's key
// in the keychain; only the password helper (src/passwords) reads that key,
// after Touch ID, and turns the one password the user picked into text.
//
// Tests (only with HABITAB_TEST_CONTROL=1): HABITAB_CHROME_DIR names another
// Chrome folder, and HABITAB_FAKE_CHROME_KEY is its keychain password: no
// helper, no Touch ID. The helper refuses an app with the test control.
import { ChildProcess, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { getDomain } from 'tldts';
import { log } from '../shared/paths';

/** A saved login of a Chrome profile. */
export interface Login {
  /** Folder of the profile ("Default", "Profile 2") and its name in Chrome ("Work"). */
  profile: string;
  profileName: string;
  /** Chrome's signon_realm, e.g. "https://example.com/". */
  realm: string;
  username: string;
  /** The encrypted password (Chrome's password_value). */
  value: Uint8Array;
  /** Last use (or creation), in Chrome's time: µs since 1601. */
  lastUsed: number;
}

/** A login offered for a page; `site` is set when it is saved for another site (subdomain, port). */
export interface Offer { id: string; username: string; profile?: string; site?: string }

const LOOPBACK = (host: string) => host === 'localhost' || host.endsWith('.localhost') || host === '127.0.0.1' || host === '[::1]';

/**
 * How a login fits a page: 'exact' (same origin), 'other' (another subdomain
 * of the same site, or another port on this computer), or null. A password
 * saved for https never goes to a plain http page (except on this computer).
 */
export function matchLogin(realm: string, page: URL): 'exact' | 'other' | null {
  let saved: URL;
  try { saved = new URL(realm); } catch { return null; }
  if (saved.protocol !== 'http:' && saved.protocol !== 'https:') return null;
  if (page.protocol !== 'http:' && page.protocol !== 'https:') return null;
  if (saved.origin === page.origin) return 'exact';
  if (saved.protocol === 'https:' && page.protocol === 'http:' && !LOOPBACK(page.hostname)) return null;
  if (LOOPBACK(saved.hostname) && LOOPBACK(page.hostname)) return 'other';
  const site = getDomain(page.hostname, { allowPrivateDomains: true });
  return site && site === getDomain(saved.hostname, { allowPrivateDomains: true }) ? 'other' : null;
}

/**
 * The logins for a page: same origin first, then other sites, each by last
 * use. A login saved twice (both databases of a profile) counts once.
 */
export function loginsFor(logins: Login[], pageUrl: string): { login: Login; other: boolean }[] {
  let page: URL;
  try { page = new URL(pageUrl); } catch { return []; }
  const best = new Map<string, { login: Login; other: boolean }>();
  for (const login of logins) {
    const m = matchLogin(login.realm, page);
    if (!m) continue;
    const key = `${login.profile}\n${login.realm}\n${login.username}`;
    const had = best.get(key);
    if (!had || had.login.lastUsed < login.lastUsed) best.set(key, { login, other: m === 'other' });
  }
  return [...best.values()].sort((a, b) => Number(a.other) - Number(b.other) || b.login.lastUsed - a.login.lastUsed);
}

/** Chrome's encryption on macOS: AES-128-CBC, the key from the keychain password by PBKDF2. */
export function chromeKey(keychainPassword: string): Buffer {
  return crypto.pbkdf2Sync(keychainPassword, 'saltysalt', 1003, 16, 'sha1');
}
export function decryptValue(value: Uint8Array, key: Buffer): string {
  const b = Buffer.from(value);
  if (b.subarray(0, 3).toString() !== 'v10') throw new Error('unknown format');
  const d = crypto.createDecipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
  return Buffer.concat([d.update(b.subarray(3)), d.final()]).toString('utf8');
}
export function encryptValue(text: string, key: Buffer): Buffer {
  const c = crypto.createCipheriv('aes-128-cbc', key, Buffer.alloc(16, 0x20));
  return Buffer.concat([Buffer.from('v10'), c.update(text, 'utf8'), c.final()]);
}

const DATABASES = ['Login Data', 'Login Data For Account'];

export class ChromePasswords {
  readonly dir = (process.env.HABITAB_TEST_CONTROL === '1' && process.env.HABITAB_CHROME_DIR) || path.join(os.homedir(), 'Library', 'Application Support', 'Google', 'Chrome');
  private readonly helperPath = path.join(__dirname, 'passwords-helper');
  private readonly fakeKey = process.env.HABITAB_TEST_CONTROL === '1' && process.env.HABITAB_FAKE_CHROME_KEY ? chromeKey(process.env.HABITAB_FAKE_CHROME_KEY) : undefined;
  /** The logins of each database file, read again when the file changes. */
  private cache = new Map<string, { mtimeMs: number; logins: Login[] }>();
  /** The logins behind the ids of the last offers. */
  private offered = new Map<string, Login>();
  private proc?: ChildProcess;
  private buffer = '';
  private nextId = 1;
  private pending = new Map<number, (m: any) => void>();
  private unlocking?: Promise<{ ok: boolean; error?: string; message?: string }>;
  private unlocked = false;
  /** Tests: how often the user had to confirm. */
  unlocks = 0;

  /**
   * Chrome passwords can be offered here: a Chrome folder, and the helper in
   * the built app on macOS (under `electron .` it is not signed, and refuses),
   * or the tests' fake key.
   */
  get supported(): boolean {
    const real = process.platform === 'darwin' && !(process as { defaultApp?: boolean }).defaultApp && fs.existsSync(this.helperPath);
    return (!!this.fakeKey || real) && fs.existsSync(path.join(this.dir, 'Local State'));
  }

  /** The logins for a page, as offers with ids that are valid until the next call. */
  offers(pageUrl: string): Offer[] {
    if (!this.supported) return [];
    const { logins, profiles } = this.read();
    this.offered.clear();
    return loginsFor(logins, pageUrl).map(({ login, other }) => {
      const id = crypto.randomUUID();
      this.offered.set(id, login);
      let site: string | undefined;
      if (other) try { site = new URL(login.realm).host; } catch {}
      return { id, username: login.username, ...(profiles > 1 ? { profile: login.profileName } : {}), ...(site ? { site } : {}) };
    });
  }

  /**
   * The username and password of an offer. The first time after a start (or
   * after lock()), the user confirms with Touch ID. `error` "cancelled": the
   * user cancelled; other errors come with a message for the user.
   */
  async reveal(id: string): Promise<{ username: string; password: string } | { error: string; message?: string }> {
    const login = this.offered.get(id);
    if (!login) return { error: 'gone', message: 'This login is no longer offered' };
    if (this.fakeKey) {
      if (!this.unlocked) { this.unlocked = true; this.unlocks++; }
      try { return { username: login.username, password: decryptValue(login.value, this.fakeKey) }; } catch { return { error: 'format', message: 'Chrome saved this password in a format Habitab does not know' }; }
    }
    const u = await this.unlock();
    if (!u.ok) return { error: u.error ?? 'auth', message: u.message };
    const r = await this.request({ type: 'decrypt', value: Buffer.from(login.value).toString('base64') });
    if (typeof r.text === 'string') return { username: login.username, password: r.text };
    // The helper forgot the key (e.g. it was restarted): once more with Touch ID.
    if (r.error === 'locked') { this.unlocked = false; return this.reveal(id); }
    return { error: r.error ?? 'format', message: 'Chrome saved this password in a format Habitab does not know' };
  }

  /** Forgets the key: the next password needs Touch ID again (screen locked, Mac asleep). */
  lock(): void {
    if (!this.unlocked) return;
    this.unlocked = false;
    if (this.proc) this.send({ type: 'lock' });
    log('chrome passwords: locked');
  }

  dispose(): void { this.proc?.kill(); }

  private unlock(): Promise<{ ok: boolean; error?: string; message?: string }> {
    if (this.unlocked) return Promise.resolve({ ok: true });
    this.unlocking ??= this.request({ type: 'unlock', reason: 'fill in a password saved in Google Chrome' }).then(r => {
      this.unlocking = undefined;
      if (r.ok) { this.unlocked = true; this.unlocks++; log('chrome passwords: unlocked'); }
      else log(`chrome passwords: not unlocked (${r.error}: ${r.message ?? ''})`);
      return { ok: !!r.ok, error: r.error, message: r.message };
    });
    return this.unlocking;
  }

  // MARK: Chrome's databases

  /** The logins of all profiles (blocked sites and logins without a password left out), and how many profiles there are. */
  private read(): { logins: Login[]; profiles: number } {
    const profiles = this.profiles();
    const logins: Login[] = [];
    for (const [profile, profileName] of profiles) {
      for (const db of DATABASES) {
        const file = path.join(this.dir, profile, db);
        let mtimeMs: number;
        try { mtimeMs = fs.statSync(file).mtimeMs; } catch { this.cache.delete(file); continue; }
        let c = this.cache.get(file);
        if (!c || c.mtimeMs !== mtimeMs) {
          try { c = { mtimeMs, logins: readDatabase(file, profile, profileName) }; this.cache.set(file, c); }
          catch (e) { log(`chrome passwords: ${profile}/${db} not readable: ${(e as Error).message}`); }
        }
        if (c) logins.push(...c.logins.map(l => ({ ...l, profileName })));
      }
    }
    return { logins, profiles: profiles.length };
  }

  /** Profile folders and their names, from Chrome's "Local State". */
  private profiles(): [string, string][] {
    try {
      const cache = JSON.parse(fs.readFileSync(path.join(this.dir, 'Local State'), 'utf8'))?.profile?.info_cache ?? {};
      const list = Object.entries(cache).map(([dir, info]: [string, any]) => [dir, String(info?.name || dir)] as [string, string]);
      return list.filter(([dir]) => !dir.includes('/') && !dir.includes('..'));
    } catch { return []; }
  }

  // MARK: Helper

  private request(msg: object): Promise<any> {
    const p = this.process();
    if (!p) return Promise.resolve({ error: 'helper', message: 'The password helper is missing' });
    const id = this.nextId++;
    return new Promise(resolve => {
      this.pending.set(id, resolve);
      this.send({ ...msg, id });
    });
  }

  private send(msg: object): void { this.process()?.stdin!.write(JSON.stringify(msg) + '\n'); }

  private process(): ChildProcess | undefined {
    if (this.proc) return this.proc;
    if (process.platform !== 'darwin' || !fs.existsSync(this.helperPath)) return undefined;
    const p = spawn(this.helperPath, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = p;
    p.stdout!.setEncoding('utf8');
    p.stdout!.on('data', (chunk: string) => {
      this.buffer += chunk;
      let i: number;
      while ((i = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, i);
        this.buffer = this.buffer.slice(i + 1);
        let m: any;
        try { m = JSON.parse(line); } catch { continue; }
        const answer = this.pending.get(Number(m.id));
        if (answer) { this.pending.delete(Number(m.id)); answer(m); }
      }
    });
    p.stderr!.setEncoding('utf8');
    p.stderr!.on('data', (s: string) => log(`passwords helper: ${s.trim()}`));
    p.on('error', e => log(`passwords helper failed to start: ${e.message}`));
    p.on('exit', code => {
      if (this.proc === p) this.proc = undefined;
      this.buffer = '';
      this.unlocked = false;
      log(`passwords helper exited (${code})`);
      for (const [id, resolve] of this.pending) { this.pending.delete(id); resolve({ error: 'helper', message: 'The password helper stopped' }); }
    });
    return p;
  }
}

/**
 * Reads the logins of one database. "immutable": Chrome may have the file
 * open; SQLite then takes no lock and writes no journal next to it.
 */
function readDatabase(file: string, profile: string, profileName: string): Login[] {
  const db = new DatabaseSync(`file:${encodeURI(file).replace(/\?/g, '%3F').replace(/#/g, '%23')}?immutable=1`, { readOnly: true });
  try {
    // Chrome's times are microseconds since 1601, too large for a JavaScript
    // number: milliseconds are enough to sort by.
    const rows = db.prepare(`SELECT signon_realm, username_value, password_value,
      date_last_used / 1000 AS date_last_used, date_created / 1000 AS date_created FROM logins
      WHERE blacklisted_by_user = 0 AND scheme = 0 AND length(password_value) > 0`).all() as any[];
    return rows.map(r => ({
      profile, profileName,
      realm: String(r.signon_realm ?? ''),
      username: String(r.username_value ?? ''),
      value: r.password_value as Uint8Array,
      lastUsed: Math.max(Number(r.date_last_used) || 0, Number(r.date_created) || 0),
    }));
  } finally { db.close(); }
}
