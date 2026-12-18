// Build one platform-neutral VSIX. The native KinoWeft CLI is downloaded by
// the extension on first activation for the host platform.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { extensionArtifact, extensionVersion } from './kinoweft-release.mjs';

const [version, destination] = process.argv.slice(2);
if (!version || !destination) throw Error('Usage: package-vsix <desktop-version> <destination>');
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const chat = join(root, 'port/extensions/kinoweft-chat');
const out = resolve(destination);
const scratch = mkdtempSync(join(tmpdir(), 'kinoweft-vsix-'));
try {
  const stage = join(scratch, 'extension');
  mkdirSync(stage, { recursive: true });
  const pkg = JSON.parse(readFileSync(join(chat, 'package.json'), 'utf8'));
  pkg.version = extensionVersion(version);
  pkg.kinoweftRelease = version;
  delete pkg.scripts;
  delete pkg.devDependencies;
  delete pkg.overrides;
  writeFileSync(join(stage, 'package.json'), JSON.stringify(pkg, null, 2));
  for (const path of [
    'media',
    'LICENSE.txt',
    'README.md',
    'dist/extension.cjs',
    'dist/chat.js',
    'dist/chat.css',
    'dist/icon.png',
    'dist/mermaid.js',
    'dist/ThirdPartyNotices.txt',
  ]) {
    cpSync(join(chat, path), join(stage, path), { recursive: true });
  }
  const bundleIdx = process.argv.indexOf('--bundle-obscura');
  if (bundleIdx !== -1 && process.argv[bundleIdx + 1]) {
    const targetPlatform = process.argv[bundleIdx + 1];
    const srcBin = join(chat, 'bin', targetPlatform);
    const dstBin = join(stage, 'bin', targetPlatform);
    mkdirSync(dstBin, { recursive: true });
    for (const file of ['obscura', 'obscura-worker', 'obscura.exe', 'obscura-worker.exe']) {
      try { cpSync(join(srcBin, file), join(dstBin, file)); } catch {}
    }
  }
  const host = readFileSync(join(stage, 'dist/extension.cjs'), 'utf8');
  if (!host.includes('https://ide.kinocanvas.com') || host.includes('http://127.0.0.1:18994') || host.includes('data-entry=')) {
    throw Error('Production Webview required');
  }
  mkdirSync(out, { recursive: true });
  execFileSync(
    'node',
    [
      join(chat, 'node_modules/@vscode/vsce/vsce'),
      'package',
      '--no-dependencies',
      '--out',
      join(out, extensionArtifact(version)),
      ...(version.endsWith('-insider') ? ['--pre-release'] : []),
    ],
    { cwd: stage, stdio: 'inherit' },
  );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
