import { createHash, randomUUID } from 'node:crypto'
import { dirname } from 'node:path'
import { mkdir, rename, unlink, writeFile } from 'node:fs/promises'
import { readBytes, safePath, text } from './files.ts'
import { parseCommand, showCommand } from './processes.ts'
import { check, isData, required, type Data } from './types.ts'
import type { PermissionRule } from './permissions.ts'
import type { History } from './history.ts'

export const projectFile = '.kinoweft/permissions.json'
export type Source = 'localSettings' | 'userSettings' | 'projectSettings'
export type SavedRule = PermissionRule & { source: Source; needsConsent?: boolean }
export type RuleSnapshot = { rules: SavedRule[]; version: string }
export type Mutation = {
  source: Source
  behavior: PermissionRule['behavior']
  rule: string
  remove: boolean
  version: string
}
const sources = ['localSettings', 'userSettings', 'projectSettings'] as const
const behaviors = ['allow', 'ask', 'deny'] as const
const fileTools = ['Read', 'Edit', 'Write', 'Delete', 'NotebookEdit', 'Glob', 'Grep', 'LS']
const supported = [
  ...fileTools,
  'Bash',
  'Skill',
  'Agent',
  'MCP',
  'Plugin',
  'Terminal',
  'Diagnostics',
  'Tabs',
  'Hook',
]
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const same = (a: PermissionRule, b: PermissionRule) => a.rule === b.rule && a.behavior === b.behavior

