import { useEffect, useState } from 'preact/hooks'
import {
  BookOpen,
  Check,
  FileText,
  RefreshCw,
  Settings2,
  ShieldCheck,
  Sparkles,
  Terminal,
} from 'lucide-preact'
import type { PublicState } from '../src/types.ts'
type Props = {
  s: PublicState
  send: (type: string, data?: Record<string, unknown>) => void
  page: (name?: string) => void
}
export function Project({ s, send, page }: Props) {
  const [memory, edit] = useState(s.memory || '')
  const [original, baseline] = useState(s.memory || '')
  const saved = s.memory || ''
  useEffect(() => {
    if (original === saved) return
    if (memory === original) edit(saved)
    if (memory === original || memory.trim() === saved) baseline(saved)
  }, [saved, original, memory])
  const info = s.project
  if (!info || !s.trusted) return <p>请打开并信任本机工作区，再使用项目记忆、规则和自定义助手。</p>
  return (
    <section class="settings project">
      <h3>本地项目记忆</h3>
      <p>
        记忆按账号和工作区保存在本机。开启后会附加到本会话后续消息。停用后，历史消息中已经发送的内容仍然保留。
      </p>
      <textarea
        class="memory"
        aria-label="项目记忆"
        rows={5}
        value={memory}
        maxLength={16000}
        placeholder="例如，使用 pnpm 运行测试。"
        onInput={(e) => edit(e.currentTarget.value)}
      />
      {original !== saved && memory.trim() !== saved && (
        <div role="alert">
          记忆已在其他窗口修改。
          <button
            onClick={() => {
              baseline(saved)
              edit(saved)
            }}
          >
            加载最新记忆
          </button>
        </div>
      )}
      <div class="inline">
        <button
          disabled={!s.profile || memory.trim() === saved || original !== saved}
          onClick={() => send('memorySave', { value: memory, previous: original })}
        >
          {memory.trim() ? '保存记忆' : '清空记忆'}
        </button>
        <label>
          <input
            type="checkbox"
            checked={!!s.usingMemory}
            disabled={!s.memory}
            onChange={() => send('memoryUse')}
          />
          本会话启用
        </label>
      </div>
      {!s.profile && <p>请登录后保存记忆。</p>}
      <h3>项目规则</h3>
      {info.rules.map((path) => (
        <div class="resource">
          <button class="line" onClick={() => send('projectFile', { path })}>
            <FileText />
            <span>{path}</span>
          </button>
          <button
            aria-label={'启用规则 ' + path}
            aria-pressed={s.rules?.includes(path)}
            onClick={() => send('rule', { path })}
          >
            {s.rules?.includes(path) ? <Check /> : '启用'}
          </button>
        </div>
      ))}
      {!info.rules.length && <p>可在项目根目录添加 AGENTS.md、CLAUDE.md 或 .kinoweft/MEMORY.md。</p>}
      <h3>助手</h3>
      <Agents s={s} send={send} page={page} />
      <h3>工作区命令与技能</h3>
      {[
        ...info.commands.map((d) => ({ ...d, kind: 'command' })),
        ...info.skills.map((d) => ({ ...d, kind: 'skill' })),
      ].map((d) => (
        <button
          class="line"
          key={d.kind + d.name}
          onClick={() => {
            send('attach', { kind: d.kind, path: d.name })
            page()
          }}
        >
          <BookOpen />
          <span>
            /{d.name}
            <small>{d.description}</small>
          </span>
        </button>
      ))}
      {!info.commands.length && !info.skills.length && (
        <p>在 .kinoweft/commands 添加 Markdown 命令，或在 .kinoweft/skills 下创建技能。</p>
      )}
      <h3>Hooks</h3>
      <p>仅在 Agent 和允许编辑模式下生效。每条命令都需确认。</p>
      {info.configError && <p class="warning">{info.configError}</p>}
      {s.session.blockCommands && <p>本会话已禁止命令，Hooks 已停用。</p>}
      {info.hooks.map((item) => (
        <div class="line">
          <Terminal />
          <span>{item}</span>
        </div>
      ))}
      {info.hooks.length > 0 && (
        <button
          class="line"
          disabled={s.phase !== 'idle' || s.session.blockCommands}
          onClick={() => send('hooks')}
        >
          <ShieldCheck />
          {s.hookEnabled ? '停用本会话 Hooks' : '启用本会话 Hooks'}
        </button>
      )}
      <button class="line" onClick={() => send('toolsConfig')}>
        <Settings2 />
        编辑工具与 Hooks
      </button>
      <button class="line" onClick={() => send('refresh')}>
        <RefreshCw />
        重新扫描
      </button>
    </section>
  )
}
export function Tasks({ s, send, page }: Props) {
  return (
    <section class="settings project">
      {s.todos?.length ? (
        <>
          <h3>任务进度</h3>
          {s.todos.map((t) => (
            <div class={'task-item ' + t.status}>
              <span>{t.status === 'completed' ? '✓' : t.status === 'in_progress' ? '◉' : '○'}</span>
              {t.content}
            </div>
          ))}
        </>
      ) : null}
      <h3>进程与子任务</h3>
      {!s.jobs.length && <p>暂无运行记录。</p>}
      {s.jobs.map((job) => (
        <details key={job.id} open class="tool">
          <summary>
            {job.target ? <Sparkles /> : <Terminal />}
            <span>{job.title}</span>
            <small>
              {job.pending
                ? '等待审批'
                : { running: '运行中', done: '已完成', failed: '失败', stopped: '已停止' }[job.state]}
            </small>
          </summary>
          <pre>{job.output}</pre>
          <div class="inline">
            {job.target && (
              <button
                onClick={() => {
                  page()
                  send('load', { id: job.target })
                }}
              >
                {job.pending ? '查看审批' : '打开会话'}
              </button>
            )}
            {job.state === 'running' && job.canDetach && (
              <button onClick={() => send('detachJob', { id: job.id })}>转到后台</button>
            )}
            {job.state === 'running' && (
              <button onClick={() => send('stopJob', { id: job.id })}>停止任务</button>
            )}
          </div>
        </details>
      ))}
    </section>
  )
}

