// Package one platform-specific CLI archive. The VSIX is built once by
// package-vsix.ts and downloads this archive after installation.
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { dirname } from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { crateNotices } from './app-files.ts';
import { cliArtifact } from './kinoweft-release.mjs';

const [version, target, binary, destination] = process.argv.slice(2);
const archive = cliArtifact(version, target);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const out = resolve(destination);
const windows = target.startsWith('win32-');
const exe = windows ? 'kinoweft-cli.exe' : 'kinoweft-cli';
const bytes = readFileSync(binary);
if (!bytes.includes(Buffer.from('https://ide.kinocanvas.com')) || bytes.includes(Buffer.from('http://127.0.0.1:18994'))) throw Error('Production CLI required');
if (target === `${process.platform}-${process.arch}`) {
  const info = execFileSync(resolve(binary), ['--version'], { encoding:'utf8' });
  if (!info.includes(`kinoweft-cli ${version} · KW1 · stdio/1`)) throw Error('CLI release does not match the product');
} else if (!target.startsWith('darwin-') || process.platform !== 'darwin') throw Error('Only macOS cross builds are supported');
if (target.startsWith('darwin-')) execFileSync('lipo', [binary, '-verify_arch', target.endsWith('arm64') ? 'arm64' : 'x86_64']);
const scratch = mkdtempSync(join(tmpdir(), 'kinoweft-package-'));
try {
  const cli = join(scratch, 'cli');
  mkdirSync(out, { recursive:true });
  mkdirSync(cli);
  const triple = (target.endsWith('arm64') ? 'aarch64' : 'x86_64') + (windows ? '-pc-windows-msvc' : target.startsWith('darwin-') ? '-apple-darwin' : '-unknown-linux-gnu');
  const notices = await crateNotices('kinoweft_ai', triple);
  writeFileSync(join(cli,'ThirdPartyNotices.txt'),notices);
  for (const name of ['LICENSE.txt','NOTICE.txt']) copyFileSync(join(root,name),join(cli,name));
  copyFileSync(binary,join(cli,exe));
  if (!windows) chmodSync(join(cli,exe),0o755);
  writeFileSync(join(cli,'README.txt'),`KinoWeft CLI ${version} · ${target}\n\n${windows?'PowerShell':'Terminal'}\n${windows?'.\\':'./'}${exe} login\n${windows?'.\\':'./'}${exe} chat\n${windows?'.\\':'./'}${exe} --help\n`);
  execFileSync(windows ? join(process.env.SystemRoot!, 'System32/tar.exe') : 'tar', [windows?'-acf':'-czf',join(out,archive),exe,'README.txt','LICENSE.txt','NOTICE.txt','ThirdPartyNotices.txt'],{cwd:cli,env:{...process.env,COPYFILE_DISABLE:'1'}});
} finally { rmSync(scratch,{recursive:true,force:true}); }
