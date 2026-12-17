import { useLayoutEffect, useRef, useState } from 'preact/hooks'
import { ArrowUpRight, Search } from 'lucide-preact'
import { modelKey, supportedEfforts, type PublicState, type Effort } from '../src/types.ts'
import { EffortControl } from './effort.tsx'

type Props = {
  s: PublicState
  send: (type: string, extra?: Record<string, unknown>) => void
  run: (name: string) => void
}
type Command = [id: string, label: string, keywords?: string]
const sections: [string, Command[]][] = [
  [
    '上下文',
    [
      ['file', '添加文件或图片', 'attach file'],
      ['mention', '引用项目中的文件', 'mention @'],
      ['clear', '清空会话', 'new clear session'],
      ['rewind', '回退', 'rewind'],
      ['export', '导出会话', 'export session'],
    ],
  ],
  [
    '模型',
    [
      ['model', '切换模型', 'switch model'],
      ['effort', '思考强度', 'effort'],
      ['thinking', '思考', 'thinking'],
      ['account', '账户与用量', 'account usage'],
    ],
  ],
  [
    '自定义',
    [
      ['output-style', '输出风格', 'output style'],
      ['mcp', 'MCP 服务器'],
      ['hooks', 'Hooks'],
      ['permissions', '工具与权限', 'permissions'],
      ['status', '运行状态', 'status'],
      ['sandbox', '命令与外部工具限制', 'sandbox'],
      ['commands', '斜杠命令', 'slash commands'],
      ['memory', '项目记忆', 'memory'],
      ['instructions', '项目指令', 'instructions agents.md'],
      ['plugins', '管理插件', 'plugins'],
      ['terminalChat', '在终端中打开 KinoWeft', 'terminal cli'],
    ],
  ],
  [
    '设置',
    [
      ['login', '切换账号', 'switch account login'],
      ['logout', '退出登录', 'sign out logout'],
      ['settings', '常规设置', 'general config settings'],
      ['focus', '精简视图', 'focus view'],
    ],
  ],
  ['支持', [['help', '查看使用帮助', 'help docs']]],
]

