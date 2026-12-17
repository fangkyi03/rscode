import { buildHost } from './host-build.mjs'
import { build } from 'esbuild'
import { copyFile, mkdir, writeFile, readFile } from 'node:fs/promises'
import { join } from 'node:path'
if(process.argv.includes('--local')) {
  const {buildPreview}=await import('./preview/build.mjs')
  await buildPreview()
} else await buildRelease()

async function buildRelease(){
  await mkdir('dist', { recursive: true })
  await copyFile('media/icon.png', 'dist/icon.png')
  const common = { bundle:true, target:'es2022', minify:true, legalComments:'eof', metafile:true, logLevel:'info', charset:'utf8' }
  const builds=await Promise.all([
    buildHost({ ...common, define:{'import.meta.dirname':'__dirname',KINOWEFT_CALLBACK_HTML:JSON.stringify(await readFile('../../../native/crates/kinoweft_ai/src/callback.html','utf8')),KINOWEFT_LOCAL_PREVIEW:'false',KINOWEFT_SERVICE:JSON.stringify('https://ide.kinocanvas.com')}, entryPoints:['src/extension.ts'], outfile:'dist/extension.cjs', format:'cjs', platform:'node', external:['vscode'] }),
    build({ ...common, entryPoints:['webview/main.tsx'], outfile:'dist/chat.js', format:'iife', platform:'browser', jsx:'automatic', jsxImportSource:'preact' }),
    build({ ...common, entryPoints:['webview/mermaid.ts'], outfile:'dist/mermaid.js', format:'iife', platform:'browser' })
  ])
  await writeFile('dist/chat.css', (await Promise.all(['theme','style','panel','external'].map(name=>readFile(`webview/${name}.css`, 'utf8')))).join('\n'))
  const deps=new Set(builds.flatMap(build=>Object.keys(build.metafile.inputs)).map(file=>file.match(/^node_modules\/((?:@[^/]+\/)?[^/]+)/)?.[1]).filter(Boolean))
  let notices=''
  for (const name of [...deps].sort()) {
    const dir=join('node_modules',name)
    const pkg=JSON.parse(await readFile(join(dir,'package.json'),'utf8'))
    let license=''
    for(const file of ['LICENSE','LICENSE.md','LICENSE.txt','LICENSE-MIT','LICENCE','License.md']) {
      try { license=await readFile(join(dir,file),'utf8'); break } catch {}
    }
    notices+=`${name} ${pkg.version} (${pkg.license})\n${license || pkg.homepage || ''}\n\n`
  }
  await writeFile('dist/ThirdPartyNotices.txt',notices)
}
