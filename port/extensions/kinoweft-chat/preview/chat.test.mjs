import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { chromium } from 'playwright'
import { permissionRules } from '../src/permissions.ts'

const dist = join(import.meta.dirname, '../.cache/local/dist')
const models = ['GPT Test', 'Claude Sonnet', 'Gemini Test'].map((name, i) => ({
  id: `model-${i}`,
  name,
  efforts: ['low', 'high'],
  provider: 'test',
}))
const initial = {
  workspace: '/demo',
  scope: 'test',
  profile: { user: {} },
  models,
  session: { id: 'one', model: 'cloud:model-0', title: '', mode: 'agent' },
  phase: 'idle',
  rows: [],
  skillNames: [],
  toolNames: [],
}

let browser
after(() => browser?.close())

async function panel(t, width) {
  browser ??= await chromium.launch({ channel: process.env.CHROME_CHANNEL || 'chrome', headless: true })
  const context = await browser.newContext({ viewport: { width, height: 720 } })
  t.after(() => context.close())
  const page = await context.newPage()
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  t.after(() => assert.deepEqual(errors, []))
  page.setDefaultTimeout(5000)
  await page.addInitScript(() => {
    window.sent = []
    window.acquireVsCodeApi = () => ({
      postMessage: (m) => sent.push(m),
      getState: () => undefined,
      setState: () => {},
    })
  })
  await page.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== 'https://preview.invalid') return route.abort()
    if (url.pathname === '/')
      return route.fulfill({
        contentType: 'text/html',
        body: `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'nonce-test'; font-src 'self'; connect-src 'none'"><link rel="stylesheet" href="index.css"></head><body class="vscode-dark"><div id="root"></div><script nonce="test" src="bridge.js" data-entry="index.js"></script></body></html>`,
      })
    return route.fulfill({ path: join(dist, url.pathname) })
  })
  await page.goto('https://preview.invalid/')
  assert.deepEqual(await page.evaluate(() => sent.map((m) => m.type)), ['ready'])
  const update = (patch) =>
    page.evaluate((state) => dispatchEvent(new MessageEvent('message', { data: { type: 'state', state } })), {
      ...initial,
      ...patch,
    })
  return { page, update }
}

test('local extension loads the branded view, with no alternate chat entry', () => {
  const host = readFileSync(join(dist, 'extension.cjs'), 'utf8')
  for (const file of ['bridge.js', 'index.js', 'index.css']) {
    assert.ok(host.includes(file))
    assert.ok(existsSync(join(dist, file)))
  }
  for (const file of ['chat.js', 'chat.css']) {
    assert.ok(!host.includes(file))
    assert.ok(!existsSync(join(dist, file)))
  }
})

test('display copy keeps real project paths, storage keys and theme references intact', () => {
  const js = readFileSync(join(dist, 'index.js'), 'utf8')
  const css = readFileSync(join(dist, 'index.css'), 'utf8')
  assert.doesNotMatch(js, /KinoWeft\.(?:md|ai|com)\b|--app-KinoWeft-|KinoWeft-vscode-/i)
  assert.match(js, /Make an AGENTS\.md/)
  assert.match(js, /claude-vscode-last-model-words/)
  for (const token of ['--app-claude-orange', '--app-claude-clay-button-orange']) {
    assert.ok(js.includes(`var(${token})`))
    assert.ok(css.includes(`${token}: var(--kw-`))
  }
})

test('restoring login is automatic and Escape cancels just the current Google request', async (t) => {
  const { page, update } = await panel(t, 270)
  await update({ profile: null, auth: { stage: 'restoring' } })
  await page.getByText('正在恢复登录…').waitFor()
  assert.equal(await page.locator('.login-screen button').count(), 0)
  const waiting = (attempt) =>
    update({ profile: null, authBusy: true, auth: { stage: 'waiting', attempt, canCopy: true } })
  await waiting('first')
  const field = page.getByLabel('一次性授权码')
  await field.fill('previous')
  await waiting('second')
  assert.equal(await field.inputValue(), '')
  await field.press('Escape')
  await field.press('Escape')
  assert.deepEqual(await page.evaluate(() => sent.filter((m) => m.type === 'cancelLogin')), [
    { type: 'cancelLogin', session: 'one', attempt: 'second' },
  ])
  await update({ profile: null, auth: { stage: 'signedOut' } })
  await page.keyboard.press('Escape')
  await page.getByRole('button', { name: '使用 Google 登录' }).waitFor()
})

test('Google sign-in stays in the KinoWeft host', async (t) => {
  const { page, update } = await panel(t, 340)
  await update({ profile: null })
  const login = page.getByRole('button', { name: '使用 Google 登录' })
  await login.waitFor()
  assert.equal(await page.locator('.login-screen button').count(), 1)
  assert.doesNotMatch(await page.locator('body').innerText(), /Anthropic|Bedrock|Vertex|Claude|恢复已有登录|选择登录方式|本机 CLI/i)
  assert.equal(await login.evaluate((el) => getComputedStyle(el).backgroundColor), 'rgb(91, 92, 226)')
  await login.click()
  assert.equal(await page.evaluate(() => sent.at(-1).type), 'login')
  await update({})
  await page.getByRole('img', { name: 'KinoWeft' }).waitFor()
})

for (const width of [330, 640])
  test(`branding, model list, menu and message integrity at ${width}px`, async (t) => {
    const { page, update } = await panel(t, width)
    await update({})
    await page.getByRole('img', { name: 'KinoWeft' }).waitFor()
    const mark = page.locator('svg[role=img] image')
    assert.match(await mark.getAttribute('href'), /^data:image\/png;base64,/)
    assert.equal(await page.locator('svg[viewBox="0 0 24 16"] path[fill="#6fe7ff"]').count(), 1)
    assert.doesNotMatch(await page.locator('body').innerHTML(), /Claude Code/)
    assert.doesNotMatch(await page.locator('body').innerText(), /CLAUDE\.md|Anthropic/i)
    for (const label of ['New session', 'Session history'])
      await page.getByLabel(label, { exact: true }).waitFor()
    await page.getByTitle('Switch model').click()
    for (const m of models) await page.getByText(m.name, { exact: true }).first().waitFor()
    await page.keyboard.press('Escape')
    const input = page.getByLabel('Message input', { exact: true })
    await input.fill('/')
    await page.getByText('Switch model', { exact: false }).first().waitFor()
    await input.press('Escape')
    await input.fill('Claude Code test')
    await input.press('Enter')
    await page.waitForFunction(() => sent.some((m) => m.type === 'send'))
    assert.deepEqual(
      await page.evaluate(() => sent.filter((m) => m.type === 'send').map((m) => [m.session, m.text])),
      [['one', 'Claude Code test']],
    )
    await update({ phase: 'thinking' })
    await update({ rows: [{ role: 'assistant', id: 'a', text: 'Keep `Claude Code` unchanged' }] })
    await page.getByText('Claude Code', { exact: true }).first().waitFor()
    assert.match(await page.locator('body').innerText(), /Keep Claude Code unchanged/)
  })