export function parseRule(rule: string, behavior: PermissionRule['behavior']) {
  const parts = /^([a-zA-Z][\w.*-]*)(?:\((.+)\))?$/u.exec(rule)
  check(parts && rule.length <= 256 && !/[\x00-\x1f\x7f]/.test(rule), '请输入工具名或工具名(匹配条件)')
  const [, tool, value] = parts
  check(
    supported.includes(tool) || /^mcp__[\w.-]+(?:__[\w.*-]+)?$/.test(tool),
    '不支持此工具，可用 ' + supported.join('、'),
  )
  check(!value || value === value.trim(), '匹配条件首尾不能有空格')
  if (fileTools.includes(tool) && value) {
    check(
      !/^(?:\/\/|[a-z]:|~)/i.test(value) && !/[\\\[\]{}]/.test(value) && !value.split('/').includes('..'),
      '请使用工作区相对路径，可用 *、** 和 ?',
    )
    check(value.replace(/^(?:\.\/|\/)/, '').length, '路径不能为空')
  }
  if (['Terminal', 'Diagnostics', 'Tabs', 'Hook'].includes(tool) || tool.startsWith('mcp__'))
    check(!value, '该工具不接受匹配条件')
  if (behavior === 'allow') {
    check(
      ![
        'Delete',
        'NotebookEdit',
        'Terminal',
        'Diagnostics',
        'Tabs',
        'Hook',
        'Agent',
        'Plugin',
        'MCP',
      ].includes(tool) && !tool.startsWith('mcp__'),
      '该操作必须逐次确认，可添加询问或拒绝规则',
    )
    if (tool === 'Bash')
      check(
        value &&
          /^[\w./+-]+(?: |:\*$|$)/.test(value) &&
          !value.includes('?') &&
          (!value.includes('*') || /^[^*]+(?: |:)\*$/.test(value)),
        '请指定命令，如 Bash(git status) 或 Bash(ls *)',
      )
  }
  return { tool, value }
}
export function mutation(data: Data): Mutation {
  const { source, behavior, remove } = data
  check(
    sources.some((v) => v === source) && behaviors.some((v) => v === behavior) && typeof remove === 'boolean',
    '规则来源或操作无效',
  )
  const rule = required(data.rule, 256).trim(),
    version = required(data.version, 64)
  parseRule(rule, behavior as PermissionRule['behavior'])
  return { source, behavior, remove, version, rule } as Mutation
}
function decode(value: unknown): PermissionRule[] {
  check(Array.isArray(value) && value.length <= 128, '权限规则列表无效或超出 128 条')
  return value.map((raw) => {
    check(isData(raw) && behaviors.some((v) => v === raw.behavior), '权限规则格式无效')
    const rule = required(raw.rule, 256),
      behavior = raw.behavior as PermissionRule['behavior']
    parseRule(rule, behavior)
    return { rule, behavior }
  })
}
async function shared(root: string) {
  try {
    const path = await safePath(root, projectFile, true)
    const json = JSON.parse(text(await readBytes(path, 128 * 1024)))
    check(
      isData(json) && json.version === 1 && Object.keys(json).every((k) => ['version', 'rules'].includes(k)),
      '请检查共享规则的版本和字段',
    )
    return decode(json.rules)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw Error('无法读取 .kinoweft/permissions.json，请检查文件格式、链接和访问权限。修复前暂停工具调用。')
  }
}
// Personal settings live outside the repository. Never let a checkout grant itself privileges.
export class Rulebook {
  private root: string
  private history: History
  private user: string
  constructor(root: string, history: History, account: string) {
    this.root = root
    this.history = history
    this.user = digest(['user', account])
  }
  private scope(source: Source) {
    return source === 'userSettings' ? this.user : source + ':' + this.history.scope
  }
  async read(): Promise<RuleSnapshot> {
    const team = await shared(this.root)
    const rules: SavedRule[] = []
    for (const source of sources) {
      const saved = decode(this.history.readPermissionList(this.scope(source)))
      for (const item of source === 'projectSettings' ? team : saved) {
        const needsConsent =
          source === 'projectSettings' && item.behavior === 'allow' && !saved.some((old) => same(item, old))
        rules.push({ ...item, source, ...(needsConsent && { needsConsent: true }) })
      }
    }
    return { rules, version: digest([this.history.scope, rules]) }
  }
  async change(change: Mutation, guard: () => void) {
    const { source, behavior, rule, remove, version } = mutation(change)
    const snapshot = await this.read()
    guard()
    check(version === snapshot.version, '权限规则已变化，请重新加载后再试')
    const original = this.history.readPermissionList(this.scope(source))
    const current = snapshot.rules.filter((r) => r.source === source),
      found = current.find((r) => same(r, change))
    if (source !== 'projectSettings')
      check(
        digest(decode(original)) === digest(current.map(({ rule, behavior }) => ({ rule, behavior }))),
        '权限规则已变化，请重试',
      )
    check(remove ? found : !found || found.needsConsent, remove ? '找不到此规则' : '此规则已存在')
    const next = current.filter((r) => !same(r, change)).map(({ behavior, rule }) => ({ behavior, rule }))
    if (!remove) next.push({ behavior, rule })
    check(next.length <= 128, '每个范围最多保存 128 条规则')
    if (source === 'projectSettings') {
      if (!found?.needsConsent || remove) {
        const path = await safePath(this.root, projectFile, true)
        await mkdir(dirname(path), { recursive: true })
        guard()
        check((await safePath(this.root, projectFile, true)) === path, '项目目录已变化')
        const tmp = path + '.' + randomUUID() + '.tmp',
          data = JSON.stringify({ version: 1, rules: next }, null, 2) + '\n'
        check(Buffer.byteLength(data) <= 128 * 1024, '共享规则文件过大')
        const lock = path + '.lock'
        try {
          await writeFile(lock, '', { flag: 'wx', mode: 0o600 })
        } catch {
          throw Error('无法锁定共享权限文件，请检查权限或等待其他窗口完成保存。')
        }
        try {
          await writeFile(tmp, data, { flag: 'wx', mode: 0o600 })
          try {
            check((await this.read()).version === version, '共享规则已变化，请重试')
            guard()
            await rename(tmp, path)
          } finally {
            await unlink(tmp).catch(() => {})
          }
        } finally {
          await unlink(lock).catch(() => {})
        }
      }
      guard()
      // Only remember allow rules explicitly acknowledged by this account in this workspace.
      this.history.writePermissionList(
        this.scope(source),
        next.filter(
          (r) =>
            r.behavior === 'allow' &&
            (same(r, change) || current.some((old) => same(old, r) && !old.needsConsent)),
        ),
        original,
      )
    } else this.history.writePermissionList(this.scope(source), next, original)
    return this.read()
  }
}

