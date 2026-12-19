import {changeMcp,toolsPath} from './mcp-config.ts'
import {ensureObscura,ObscuraClient} from './obscura.ts'
import {spinnerVerbs,transcriptPixels} from './preferences.ts'
import {enabledTools,setToolEnabled} from './external.ts'
import {adjacentSession,sessionIndex,type SessionOperation} from './sessions.ts'
import {Rulebook,decision,mutation,projectFile} from './rulebook.ts'
import {permissionRules} from './permissions.ts'
import {SessionTree} from './session-tree.ts'
import * as vscode from 'vscode'
import {randomBytes,randomUUID} from 'node:crypto'
import * as path from 'node:path'
import {Delegation} from './delegation.ts'
import type {Environment} from './tools.ts'
import {definitionAttachment,emptyProject,projectRule,type Catalog} from './project.ts'
import {Gateway,type LoginHandle} from './auth.ts'
import {DeviceBridge,LoginError,watchLogin} from './credentials.ts'
import type {AuthState} from './types.ts'
import {History,sessionBookmarks,bookmarkedResponses,branch,forkAt,compact,exportText,newSession,rewindPoints,previousQuestion,adjacentPrompt,messagePage,olderMessagePage,findMessages,scopeKey,summary} from './history.ts'
import {referenceName,hasReference} from './references.ts'
import {Network} from './protocol.ts'
import {Editor,chip,setting} from './editor.ts'
import {Jobs,bundledCli} from './processes.ts'
import {ensureCli} from './cli-download.ts'
import {Conversation,type Services} from './session.ts'
import {estimate,sessionUsage} from './turn.ts'
import {safePath,imageAttachment,pickedFiles} from './files.ts'
import {usageAmount,check,err,effortFor,preferredEffort,modelKey,orderedModels,modes,required,isData,type Mode,type Session,type Action,type PublicState,type Model,type Profile,type Summary,type Attachment,type Approval,type PlanReview} from './types.ts'
const viewType='kinoweft.session'
declare const KINOWEFT_SERVICE:string
declare const KINOWEFT_LOCAL_PREVIEW:boolean
const mainView='kinoweft.chat'
const resource=(ctx:vscode.ExtensionContext,...parts:string[])=>vscode.Uri.joinPath(ctx.extensionUri,...parts)
function html(web:vscode.Webview,ctx:vscode.ExtensionContext){
  const src=(name:string)=>web.asWebviewUri(resource(ctx,'dist',name)).toString()
  const nonce=randomBytes(24).toString('base64')
  const page=KINOWEFT_LOCAL_PREVIEW
    ? `<body><div id="root">正在打开聊天…</div><script nonce="${nonce}" src="${src('bridge.js')}" data-entry="${src('index.js')}"></script></body>`
    : `<body data-icon="${src('icon.png')}" data-mermaid-src="${src('mermaid.js')}"><div id="app"><div class="boot" role="status">正在打开 AI 聊天…</div></div><script nonce="${nonce}" src="${src('chat.js')}"></script></body>`
  return `<!doctype html><html lang="zh-CN"><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${web.cspSource} data:; style-src ${web.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; font-src ${web.cspSource}; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'"><meta name="viewport" content="width=device-width,initial-scale=1"><link href="${src(KINOWEFT_LOCAL_PREVIEW?'index.css':'chat.css')}" rel="stylesheet"><title>KinoWeft AI Chat</title></head>${page}</html>`
}
type Frame={previewScope?:string;view?:vscode.WebviewView;focused?:boolean;restoreId?:string;web:vscode.Webview;panel?:vscode.WebviewPanel;run:Conversation;ready:boolean;at?:number;find?:AbortController;pending:Action[];showingHistory:boolean;gone?:boolean}
class Host implements vscode.Disposable, vscode.WebviewViewProvider,vscode.WebviewPanelSerializer,Services {
  ctx:vscode.ExtensionContext;bridge=new Editor();jobs:Jobs;transport:Network;history:History
  project:Catalog={info:emptyProject(),hooks:[]};delegation=new Delegation();memory=''
  models:Model[]=[];skills:string[]=[];configured:string[]=[];profile?:Profile;cloudError='';loading=true;login?:AbortController
  private claiming=false;private walletRevision=0
  private auth:AuthState={stage:'restoring'};private handleLogin?:LoginHandle;private watching?:vscode.Disposable;private checking=false
  private cliReady=false;private disposed=false;private obscura:ObscuraClient;private sidebar?:Frame;private frames=new Set<Frame>();private active=new Map<string,Conversation>();private waiting:((f:Frame)=>void)[]=[]
  private catalogVersion=0
  private tree?:SessionTree;private currentId=''
  private remembered='';private recentClose?:{kind:'chat'|'file';id?:string};private refreshId=0;private generation=0;private init:Promise<void>;private lifetime=new AbortController();private status:vscode.StatusBarItem
  constructor(ctx:vscode.ExtensionContext){
    this.ctx=ctx;this.obscura=new ObscuraClient(ctx.globalStorageUri.fsPath,ctx.extensionPath);this.obscura.onChange=()=>{if(!this.disposed)this.broadcast()};this.jobs=new Jobs(bundledCli(ctx.extensionPath));this.cliReady=this.jobs.available();this.transport=this.network();this.history=this.store()
    this.status=vscode.window.createStatusBarItem('kinoweft',vscode.StatusBarAlignment.Right,9);this.status.name='KinoWeft Chat';this.status.command='kinoweft.toggleChat';this.status.text='$(comment-discussion) KinoWeft';this.status.tooltip='打开 AI 聊天';this.status.show()
    this.tree=new SessionTree({
      scope:()=>this.profile&&this.auth.stage==='signedIn'?this.history.scope:'',current:()=>this.currentId||this.remembered,
      list:archived=>this.profile&&this.auth.stage==='signedIn'?this.summaries('',archived,0,-1):[],
      groups:()=>this.history.groups(),
      newGroup:name=>{this.history.createGroup(name);this.tree?.refresh()},
      swap:(a,b)=>{this.history.swapGroups(a,b);this.tree?.refresh()},
      editGroup:(name,value)=>{
        const members=[...this.active.values()].filter(r=>r.session.group===name)
        for(const r of members)this.ensureIdle(r)
        this.history.editGroup(name,value,new Map(members.map(r=>[r.session.id,r.session])))
        for(const r of members)if(!r.session.revision)r.session.group=value.trim()||undefined
        for(const f of this.frames)if(f.showingHistory)this.post(f,{type:'refreshHistory'})
        this.broadcast()
      },
      start:async name=>{
        const gen=this.generation,frame=await this.targetFrame(true)
        check(gen===this.generation&&!frame.gone&&this.history.groups().includes(name),'分组已变化，请刷新列表')
        const run=this.create();run.session.group=name;this.show(frame,run)
      },
      open:(id,tab)=>this.openSession(id,tab),manage:async(id,action)=>{
        const gen=this.generation
        if(!this.sidebar)await this.reveal()
        check(this.sidebar&&gen===this.generation,'会话不可用');await this.manage(this.sidebar,id,action);this.tree?.refresh()
      },batch:(ids,op,name)=>this.batch(ids,op,name)

    })
    this.init=this.restore()
  }
  get root(){return this.bridge.root}get trusted(){return this.bridge.trusted}get maxPoints(){return setting<number>('maxPoints',0)}get maxSteps(){return Math.max(1,Math.min(80,setting('maxSteps',20)))}
  editor=(kind:string,file?:string)=>this.bridge.data(kind,file)
  saveTarget=(file:string,signal:AbortSignal)=>this.bridge.saveTarget(file,signal)
  private get focusMode(){return setting('focusView',false)}
  private async setFocusMode(value:boolean){
    await vscode.workspace.getConfiguration('kinoweft').update('focusView',value,vscode.ConfigurationTarget.Global)
    this.broadcast()
  }
  guard=(file?:string)=>this.bridge.guard(file)
  private network(){
    const gateway=new Gateway(KINOWEFT_SERVICE,this.ctx.secrets,new DeviceBridge(this.jobs.cli))
    gateway.onInvalid=e=>{
      if(this.disposed||gateway!==this.transport.gateway||this.auth.stage!=='signedIn'||this.login)return
      if(e.code==='account_changed'){void this.changeScope(false);return}
      this.profile=undefined;this.auth={stage:'expired',error:e.message};this.reset();this.broadcast()
    }
    return new Network(gateway)
  }
  private async prepareCli(){
    if(this.jobs.available()){this.cliReady=true;return}
    try{
      const cli=await ensureCli(KINOWEFT_SERVICE,this.ctx.globalStorageUri.fsPath)
      this.jobs.setCli(cli);this.cliReady=this.jobs.available()
      if(this.cliReady)this.transport=this.network()
    }catch(e){
      this.cliReady=false
      this.cloudError=err(e)
    }
  }
  async syncLogin(){
    if(this.disposed||this.checking||this.login||this.auth.stage==='restoring'||this.auth.stage==='signingOut')return
    const gen=this.generation
    this.checking=true
    try{
      const changed=await this.transport.gateway.changed()
      if(gen!==this.generation||this.login||this.disposed)return
      if(changed||this.auth.stage==='offline')await this.changeScope(false)
      else if(this.profile&&!this.loading&&this.frames.size)await Promise.all([this.refreshCatalog(),this.refreshWallet()])
    }catch(e){if(gen===this.generation&&!this.disposed){this.cloudError=err(e);this.broadcast()}}
    finally{this.checking=false}
  }
  private store(){const scope=scopeKey(this.root||vscode.workspace.workspaceFile?.toString()||'empty',this.profile?this.transport.gateway.origin+'/'+this.profile.user.id:this.transport.gateway.origin+'/guest');return new History(this.ctx.globalStorageUri.fsPath,scope)}
  private async openSession(id:string,tab:boolean){
    const run=this.get(id);const gen=this.generation
    if(run.session.archived){
      if(await vscode.window.showInformationMessage('恢复并打开此会话？','恢复')!=='恢复')return
      check(gen===this.generation&&this.active.get(id)===run,'会话已切换');await this.batch([id],'restore')
    }
    if(!tab&&this.sidebar?.run===run){await this.focusSidebar();return}
    const open=[...this.frames].find(f=>f.panel&&f.run===run)
    if(open?.panel){open.panel.reveal();this.markRead(open);this.post(open,{type:'focus'});return}
    if(tab||setting<string>('preferredLocation','panel')==='panel'){await this.tab(run);return}
    await this.reveal();check(gen===this.generation&&this.sidebar,'会话不可用');this.show(this.sidebar,run)
  }
  private markRead(f:Frame){
    if(f.gone||this.disposed||!this.profile)return
    this.currentId=f.run.session.id
    if(f.run.session.revision)this.history.setUnread(this.currentId,false)
    this.tree?.refresh()
  }
  private last(){return 'last.'+this.history.scope}
  private closed(){return 'closed.'+this.history.scope}
  clearClosedSession(){this.recentClose={kind:'file'};void this.ctx.workspaceState.update(this.closed(),undefined)}
  async reopenClosedSession(){
    await this.init
    const id=this.recentClose?.kind==='file'?undefined:this.recentClose?.id??this.ctx.workspaceState.get<string>(this.closed())
    if(!id){this.recentClose=undefined;return vscode.commands.executeCommand('workbench.action.reopenClosedEditor')}
    try{
      this.get(id)
    }catch{
      this.recentClose=undefined
      await this.ctx.workspaceState.update(this.closed(),undefined)
      throw new Error('最近关闭的会话已不存在')
    }
    await this.openSession(id,true)
    this.recentClose=undefined
    await this.ctx.workspaceState.update(this.closed(),undefined)
  }
  private async restore(){
    const gen=this.generation
    this.auth={stage:'restoring'};this.cloudError='';this.broadcast()
    await this.prepareCli()
    const gateway=this.transport.gateway
    const current=()=>gen===this.generation&&!this.disposed
    try{
      const restored=await gateway.restore()
      if(!current())return
      this.watching??=watchLogin(()=>void this.syncLogin())
      if(restored){
        const profile=await gateway.profile();if(!current())return
        this.profile=profile;this.auth={stage:'signedIn'}
        for(const r of this.active.values())r.dispose()
        this.active.clear();this.history.close();this.history=this.store();this.memory=this.history.memory()
        this.remembered=this.ctx.workspaceState.get(this.last(),'')
        this.history.archiveInactive(setting('archiveInactiveSessions',14),[this.remembered,...[...this.frames].map(f=>f.restoreId??'')])
        for(const f of this.frames){f.pending=[];f.find?.abort();f.run=this.initial(f.restoreId??(f.panel?undefined:this.remembered));f.at=undefined;f.showingHistory=false}
      }else this.auth={stage:'signedOut'}
    }catch(e){
      if(!current())return
      const invalid=e instanceof LoginError&&['invalid_refresh','unauthenticated','unauthorized','disabled'].includes(e.code)
      this.auth={stage:invalid?'expired':'offline',error:e instanceof TypeError?'暂时无法连接后台，请检查网络后重试。':err(e)}
    }
    if(!current())return
    this.remembered=this.ctx.workspaceState.get(this.last(),'');void this.refresh()
  }
  // Returning from the admin console only needs a catalog fetch. Do not rescan
  // the workspace or replace a working list on a transient network failure.
  private async refreshCatalog(){
    const id=++this.refreshId,models=await this.transport.gateway.models()
    if(id!==this.refreshId||this.disposed)return
    if(!this.cloudError&&JSON.stringify(models)===JSON.stringify(this.models))return
    this.cloudError='';this.models=orderedModels(models);this.updateCatalog()
  }
  private async refresh(){
    const id=++this.refreshId;this.loading=true;this.broadcast()
    const [cloud,extra]=await Promise.allSettled([this.transport.gateway.models(!this.profile),this.bridge.discover()])
    if(id!==this.refreshId||this.disposed)return
    this.cloudError=cloud.status==='rejected'?err(cloud.reason):''
    this.models=cloud.status==='fulfilled'?orderedModels(cloud.value):[]
    for(const run of this.active.values())run.inspection.reset()
    if(extra.status==='fulfilled'){this.project=extra.value.project;this.skills=this.project.info.skills.filter(d=>!d.userOnly).map(d=>d.name);this.configured=extra.value.configured}
    else{this.project={info:{...emptyProject(),configError:'读取工作区配置失败，请重新扫描。'},hooks:[]};this.skills=[];this.configured=[]}
    this.loading=false
    this.updateCatalog()
  }
  private updateCatalog(){
    this.catalogVersion++
    for(const r of this.active.values()){
      const s=r.session
      if(!r.running&&(!s.model||(!s.revision&&!r.model)))s.model=this.defaultModel()
      if(r.model)s.effort=effortFor(r.model, s.revision||s.effort!=='default'?s.effort:this.preferred(s.model))
    }
    this.broadcast()
  }
  private preferred(key:string){return preferredEffort(this.models.find(m=>modelKey(m)===key),this.ctx.globalState.get('effort.'+this.history.scope+'.'+key),setting('defaultEffort','default'))}
  private defaultModel(){const saved=this.ctx.globalState.get<string>('model.'+this.history.scope);const next=this.models.find(m=>modelKey(m)===saved)??this.models.find(m=>m.tools)??this.models[0];return next?modelKey(next):''}
  private initialMode(){const m=setting<Mode>('defaultMode','agent');return m==='bypass'&&!setting('allowDangerouslySkipPermissions',true)?'agent':m}
  allowBypass(){return setting('allowDangerouslySkipPermissions',true)}
  private create(session?:Session){
    const s=session??newSession(this.defaultModel(),this.initialMode());if(!s.revision&&!s.parent)s.effort=this.preferred(s.model);else if(this.models.length)s.effort=effortFor(this.models.find(m=>modelKey(m)===s.model),s.effort);const r=new Conversation(s,this);this.active.set(s.id,r)
    if(this.active.size>16)for(const [id,run] of this.active){if(!run.running&&!run.asking&&!this.delegation.hasRunning(id)&&!run.queue.length&&!run.attachments.length&&!this.jobs.list(id).some(j=>j.state==='running')&&run!==r&&![...this.frames].some(f=>f.run===run)){this.delegation.remove(id);run.dispose();this.active.delete(id);break}}
    return r
  }
  private get(id:string){return this.active.get(id)??this.create(this.history.load(id))}
  private initial(id?:string){if(id){try{const r=this.get(id);if(!r.session.archived)return r}catch{}}return this.create()}
  private reset(){
    this.claiming=false;this.walletRevision++
    this.delegation.clear();this.project={info:emptyProject(),hooks:[]};this.skills=[];this.configured=[]
    this.currentId='';this.recentClose=undefined;this.generation++;this.refreshId++;this.login?.abort();this.login=undefined;this.handleLogin=undefined;this.lifetime.abort();this.lifetime=new AbortController();for(const r of this.active.values())r.dispose();this.active.clear();this.history.close();this.history=this.store();this.memory=this.profile?this.history.memory():'';this.remembered=setting('continueAfterReload',true)?this.ctx.workspaceState.get(this.last(),''):'';this.models=[]
    for(const f of this.frames){f.pending=[];f.find?.abort();f.run=this.initial(f.panel?undefined:this.remembered);f.at=undefined;f.showingHistory=false}
  }
  async changeScope(workspace:boolean){
    if(workspace){this.bridge.dispose();this.bridge=new Editor()}this.transport=this.network();this.profile=undefined;this.auth={stage:'restoring'}
    this.reset();this.loading=true;this.broadcast();this.init=this.restore();await this.init
    for(const f of this.frames){if(!f.run.session.revision)f.run=this.initial(f.panel?undefined:this.remembered)}this.broadcast()
  }
  private post(f:Frame,m:Action){if(f.gone)return;if(!f.ready)f.pending.push(m);else void f.web.postMessage(m)}
  private tip(f:Frame,text:string){this.post(f,{type:'notify',text})}
  private show(f:Frame,r:Conversation){f.find?.abort();f.run=r;f.at=undefined;f.showingHistory=false;this.markRead(f);this.persist(f);this.push(f);this.post(f,{type:'focus'})}
  private persist(f:Frame){if(!f.panel){this.remembered=f.run.session.id;void this.ctx.workspaceState.update(this.last(),this.remembered)}}
  private summaries(q='',archived=false,offset=0,limit=51):Summary[]{return this.history.search(q,archived,offset,limit).map(m=>({...m,open:[...this.frames].some(f=>f.run.session.id===m.id),running:this.active.get(m.id)?.running,pending:!!(this.active.get(m.id)?.pending||this.active.get(m.id)?.session.plan||m.pending)}))}
  private automatic(r:Conversation){const item=this.bridge.automatic(false,()=>this.broadcast());return item&&item.id!==r.exclude&&!r.attachments.some(a=>a.path===item.path)?item:undefined}
  private push(f:Frame){
    if(!f.ready||f.gone||this.disposed)return
    // A native Webview has no navigable document URL. Replace its contents through
    // the host when leaving a signed-in scope, and wait for the new bridge's ready.
    if(KINOWEFT_LOCAL_PREVIEW){
      if(f.previewScope && f.previewScope!==this.history.scope){
        f.previewScope=undefined;f.ready=false;f.pending=[];f.web.html=html(f.web,this.ctx);return
      }
      if(this.profile)f.previewScope=this.history.scope
    }
    const r=f.run,s=r.session,auto=this.automatic(r),latest=s.entries.findLast(e=>e.usage)?.usage
    const state:PublicState={auth:this.auth,localLogin:this.transport.gateway.localLogin,project:this.project.info,memory:this.trusted?this.memory:'',usingMemory:r.usingMemory,rules:r.rules.map(a=>a.label),todos:r.todos,hookEnabled:r.hookEnabled,cliReady:this.cliReady,scope:this.history.scope,workspace:path.basename(this.root),trusted:this.trusted,models:this.models,catalogVersion:this.catalogVersion,loading:this.loading,authBusy:!!this.login,profile:this.profile,session:summary(s),effort:s.effort,...messagePage(s.entries,f.at),scrollToBottomOnSend:setting('scrollToBottomOnSend',true),contextUsageThreshold:setting('contextUsageThreshold',50),showMessageTimestamps:setting('showMessageTimestamps',true),pinPrompt:setting('pinPrompt',true),useCtrlEnterToSend:setting('useCtrlEnterToSend',false),escapeStopsGeneration:setting('escapeStopsGeneration',true),enableNewConversationShortcut:setting('enableNewConversationShortcut',false),enableReopenClosedSessionShortcut:setting('enableReopenClosedSessionShortcut',true),allowDangerouslySkipPermissions:setting('allowDangerouslySkipPermissions',true),promptSuggestions:setting('promptSuggestions',true),continueAfterReload:setting('continueAfterReload',true),useTerminal:setting('useTerminal',false),total:s.entries.length,activity:r.activity,phase:r.phase,stream:r.stream,streamModel:r.streamModel,changes:r.changes,pending:r.pending?{...r.pending,proposal:undefined}:undefined,plan:r.session.plan,queuePaused:r.queuePaused,queue:r.queue.map(q=>({id:q.id,text:q.prompt.text,mode:q.prompt.mode,model:q.prompt.model,effort:q.prompt.effort,labels:q.prompt.attachments.map(a=>a.label)})),automatic:auto?chip(auto):undefined,attachments:r.attachments.map(chip),usage:sessionUsage(s.entries),estimated:latest?latest.input_tokens+latest.output_tokens:estimate(r.stream),error:r.error,notice:r.notice,recent:!s.entries.length&&this.profile?this.history.search('',false,0,6).map(m=>({...m,running:this.active.get(m.id)?.running,pending:!!(this.active.get(m.id)?.pending||this.active.get(m.id)?.session.plan||m.pending)})):[],jobs:[...this.delegation.list(s.id),...this.jobs.list(s.id)],toolNames:this.configured,toolCheck:r.inspection.state,skillNames:this.project.info.skills.map(v=>v.name),sideThread:r.sideThread,isTab:!!f.panel,focusMode:this.focusMode,attachOpenFile:setting('attachOpenFile',true),attachSelection:setting('attachSelection',true),readApproved:r.readApproved,cloudError:this.cloudError}
    state.transcriptWidth=transcriptPixels(setting('transcriptWidth','wide'))
    state.spinnerVerbs=spinnerVerbs(setting('spinnerVerbs',undefined))
    state.claiming=this.claiming
    state.permissionRules=permissionRules({trusted:this.trusted,cliReady:this.cliReady,tools:!!r.model?.tools,mode:s.mode,readApproved:r.readApproved,external:!!enabledTools(s,this.configured).length||!!s.blockCommands&&!!this.configured.length,blockCommands:s.blockCommands})
    state.browser=this.obscura.state
    if(this.trusted)state.workspaceRoot=this.root
    if(f.panel)f.panel.title=s.title||'KinoWeft Chat'
    this.post(f,{type:'state',state})
  }
  review(r:Conversation,request:Approval|PlanReview){
    if(![...this.frames].some(f=>f.run===r&&!f.gone&&(!f.panel||f.panel.visible)))return
    // The local Edit/Write card asks to open its own diff when it becomes visible.
    if(KINOWEFT_LOCAL_PREVIEW&&'kind' in request&&request.kind==='edit'&&request.path&&request.diff)return
    const open='kind' in request?request.proposal&&this.bridge.proposed(r):this.bridge.openPlan(r.session.id,request.id,r.session.entries.at(-1)!.message.content)
    void open?.catch(e=>{if(this.active.get(r.session.id)===r&&(r.pending?.id===request.id||r.session.plan?.id===request.id)){r.notice='编辑器预览未打开，可在聊天中审阅。'+err(e);r.notify()}})
  }
  async addPlanComment(){
    const location=this.bridge.planSelection();check(location,'请先在计划文档中选择要批注的内容')
    const {session,id,start,end}=location,run=this.active.get(session)
    check(run&&run.session.plan?.id===id,'此计划已过期，请打开最新的待审计划')
    const comment=await vscode.window.showInputBox({title:`计划批注 · 第 ${start}${end>start?'-'+end:''} 行`,placeHolder:'希望如何调整这部分计划？',validateInput:text=>text.trim()&&text.length<=2000?undefined:'请填写 1 到 2000 个字符'})
    if(!comment)return
    run.planComment(id,start,end,comment)
    const frame=[...this.frames].find(f=>f.run===run)
    if(frame?.panel)frame.panel.reveal(undefined,true)
    else {await this.reveal();if(this.sidebar&&this.sidebar.run!==run)this.show(this.sidebar,run)}
  }
  private rulebook(){
    this.guard();check(this.profile,'请先登录')
    return new Rulebook(this.root,this.history,this.transport.gateway.origin+'/'+this.profile.user.id)
  }
  enhance(r:Conversation,env:Environment){
    const book=this.rulebook()
    env.obscura=(action,input,signal)=>this.obscura.call(action,input,signal)
    env.permission=async(name,args)=>decision((await book.read()).rules,name,args)
    env.hooks=r.hookEnabled?this.project.hooks:[]
    env.children=()=>this.delegation.list(r.session.id)
    env.stopTask=id=>this.delegation.stop(id,r.session.id)
    if(!this.delegation.isChild(r.session.id)){
      const agents=this.project.info.agents.filter(a=>!a.userOnly&&(!a.edits||env.mode!=='plan'))
      env.agents=agents.map(a=>`${a.name} (${a.description})`)
      env.delegate=(args,toolUseId)=>this.delegation.start(r,env,args,this.models,agents,s=>this.create(s),toolUseId)
    }
  }
  broadcast(){this.tree?.refresh();for(const f of this.frames)this.push(f)}
  updated=(r:Conversation,full=false)=>{
    if(this.disposed)return
    if(full){
      if(r.session.revision&&!r.running&&r.session.entries.at(-1)?.message.role==='assistant'&&![...this.frames].some(f=>f.run===r&&(f.panel?.active||f.view?.visible)&&vscode.window.state.focused))this.history.setUnread(r.session.id,true)
      this.tree?.refresh()
    }
    this.delegation.update(r)
    if(!r.pending)void this.bridge.reviews.release(r).catch(()=>{})
    const pending=[...this.active.values()].filter(t=>t.pending||t.session.plan).length,working=[...this.active.values()].filter(t=>t.running).length
    this.status.text=pending?`$(shield) ${pending} 项确认`:working?`$(loading~spin) KinoWeft · ${working}`:'$(comment-discussion) KinoWeft'
    for(const f of this.frames){if(f.run===r){if(full&&r.session.revision)this.persist(f);this.push(f)}else if(full){if(f.showingHistory)this.post(f,{type:'refreshHistory'});if(!f.run.session.entries.length)this.push(f)}}
  }
  private async refreshWallet(){
    if(!this.profile||this.claiming)return
    const revision=++this.walletRevision
    const profile=await this.transport.gateway.profile().catch(()=>undefined)
    if(profile&&revision===this.walletRevision&&profile.user.id===this.profile?.user.id){
      this.profile=profile;this.broadcast()
    }
  }
  finished=(_r:Conversation,cloud:boolean)=>{if(cloud)void this.refreshWallet()}
  private attachFrame(web:vscode.Webview,panel?:vscode.WebviewPanel,id?:string,run?:Conversation){
    if(this.disposed)return
    const f:Frame={web,restoreId:id,run:run??this.initial(id??(panel?undefined:this.remembered)),panel,ready:false,pending:[],showingHistory:false};this.frames.add(f)
    if(!panel){this.sidebar=f;for(const resume of this.waiting.splice(0))resume(f)}
    web.options={enableScripts:true,enableCommandUris:false,localResourceRoots:[resource(this.ctx,'dist')]}
    const listener=web.onDidReceiveMessage((m:unknown)=>{
      if(!isData(m)||typeof m.type!=='string')return
      const request=(KINOWEFT_LOCAL_PREVIEW||m.type==='permissionList'||m.type==='permissionChange'||m.type==='changeMcp')&&typeof m.panelRequest==='string'?m.panelRequest:undefined
      const generation=this.generation
      const reply=(error?:string,result?:unknown)=>{
        if(generation!==this.generation||this.disposed||f.gone)return
        if(request)this.post(f,{type:'panelResult',request,error,result})
        else if(error)this.tip(f,error)
      }
      void this.handle(f,m as Action).then(result=>reply(undefined,result),e=>reply(err(e)))
    })
    web.html=html(web,this.ctx)
    // Render immediately. Session restoration and the model catalog can involve
    // separate network calls, neither of which should leave an empty Webview.
    const initial=f.run,gen=this.generation
    void this.init.then(()=>{
      if(f.gone||this.disposed||gen!==this.generation||run||f.run!==initial||initial.running||initial.session.revision)return
      const restored=id??(panel?undefined:this.remembered)
      if(restored&&restored!==initial.session.id)f.run=this.initial(restored)
      this.push(f)
    })
    const remove=()=>{
      if(panel&&!this.disposed){this.recentClose={kind:'chat',id:f.run.session.id};void this.ctx.workspaceState.update(this.closed(),f.run.session.revision?f.run.session.id:undefined)}
      f.gone=true;listener.dispose();f.find?.abort();this.frames.delete(f);if(this.sidebar===f)this.sidebar=undefined
    }
    panel?.onDidChangeViewState(()=>{if(panel.active)this.markRead(f)})
    panel?.onDidDispose(remove);return remove
  }
  async resolveWebviewView(view:vscode.WebviewView){const cleanup=await this.attachFrame(view.webview);if(cleanup)view.onDidDispose(cleanup);if(this.sidebar)this.sidebar.view=view;view.onDidChangeVisibility(()=>{if(view.visible&&this.sidebar){this.markRead(this.sidebar);this.push(this.sidebar);void this.syncLogin()}})}
  async deserializeWebviewPanel(panel:vscode.WebviewPanel,state?:{id?:string}){await this.attachFrame(panel.webview,panel,state?.id)}
  private panelFrame(){
    const panels=[...this.frames].filter(frame=>frame.panel&&!frame.gone)
    return panels.find(f=>f.panel?.active)??panels.find(f=>f.run.session.id===this.currentId)??panels.find(f=>f.panel?.visible)??panels.at(-1)
  }
  async tab(run?:Conversation){
    const existing=run&&[...this.frames].find(f=>f.panel&&f.run===run)
    if(existing?.panel){existing.panel.reveal();this.post(existing,{type:'focus'});return existing}
    const column=this.panelFrame()?.panel?.viewColumn??(setting('openSessionsInActiveGroup',false)?vscode.ViewColumn.Active:vscode.ViewColumn.Beside)
    const previous=new Set(vscode.window.tabGroups.all.map(group=>group.viewColumn))
    const panel=vscode.window.createWebviewPanel(viewType,run?.session.title||'KinoWeft Chat',column,{retainContextWhenHidden:true,enableScripts:true})
    panel.iconPath=resource(this.ctx,'media','icon.png');this.attachFrame(panel.webview,panel,undefined,run)
    if(column===vscode.ViewColumn.Beside&&setting('lockEditorGroups',true)){
      const lock=()=>{
        const group=vscode.window.tabGroups.activeTabGroup
        if(!panel.active||!panel.viewColumn||previous.has(panel.viewColumn)||group.viewColumn!==panel.viewColumn||group.tabs.length!==1)return
        const input=group.activeTab?.input
        if(!(input instanceof vscode.TabInputWebview)||![viewType,'mainThreadWebview-'+viewType].includes(input.viewType))return
        void vscode.commands.executeCommand('workbench.action.lockEditorGroup')
      }
      const timer=setTimeout(()=>{listener.dispose();lock()},250)
      const listener=panel.onDidDispose(()=>clearTimeout(timer))
    }
    const frame=[...this.frames].find(f=>f.panel===panel);check(frame,'无法打开会话');return frame
  }
  async openAt(location:'sidebar'|'panel'){
    await vscode.workspace.getConfiguration('kinoweft').update('preferredLocation',location,vscode.ConfigurationTarget.Global)
    if(location==='panel'){await this.tab();return}
    await this.reveal()
  }
  private async targetFrame(newChat=false){
    if(setting<string>('preferredLocation','panel')==='sidebar'){
      return this.focusSidebar()
    }
    const current=this.panelFrame()
    if(!newChat&&current?.panel){current.panel.reveal();return current}
    return this.tab(newChat?undefined:this.sidebar?.run)
  }
  async fix(item:Attachment,prompt?:string){
    const signal=this.lifetime.signal
    await this.init;signal.throwIfAborted();this.guard()
    const f=await this.targetFrame();signal.throwIfAborted()
    check(this.profile,'请先登录，再从原位置执行修复');check(!f.run.pending&&!f.run.session.plan,'请先完成当前审批')
    f.run.attach(item)
    this.post(f,{type:'focus'})
    const text=prompt??(item.label.endsWith('测试失败')?'请修复这个失败的测试，并重新运行验证。':'请修复这些诊断问题并验证结果。')
    if(text)this.post(f,{type:'snippet',session:f.run.session.id,text})
  }
  private async focusEditor(){
    const editor=vscode.window.visibleTextEditors.find(e=>e.document.uri.scheme==='file')
    if(editor)await vscode.window.showTextDocument(editor.document,{viewColumn:editor.viewColumn,preserveFocus:false})
    else await vscode.commands.executeCommand('workbench.action.focusActiveEditorGroup')
  }
  selection(action:string,context:unknown){
    if(!isData(context)||typeof context.kinoweftSelection!=='string')return
    for(const f of this.frames)if(f.run.session.id===context.kinoweftSession&&f.ready&&!f.gone){
      this.post(f,{type:'selection',session:f.run.session.id,token:context.kinoweftSelection,action})
    }
  }
  async shortcut(action:string){
    const active=[...this.frames].find(f=>f.panel?.active)
    const current=active??this.sidebar
    if(action==='focusView')return this.setFocusMode(!this.focusMode)
    if(action==='toggleFocus'){
      if(active||current?.focused)return this.focusEditor()
      return this.reveal('')
    }
    const f=active??(this.sidebar?.focused?this.sidebar:undefined)??await this.targetFrame()
    if(action==='nextSession'||action==='previousSession'){
      const id=adjacentSession(this.history.search('',false,0,-1),f.run.session.id,action==='nextSession'?1:-1)
      if(id)await this.switchTo(f,id)
      return
    }
    if(action==='markSessionUnread')return this.batch([f.run.session.id],'unread')
    if(action==='renameSessionTab')return this.manage(f,f.run.session.id,'重命名')
    if(action==='addSessionTabToGroup')return this.batch([f.run.session.id],'group')
    if(action==='new')return this.show(f,this.create())
    if(action==='plan'){const plan=f.run.session.plan;if(plan)this.review(f.run,plan);else this.tip(f,'当前没有待审阅的计划');return}
    if(action==='changes')return this.post(f,{type:'screen',name:'changes'})
    this.post(f,{type:'shortcut',action})
  }
  private async focusSidebar(){
    await vscode.commands.executeCommand(mainView+'.focus');return this.sidebar??await new Promise<Frame>((resolve,reject)=>{const timer=setTimeout(()=>{this.waiting=this.waiting.filter(v=>v!==done);reject(new Error('未能打开 AI 聊天视图'))},10000);const done=(f:Frame)=>{clearTimeout(timer);resolve(f)};this.waiting.push(done)})
  }
  private async openSettings(){
    await vscode.commands.executeCommand('workbench.action.focusFirstEditorGroup')
    await vscode.commands.executeCommand('workbench.action.openSettings','@ext:'+this.ctx.extension.id)
  }
  async reveal(action?:string,uri?:vscode.Uri){
    if(action==='settings')return this.openSettings()
    const source=vscode.window.activeTextEditor,signal=this.lifetime.signal
    const other=uri&&uri.fsPath!==source?.document.uri.fsPath?this.bridge.relative(uri):undefined
    if(uri&&!other&&uri.fsPath!==source?.document.uri.fsPath)throw new Error('无法添加此文件')
    // Capture the active editor before focus moves to the webview.
    const selected=['add','explain','review'].includes(action??'')?await (other?this.bridge.attach(other,signal):this.bridge.current(true,signal)):undefined
    signal.throwIfAborted()
    const f=action===undefined?await this.focusSidebar():await this.targetFrame(action==='new')
    signal.throwIfAborted()
    if(action==='new'&&f.panel)return
    if(action==='new')this.show(f,this.create());else if(action==='history'||action==='login'||action==='logout'||action==='account')this.post(f,{type:'screen',name:action})
    else if(selected){
      signal.throwIfAborted();const r=f.run;check(!r.session.plan&&!r.pending,'请先完成当前审批')
      const reference=referenceName(selected.label),a={...selected,reference}
      const existing=r.attachments.find(item=>item.reference===reference)
      if(!existing)r.attach(a)
      else check(existing.id===a.id||existing.body===a.body,'同名引用已有不同快照，请先移除原引用')
      this.post(f,{type:'focus'});this.post(f,{type:'reference',session:r.session.id,id:existing?.id??a.id,reference})
      if(action!=='add')this.post(f,{type:'snippet',session:r.session.id,text:action==='explain'?'请解释这段代码。':'请审查这段代码，按严重程度列出问题及修复建议。'})
    }else this.post(f,{type:'focus'})
  }
  dispose(){this.disposed=true;this.obscura.dispose();this.tree?.dispose();this.watching?.dispose();this.delegation.clear();this.currentId='';this.generation++;this.refreshId++;this.lifetime.abort();this.login?.abort();this.status.dispose();this.bridge.dispose();for(const r of this.active.values())r.dispose();this.history.close();this.frames.clear()}
  private canSwitch(){
    check(!this.login&&!['restoring','signingOut'].includes(this.auth.stage),'请等待当前登录操作完成')
    check(![...this.active.values()].some(r=>r.running||r.asking||r.queue.length||this.delegation.hasRunning(r.session.id)||this.jobs.list(r.session.id).some(j=>j.state==='running')),'请先停止运行中的任务并清空队列')
  }
  private async signIn(f:Frame){
    this.canSwitch()
    const ctrl=new AbortController(),gen=this.generation,attempt=randomUUID(),gateway=this.transport.gateway
    this.login=ctrl;this.auth={stage:'opening',attempt};this.cloudError='';this.broadcast()
    try{
      const profile=await gateway.login(url=>vscode.env.openExternal(vscode.Uri.parse(url)),ctrl.signal,handle=>{
        if(gen!==this.generation||this.disposed||ctrl.signal.aborted)return
        this.handleLogin=handle
        this.auth=handle?{stage:'waiting',attempt,canCopy:handle.manualUrl.startsWith('https://'),opened:handle.opened}:{stage:'exchanging',attempt}
        this.broadcast()
      })
      if(gen!==this.generation||this.disposed)return
      this.profile=profile;this.auth={stage:'signedIn'};this.reset();this.watching??=watchLogin(()=>void this.syncLogin());void this.refresh();this.tip(f,'登录成功')
    }catch(e){
      if(gen!==this.generation||this.disposed)return
      if(e instanceof LoginError&&e.code==='account_changed'){await this.changeScope(false);return}
      const message=ctrl.signal.aborted?'已取消登录':e instanceof TypeError?'暂时无法连接后台，请检查网络后重试。':err(e)
      this.auth=this.profile?{stage:'signedIn'}:{stage:'signedOut',error:ctrl.signal.aborted?undefined:message}
      if(this.profile)this.tip(f,message)
    }finally{if(this.login===ctrl){this.handleLogin=undefined;this.login=undefined;this.broadcast()}}
  }
  private async signOut(f:Frame){
    this.canSwitch();check(this.profile,'请先登录')
    const gen=this.generation;this.auth={stage:'signingOut'};this.broadcast()
    let error=''
    try{await this.transport.gateway.logout()}catch(e){error=err(e)}
    if(gen!==this.generation||this.disposed)return
    await this.changeScope(false)
    if(error)this.tip(f,error)
  }
  private ensureIdle(run:Conversation){
    const id=run.session.id
    check(!run.running&&!run.asking&&!run.queue.length&&!this.delegation.hasRunning(id)&&!this.jobs.list(id).some(j=>j.state==='running'),'请先完成选中会话中的任务')
  }
  private async batch(ids:string[],op:SessionOperation,group?:string){
    const gen=this.generation
    check(this.profile&&this.auth.stage==='signedIn'&&ids.length&&ids.every(id=>typeof id==='string'&&id.length<=100),'无效的会话选择')
    if(op==='copyId'){
      check(ids.length===1&&this.get(ids[0]).session.revision,'请先保存会话')
      await vscode.env.clipboard.writeText(ids[0]);return
    }
    if(op==='group'&&group===undefined){
      const groups=this.history.groups()
      const choice=await vscode.window.showQuickPick([{label:'$(add) 新建分组',value:''},...groups.map(value=>({label:value,value}))],{title:`移动 ${ids.length} 个会话`})
      if(!choice)return
      group=choice.value||await vscode.window.showInputBox({title:'新建分组',placeHolder:'分组名称'})
      if(!group?.trim())return
    }
    check(gen===this.generation&&!this.disposed,'账号或工作区已切换')
    const live=new Map<string,Session>()
    for(const id of ids){
      const run=this.active.get(id)
      if(!run)continue
      if(op!=='read'&&op!=='unread')this.ensureIdle(run)
      live.set(id,run.session)
    }
    if(op==='read'||op==='unread')this.history.updateSessions(ids,{unread:op==='unread'},live)
    else if(op==='archive'||op==='restore')this.history.updateSessions(ids,{archived:op==='archive'},live)
    else if(op==='group'||op==='ungroup')this.history.updateSessions(ids,{group:op==='group'?required(group,60):''},live)
    else throw new Error('未知会话操作')
    for(const f of this.frames){
      if(op==='archive'&&live.has(f.run.session.id))this.show(f,this.create())
      else if(f.showingHistory)this.post(f,{type:'refreshHistory'})
    }
    this.broadcast()
  }
  private async switchTo(f:Frame,id:string){
    const next=this.get(id)
    if(next.session.archived){
      if(await vscode.window.showInformationMessage('恢复并打开此会话？','恢复')!=='恢复')return
      check(this.active.get(id)===next&&!f.gone,'会话已切换');await this.batch([id],'restore')
    }
    const open=[...this.frames].find(frame=>frame!==f&&frame.run===next&&!frame.gone)
    if(open?.panel){open.panel.reveal();this.markRead(open);this.post(open,{type:'focus'});return}
    if(open?.view){await this.focusSidebar();this.markRead(open);this.post(open,{type:'focus'});return}
    this.show(f,next)
  }
  private async manage(f:Frame,id:string,action?:string){
    const r=this.get(id),s=r.session;check(s.revision,'发送首条消息后即可管理会话')
    const actions=['重命名',s.pinned?'取消置顶':'置顶','设置分组','创建分支',s.archived?'恢复会话':'归档会话','删除会话']
    const item=action??await vscode.window.showQuickPick(actions,{title:s.title,placeHolder:'会话操作'});if(!item)return
    check(this.active.get(s.id)===r,'会话已关闭')
    if(item==='恢复会话'||item==='归档会话')return this.batch([id],item==='恢复会话'?'restore':'archive')
    if(item==='创建分支'){this.fork(f,s);return}
    check(!r.running&&!r.queue.length,'请先等待任务完成或清空队列')
    if(item==='重命名'||item==='设置分组'){
      const name=await vscode.window.showInputBox({title:item,value:item==='重命名'?s.title:s.group,placeHolder:item==='重命名'?'会话标题':'分组名称，留空可移除'});if(name===undefined)return
      check(this.active.get(id)===r,'会话已关闭');this.ensureIdle(r)
      if(item==='设置分组')return this.batch([id],name.trim()?'group':'ungroup',name)
      s.title=required(name.trim(),120)
    }else if(item==='删除会话'){
      check(![...this.frames].some(frame=>frame.run===r),'先关闭或切换这段会话，再从列表中删除。')
      if(await vscode.window.showWarningMessage('删除这段会话及其文件检查点？已写入的项目文件会保留。',{modal:true},'删除')!=='删除')return
      check(!r.running&&this.active.get(s.id)===r,'会话状态已变化');this.history.remove(s);this.delegation.remove(s.id);r.dispose();this.active.delete(s.id)
    }else if(item==='置顶'||item==='取消置顶')s.pinned=!s.pinned
    else throw new Error('无效的会话操作')
    if(item!=='删除会话')r.save()
    if(item==='删除会话'||s.archived)for(const frame of this.frames)if(frame.run===r)this.show(frame,this.create())
    this.post(f,{type:'refreshHistory'})
  }
  private fork(f:Frame,s:Session,end=s.entries.length){const next=this.create(branch(s,end));next.save();this.show(f,next);return next}
  private async attach(f:Frame,m:Action){
    const r=f.run;const signal=this.lifetime.signal
    const add=(a:Attachment)=>{
      signal.throwIfAborted();check(f.run===r,'会话已切换')
      if(m.kind==='mention'){
        const reference=referenceName(required(m.path,4096))
        const existing=r.attachments.find(item=>item.reference===reference)
        if(!existing)r.attach({...a,reference})
        this.post(f,{type:'attached',session:r.session.id,id:existing?.id??a.id,reference})
      }else r.attach(a)
    }
    if(m.kind==='current')add(await this.bridge.current(true,signal))
    else if(m.kind==='skill'||m.kind==='agent'||m.kind==='command'){
      this.guard();const def=this.project.info[m.kind==='skill'?'skills':m.kind==='agent'?'agents':'commands'].find(d=>d.name===m.path);check(def,'未找到项目配置')
      add(await definitionAttachment(this.root,def,m.kind))
    }
    else if(m.kind==='tabs'||m.kind==='terminal'||m.kind==='diagnostics'||m.kind==='mention'&&String(m.path).startsWith('terminal:')){
      const kind=m.kind==='mention'?'terminal':m.kind
      const label={tabs:'当前标签页',terminal:'终端输出',diagnostics:'问题与诊断'}[kind]
      const body=this.editor({tabs:'open_tabs',terminal:'terminal_output',diagnostics:'diagnostics'}[kind],m.kind==='mention'?String(m.path).slice(9):undefined)
      if(kind==='terminal'&&await vscode.window.showWarningMessage('终端中可能含有敏感信息。确认将这段输出附加到问题？',{modal:true,detail:body},'添加')!=='添加')throw new Error('未添加终端内容')
      add({kind,label:m.kind==='mention'?String(m.path):label,id:randomUUID(),body})
    }else if(m.kind==='mention')add(await this.bridge.attach(required(m.path,4096),signal))
    else{
      this.guard();const folder=m.kind==='folder'
      const files=await vscode.window.showOpenDialog({title:folder?'添加文件夹目录':'添加上下文',defaultUri:vscode.Uri.file(this.root),canSelectMany:true,canSelectFolders:folder,canSelectFiles:!folder,openLabel:'添加到聊天'})
      for(const uri of files??[]){const name=this.bridge.relative(uri);check(name,'请选择工作区内的非敏感文件');add(await this.bridge.attach(name,signal))}
    }
  }
  private async send(f:Frame,m:Action){
    const r=f.run,s=r.session;check(this.profile,'请先登录后台再发送消息');check(!f.showingHistory,'请先选择或返回一段会话');check(!this.login,'请等待登录完成')
    let text=typeof m.text==='string'?m.text.trim():''
    const match=text.match(/^\/(plan|agent)(?:\s+|$)/)
    const mode=!this.trusted||!r.model?.tools?'ask':match?(match[1] as Mode):s.mode==='ask'?'agent':s.mode;if(match)text=text.slice(match[0].length)
    const auto=this.automatic(r);check(!m.auto||auto?.id===m.auto,'选区已变化，请确认后重新发送')
    const attachments=[...r.attachments.filter(a=>!a.reference||hasReference(text,a.reference)),...r.rules]
    if(KINOWEFT_LOCAL_PREVIEW&&Array.isArray(m.mentions)&&m.mentions.length){
      const signal=this.lifetime.signal,model=s.model
      const terminals=new Set(m.mentions.filter((key):key is string=>typeof key==='string'&&key.startsWith('terminal:')))
      check(m.mentions.length<=128&&terminals.size<=3,'引用的上下文过多')
      for(const key of terminals){
        if(!hasReference(text,referenceName(key)))continue
        const name=required(key.slice(9),200)
        check((await this.bridge.matches(key,signal)).includes(key),'该终端已关闭或无输出')
        const body=this.editor('terminal_output',name)
        check(await vscode.window.showWarningMessage('终端中可能含有敏感信息。确认将这段输出附加到问题？',{modal:true,detail:body},'添加')==='添加','未添加终端内容')
        signal.throwIfAborted();this.guard();check(!f.gone&&f.run===r&&this.active.get(s.id)===r,'会话已切换')
        check(attachments.length<12,'最多添加 12 个附件')
        attachments.push({id:randomUUID(),kind:'terminal',label:key,body})
      }
      const files=await pickedFiles(text,m.mentions.filter(key=>!terminals.has(key)),attachments,name=>this.bridge.attach(name,signal))
      signal.throwIfAborted();check(!f.gone&&f.run===r&&this.active.get(s.id)===r&&s.model===model,'会话或模型已切换，请重新发送')
      attachments.push(...files)
    }
    if(r.usingMemory&&this.memory)attachments.push({id:randomUUID(),kind:'memory',label:'项目记忆',body:this.memory})
    const custom=text.match(/^\/([\w-]+)(?:\s+([\s\S]*))?$/)
    if(custom&&!match){
      const def=this.project.info.commands.find(v=>v.name===custom[1])
      const skill=this.project.info.skills.find(v=>v.name===custom[1])
      if(def||skill){this.guard();attachments.push(await definitionAttachment(this.root,(def||skill)!,def?'command':'skill',custom[2]||''));check(f.run===r&&this.active.get(s.id)===r,'会话已经切换')}
    }
    if(auto&&m.auto===auto.id&&!attachments.some(a=>a.path&&a.path===auto.path))attachments.push(auto)
    if(attachments.some(a=>a.kind!=='image'))this.guard()
    const messageId=KINOWEFT_LOCAL_PREVIEW&&typeof m.messageId==='string'?m.messageId:undefined
    r.submit({text,messageId,attachments,mode,model:s.model,effort:s.effort});r.attachments=[];r.exclude='';this.post(f,{type:'accepted',session:s.id});this.push(f)
  }
  private async handle(f:Frame,m:Action){
    if(f.gone||this.disposed)return
    if(m.type==='ready'){f.ready=true;this.push(f);for(const item of f.pending.splice(0))this.post(f,item);return}
    if(m.type==='focused'){f.focused=!!m.value;if(f.focused)this.markRead(f);return}
    const r=f.run,s=r.session,id=typeof m.id==='string'?m.id:'',item=()=>{const e=s.entries.find(e=>e.id===id);check(e,'消息不存在');return e}
    check(f.ready&&m.session===s.id,'会话已切换，请重试')
    if(!this.profile||this.auth.stage!=='signedIn')check(['screen','login','retryLogin','copyLogin','reopenLogin','completeLogin','cancelLogin'].includes(m.type),'请先完成登录')
    switch(m.type){
      case 'screen':f.showingHistory=m.name==='history';break
      case 'new':this.show(f,this.create(newSession(s.model,this.initialMode())));break
      case 'tab':case 'sidebar':{
        const location=m.type==='tab'?'panel':'sidebar'
        await vscode.workspace.getConfiguration('kinoweft').update('preferredLocation',location,vscode.ConfigurationTarget.Global)
        const target=location==='panel'?await this.tab(r):await this.focusSidebar()
        if(target.run!==r&&this.active.get(s.id)===r)this.show(target,r)
        break
      }
      case 'searchSessions':return this.history.matchingSessions(required(m.query,512))
      case 'olderMessages':
        check(KINOWEFT_LOCAL_PREVIEW&&m.panelRequest&&id===s.id,'会话已切换，请重试')
        return olderMessagePage(s.entries,required(m.before,128))
      case 'subagentTranscript':
        check(KINOWEFT_LOCAL_PREVIEW&&m.panelRequest,'无效的会话请求')
        return this.delegation.transcript(s.id,id)
      case 'history':{
        if(KINOWEFT_LOCAL_PREVIEW&&m.request==='panel'){
          const index=sessionIndex(this.history.search('',false,0,-1),this.history.search('',true,0,-1),this.history.groups())
          this.post(f,{type:'history',session:s.id,request:'panel',token:m.token,...index});break
        }
        const offset=typeof m.offset==='number'&&Number.isSafeInteger(m.offset)&&m.offset>0?Math.min(m.offset,1000000):0;const rows=this.summaries(String(m.query||''),m.archived===true,offset);this.post(f,{type:'history',session:s.id,items:rows.slice(0,50),offset,more:rows.length>50,request:m.request});break}
      case 'load':{
        await this.switchTo(f,id)
        if(KINOWEFT_LOCAL_PREVIEW&&m.panelRequest)check(f.run.session.id===id,'会话未在此窗口打开')
        break
      }
      case 'sessions':{
        check(Array.isArray(m.ids)&&m.ids.length<=10000&&typeof m.op==='string','请选择会话')
        await this.batch(m.ids,m.op as SessionOperation);break
      }
      case 'manage':await this.manage(f,id);break
      case 'renameSession':{
        const run=this.get(id),session=run.session
        check(session.revision&&!run.running&&!run.queue.length,'当前会话暂时无法重命名')
        check(session.title===m.previous,'标题已更改，请重试')
        const previous=session.title
        session.title=required(m.title,120).trim()
        try{run.save()}catch(error){session.title=previous;throw error}
        this.post(f,{type:'refreshHistory'});break
      }
      case 'archiveSession':{
        const entry=this.get(id).session
        check(typeof m.archived==='boolean'&&entry.archived!==m.archived,'会话状态已变化')
        await this.manage(f,id,m.archived?'归档会话':'恢复会话');break
      }
      case 'refresh':await this.refresh();break
      case 'openWorkspace':await vscode.commands.executeCommand(this.root?'workbench.trust.manage':'workbench.action.files.openFolder');break
      case 'mode':{check(typeof m.mode==='string'&&Object.hasOwn(modes,m.mode),'未知模式');check(m.mode!=='bypass'||setting('allowDangerouslySkipPermissions',true),'当前设置已禁止切换到跳过确认（Bypass）模式');s.mode=m.mode as Mode;this.log(`mode -> ${s.mode} (session=${s.id})`);if(r.pending&&((s.mode==='bypass'&&(r.pending.kind==='read'||r.pending.kind==='edit'||(!s.blockCommands&&(r.pending.kind==='command'||r.pending.kind==='external'))))||(s.mode==='edits'&&r.pending.kind==='edit'))){r.choose(r.pending.id,{approved:true,revision:r.pending.revision})}if(!r.running&&s.revision)r.save();else r.notify();break}
      case 'effort':{
        check(m.model===undefined||m.model===s.model,'模型已切换，请重新选择思考强度')
        check(r.model&&effortFor(r.model,m.effort)===m.effort,'该模型不支持所选思考强度')
        s.effort=effortFor(r.model,m.effort)
        if(s.effort!=='max')void this.ctx.globalState.update('effort.'+this.history.scope+'.'+s.model,s.effort)
        if(s.revision&&!r.running)r.save();else r.notify();break
      }
      case 'model':{const model=this.models.find(v=>modelKey(v)===m.model);check(model,'模型不可用');s.model=modelKey(model);s.effort=this.preferred(s.model);void this.ctx.globalState.update('model.'+this.history.scope,s.model);if(s.revision&&!r.running)r.save();else r.notify();break}
      case 'files':{f.find?.abort();const ctrl=new AbortController();f.find=ctrl;const items=await this.bridge.matches(String(m.query??''),ctrl.signal);if(!ctrl.signal.aborted&&f.run===r)this.post(f,{type:'files',session:s.id,request:m.request,items});break}
      case 'attach':{
        try{await this.attach(f,m)}catch(e){
          if(m.kind==='mention'&&typeof m.path==='string')this.post(f,{type:'attachFailed',session:s.id,reference:referenceName(m.path)})
          throw e
        }break
      }
      case 'reviewNotification':{
        const waiting=()=>!f.gone&&f.run===r&&(r.pending?.id===id||s.plan?.id===id)
        if(!waiting())break
        const view='查看'
        if(await vscode.window.showInformationMessage(s.plan?'KinoWeft 的计划等待审阅':'KinoWeft 有一项操作等待确认',view)===view&&waiting()){
          if(f.panel)f.panel.reveal();else await this.focusSidebar()
        }
        break
      }
      case 'openWorkspaceFile':await this.bridge.openFile(required(m.path,4096));break
      case 'openSentFile':{
        const entry=item(),index=m.index
        check(entry.message.role==='user'&&typeof index==='number'&&Number.isSafeInteger(index)&&index>=0,'无效附件')
        const label=entry.labels?.[index]
        check(label,'没有找到该附件')
        await this.bridge.openFile(label.replace(/#\d+(?:-\d+)?$/,''));break
      }
      case 'openAttachment':{const a=r.attachments.find(item=>item.id===id)??this.automatic(r);check(a?.id===id,'该附件已失效');await this.bridge.openAttachment(a);break}
      case 'image':r.attach(imageAttachment(required(m.label,300),required(m.body,8_000_000)));break
      case 'remove':{
        const a=r.attachments.find(a=>a.id===id),auto=this.bridge.automatic(false,()=>this.broadcast())
        if(auto&&(auto.id===id||a?.path===auto.path))r.exclude=auto.id
        r.attachments=r.attachments.filter(a=>a.id!==id);r.notify();break
      }
      case 'side':{
        check(!this.login&&!f.showingHistory,'请先返回聊天')
        const response=await r.askSide(required(m.text,20000))
        if(KINOWEFT_LOCAL_PREVIEW&&m.panelRequest){check(!response.error,response.error||'未获得回复');return response.answer}
        break
      }
      case 'stopSide':r.stopSide();break
      case 'clearSide':r.stopSide(true);break
      case 'send':await this.send(f,m);break
      case 'stop':r.stop();break
      case 'sendQueuedNow':r.sendQueuedNow(id);break
      case 'dequeue':r.removeQueued(id);break
      case 'pauseQueue':r.pauseQueue();break
      case 'editQueued':check(typeof m.text==='string','无效消息');r.editQueued(id,m.text);break
      case 'moveQueued':check(m.direction===1||m.direction===-1,'队列位置无效');r.moveQueued(id,m.direction);break
      case 'resume':r.resume();break
      case 'dismiss':r.error='';r.notice='';r.notify();break
      case 'permissionList':return this.rulebook().read()
      case 'permissionChange':{
        const book=this.rulebook(),change=mutation(m),gen=this.generation
        const guard=()=>{
          check(!f.gone&&gen===this.generation&&f.run===r&&this.active.get(s.id)===r&&!s.archived,'会话已变化，请重新打开权限设置')
          this.guard(change.source==='projectSettings'?projectFile:undefined)
        }
        guard()
        if(!change.remove&&change.behavior==='allow'||change.remove&&change.behavior!=='allow'){
          const scope={localSettings:'当前项目（仅自己）',userSettings:'此账号的所有项目',projectSettings:'当前项目（共享文件）'}[change.source]
          const detail=`${change.rule}\n${scope}\n${change.remove?'删除限制后将按其余规则和当前模式执行。':'匹配的操作可以跳过逐次确认。命令以当前用户权限运行，可能访问工作区以外的文件和网络。'}`
          check(await vscode.window.showWarningMessage(change.remove?'移除此权限限制？':'允许自动执行这条规则？',{modal:true,detail},'确认')==='确认','已取消权限更改')
        }
        guard()
        const snapshot=await book.change(change,guard)
        guard()
        return snapshot
      }
      case 'revoke':r.readApproved=false;r.notify();break
      case 'selectHunks':case 'resetEdit':{
        check(r.pending?.id===id&&(r.pending.revision??0)===m.revision,'差异已过期，请核对最新内容')
        if(m.type==='resetEdit')r.resetEdit(id)
        else{check(Array.isArray(m.selected)&&m.selected.every(Number.isSafeInteger),'无效的更改范围');r.selectEdit(id,m.selected)}
        await this.bridge.reviews.sync(r);break
      }
      case 'decide':if(m.approved&&r.pending?.kind==='edit')this.bridge.reviews.validate(r);r.choose(id,{revision:typeof m.revision==='number'?m.revision:undefined,approved:m.approved===true,acceptEdits:m.acceptEdits===true,bypass:m.bypass===true,remember:m.remember===true,note:typeof m.note==='string'?m.note.slice(0,4096):undefined,selected:Array.isArray(m.selected)?m.selected.filter(x=>Number.isSafeInteger(x)):undefined});break
      case 'rewindPoints':case 'rewindPreview':{
        const reply={type:m.type,session:s.id,request:m.request,id}
        try{
          if(m.type==='rewindPoints')this.post(f,{...reply,...rewindPoints(s.entries,id)})
          else{
            this.ensureIdle(r)
            const preview=await r.rewindFiles(id)
            if(f.run===r)this.post(f,{...reply,preview})
          }
        }catch(e){if(f.run===r)this.post(f,{...reply,error:err(e)})}
        break
      }
      case 'rewindFiles':{
        this.ensureIdle(r)
        check(m.dryRun===true||typeof m.checkpoint==='string','请先预览回退范围')
        return r.rewindFiles(id,m.dryRun===true?undefined:String(m.checkpoint))
      }
      case 'rewind':{
        const action=m.action;check(action==='fork'||action==='code'||action==='both'||action==='session','未知回退操作')
        check(!this.delegation.hasRunning(s.id),'请先等待子任务完成')
        if(action==='both'||action==='code')check(typeof m.checkpoint==='string','请先确认文件回退预览')
        const user=item(),next=await r.rewind(id,action,typeof m.checkpoint==='string'?m.checkpoint:undefined)
        if(!next||this.active.get(s.id)!==r)return
        const run=this.create(next)
        for(const frame of this.frames)if(frame.run===r&&(frame===f||s.archived)){
          this.show(frame,run);this.post(frame,{type:'draft',session:next.id,text:user.prompt??user.message.content})
          if(user.labels?.length)this.tip(frame,'已恢复提问，请重新选择要附加的上下文')
        }
        this.broadcast();break
      }
      case 'undo':await r.undo(id||undefined,typeof m.turn==='string'?m.turn:undefined);break
      case 'stopJob':{
        check(id&&[...this.delegation.list(s.id),...this.jobs.list(s.id)].some(j=>j.id===id&&j.state==='running'),'任务已结束或不存在')
        if(!this.delegation.stop(id,s.id))this.jobs.stop(id,s.id)
        break
      }
      case 'detachJob':check(this.delegation.detach(id,s.id)||this.jobs.detach(id,s.id),'任务已结束或已在后台运行');break
      case 'rule':{
        this.guard();const file=required(m.path);const idx=r.rules.findIndex(a=>a.path===file)
        if(idx>=0)r.rules.splice(idx,1)
        else{
          const rule=await projectRule(this.root,file,this.project.info)
          check(r.rules.reduce((n,a)=>n+a.body.length,0)+rule.body.length<=100000,'所选规则过长')
          if(await vscode.window.showInformationMessage('在本会话的后续消息中附带此规则？',{modal:true,detail:rule.label+'\n'+rule.body.slice(0,3000)},'启用')!=='启用')return
          this.guard();check(this.active.get(s.id)===r,'会话已经切换');if(!r.rules.some(x=>x.path===file))r.rules.push(rule)
        }
        r.notify();break
      }
      case 'memorySave':{
        this.guard();check(this.profile,'请先登录');check(typeof m.value==='string','记忆格式无效')
        try{this.history.remember(m.value,typeof m.previous==='string'?m.previous:undefined)}finally{
          this.memory=this.history.memory();if(!this.memory)for(const run of this.active.values())run.usingMemory=false
          this.broadcast()
        }
        if(!m.panelRequest)this.tip(f,this.memory?'项目记忆已保存到本机':'已清空项目记忆');break
      }
      case 'memoryUse':this.guard();check(this.profile&&this.memory,'请先保存项目记忆');r.usingMemory=typeof m.value==='boolean'?m.value:!r.usingMemory;r.notify();break
      case 'hooks':this.guard();check(!s.blockCommands,'当前会话禁止执行命令');check(!r.running,'请等待当前任务完成再切换 Hook');r.hookEnabled=!r.hookEnabled;r.notify();break
      case 'memoryPreview':this.guard();await this.bridge.markdown('项目记忆',this.memory);break
      case 'projectFile':{
        this.guard()
        if(m.path==='AGENTS.md'&&!this.project.info.rules.includes(m.path)){
          const uri=vscode.Uri.file(await safePath(this.root,m.path,true))
          const exists=await vscode.workspace.fs.stat(uri).then(()=>true,()=>false)
          await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(exists?uri:uri.with({scheme:'untitled'})));break
        }
        const p=required(m.path);const info=this.project.info;check(info.rules.includes(p)||[...info.agents,...info.commands,...info.skills].some(d=>d.path===p),'未找到项目定义');await this.bridge.openFile(p);break
      }
      case 'editorFocus':await this.focusEditor();break
      case 'newTab':{
        const run=id?this.get(id):undefined
        check(!run?.session.archived,'请先恢复已归档的会话')
        const target=await this.tab(run)
        if(typeof m.text==='string'&&m.text.trim()&&!target.gone&&this.active.get(target.run.session.id)===target.run)
          this.post(target,{type:'draft',session:target.run.session.id,text:required(m.text,200000)})
        break
      }
      case 'closeView':if(f.panel)f.panel.dispose();else await vscode.commands.executeCommand('workbench.action.closeAuxiliaryBar');break
      case 'findMessages':{
        const offset=typeof m.offset==='number'&&Number.isSafeInteger(m.offset)&&m.offset>0?m.offset:0
        this.post(f,{type:'matches',session:s.id,request:m.request,offset,...findMessages(s.entries,String(m.query||''),m.bookmarks===true,offset)});break
      }
      case 'recall':this.post(f,{type:'recall',session:s.id,request:m.request,item:previousQuestion(s.entries,id)});break
      case 'earlier':case 'later':case 'latest':case 'jump':case 'prompt':{
        const target=m.type==='prompt'?adjacentPrompt(s.entries,id,m.direction===-1?-1:1):m.type==='jump'?item():undefined
        if(!target&&m.type==='prompt'){this.tip(f,m.direction===-1?'已到第一条提问':'已到最后一条提问');break}
        const start=Math.max(0,Math.min(s.entries.length-60,(f.at??s.entries.length)-24))
        const at=target?s.entries.indexOf(target):m.type==='earlier'?Math.max(0,start-56)+24:m.type==='later'?start+80:s.entries.length
        f.at=at>=s.entries.length-36?undefined:at;this.push(f)
        this.post(f,{type:'locate',session:s.id,id:target?.id??(m.type==='latest'?'':s.entries[m.type==='earlier'?start:start+59]?.id)});break
      }
      case 'bookmarks':return sessionBookmarks(s)
      case 'bookmarkedResponses':return bookmarkedResponses(s,m.ids)
      case 'bookmark':{
        this.history.bookmark(s,id,typeof m.value==='boolean'?m.value:undefined)
        r.notify();return sessionBookmarks(s)
      }
      case 'copy':{const e=id?item():s.entries.findLast(e=>e.message.role==='assistant'&&e.message.content);check(e,'没有可复制的回复');await vscode.env.clipboard.writeText(e.prompt??e.message.content);this.tip(f,'已复制');break}
      case 'code':{const text=required(m.text,500000);if(m.op==='copy'){await vscode.env.clipboard.writeText(text);this.tip(f,'代码已复制')}else if(m.op==='new')await vscode.window.showTextDocument(await vscode.workspace.openTextDocument({content:text}));else if(m.op==='insert'){const editor=vscode.window.activeTextEditor;check(editor&&this.bridge.relative(editor.document.uri),'请先打开工作区中的文本文件');check(await editor.edit(b=>b.replace(editor.selection,text)),'无法插入代码')}break}
      case 'link':{const u=new URL(required(m.url,4096));check(u.protocol==='https:'&&!u.username&&!u.password,'仅支持 HTTPS 链接');if(await vscode.window.showInformationMessage(`在浏览器中打开 ${u.host}？`,{modal:true,detail:u.href},'打开')==='打开')await vscode.env.openExternal(vscode.Uri.parse(u.href));break}
      case 'forkSession':{
        check(KINOWEFT_LOCAL_PREVIEW&&m.panelRequest,'无效的会话请求')
        check(!r.running&&!r.queue.length&&!s.archived&&s.entries.length,'请在会话完成后创建分支')
        const copy=forkAt(s,id,m.manual===true)
        this.history.save(copy);this.tree?.refresh()
        return summary(copy)
      }
      case 'fork':{let end=id?s.entries.indexOf(item())+1:s.entries.length;while(end<s.entries.length&&s.entries[end].message.role==='tool')end++;this.fork(f,s,end);break}
      case 'compact':{check(!r.running&&!s.plan&&!r.queue.length,'请等待当前任务完成');const next=this.create(compact(s));next.save();this.show(f,next);break}
      case 'edit':case 'retry':{
        const source=item()
        if(m.type==='retry'){
          check(!r.running&&!r.queue.length,'请先等待当前任务和队列完成')
          check(m.model===s.model&&r.model,'模型已变更，请重新确认')
          check(!source.modelUnavailable||source.model!==s.model,'当前模型不可用，请更换模型')
        }
        const index=s.entries.indexOf(source),pos=s.entries.slice(0,index+1).findLastIndex(e=>e.message.role==='user');check(pos>=0,'找不到原提问')
        const user=s.entries[pos];const next=this.fork(f,s,pos)
        if(m.type==='edit'){this.post(f,{type:'draft',text:user.prompt??user.message.content});if(user.labels?.length)this.tip(f,'已建立分支，请重新确认需要的附件')}
        else next.submit({text:user.prompt??user.message.content,attachments:[],mode:s.mode,model:s.model,effort:s.effort,retry:user});break
      }
      case 'exportText':return exportText(s)
      case 'openSettingsJson':await vscode.commands.executeCommand('workbench.action.openSettingsJson');break
      case 'openSettings':await this.openSettings();break
      case 'problemReport':await this.bridge.markdown('KinoWeft 问题报告',`# KinoWeft ${this.ctx.extension.packageJSON.version} · ${process.platform} ${process.arch}\n\n## 操作步骤\n\n## 实际结果\n\n## 预期结果`);break
      case 'terminalChat':{
        this.guard();check(this.cliReady,'未安装当前平台的 KinoWeft CLI')
        const terminal=vscode.window.createTerminal({name:'KinoWeft',cwd:this.root,shellPath:this.jobs.cli,shellArgs:['chat','--workspace',this.root,...(r.model?['--model',r.model.id]:[])]});terminal.show();break
      }
      case 'outputStyle':{
        check(m.value==='default'||m.value==='concise'||m.value==='explanatory','无效的输出风格');s.outputStyle=m.value
        if(s.revision&&!r.running)r.save();else r.notify();break
      }
      case 'browserControl':{
        this.obscura.setUserControl(m.take===true);break
      }
      case 'browserNavigate':{
        if(typeof m.url==='string'&&m.url.trim())void this.obscura.navigate(m.url)
        break
      }
      case 'browserRefresh':{
        void this.obscura.refresh(typeof m.width==='number'?m.width:undefined,typeof m.height==='number'?m.height:undefined);break
      }
      case 'browserOpenExternal':{
        const raw=typeof m.url==='string'?m.url.trim():this.obscura.state.url
        if(raw){
          const target=/^https?:\/\//i.test(raw)?raw:`https://${raw}`
          try{await vscode.env.openExternal(vscode.Uri.parse(target))}catch{}
        }
        break
      }
      case 'browserInteract':{
        void this.obscura.interact(m);break
      }
      case 'setupObscura':{
        const gen=this.generation
        const guard=()=>{
          check(!this.disposed&&!f.gone&&gen===this.generation&&f.run===r&&this.active.get(s.id)===r&&!s.archived,'会话已变化，请重新打开 MCP 设置')
          this.guard(toolsPath);this.ensureIdle(r)
          check(!this.loading&&!this.project.info.configError,'请先扫描工作区工具配置')
        }
        guard()
        this.tip(f,'正在检查/下载 Obscura（纯 Rust 无头浏览器）…')
        const bin=await ensureObscura(this.ctx.globalStorageUri.fsPath,this.ctx.extensionPath)
        const result=await changeMcp(this.root,{name:'browser',remove:false,version:this.project.info.configVersion??'missing',program:bin,args:['mcp']},guard,async detail=>
          await vscode.window.showWarningMessage('启用内置浏览器（Obscura MCP）？',{modal:true,detail},'确认')==='确认')
        if(this.disposed||gen!==this.generation)return
        this.project.info.configVersion=result.version
        this.project.configured=this.configured=result.configured
        for(const run of this.active.values())run.inspection.reset()
        this.tip(f,'已启用 Obscura 浏览器能力，Agent 可直接调用。')
        this.broadcast();break
      }
      case 'changeMcp':{
        const gen=this.generation
        const guard=()=>{
          check(!this.disposed&&!f.gone&&gen===this.generation&&f.run===r&&this.active.get(s.id)===r&&!s.archived,'会话已变化，请重新打开 MCP 设置')
          this.guard(toolsPath);this.ensureIdle(r)
          check(!this.loading&&!this.project.info.configError&&!!m.version&&this.project.info.configVersion===m.version,'请重新扫描工作区工具配置')
        }
        const result=await changeMcp(this.root,m,guard,async detail=>
          await vscode.window.showWarningMessage(m.remove?'移除项目 MCP 服务？':'添加项目 MCP 服务？',{modal:true,detail},'确认')==='确认')
        if(this.disposed||gen!==this.generation)return
        this.project.info.configVersion=result.version
        this.project.configured=this.configured=result.configured
        for(const run of this.active.values())run.inspection.reset()
        this.broadcast();break
      }
      case 'toolEnabled':{
        this.guard();this.ensureIdle(r);check(typeof m.value==='boolean','开关状态无效')
        setToolEnabled(s,this.configured,id,m.value);r.inspection.reset()
        if(s.revision)r.save();else r.notify();break
      }
      case 'stopInspection':{
        if(r.inspection.state?.key===id){r.inspection.reset();r.notify()}
        break
      }
      case 'inspectTool':{
        this.ensureIdle(r);check(this.cliReady,'未安装当前平台的 KinoWeft CLI')
        check(decision((await this.rulebook().read()).rules,'mcp',{server:id.slice(4),tool:'tools/list'})!=='deny','权限规则已拒绝此 MCP 服务')
        check(!f.gone&&f.run===r&&this.active.get(s.id)===r,'会话已变化')
        await r.inspection.inspect(s,id,this,()=>r.notify(),async command=>{
          const detail=`${command}\n\n工作目录 ${this.root}\n此进程可访问网络和工作区外文件。只请求工具列表，结果不会发给模型。`
          const ok=await vscode.window.showWarningMessage(`启动 MCP 服务 ${id.slice(4)} 并检查工具？`,{modal:true,detail},'启动并检查')
          if(ok!=='启动并检查')return false
          const policy=decision((await this.rulebook().read()).rules,'mcp',{server:id.slice(4),tool:'tools/list'})
          return policy!=='deny'&&!f.gone&&f.run===r&&this.active.get(s.id)===r
        });break
      }
      case 'blockCommands':{
        this.guard();this.ensureIdle(r);check(typeof m.value==='boolean','无效的执行限制');s.blockCommands=m.value
        if(s.blockCommands){r.hookEnabled=false;r.inspection.reset()}
        if(s.revision)r.save();else r.notify();break
      }
      case 'export':{const u=await vscode.window.showSaveDialog({title:'导出会话',filters:{Markdown:['md']},defaultUri:vscode.Uri.file(path.join(this.root||this.ctx.globalStorageUri.fsPath,'KinoWeft.md'))});if(u)await vscode.workspace.fs.writeFile(u,Buffer.from(exportText(s)));break}
      case 'focus':await this.setFocusMode(typeof m.value==='boolean'?m.value:!this.focusMode);break
      case 'diff':case 'openFile':{const edit=this.history.edits(s.id).find(x=>x.id===id);check(edit,'找不到该更改');if(m.type==='diff')await this.bridge.preview(edit);else await this.bridge.openFile(edit.path);break}
      case 'preview':{const proposal=r.pending;check(proposal?.proposal&&proposal.id===id,'尚无更改预览或已过期');await this.bridge.proposed(r);break}
      case 'planDocument':{
        const plan=item();check(plan.mode==='plan'&&plan.message.role==='assistant'&&!plan.partial&&!plan.message.tool_calls?.length,'没有可用计划')
        await this.bridge.openPlan(s.id,id,plan.message.content,Number.isSafeInteger(m.line)?Number(m.line):0,Number.isSafeInteger(m.end)?Number(m.end):0);break
      }
      case 'planReview':{
        const action=m.action;check(action==='execute'||action==='feedback'||action==='discuss','未知计划操作');check(this.profile,'请先登录')
        check(typeof m.note==='string'&&m.note.length<=12000,'计划反馈过长');r.reviewPlan(id,action,m.note,m.acceptEdits===true);break
      }
      case 'removeComment':r.removeComment(id,required(m.comment));break
      case 'toolsConfig':await this.bridge.config();break
      case 'retryLogin':if(!this.profile&&this.auth.stage==='offline'&&!this.login)await this.changeScope(false);break
      case 'login':await this.signIn(f);break
      case 'cancelLogin':case 'copyLogin':case 'reopenLogin':case 'completeLogin':{
        const handle=this.handleLogin
        check(handle&&this.login&&!this.login.signal.aborted&&this.auth.stage==='waiting'&&m.attempt===this.auth.attempt,'授权请求已过期，请重新登录')
        if(m.type==='cancelLogin')this.login.abort()
        else if(m.type==='copyLogin'){check(this.auth.canCopy,'请在浏览器中完成授权');await vscode.env.clipboard.writeText(handle.manualUrl);this.tip(f,'登录链接已复制')}
        else if(m.type==='reopenLogin'){
          const opened=await Promise.resolve(vscode.env.openExternal(vscode.Uri.parse(handle.automaticUrl))).catch(()=>false)
          if(handle===this.handleLogin){this.auth={...this.auth,opened};this.broadcast()}
        }else handle.complete(required(m.code,128))
        break
      }
      case 'logout':await this.signOut(f);break
      case 'checkin':{
        const profile=this.profile;check(profile,'请先登录')
        if(this.claiming||profile.wallet.checked_in)break
        this.claiming=true;this.walletRevision++;this.broadcast()
        try{
          const result=await this.transport.gateway.checkin()
          if(profile===this.profile){
            profile.wallet=result.wallet
            this.post(f,{type:'walletNotice',text:result.awarded>0?`已领取 ${result.awarded} 积分`:'今日已签到'})
          }
        }catch(e){if(profile===this.profile)this.post(f,{type:'walletNotice',text:err(e)})}
        finally{if(profile===this.profile){this.claiming=false;this.broadcast()}}
        break
      }
      case 'usage':{const items=await this.transport.gateway.usage();await this.bridge.markdown('用量明细',items.map(t=>`- ${new Date(t.created_at*1000).toLocaleString()} · ${t.model} · 输入 ${t.input_tokens} / 输出 ${t.output_tokens} · ${usageAmount(t)} · ${t.status}`).join('\n')||'暂无用量');break}
      case 'dashboard':{const target=m.page==='pricing'?'/pricing':'/dashboard';await vscode.env.openExternal(vscode.Uri.parse(this.transport.gateway.origin+target));break}
      case 'setting':{
        if(m.key==='contextUsageThreshold'){
          check(typeof m.value==='number'&&m.value>=0&&m.value<=100,'请填写 0 到 100 的百分比')
          await vscode.workspace.getConfiguration('kinoweft').update(m.key,m.value,vscode.ConfigurationTarget.Global);this.broadcast();break
        }
        check(m.key==='scrollToBottomOnSend'||m.key==='showMessageTimestamps'||m.key==='pinPrompt'||m.key==='attachSelection'||m.key==='attachOpenFile'||m.key==='useCtrlEnterToSend'||m.key==='escapeStopsGeneration'||m.key==='enableNewConversationShortcut'||m.key==='enableReopenClosedSessionShortcut'||m.key==='allowDangerouslySkipPermissions'||m.key==='promptSuggestions'||m.key==='continueAfterReload'||m.key==='useTerminal','无效设置');await vscode.workspace.getConfiguration('kinoweft').update(m.key,m.value===true,vscode.ConfigurationTarget.Global);if(m.key==='allowDangerouslySkipPermissions'&&m.value!==true){for(const run of this.active.values()){if(run.session.mode==='bypass'){run.session.mode='agent';if(!run.running&&run.session.revision)run.save()}}}this.broadcast();break}
    }
  }
  private logger?:vscode.OutputChannel
  attachLogger(channel:vscode.OutputChannel){this.logger=channel;this.log('KinoWeft chat activated')}
  log(message:string){this.logger?.appendLine(`[${new Date().toISOString()}] ${message}`)}
  openInTerminal(){
    const cwd=this.root||undefined
    const existing=vscode.window.terminals.find(t=>t.name==='KinoWeft')
    const term=existing??vscode.window.createTerminal({name:'KinoWeft',cwd})
    term.show(false)
    if(!existing)term.sendText('kinoweft')
    this.log(`opened integrated terminal${cwd?' cwd='+cwd:''}`)
  }
  decideProposedDiff(approved:boolean){
    const f=[...this.frames].find(v=>v.run.pending?.kind==='edit')
    if(!f?.run.pending)return
    if(approved)this.bridge.reviews.validate(f.run)
    f.run.choose(f.run.pending.id,{approved,revision:f.run.pending.revision})
  }
  refreshSessionChanges(){for(const f of this.frames){f.run.refreshChanges();f.run.notify(true)}}
  async insertAtMention(){
    const ed=vscode.window.activeTextEditor
    if(!ed)return
    const rel=this.bridge.relative(ed.document.uri)
    if(!rel)return
    const sel=ed.selection
    const mention=sel.isEmpty?`@${rel} `:`@${rel}:${sel.start.line+1}-${sel.end.line+1} `
    await this.reveal('')
    const f=[...this.frames][0]
    if(f)this.post(f,{type:'snippet',session:f.run.session.id,text:mention})
  }
  async openLinkInBrowser(url?:string|vscode.Uri){
    const raw=typeof url==='string'?url:url instanceof vscode.Uri?url.toString():await vscode.window.showInputBox({title:'在内置浏览器中打开链接',placeHolder:'https://...'})
    if(!raw?.trim())return
    await this.reveal('')
    const f=[...this.frames][0]
    if(f)this.post(f,{type:'browserNavigate',url:raw.trim()})
  }
}
export function activate(ctx:vscode.ExtensionContext){
  const host=new Host(ctx);ctx.subscriptions.push(host,vscode.window.registerWebviewViewProvider(mainView,host,{webviewOptions:{retainContextWhenHidden:true}}),vscode.window.registerWebviewPanelSerializer(viewType,host))
  for(const [name,action] of Object.entries({toggleChat:'',addContext:'add',newChat:'new',explain:'explain',review:'review',history:'history',settings:'settings',signIn:'login',signOut:'logout',account:'account',openTab:'tab',openSidebar:'sidebar'}))ctx.subscriptions.push(vscode.commands.registerCommand('kinoweft.'+name,(uri?:vscode.Uri)=>{if(name==='toggleChat'&&setting('useTerminal',false)&&host.trusted){host.openInTerminal();return}return (action==='tab'?host.openAt('panel'):action==='sidebar'?host.openAt('sidebar'):host.reveal(action,uri instanceof vscode.Uri?uri:undefined)).catch(e=>{host.log(`command ${name} failed: ${err(e)}`);vscode.window.showErrorMessage(err(e))})}))
  const enabled=()=>setting('showFixActions',true)&&host.trusted
  const title='用 KinoWeft 修复'
  ctx.subscriptions.push(vscode.languages.registerCodeActionsProvider({scheme:'file'},{provideCodeActions(doc,range,context){
    if(!enabled()||!host.bridge.relative(doc.uri))return []
    const issues=context.diagnostics.filter(d=>d.severity<=vscode.DiagnosticSeverity.Warning&&d.range.intersection(range))
    if(!issues.length)return []
    const invoked=context.triggerKind===vscode.CodeActionTriggerKind.Invoke
    if(context.only){
      if(!context.only.contains(vscode.CodeActionKind.QuickFix)||!invoked||range.isEmpty||!issues.some(d=>d.range.isEqual(range)))return []
    }else{
      if(!(range instanceof vscode.Selection))return []
      if(invoked&&vscode.languages.getDiagnostics(doc.uri).some(d=>!d.range.intersection(range)&&(d.range.start.line===range.end.line||d.range.end.line===range.end.line)))return []
    }
    const fix=new vscode.CodeAction(title,vscode.CodeActionKind.QuickFix)
    fix.diagnostics=issues;fix.command={command:'kinoweft.fixProblem',title,arguments:[doc.uri,range]};return [fix]
  }},{providedCodeActionKinds:[vscode.CodeActionKind.QuickFix]}))
  ctx.subscriptions.push(vscode.commands.registerCommand('kinoweft.fixProblem',async(uri,range)=>{
    if(!enabled()||!(uri instanceof vscode.Uri)||!(range instanceof vscode.Range))return
    try{await host.fix(host.bridge.problem(uri,range))}catch(e){void vscode.window.showErrorMessage(err(e))}
  }),vscode.commands.registerCommand('kinoweft.fixTestFailure',async value=>{
    if(!enabled())return
    try{await host.fix(host.bridge.failure(value))}catch(e){void vscode.window.showErrorMessage(err(e))}
  }))
  ctx.subscriptions.push(vscode.commands.registerCommand('kinoweft.addCellToChat',async value=>{
    try{
      if(isData(value)&&value.from==='cellContainer')await vscode.commands.executeCommand('notebook.cell.quitEdit')
      const {item,prompt}=await host.bridge.notebookCell(value);await host.fix(item,prompt)
    }catch(e){void vscode.window.showErrorMessage(err(e))}
  }),vscode.commands.registerCommand('kinoweft.resolveMergeConflicts',async(...values:unknown[])=>{
    if(!enabled())return
    try{
      const {item,skipped}=await host.bridge.mergeConflicts(values)
      if(skipped)void vscode.window.showWarningMessage(`已跳过 ${skipped} 个不可引用的文件`)
      await host.fix(item,'请解决所列文件的 Git 合并冲突，保留双方有效改动并验证结果。')
    }catch(e){void vscode.window.showErrorMessage(err(e))}
  }))
  for(const name of ['quoteSelection','askAboutSelection'])ctx.subscriptions.push(vscode.commands.registerCommand('kinoweft.'+name,context=>host.selection(name,context)))
  for(const name of ['nextSession','previousSession','markSessionUnread','renameSessionTab','addSessionTabToGroup','toggleFocus','previousPrompt','nextPrompt','lastMessage','focusView','changes','plan','new'])ctx.subscriptions.push(vscode.commands.registerCommand('kinoweft.'+name,()=>host.shortcut(name).catch(e=>vscode.window.showErrorMessage(err(e)))))
  ctx.subscriptions.push(vscode.commands.registerCommand('kinoweft.reopenClosedSession',()=>host.reopenClosedSession().catch(e=>vscode.window.showErrorMessage(err(e)))))
  ctx.subscriptions.push(vscode.commands.registerCommand('kinoweft.addPlanComment',()=>host.addPlanComment().catch(e=>vscode.window.showErrorMessage(err(e)))))
  for(const name of ['acceptChange','rejectChange'])ctx.subscriptions.push(vscode.commands.registerCommand('kinoweft.'+name,(uri?:vscode.Uri,line?:number,revision?:number)=>host.bridge.reviews.atCursor(name==='acceptChange',uri,line,revision).catch(e=>vscode.window.showErrorMessage(err(e)))))
  const output=vscode.window.createOutputChannel('KinoWeft')
  host.attachLogger(output)
  ctx.subscriptions.push(output)
  ctx.subscriptions.push(vscode.commands.registerCommand('kinoweft.showLogs',()=>output.show(true)))
  for(const name of ['acceptProposedDiff','rejectProposedDiff'])ctx.subscriptions.push(vscode.commands.registerCommand('kinoweft.'+name,()=>host.decideProposedDiff(name==='acceptProposedDiff')))
  ctx.subscriptions.push(vscode.commands.registerCommand('kinoweft.refreshSessionChanges',()=>host.refreshSessionChanges()))
  ctx.subscriptions.push(vscode.commands.registerCommand('kinoweft.insertAtMention',()=>host.insertAtMention().catch(e=>vscode.window.showErrorMessage(err(e)))))
  ctx.subscriptions.push(vscode.commands.registerCommand('kinoweft.openLinkInBrowser',(url?:string|vscode.Uri)=>host.openLinkInBrowser(url).catch(e=>vscode.window.showErrorMessage(err(e)))))
  let timer:NodeJS.Timeout|undefined
  const changed=()=>{clearTimeout(timer);timer=setTimeout(()=>host.broadcast(),100)}
  const filters=vscode.workspace.createFileSystemWatcher('**/{.gitignore,.ignore}')
  const invalidate=()=>{host.bridge.resetFilter();changed()}
  ctx.subscriptions.push(filters,filters.onDidCreate(invalidate),filters.onDidChange(invalidate),filters.onDidDelete(invalidate))
  ctx.subscriptions.push(vscode.window.onDidChangeWindowState(e=>{if(e.focused)void host.syncLogin()}),vscode.window.onDidChangeActiveTextEditor(changed),vscode.window.onDidChangeTextEditorSelection(changed),vscode.window.tabGroups.onDidChangeTabs(e=>{if(e.closed.some(tab=>!(tab.input instanceof vscode.TabInputWebview&&[viewType,'mainThreadWebview-'+viewType].includes(tab.input.viewType))))void host.clearClosedSession()}),vscode.workspace.onDidGrantWorkspaceTrust(()=>void host.changeScope(true)),vscode.workspace.onDidChangeWorkspaceFolders(()=>void host.changeScope(true)),vscode.workspace.onDidChangeConfiguration(e=>{if(e.affectsConfiguration('kinoweft.respectGitIgnore'))invalidate();else if(e.affectsConfiguration('kinoweft'))changed()}),{dispose:()=>clearTimeout(timer)})
}