export function Agents({ s, send, page }: Props) {
  if (!s.trusted)
    return (
      <button class="line" onClick={() => send('openWorkspace')}>
        打开并信任工作区
      </button>
    )
  return (
    <>
      <p>点击将角色附加到下一条消息。在 Agent 模式下，模型也能申请将工作委派给独立子任务。</p>
      {s.project?.agents.map((d) => (
        <button
          key={d.name}
          class="line"
          onClick={() => {
            send('attach', { kind: 'agent', path: d.name })
            page()
          }}
        >
          <Sparkles />
          <span>
            {d.name}
            <small>
              {d.description} · {d.edits ? '逐项审批' : '只读子任务'}
            </small>
          </span>
        </button>
      ))}
    </>
  )
}
export function OutputStyles({ s, send, page }: Props) {
  return (
    <section class="settings">
      {[
        ['default', '默认', '根据问题选择回答长度'],
        ['concise', '简洁', '先给出结论和必要步骤'],
        ['explanatory', '讲解', '说明实现思路、取舍和验证方法'],
      ].map(([key, label, hint]) => (
        <button
          key={key}
          class="line"
          aria-pressed={(s.session.outputStyle || 'default') === key}
          onClick={() => {
            send('outputStyle', { value: key })
            page()
          }}
        >
          <span>
            {label}
            <small>{hint}</small>
          </span>
          {(s.session.outputStyle || 'default') === key && <Check />}
        </button>
      ))}
    </section>
  )
}
export function CommandPolicy({ s, send }: Props) {
  if (!s.trusted)
    return (
      <button class="line" onClick={() => send('openWorkspace')}>
        打开并信任工作区
      </button>
    )
  return (
    <section class="settings">
      <p>
        文件工具限于当前工作区。终端命令以当前用户身份运行，可访问网络和工作区外的文件。每次执行前都需要确认。
      </p>
      <button
        class="line"
        aria-pressed={!!s.session.blockCommands}
        disabled={
          s.phase !== 'idle' ||
          !!s.queue?.length ||
          s.jobs?.some((j) => j.state === 'running') ||
          s.sideThread?.some((t) => t.pending)
        }
        onClick={() => send('blockCommands', { value: !s.session.blockCommands })}
      >
        {s.session.blockCommands ? '允许逐次确认命令' : '禁止本会话运行命令和外部工具'}
      </button>
      <p>此限制同时适用于 Hooks 和新建子任务。请等待会话任务完成后再切换。</p>
    </section>
  )
}
export function ContextUsage({ s, send, page }: Props) {
  const model = s.models.find((m) => 'cloud:' + m.id === s.session.model)
  const tokens = s.estimated ?? 0,
    limit = model?.context ?? 0
  return (
    <section class="settings">
      <p>{model?.name}</p>
      <p>
        上下文约 {tokens.toLocaleString()} / {limit ? limit.toLocaleString() : '未知'} tokens
      </p>
      {limit > 0 && <progress aria-label="上下文占用" value={Math.min(tokens, limit)} max={limit} />}
      <p>在本机提取历史对话摘要并开启新分支。原会话仍可从历史中打开。</p>
      <button
        class="primary"
        disabled={!s.rows.length || s.phase !== 'idle' || !!s.plan}
        onClick={() => {
          send('compact')
          page()
        }}
      >
        压缩上下文
      </button>
    </section>
  )
}
