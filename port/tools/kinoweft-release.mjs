import { createHash } from 'node:crypto'
import { createReadStream, readdirSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const platforms = ['darwin-arm64','darwin-x64','win32-arm64','win32-x64','linux-arm64','linux-x64']
export function extensionVersion(version) {
  const m = /^(\d+)\.(\d+)\.(\d{1,4})\.(\d{1,5})(?:-insider)?$/.exec(version)
  if (!m) throw Error('Invalid release version')
  return `${m[1]}.${m[2]}.${Number(m[3]) * 100000 + Number(m[4])}`
}
export function extensionArtifact(version) {
  extensionVersion(version)
  return `KinoWeft-VSCode-${version}.vsix`
}
export function cliArtifact(version, target) {
  extensionVersion(version)
  if (!platforms.includes(target)) throw Error('Invalid platform')
  return `KinoWeft-CLI-${version}-${target}.${target.startsWith('win32-')?'zip':'tar.gz'}`
}
export function artifacts(version, targets = platforms) {
  extensionVersion(version)
  if (!targets.length || new Set(targets).size !== targets.length || targets.some(t=>!platforms.includes(t))) throw Error('Invalid platform list')
  return [
    ...targets.filter(t=>t.startsWith('darwin-')).map(t=>`KinoWeft-${version}-${t}.zip`),
    extensionArtifact(version),
    ...targets.map(t=>cliArtifact(version,t)),
  ]
}
export async function seal(dir, version, targets = platforms) {
  const files = artifacts(version, targets)
  const extra = readdirSync(dir).filter(name=>name!=='SHA256SUMS' && !files.includes(name))
  if (extra.length) throw Error(`Unexpected assets: ${extra.join(', ')}`)
  let sums = ''
  for (const name of files) {
    const file = join(dir, name), stat = statSync(file)
    if (!stat.isFile() || !stat.size) throw Error(`Missing or empty ${name}`)
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(file)) hash.update(chunk)
    sums += `${hash.digest('hex')}  ${name}\n`
  }
  writeFileSync(join(dir, 'SHA256SUMS'), sums)
  return files
}
if (import.meta.main) await seal(process.argv[2], process.argv[3])
