import {mentionFilter} from './mention-filter.ts'
import {ReviewEditor} from './review-editor.ts'
import type {Conversation} from './session.ts'
import * as vscode from 'vscode'
import {randomUUID} from 'node:crypto'
import * as path from 'node:path'
import * as fs from 'node:fs/promises'
import {cellDetails,failureDetails,problemDetails,relevantProblems} from './fixes.ts'
import {check,isData,type Attachment,type Chip,type Edit} from './types.ts'
import {saveToolTarget,excluded,fileAttachment,relative,safePath,list} from './files.ts'
import {discoverProject} from './project.ts'
import {redact} from './processes.ts'
export const setting=<T>(key:string,fallback:T)=>vscode.workspace.getConfiguration('kinoweft').get<T>(key,fallback)
export const rootFolder=()=>vscode.workspace.workspaceFolders?.find(f=>f.uri.scheme==='file')?.uri.fsPath??''
export const chip=({body,...c}:Attachment):Chip=>({...c,...(c.kind==='image'?{preview:body}:{})})
export class Editor implements vscode.Disposable,vscode.TextDocumentContentProvider {
  readonly reviews=new ReviewEditor()
  readonly root:string;private disposed=false;private previews=new Map<string,string>();private plans=new Map<string,{session:string;id:string;uri:vscode.Uri}>();private terminal:{name:string;command:string;tail:string;status?:number}[]=[]
  private listeners:vscode.Disposable[]=[]
  constructor(){
    this.root=rootFolder();this.listeners.push(vscode.workspace.registerTextDocumentContentProvider('kinoweft-preview',this))
    if(vscode.window.onDidStartTerminalShellExecution)this.listeners.push(vscode.window.onDidStartTerminalShellExecution(async e=>{
      if(!this.trusted)return
      const record={name:e.terminal.name,command:redact(e.execution.commandLine.value),tail:''};this.terminal.unshift(record);this.terminal=this.terminal.slice(0,6)
      try{for await(const chunk of e.execution.read()){if(this.disposed||!this.trusted)break;record.tail=redact((record.tail+chunk).slice(-8000))}}catch{}
    }))
    if(vscode.window.onDidEndTerminalShellExecution)this.listeners.push(vscode.window.onDidEndTerminalShellExecution(e=>{const found=this.terminal.find(x=>x.name===e.terminal.name&&x.command===redact(e.execution.commandLine.value));if(found)found.status=e.exitCode}))
  }
  dispose(){this.disposed=true;this.resetFilter();this.reviews.dispose();this.listeners.forEach(l=>l.dispose());this.terminal=[];this.previews.clear();this.plans.clear()}
  get trusted(){return Boolean(!this.disposed&&this.root&&this.root===rootFolder()&&vscode.workspace.isTrusted)}
  guard(file?:string){check(this.trusted,'请先打开并信任本机工作区');if(file)check(!vscode.workspace.notebookDocuments?.some(d=>d.isDirty&&d.uri.scheme==='file'&&path.resolve(d.uri.fsPath)===path.resolve(this.root,file))&&!vscode.workspace.textDocuments.some(d=>d.uri.scheme==='file'&&path.resolve(d.uri.fsPath)===path.resolve(this.root,file)&&d.isDirty),'文件有未保存的更改，请先保存后重试')}
  relative(uri:vscode.Uri){if(uri.scheme!=='file'||!this.trusted)return;try{const rel=relative(this.root,uri.fsPath);if(!excluded(rel))return rel}catch{}return}
  async saveTarget(file:string,signal:AbortSignal){
    if(!setting('autosave',true))return
    await saveToolTarget(this.root,file,[...vscode.workspace.notebookDocuments,...vscode.workspace.textDocuments],signal,()=>this.guard())
    this.guard(file)
  }
  private checked?:{file:string;allowed:boolean;controller:AbortController}
  resetFilter(){this.checked?.controller.abort();this.checked=undefined}
  private allowed(file:string,changed:()=>void){
    if(this.checked?.file===file)return this.checked.allowed
    this.resetFilter()
    const entry=this.checked={file,allowed:false as boolean,controller:new AbortController()}
    void mentionFilter(this.root,setting('respectGitIgnore',true),entry.controller.signal)(file).then(allowed=>{
      if(this.checked===entry&&allowed&&!this.disposed){entry.allowed=true;changed()}
    }).catch(()=>{})
    return false
  }
  automatic(force=false,changed=()=>{}):Attachment|undefined{
    const e=vscode.window.activeTextEditor;if(!e)return
    const file=this.relative(e.document.uri);if(!file)return
    if(!force&&!this.allowed(file,changed))return
    const sel=e.selection
    if(!sel.isEmpty&&(force||setting('attachSelection',true))){
      const start=sel.start.line+1,end=sel.end.line+(sel.end.character?1:0)
      if(e.document.offsetAt(sel.end)-e.document.offsetAt(sel.start)>100000){if(force)throw new Error('选区过大，请缩小到 10 万字符以内');return}
      return {id:`sel:${file}:${e.document.version}:${sel.start.line}:${sel.start.character}:${sel.end.line}:${sel.end.character}`,kind:'selection',path:file,label:`${file}#${start}${start===end?'':'-'+end}`,body:e.document.getText(sel)}
    }
    if(!force&&setting('attachOpenFile',true))return {id:`path:${file}`,kind:'path',path:file,label:file,body:`当前打开的文件路径为 ${file}。未附带文件内容。`}
  }
  async attach(name:string,signal:AbortSignal){this.guard();return fileAttachment(this.root,name,signal,rel=>vscode.workspace.textDocuments.find(d=>d.uri.scheme==='file'&&path.resolve(d.uri.fsPath)===path.resolve(this.root,rel)&&d.isDirty)?.getText())}
  async current(selection:boolean,signal:AbortSignal){
    this.guard();const e=vscode.window.activeTextEditor;check(e,'请先打开工作区中的文本文件')
    if(selection&&!e.selection.isEmpty){const selected=this.automatic(true);check(selected,'无法附加该选区');return selected}
    const rel=this.relative(e.document.uri);check(rel,'该文件位于工作区外或属于敏感文件');return this.attach(rel,signal)
  }
  async notebookCell(value:unknown){
    this.guard()
    const editor=vscode.window.activeNotebookEditor
    const cell=vscode.workspace.notebookDocuments.flatMap(doc=>doc.getCells()).find(item=>item===value)??editor?.notebook.getCells(editor.selection)[0]
    check(cell,'请选择一个笔记本单元格')
    const file=this.relative(cell.notebook.uri);check(file,'无法引用工作区外或敏感文件中的单元格')
    await safePath(this.root,file);this.guard()
    check(!cell.notebook.isClosed&&cell.index>=0,'该单元格已关闭')
    const source=cell.document.getText();check(source.length<=100000,'单元格过大，请缩小到 10 万字符以内')
    const {body,error}=cellDetails(file,cell.index,source,cell.outputs,cell.notebook.isDirty)
    const item:Attachment={id:randomUUID(),kind:'selection',path:file,label:`${file} · 单元格 ${cell.index+1}`,body}
    return {item,prompt:error?`请修复第 ${cell.index+1} 个单元格的错误。`:''}
  }
  async mergeConflicts(values:unknown[]){
    this.guard()
    const uris=values.flatMap(value=>{
      if(value instanceof vscode.Uri)return [value]
      if(isData(value)&&value.id==='merge'&&Array.isArray(value.resourceStates))return value.resourceStates.flatMap(s=>isData(s)&&s.resourceUri instanceof vscode.Uri?[s.resourceUri]:[])
      return []
    })
    const open=new Set(vscode.window.tabGroups.all.flatMap(g=>g.tabs).flatMap(t=>{
      const input=t.input
      return isData(input)&&'input1' in input&&'input2' in input&&input.result instanceof vscode.Uri?[input.result.toString()]:[]
    }))
    const files=new Set<string>();let skipped=0
    for(const uri of uris){
      check(!open.has(uri.toString()),'请先完成或关闭已打开的合并编辑器')
      const file=this.relative(uri)
      if(!file){skipped++;continue}
      try{await safePath(this.root,file)}catch{skipped++;continue}
      this.guard(file);files.add(file)
    }
    check(files.size,'请选择当前工作区内存在合并冲突的文件')
    const paths=[...files];const item:Attachment={id:randomUUID(),kind:'path',label:paths.length===1?paths[0]:`合并冲突 · ${paths.length} 个文件`,body:JSON.stringify(paths)}
    check(item.body.length<=100000,'冲突文件列表过长，请分批选择')
    return {item,skipped}
  }
  problem(uri:vscode.Uri,range:vscode.Range):Attachment{
    const file=this.relative(uri);check(file,'请先信任工作区并选择工作区内的文件')
    const items=relevantProblems(vscode.languages.getDiagnostics(uri),range)
    check(items.length,'该位置的错误或警告已消失')
    const dirty=vscode.workspace.textDocuments.some(d=>d.uri.toString()===uri.toString()&&d.isDirty)
    const body=problemDetails(file,items,dirty,u=>this.relative(u))
    return {id:randomUUID(),kind:'diagnostics',path:file,label:`${file}#${items[0].range.start.line+1} · 诊断`,body}
  }
  failure(value:unknown):Attachment{
    this.guard();check(isData(value)&&isData(value.message),'无效的测试结果')
    const from=(item:unknown)=>{
      if(!isData(item)||!(item.uri instanceof vscode.Uri))return
      const file=this.relative(item.uri);check(file,'无法引用工作区外或敏感文件的测试结果')
      return {file,at:item.range instanceof vscode.Range?`${file}:${item.range.start.line+1}`:file}
    }
    const failed=from(value.message.location),test=from(value.test)??failed
    const body=failureDetails(value,failed?.at??test?.at);check(body,'没有可用的测试失败信息')
    return {id:randomUUID(),kind:'diagnostics',path:test?.file,label:test?`${test.at} · 测试失败`:'测试失败',body}
  }
  data(kind:string,filter?:string){
    this.guard()
    if(kind==='open_tabs'){
      const docs=vscode.window.tabGroups.all.flatMap(g=>g.tabs).flatMap(t=>{const input=t.input;const p=input instanceof vscode.TabInputText?this.relative(input.uri):undefined;return p?[p+(t.isDirty?' (未保存)':'')]:[]})
      const ranges=vscode.window.visibleTextEditors.flatMap(e=>{const file=this.relative(e.document.uri);return file?[`${file} · ${e.visibleRanges.map(r=>`${r.start.line+1}-${r.end.line+1}`).join(', ')}`]:[]})
      return [...new Set([...docs,...ranges])].slice(0,200).join('\n')||'没有打开的工作区文件'
    }
    if(kind==='diagnostics')return vscode.languages.getDiagnostics().flatMap(([u,items])=>{const rel=this.relative(u);return !rel||filter&&filter!==rel?[]:items.filter(d=>d.severity<=vscode.DiagnosticSeverity.Warning).slice(0,100).map(d=>`${rel}:${d.range.start.line+1} ${d.severity?'警告':'错误'} ${d.message}`)}).slice(0,100).join('\n').slice(0,16000)||'当前没有错误或警告'
    check(kind==='terminal_output','未知编辑器上下文');return this.terminal.filter(t=>!filter||t.name===filter||t.name.replace(/\s/g,'_')===filter).slice(0,3).map(t=>`[${t.name} · ${t.status??'运行中'}] ${t.command}\n${t.tail}`).join('\n').slice(0,16000)||'暂未捕获到终端输出。请启用 Shell 集成并运行命令。'
  }
  async matches(query:string,signal:AbortSignal){
    if(!this.trusted)return []
    if(query.startsWith('terminal:'))return [...new Set(this.terminal.map(t=>'terminal:'+t.name.replace(/\s/g,'_')))].filter(t=>t.toLowerCase().includes(query.toLowerCase()))
    const normalized=query.toLowerCase().replace(/[\\]/g,'/')
    const pattern=normalized.replace(/[^\p{L}\p{N}._-]/gu,'*').slice(0,80)
    const cancel=new vscode.CancellationTokenSource();const stop=()=>cancel.cancel();signal.addEventListener('abort',stop,{once:true})
    try{
      const result=await vscode.workspace.findFiles(new vscode.RelativePattern(this.root,`**/*${pattern}*`),'**/{.git,node_modules,target,dist,build,.next,vendor}/**',140,cancel.token)
      const set=new Set<string>();for(const uri of result){const p=this.relative(uri);if(!p)continue;set.add(p);const parent=path.posix.dirname(p);if(parent!=='.')set.add(parent+'/')}
      if(!set.size&&!signal.aborted)for(const file of await list(this.root,'.',signal,5,1000))set.add(file)
      const allowed=mentionFilter(this.root,setting('respectGitIgnore',true),signal),items:string[]=[]
      for(const file of [...set].filter(n=>n.toLowerCase().includes(normalized)).sort((a,b)=>a.length-b.length)){
        if(signal.aborted||!this.trusted)return []
        if(await allowed(file).catch(()=>false))items.push(file)
        if(items.length===24)break
      }
      return signal.aborted?[]:items
    }finally{signal.removeEventListener('abort',stop);cancel.dispose()}
  }
  async discover(){
    const project=await discoverProject(this.trusted?this.root:'')
    return {project,configured:project.configured??[]}
  }
  provideTextDocumentContent(uri:vscode.Uri){return this.previews.get(uri.toString())??''}
  private virtual(file:string,content:string){const u=vscode.Uri.from({scheme:'kinoweft-preview',path:'/'+randomUUID()+'/'+path.basename(file)});this.previews.set(u.toString(),content);if(this.previews.size>80)this.previews.delete(this.previews.keys().next().value!);return u}
  async proposed(run:Conversation){
    this.guard();const request=run.pending;check(request?.proposal,'审批已结束')
    if(request.hunks===undefined)return this.preview(request.proposal)
    const {path,before}=request.proposal
    return this.reviews.open(run,this.virtual(path,before??''))
  }
  async preview(e:Pick<Edit,'path'|'before'|'after'>){this.guard();await vscode.commands.executeCommand('vscode.diff',this.virtual(e.path,e.before??''),this.virtual(e.path,e.after??''),`${e.path} · KinoWeft 更改预览`,{preview:true,preserveFocus:true})}
  async openPlan(session:string,id:string,text:string,line=0,end=0){
    const key=session+'/'+id
    let plan=this.plans.get(key)
    if(!plan||!this.previews.has(plan.uri.toString())){
      const uri=this.virtual('实现计划.md',text);plan={session,id,uri};this.plans.set(key,plan)
      if(this.plans.size>64)this.plans.delete(this.plans.keys().next().value!)
    }
    const doc=await vscode.workspace.openTextDocument(plan.uri)
    const selection=line>0&&line<=doc.lineCount?new vscode.Range(line-1,0,Math.min(doc.lineCount,Math.max(line,end)),0):undefined
    if(!this.disposed)await vscode.window.showTextDocument(doc,{preview:true,preserveFocus:true,selection})
  }
  planSelection(){
    const editor=vscode.window.activeTextEditor
    if(!editor)return
    const plan=[...this.plans.values()].find(p=>p.uri.toString()===editor.document.uri.toString())
    if(!plan)return
    const {start,end}=editor.selection
    return {session:plan.session,id:plan.id,start:start.line+1,end:Math.max(start.line+1,end.line+(end.character?1:0))}
  }
  async markdown(title:string,text:string){await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(this.virtual(title+'.md',text)),{preview:true,preserveFocus:true})}
  async openAttachment(a:Attachment){
    this.guard()
    if(a.path&&a.kind!=='folder'&&a.kind!=='selection'&&a.kind!=='diagnostics')return this.openFile(a.path)
    if(a.kind==='image'){
      check(a.path,'剪贴板图片已在输入框中显示');return this.openFile(a.path)
    }
    const name=a.kind==='selection'&&a.path?path.basename(a.path):'上下文.txt'
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(this.virtual(name,a.body)),{preview:true,preserveFocus:true})
  }
  async openFile(file:string){this.guard();const abs=await safePath(this.root,file);await vscode.window.showTextDocument(vscode.Uri.file(abs),{preview:true,preserveFocus:true})}
  async config(){
    this.guard();const file=await safePath(this.root,'.kinoweft/tools.json',true);const uri=vscode.Uri.file(file)
    try{await fs.access(file);await vscode.window.showTextDocument(uri)}catch{const doc=await vscode.workspace.openTextDocument(uri.with({scheme:'untitled'}));const e=await vscode.window.showTextDocument(doc);if(doc.getText()==='')await e.edit(b=>b.insert(new vscode.Position(0,0),'{\n  "mcp": {},\n  "plugin": {},\n  "hooks": []\n}\n'))}
  }
}
