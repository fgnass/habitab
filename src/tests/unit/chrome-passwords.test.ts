import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ChromePasswords, chromeKey, decryptValue, encryptValue, Login, loginsFor, matchLogin } from '../../app/chrome-passwords';

const page = (url: string) => new URL(url);

test('logins of the same origin fit exactly; other subdomains and ports are other sites', () => {
  assert.equal(matchLogin('https://app.example.com/', page('https://app.example.com/login')), 'exact');
  assert.equal(matchLogin('https://www.example.com/', page('https://app.example.com/login')), 'other');
  assert.equal(matchLogin('https://example.org/', page('https://app.example.com/login')), null);
  // Sites under a public suffix (github.io) are not the same site.
  assert.equal(matchLogin('https://alice.github.io/', page('https://bob.github.io/')), null);
  // On this computer every port is another site, not the same one.
  assert.equal(matchLogin('http://localhost:3000/', page('http://localhost:3000/login')), 'exact');
  assert.equal(matchLogin('http://localhost:3000/', page('http://localhost:5173/')), 'other');
  assert.equal(matchLogin('http://127.0.0.1:3000/', page('http://localhost:5173/')), 'other');
  // Other IP addresses only by origin.
  assert.equal(matchLogin('http://192.168.1.5:80/', page('http://192.168.1.6/')), null);
});

test('a password saved for https never goes to a plain http page (except on this computer)', () => {
  assert.equal(matchLogin('https://example.com/', page('http://example.com/')), null);
  assert.equal(matchLogin('https://www.example.com/', page('http://app.example.com/')), null);
  assert.equal(matchLogin('http://example.com/', page('https://example.com/')), 'other');
  assert.equal(matchLogin('https://localhost:8443/', page('http://localhost:3000/')), 'other');
});

test('only web logins: no Android apps, no federated logins, no other page schemes', () => {
  assert.equal(matchLogin('android://hash@com.example/', page('https://example.com/')), null);
  assert.equal(matchLogin('federation://example.com/accounts.google.com', page('https://example.com/')), null);
  assert.equal(matchLogin('https://example.com/', page('file:///tmp/x.html')), null);
  assert.equal(matchLogin('not a url', page('https://example.com/')), null);
});

test('order: same origin first, then by last use; a login saved twice counts once', () => {
  const l = (realm: string, username: string, lastUsed: number, profile = 'Default'): Login => ({ profile, profileName: profile, realm, username, value: new Uint8Array(), lastUsed });
  const r = loginsFor([
    l('https://www.example.com/', 'other-site', 900),
    l('https://app.example.com/', 'old', 100),
    l('https://app.example.com/', 'new', 500),
    l('https://app.example.com/', 'new', 300),
    l('https://app.example.com/', 'new', 50, 'Profile 2'),
  ], 'https://app.example.com/login');
  assert.deepEqual(r.map(x => `${x.login.username}@${x.login.profile}:${x.login.lastUsed}${x.other ? ' other' : ''}`),
    ['new@Default:500', 'old@Default:100', 'new@Profile 2:50', 'other-site@Default:900 other']);
});

test("Chrome's encryption: decrypts what it encrypts, refuses unknown formats", () => {
  const key = chromeKey('secret');
  assert.equal(decryptValue(encryptValue('pässwört 🔑', key), key), 'pässwört 🔑');
  assert.throws(() => decryptValue(Buffer.from('v20abcdefghijklmnop'), key));
  assert.throws(() => decryptValue(encryptValue('x', key), chromeKey('wrong')));
});

test('the password helper decrypts like Chrome', { skip: !fs.existsSync(path.join(__dirname, '../../app/passwords-helper')) }, () => {
  const key = chromeKey('helper-test');
  const values = ['hello', 'pässwört 🔑', 'a'.repeat(100)];
  const out = execFileSync(path.join(__dirname, '../../app/passwords-helper'), ['--decrypt-with', 'helper-test'], { input: values.map(v => encryptValue(v, key).toString('base64')).join('\n') + '\n', encoding: 'utf8' });
  assert.deepEqual(out.trimEnd().split('\n'), values);
});

test('reads the logins of all profiles from a Chrome folder, without blocked sites', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-chrome-'));
  const key = chromeKey('fake');
  const CHROME_TIME = 13351423549320672n;
  fs.writeFileSync(path.join(dir, 'Local State'), JSON.stringify({ profile: { info_cache: { Default: { name: 'Private' }, 'Profile 2': { name: 'Work' } } } }));
  const db = (profile: string, file: string, rows: [string, string, string | null, number][]) => {
    fs.mkdirSync(path.join(dir, profile), { recursive: true });
    const d = new DatabaseSync(path.join(dir, profile, file));
    d.exec('CREATE TABLE logins (signon_realm TEXT, username_value TEXT, password_value BLOB, date_last_used INTEGER, date_created INTEGER, blacklisted_by_user INTEGER, scheme INTEGER)');
    // Times at Chrome's real size: microseconds since 1601, beyond 2^53.
    const ins = d.prepare('INSERT INTO logins VALUES (?, ?, ?, ?, ?, ?, 0)');
    for (const [realm, user, pw, used] of rows) ins.run(realm, user, pw === null ? Buffer.alloc(0) : encryptValue(pw, key), CHROME_TIME + BigInt(used) * 1000000n, CHROME_TIME, pw === null ? 1 : 0);
    d.close();
  };
  db('Default', 'Login Data', [['https://shop.test/', 'me@private', 'p1', 10], ['https://shop.test/', '', null, 0]]);
  db('Profile 2', 'Login Data For Account', [['https://shop.test/', 'me@work', 'p2', 20], ['https://admin.shop.test/', 'admin', 'p3', 30]]);
  const env = { ...process.env };
  Object.assign(process.env, { HABITAB_CHROME_DIR: dir, HABITAB_TEST_CONTROL: '1', HABITAB_FAKE_CHROME_KEY: 'fake' });
  try {
    const p = new ChromePasswords();
    assert.ok(p.supported);
    const offers = p.offers('https://shop.test/login');
    assert.deepEqual(offers.map(o => ({ username: o.username, profile: o.profile, site: o.site })), [
      { username: 'me@work', profile: 'Work', site: undefined },
      { username: 'me@private', profile: 'Private', site: undefined },
      { username: 'admin', profile: 'Work', site: 'admin.shop.test' },
    ]);
    assert.deepEqual(await p.reveal(offers[1].id), { username: 'me@private', password: 'p1' });
    assert.equal(p.unlocks, 1);
    await p.reveal(offers[0].id);
    assert.equal(p.unlocks, 1, 'one confirmation until locked');
    p.lock();
    await p.reveal(offers[0].id);
    assert.equal(p.unlocks, 2, 'locked: confirm again');
    // Ids are valid until the next offers.
    p.offers('https://shop.test/');
    assert.equal(((await p.reveal(offers[0].id)) as { error: string }).error, 'gone');
  } finally {
    process.env = env;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
