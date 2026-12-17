// Read the installed distribution only. This inventory does not package its files.
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'

const local = resolve(import.meta.dirname, '..')
const reference = process.argv[2] || join(homedir(), '.kiro', 'extensions',
  `anthropic.claude-code-2.1.348-${process.platform}-${process.arch}`)
const read = (base, file) => readFileSync(join(base, file), 'utf8')
const manifest = base => JSON.parse(read(base, 'package.json'))
const names = (source, pattern) => new Set([...source.matchAll(pattern)].map(match => match[1]))
const diff = (a, b) => [...a].filter(key => !b.has(key)).sort()
const stats = ({ version, contributes: { commands, keybindings, configuration } }) => ({
  version, commands: commands.length, keybindings: keybindings.length,
  macChords: [...new Set(keybindings.map(row => (row.mac || row.key).toLowerCase()))].sort(),
  settings: Object.keys(configuration.properties).map(key => key.slice(key.indexOf('.') + 1)).sort(),
})
const source = stats(manifest(reference)), target = stats(manifest(local))
const requests = names(read(reference, 'webview/index.js'), /sendRequest\(\{type:"([^"]+)"/g)
const hostCases = names(read(reference, 'extension.js'), /case\s*["']([\w_]+)["']:/g)
const bridgeCases = names(read(local, 'preview/bridge.js'), /case\s*["']([\w_]+)["']:/g)
if (!requests.size || !hostCases.size || !bridgeCases.size) throw Error('分发包结构已变更，请复核提取规则')
console.log(JSON.stringify({
  source, target,
  macChordsOnlyInReference: diff(source.macChords, new Set(target.macChords)),
  settingNamesOnlyInReference: diff(source.settings, new Set(target.settings)),
  literalRequestCount: requests.size,
  literalRequestsAlsoInReferenceHostSwitch: [...requests].filter(name => hostCases.has(name)).length,
  literalRequestsWithoutSameNamePreviewCase: diff(requests, bridgeCases),
  note: '仅统计静态名称。自有实现、别名、功能开关和仅返回提示的分支需要逐项验证。',
}, null, 2))
