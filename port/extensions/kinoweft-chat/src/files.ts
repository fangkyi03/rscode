import {hasReference,referenceName} from './references.ts'
import {randomUUID} from 'node:crypto'
import * as fs from 'node:fs/promises'
import {constants} from 'node:fs'
import * as path from 'node:path'
import {applyPatch,formatPatch,structuredPatch,diffLines} from 'diff'
import {check,type Attachment,type Change,type Edit,type Decision,type Approval} from './types.ts'
import type {History} from './history.ts'
const limit=2*1024*1024
const hidden=/^(?:\.git|\.hg|\.svn|node_modules|\.pnpm|target|dist|build|coverage|\.kinoweft-cli|\.wrangler|\.idea|\.next|\.venv|__pycache__|\.cache|vendor|\.DS_Store)$/i
const secret=/^(?:\.env(?:\..*)?|\.netrc|\.npmrc|\.pypirc|\.ssh|\.aws|\.gnupg|\.docker|\.kube|\.dev\.vars(?:\..*)?|.*\.(?:p12|pfx|key|pem|jks|keystore)|id_(?:ed25519|ecdsa|rsa)(?:\.pub)?|credentials(?:\.json)?)$/i
export function excluded(rel:string){return rel.split(/[\\/]/).some(name=>hidden.test(name)||secret.test(name))}
export const protectedPath=(rel:string)=>rel.split(/[\\/]/).some(n=>/^\.|^(?:package(-lock)?\.json|.*\.lock|Cargo\.toml|Makefile|CMakeLists\.txt|Dockerfile|.*\.(?:sh|ps1|cmd|exe|bat))$/i.test(n))
export function relative(root:string,file:string){const rel=path.relative(root,file);check(!path.isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('..'+path.sep),'路径超出工作区');return rel.split(path.sep).join('/')||'.'}
export async function safePath(root:string,name:string,write=false){
  check(root&&name&&name.length<=4096&&!/[\0-\x1f\x7f]/.test(name)&&!name.split(/[\\/]/).includes('..'),'无效的工作区路径')
  const rel=relative(root,path.resolve(root,name));check(!excluded(rel),'已排除敏感文件或生成目录');check(!write||rel!=='.','不能修改根目录')
  const base=await fs.realpath(root);let file=base
  for(const part of rel.split('/')){
    file=path.join(file,part)
    const stat=await fs.lstat(file).catch(e=>{if(e.code==='ENOENT')return;throw e})
    if(!stat){check(write,'文件不存在');continue}
    check(stat.isDirectory()||stat.isFile()&&stat.nlink===1,'不支持链接或特殊文件');check(await fs.realpath(file)===file,'路径含链接或大小写不符')
  }
  return file
}
export async function readBytes(file:string,max=limit){
  const fd=await fs.open(file,constants.O_RDONLY|(constants.O_NOFOLLOW||0))
  try{const s=await fd.stat();check(s.isFile()&&s.nlink===1&&s.size<=max,`文件超过 ${Math.round(max/1024)} KB，或不是普通文件`);const bytes=await fd.readFile();check(bytes.length<=max,'文件太大');return bytes}finally{await fd.close()}
}
export function text(bytes:Uint8Array){check(!bytes.includes(0),'无法读取二进制文件');return new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes)}
export async function read(root:string,name:string){return text(await readBytes(await safePath(root,name)))}
export async function list(root:string,name:string,signal:AbortSignal,depth=3,limit=800){
  const base=await fs.realpath(root);const pending:[string,number][]=[[await safePath(root,name),0]],out:string[]=[]
  while(pending.length&&out.length<limit){
    const [file,l]=pending.shift()!;signal.throwIfAborted();const dir=await fs.opendir(file)
    for await(const item of dir){
      signal.throwIfAborted();if(!item.isFile()&&!item.isDirectory()||excluded(item.name))continue
      const full=path.join(file,item.name);out.push(relative(base,full)+(item.isDirectory()?'/':''));if(out.length>=limit)break
      if(item.isDirectory()&&l<depth)pending.push([full,l+1])
    }
  }return out.sort()
}
export async function search(root:string,name:string,query:string,signal:AbortSignal){
  check(query.length>0&&query.length<=500,'搜索词过长或为空');const rows:string[]=[];let size=0
  for(const rel of await list(root,name,signal,10,4000)){
    signal.throwIfAborted();if(rel.endsWith('/'))continue
    try{const data=await read(root,rel);size+=data.length;if(size>32_000_000)break
      for(const [i,line] of data.split('\n').entries())if(line.includes(query)){rows.push(`${rel}:${i+1}  ${line.slice(0,400)}`);if(rows.length>=120)return rows.join('\n')}}catch{}
  }return rows.join('\n')||'未找到匹配项'
}
export function imageAttachment(label:string,body:string):Attachment{
  const m=/^data:image\/(png|jpeg|gif|webp);base64,([\w+/]+=*)$/.exec(body)
  check(body.length<8_000_000&&m,'图片过大或格式无效，请选择小于 6 MB 的 PNG、JPEG、GIF 或 WebP')
  const data=Buffer.from(m[2],'base64');check(data.length>8&&data.toString('base64')===m[2],'图片数据无效')
  const actual=data.subarray(0,8).toString('hex')==='89504e470d0a1a0a'?'png':data.subarray(0,3).toString('hex')==='ffd8ff'?'jpeg':data.subarray(0,3).toString()==='GIF'?'gif':data.subarray(0,4).toString()==='RIFF'&&data.subarray(8,12).toString()==='WEBP'?'webp':''
  check(actual===m[1],'图片类型与内容不一致');return {id:randomUUID(),kind:'image',label:label.slice(0,180),body}
}
export async function fileAttachment(root:string,name:string,signal:AbortSignal,unsaved?:(rel:string)=>string|undefined):Promise<Attachment>{
  const file=await safePath(root,name),rel=relative(await fs.realpath(root),file),label=rel==='.'?path.basename(root):rel
  const info=await fs.lstat(file)
  if(info.isDirectory())return {id:randomUUID(),kind:'folder',label:label+'/',path:rel,body:(await list(root,rel,signal,3,500)).join('\n')}
  const mime=({'.png':'png','.jpeg':'jpeg','.jpg':'jpeg','.gif':'gif','.webp':'webp'} as Record<string,string>)[path.extname(name).toLowerCase()]
  if(mime)return imageAttachment(label,`data:image/${mime};base64,${(await readBytes(file,5_900_000)).toString('base64')}`)
  const body=unsaved?.(rel)??text(await readBytes(file,256*1024));check(Buffer.byteLength(body)<=256*1024,'附件超过 256 KB，请改用选区')
  return {id:randomUUID(),kind:'text',body,path:rel,label}
}
// Read only picker choices still present in this prompt. Resolving here keeps file
// contents in the host, and avoids carrying a failed attachment into a later turn.
export async function pickedFiles(text:string,choices:unknown,existing:Attachment[],read:(path:string)=>Promise<Attachment>){
  check(Array.isArray(choices)&&choices.length<=128,'引用的文件过多')
  const files:Attachment[]=[]
  for(const name of new Set(choices)){
    check(typeof name==='string'&&name.length<=4096&&!name.startsWith('terminal:'),'无效的文件引用')
    if(!hasReference(text,referenceName(name))&&!hasReference(text,'@'+JSON.stringify(name)))continue
    if(existing.some(item=>item.path===name||item.label===name))continue
    check(existing.length+files.length<12,'最多添加 12 个附件')
    files.push(await read(name))
  }
  return files
}
export function createDiff(file:string,before:string|null,after:string|null){return structuredPatch(before===null?'/dev/null':'a/'+file,after===null?'/dev/null':'b/'+file,before??'',after??'','','',{context:3})}
export function diffText(e:Pick<Edit,'path'|'before'|'after'>){return formatPatch(createDiff(e.path,e.before,e.after))}
export function change(e:Edit):Change{let added=0,removed=0;for(const d of diffLines(e.before??'',e.after??'')){if(d.added)added+=d.count;if(d.removed)removed+=d.count}return {id:e.id,turn:e.turn,path:e.path,time:e.time,state:e.state,added,removed}}
export type Approve=(a:Approval)=>Promise<Decision>
export type Guard=()=>void
export async function snapshot(root:string,name:string){
  const file=await safePath(root,name,true)
  const stat=await fs.lstat(file).catch(e=>{if(e.code==='ENOENT')return;throw e})
  return {body:stat?text(await readBytes(file)):null,mode:stat?stat.mode&0o777:undefined,file}
}
export async function reviewEdit(e:Edit,approve:Approve,guard:Guard,auto=false){
  check(e.after===null||Buffer.byteLength(e.after)<=limit,'更改超过 2 MB');check(e.before!==e.after,'文件内容未改变')
  const patch=createDiff(e.path,e.before,e.after)
  const atomic=/\.ipynb$/i.test(e.path)
  const canAcceptEdits=!atomic&&e.after!==null&&!protectedPath(e.path)
  if(!auto||!canAcceptEdits){
    const d=await approve({canAcceptEdits,id:randomUUID(),kind:e.after===null?'delete':'edit',title:(e.after===null?'删除 ':e.before===null?'创建 ':'修改 ')+e.path,detail:'请核对差异，允许后才会写入工作区。',path:e.path,proposal:{before:e.before,after:e.after,path:e.path},diff:formatPatch(patch),hunks:!atomic&&e.before!==null&&e.after!==null?patch.hunks.length:undefined})
    check(d.approved,d.note||'用户拒绝了这次修改')
    if(d.replacement!==undefined){
      check(!atomic&&e.before!==null&&e.after!==null&&Buffer.byteLength(d.replacement)<=limit&&d.replacement!==e.before,'审批内容无效');e.after=d.replacement
    }else if(!atomic&&d.selected&&e.before!==null&&e.after!==null){const hunks=patch.hunks.filter((_,i)=>d.selected!.includes(i));check(hunks.length,'未选择要应用的更改');const next=applyPatch(e.before,{...patch,hunks});check(next!==false,'不能应用选中的更改');e.after=next}
  }
  guard();return e
}
// Simulate restores in reverse order. A preview must never change the journal or disk.
export async function inspectUndo(root:string,edits:Edit[],guard:(name:string)=>void){
  const active:Edit[]=[],unused:Edit[]=[],shadow=new Map<string,string|null>()
  for(const e of edits){
    if(e.state==='reverted')continue
    guard(e.path)
    if(!shadow.has(e.path))shadow.set(e.path,(await snapshot(root,e.path)).body)
    const current=shadow.get(e.path)
    if(current===e.before&&e.state==='pending'){unused.push(e);continue}
    check(current===e.after,`${e.path} 已被修改，无法安全撤销`);guard(e.path);shadow.set(e.path,e.before);active.push(e)
  }
  return {active,unused}
}
export async function undoEdits(root:string,history:History,edits:Edit[],approve:Approve,guard:(name:string)=>void,restore:(e:Edit)=>Promise<void>){
  const {active,unused}=await inspectUndo(root,edits,guard)
  for(const e of unused)history.mark(e.session,e.id,'reverted')
  check(active.length,'没有可撤销的修改')
  const diff=active.map(e=>diffText({...e,before:e.after,after:e.before})).join('\n')
  const d=await approve({id:randomUUID(),kind:'undo',title:`撤销 ${active.length} 处修改`,detail:'仅回退本扩展写入的文件。终端命令和外部工具造成的变动不在此范围内。',diff})
  check(d.approved,'已取消撤销')
  for(const e of active){guard(e.path);await restore(e);history.mark(e.session,e.id,'reverted')}
}

// Called only for a single tool target. Never save all editors on behalf of a model.
type SaveTarget = {isDirty:boolean;isClosed:boolean;uri:{scheme:string;fsPath:string};save:()=>PromiseLike<boolean>}
export async function saveToolTarget(root:string,file:string,docs:readonly SaveTarget[],signal:AbortSignal,guard:()=>void){
  signal.throwIfAborted();guard()
  const target=path.resolve(root,file)
  const doc=docs.find(d=>d.isDirty&&d.uri.scheme==='file'&&path.resolve(d.uri.fsPath)===target)
  if(!doc)return
  check(!path.isAbsolute(file),'请使用工作区相对路径')
  await safePath(root,file)
  signal.throwIfAborted();guard()
  check(!doc.isClosed,'文件已关闭，请重新操作')
  if(doc.isDirty)check(await doc.save(),'无法自动保存文件，请先手动保存后重试')
  signal.throwIfAborted();guard()
  check(!doc.isDirty,'文件有新的更改，请重试')
}
