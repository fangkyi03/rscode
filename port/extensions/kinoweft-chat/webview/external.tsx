import type { PublicState } from '../src/types.ts'

type Props = {
  s: PublicState
  send: (type: string, data?: Record<string, unknown>) => void
  kind?: 'mcp' | 'plugin'
}

export function ExternalTools({ s, send, kind }: Props) {
  const { session, toolCheck } = s
  const names = s.toolNames.filter(key => !kind || key.startsWith(kind + ':'))
  const blocked = session.blockCommands || session.archived || !s.trusted
  const readonly = session.mode === 'plan' || session.mode === 'ask'
  const busy = s.phase !== 'idle' || s.loading || toolCheck?.status === 'checking' || !!s.queue?.length
  return (
    <div class="kw-tools">
      {s.project?.configError ? <p role="alert">{s.project.configError}</p> : !names.length ? (
        <p>工作区尚未配置{kind === 'plugin' ? '插件' : kind === 'mcp' ? ' MCP 服务' : '外部工具'}。</p>
      ) : (
        <small>{blocked ? '当前会话禁止使用外部工具。' : !s.cliReady ? '本地 CLI 不可用。' : readonly ? '当前模式不允许启动外部工具。' : '开关仅影响当前会话。每次启动本地程序都需要确认。'}</small>
      )}
      {names.map(id => {
        const mcp = id.startsWith('mcp:')
        const name = id.slice(id.indexOf(':') + 1)
        const enabled = !blocked && !session.disabledTools?.includes(id)
        const check = enabled && toolCheck?.key === id ? toolCheck : undefined
        return (
          <div class="kw-service" key={id}>
            <div class="kw-service-row">
              <div><strong>{name}</strong><small>{mcp ? 'MCP · stdio' : '本地插件'}</small></div>
              <button role="switch" aria-label={`${mcp ? 'MCP' : '插件'} ${name}`} aria-checked={enabled}
                disabled={blocked || busy} onClick={() => send('toolEnabled', { id, value: !enabled })}>
                {enabled ? '已启用' : '已停用'}
              </button>
            </div>
            {mcp && enabled && <>
              {check?.status === 'checking' ? (
                <button onClick={() => send('stopInspection', { id })}>取消检查</button>
              ) : (
                <button disabled={readonly || busy || !s.cliReady} onClick={() => send('inspectTool', { id })}>
                  {check?.status === 'failed' ? '重试' : check ? '重新检查' : '检查工具'}
                </button>
              )}
              {check?.reason && <small role="alert">{check.reason}</small>}
              {check?.tools && <details open key={id}>
                <summary>发现 {check.tools.length} 个工具</summary>
                {check.tools.map(tool => <div><strong>{tool.name}</strong><small>{tool.description}</small></div>)}
              </details>}
            </>}
          </div>
        )
      })}
    </div>
  )
}