test('blank sessions start idle and each model choice stays in the same chat', async (t) => {
  const { page, update } = await panel(t, 390)
  await update({})
  const input = page.getByLabel('Message input', { exact: true })
  await input.waitFor()
  await page.getByLabel('Send message', { exact: true }).waitFor()
  assert.match(await input.getAttribute('data-placeholder'), /KinoWeft/)
  const rows = []
  for (const [i, m] of models.entries()) {
    const session = { ...initial.session, model: `cloud:${m.id}` }
    if (i) {
      await page.getByTitle('Switch model').click()
      await page.getByText(m.name, { exact: true }).last().click()
      await page.waitForFunction(
        (model) => sent.some((a) => a.type === 'model' && a.model === model),
        session.model,
      )
      await update({ session, rows })
    }
    await input.fill(`question ${i}`)
    await input.press('Enter')
    await page.waitForFunction((count) => sent.filter((a) => a.type === 'send').length === count, i + 1)
    rows.push({ id: `u${i}`, role: 'user', text: `question ${i}` })
    await update({ session, rows, phase: 'thinking' })
    await page.getByLabel('Stop', { exact: true }).waitFor()
    rows.push({ id: `a${i}`, role: 'assistant', text: `answer ${i}`, model: session.model })
    await update({ session, rows })
    await page.getByText(`answer ${i}`, { exact: true }).first().waitFor()
    await page.getByLabel('Send message', { exact: true }).waitFor()
  }
  assert.deepEqual(await page.evaluate(() => sent.filter((a) => a.type === 'send').map((a) => a.session)), [
    'one',
    'one',
    'one',
  ])
  for (const i of [0, 1, 2]) assert.equal(await page.getByText(`answer ${i}`, { exact: true }).count(), 1)
})

test('resume one workspace session once, restore its model and start another clean session', async (t) => {
  const { page, update } = await panel(t, 430)
  await update({})
  const session = {
    id: 'two',
    title: 'Earlier chat',
    model: 'cloud:model-1',
    mode: 'agent',
    updated: Date.now(),
    count: 2,
  }
  const rows = [
    { role: 'user', text: 'Earlier question', id: 'u' },
    { role: 'assistant', text: 'Earlier answer', id: 'a' },
  ]
  await page.getByLabel('Session history', { exact: true }).click()
  await page.waitForFunction(() => sent.some((a) => a.type === 'history'))
  await page.evaluate(
    (item) =>
      dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'history',
            request: 'panel',
            token: sent.findLast((a) => a.type === 'history').token,
            session: 'one',
            items: [item],
          },
        }),
      ),
    session,
  )
  await page.getByText(session.title, { exact: true }).first().click()
  await page.waitForFunction(() => sent.some((a) => a.type === 'load'))
  await update({ session, rows })
  await page.getByText('Earlier answer', { exact: true }).waitFor()
  await page.getByLabel('Send message', { exact: true }).waitFor()
  assert.equal(await page.getByTitle('Switch model').innerText(), models[1].name)
  assert.deepEqual(await page.evaluate(() => sent.filter((a) => a.type === 'load').map((a) => a.id)), ['two'])
  await page.getByLabel('New session', { exact: true }).click()
  await page.waitForFunction(() => sent.some((a) => a.type === 'new' && a.session === 'two'))
  await update({ session: { ...initial.session, id: 'three' } })
  await page.getByLabel('Send message', { exact: true }).waitFor()
  assert.doesNotMatch(await page.locator('body').innerText(), /Earlier (question|answer)/)
})

test('a prompt sent during history loading only reaches the new conversation', async (t) => {
  const { page, update } = await panel(t, 420)
  await update({})
  const session = {
    ...initial.session,
    id: 'target',
    title: 'Saved conversation',
    count: 1,
    updated: Date.now(),
  }
  await page.getByLabel('Session history', { exact: true }).click()
  await page.waitForFunction(() => sent.some((a) => a.type === 'history'))
  await page.evaluate(
    (item) =>
      dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'history',
            request: 'panel',
            token: sent.findLast((a) => a.type === 'history').token,
            session: 'one',
            items: [item],
          },
        }),
      ),
    session,
  )
  await page.getByText(session.title, { exact: true }).first().click()
  await page.waitForFunction(() => sent.some((a) => a.type === 'load'))
  const input = page.getByLabel('Message input', { exact: true })
  await input.fill('for target only')
  await input.press('Enter')
  await page.getByText('for target only', { exact: true }).first().waitFor({ state: 'attached' })
  await update({ rows: [{ id: 'private', role: 'assistant', text: 'unrelated previous reply' }] })
  assert.equal(await page.evaluate(() => sent.some((a) => a.type === 'send')), false)
  await update({ session, rows: [{ role: 'assistant', id: 'saved', text: 'Correct thread' }] })
  await page.waitForFunction(() => sent.some((a) => a.type === 'send'))
  assert.deepEqual(
    await page.evaluate(() => sent.filter((a) => a.type === 'send').map((a) => [a.session, a.text])),
    [['target', 'for target only']],
  )
  assert.doesNotMatch(await page.locator('body').innerText(), /unrelated previous reply/)
})

test('model menu follows server order and refreshes without losing the draft', async (t) => {
  const { page, update } = await panel(t, 410)
  const input = page.getByLabel('Message input', { exact: true })
  const menu = page.getByTitle('Switch model')
  const names = async () =>
    page
      .getByText(/^(GPT Test|Claude Sonnet|Gemini Test)$/)
      .evaluateAll((nodes) =>
        nodes.filter((node) => !node.closest('[title="Switch model"]')).map((node) => node.textContent),
      )
  await update({})
  await input.fill('keep this draft')
  await menu.click()
  await page.getByText('Claude Sonnet', { exact: true }).waitFor()
  assert.deepEqual(
    await names(),
    models.map((m) => m.name),
  )
  await update({ models: [models[0], models[2]], catalogVersion: 2 })
  await page.getByText('Claude Sonnet', { exact: true }).waitFor({ state: 'hidden' })
  assert.deepEqual(await names(), ['GPT Test', 'Gemini Test'])
  await page.keyboard.press('Escape')
  assert.equal(await input.innerText(), 'keep this draft')
})

test('only a confirmed picker choice accompanies a prompt, once and only in this session', async (t) => {
  const { page, update } = await panel(t, 390)
  await update({})
  const input = page.getByLabel('Message input', { exact: true })
  await input.fill('explain @sum')
  await page.waitForFunction(() => sent.some((a) => a.type === 'files' && a.query === 'sum'))
  const request = await page.evaluate(() => sent.findLast((a) => a.type === 'files').request)
  await page.evaluate((request) => {
    for (const [session, items] of [
      ['other', ['wrong.ts']],
      ['one', ['src/sum file.ts', 'src/sum-old.ts']],
    ])
      dispatchEvent(new MessageEvent('message', { data: { type: 'files', session, request, items } }))
  }, request)
  await page.getByRole('option').filter({ hasText: 'sum file.ts' }).click()
  assert.match(await input.innerText(), /@"src\/sum file.ts"/)
  await input.press('Enter')
  await page.waitForFunction(() => sent.some((a) => a.type === 'send'))
  assert.deepEqual(await page.evaluate(() => sent.find((a) => a.type === 'send').mentions), [
    'src/sum file.ts',
  ])
  await update({ phase: 'thinking' })
  await update({ rows: [{ role: 'assistant', id: 'a', text: 'read it' }] })
  await page.getByLabel('Send message', { exact: true }).waitFor()
  await input.fill('pasted @"src/sum file.ts" here')
  await input.press('Enter')
  await page.waitForFunction(() => sent.filter((a) => a.type === 'send').length === 2)
  assert.deepEqual(await page.evaluate(() => sent.findLast((a) => a.type === 'send').mentions), [])
})

