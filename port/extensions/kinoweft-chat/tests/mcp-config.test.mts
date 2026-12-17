import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync, existsSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { changeMcp, toolsPath, configVersion } from '../src/mcp-config.ts'
import { discoverProject } from '../src/project.ts'

const add = {
  name: 'my-tools',
  program: 'node',
  args: ['path with spaces/service.js', '--stdio'],
  remove: false,
  version: 'missing',
}
const guard = () => {},
  yes = async () => true
function workspace(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'kw-mcp-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return { root, path: join(root, toolsPath) }
}
test('adding and removing a project MCP service round-trips through discovery without executing it', async (t) => {
  const { root, path } = workspace(t)
  assert.equal((await discoverProject(root)).info.configVersion, 'missing')
  await assert.rejects(
    changeMcp(root, add, guard, async () => false),
    /已取消/,
  )
  assert.equal(existsSync(path), false)
  const first = await changeMcp(root, add, guard, yes)
  const project = await discoverProject(root)
  assert.equal(project.info.configVersion, first.version)
  assert.deepEqual(project.configured, ['mcp:my-tools'])
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')).mcp['my-tools'], {
    command: 'node',
    args: add.args,
  })
  await assert.rejects(changeMcp(root, { ...add, version: first.version }, guard, yes), /同名/)
  await changeMcp(root, { name: add.name, remove: true, version: first.version }, guard, yes)
  assert.deepEqual((await discoverProject(root)).configured, [])
})
test('mcpServers alias, other tools, hooks and unrecognized metadata survive a targeted edit', async (t) => {
  const { root, path } = workspace(t)
  mkdirSync(join(root, '.kinoweft'))
  const cfg = {
    mcpServers: { other: { command: 'demo' } },
    plugin: { extra: { program: 'demo' } },
    hooks: [{ event: 'Stop', program: 'log' }],
    metadata: { notes: ['a', 'b'] },
  }
  const body = JSON.stringify(cfg).replace('"metadata":', '"large":9007199254740993,"metadata":')
  writeFileSync(path, body)
  const first = await changeMcp(root, { ...add, version: configVersion(body) }, guard, yes)
  assert.deepEqual(first.configured, ['mcp:other', 'mcp:my-tools', 'plugin:extra'])
  await changeMcp(root, { name: add.name, remove: true, version: first.version }, guard, yes)
  const final = readFileSync(path, 'utf8')
  assert.match(final, /9007199254740993/)
  assert.deepEqual(JSON.parse(final), JSON.parse(body))
})
test('project MCP writes reject stale approvals, competing changes and invalid input', async (t) => {
  const { root, path } = workspace(t)
  for (const patch of [
    { name: '../a' },
    { name: '__proto__' },
    { program: 'https://example.invalid' },
    { args: [1] },
    { args: ['\0'] },
  ])
    await assert.rejects(changeMcp(root, { ...add, ...patch }, guard, yes))
  await assert.rejects(
    changeMcp(root, add, guard, async () => {
      mkdirSync(join(root, '.kinoweft'))
      writeFileSync(path, '{}')
      return true
    }),
    /已变化/,
  )
  assert.equal(readFileSync(path, 'utf8'), '{}')
  const writes = await Promise.allSettled(
    ['one', 'two'].map((name) => changeMcp(root, { ...add, name, version: configVersion('{}') }, guard, yes)),
  )
  assert.equal(writes.filter((v) => v.status === 'fulfilled').length, 1)
  assert.equal((await discoverProject(root)).configured?.length, 1)
  for (const body of ['{', '{"mcp":{},"mcp":{}}', '{"mcp":{"a":{"program":"a"},"a":{"program":"b"}}}']) {
    writeFileSync(path, body)
    await assert.rejects(changeMcp(root, { ...add, version: configVersion(body) }, guard, yes))
    assert.equal(readFileSync(path, 'utf8'), body)
  }
  if (process.platform !== 'win32') {
    rmSync(path)
    writeFileSync(join(root, 'original'), '{}')
    symlinkSync(join(root, 'original'), path)
    await assert.rejects(changeMcp(root, { ...add, version: configVersion('{}') }, guard, yes), /链接/)
  }
})
