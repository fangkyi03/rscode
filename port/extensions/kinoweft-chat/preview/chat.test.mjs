import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { chromium } from 'playwright'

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

async function panel(t, width) {
  const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || 'chrome' })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width, height: 720 } })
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

test('Google sign-in stays in the KinoWeft host', async (t) => {
  const { page, update } = await panel(t, 340)
  await update({ profile: null })
  await page.getByRole('button', { name: '使用 Google 登录 KinoWeft' }).click()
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
    assert.equal(await page.locator('svg[viewBox="0 0 24 16"] path[fill="#6cf7ff"]').count(), 1)
    assert.doesNotMatch(await page.locator('body').innerHTML(), /Claude Code/)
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
