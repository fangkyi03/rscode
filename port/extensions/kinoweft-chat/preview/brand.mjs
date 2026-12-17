// Local preview only. Work on the pinned Webview copy, never the installed extension.
import { readFileSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'
import ts from 'typescript'
import { frames, palette } from '../webview/mascot.ts'

const icon = 'data:image/png;base64,' + readFileSync('media/icon.png', 'base64')
const wordmark = `()=>d("div",{children:w("svg",{role:"img","aria-label":"KinoWeft",width:"172",height:"24",viewBox:"0 0 172 24",children:[d("image",{href:"${icon}",x:23,y:0,width:24,height:24}),d("text",{x:54,y:20,fill:"currentColor",fontFamily:"system-ui, sans-serif",fontWeight:700,fontSize:23,letterSpacing:"-.6",children:"KinoWeft"})]})})`
const layers = frames[0].map((path, i) => `d("path",{fill:"${palette[i]}",d:"${path}"})`).join(',')
const mascot = `({width:e=47,height:t=38})=>w("svg",{"aria-hidden":"true",width:e,height:t,viewBox:"0 0 24 16",shapeRendering:"crispEdges",children:[${layers}]})`
export function brand(dir) {
  const file = dir + '/index.js',
    src = readFileSync(file, 'utf8')
  assert.equal(
    createHash('sha256').update(src).digest('hex'),
    '301b56d0882cb4fda5023e7f6eef533d98004e327a4bc5ff611a34adf6acdad0',
  )
  const ast = ts.createSourceFile('index.js', src, ts.ScriptTarget.Latest, true)
  const edits = []
  function replace(node, text) {
    edits.push({ start: node.getStart(ast), end: node.end, text })
  }
  const copy = new Map([
    ['Saves to .claude/settings.local.json (gitignored)', '仅当前账号与项目，保存在本机'],
    ['Saves to ~/.claude/settings.json', '当前账号的所有项目，保存在本机'],
    ['Saves to .claude/settings.json (shared with team)', '共享到 .kinoweft/permissions.json，允许规则需各成员确认'],
    ['Approved for this session only; not saved in a settings file.', '当前会话的默认规则'],
    ['The rule is deleted from its settings file and stops applying to this session once Claude Code has re-read its settings.', '删除后，下次工具调用将按其余规则和当前模式执行。'],
    ['WebFetch','Read(src/**)'],
  ])
  function visit(node) {
    // Mount host-owned controls beside the model pill and the history button.
    if (ts.isCallExpression(node) && node.expression.getText(ast)==='d') {
      const component = node.arguments[0]?.getText(ast)
      if(component==='GU')return replace(node, `w(B,{children:[${node.getText(ast)},d("kw-balance",{"data-footer-overlay":""})]})`)
      if(component==='gpt' && node.getText(ast).includes('ariaLabel:"Session history"'))
        return replace(node, `w(B,{children:[d("kw-settings",{}),${node.getText(ast)}]})`)
    }
    // Handle local slash commands before the composer consumes attachments or queues a model request.
    if (
      ts.isIfStatement(node) &&
      node.expression.getText(ast) === 'Tn' &&
      node.thenStatement.getText(ast).startsWith('{let pn=TVe(kt,')
    ) {
      const start = node.thenStatement.getStart(ast) + 1
      edits.push({
        start,
        end: start,
        text: `if(!window.dispatchEvent(new CustomEvent('kinoweft-command',{detail:kt,cancelable:true}))){Zo("");return;}`,
      })
    }
    // All sign-in screens, including the original runtime's fallback, use the host login flow.
    if (ts.isFunctionDeclaration(node) && node.body) {
      const name = node.name?.text
      if (name === 'BW' || name === 'Wfn')
        return replace(
          node.body,
          `{O(()=>{window.dispatchEvent(new CustomEvent('kinoweft-panel',{detail:'login'}))},[]);return null}`,
        )
      if (name === 'dtn') return replace(node.body, '{return null}')
    }
    if (ts.isStringLiteral(node) && node.text.includes('Claude Code: New Look'))
      return replace(
        node,
        JSON.stringify('请重新加载 KinoWeft 窗口。如果问题仍然存在，请通过帮助菜单报告问题。'),
      )

    if (
      ts.isCaseClause(node) &&
      ts.isStringLiteral(node.expression) &&
      node.parent.parent.expression.getText(ast) === 'Zo(pn.draft),pn.kind'
    ) {
      const target = {
        'design-login': 'login',
        'remote-control': 'help',
        chrome: 'help',
        skills: 'commands',
        sandbox: 'sandbox',
        tasks: 'tasks',
      }[node.expression.text]
      if (typeof target === 'string')
        return replace(
          node,
          `case ${JSON.stringify(node.expression.text)}:window.dispatchEvent(new CustomEvent('kinoweft-panel',{detail:'${target}'}));return;`,
        )
    }
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'sue' &&
      ['e.modified_ms', 'i.modified_ms'].includes(node.arguments[0]?.getText(ast))
    ) {
      return replace(node, `(${node.arguments[0].getText(ast)}?${node.getText(ast)}:"")`)
    }
    if (ts.isMethodDeclaration(node) && node.body) {
      const method = node.name.getText(ast)
      if (['showLogin', 'openFeedbackDialog', 'signOut'].includes(method)) {
        const target = { showLogin: 'login', openFeedbackDialog: 'feedback', signOut: 'logout' }[method]
        return replace(
          node.body,
          `{window.dispatchEvent(new CustomEvent('kinoweft-panel',{detail:'${target}'}))}`,
        )
      }
      if (
        method === 'registerActions' &&
        node.body.getText(ast).includes('this.commandActions.set(r.id,a)')
      ) {
        const body = node.body.getText(ast)
        return replace(
          node.body,
          body.replace(
            'of e){let i=o.get(r.id)',
            `of e){
          if(['design-login','remote-control-at-startup','remote-control-off'].includes(r.id)||['/design-login','/remote-control'].includes(r.label))continue;
          const panel=({"account-usage":"account","hooks-config":"hooks","mcp-config":"mcp","plugins":"plugins","sandbox-settings":"sandbox","browse-slash-commands":"commands","output-style":"style","login":"login","login-alias":"login","logout":"logout","logout-alias":"logout"})[r.id];
          if(typeof panel==='string')a=()=>window.dispatchEvent(new CustomEvent('kinoweft-panel',{detail:panel}));
          let i=o.get(r.id)`,
          ),
        )
      }
    }
    // Keep the installed rule dialog but describe the actual KinoWeft storage and tool syntax.
    if(ts.isStringLiteral(node)) {
      if (copy.has(node.text) && (node.text !== 'WebFetch' || node.pos>2457000 && node.pos<2460000)) return replace(node, JSON.stringify(copy.get(node.text)))
    }
    if (ts.isVariableDeclaration(node) && node.initializer?.getText(ast) === 'n!==null&&!n.managedOnly&&!x')
      return replace(node.initializer, 'n!==null&&!n.readOnly&&!n.managedOnly&&!x')
    if (
      ts.isArrayLiteralExpression(node) &&
      node.elements[0]?.text?.startsWith('Rules and workspace directories come from the running session')
    )
      return replace(
        node,
        `["规则按拒绝、询问、允许的顺序生效。终端命令独立于文件规则，工作区信任和模式限制始终有效。",
        n?.revokeSession && d("button",{type:"button",className:mn.addRuleButton,children:"撤销自动读取",
          onClick:()=>{window.dispatchEvent(new CustomEvent('kinoweft-revoke-read',{detail:n.revokeSession}));t()}})]`,
      )
    // The pinned UI normally emits only plain text. Report actual picker commits
    // separately so typing or pasting an @path cannot grant a workspace read.
    if (
      ts.isPropertyAssignment(node) &&
      node.name.getText(ast) === 'onFileSelect' &&
      node.initializer.getText(ast) === 'Gr'
    ) {
      return replace(
        node.initializer,
        `(file,expand,lines)=>{
        Gr(file,expand,lines)
        if (!(expand && file.type==='directory')) window.dispatchEvent(new CustomEvent('kinoweft-file-choice',{detail:file.path}))
      }`,
      )
    }
    if (ts.isVariableDeclaration(node)) {
      const name = node.name.getText(ast)
      // Use the installed picker's debounced body-search hook in the compact layout too.
      if (name === 'Yo' && node.initializer?.getText(ast)==='Cpt&&b()?Cpt.useSessionsWithText(He,E):void 0')
        return replace(node.initializer, 'Cpt.useSessionsWithText(He,E)')
      if (name === 'c0') return replace(node.initializer, wordmark)
      if (name === 'Xm') return replace(node.initializer, mascot)
      if (name === 'n2') return replace(node.initializer, JSON.stringify(frames))
    }
    if (
      ts.isPropertyAssignment(node) &&
      node.name.getText(ast) === 'children' &&
      node.parent.getText(ast).startsWith('{ref:') &&
      node.parent.getText(ast).includes('viewBox:"0 0 24 16",shapeRendering:"crispEdges"') &&
      node.initializer.getText(ast).startsWith('[d("path",')
    )
      return replace(node.initializer, `[${layers}]`)
    if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node)) {
      const raw = node.getText(ast)
      // Exclude protocol messages, instructions, account identities and third-party product names.
      if ((node.pos >= 637000 && node.pos <= 736000) || (node.pos >= 1458000 && node.pos < 1462000)) return
      // Only change display copy. Lowercase tokens are also used for CSS variables,
      // storage, selectors, filenames, transport identifiers and provider URLs.
      if (/https?:|^['"`]claude\.ai(?:[/'"`]|$)/i.test(raw)) return
      const text = raw
        .replace('Edit CLAUDE.md files', '编辑工作区指令文件')
        .replace('Create ./CLAUDE.md', '创建 ./AGENTS.md')
        .replace('a CLAUDE.md file', 'an AGENTS.md file')
        .replace(/\bCLAUDE\.md\b/g, 'AGENTS.md')
        .replace('Auto-memory', '本会话附带项目记忆')
        .replace(/all edits and deletes this session/g, 'ordinary edits this session')
        .replace(
          'Edits and deletes project files without asking',
          'Allows ordinary edits. Deletions and protected files still require approval',
        )
        .replace(/\bclaude\.ai(?:\/(?:design|code))?\b/g, 'KinoWeft')
        .replace(/\bClaude(?: |\\u00a0)Code\b/g, 'KinoWeft')
        .replace(/\b(?:Claude|Anthropic)\b(?![-.][\w])/g, 'KinoWeft')
      if (raw !== text) replace(node, text)
    }
    ts.forEachChild(node, visit)
  }
  visit(ast)
  assert.equal(edits.filter(e=>e.text.includes('"kw-balance"')).length,3)
  assert.equal(edits.filter(e=>e.text.includes('"kw-settings"')).length,1)
  assert.equal(edits.filter((e) => e.text === `[${layers}]`).length, 2)
  assert.equal(edits.filter((e) => e.text.includes('kinoweft-file-choice')).length, 1)
  assert.equal(edits.filter((e) => e.text.includes('kinoweft-revoke-read')).length, 1)
  assert.ok(edits.some((e) => e.text.startsWith('case "design-login"')))
  assert.ok(
    edits.some((e) => e.text.includes('remote-control-at-startup') && e.text.includes('kinoweft-panel')),
  )
  let out = '',
    last = 0
  for (const e of edits) {
    assert.ok(e.start >= last)
    out += src.slice(last, e.start) + e.text
    last = e.end
  }
  out += src.slice(last)
  assert.ok(!out.includes('Claude Code: New Look') && !out.includes('How do you want to sign in?'))
  assert.ok(out.includes('kinoweft-command'))
  out = out.replace('fN="#c6613f"', 'fN="#5b5ce2"')
  out = out.replace('ep="#d97757",Jln="#be684d",y0="#20110a"', 'ep="#6fe7ff",Jln="#b18cff",y0="#18204d"')
  assert.ok(out.includes('Ask KinoWeft to edit') && out.includes('launch_claude'))
  // Keep the pinned layout, enabling only the host-backed message controls.
  for (const [source, replacement] of [
    ['before:n?.isStoredSummary?n.uuid:void 0,held:[]', 'before:n?.isStoredSummary?n.uuid:n&&window.kwOlder,held:[]'],
    ['b()&&this.config.value?.confined!==!0){if(p)this.queuedWith.selection', 'this.config.value?.confined!==!0){if(p)this.queuedWith.selection'],
    ['if(!Z||!ye||!b())return;return Z.box=', 'if(!Z||!ye)return;return Z.box='],
    ['W$&&b()?d(W$.QueueNote', 'W$?d(W$.QueueNote'],
    ['W$&&p===!0&&te&&b()?d(W$.QueuedActions', 'W$&&p===!0&&te?d(W$.QueuedActions'],
    ['if(n)if(n.selectedText){let p=yRe(n.sourceUri)', 'if(n?.kwId)l.push({type:"text",kwAuto:n.kwId,text:""});else if(n)if(n.selectedText){let p=yRe(n.sourceUri)'],
  ]) {
    assert.equal(out.split(source).length, 2, source)
    out = out.replace(source, () => replacement)
  }
  writeFileSync(file, out)
}
