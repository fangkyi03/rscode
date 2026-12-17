// Local developer launcher only. The shipped extension never starts a Worker.
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const server = resolve(import.meta.dirname, '../../../../../ide-rscode-server')
async function ready() {
  let response
  try {
    response = await fetch('http://127.0.0.1:18994/api/v1/public', {
      signal: AbortSignal.timeout(2500), redirect: 'error',
    })
  } catch (error) {
    if (error.cause?.code === 'ECONNREFUSED') return false
    throw new Error('本地服务未响应，请检查 Worker 运行状态。')
  }
  const catalog = await response.json().catch(() => null)
  if (!response.ok || !Array.isArray(catalog?.models) || typeof catalog.google_enabled !== 'boolean')
    throw new Error('本地服务返回异常，请检查端口占用和 D1 迁移。')
  return true
}
if (!await ready()) {
  if (!existsSync(resolve(server, '.dev.vars')) || !existsSync(resolve(server, 'tools/local-proxy.mjs')))
    throw new Error('请先在 ide-rscode-server 中完成本地后台初始化。')
  const worker = spawn(process.execPath, ['tools/local-proxy.mjs'], {
    cwd: server, detached: true, stdio: 'ignore',
  })
  worker.unref()
  for (let i = 0; i < 80; i++) {
    await delay(250)
    if (await ready()) break
    if (worker.exitCode !== null || i === 79)
      throw new Error('本地后台启动失败，请在 ide-rscode-server 运行 npm run local:proxy 查看详情。')
  }
  console.log('已启动本地 KinoWeft 服务。')
}
