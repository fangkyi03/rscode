import ignore from 'ignore'
import { join } from 'node:path'
import { lstat } from 'node:fs/promises'
import { excluded, readBytes, safePath } from './files.ts'

// Cache directory rules within a lookup only. A later query must see saved changes.
export function mentionFilter(root: string, respectGitIgnore: boolean, signal: AbortSignal) {
  const rules = new Map<string, Promise<ignore.Ignore | undefined>>()
  async function load(name: string) {
    const info = await lstat(join(root, name)).catch(e => { if (e.code !== 'ENOENT') throw e })
    if (!info) return
    const file = await safePath(root, name)
    const bytes = await readBytes(file, 1024 * 1024)
    return ignore({ ignorecase: process.platform !== 'linux' }).add(bytes.toString('utf8'))
  }
  function matcher(name: string) {
    if (!rules.has(name)) rules.set(name, load(name))
    return rules.get(name)!
  }
  return async (file: string) => {
    if (!file || excluded(file) || /(^|\/)\.{1,2}(\/|$)|^\/|[\\\x00-\x1f]/.test(file)) return false
    const parts = file.replace(/\/$/, '').split('/')
    const parents: { base: string; git?: ignore.Ignore; local?: ignore.Ignore }[] = []
    let base = ''
    for (let i = 0; i < parts.length; i++) {
      signal.throwIfAborted()
      const [git, local] = await Promise.all([
        respectGitIgnore ? matcher(base + '.gitignore') : undefined, matcher(base + '.ignore'),
      ])
      parents.push({ base, git, local })
      const entry = i === parts.length - 1 ? file : base + parts[i] + '/'
      let gitExcluded = false, localExcluded: boolean | undefined
      for (const dir of parents) {
        const relative = entry.slice(dir.base.length)
        const g = dir.git?.test(relative), l = dir.local?.test(relative)
        if (g?.ignored || g?.unignored) gitExcluded = g.ignored
        if (l?.ignored || l?.unignored) localExcluded = l.ignored
      }
      if (localExcluded ?? gitExcluded) return false
      if (!git && !local) parents.pop()
      base = entry
    }
    signal.throwIfAborted()
    return true
  }
}