// Filtering this palette must leave the composer text, selection and attachments alone.
export function CommandMenu({ s, send, run }: Props) {
  const [query, filter] = useState(''),
    [cursor, move] = useState('')
  const search = useRef<HTMLInputElement>(null),
    list = useRef<HTMLDivElement>(null)
  const model = s.models.find((m) => modelKey(m) === s.session.model),
    levels = supportedEfforts(model)
  const [effort, adjust] = useState(s.effort)
  useLayoutEffect(() => adjust(s.effort), [s.session.model, s.effort])
  const chooseEffort = (level: Effort) => {
    adjust(level)
    send('effort', { model: s.session.model, effort: level })
  }
  const needle = query.trim().replace(/^\//, '').toLowerCase()
  const entries = sections
    .map(([title, commands]) => ({
      title,
      commands: commands.filter(([id, label, tags]) => {
        if (id === 'effort' && levels.length < 2) return false
        if (id === 'thinking' && !levels.includes('none')) return false
        return [title, id, label, tags, id === 'model' ? model?.name : '']
          .join(' ')
          .toLowerCase()
          .includes(needle)
      }),
    }))
    .filter((group) => group.commands.length)
  const ids = entries.flatMap((group) => group.commands.map(([id]) => id))
  const active = cursor || (needle ? ids[0] : '')
  const index = ids.indexOf(active)
  useLayoutEffect(() => {
    search.current?.focus()
  }, [])
  useLayoutEffect(() => {
    if (index >= 0) document.getElementById('action-' + active)?.scrollIntoView({ block: 'nearest' })
    else if (list.current) list.current.scrollTop = 0
  }, [active, index, needle])
  const apply = (id: string) => {
    if (id === 'effort') chooseEffort(levels[(levels.indexOf(effort) + 1) % levels.length])
    else if (id === 'thinking')
      chooseEffort(effort === 'none' ? (levels.includes('medium') ? 'medium' : 'default') : 'none')
    else if (id === 'focus') send('focus', { value: !s.focusMode })
    else run(id)
  }
  return (
    <>
      <div class="session-search">
        <Search />
        <input
          ref={search}
          type="search"
          role="combobox"
          aria-label="筛选命令"
          placeholder="筛选命令…"
          aria-expanded="true"
          aria-autocomplete="list"
          aria-controls="command-actions"
          aria-activedescendant={index >= 0 ? 'action-' + active : undefined}
          value={query}
          onInput={(e) => {
            filter(e.currentTarget.value)
            move('')
          }}
          onKeyDown={(e) => {
            if (e.isComposing || e.keyCode === 229) return
            if (e.key === 'Enter') {
              e.preventDefault()
              if (index >= 0 && !e.repeat) apply(active)
              return
            }
            if (!ids.length) return
            const up = e.key === 'ArrowUp',
              down = e.key === 'ArrowDown'
            if (up || down || (!needle && ['Home', 'End'].includes(e.key))) {
              e.preventDefault()
              move(
                ids[
                  up || down
                    ? index < 0
                      ? up
                        ? ids.length - 1
                        : 0
                      : (index + (up ? -1 : 1) + ids.length) % ids.length
                    : e.key === 'Home'
                      ? 0
                      : ids.length - 1
                ],
              )
            }
          }}
        />
      </div>
      <div id="command-actions" role="menu" aria-label="可用命令" ref={list} class="action-groups">
        {entries.map(({ title, commands }) => (
          <section key={title} role="group" aria-label={title}>
            <div class="menu-title">{title}</div>
            {commands.map(([id, label]) => {
              const props = {
                key: id,
                id: 'action-' + id,
                class: 'command-action' + (active === id ? ' selected' : ''),
                onMouseMove: (e: MouseEvent) => {
                  if (e.movementX || e.movementY) move(id)
                },
              }
              if (id === 'effort')
                return (
                  <div {...props}>
                    <EffortControl
                      key={s.session.model}
                      levels={levels}
                      value={effort}
                      select={chooseEffort}
                    />
                  </div>
                )
              const checked = id === 'focus' ? s.focusMode : id === 'thinking' ? effort !== 'none' : undefined
              return (
                <button
                  {...props}
                  role={checked === undefined ? 'menuitem' : 'menuitemcheckbox'}
                  aria-checked={checked}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => apply(id)}
                >
                  <span>{label}</span>
                  {id === 'model' && <small>{model?.name || '选择模型'}</small>}
                  {id === 'terminalChat' && <ArrowUpRight />}
                  {checked !== undefined && <i aria-hidden="true" />}
                </button>
              )
            })}
          </section>
        ))}
        {!ids.length && <p role="status">没有匹配的命令</p>}
      </div>
      <div class="command-support">
        <button onClick={() => run('problemReport')}>报告问题</button>
        <small>KinoWeft</small>
      </div>
    </>
  )
}

export function ChatHelp({ s, run }: Pick<Props, 's' | 'run'>) {
  return (
    <section class="settings">
      <h3>编写提问</h3>
      <p>输入 @ 选择项目文件，或用加号添加图片。输入 / 查找命令和工作区技能。Shift + Enter 换行。</p>
      <button class="line" onClick={() => run('commands')}>
        浏览斜杠命令
      </button>
      <h3>修改项目</h3>
      <p>
        Shift + Tab 切换权限模式。计划模式下可先审阅方案，确认后再执行。回退只能恢复由编辑工具记录的文件。
      </p>
      <button class="line" onClick={() => run('permissions')}>
        查看工具与权限
      </button>
      <h3>会话</h3>
      <p>在同一会话里切换模型会保留历史。临时追问用 /btw，独立继续用 /fork。使用 /rewind 选择历史提问。</p>
      <button class="line" onClick={() => run('settings')}>
        查看设置与快捷键
      </button>
      <button class="line" onClick={() => run('problemReport')}>
        生成本地问题报告
      </button>
      <small>当前工作区 · {s.workspace || '未打开'}</small>
    </section>
  )
}