test('streaming shows deltas before persistence, keeps draft and finalizes just once', async (t) => {
  const { page, update } = await panel(t, 390)
  await update({})
  const input = page.getByLabel('Message input', { exact: true })
  await input.fill('question')
  await input.press('Enter')
  await page.waitForFunction(() => sent.some((a) => a.type === 'send'))
  const rows = [{ role: 'user', id: 'u', text: 'question' }]
  const write = (stream) => update({ phase: 'streaming', stream, rows })
  await write('early portion')
  await page.getByText('early portion', { exact: true }).first().waitFor()
  await input.fill('next draft')
  await write('early portion')
  await write('early portion and final')
  const text = 'early portion and final'
  await page.getByText(text, { exact: true }).first().waitFor()
  rows.push({ role: 'assistant', id: 'a', text })
  await update({ rows, phase: 'streaming', stream: '' })
  await update({ rows, phase: 'idle' })
  await page.getByLabel('Send message', { exact: true }).waitFor()
  assert.equal(await page.getByText(text, { exact: true }).count(), 1)
  assert.equal(await input.innerText(), 'next draft')
})

async function requestReview(t) {
  const { page, update } = await panel(t, 430)
  await update({})
  const input = page.getByLabel('Message input', { exact: true })
  await input.fill('review')
  await input.press('Enter')
  await page.waitForFunction(() => sent.some((a) => a.type === 'send'))
  await update({ phase: 'thinking' })
  return { page, update }
}

test('terminal permission shows the command, refuses a request and approves a later revision', async (t) => {
  const { page, update } = await requestReview(t)
  const pending = { kind: 'command', id: 'cmd1', title: '运行终端命令', detail: 'npm test\n工作目录 demo' }
  await update({ phase: 'approval', pending })
  await page.getByText('npm test', { exact: false }).first().waitFor()
  assert.equal(
    await page.getByRole('button', { name: /Yes$/ }).evaluate((el) => getComputedStyle(el).backgroundColor),
    'rgb(91, 92, 226)',
  )
  await page.getByRole('button', { name: /No$/ }).click()
  await page.waitForFunction(() => sent.some((a) => a.type === 'decide'))
  await update({ phase: 'tool' })
  await update({
    phase: 'approval',
    pending: { ...pending, id: 'cmd2', revision: 2, detail: 'npm run check' },
  })
  await page.getByText('npm run check', { exact: false }).first().waitFor()
  await page.keyboard.press('Enter')
  await page.waitForFunction(() => sent.filter((a) => a.type === 'decide').length === 2)
  assert.deepEqual(
    await page.evaluate(() =>
      sent.filter((a) => a.type === 'decide').map((a) => [a.session, a.id, a.approved, a.revision]),
    ),
    [
      ['one', 'cmd1', false, undefined],
      ['one', 'cmd2', true, 2],
    ],
  )
})

test('ask_user returns the chosen answer to the waiting tool', async (t) => {
  const { page, update } = await requestReview(t)
  await update({
    phase: 'approval',
    pending: { kind: 'question', title: '用哪种语言？', choices: ['中文', '英文'], id: 'ask' },
  })
  await page.getByText('英文', { exact: true }).click()
  await page.getByText('Submit answers', { exact: true }).click()
  await page.waitForFunction(() => sent.some((a) => a.type === 'decide'))
  const choice = await page.evaluate(() => sent.find((a) => a.type === 'decide'))
  assert.equal(choice.note, '英文')
  assert.equal(choice.approved, true)
})

for (const [label, action, auto] of [
  ['manually approve edits', 'execute', false],
  ['auto-accept edits', 'execute', true],
  ['keep planning', 'discuss', false],
  ['feedback', 'feedback', false],
])
  test(`plan review routes ${label} to the active plan`, async (t) => {
    const { page, update } = await requestReview(t)
    const rows = [{ role: 'assistant', id: 'p1', text: 'Plan one step' }]
    await update({
      phase: 'idle',
      rows,
      session: { ...initial.session, mode: 'plan' },
      plan: { id: 'p1', comments: [] },
    })
    await page.getByText('Accept this plan?', { exact: false }).waitFor()
    if (action === 'feedback') {
      const note = page.getByLabel('Tell KinoWeft what to do instead')
      await note.fill('Revise it')
      await note.press('Enter')
    } else await page.getByText(label, { exact: false }).first().click()
    await page.waitForFunction(() => sent.some((a) => a.type === 'planReview'))
    const actions = await page.evaluate(() =>
      sent.filter((a) => a.type === 'planReview' || a.type === 'mode'),
    )
    assert.deepEqual(actions, [
      {
        type: 'planReview',
        session: 'one',
        id: 'p1',
        action,
        acceptEdits: auto,
        note: action === 'feedback' ? 'Revise it' : '',
      },
    ])
    await update({ phase: action === 'discuss' ? 'idle' : 'thinking', rows })
  })

test('read results appear in a tool row with a working workspace link instead of assistant text', async (t) => {
  const { page, update } = await requestReview(t)
  const rows = [
    {
      role: 'tool',
      tool: 'read_file',
      id: 'read1',
      call: JSON.stringify({ path: 'src/sum.ts' }),
      text: 'const rawContent = 1',
    },
  ]
  await update({ phase: 'tool', rows })
  await page.getByText('sum.ts', { exact: false }).first().waitFor()
  rows.push({ role: 'assistant', id: 'a', text: 'All done' })
  await update({ rows })
  await page.getByText('All done', { exact: true }).first().waitFor()
  await page.getByText('sum.ts', { exact: false }).first().click()
  await page.waitForFunction(() => sent.some((a) => a.type === 'openWorkspaceFile'))
  assert.equal(await page.evaluate(() => sent.find((a) => a.type === 'openWorkspaceFile').path), 'src/sum.ts')
  assert.doesNotMatch(await page.locator('body').innerText(), /rawContent/)
})

test('free-form answers go to the waiting question without sending another prompt', async (t) => {
  const { page, update } = await requestReview(t)
  await update({ phase: 'approval', pending: { kind: 'question', title: '项目名称？', id: 'q' } })
  await page.getByText('Other', { exact: true }).click()
  await page.getByLabel('Type your answer…').fill('我的项目')
  await page.getByText('Submit answers', { exact: true }).click()
  await page.waitForFunction(() => sent.some((a) => a.type === 'decide'))
  assert.deepEqual(
    await page.evaluate(() => sent.filter((a) => a.type === 'decide').map((a) => [a.id, a.approved, a.note])),
    [['q', true, '我的项目']],
  )
  assert.equal(await page.evaluate(() => sent.filter((a) => a.type === 'send').length), 1)
})

const edit = {
  kind: 'edit',
  id: 'edit-1',
  title: '修改 src/sum.ts',
  path: 'src/sum.ts',
  detail: '请核对差异',
  diff: '--- a/src/sum.ts\n+++ b/src/sum.ts\n@@ -1 +1 @@\n-old\n+new\n@@ -22 +22 @@\n-last\n+final\n',
  canAcceptEdits: true,
  hunks: 2,
}

test('edit card opens the workspace diff and approves only the current selection and revision', async (t) => {
  const { page, update } = await requestReview(t)
  await update({ phase: 'approval', pending: edit })
  await page.getByText('Make this edit to sum.ts?', { exact: false }).first().waitFor()
  await page.waitForFunction(() => sent.some((a) => a.type === 'preview'))
  assert.equal(await page.evaluate(() => sent.filter((a) => a.type === 'decide').length), 0)
  await update({ phase: 'approval', pending: { ...edit, revision: 2, selected: [1] } })
  await page.getByText('Yes, allow ordinary edits this session', { exact: false }).click()
  await page.waitForFunction(() => sent.some((a) => a.type === 'decide'))
  const actions = await page.evaluate(() => sent.filter((a) => ['preview', 'decide'].includes(a.type)))
  assert.deepEqual(
    actions.map((a) => [a.type, a.id]),
    [
      ['preview', 'edit-1'],
      ['decide', 'edit-1'],
    ],
  )
  assert.equal(actions[1].approved, true)
  assert.equal(actions[1].revision, 2)
  assert.deepEqual(actions[1].selected, [1])
  assert.equal(actions[1].acceptEdits, true)
  assert.equal(actions[1].replacement, undefined)
})

