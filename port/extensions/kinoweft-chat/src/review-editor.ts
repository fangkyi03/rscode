import * as vscode from 'vscode'
import {basename} from 'node:path'
import type {Conversation} from './session.ts'
import {check,err} from './types.ts'

const scheme='kinoweft-review'
type Draft={run:Conversation;id:string;uri:vscode.Uri;base:vscode.Uri;created:number;modified:number;text:string;syncing?:boolean;invalid?:boolean}
// VS Code saves the right side of this diff into memory. Only an explicit, current
// approval in chat can write the reviewed bytes to the workspace through the CLI.
export class ReviewEditor implements vscode.FileSystemProvider,vscode.CodeLensProvider,vscode.Disposable {
  private entries=new Map<string,Draft>()
  private events=new vscode.EventEmitter<vscode.FileChangeEvent[]>()
  private lenses=new vscode.EventEmitter<void>()
  private listeners:vscode.Disposable[]=[]
  readonly onDidChangeFile=this.events.event
  readonly onDidChangeCodeLenses=this.lenses.event
  constructor(){
    this.listeners.push(vscode.workspace.registerFileSystemProvider(scheme,this,{isCaseSensitive:true,isReadonly:false}),
      vscode.languages.registerCodeLensProvider({scheme},this),vscode.workspace.onDidChangeTextDocument(event=>{
        const doc=event.document,entry=this.entries.get(doc.uri.toString())
        if(!entry||!event.contentChanges.length||entry.run.pending?.id!==entry.id||entry.syncing)return
        this.changed(entry,doc.getText())
      }),vscode.workspace.onDidCloseTextDocument(doc=>{
        const key=doc.uri.toString(),entry=this.entries.get(key)
        if(entry&&!doc.isDirty)this.entries.delete(key)
      }))
  }
  dispose(){this.listeners.forEach(l=>l.dispose());this.entries.clear();this.lenses.dispose();this.events.dispose()}
  private get(uri:vscode.Uri){const entry=this.entries.get(uri.toString());if(!entry)throw vscode.FileSystemError.FileNotFound(uri);return entry}
  private forRun(run:Conversation){return [...this.entries.values()].find(d=>d.run===run&&d.id===run.pending?.id)}
  private document(entry:Draft){return vscode.workspace.textDocuments.find(doc=>doc.uri.toString()===entry.uri.toString())}
  private changed(entry:Draft,text:string){
    if(entry.text===text&&!entry.invalid)return
    try{
      entry.run.rewriteEdit(entry.id,text);entry.invalid=false;entry.text=text;entry.modified=Date.now();this.lenses.fire()
    }catch(e){entry.invalid=true;entry.run.notice=err(e);entry.run.notify()}
  }
  async open(run:Conversation,base:vscode.Uri){
    const id=run.pending!.id,{path,after}=run.edit(id).preview
    let entry=this.forRun(run)
    if(!entry){
      const uri=vscode.Uri.from({scheme,path:`/${id}/${basename(path)}`})
      entry={id,uri,run,base,text:after,created:Date.now(),modified:Date.now()};this.entries.set(uri.toString(),entry)
    }
    await vscode.commands.executeCommand('vscode.diff',entry.base,entry.uri,`${path} · 审阅更改`,{preserveFocus:true,preview:true})
  }
  validate(run:Conversation){
    const entry=this.forRun(run);if(!entry)return
    check(!entry.syncing,'差异正在更新，请稍后确认')
    const doc=this.document(entry)
    if(doc&&doc.isDirty&&doc.getText()!==entry.text)this.changed(entry,doc.getText())
    check(!entry.invalid&&entry.text===run.edit(entry.id).preview.after,'编辑器预览已变化，请核对后再确认')
  }
  async sync(run:Conversation){
    const entry=this.forRun(run);if(!entry)return
    check(!entry.syncing,'请等待上一步完成')
    const {after}=run.edit(entry.id).preview,doc=this.document(entry)
    if(entry.text!==after||entry.invalid){
      entry.syncing=true
      try{
        if(doc&&doc.getText()!==after){
          const edit=new vscode.WorkspaceEdit()
          edit.replace(entry.uri,new vscode.Range(doc.positionAt(0),doc.positionAt(doc.getText().length)),after)
          check(await vscode.workspace.applyEdit(edit),'无法更新编辑器中的草稿')
          check(doc.getText()===after,'草稿与预览不同，请在编辑器确认内容')
        }
        entry.modified=Date.now();entry.text=after;entry.invalid=false
        this.events.fire([{type:vscode.FileChangeType.Changed,uri:entry.uri}])
      }catch(e){entry.invalid=true;throw e}finally{entry.syncing=false}
    }
    this.lenses.fire()
  }
  async release(run:Conversation){
    for(const [key,entry] of this.entries){
      if(entry.run!==run||entry.id===run.pending?.id)continue
      const dirty=this.document(entry)?.isDirty
      if(dirty)continue
      this.entries.delete(key);this.lenses.fire()
      const tab=vscode.window.tabGroups.all.flatMap(g=>g.tabs).find(t=>t.input instanceof vscode.TabInputTextDiff&&t.input.modified.toString()===key)
      if(tab)await vscode.window.tabGroups.close(tab,true)
    }
  }
  provideCodeLenses(doc:vscode.TextDocument){
    const entry=this.entries.get(doc.uri.toString());if(!entry||entry.run.pending?.id!==entry.id||entry.invalid)return []
    const {run,id}=entry,locations=run.edit(id).locations
    if(locations.length>100)return []
    const next=locations.find(h=>!run.pending?.decided?.includes(h.index));if(!next)return []
    const range=new vscode.Range(Math.min(next.line,doc.lineCount-1),0,Math.min(next.line,doc.lineCount-1),0)
    return ['acceptChange','rejectChange'].map((command,i)=>new vscode.CodeLens(range,{command:'kinoweft.'+command,title:i?'拒绝此处更改':'接受此处更改',arguments:[entry.uri,next.line,run.pending?.revision??0]}))
  }
  async atCursor(keep:boolean,uri?:vscode.Uri,line?:number,rev?:number){
    const active=vscode.window.activeTextEditor,target=uri??active?.document.uri,n=line??active?.selection.active.line
    check(target?.scheme===scheme&&n!==undefined,'请在待审阅的差异中定位更改')
    const entry=this.get(target),{run,id}=entry
    check(id===run.pending?.id&&(rev===undefined||rev===(run.pending.revision??0)),'此更改已过期')
    this.validate(run);run.changeAt(id,n,keep);await this.sync(run)
    const next=run.edit(id).locations.find(h=>!run.pending?.decided?.includes(h.index))
    if(active&&active.document.uri.toString()===entry.uri.toString()&&next)active.revealRange(new vscode.Range(next.line,0,next.line,0),vscode.TextEditorRevealType.InCenterIfOutsideViewport)
  }
  stat(uri:vscode.Uri):vscode.FileStat{
    if(uri.path==='/'||[...this.entries.values()].some(e=>uri.path==='/'+e.id))return {type:vscode.FileType.Directory,ctime:0,mtime:0,size:0}
    const entry=this.get(uri);return {type:vscode.FileType.File,ctime:entry.created,mtime:entry.modified,size:Buffer.byteLength(entry.text)}
  }
  readFile(uri:vscode.Uri){return Buffer.from(this.get(uri).text,'utf8')}
  writeFile(uri:vscode.Uri,data:Uint8Array){
    const entry=this.get(uri)
    if(entry.run.pending?.id!==entry.id||entry.syncing)throw vscode.FileSystemError.NoPermissions(uri)
    this.changed(entry,new TextDecoder('utf8',{fatal:true,ignoreBOM:true}).decode(data))
    if(entry.invalid)throw vscode.FileSystemError.NoPermissions(uri)
  }
  watch(){return new vscode.Disposable(()=>{})}
  readDirectory():[string,vscode.FileType][]{return []}
  createDirectory():never{throw vscode.FileSystemError.NoPermissions()}
  rename():never{throw vscode.FileSystemError.NoPermissions()}
  delete():never{throw vscode.FileSystemError.NoPermissions()}
}
