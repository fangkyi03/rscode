import { parseCommand, redact, showCommand, type Jobs } from './processes.ts'
import { check, isData, type Session, type ToolCheck } from './types.ts'

export function enabledTools(s: Session, configured: string[]) {
  if (s.blockCommands) return []
  if (!s.disabledTools?.length) return configured
  const disabled = new Set(s.disabledTools)
  return configured.filter(key => !disabled.has(key))
}

export function setToolEnabled(s: Session, configured: string[], key: string, enabled: boolean) {
  check(configured.includes(key) && typeof enabled === 'boolean', '工具配置已变更，请重新扫描')
  check(!s.archived && !s.blockCommands, '当前会话不允许修改外部工具')
  const disabled = new Set(s.disabledTools)
  if (enabled) disabled.delete(key)
  else disabled.add(key)
  s.disabledTools = [...disabled]
}

// Keep the last inspection in this conversation only, outside model turns and history.
export class ToolInspection {
  state?: ToolCheck
  private controller?: AbortController
  reset() {
    this.controller?.abort()
    this.controller = undefined
    this.state = undefined
  }
  async inspect(s: Session, key: string, host: {
    jobs: Jobs; root: string; configured: string[]; trusted: boolean; guard: (file?: string) => void
  }, notify: () => void, approve: (command: string) => Promise<boolean>) {
    const verify = () => {
      host.guard('.kinoweft/tools.json')
      check(host.trusted && !s.archived && ['agent', 'edits', 'bypass'].includes(s.mode), '当前模式不允许启动 MCP 服务')
      check(key.startsWith('mcp:') && enabledTools(s, host.configured).includes(key), 'MCP 服务未启用')
    }
    verify()
    check(!this.controller, '正在检查其他服务')
    const ctrl = this.controller = new AbortController()
    const signal = ctrl.signal
    this.state = { key, status: 'checking' }
    notify()
    let declined = false
    try {
      const raw = await host.jobs.invoke({
        name: 'mcp', mode: s.mode === 'bypass' ? 'edits' : s.mode, session: s.id, root: host.root, signal, notify,
        args: { server: key.slice(4), tool: 'tools/list', input: {} },
        confirm: async proposal => {
          signal.throwIfAborted()
          verify()
          check(proposal.kind === 'command', '无效的服务启动请求')
          declined = !await approve(showCommand(parseCommand(proposal)))
          signal.throwIfAborted()
          check(!declined, '已取消')
          verify()
          return {}
        },
      })
      signal.throwIfAborted()
      const result: unknown = JSON.parse(raw)
      check(isData(result) && Array.isArray(result.tools), '服务未返回工具列表')
      const tools = result.tools.map(item => {
        check(isData(item) && typeof item.name === 'string' && item.name.trim(), '工具名称无效')
        return { name: redact(item.name.slice(0, 256)), description: typeof item.description === 'string' ? redact(item.description.slice(0, 512)) : '' }
      })
      this.state = { key, status: 'ready', tools }
    } catch (e) {
      if (!signal.aborted) {
        const reason = e instanceof Error && /^MCP (请求失败|分页标记重复|已停止或超时|已断开|工具列表)/.test(e.message) ? e.message : '无法读取工具列表，请检查启动命令和服务配置。'
        this.state = declined ? undefined : { key, status: 'failed', reason }
      }
    } finally {
      if (this.controller === ctrl) {
        this.controller = undefined
        notify()
      }
    }
  }
}
