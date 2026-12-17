import assert from 'node:assert/strict'
import { test } from 'node:test'
import { permissionRules } from '../src/permissions.ts'

const defaults = {
  trusted: true,
  tools: true,
  cliReady: true,
  mode: 'agent' as const,
  readApproved: true,
  external: true,
}

test('no local permission is implied by an untrusted workspace or incompatible model', () => {
  for (const patch of [{ trusted: false }, { tools: false }, { mode: 'ask' as const }]) {
    assert.deepEqual(
      permissionRules({ ...defaults, ...patch }).map((r) => r.behavior),
      ['deny'],
    )
  }
  assert.ok(!permissionRules({ ...defaults, cliReady: false }).some((r) => r.behavior === 'allow'))
})

test('session approval changes never imply blanket command or write approval', () => {
  const allowed = (mode: 'plan' | 'agent' | 'edits', readApproved = true) =>
    permissionRules({ ...defaults, mode, readApproved })
      .filter((r) => r.behavior === 'allow')
      .map((r) => r.rule)
  assert.deepEqual(allowed('agent'), ['读取和搜索工作区文件'])
  assert.deepEqual(allowed('edits', false), ['创建和修改普通文件'])
  assert.deepEqual(allowed('plan', false), [])
  assert.ok(!permissionRules({ ...defaults, external: false }).some((r) => r.rule.includes('MCP')))
})
