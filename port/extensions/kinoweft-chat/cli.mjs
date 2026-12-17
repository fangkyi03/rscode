import {execFileSync} from 'node:child_process'
import {chmod,copyFile,mkdir,rm} from 'node:fs/promises'
import {join,resolve} from 'node:path'
const platform = `${process.platform}-${process.arch}`
const file = 'kinoweft-cli'+(process.platform==='win32'?'.exe':'')
const native=resolve(import.meta.dirname,'../../../native')
const release=process.argv.includes('--release')
const local=process.argv.includes('--local'),test=process.argv.includes('--test')
if((local||test)&&process.argv.includes('--package'))throw Error('Development CLIs cannot be packaged')
const flavor=test?'.cache/test':local?'.cache/local':''
const root=join(import.meta.dirname,flavor,'bin')
const out=join(root,platform)
const cargo=process.platform==='win32'?'cargo.exe':'cargo'
// The upstream workspace commonly uses cargo-gc to keep its target directory
// bounded. Release and CI environments may only provide the standard Cargo
// binary, so use the workspace helper when available and transparently fall
// back to `cargo build` when the gc subcommand is not installed.
let cargoArgs=['gc','build']
try{execFileSync(cargo,['gc','--version'],{cwd:native,stdio:'ignore'})}catch{cargoArgs=['build']}
execFileSync(cargo,[...cargoArgs,'--locked','-p','kinoweft_ai','--bin','kinoweft-cli',...(release?['--release']:[]),...(local?['--features','local-service']:test?['--features','test-transport']:[])],{cwd:native,stdio:'inherit'})
const input=join(process.env.CARGO_TARGET_DIR??join(native,'target'),release?'release':'debug',file)
const version=execFileSync(input,['--version'],{encoding:'utf8'})
if(!version.includes('stdio/1'))throw new Error('Incompatible KinoWeft CLI')
await rm(root,{recursive:true,force:true})
await mkdir(out,{recursive:true})
await copyFile(input,join(out,file));await chmod(join(out,file),0o755)
if(process.argv.includes('--package'))execFileSync(process.execPath,['node_modules/@vscode/vsce/vsce','package','--target',platform,'--no-dependencies'],{stdio:'inherit'})
