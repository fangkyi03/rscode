import { execFileSync } from 'node:child_process'
import { access, chmod, mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const OBSCURA_VERSION = 'v0.2.9'
const BASE_URL = `https://github.com/h4ckf0r0day/obscura/releases/download/${OBSCURA_VERSION}`

const ASSETS: Record<string, string> = {
  'darwin-arm64': 'obscura-aarch64-macos.tar.gz',
  'darwin-x64': 'obscura-x86_64-macos.tar.gz',
  'win32-x64': 'obscura-x86_64-windows.zip',
  'linux-x64': 'obscura-x86_64-linux.tar.gz',
  'linux-arm64': 'obscura-aarch64-linux.tar.gz',
}

const executable = process.platform === 'win32' ? 'obscura.exe' : 'obscura'
const platform = `${process.platform}-${process.arch}`

async function findExecutable(root: string): Promise<string> {
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const full = join(root, entry.name)
    if (entry.isFile() && entry.name === executable) return full
    if (entry.isDirectory()) {
      try { return await findExecutable(full) } catch {}
    }
  }
  throw new Error('Obscura 压缩包内容无效，未找到可执行文件')
}

async function extract(archive: string, target: string) {
  await mkdir(target, { recursive: true })
  if (archive.toLowerCase().endsWith('.zip')) {
    execFileSync(
      process.platform === 'win32' ? 'tar.exe' : 'unzip',
      process.platform === 'win32' ? ['-xf', archive, '-C', target] : ['-q', archive, '-d', target],
      { stdio: 'ignore', windowsHide: true },
    )
  } else {
    execFileSync('tar', ['-xzf', archive, '-C', target], { stdio: 'ignore', windowsHide: true })
  }
}

export async function ensureObscura(storage: string): Promise<string> {
  const asset = ASSETS[platform]
  if (!asset) throw new Error(`当前平台 (${platform}) 暂未提供 Obscura 预编译二进制`)

  const base = join(storage, 'obscura', platform)
  const binary = join(base, executable)
  if (await access(binary, constants.X_OK).then(() => true).catch(() => false)) {
    return binary
  }

  const scratch = await mkdtemp(join(tmpdir(), 'kinoweft-obscura-'))
  try {
    const archive = join(scratch, asset)
    const response = await fetch(`${BASE_URL}/${asset}`, {
      redirect: 'follow',
      signal: AbortSignal.timeout(180000),
    })
    if (!response.ok) throw new Error(`下载 Obscura 失败（HTTP ${response.status}）`)
    const bytes = new Uint8Array(await response.arrayBuffer())
    await writeFile(archive, bytes)

    const extracted = join(scratch, 'extracted')
    await extract(archive, extracted)
    const source = await findExecutable(extracted)

    await mkdir(base, { recursive: true })
    await rm(binary, { force: true })
    await rename(source, binary)
    if (process.platform !== 'win32') await chmod(binary, 0o755)
    return binary
  } finally {
    await rm(scratch, { recursive: true, force: true })
  }
}