test('creating a protected file allows one decision and never broadens session permissions', async (t) => {
  const { page, update } = await requestReview(t)
  await update({
    phase: 'approval',
    pending: {
      ...edit,
      id: 'write',
      path: 'package.json',
      canAcceptEdits: false,
      diff: '--- /dev/null\n+++ b/package.json\n@@ -0,0 +1 @@\n+{}\n',
    },
  })
  await page.waitForFunction(() => sent.some((a) => a.type === 'preview'))
  assert.equal(await page.evaluate(() => sent.filter((a) => a.type === 'decide').length), 0)
  assert.doesNotMatch(await page.locator('body').innerText(), /allow ordinary edits|allow all edits/)
  await page.getByRole('button', { name: /Yes$/ }).click()
  await page.waitForFunction(() => sent.some((a) => a.type === 'decide'))
  const decisions = await page.evaluate(() => sent.filter((a) => a.type === 'decide'))
  assert.equal(decisions.length, 1)
  assert.equal(decisions[0].approved, true)
  assert.equal(decisions[0].acceptEdits, undefined)
})

test('multiple choices and a custom answer are submitted together exactly once', async (t) => {
  const { page, update } = await requestReview(t)
  await update({
    phase: 'approval',
    pending: {
      id: 'multiple',
      kind: 'question',
      choices: ['中文', '英文'],
      title: '支持的语言？',
      multiSelect: true,
    },
  })
  for (const label of ['中文', '英文', 'Other']) await page.getByText(label, { exact: true }).click()
  assert.equal(
    await page
      .locator('[class*=checkboxChecked_]')
      .first()
      .evaluate((el) => getComputedStyle(el).backgroundColor),
    'rgb(91, 92, 226)',
  )
  await page.getByLabel('Type your answer…').fill('日语')
  assert.equal(await page.evaluate(() => sent.filter((a) => a.type === 'decide').length), 0)
  await page.getByText('Submit answers', { exact: true }).click()
  await page.waitForFunction(() => sent.some((a) => a.type === 'decide'))
  assert.deepEqual(
    await page.evaluate(() => sent.filter((a) => a.type === 'decide').map((a) => [a.id, a.approved, a.note])),
    [['multiple', true, '中文, 英文, 日语']],
  )
})

async function openIndex(t) {
  const { page, update } = await panel(t, 430)
  await update({})
  await page.getByLabel('Session history', { exact: true }).click()
  await page.waitForFunction(() => sent.some((a) => a.type === 'history'))
  await page.evaluate(() => {
    const items = [
      { id: 'two', title: 'Saved work', updated: Date.now(), count: 2 },
      { id: 'three', title: 'Archived work', archived: true, updated: Date.now(), count: 1 },
    ]
    dispatchEvent(
      new MessageEvent('message', {
        data: {
          type: 'history',
          request: 'panel',
          token: sent.findLast((a) => a.type === 'history').token,
          session: 'one',
          items,
        },
      }),
    )
  })
  await page.getByText('Saved work', { exact: true }).waitFor()
  return { page, update }
}
async function completeOperation(page, type, error, result) {
  await page.waitForFunction((type) => sent.some((a) => a.type === type && a.panelRequest), type)
  return page.evaluate(
    ({ type, error, result }) => {
      const action = sent.findLast((a) => a.type === type)
      dispatchEvent(
        new MessageEvent('message', {
          data: { type: 'panelResult', request: action.panelRequest, error, result },
        }),
      )
      return action
    },
    { type, error, result },
  )
}

test('single archive and unarchive use the selected history row without switching chats', async (t) => {
  const { page } = await openIndex(t)
  await page.getByText('Saved work', { exact: true }).hover()
  await page.getByTitle('Archive session', { exact: true }).click()
  const archive = await completeOperation(page, 'sessions')
  assert.deepEqual([archive.session, archive.ids, archive.op], ['one', ['two'], 'archive'])
  await page.getByText('Archived sessions', { exact: true }).click()
  const row = page.locator('#sessions-list-row-three')
  await row.hover()
  await row.getByTitle('Unarchive session', { exact: true }).click()
  await page.waitForFunction(() => sent.some((a) => a.op === 'restore'))
  const restore = await completeOperation(page, 'sessions')
  assert.deepEqual([restore.session, restore.ids, restore.op], ['one', ['three'], 'restore'])
  assert.equal(await page.evaluate(() => sent.some((a) => a.type === 'load' || a.type === 'new')), false)
})

test('a rejected archive or rename restores the previous title and row', async (t) => {
  const { page } = await openIndex(t)
  const row = page.locator('#sessions-list-row-two')
  await row.hover()
  await row.getByTitle('Archive session', { exact: true }).click()
  await completeOperation(page, 'sessions', '仍有任务')
  await row.hover()
  await row.getByTitle('Rename session', { exact: true }).click()
  await page.keyboard.type('Changed')
  await page.keyboard.press('Enter')
  const rename = await completeOperation(page, 'renameSession', '标题已更改')
  assert.deepEqual([rename.id, rename.previous, rename.title], ['two', 'Saved work', 'Changed'])
  await page.getByText('Saved work', { exact: true }).first().waitFor()
  assert.equal(await page.getByText('Changed', { exact: true }).count(), 0)
})

test('a declined switch never replays the deferred prompt into the previous session', async (t) => {
  const { page, update } = await openIndex(t)
  await page.getByText('Saved work', { exact: true }).click()
  await page.waitForFunction(() => sent.some((a) => a.type === 'load'))
  const input = page.getByLabel('Message input', { exact: true })
  await input.fill('intended for two')
  await input.press('Enter')
  await completeOperation(page, 'load', '会话未在此窗口打开')
  await update({ rows: [{ id: 'old', role: 'assistant', text: 'previous reply' }] })
  await update({ session: { ...initial.session, id: 'two' } })
  await page.getByLabel('Send message', { exact: true }).waitFor()
  assert.equal(await page.evaluate(() => sent.some((a) => a.type === 'send')), false)
})

