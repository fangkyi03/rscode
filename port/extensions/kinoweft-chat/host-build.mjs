import { build } from 'esbuild'
import { readFileSync } from 'node:fs'
import { createRequire, isBuiltin } from 'node:module'
import { resolve, dirname } from 'node:path'
import { compileFunction } from 'node:vm'

// Only the extension host and Node built-ins are available in the installed app.
// The parser's UMD factory hides its relative requires from the bundler.
export async function buildHost(options) {
  const result = await build({ ...options, alias: { 'jsonc-parser': 'jsonc-parser/lib/esm/main.js' } })
  const filename = resolve(options.outfile)
  const load = compileFunction(readFileSync(filename, 'utf8'),
    ['exports', 'require', 'module', '__filename', '__dirname'], {filename})
  const require = createRequire(filename)
  const module = {exports:{}}
  load(module.exports, id => {
    if (id === 'vscode') return {}
    if (!isBuiltin(id)) throw Error(`Extension bundle has an unpackaged dependency: ${id}`)
    return require(id)
  }, module, filename, dirname(filename))
  if (typeof module.exports.activate !== 'function') throw Error('Missing extension activation entry point')
  return result
}
