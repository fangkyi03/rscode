import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { test } from 'node:test'
import assert from 'node:assert/strict'

const script = readFileSync(new URL('instances.js', import.meta.url), 'utf8')
const exe = '/local build/KinoWeft.app/Contents/MacOS/rscode'
const root = '/test user/.kinoweft-preview'
const legacy = '/old build/.cache/kiro/local-profile'
const current = '0123456789abcdef'
const preview = (pid, profile) => ` ${pid} ${exe} --force-disable-user-env --user-data-dir ${profile}`
const old = preview(1, `${root}/aaaaaaaaaaaaaaaa /some project`)
const active = preview(2, `${root}/${current}`)
function simulate(rows, { cancel = false, refuse = false, executable = exe } = {}) {
  const actions = []
  const pending = new Set()
  const run = runInNewContext(script + '\nrun', {
    ObjC: { import() {}, unwrap: (value) => value },
    Application: {
      currentApplication: () => ({ doShellScript: () => rows.join('\r') }),
    },
    delay() {
      if (!cancel) rows = rows.filter((row) => !pending.has(Number(row.trim().split(' ')[0])))
    },
    $: {
      NSRunningApplication: {
        runningApplicationWithProcessIdentifier: (pid) => ({
          isNil: () => false,
          executableURL: { path: executable },
          get terminate() {
            actions.push(`quit ${pid}`)
            pending.add(pid)
            return !refuse
          },
          activateWithOptions() {
            actions.push(`focus ${pid}`)
          },
        }),
      },
    },
  })
  return {
    actions,
    launch: (reuse = current) => run([exe, root, legacy, reuse]),
  }
}

test('keeps one matching preview, closes older and legacy previews and ignores other installations', () => {
  const { launch, actions } = simulate([
    old,
    active,
    preview(3, legacy),
    old.replace(exe, '/Applications/Other'),
    preview(4, `${root}/${current}`),
  ])
  assert.equal(launch(), 'reuse')
  assert.deepEqual(actions, ['quit 1', 'quit 3', 'quit 4', 'focus 2'])
})

test('starts only after all outdated previews exit, including explicit workspace changes', () => {
  for (const [rows, reuse] of [
    [[old], current],
    [[active], ''],
    [[], current],
  ]) {
    const { launch, actions } = simulate(rows)
    assert.equal(launch(reuse), 'start')
    assert.equal(actions.length, rows.length)
  }
})

test('a pending save or refused quit blocks another launch without forcing exit', () => {
  for (const options of [{ cancel: true }, { refuse: true }]) {
    const { launch, actions } = simulate([old, active], options)
    assert.throws(launch, /旧预览/)
    assert.deepEqual(actions, ['quit 1'])
  }
})

test('leaves unrelated profiles and reused process IDs alone', () => {
  for (const instance of [
    simulate([old, preview(5, `${root}/${current}-custom`)]),
    simulate([old], { executable: '/other' }),
  ]) {
    assert.throws(instance.launch, /停止启动/)
    assert.deepEqual(instance.actions, [])
  }
})