for (const [width, name, wrap] of [
  [300, 'GPT-6.3 Astro ' + 'Ultra'.repeat(18), true],
  [415, 'GPT-6.3 Astro ' + 'VeryLongModel'.repeat(5), true],
  [640, 'GPT Test', false],
])
  test(`model text and effort controls fit in the popup at ${width}px`, async (t) => {
    const { page, update } = await panel(t, width)
    await update({ models: [{ ...models[0], name }, models[1]] })
    await page.getByTitle('Show command menu (/)').click()
    const row = page.getByText('Switch model', { exact: true }).locator('../..')
    const model = row.getByText(name, { exact: true })
    await model.waitFor()
    const layout = await model.evaluate((el) => {
      const menu = el.closest('[class^="commandList_"]')
      const label = el.previousElementSibling.firstElementChild
      const bounds = menu.getBoundingClientRect()
      const controls = [
        label,
        el,
        menu.querySelector('[title="Click or drag to set effort level"]'),
        menu.querySelector('[title="Toggle extended thinking mode"]').lastElementChild,
      ]
      return {
        overflow: menu.scrollWidth - menu.clientWidth,
        wrapped: el.getBoundingClientRect().top >= label.getBoundingClientRect().bottom,
        fits: controls.every((control) => {
          const box = control.getBoundingClientRect()
          return (
            box.width > 0 &&
            box.left >= bounds.left &&
            box.right <= bounds.right + 1 &&
            control.scrollWidth <= control.clientWidth + 1 &&
            control.scrollHeight <= control.clientHeight + 1
          )
        }),
      }
    })
    assert.deepEqual(layout, { overflow: 0, wrapped: wrap, fits: true })
    await row.click()
    const option = page.getByRole('option').filter({ hasText: name })
    await option.waitFor()
    assert.equal(
      await option.evaluate(
        (el) =>
          el.scrollWidth <= el.clientWidth &&
          el.lastElementChild.getBoundingClientRect().right <= el.getBoundingClientRect().right,
      ),
      true,
    )
    await page.getByRole('option').filter({ hasText: models[1].name }).click()
    await page.waitForFunction(() => sent.some((m) => m.type === 'model' && m.model === 'cloud:model-1'))
  })

test('Permissions shows session rules and revokes automatic reading on this session only', async (t) => {
  const { page, update } = await panel(t, 340)
  const open = async (readApproved) => {
    const mode = readApproved ? 'edits' : 'plan'
    const options = { trusted: true, readApproved, cliReady: true, tools: true, mode, external: true }
    await update({
      ...options,
      workspaceRoot: '/demo/project',
      session: { ...initial.session, mode },
      permissionRules: permissionRules(options),
    })
    await page.getByTitle('Show command menu (/)').click()
    await page.getByText('Permissions', { exact: true }).click()
    await page.waitForFunction(count=>sent.filter(m=>m.type==='permissionList').length===count,readApproved?1:2)
    await completeOperation(page,'permissionList',undefined,{rules:[],version:'initial'})
    await page.getByText('/demo/project', { exact: true }).waitFor()
    assert.doesNotMatch(
      await page.locator('body').innerText(),
      /此操作尚未连接|Enterprise managed|Couldn’t load/,
    )
  }
  await open(true)
  await page.getByText('Allow (2)', { exact: true }).waitFor()
  await page.getByRole('button', { name: '撤销自动读取' }).click()
  assert.deepEqual(await page.evaluate(() => sent.filter((m) => m.type === 'revoke')), [
    { type: 'revoke', session: 'one' },
  ])
  await open(false)
  await page.getByText('Deny (4)', { exact: true }).waitFor()
  assert.equal(await page.getByRole('button', { name: '撤销自动读取' }).count(), 0)
})

const sampleChat = {
  trusted: true,
  memory: 'saved memory',
  estimated: 4096,
  jobs: [],
  models: [{ ...models[0], context: 65536 }],
  project: {
    rules: [],
    hooks: [],
    agents: [{ name: 'review', description: '审查' }],
    commands: [],
    skills: [],
  },
  rows: [
    { role: 'user', id: 'u1', text: 'first question' },
    { role: 'assistant', id: 'a1', text: 'first answer' },
  ],
}
async function slash(page, command) {
  const input = page.getByLabel('Message input', { exact: true })
  await input.fill(command)
  await input.press('Enter')
}

test('typed /logout returns to Google sign-in without a document navigation', async (t) => {
  const { page, update } = await panel(t, 320)
  await update({ ...sampleChat, auth: { stage: 'signedIn' } })
  const input = page.getByLabel('Message input', { exact: true })
  await input.click()
  await page.keyboard.type('/logout', { delay: 40 })
  await page.keyboard.press('Enter')
  await page.getByRole('button', { name: '确认退出' }).click()
  assert.deepEqual(await page.evaluate(() => sent.filter(m => ['send','logout'].includes(m.type)).map(m => m.type)), ['logout'])
  await update({ ...sampleChat, auth: { stage: 'signingOut' } })
  await page.getByText('正在退出登录…').waitFor()
  const guest = { profile: null, scope: 'guest', session: { ...initial.session, id: 'guest-session' } }
  await update({ ...guest, auth: { stage: 'restoring' } })
  await update({ ...guest, auth: { stage: 'signedOut' } })
  await page.getByRole('button', { name: '使用 Google 登录' }).click()
  assert.equal(await input.isVisible(), false)
  assert.deepEqual(await page.evaluate(() => sent.at(-1)), { type: 'login', session: 'guest-session' })
})

test('signed-in /login and menu switch account both invoke the host, including on a light theme', async (t) => {
  const { page, update } = await panel(t, 320)
  await page.evaluate(() => (document.body.className = 'vscode-light'))
  await update({ ...sampleChat, profile: { user: { email: 'sample@example.invalid' } } })
  await slash(page, '/login')
  const login = page.getByRole('button', { name: '使用 Google 登录' })
  await login.waitFor()
  assert.doesNotMatch(
    await page.locator('body').innerText(),
    /Anthropic|Claude|Bedrock|Foundry|Vertex|Subscription|Console/i,
  )
  assert.equal(await login.evaluate((el) => getComputedStyle(el).color), 'rgb(255, 255, 255)')
  assert.equal(await login.evaluate((el) => getComputedStyle(el).backgroundColor), 'rgb(75, 80, 204)')
  await page.getByText('取消切换').click()
  await page.getByTitle('Show command menu (/)').click()
  await page.getByText('Switch account', { exact: true }).click()
  await login.click()
  assert.deepEqual(await page.evaluate(() => sent.filter((m) => ['login', 'send'].includes(m.type))), [
    { session: 'one', type: 'login' },
  ])
})

test('output style, command restrictions and context actions stay local', async (t) => {
  const { page, update } = await panel(t, 320)
  await update(sampleChat)
  await slash(page, '/output-style')
  await page.getByRole('button', { name: /简洁/ }).click()
  await slash(page, '/sandbox')
  await page.getByRole('button', { name: /禁止本会话/ }).click()
  await page.keyboard.press('Escape')
  await slash(page, '/context')
  const meter = page.getByRole('progressbar')
  assert.equal(await meter.getAttribute('value'), '4096')
  await page.keyboard.press('Escape')
  await slash(page, '/compact')
  await page.waitForFunction(() => sent.some((m) => m.type === 'compact'))
  assert.deepEqual(
    await page.evaluate(() =>
      sent.filter((m) => ['outputStyle', 'blockCommands', 'send', 'compact'].includes(m.type)),
    ),
    [
      { type: 'outputStyle', session: 'one', value: 'concise' },
      { type: 'blockCommands', session: 'one', value: true },
      { type: 'compact', session: 'one' },
    ],
  )
})

test('local project memory editor saves the displayed revision and refreshes after the host confirms', async (t) => {
  const { page, update } = await panel(t, 380)
  await update(sampleChat)
  await slash(page, '/memory')
  await page.getByText('项目记忆', { exact: true }).click()
  await page.getByText('Edit', { exact: true }).click()
  const editor = page.locator('textarea:visible').first()
  assert.equal(await editor.inputValue(), 'saved memory')
  await editor.fill('new memory')
  await page.getByText('Save', { exact: true }).click()
  await page.waitForFunction(() => sent.some((m) => m.type === 'memorySave'))
  await update({ ...sampleChat, memory: 'new memory' })
  const saved = await completeOperation(page, 'memorySave')
  assert.deepEqual([saved.session, saved.previous, saved.value], ['one', 'saved memory', 'new memory'])
  await page.getByText('new memory', { exact: true }).waitFor()
  assert.equal(await page.evaluate(() => sent.some((m) => ['memoryUse', 'send'].includes(m.type))), false)
})

