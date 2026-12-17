import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, symlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { History, newSession } from '../src/history.ts'
import { Rulebook, decision, parseRule, projectFile, type SavedRule } from '../src/rulebook.ts'
import { Jobs, bundledCli } from '../src/processes.ts'
import { invoke, type Environment } from '../src/tools.ts'
import { runHooks } from '../src/project.ts'

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'kw-policy-')),
    root = join(dir, 'workspace')
  mkdirSync(root)
  const db = new History(dir, 'current'),
    other = new History(dir, 'other'),
    session = newSession()
  const jobs = new Jobs(bundledCli(resolve(import.meta.dirname, '../.cache/test')))
  const book = new Rulebook(root, db, 'account')
  db.save(session)
  t.after(() => {
    jobs.stop()
    db.close()
    other.close()
    rmSync(dir, { force: true, recursive: true })
  })
  const change = async (
    rule: string,
    behavior: SavedRule['behavior'],
    source: SavedRule['source'] = 'localSettings',
    remove = false,
  ) => book.change({ source, behavior, rule, remove, version: (await book.read()).version }, () => {})
  const asks: string[] = []
  const env: Environment = {
    history: db,
    session: session.id,
    turn: crypto.randomUUID(),
    mode: 'agent',
    jobs,
    root,
    signal: new AbortController().signal,
    approve: async (a) => {
      asks.push(a.title)
      return { approved: false }
    },
    guard() {},
    notify() {},
    readApproved: () => true,
    editor: () => '',
    skills: [],
    configured: [],
    permission: async (name, args) => decision((await book.read()).rules, name, args),
  }
  const call = (name: string, args: Record<string, unknown>) =>
    invoke({ name, id: crypto.randomUUID(), arguments: args }, env)
  return { dir, root, db, other, book, change, env, asks, call }
}

test('rule destinations keep personal state isolated and require local consent for team grants', async (t) => {
  const { root, other, book, change } = setup(t)
  const second = new Rulebook(root, other, 'account'),
    stranger = new Rulebook(root, other, 'another')
  await change('Read(src/**)', 'ask')
  await change('Edit', 'deny', 'userSettings')
  assert.deepEqual(
    (await second.read()).rules.map((r) => r.rule),
    ['Edit'],
  )
  assert.deepEqual((await stranger.read()).rules, [])
  await change('Bash(git status)', 'allow', 'projectSettings')
  assert.equal(JSON.parse(readFileSync(join(root, projectFile), 'utf8')).rules.length, 1)
  const args = { program: 'git', args: ['status'] }
  assert.equal(decision((await book.read()).rules, 'run_command', args), 'allow')
  const pending = await stranger.read()
  assert.equal(pending.rules[0].needsConsent, true)
  assert.equal(decision(pending.rules, 'run_command', args), 'ask')
  await stranger.change({ ...pending.rules[0], remove: false, version: pending.version }, () => {})
  assert.equal(decision((await stranger.read()).rules, 'run_command', args), 'allow')
  await change('Bash(git status)', 'allow', 'projectSettings', true)
  assert.deepEqual((await stranger.read()).rules, [])
})

test('stale rules, unsafe scopes, unsupported syntax and project symlinks cannot silently grant access', async (t) => {
  const { dir, root, book, change } = setup(t)
  const version = (await book.read()).version
  await change('Read', 'ask')
  await assert.rejects(
    book.change(
      { behavior: 'allow', source: 'userSettings', rule: 'Read', remove: false, version },
      () => {},
    ),
    /已变化/,
  )
  for (const rule of [
    'Bash',
    'Bash(*)',
    'Bash( *)',
    'Delete',
    'Agent',
    'Read(../x)',
    'Read(C:/x)',
    'MCP',
    'Terminal',
    'Unknown',
    'Read(\\root)',
    'Bash(git\nstatus)',
  ])
    assert.throws(() => parseRule(rule, 'allow'), rule)
  if (process.platform !== 'win32') {
    mkdirSync(join(root, '.kinoweft'))
    writeFileSync(join(dir, 'outside'), '{}')
    symlinkSync(join(dir, 'outside'), join(root, projectFile))
    await assert.rejects(change('Read', 'deny', 'projectSettings'), /无法读取/)
    assert.equal(readFileSync(join(dir, 'outside'), 'utf8'), '{}')
  }
})

