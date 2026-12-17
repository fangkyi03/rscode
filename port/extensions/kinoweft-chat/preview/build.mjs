import { buildHost } from '../host-build.mjs'
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join, sep } from 'node:path'
import {
  writeFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
} from 'node:fs'
import { brand } from './brand.mjs'

const version = '2.1.348'
const fingerprint = '463e8b96085f01caeaf548f97a5f1b1d6236eb85e95b2d29c110f3077ca2b416'
// Include the lazy loaded scripts, CSS, and font files in the identity check.
function verify(dir) {
  const hash = createHash('sha256')
  const files = readdirSync(dir, { recursive: true })
    .map((f) => f.split(sep).join('/'))
    .sort()
  for (const f of files) {
    const path = join(dir, f),
      stat = lstatSync(path)
    if (stat.isDirectory()) continue
    if (!stat.isFile()) throw Error(`Unsupported Webview resource ${f}`)
    hash
      .update(f)
      .update('\0')
      .update(createHash('sha256').update(readFileSync(path)).digest())
  }
  if (hash.digest('hex') !== fingerprint)
    throw Error(`Webview 资源与已验证的 ${version} 版本不一致，已停止本地构建。`)
}
function source() {
  const installed = join(
    homedir(),
    '.kiro',
    'extensions',
    `anthropic.claude-code-${version}-${process.platform}-${process.arch}`,
    'webview',
  )
  const cached = join('.cache', 'kiro', version, 'webview')
  const dir = process.env.KINOWEFT_LOCAL_WEBVIEW || (existsSync(installed) ? installed : cached)
  if (!existsSync(dir))
    throw Error(`未找到 ${version} 的本地资源。请用 KINOWEFT_LOCAL_WEBVIEW 指向已安装插件的 webview 目录。`)
  return dir
}
export async function buildPreview() {
  const root = '.cache/local',
    dest = join(root, 'dist')
  mkdirSync(root, { recursive: true })
  const stage = mkdtempSync(join(root, 'build-')),
    dist = join(stage, 'dist')
  try {
    cpSync(source(), dist, { recursive: true })
    verify(dist)
    brand(dist)
    const css = join(dist, 'index.css')
    const styles = readFileSync(css, 'utf8').replaceAll('#d97757', '#6fe7ff').replaceAll('#c6613f', '#5b5ce2')
    const shared = ['webview/theme.css', 'preview/overrides.css', 'webview/panel.css', 'webview/external.css']
    writeFileSync(css, [styles, ...shared.map(file => readFileSync(file, 'utf8'))].join('\n'))
    await build({
      entryPoints: ['preview/bridge.js'],
      bundle: true,
      platform: 'browser',
      format: 'iife',
      jsx: 'automatic',
      jsxImportSource: 'preact',
      target: 'es2022',
      outfile: join(dist, 'bridge.js'),
    })
    await buildHost({
      entryPoints: ['src/extension.ts'],
      bundle: true,
      minifySyntax: true,
      platform: 'node',
      format: 'cjs',
      target: 'es2022',
      external: ['vscode'],
      define: { 'import.meta.dirname':'__dirname',KINOWEFT_CALLBACK_HTML: JSON.stringify(readFileSync('../../../native/crates/kinoweft_ai/src/callback.html','utf8')), KINOWEFT_LOCAL_PREVIEW: 'true', KINOWEFT_SERVICE: JSON.stringify('http://127.0.0.1:18994') },
      outfile: join(dist, 'extension.cjs'),
    })
    const backup = join(stage, 'previous')
    if (existsSync(dest)) renameSync(dest, backup)
    try {
      renameSync(dist, dest)
    } catch (error) {
      if (existsSync(backup)) renameSync(backup, dest)
      throw error
    }
    console.log(`KinoWeft 本地聊天页面 ${version} 已生成到 ${dest}`)
  } finally {
    rmSync(stage, { force: true, recursive: true })
  }
}