test('side questions and exports receive the host result without creating a normal prompt', async (t) => {
  const { page, update } = await panel(t, 400)
  await update(sampleChat)
  await slash(page, '/btw why')
  const side = await completeOperation(page, 'side', undefined, 'side reply')
  assert.equal(side.text, 'why')
  await page.getByText('side reply', { exact: true }).first().waitFor()
  await page.keyboard.press('Escape')
  await slash(page, '/export')
  await completeOperation(page, 'exportText', undefined, '# Transcript')
  await page.getByRole('button', { name: 'Save to file' }).click()
  await completeOperation(page, 'export')
  assert.equal(await page.evaluate(() => sent.some((m) => m.type === 'send')), false)
})

test('/fork opens the host-created checkpoint once and waits for the new session before sending', async (t) => {
  const { page, update } = await panel(t, 385)
  await update(sampleChat)
  const child = { ...initial.session, id: 'child', title: 'branch', updated: Date.now(), count: 2 }
  await page.waitForFunction(() => sent.some((m) => m.type === 'history'))
  await page.evaluate(
    (item) =>
      dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'history',
            request: 'panel',
            session: 'one',
            token: sent.findLast((m) => m.type === 'history').token,
            items: [item],
          },
        }),
      ),
    initial.session,
  )
  await slash(page, '/fork')
  const fork = await completeOperation(page, 'forkSession', undefined, child)
  assert.deepEqual([fork.id, fork.session], ['a1', 'one'])
  await page.waitForFunction(() => sent.filter((m) => m.type === 'history').length === 2)
  await page.evaluate(
    (items) =>
      dispatchEvent(
        new MessageEvent('message', {
          data: {
            type: 'history',
            request: 'panel',
            session: 'one',
            token: sent.findLast((m) => m.type === 'history').token,
            items,
          },
        }),
      ),
    [child, initial.session],
  )
  await page.waitForFunction(() => sent.some((m) => m.type === 'load' && m.id === 'child'))
  await update({ ...sampleChat, session: child })
  await page.getByText('first answer', { exact: true }).waitFor()
  await slash(page, 'next question')
  await page.waitForFunction(() => sent.some((m) => m.type === 'send'))
  assert.deepEqual(
    await page.evaluate(() => sent.filter((m) => m.type === 'send').map((m) => [m.session, m.text])),
    [['child', 'next question']],
  )
})

test('local command arguments do not reach the model and agent prompts still work', async (t) => {
  const { page, update } = await panel(t, 365)
  await update({ ...sampleChat, models })
  for (const text of ['/login hello', '/compact instructions']) {
    await slash(page, text)
    await page.getByText(/不接受参数/).waitFor()
    await page.keyboard.press('Escape')
  }
  await slash(page, '/output-style concise')
  await slash(page, '/effort high')
  await slash(page, '/model model-1')
  assert.deepEqual(
    await page.evaluate(() =>
      sent
        .filter((m) => ['model', 'effort', 'outputStyle', 'send'].includes(m.type))
        .map((m) => [m.type, m.value || m.effort || m.model]),
    ),
    [
      ['outputStyle', 'concise'],
      ['effort', 'high'],
      ['model', 'cloud:model-1'],
    ],
  )
  await slash(page, '/agent explain')
  await page.waitForFunction(() => sent.some((m) => m.type === 'send'))
  assert.deepEqual(await page.evaluate(() => sent.filter((m) => m.type === 'send').map((m) => m.text)), [
    '/agent explain',
  ])
})

test('compact replaces visible history and sends the next message to the summary branch', async (t) => {
  const { page, update } = await panel(t, 370)
  await update(sampleChat)
  await slash(page, '/compact')
  await page.waitForFunction(() => sent.some((m) => m.type === 'compact'))
  await update({
    ...sampleChat,
    session: { ...initial.session, id: 'child', title: 'Compact story' },
    rows: [{ role: 'assistant', text: 'new summary', id: 'abc' }],
  })
  await page.getByText('new summary', { exact: true }).waitFor()
  assert.doesNotMatch(await page.locator('body').innerText(), /first question|first answer/)
  await slash(page, 'continue')
  await page.waitForFunction(() => sent.some((m) => m.type === 'send'))
  assert.equal(await page.evaluate(() => sent.find((m) => m.type === 'send').session), 'child')
})

test('rewind previews a live message, then requests approval against that checkpoint only', async (t) => {
  const { page, update } = await panel(t, 395)
  await update({})
  await slash(page, 'live question')
  await page.waitForFunction(() => sent.some((m) => m.type === 'send'))
  const id = await page.evaluate(() => sent.find((m) => m.type === 'send').messageId)
  assert.match(id, /^[a-f0-9-]{36}$/)
  const rows = [
    { id, role: 'user', text: 'live question' },
    { id: 'a1', role: 'assistant', text: 'done' },
  ]
  await update({ phase: 'thinking', rows: rows.slice(0, 1) })
  await update({ rows })
  await page.getByText('done', { exact: true }).waitFor()
  await slash(page, '/rewind')
  await page.getByText('live question', { exact: true }).last().click()
  const req = await completeOperation(page, 'rewindFiles', undefined, {
    canRewind: true,
    filesChanged: ['example.ts'],
    checkpoint: 'v1',
    insertions: 2,
    deletions: 3,
  })
  assert.deepEqual([req.session, req.id, req.dryRun], ['one', id, true])
  await page.getByText('example.ts', { exact: true }).waitFor()
  await page.getByRole('button', { name: /Code only/ }).click()
  await page.getByRole('button', { name: /1Rewind/ }).click()
  await page.waitForFunction(() => sent.some((m) => m.type === 'rewindFiles' && !m.dryRun))
  const pending = {
    kind: 'undo',
    id: 'undo',
    title: '撤销 1 处修改',
    detail: '撤销文件更改',
    diff: '-old\n+new',
  }
  await update({ rows, phase: 'approval', pending })
  await page.getByRole('button', { name: /No$/ }).click()
  await page.waitForFunction(() => sent.some((m) => m.type === 'decide' && !m.approved && m.id === 'undo'))
  const apply = await completeOperation(page, 'rewindFiles', '已取消撤销')
  assert.deepEqual([apply.id, apply.dryRun, apply.checkpoint], [id, false, 'v1'])
  assert.equal(await page.evaluate(() => sent.some((m) => m.type === 'forkSession')), false)
})

for (const [theme, background, foreground] of [
  ['dark', 'rgb(91, 92, 226)', 'rgb(244, 246, 255)'],
  ['light', 'rgb(75, 80, 204)', 'rgb(255, 255, 255)'],
])
  test(`enabled send button uses the ${theme} theme palette`, async (t) => {
    const { page, update } = await panel(t, 330)
    await page.evaluate((theme) => (document.body.className = 'vscode-' + theme), theme)
    await update(sampleChat)
    await page.getByLabel('Message input', { exact: true }).fill('draft')
    const button = page.getByRole('button', { name: 'Send message' })
    await page.waitForFunction(() => document.querySelector('[aria-label="Send message"]:enabled'))
    assert.deepEqual(
      await button.evaluate((el) => [
        getComputedStyle(el).backgroundColor,
        getComputedStyle(el.querySelector('svg')).color,
      ]),
      [background, foreground],
    )
  })