// Wildcards are matched without converting untrusted patterns into regular expressions.
function wildcard(pattern: string, value: string) {
  let i = 0,
    j = 0,
    star = -1,
    retry = 0
  while (j < value.length) {
    if (pattern[i] === '*') {
      star = i++
      retry = j
    } else if (pattern[i] === '?' || pattern[i] === value[j]) {
      i++
      j++
    } else if (star !== -1) {
      i = star + 1
      j = ++retry
    } else return false
  }
  while (pattern[i] === '*') i++
  return i === pattern.length
}
function matchFile(pattern: string, input: string, descendants: boolean) {
  const parts = pattern.replace(/^(?:\.\/|\/)/, '').split('/'),
    path = input
      .replaceAll('\\', '/')
      .split('/')
      .filter((s) => s && s !== '.')
  check(!path.includes('..') && !/^(?:[\\/]|[a-z]:)/i.test(input), '请使用工作区相对路径')
  const closure = (indices: Set<number>) => {
    for (const i of indices) if (parts[i] === '**') indices.add(i + 1)
    return indices
  }
  let at = closure(new Set([0]))
  for (const part of path) {
    const next = new Set<number>()
    for (const i of at) {
      if (parts[i] === '**') next.add(i)
      else if (parts[i] !== undefined && wildcard(parts[i], part)) next.add(i + 1)
    }
    at = closure(next)
    if (!at.size) return false
  }
  return at.has(parts.length) || (descendants && at.size > 0)
}
const kinds: Record<string, string> = {
  read_file: 'Read',
  read_notebook: 'Read',
  edit_file: 'Edit',
  edit_notebook: 'NotebookEdit',
  write_file: 'Write',
  delete_file: 'Delete',
  list_files: 'LS',
  search: 'Grep',
  glob: 'Glob',
  run_command: 'Bash',
  mcp: 'MCP',
  plugin: 'Plugin',
  skill: 'Skill',
  delegate: 'Agent',
  terminal_output: 'Terminal',
  diagnostics: 'Diagnostics',
  open_tabs: 'Tabs',
  hook: 'Hook',
}
function matches(item: SavedRule, name: string, args: Data) {
  const { tool, value } = parseRule(item.rule, item.behavior),
    kind = kinds[name]
  const restrictive = item.behavior !== 'allow' || item.needsConsent
  const scan = ['LS', 'Grep', 'Glob'].includes(kind)
  if (kind === 'MCP' && tool.startsWith('mcp__')) {
    const server = 'mcp__' + args.server
    return tool === server || wildcard(tool, server + '__' + args.tool)
  }
  if (
    tool !== kind &&
    !(tool === 'Read' && scan && restrictive) &&
    !(tool === 'Edit' && ['Write', 'Delete', 'NotebookEdit'].includes(kind)) &&
    !(tool === 'Bash' && kind === 'Hook' && restrictive)
  )
    return false
  if (!value) return true
  if (fileTools.includes(tool)) {
    const path = required(args.path, 4096)
    // A directory search can read descendants. Do not reveal a denied file through an ancestor scan.
    const fold = restrictive && (process.platform === 'darwin' || process.platform === 'win32')
    return matchFile(
      fold ? value.normalize().toLowerCase() : value,
      fold ? path.normalize().toLowerCase() : path,
      scan && !!restrictive,
    )
  }
  if (tool === 'Bash') {
    const cmd = parseCommand(args)
    // Restrictive executable rules also match an explicitly qualified program path.
    const key = showCommand(
      restrictive && !value.split(' ')[0].includes('/')
        ? { ...cmd, program: cmd.program.split(/[\\/]/).at(-1)! }
        : cmd,
    )
    const prefix = value.replace(/(?: |:)\*$/, '')
    if (prefix !== value) return key === prefix || key.startsWith(prefix + ' ')
    return item.behavior === 'allow' ? key === value : wildcard(value, key)
  }
  const target = kind === 'Skill' ? args.name : kind === 'Agent' ? args.agent : args.server
  return typeof target === 'string' && wildcard(value, target)
}
export function decision(rules: SavedRule[], name: string, args: Data) {
  let selected: PermissionRule['behavior'] | undefined
  for (const item of rules) {
    if (!matches(item, name, args)) continue
    if (item.behavior === 'deny') return 'deny'
    if (item.needsConsent || item.behavior === 'ask') selected = 'ask'
    else selected ??= 'allow'
  }
  return selected
}
