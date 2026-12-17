import { useEffect, useRef, useState } from 'preact/hooks'
import type { PublicState } from '../src/types.ts'
import type { Mutation, RuleSnapshot, SavedRule, Source } from '../src/rulebook.ts'
import type { PermissionRule } from '../src/permissions.ts'

type Behavior = PermissionRule['behavior']
const sources = {
  localSettings: '本项目（仅自己）',
  userSettings: '所有项目（仅自己）',
  projectSettings: '本项目（共享）',
}
const groups = { allow: '允许', ask: '询问', deny: '拒绝' }
type Props = { s: PublicState; send: (type: string, data?: Record<string, unknown>) => void }
export function PermissionEditor({ s, send }: Props) {
  const [snapshot, setSnapshot] = useState<RuleSnapshot>()
  const [draft, setDraft] = useState<SavedRule>()
  const [remove, setRemove] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const active = useRef('')
  const start = (data?: Mutation) => {
    if (active.current) return
    setError('')
    setBusy(true)
    active.current = crypto.getRandomValues(new Uint32Array(4)).join('-')
    send(data ? 'permissionChange' : 'permissionList', { ...data, panelRequest: active.current })
  }
  useEffect(() => {
    if (!s.trusted) return
    const receive = ({ data }: MessageEvent) => {
      if (data?.type !== 'panelResult' || !active.current || active.current !== data.request) return
      active.current = ''
      setBusy(false)
      if (data.error) {
        setError(data.error)
        return
      }
      setSnapshot(data.result)
      setDraft(undefined)
    }
    window.addEventListener('message', receive)
    start()
    return () => {
      active.current = ''
      window.removeEventListener('message', receive)
    }
  }, [s.session.id, s.trusted])
  const cancel = () => {
    setDraft(undefined)
    setError('')
  }
  const edit = (item: SavedRule, drop = false) => {
    setRemove(drop)
    setDraft(item)
    setError('')
  }
  const save = () => {
    if (snapshot && draft && !busy && draft.rule.trim())
      start({
        rule: draft.rule.trim(),
        behavior: draft.behavior,
        source: draft.source,
        remove,
        version: snapshot.version,
      })
  }
  const canEdit = s.trusted && !s.session.archived && !!snapshot
  return (
    <section class="permission-editor" aria-label="权限规则">
      {error && (
        <div role="alert" class="warning">
          {error} <button onClick={() => start()}>重新加载</button>
        </div>
      )}
      {busy && !snapshot && <div role="status">正在读取权限规则…</div>}
      {draft ? (
        <form
          onSubmit={(e) => {
            e.preventDefault()
            save()
          }}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault()
              e.stopPropagation()
              if (!busy) cancel()
            }
          }}
        >
          <h3>
            {remove ? '删除' : draft.needsConsent ? '确认' : '添加'}
            {groups[draft.behavior]}规则{remove ? '？' : ''}
          </h3>
          {remove || draft.needsConsent ? (
            <>
              <code>{draft.rule}</code>
              <small>{sources[draft.source]}</small>
            </>
          ) : (
            <>
              <p>
                输入工具名或限定范围，如 <code>Read(src/**)</code>、<code>Edit(docs/**)</code> 或{' '}
                <code>Bash(git status)</code>。
              </p>
              <input
                autoFocus
                aria-label="权限规则"
                maxLength={256}
                placeholder="输入权限规则…"
                disabled={busy}
                value={draft.rule}
                onInput={(e) => setDraft({ ...draft, rule: e.currentTarget.value })}
              />
              <label>
                保存范围
                <select
                  disabled={busy}
                  value={draft.source}
                  onChange={(e) => setDraft({ ...draft, source: e.currentTarget.value as Source })}
                >
                  {Object.entries(sources).map(([source, label]) => (
                    <option value={source}>{label}</option>
                  ))}
                </select>
              </label>
            </>
          )}
          {draft.source === 'projectSettings' && (
            <p>共享规则保存在 .kinoweft/permissions.json。其他成员需要单独确认允许规则。</p>
          )}
          {draft.behavior === 'allow' && !remove && (
            <p>匹配的工具可跳过逐次确认。受保护的文件和删除操作仍需审批。</p>
          )}
          <div class="inline">
            <button class="primary" type="submit" disabled={busy || !draft.rule.trim()}>
              {busy ? '正在保存…' : remove ? '删除规则' : draft.needsConsent ? '确认允许' : '添加规则'}
            </button>
            <button type="button" disabled={busy} onClick={cancel}>
              取消
            </button>
          </div>
        </form>
      ) : (
        <>
          {(Object.keys(groups) as Behavior[]).map((behavior) => {
            const saved = snapshot?.rules.filter((item) => item.behavior === behavior) ?? [],
              base = s.permissionRules?.filter((item) => item.behavior === behavior) ?? []
            if (!canEdit && !saved.length && !base.length) return null
            return (
              <section key={behavior}>
                <header>
                  <h3>
                    {groups[behavior]} ({saved.length + base.length})
                  </h3>
                  {canEdit && (
                    <button
                      aria-label={`添加${groups[behavior]}规则`}
                      onClick={() => edit({ rule: '', source: 'localSettings', behavior })}
                    >
                      添加规则
                    </button>
                  )}
                </header>
                {saved.map((item) => (
                  <div class="rule-row">
                    <div>
                      <code>{item.rule}</code>
                      <small>
                        {sources[item.source]}
                        {item.needsConsent ? ' · 尚未授权，执行前询问' : ''}
                      </small>
                    </div>
                    {item.needsConsent && canEdit && <button onClick={() => edit(item)}>确认</button>}
                    {canEdit && (
                      <button
                        aria-label={`删除${groups[behavior]}规则 ${item.rule}`}
                        onClick={() => edit(item, true)}
                      >
                        删除
                      </button>
                    )}
                  </div>
                ))}
                {base.map((item) => (
                  <div class="rule-row">
                    <span>{item.rule}</span>
                    <small>会话默认</small>
                  </div>
                ))}
              </section>
            )
          })}
          {s.workspaceRoot && (
            <>
              <h3>工作区 (1)</h3>
              <code>{s.workspaceRoot}</code>
            </>
          )}
          {s.trusted && (
            <p>规则仅作用于 IDE 工具调用，按拒绝、询问、允许的优先级生效。终端命令独立于文件规则。</p>
          )}
        </>
      )}
    </section>
  )
}
