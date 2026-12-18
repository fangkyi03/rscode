import { execFileSync, spawn, type ChildProcessByStdio } from 'node:child_process'
import type { Readable, Writable } from 'node:stream'
import { access, chmod, mkdir, mkdtemp, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { constants } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import type { Data } from './types.ts'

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

export async function ensureObscura(storage: string, extensionPath?: string): Promise<string> {
  if (extensionPath) {
    const bundled = join(extensionPath, 'bin', platform, executable)
    if (await access(bundled, constants.X_OK).then(() => true).catch(() => false)) {
      return bundled
    }
  }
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

/** Persistent stdio JSON-RPC client for the bundled Obscura MCP browser. */
export class ObscuraClient {
  private proc?: ChildProcessByStdio<Writable, Readable, null>
  private ready?: Promise<void>
  private nextId = 1
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>()
  private storage: string
  private extensionPath: string

  constructor(storage: string, extensionPath: string) {
    this.storage = storage
    this.extensionPath = extensionPath
  }

  private async ensureStarted(): Promise<void> {
    if (this.proc && !this.proc.killed && this.ready) return this.ready
    this.ready = (async () => {
      const bin = await ensureObscura(this.storage, this.extensionPath)
      const child = spawn(bin, ['mcp'], { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true })
      this.proc = child
      const rl = createInterface({ input: child.stdout })
      rl.on('line', (line) => {
        if (!line.trim()) return
        let msg: { id?: number; result?: unknown; error?: { message?: string } }
        try { msg = JSON.parse(line) } catch { return }
        if (typeof msg.id !== 'number') return
        const waiter = this.pending.get(msg.id)
        if (!waiter) return
        this.pending.delete(msg.id)
        clearTimeout(waiter.timer)
        if (msg.error) waiter.reject(new Error(msg.error.message || 'Obscura MCP 错误'))
        else waiter.resolve(msg.result)
      })
      const failAll = (reason: string) => {
        if (this.proc === child) { this.proc = undefined; this.ready = undefined }
        for (const [id, waiter] of this.pending) {
          this.pending.delete(id)
          clearTimeout(waiter.timer)
          waiter.reject(new Error(reason))
        }
      }
      child.on('exit', () => failAll('Obscura 进程已退出'))
      child.on('error', (err) => failAll(`Obscura 启动失败: ${err.message}`))
      await this.rpc('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'kinoweft-chat', version: '0.1.0' },
      })
    })()
    return this.ready
  }

  private rpc(method: string, params: Data, signal?: AbortSignal, timeoutMs = 45000): Promise<unknown> {
    const proc = this.proc
    if (!proc || proc.killed) return Promise.reject(new Error('Obscura 未运行'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        this.pending.delete(id)
      }
      const onAbort = () => { cleanup(); reject(new Error('已停止')) }
      const timer = setTimeout(() => { cleanup(); reject(new Error('Obscura 请求超时')) }, timeoutMs)
      this.pending.set(id, {
        resolve: (v) => { cleanup(); resolve(v) },
        reject: (e) => { cleanup(); reject(e) },
        timer,
      })
      signal?.addEventListener('abort', onAbort, { once: true })
      proc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  }

  async call(action: string, input: Data, signal?: AbortSignal): Promise<string> {
    await this.ensureStarted()
    if (action === 'tools/list') {
      const res = (await this.rpc('tools/list', {}, signal)) as { tools?: { name: string; description?: string }[] }
      const list = (res?.tools ?? []).map((t) => `${t.name}: ${t.description ?? ''}`).join('\n')
      return list || 'No tools returned'
    }
    const res = (await this.rpc('tools/call', { name: action, arguments: input }, signal)) as {
      content?: { type?: string; text?: string }[]
      isError?: boolean
    }
    const text = (res?.content ?? [])
      .map((c) => (c.type === 'text' ? c.text ?? '' : `[${c.type ?? 'data'}]`))
      .join('\n')
      .trim()
    if (res?.isError) throw new Error(text || `Obscura tool ${action} failed`)
    return text.slice(0, 64000) || '(ok)'
  }

  dispose() {
    const child = this.proc
    this.proc = undefined
    this.ready = undefined
    if (child && !child.killed) {
      try { child.kill() } catch {}
    }
  }
}