test('MCP and plugin panels use the current session and never submit a model turn', async (t) => {
  const {page,update}=await panel(t,290)
  const key='mcp:local', data={...sampleChat,cliReady:true,toolNames:[key,'plugin:extra']}
  await update(data)
  await slash(page,'/mcp')
  const dialog=page.locator('dialog[open]')
  await dialog.getByText('检查工具').click()
  await update({...data,toolCheck:{key,status:'failed',reason:'MCP 请求失败'}})
  await dialog.getByText('重试').click()
  await update({...data,toolCheck:{key,status:'ready',tools:[{name:'search',description:'查找项目文件'}]}})
  await dialog.getByText('查找项目文件').waitFor()
  await dialog.getByRole('switch',{name:'MCP local'}).click()
  await update({...data,session:{...initial.session,disabledTools:[key]}})
  assert.equal(await dialog.getByRole('switch').getAttribute('aria-checked'),'false')
  assert.equal(await dialog.getByText('检查工具').count(),0)
  await page.keyboard.press('Escape');await slash(page,'/plugins')
  await dialog.getByRole('switch',{name:'插件 extra'}).click()
  assert.deepEqual(await page.evaluate(()=>sent.filter(m=>['toolEnabled','inspectTool','send'].includes(m.type))),[
    {type:'inspectTool',session:'one',id:key},{type:'inspectTool',session:'one',id:key},
    {type:'toolEnabled',session:'one',id:key,value:false},{type:'toolEnabled',session:'one',id:'plugin:extra',value:false},
  ])
})

for (const width of [270, 390, 720]) test(`inline wallet and native settings stay accessible at ${width}px`,async t=>{
  const {page,update}=await panel(t,width)
  const profile={user:{email:'test@example.invalid'},wallet:{paid:3,free:0,streak:3,checked_in:false}}
  await update({profile})
  await page.getByRole('button',{name:'聊天设置',exact:true}).click()
  await slash(page,'/settings')
  await page.waitForFunction(()=>sent.filter(m=>m.type==='openSettings').length===2)
  await page.getByLabel('剩余 0 积分',{exact:false}).click()
  await page.getByText('免费积分',{exact:false}).waitFor()
  await page.keyboard.press('Escape')
  const claim=page.getByRole('button',{name:'签到领积分',exact:true})
  await claim.click()
  await update({profile,claiming:true})
  assert.ok(await page.getByRole('button',{name:'领取中'}).isDisabled())
  await update({profile:{...profile,wallet:{...profile.wallet,checked_in:true,free:120.25}}})
  await page.getByLabel('剩余 120.25 积分',{exact:false}).waitFor()
  const done=page.getByRole('button',{name:'今日已签到'})
  assert.ok(await done.isDisabled())
  for(const target of [done,page.getByTitle('Switch model'),page.locator('button[type=submit]').last()]){
    const box=await target.boundingBox()
    assert.ok(box && box.x>=0 && box.x+box.width<=width && box.width>12,JSON.stringify(box))
  }
  assert.deepEqual(await page.evaluate(()=>sent.filter(m=>['checkin','send'].includes(m.type)).map(m=>m.type)),['checkin'])
})

test('live native transcript width updates the composer without resetting input', async t => {
  const { page, update } = await panel(t, 1500)
  await update({ transcriptWidth: 768 })
  const input = page.getByLabel('Message input', { exact: true })
  await input.fill('保留草稿')
  const rows=[{role:'assistant',id:'reply',text:'响应测试'}]
  await update({transcriptWidth:768,rows})
  for (const width of [768, 960, 1280]) {
    await update({ transcriptWidth: width, focusMode: true, rows })
    await page.waitForFunction(w => document.querySelector('[aria-label="Message input"]')?.closest('[class^=inputWrapper_]')?.getBoundingClientRect().width === w, width)
    assert.equal((await page.locator('[class^="turn_07S1Yg"]').first().boundingBox()).width, width)
    assert.match(await input.innerText(), /保留草稿/)
  }
})

test('bookmark button saves and removes the selected assistant reply without a new turn',async t=>{
  const {page,update}=await panel(t,420)
  await update(sampleChat)
  await page.getByText('first answer',{exact:true}).hover()
  const add=page.getByRole('button',{name:'Bookmark response',exact:true})
  await add.click()
  const action=await completeOperation(page,'bookmark',undefined,[{uuid:'a1',addedAt:123,writtenAt:100}])
  assert.equal(action.id,'a1');assert.equal(action.session,'one');assert.equal(action.value,true)
  await page.getByRole('button',{name:'Remove bookmark',exact:true}).click()
  await page.waitForFunction(()=>sent.filter(m=>m.type==='bookmark').length===2)
  const remove=await completeOperation(page,'bookmark',undefined,[])
  assert.equal(remove.id,'a1');assert.equal(remove.value,false)
  await add.waitFor()
  assert.equal(await page.evaluate(()=>sent.some(m=>m.type==='send')),false)
})

test('session picker includes body-only hits and drops them when the search is cleared', async t=>{
  const {page}=await openIndex(t)
  const field=page.locator('input:visible').first()
  await field.fill('检索记录')
  const search=await completeOperation(page,'searchSessions',undefined,[{id:'two',line:'找到检索记录'}])
  assert.equal(search.query,'检索记录')
  await page.getByText('Saved work',{exact:true}).waitFor()
  await field.fill('other text')
  await page.getByText('Saved work',{exact:true}).waitFor({state:'hidden'})
  await field.fill('')
  await page.getByText('Saved work',{exact:true}).waitFor()
  assert.equal(await page.evaluate(()=>sent.some(m=>m.type==='send')),false)
})

test('offline recovery reuses the device without opening a new OAuth flow', async t=>{
  const {page,update}=await panel(t,340)
  await update({profile:null,auth:{stage:'offline',error:'暂时无法连接后台'}})
  await page.getByRole('button',{name:'重新连接'}).click()
  assert.deepEqual(await page.evaluate(()=>sent.map(m=>m.type)),['ready','retryLogin'])
  await update({profile:null,auth:{stage:'restoring'}})
  await page.getByText('正在恢复登录…').waitFor()
  await update({auth:{stage:'signedIn'}})
  await page.getByLabel('Message input',{exact:true}).waitFor()
})

test('long transcript loads two older pages in order and keeps the draft',async t=>{
  const {page,update}=await panel(t,480)
  const rows=Array.from({length:126},(_,i)=>({id:`id-${i}`,role:i%2?'assistant':'user',text:`line-${String(i).padStart(3,'0')}`,time:1700000000000+i*1000}))
  await update({rows:rows.slice(-60),earlier:true,total:rows.length})
  const input=page.getByLabel('Message input',{exact:true})
  await input.fill('preserve this draft')
  const more=page.getByText('Show older messages',{exact:true})
  for(const [index,start,end] of [[1,6,66],[2,0,6]]){
    await more.click()
    await page.waitForFunction(i=>sent.filter(a=>a.type==='olderMessages').length===i,index)
    const request=await completeOperation(page,'olderMessages',undefined,{rows:rows.slice(start,end),older:start?{before:rows[start].id}:undefined})
    assert.equal(request.before,rows[end].id)
    await page.getByText(rows[start].text,{exact:true}).waitFor()
  }
  await more.waitFor({state:'detached'})
  assert.equal(await input.innerText(),'preserve this draft')
  assert.deepEqual(await page.getByText(/^line-\d{3}$/).allTextContents(),rows.map(row=>row.text))
})

