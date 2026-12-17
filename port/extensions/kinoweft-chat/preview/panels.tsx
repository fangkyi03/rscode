import { Tasks, Agents, OutputStyles, CommandPolicy, ContextUsage } from '../webview/project.tsx'
import { render } from 'preact'
import { SignIn, SignOut, Account } from '../webview/login.tsx'
import type { PublicState } from '../src/types.ts'

const titles: Record<string, string> = {
  commandError: '命令用法',
  agents: 'Agents',
  context: 'Context usage',
  tasks: 'Tasks',
  login: 'KinoWeft',
  logout: 'KinoWeft',
  account: 'Account & usage',
  hooks: 'Hooks',
  mcp: 'MCP servers',
  plugins: 'Manage plugins',
  commands: 'Slash commands',
  style: 'Output styles',
  sandbox: 'Sandbox',
  feedback: 'Report a problem',
  help: 'KinoWeft 帮助',
}
type Send = (type: string, data?: Record<string, unknown>) => void
export function panels(send: Send, insert: (name: string) => void) {
  const dialog = document.createElement('dialog')
  dialog.className = 'kw-panel'
  document.body.append(dialog)
  let name = '',
    state: PublicState,
    warning = ''
  const page = (next = '') => {
    warning = ''
    name = next
    if (!name) {
      dialog.close()
      render(null, dialog)
      document.querySelector<HTMLElement>('[aria-label="Message input"]')?.focus()
      return
    }
    draw()
    if (!dialog.open) dialog.showModal()
    dialog.scrollTop = 0
    dialog.querySelector<HTMLElement>('.primary,button:not(.kw-close)')?.focus()
  }
  dialog.addEventListener('cancel', (e) => {
    e.preventDefault()
    if (state.profile && !state.authBusy) page()
  })
  dialog.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      if ((e.target as Element).matches('textarea,input,select')) return
      const choices = [...dialog.querySelectorAll<HTMLButtonElement>('button:not(.kw-close):enabled')]
      if (choices.length) {
        e.preventDefault()
        choices[
          (choices.indexOf(document.activeElement as HTMLButtonElement) +
            (e.key === 'ArrowDown' ? 1 : -1) +
            choices.length) %
            choices.length
        ].focus()
      }
    }
    e.stopPropagation()
  })
  function draw() {
    if (!name) return
    const s = state,
      props = { s, send, page },
      project = s.project
    const tools = s.toolNames.filter((n) => n.startsWith(name === 'mcp' ? 'mcp:' : 'plugin:'))
    const config = (
      <>
        <button onClick={() => send('toolsConfig')}>编辑 .kinoweft/tools.json</button>
        <button disabled={s.loading} onClick={() => send('refresh')}>
          重新扫描
        </button>
      </>
    )
    const usage = s.usage
    render(
      <>
        <header>
          <strong>{titles[name]}</strong>
          {s.profile && !s.authBusy && (
            <button class="kw-close" aria-label="关闭" onClick={() => page()}>
              ×
            </button>
          )}
        </header>
        {name === 'commandError' ? null : name === 'tasks' ? (
          <Tasks {...props} />
        ) : name === 'login' ? (
          <SignIn {...props} />
        ) : name === 'logout' ? (
          <SignOut {...props} />
        ) : name === 'account' ? (
          <>
            {s.profile?.wallet && <Account {...props} />}
            {usage && (
              <p>
                当前会话 · 输入 {usage.input_tokens} / 输出 {usage.output_tokens} tokens · ¥{usage.paid} ·{' '}
                {usage.free} 积分
              </p>
            )}
          </>
        ) : name === 'feedback' ? (
          <>
            <p>仅生成本地问题报告草稿。请检查内容后自行分享。不会自动发送聊天记录。</p>
            <button
              class="primary"
              onClick={() => {
                send('problemReport')
                page()
              }}
            >
              创建问题报告
            </button>
          </>
        ) : name === 'help' ? (
          <>
            <p>在聊天框中输入 @ 选择项目文件，输入 / 查找命令。按 Shift+Tab 切换审批模式。</p>
            <button onClick={() => page('commands')}>Slash commands</button>
            <button onClick={() => send('openSettings')}>打开 KinoWeft 设置</button>
            <button onClick={() => page('account')}>账户和用量</button>
          </>
        ) : name === 'style' ? (
          <OutputStyles {...props} />
        ) : name === 'context' ? (
          <ContextUsage {...props} />
        ) : name === 'agents' ? (
          <Agents {...props} />
        ) : name === 'commands' ? (
          <>
            {[...(project?.commands || []), ...(project?.skills || [])].map((d) => (
              <button
                onClick={() => {
                  page()
                  insert('/' + d.name + ' ')
                }}
              >
                /{d.name} · {d.description}
              </button>
            ))}
            {[
              'plan',
              'agent',
              'agents',
              'memory',
              'status',
              'permissions',
              'context',
              'compact',
              'fork',
              'export',
              'output-style',
              'sandbox',
              'login',
              'logout',
            ].map((command) => (
              <button
                onClick={() => {
                  page()
                  insert('/' + command + ' ')
                }}
              >
                /{command}
              </button>
            ))}
            <button onClick={() => send('refresh')}>重新扫描项目命令</button>
          </>
        ) : !s.trusted ? (
          <>
            <p>请先打开并信任本机工作区。</p>
            <button onClick={() => send('openWorkspace')}>管理工作区</button>
          </>
        ) : name === 'sandbox' ? (
          <CommandPolicy {...props} />
        ) : (
          <>
            {project?.configError && <p role="alert">{project.configError}</p>}
            {name === 'hooks' ? (
              <>
                {project?.hooks?.length ? (
                  <>
                    {project.hooks.map((h) => (
                      <p>{h}</p>
                    ))}
                    <button
                      aria-pressed={!!s.hookEnabled}
                      disabled={s.phase !== 'idle' || s.session.blockCommands}
                      onClick={() => send('hooks')}
                    >
                      {s.hookEnabled ? '停用本会话 Hooks' : '启用本会话 Hooks'}
                    </button>
                  </>
                ) : (
                  <p>尚未配置 Hooks。</p>
                )}
              </>
            ) : (
              <>
                {tools.length ? (
                  tools.map((n) => <p>{n.slice(n.indexOf(':') + 1)} · 已配置</p>)
                ) : (
                  <p>工作区尚未配置{name === 'mcp' ? ' MCP 服务' : '插件'}。</p>
                )}
                <small>本机使用 stdio 连接，每次调用均需审批。</small>
              </>
            )}
            {config}
          </>
        )}
        {warning && <p role="alert">{warning}</p>}
      </>,
      dialog,
    )
  }
  return {
    page,
    active: () => !!name,
    notify(text: string) {
      warning = text
      draw()
    },
    update(s: PublicState) {
      const old = state
      state = s
      if (!s.profile) {
        if (name !== 'login') page('login')
        else draw()
        return
      }
      if (
        name === 'login' &&
        (!old?.profile || (old.authBusy && !s.authBusy && s.auth?.stage === 'signedIn' && !warning))
      ) {
        page()
        return
      }
      if (name && old?.session.id !== s.session.id) {
        page()
        return
      }
      draw()
    },
  }
}
