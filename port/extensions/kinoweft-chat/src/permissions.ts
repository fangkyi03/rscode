import type { Mode } from './types.ts'

export type PermissionRule = { rule: string; behavior: 'allow' | 'ask' | 'deny' }

// Describe the host's existing tool gates. These rows are never accepted as authorization.
export function permissionRules(options: {
  trusted: boolean
  cliReady: boolean
  tools: boolean
  mode: Mode
  readApproved: boolean
  blockCommands?: boolean
  external: boolean
}): PermissionRule[] {
  const { trusted, cliReady, tools, mode, readApproved, external } = options
  if (!trusted) return [{ rule: '本地工具（请先打开并信任工作区）', behavior: 'deny' }]
  if (!tools) return [{ rule: '本地工具（请选择支持工具的模型）', behavior: 'deny' }]
  if (mode === 'ask') return [{ rule: '本地工具（只读对话模式）', behavior: 'deny' }]
  const isBypass = mode === 'bypass'
  const rules: PermissionRule[] = [
    { rule: '读取编辑器标签、诊断和终端输出', behavior: isBypass ? 'allow' : 'ask' },
    { rule: '停止后台任务', behavior: isBypass ? 'allow' : 'ask' },
  ]
  if (!cliReady) return [...rules, { rule: '文件、命令和外部工具（本地 CLI 不可用）', behavior: 'deny' }]
  const restricted = mode === 'plan' ? 'deny' : isBypass ? 'allow' : 'ask'
  rules.push(
    { rule: '读取和搜索工作区文件', behavior: isBypass || readApproved ? 'allow' : 'ask' },
    { rule: '创建和修改普通文件', behavior: isBypass || mode === 'edits' ? 'allow' : restricted },
    { rule: '修改受保护文件或 Notebook、删除文件', behavior: restricted },
    { rule: '执行终端命令', behavior: options.blockCommands?'deny':restricted },
  )
  if (external) rules.push({ rule: '调用已配置的 MCP 和插件', behavior: options.blockCommands?'deny':restricted })
  return rules
}
