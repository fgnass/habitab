// Compiles the Swift helpers (macOS only, needs the Xcode command line tools):
//   speech-helper     dictation and the Web Speech API (Apple's Speech framework)
//   passwords-helper  passwords saved in Google Chrome (Touch ID, keychain)
// Without the tools the app runs without them: no dictation, the Web Speech
// API stays as Electron has it, and no passwords from Chrome.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
const root = path.resolve(import.meta.dirname, '..');
if (process.platform !== 'darwin') process.exit(0);
const helpers = [
  { src: 'src/speech/speech-helper.swift', out: 'dist/app/speech-helper', frameworks: ['Speech', 'AVFoundation'], without: 'dictation is off' },
  { src: 'src/passwords/passwords-helper.swift', out: 'dist/app/passwords-helper', frameworks: ['Security', 'LocalAuthentication'], without: 'no passwords from Chrome' },
];
let swiftc, sdk;
for (const h of helpers) {
  const src = path.join(root, h.src), out = path.join(root, h.out);
  if (fs.existsSync(out) && fs.statSync(out).mtimeMs >= fs.statSync(src).mtimeMs) continue;
  swiftc ??= spawnSync('xcrun', ['-f', 'swiftc'], { encoding: 'utf8' });
  if (swiftc.status !== 0) { console.warn(`${path.basename(h.out)}: swiftc not found (xcode-select --install); ${h.without}`); continue; }
  sdk ??= execFileSync('xcrun', ['--sdk', 'macosx', '--show-sdk-path'], { encoding: 'utf8' }).trim();
  fs.mkdirSync(path.dirname(out), { recursive: true });
  execFileSync(swiftc.stdout.trim(), ['-O', '-sdk', sdk, '-target', `${process.arch === 'arm64' ? 'arm64' : 'x86_64'}-apple-macos13.0`, ...h.frameworks.flatMap(f => ['-framework', f]), '-o', out, src], { stdio: 'inherit' });
  console.log(`built ${path.relative(root, out)}`);
}