test('automatic selection is attached by host id and never included in the user text',async t=>{
  const {page,update}=await panel(t,470)
  const automatic={kind:'selection',path:'example.ts',label:'example.ts#5-7',id:'sel:example.ts:1:4:0:6:5'}
  await update({trusted:true,automatic,attachSelection:true,attachOpenFile:true})
  const input=page.getByLabel('Message input',{exact:true})
  await page.getByText('3 lines selected',{exact:true}).waitFor()
  await input.fill('describe the selection');await input.press('Enter')
  await page.waitForFunction(()=>sent.some(m=>m.type==='send'))
  const send=await page.evaluate(()=>sent.find(m=>m.type==='send'))
  assert.equal(send.text,'describe the selection');assert.equal(send.auto,automatic.id)
})

for(const [label,action] of [['Edit','dequeue'],['Remove from queue','dequeue'],['Send now','sendQueuedNow']])test(`queue control ${label} waits for the current host message`,async t=>{
  const {page,update}=await panel(t,510)
  await update({})
  const input=page.getByLabel('Message input',{exact:true})
  await input.fill('first');await input.press('Enter')
  await page.waitForFunction(()=>sent.some(m=>m.type==='send'))
  const rows=[{role:'user',id:await page.evaluate(()=>sent.find(m=>m.type==='send').messageId),text:'first'}]
  await update({phase:'thinking',rows})
  await input.fill('queued text');await input.press('Enter')
  await page.waitForFunction(()=>sent.filter(m=>m.type==='send').length===2)
  const id=await page.evaluate(()=>sent.findLast(m=>m.type==='send').messageId)
  await update({phase:'thinking',rows,queue:[{id,text:'queued text'}]})
  await page.getByText('queued text',{exact:true}).last().hover()
  await page.getByRole('button',{name:label,exact:true}).click()
  const req=await completeOperation(page,action,undefined)
  assert.equal(req.id,id);assert.equal(req.session,'one')
  if(label==='Edit')await page.waitForFunction(()=>document.querySelector('[aria-label="Message input"]').textContent==='queued text')
  assert.equal(await page.evaluate(()=>sent.some(a=>a.type==='editQueued')),false)
})

test('bookmarks panel opens the saved answer and returns to the original message',async t=>{
  const {page,update}=await panel(t,470)
  await update(sampleChat)
  await page.getByRole('button',{name:'Bookmarks',exact:true}).click()
  await completeOperation(page,'bookmarks',undefined,[{uuid:'a1',addedAt:123,writtenAt:100}])
  await page.getByText('first answer',{exact:true}).last().click()
  await page.getByText('Show in session',{exact:true}).click()
  const original=page.getByTestId('assistant-message').getByText('first answer',{exact:true})
  await original.waitFor()
  assert.ok(await original.evaluate(el=>el.getBoundingClientRect().top>=0&&el.getBoundingClientRect().bottom<=innerHeight))
  await page.getByRole('button',{name:'Bookmarks',exact:true,expanded:true}).click()
  await page.getByText('Show in session',{exact:true}).waitFor({state:'detached'})
})

test('removing an automatic selection keeps the next prompt free of editor context',async t=>{
  const {page,update}=await panel(t,480)
  await update({trusted:true,automatic:{kind:'selection',path:'example.ts',id:'sel:example.ts:1:4:0:6:5'}})
  await page.getByTitle('Remove from message').click()
  const input=page.getByLabel('Message input',{exact:true})
  await input.fill('only this');await input.press('Enter')
  await page.waitForFunction(()=>sent.some(m=>m.type==='send'))
  const send=await page.evaluate(()=>sent.find(m=>m.type==='send'))
  assert.equal(send.text,'only this');assert.equal(send.auto,undefined)
})

test('bookmarks outside the current page fetch only the saved response text',async t=>{
  const {page,update}=await panel(t,470)
  await update({...sampleChat,earlier:true})
  await page.getByRole('button',{name:'Bookmarks',exact:true}).click()
  await completeOperation(page,'bookmarks',undefined,[{uuid:'old',addedAt:123,writtenAt:100}])
  const request=await completeOperation(page,'bookmarkedResponses',undefined,{old:'saved earlier reply'})
  assert.deepEqual(request.ids,['old'])
  await page.getByRole('button',{name:/saved earlier reply/}).click()
  await page.getByText('No longer shown in the session',{exact:true}).waitFor()
  assert.equal(await page.evaluate(()=>sent.some(m=>m.type==='send')),false)
})

test('permission dialog adds and removes a persisted rule only after host confirmation',async t=>{
  const {page,update}=await panel(t,370)
  await update({...sampleChat,permissionRules:[],workspaceRoot:'/demo'})
  await page.getByTitle('Show command menu (/)').click()
  await page.getByText('Permissions',{exact:true}).click()
  await completeOperation(page,'permissionList',undefined,{rules:[],version:'v1'})
  await page.getByRole('button',{name:'Add rule to Deny'}).click()
  const field=page.getByLabel('Permission rule',{exact:true})
  await field.fill('Read(private/**)');await field.press('Enter')
  const item={source:'localSettings',rule:'Read(private/**)',behavior:'deny'}
  const req=await completeOperation(page,'permissionChange',undefined,{rules:[item],version:'v2'})
  assert.deepEqual([req.rule,req.source,req.behavior,req.remove,req.version],[item.rule,item.source,item.behavior,false,'v1'])
  await page.getByRole('button',{name:'Remove deny rule Read(private/**)'}).click()
  await page.getByRole('button',{name:'Remove rule',exact:true}).click()
  await page.waitForFunction(()=>sent.filter(a=>a.type==='permissionChange').length===2)
  const remove=await completeOperation(page,'permissionChange',undefined,{rules:[],version:'v3'})
  assert.equal(remove.remove,true);assert.equal(remove.version,'v2');assert.equal(remove.source,item.source)
  await page.getByText('Deny (0)',{exact:true}).waitFor()
  assert.equal(await page.evaluate(()=>sent.some(m=>m.type==='send')),false)
})

test('MCP project editor returns to the list with Escape, waits for the host and never starts a program',async t=>{
  const {page,update}=await panel(t,290)
  const project={...sampleChat.project,configVersion:'missing'}
  await update({...sampleChat,project});await slash(page,'/mcp')
  const dialog=page.locator('dialog[open]')
  await dialog.getByText('＋ 添加 MCP 服务').click()
  await dialog.getByLabel('服务名称').press('Escape')
  await dialog.getByText('＋ 添加 MCP 服务').click()
  await dialog.getByLabel('服务名称').fill('local');await dialog.getByLabel('启动程序').fill('node')
  await dialog.getByLabel('命令参数').fill('test server.js\n--stdio');await dialog.getByText('保存服务').click()
  const action=await page.evaluate(()=>sent.find(m=>m.type==='changeMcp'))
  assert.deepEqual(action.args,['test server.js','--stdio']);assert.equal(action.session,'one')
  await update({...sampleChat,project:{...project,configVersion:'changed'},toolNames:['mcp:local']})
  await page.evaluate(request=>dispatchEvent(new MessageEvent('message',{data:{type:'panelResult',request}})),action.panelRequest)
  await dialog.getByLabel('移除 MCP 服务 local').click();await dialog.getByText('确认移除').click()
  assert.equal(await page.evaluate(()=>sent.filter(m=>m.type==='changeMcp').at(-1).remove),true)
  assert.equal(await page.evaluate(()=>sent.some(m=>['send','inspectTool'].includes(m.type))),false)
})
