// Autofill of login fields with passwords saved in Chrome (autofill.ts): a
// fake Chrome folder with two profiles, a login page, the user's input and
// the agent's. No helper, no Touch ID: the test key decrypts in the app.
//   npm run build && node tests/integration/autofill.mjs
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import readline from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { bridgeEnv, fakeClient } from './bridge-env.mjs';
import { McpClient, sleep, check } from './mcp-client.mjs';

const root = path.resolve(import.meta.dirname, '../..');
const require = createRequire(import.meta.url);
const electronBin = require('electron');
const { chromeKey, encryptValue } = require(path.join(root, 'dist/app/chrome-passwords.js'));
const tmp = fs.mkdtempSync(path.join(process.env.TEST_TMP ?? os.tmpdir(), 'hb-fill-'));

// --- the login page: username at (20, 20), password at (20, 70); input events are counted
const page = http.createServer((req, res) => {
  res.setHeader('content-type', 'text/html; charset=utf-8');
  res.end(`<!doctype html><title>Login</title><body style="margin:0">
    <form onsubmit="event.preventDefault(); window.submitted = (window.submitted || 0) + 1">
      <input id=u name=username autocomplete=username aria-label=Username style="position:absolute;left:20px;top:20px;width:200px;height:30px">
      <input id=p type=password aria-label=Password style="position:absolute;left:20px;top:70px;width:200px;height:30px">
      <button style="position:absolute;left:20px;top:120px">Sign in</button>
    </form>
    <input id=search aria-label=Search style="position:absolute;left:20px;top:170px;width:200px;height:30px">
    <form>
      <input id=otc name=otc type=tel aria-label=Code style="position:absolute;left:300px;top:20px;width:200px;height:30px">
      <input type=password name=passwd style="position:absolute;left:-9999px;top:70px;width:200px;height:30px">
    </form>
    <button type=button id=next onclick="document.querySelector('#u').focus()" style="position:absolute;left:300px;top:120px;width:80px;height:30px">Next</button>
    <script>window.inputs = []; addEventListener('input', e => inputs.push(e.target.id + '=' + e.target.value));</script>`);
});
await new Promise(r => page.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${page.address().port}`;

// --- a Chrome folder: two profiles, logins for the page, one for another port, one blocked
const chromeDir = path.join(tmp, 'chrome');
const key = chromeKey('test-key');
fs.mkdirSync(chromeDir, { recursive: true });
fs.writeFileSync(path.join(chromeDir, 'Local State'), JSON.stringify({ profile: { info_cache: { Default: { name: 'Private' }, 'Profile 2': { name: 'Work' } } } }));
const database = (profile, rows) => {
  fs.mkdirSync(path.join(chromeDir, profile), { recursive: true });
  const d = new DatabaseSync(path.join(chromeDir, profile, 'Login Data'));
  d.exec('CREATE TABLE logins (signon_realm TEXT, username_value TEXT, password_value BLOB, date_last_used INTEGER, date_created INTEGER, blacklisted_by_user INTEGER, scheme INTEGER)');
  // Times at Chrome's real size: microseconds since 1601, beyond 2^53.
  for (const [realm, user, pw, used, blocked = 0] of rows) d.prepare('INSERT INTO logins VALUES (?, ?, ?, ?, ?, ?, 0)').run(realm, user, encryptValue(pw, key), 13351423549320672n + BigInt(used) * 1000000n, 13351423549320672n, blocked);
  d.close();
};
database('Default', [[`${base}/`, 'alice', 'pw-alice', 300], [`${base}/`, 'bob', 'pw-bob', 200], ['http://localhost:1/', 'dev', 'pw-dev', 900], [`${base}/`, 'blocked', 'x', 999, 1]]);
database('Profile 2', [[`${base}/`, 'carol', 'pw-carol', 100]]);

const env = bridgeEnv(tmp, {
  ...(process.env.HABITAB_TEST_VISIBLE ? { HABITAB_TEST_VISIBLE: process.env.HABITAB_TEST_VISIBLE } : {}),
  HABITAB_CHROME_DIR: chromeDir,
  HABITAB_FAKE_CHROME_KEY: 'test-key',
});
let events = [];
const app = spawn(electronBin, [root], { env: { ...process.env, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
readline.createInterface({ input: app.stdout }).on('line', l => { try { events.push(JSON.parse(l)); } catch {} });
app.stderr.on('data', () => {});
const waitFor = async (pred, ms = 30000) => { const end = Date.now() + ms; while (Date.now() < end) { const e = events.find(pred); if (e) return e; await sleep(100); } return null; };
const control = async line => { const n = events.length; app.stdin.write(line + '\n'); const end = Date.now() + 5000; while (Date.now() < end) { const e = events.slice(n).find(x => x.ack === line || x.state || x.autofill); if (e) return e; await sleep(50); } };
const state = async () => (await control('state'))?.state;
const list = async () => (await control('autofill'))?.autofill;
/** The list as it is after `ms`: open or closed. */
const listAfter = async (ms = 600) => { await sleep(ms); return list(); };

check(!!(await waitFor(e => e.ready)), 'app starts');
const proj = path.join(tmp, 'shop');
fs.mkdirSync(path.join(proj, '.git'), { recursive: true });
const agent = new McpClient(fakeClient(env, 'claude'), [], { env, cwd: proj, detached: true });
await agent.initialize();
const pageId = +((await agent.tool('list_pages')).text.match(/^(\d+):.*\[selected\]/m)?.[1] ?? 1);
await agent.tool('navigate_page', { pageId, url: `${base}/login` });
let s;
for (let i = 0; i < 50 && !s; i++) { s = (await state()).sessions.find(x => x.projectPath?.endsWith('shop')); if (!s) await sleep(200); }
await control(`select ${s.id}`);
/** The agent runs a script in the page: its result. */
const inPage = async fn => { const t = (await agent.tool('evaluate_script', { pageId, function: fn })).text; const m = t.match(/```json\n([\s\S]*?)\n```/); return m ? JSON.parse(m[1]) : t; };
const values = () => inPage('() => document.querySelector("#u").value + "|" + document.querySelector("#p").value');
const reset = () => inPage('() => { for (const el of document.querySelectorAll("input")) el.value = ""; document.activeElement?.blur(); inputs.length = 0; return 1 }');

// The agent's focus and click open no list.
await inPage('() => { document.querySelector("#u").focus(); return 1 }');
check(!(await listAfter()).open, "a script's focus() opens no list");
await reset();
const snap = (await agent.tool('take_snapshot', { pageId })).text;
const uid = snap.match(/uid=(\S+) textbox "Username"/)?.[1];
const clicked = await agent.tool('click', { pageId, uid });
check(uid && !clicked.isError && !(await listAfter()).open, "the agent's click in a login field opens no list", clicked.text.slice(0, 80));
await reset();

// The user's click: the logins of the page, newest first; the other port last, under its own heading; profile names.
await control(`userclick ${s.id} 40 35`);
let l = await listAfter(400);
check(l.open && l.offers.map(o => o.username).join() === 'alice,bob,carol,dev', "the user's click opens the list: this site's logins by last use, then other sites", JSON.stringify(l.offers));
check(l.offers[0].profile === 'Private' && l.offers[2].profile === 'Work' && l.offers[3].site === 'localhost:1' && !l.offers[0].site, 'the list names the profile, and the site of a login saved for another site', JSON.stringify(l.offers));
check(!l.offers.some(o => o.username === 'blocked'), 'sites the user blocked in Chrome are left out');
check(l.bounds && l.bounds.height > 100, 'the list lies below the field', JSON.stringify(l.bounds));
const pages = (await agent.tool('list_pages')).text;
check(!/autofill|habitab/i.test(pages), "the list is not one of the agent's pages", pages.replace(/\n/g, ' | ').slice(0, 200));

// Keys: ↓ ↓ chooses bob, ↵ fills both fields like typing.
await control(`userpress ${s.id} Down`);
await control(`userpress ${s.id} Down`);
check((await list()).selected === 1, '↓ chooses a login');
await control(`userpress ${s.id} Enter`);
await sleep(500);
check((await values()) === 'bob|pw-bob', '↵ fills username and password', await values());
check((await inPage('() => inputs.join()')) === 'u=bob,p=pw-bob' && (await inPage('() => window.submitted ?? 0')) === 0, 'the page gets input events, and the form is not sent', await inPage('() => inputs.join()'));
check(!(await list()).open && (await list()).unlocks === 1, 'the list closes; the user confirmed once');
check(!(await listAfter()).open, 'the field getting the focus back does not open the list again');
await reset();

// A click right after the list opened does not count; a later one fills. From the password field, the username field before it gets the username.
await control(`userclick ${s.id} 40 85`);
await sleep(150);
const rows = (await list()).rows;
await control(`usermouse autofill down 20 ${rows[2]}`);
await sleep(300);
check((await values()) === '|' && (await list()).open, 'a click in the first moment after the list opened does not fill', await values());
await sleep(400);
await control(`usermouse autofill down 20 ${rows[2]}`);
await sleep(500);
check((await values()) === 'carol|pw-carol', 'a click in the list fills, also from the password field', await values());
check((await list()).unlocks === 1, 'no second confirmation until the screen is locked');
await reset();

// What the user types into the username field filters the list (by the start of the username).
await control(`userclick ${s.id} 40 35`);
await sleep(400);
await inPage('() => { const u = document.querySelector("#u"); u.value = "C"; u.dispatchEvent(new Event("input", { bubbles: true })); return 1 }');
await sleep(300);
l = await list();
check(l.open && l.offers.map(o => o.username).join() === 'carol', 'typing in the username field filters the list', JSON.stringify(l.offers));
await control(`usermouse autofill down 20 ${l.rows[0]}`);
await sleep(500);
check((await values()) === 'carol|pw-carol', 'a click on the row the list shows now fills that login', await values());
await reset();

// The agent's keys never choose or fill.
await control(`userclick ${s.id} 40 35`);
await sleep(400);
await control(`userpress ${s.id} Down`);
const pressed = await agent.tool('press_key', { pageId, key: 'Enter' });
await sleep(500);
check(!pressed.isError && (await values()) === '|', "the agent's ↵ does not fill the chosen login", (await values()) + ' ' + pressed.text.slice(0, 60));
await reset();

// Esc closes; ↓ in the field opens it again. A field that is no login field opens nothing.
await control(`userclick ${s.id} 40 35`);
await sleep(400);
await control(`userpress ${s.id} Escape`);
check(!(await listAfter(200)).open, 'Esc closes the list');
await control(`userpress ${s.id} Down`);
check((await listAfter(200)).open, '↓ in the field opens it again');
await control(`userclick ${s.id} 40 185`);
check(!(await listAfter()).open, 'a field that is no login field opens no list');

// The Tab key from the username field opens the list in the password field.
await control(`userclick ${s.id} 40 35`);
await sleep(400);
await control(`userpress ${s.id} Escape`);
await control(`userpress ${s.id} Tab`);
l = await listAfter(400);
check(l.open && (await inPage('() => document.activeElement.id')) === 'p', 'the Tab key into a login field opens the list', JSON.stringify({ open: l.open }));
await control(`userpress ${s.id} Escape`);
await reset();

// The user's click on a button, then the page sets the focus to the field itself (its next step): no list.
await control(`userclick ${s.id} 340 135`);
check(!(await listAfter()).open && (await inPage('() => document.activeElement.id')) === 'u', "a focus the page sets after the user's click opens no list");
await reset();

// A field for a one-time code, with a password field moved off the page after it: no login field.
await control(`userclick ${s.id} 320 35`);
check(!(await listAfter()).open && (await inPage('() => document.activeElement.id')) === 'otc', 'a field for a one-time code opens no list');
await reset();

// A new page closes the list.
await control(`userclick ${s.id} 40 35`);
await sleep(400);
await agent.tool('navigate_page', { pageId, url: `${base}/login?again` });
check(!(await listAfter(300)).open, 'a new page closes the list');

// Habitab's own DevTools port, past the agent's proxy (any local program can connect to it):
// its clicks do not count as the user's (the real pointer is elsewhere), and the list view has no way to pick.
{
  const { WebSocket } = require('ws');
  const ws = new WebSocket((await waitFor(e => e.ready)).upstream);
  await new Promise(r => ws.once('open', r));
  let nid = 1;
  const waiting = new Map();
  ws.on('message', d => { const m = JSON.parse(d); waiting.get(m.id)?.(m); waiting.delete(m.id); });
  const cdp = (method, params = {}, sessionId) => new Promise(r => { const id = nid++; waiting.set(id, r); ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })); });
  const targets = (await cdp('Target.getTargets')).result.targetInfos;
  const attach = async t => (await cdp('Target.attachToTarget', { targetId: t.targetId, flatten: true })).result.sessionId;
  const pageSession = await attach(targets.find(t => t.url.includes('/login')));
  const listSession = await attach(targets.find(t => t.url.endsWith('/autofill.html')));
  const click = async (session, x, y) => { for (const type of ['mousePressed', 'mouseReleased']) await cdp('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }, session); };
  await reset();
  await click(pageSession, 40, 35);
  check(!(await listAfter()).open, 'a click through the DevTools port opens no list');
  await cdp('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 }, pageSession);
  check(!(await listAfter(300)).open, 'a key through the DevTools port opens no list');
  await control(`userclick ${s.id} 40 35`);
  await sleep(700);
  const rows2 = (await list()).rows;
  await click(listSession, 20, rows2[0]);
  await sleep(500);
  check((await list()).open && (await values()) === '|', 'a click through the DevTools port in the list does not fill', await values());
  for (const key of ['ArrowDown', 'Enter']) for (const type of ['rawKeyDown', 'keyUp']) await cdp('Input.dispatchKeyEvent', { type, key, code: key, windowsVirtualKeyCode: key === 'Enter' ? 13 : 40 }, pageSession);
  await sleep(500);
  check((await values()) === '|', 'keys through the DevTools port do not fill', await values());
  const api = (await cdp('Runtime.evaluate', { expression: 'Object.keys(window.habitab).filter(k => /autofill/i.test(k)).join()' }, listSession)).result?.result?.value;
  check(api === 'onAutofill', 'the list view can only show, not pick', api);
  ws.close();
  await control(`userpress ${s.id} Escape`);
}

const errors = (await state()).errors;
check(!errors.length, 'no errors reported during the test', errors.join('; '));
await agent.close();
app.kill();
page.close();
await new Promise(r => (app.exitCode !== null ? r() : app.once('exit', r)));
if (process.env.HABITAB_KEEP_TMP) console.log(`kept ${tmp}`); else fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
