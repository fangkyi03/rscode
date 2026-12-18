import { useEffect, useRef, useState } from 'preact/hooks'
import type { PublicState } from '../src/types.ts'

type Props = {
  s: PublicState
  send: (type: string, data?: Record<string, unknown>) => void
  kind?: 'mcp' | 'plugin'
}

export function ExternalTools(props: Props) {
  return <Tools key={JSON.stringify([props.s.scope, props.s.session.id, props.kind])} {...props} />
}
function Tools({ s, send, kind }: Props) {
  const [edit, setEdit] = useState<{
    name: string
    program: string
    args: string
    remove: boolean
    version: string
  }>()
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const pending = useRef('')
  const back = useRef<HTMLButtonElement | null>(null)
  const cancel = () => {
    setEdit(undefined)
    setError('')
    setNotice('')
    requestAnimationFrame(() => back.current?.focus())
  }
  useEffect(() => {
    const receive = ({ data }: MessageEvent) => {
      if (data?.type !== 'panelResult' || !pending.current || pending.current !== data.request) return
      pending.current = ''
      setSaving(false)
      if (data.error) return setError(data.error)
      cancel()
      setNotice('项目 MCP 配置已更新')
    }
    window.addEventListener('message', receive)
    return () => window.removeEventListener('message', receive)
  }, [])
  const version = s.project?.configVersion
  const manage = kind !== 'plugin' && s.trusted && !s.session.archived && !s.project?.configError && !!version
  const open = (name = '') => {
    if (!manage) return
    setNotice('')
    setError('')
    setEdit({ name, program: '', args: '', remove: !!name, version })
  }
  const { session, toolCheck } = s
  const names = s.toolNames.filter((key) => !kind || key.startsWith(kind + ':'))
  const blocked = session.blockCommands || session.archived || !s.trusted
  const readonly = session.mode === 'plan' || session.mode === 'ask'
  const busy = s.phase !== 'idle' || s.loading || toolCheck?.status === 'checking' || !!s.queue?.length
  if (edit && manage) {
    const changed = edit.version !== version
    const disabled = busy || saving || changed || !edit.name.trim() || (!edit.remove && !edit.program.trim())
    const submit = () => {
      if (disabled || pending.current) return
      const name = edit.name.trim()
      if (!/^[\w.-]{1,80}$/.test(name)) return setError('名称仅支持字母、数字、下划线、点和短横线')
      if (!edit.remove && names.includes('mcp:' + name)) return setError('同名服务已存在')
      const args = edit.args.split(/\r?\n/).filter((arg) => arg.length > 0)
      if (args.length > 128) return setError('最多支持 128 个参数')
      setError('')
      setSaving(true)
      pending.current = crypto.getRandomValues(new Uint32Array(4)).join('-')
      send('changeMcp', {
        name,
        remove: edit.remove,
        version: edit.version,
        panelRequest: pending.current,
        ...(!edit.remove && { program: edit.program.trim(), args }),
      })
    }
    return (
      <form
        class="kw-tools kw-service kw-mcp-edit"
        onSubmit={(e) => {
          e.preventDefault()
          submit()
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape' && !e.isComposing) {
            e.stopPropagation()
            e.preventDefault()
            if (!saving) cancel()
          }
        }}
      >
        <button type="button" disabled={saving} onClick={cancel}>
          ← 返回服务列表
        </button>
        <strong>{edit.remove ? `移除 ${edit.name}？` : '添加 MCP 服务'}</strong>
        {edit.remove ? (
          <small>这会删除项目中的服务配置，其他使用此配置的会话也会受到影响。</small>
        ) : (
          <>
            <label>
              服务名称
              <input
                autoFocus
                required
                maxLength={80}
                disabled={saving}
                placeholder="example-tools"
                value={edit.name}
                onInput={(e) => setEdit({ ...edit, name: e.currentTarget.value })}
              />
            </label>
            <label>
              启动程序
              <input
                required
                maxLength={1024}
                disabled={saving}
                placeholder="node"
                value={edit.program}
                onInput={(e) => setEdit({ ...edit, program: e.currentTarget.value })}
              />
            </label>
            <label>
              命令参数
              <textarea
                rows={3}
                maxLength={65536}
                disabled={saving}
                placeholder={'server.js\n--verbose'}
                value={edit.args}
                onInput={(e) => setEdit({ ...edit, args: e.currentTarget.value })}
              />
            </label>
            <small>每行一个参数，保留行内空格。仅支持本地 stdio。保存后不会自动运行。</small>
          </>
        )}
        <small>写入项目文件 .kinoweft/tools.json，可能随项目共享。请勿填写密钥。</small>
        {(error || changed) && <div role="alert">{changed ? '配置已变化，请返回列表重新打开。' : error}</div>}
        <button class="primary" type="submit" disabled={disabled}>
          {saving ? '等待确认…' : edit.remove ? '确认移除' : '保存服务'}
        </button>
      </form>
    )
  }
  const hasBrowser = names.includes('mcp:browser')
  return (
    <div class="kw-tools">
      {manage && (
        <>
          <button class="kw-add-service" ref={back} disabled={busy} onClick={() => open()}>
            ＋ 添加 MCP 服务
          </button>
          {!hasBrowser && (
            <button
              class="kw-add-service"
              disabled={busy}
              onClick={() => send('setupObscura')}
              title="自动下载纯 Rust 无头浏览器 Obscura（~30MB 内存，免装 Chrome/Node），并接入 MCP"
            >
              🌐 启用内置浏览器（Obscura · 纯 Rust 零依赖）
            </button>
          )}
        </>
      )}
      {notice && <small role="status">{notice}</small>}
      {s.project?.configError ? (
        <p role="alert">{s.project.configError}</p>
      ) : !names.length ? (
        <p>工作区尚未配置{kind === 'plugin' ? '插件' : kind === 'mcp' ? ' MCP 服务' : '外部工具'}。</p>
      ) : (
        <small>
          {blocked
            ? '当前会话禁止使用外部工具。'
            : !s.cliReady
              ? '本地 CLI 不可用。'
              : readonly
                ? '当前模式不允许启动外部工具。'
                : '开关仅影响当前会话。每次启动本地程序都需要确认。'}
        </small>
      )}
      {names.map((id) => {
        const mcp = id.startsWith('mcp:')
        const name = id.slice(id.indexOf(':') + 1)
        const enabled = !blocked && !session.disabledTools?.includes(id)
        const check = enabled && toolCheck?.key === id ? toolCheck : undefined
        return (
          <div class="kw-service" key={id}>
            <div class="kw-service-row">
              <div>
                <strong>{name}</strong>
                <small>{mcp ? 'MCP · stdio' : '本地插件'}</small>
              </div>
              <button
                role="switch"
                aria-label={`${mcp ? 'MCP' : '插件'} ${name}`}
                aria-checked={enabled}
                disabled={blocked || busy}
                onClick={() => send('toolEnabled', { id, value: !enabled })}
              >
                {enabled ? '已启用' : '已停用'}
              </button>
            </div>
            {mcp && manage && (
              <button aria-label={'移除 MCP 服务 ' + name} disabled={busy} onClick={() => open(name)}>
                移除服务
              </button>
            )}
            {mcp && enabled && (
              <>
                {check?.status === 'checking' ? (
                  <button onClick={() => send('stopInspection', { id })}>取消检查</button>
                ) : (
                  <button
                    disabled={readonly || busy || !s.cliReady}
                    onClick={() => send('inspectTool', { id })}
                  >
                    {check?.status === 'failed' ? '重试' : check ? '重新检查' : '检查工具'}
                  </button>
                )}
                {check?.reason && <small role="alert">{check.reason}</small>}
                {check?.tools && (
                  <details open key={id}>
                    <summary>发现 {check.tools.length} 个工具</summary>
                    {check.tools.map((tool) => (
                      <div>
                        <strong>{tool.name}</strong>
                        <small>{tool.description}</small>
                      </div>
                    ))}
                  </details>
                )}
              </>
            )}
          </div>
        )
      })}
    </div>
  )
}
