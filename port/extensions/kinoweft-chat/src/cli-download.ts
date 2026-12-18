import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { access, chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { constants, createReadStream } from 'node:fs'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'
import { endpoint } from './auth.ts'
import { check, isData } from './types.ts'

type CliRelease = { platform: string; version: string; url: string; sha256: string; archive?: string }
type PublicCatalog = { cli_downloads?: CliRelease[]; vscode_cli_downloads?: CliRelease[] }

const executable = process.platform === 'win32' ? 'kw.exe' : 'kw'
const platform = `${process.platform}-${process.arch}`

function validRelease(value: unknown): value is CliRelease {
  if (!isData(value)) return false
  let url: URL
  try { url = new URL(String(value.url)) } catch { return false }
  return value.platform === platform &&
    typeof value.version === 'string' && /^[\w.-]{1,48}$/.test(value.version) &&
    url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash &&
    typeof value.sha256 === 'string' &&
    /^[a-f0-9]{64}$/i.test(value.sha256) &&
    (value.archive === undefined || value.archive === 'zip' || value.archive === 'tar.gz')
}

async function sha256(file: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(file)) hash.update(chunk)
  return hash.digest('hex')
}

async function findExecutable(root: string): Promise<string> {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (entry.isFile() && entry.name === executable) return path
    if (entry.isDirectory()) {
      try { return await findExecutable(path) } catch {}
    }
  }
  throw new Error('CLI 压缩包内容无效')
}

async function extract(archive: string, target: string, format: string | undefined) {
  await mkdir(target, { recursive: true })
  if (format === 'zip' || archive.toLowerCase().endsWith('.zip')) {
    execFileSync(process.platform === 'win32' ? 'tar.exe' : 'unzip', process.platform === 'win32'
      ? ['-xf', archive, '-C', target]
      : ['-q', archive, '-d', target], { stdio: 'ignore', windowsHide: true })
  } else {
    execFileSync('tar', ['-xzf', archive, '-C', target], { stdio: 'ignore', windowsHide: true })
  }
}

/**
 * Download the CLI selected by the public release catalog. The downloaded
 * executable is kept under globalStorage and is replaced atomically when a
 * newer release is published.
 */
export async function ensureCli(origin: string, storage: string): Promise<string> {
  const base = join(storage, 'cli', platform)
  const binary = join(base, executable)
  const marker = join(base, 'release.json')
  const response = await fetch(`${endpoint(origin)}/api/v1/public`, {
    headers: { Accept: 'application/json' },
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
  })
  check(response.ok, `无法获取 CLI 发布列表（HTTP ${response.status}）`)
  const catalog = await response.json() as PublicCatalog
  const release = catalog.vscode_cli_downloads?.find(validRelease) ?? catalog.cli_downloads?.find(validRelease)
  check(release, '后台尚未发布当前平台的 KinoWeft IDE CLI')
  if (await access(binary, constants.X_OK).then(() => true).catch(() => false)) {
    const current = await readFile(marker, 'utf8').then(text => JSON.parse(text) as { version?: string; sha256?: string }).catch(() => undefined)
    if (current?.version === release.version && current.sha256?.toLowerCase() === release.sha256.toLowerCase()) return binary
  }
  const scratch = await mkdtemp(join(tmpdir(), 'kinoweft-cli-'))
  try {
    const archive = join(scratch, basename(new URL(release.url).pathname) || `cli.${release.archive ?? 'tar.gz'}`)
    const archiveResponse = await fetch(release.url, {
      redirect: 'error',
      signal: AbortSignal.timeout(120000),
    })
    check(archiveResponse.ok, `无法下载 KinoWeft CLI（HTTP ${archiveResponse.status}）`)
    const bytes = new Uint8Array(await archiveResponse.arrayBuffer())
    await writeFile(archive, bytes)
    check((await sha256(archive)).toLowerCase() === release.sha256.toLowerCase(), 'KinoWeft CLI 校验失败')
    const extracted = join(scratch, 'extracted')
    await extract(archive, extracted, release.archive)
    const source = await findExecutable(extracted)
    const staging = join(scratch, 'installed')
    await mkdir(staging, { recursive: true })
    const staged = join(staging, executable)
    await rename(source, staged)
    if (process.platform !== 'win32') await chmod(staged, 0o755)
    await mkdir(base, { recursive: true })
    await rm(binary, { force: true })
    await rename(staged, binary)
    await writeFile(marker, JSON.stringify({ version: release.version, sha256: release.sha256 }))
    return binary
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}
