import { createHash, randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { applyEdits, modify, parseTree, type Node } from 'jsonc-parser'
import { readBytes, safePath, text } from './files.ts'
import { configuredTools, parseCommand, redact, showCommand } from './processes.ts'
import { check, isData, required, type Data } from './types.ts'

export const toolsPath = '.kinoweft/tools.json'
export const configVersion = (body: string) => createHash('sha256').update(body).digest('hex')
const max = 256 * 1024
const stale = '工具配置已变化，请重新扫描后再试'

async function contents(path: string) {
  try {
    return text(await readBytes(path, max))
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw Error('无法安全读取工作区工具配置')
  }
}
function unique(node: Node | undefined) {
  if (node?.type !== 'object') return
  const names = node.children?.map((p) => p.children?.[0].value) ?? []
  check(new Set(names).size === names.length, '工具配置含重复字段，请先在编辑器中修复')
}
export async function changeMcp(
  root: string,
  data: Data,
  guard: () => void,
  confirm: (details: string) => Promise<boolean>,
) {
  guard()
  const name = required(data.name, 80)
  check(
    /^[\w.-]+$/.test(name) && !['__proto__', 'constructor', 'prototype'].includes(name),
    '服务名称只能包含字母、数字、下划线、点和短横线，请避开保留名称',
  )
  check(typeof data.remove === 'boolean', '未知的 MCP 操作')
  const path = await safePath(root, toolsPath, true)
  const original = await contents(path)
  check(data.version === (original === undefined ? 'missing' : configVersion(original)), stale)
  const body = original ?? '{}\n'
  let cfg: unknown
  try {
    cfg = JSON.parse(body)
  } catch {
    throw Error('请先修复工具配置的 JSON 格式')
  }
  check(isData(cfg), '工具配置必须为对象')
  const section = cfg.mcp === undefined && cfg.mcpServers !== undefined ? 'mcpServers' : 'mcp'
  const tree = parseTree(body)
  unique(tree)
  unique(tree?.children?.find((p) => p.children?.[0].value === section)?.children?.[1])
  const keys = configuredTools(cfg)
  check(
    data.remove ? keys.includes('mcp:' + name) : !keys.includes('mcp:' + name),
    data.remove ? '未找到该服务' : '同名服务已存在',
  )
  const command = data.remove ? undefined : parseCommand({ program: data.program, args: data.args })
  if (command) check(!/^\w+:\/\//.test(command.program), '请填写本地可执行程序，当前仅支持 stdio')
  const value = command && { command: command.program, args: command.args }
  const updated = applyEdits(
    body,
    modify(body, [section, name], value, {
      formattingOptions: {
        insertSpaces: !/^\t/m.test(body),
        tabSize: 2,
        eol: body.includes('\r\n') ? '\r\n' : '\n',
      },
    }),
  )
  check(Buffer.byteLength(updated) <= max, '工具配置超出 256 KB')
  const configured = configuredTools(JSON.parse(updated))
  const detail = command
    ? `添加 ${name}\n${redact(showCommand(command))}\n\n保存不会运行程序。启动服务时仍须确认。`
    : `移除 ${name} 的项目配置。已启动的进程不会被终止。`
  guard()
  check(await confirm(`${detail}\n\n将修改 ${toolsPath}，此文件可能随项目共享。`), '已取消修改')
  guard()
  check((await safePath(root, toolsPath, true)) === path, stale)
  await mkdir(dirname(path), { recursive: true })
  const lock = path + '.lock',
    tmp = path + '.' + randomUUID() + '.tmp'
  try {
    await writeFile(lock, '', { flag: 'wx', mode: 0o600 })
  } catch {
    throw Error('工具配置已锁定或不可写，请稍后重试')
  }
  try {
    await writeFile(tmp, updated, { flag: 'wx', mode: 0o600 })
    try {
      check((await safePath(root, toolsPath, true)) === path && (await contents(path)) === original, stale)
      guard()
      await rename(tmp, path)
    } finally {
      await unlink(tmp).catch(() => {})
    }
  } finally {
    await unlink(lock).catch(() => {})
  }
  return { configured, version: configVersion(updated) }
}
