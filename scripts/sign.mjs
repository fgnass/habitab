// Signs the built app bundle (release/mac or release/mac-arm64).
//
// With a code signing certificate of Apple's (Apple Development or Developer
// ID; HABITAB_SIGN_IDENTITY names one, else the first one in the keychain):
// every piece from the inside out, with the hardened runtime. macOS then
// keeps its permissions (microphone, keychain) across updates, no other
// process can inject code, and the password helper trusts the app (it checks
// that the app is signed by its own team and unchanged).
//
// Without one: an ad-hoc signature as before; passwords from Chrome are off.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const root = path.resolve(import.meta.dirname, '..');
const release = path.join(root, 'release');
const app = fs.readdirSync(release).map(d => path.join(release, d, 'Habitab.app')).find(p => fs.existsSync(p));
if (!app) throw new Error('release/*/Habitab.app not found');

function findIdentity() {
  if (process.env.HABITAB_SIGN_IDENTITY) return process.env.HABITAB_SIGN_IDENTITY;
  let out = '';
  try { out = execFileSync('security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8' }); } catch { return undefined; }
  // The hash, not the name: two certificates may have the same name.
  return out.match(/^\s*\d+\) ([0-9A-F]{40}) "(Apple Development|Developer ID Application): /m)?.[1];
}

const identity = findIdentity();
if (!identity) {
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
  console.log(`signed ${app} (ad-hoc: no Apple Development certificate; passwords from Chrome are off)`);
  process.exit(0);
}

const entitlements = path.join(root, 'build/entitlements.mac.plist');
const helpers = {
  'speech-helper': { id: 'dev.habitab.speech-helper', entitlements: path.join(root, 'build/entitlements.speech.plist') },
  'passwords-helper': { id: 'dev.habitab.passwords-helper' },
};
const sign = (target, opts = {}) => execFileSync('codesign', [
  '--force', '--timestamp=none', '--options', 'runtime', '--sign', identity,
  ...(opts.id ? ['--identifier', opts.id] : []),
  ...(opts.entitlements ? ['--entitlements', opts.entitlements] : []),
  target,
], { stdio: 'pipe' });

const isMachO = file => {
  const fd = fs.openSync(file, 'r');
  const b = Buffer.alloc(4);
  try { fs.readSync(fd, b, 0, 4, 0); } finally { fs.closeSync(fd); }
  return ['cffaedfe', 'cefaedfe', 'cafebabe', 'feedfacf', 'feedface'].includes(b.toString('hex'));
};
// Mach-O files and bundles, without following links (Versions/Current).
const files = [], bundles = [];
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) { walk(p); if (/\.(app|framework)$/.test(e.name)) bundles.push(p); }
    else if (e.isFile() && isMachO(p)) files.push(p);
  }
})(path.join(app, 'Contents'));
// The main binary of a bundle is signed with its bundle.
const mainBinary = p => /\.app\/Contents\/MacOS\/[^/]+$/.test(p) || /\.framework\/Versions\/[^/]+\/[^/]+$/.test(p);
const depth = p => p.split(path.sep).length;
for (const f of files.filter(f => !mainBinary(f)).sort((a, b) => depth(b) - depth(a))) sign(f, helpers[path.basename(f)] ?? {});
for (const b of bundles.sort((a, b) => depth(b) - depth(a))) sign(b, b.endsWith('.app') ? { entitlements } : {});
sign(app, { entitlements });
execFileSync('codesign', ['--verify', '--deep', '--strict', app], { stdio: 'inherit' });
console.log(`signed ${app} (${identity}, hardened runtime)`);