test('real CLI applies deny before ask before allow, blocks ancestor searches and respects protected edits', async (t) => {
  const { root, change, call, env, asks } = setup(t)
  mkdirSync(join(root, 'src'))
  writeFileSync(join(root, 'src', 'example.ts'), 'const one = 1')
  const file = { path: 'src/example.ts' }
  await change('Read(src/**)', 'allow')
  await change('Read(**/*.ts)', 'ask', 'userSettings')
  await assert.rejects(call('read_file', file), /拒绝读取/)
  assert.equal(asks.length, 1)
  await change('Read(src/example.ts)', 'deny', 'projectSettings')
  await assert.rejects(call('read_file', file), /权限规则/)
  await assert.rejects(call('search', { path: '.', query: 'one' }), /权限规则/)
  assert.equal(asks.length, 1)
  await change('Read(src/example.ts)', 'deny', 'projectSettings', true)
  await change('Read(**/*.ts)', 'ask', 'userSettings', true)
  env.readApproved = () => false
  assert.match((await call('read_file', file)).result, /one/)
  await change('Edit', 'allow')
  await call('write_file', { ...file, content: 'updated' })
  assert.equal(readFileSync(join(root, file.path), 'utf8'), 'updated')
  await assert.rejects(call('write_file', { path: 'package.json', content: '{}' }), /拒绝/)
  await assert.rejects(call('delete_file', file), /拒绝/)
  env.mode = 'edits'
  await change('Edit(src/**)', 'ask')
  await assert.rejects(call('write_file', { ...file, content: 'changed' }), /拒绝/)
  env.mode = 'plan'
  await assert.rejects(call('write_file', { ...file, content: 'changed' }), /模式/)
  assert.equal(readFileSync(join(root, file.path), 'utf8'), 'updated')
})

test('CLI command grants bind argv, never override command restrictions, and deny applies to hooks', async (t) => {
  const { change, call, env, asks } = setup(t)
  await change('Bash(node --version)', 'allow')
  assert.match((await call('run_command', { program: 'node', args: ['--version'] })).result, /v\d+\./)
  assert.equal(asks.length, 0)
  await assert.rejects(call('run_command', { program: 'node', args: ['--version', 'other'] }), /拒绝执行/)
  await change('Bash(node *)', 'deny')
  await assert.rejects(call('run_command', { program: 'node', args: ['--version'] }), /权限规则/)
  env.hooks = [{ event: 'Stop', program: 'node', args: ['--version'] }]
  await assert.rejects(runHooks(env, 'Stop'), /权限规则/)
  env.blockCommands = true
  await assert.rejects(call('run_command', { program: 'node', args: ['--version'] }), /模式/)
  assert.equal(asks.length, 1)
})

test('tool-specific targets ignore unrelated fields, and command prefixes respect argument boundaries', () => {
  const deny = (rule: string): SavedRule[] => [{ rule, behavior: 'deny', source: 'localSettings' }]
  for (const [name, rule] of [['mcp', 'MCP(local)'], ['plugin', 'Plugin(local)'], ['delegate', 'Agent(helper)'], ['mcp', 'mcp__local__*']]) {
    assert.equal(decision(deny(rule), name, { name: 'unrelated', agent: 'helper', server: 'local', tool: 'lookup' }), 'deny')
  }
  const rules: SavedRule[] = [{ rule: 'Bash(ls:*)', behavior: 'allow', source: 'localSettings' }]
  assert.equal(decision(rules, 'run_command', { program: 'ls', args: ['-l'] }), 'allow')
  assert.equal(decision(rules, 'run_command', { program: 'lsof' }), undefined)
  assert.throws(() => parseRule('Bash(ls:**)','allow'))
  assert.throws(() => parseRule('mcp__*','deny'))
})

test('a new denial during approval cancels the pending write before the CLI touches disk', async (t) => {
  const { root, env, change, call } = setup(t)
  const file = join(root, 'one.txt')
  writeFileSync(file, 'original')
  env.approve = async () => {
    await change('Edit(one.txt)', 'deny')
    return { approved: true }
  }
  await assert.rejects(call('write_file', { path: 'one.txt', content: 'changed' }), /权限规则已变化/)
  assert.equal(readFileSync(file, 'utf8'), 'original')
})

test('competing windows can never silently overwrite a shared rule change', async (t) => {
  const { book, root, db } = setup(t),
    second = new Rulebook(root, db, 'account')
  const { version } = await book.read()
  const changes = await Promise.allSettled(
    [book, second].map((target, i) =>
      target.change(
        { version, source: 'projectSettings', remove: false, behavior: 'deny', rule: `Read(folder${i}/**)` },
        () => {},
      ),
    ),
  )
  assert.equal(changes.filter((t) => t.status === 'fulfilled').length, 1)
  assert.equal((await book.read()).rules.length, 1)
})
