import * as vscode from 'vscode'
import {filterSessions,states,type Status} from './sessions.ts'
import {check,err, type Summary} from './types.ts'

type Item={kind:'session';value:Summary}|{kind:'group';name:string;items:Summary[]}|{kind:'archive'}
type Actions={
 scope:()=>string; current:()=>string; list:(archived:boolean)=>Summary[]; open:(id:string,tab:boolean)=>Promise<void>;
 manage:(id:string,action:string)=>Promise<void>;group:(ids:string[],name:string)=>void
}
const label=(s:Summary)=>s.pending?'等待确认':s.running?'运行中':s.unread?'未读':''
export class SessionTree implements vscode.TreeDataProvider<Item>,vscode.Disposable{
 private readonly actions:Actions
 private readonly events=new vscode.EventEmitter<Item|undefined>()
 private readonly view:vscode.TreeView<Item>
 private readonly commands:vscode.Disposable[]=[]
 private filters:Status[]=[]
 readonly onDidChangeTreeData=this.events.event
 constructor(actions:Actions){
   this.actions=actions
   this.view=vscode.window.createTreeView('kinoweft.sessions',{treeDataProvider:this,canSelectMany:true,showCollapseAll:true})
   for(const name of ['openSession','sessionInTab','sessionFilter','activeSessions','sessionRename','sessionPin','sessionGroup','sessionArchive','sessionDelete','sessionRestore','renameGroup','removeGroup','sessionFork','sessionUngroup']){
     this.commands.push(vscode.commands.registerCommand('kinoweft.'+name,(item?:Item,selection?:Item[])=>this.act(name,item,selection).catch(e=>vscode.window.showErrorMessage(err(e)))))
   }
 }
 dispose(){this.commands.forEach(c=>c.dispose());this.events.dispose();this.view.dispose()}
 refresh(){this.events.fire(undefined)}
 getTreeItem(node:Item){
   if(node.kind==='archive'){
    const item=new vscode.TreeItem('已归档',vscode.TreeItemCollapsibleState.Collapsed);item.iconPath=new vscode.ThemeIcon('archive');item.id='archive';return item
   }
   if(node.kind==='group'){
    const item=new vscode.TreeItem(node.name,vscode.TreeItemCollapsibleState.Expanded);item.id='group:'+node.name;item.contextValue='group';item.description=String(node.items.length);item.iconPath=new vscode.ThemeIcon('folder');return item
   }
   const s=node.value,item=new vscode.TreeItem(s.title||'新会话')
   item.id=s.id;item.contextValue=s.archived?'archived':s.group?'grouped':'session'
   item.description=label(s)|| (this.actions.current()===s.id?'当前':'')
   item.tooltip=[s.title,s.model.replace(/^cloud:/,''),new Date(s.updated).toLocaleString(),label(s)].filter(Boolean).join('\n')
   item.iconPath=new vscode.ThemeIcon(s.pending?'bell-dot':s.running?'loading~spin':s.unread?'circle-filled':s.pinned?'pin':s.parent?'git-branch':'comment',s.pending?new vscode.ThemeColor('list.warningForeground'):s.unread?new vscode.ThemeColor('textLink.foreground'):undefined)
   item.command={title:'打开会话',command:'kinoweft.openSession',arguments:[node]};return item
 }
 getChildren(node?:Item):Item[]{
   const row=(value:Summary):Item=>({kind:'session',value})
   if(node)return node.kind==='group'?node.items.map(row):node.kind==='archive'?this.actions.list(true).map(row):[]
   const account=this.actions.scope();if(!account){this.view.message='登录 KinoWeft 后查看当前项目的会话。';this.view.badge=undefined;return []}
   const all=this.actions.list(false),list=filterSessions(all,this.actions.current(),this.filters)
   const notify=all.filter(s=>s.unread||s.pending).length
   this.view.badge=notify?{value:notify,tooltip:'等待确认或未读的会话'}:undefined
   this.view.description=this.filters.map(f=>states[f]).join(' · ')
   this.view.message=list.length?undefined:this.filters.length?'没有符合条件的会话。':'点击 + 新建会话。'
   const groups=new Map<string,Summary[]>()
   for(const s of list)if(s.group){if(!groups.has(s.group))groups.set(s.group,[]);groups.get(s.group)!.push(s)}
   const rows:Item[]=Array.from(groups,([name,items])=>({kind:'group',name,items}))
   rows.push(...list.filter(s=>!s.group).map(row));if(!this.filters.length)rows.push({kind:'archive'});return rows
 }
 private async act(name:string,node?:Item,selection?:Item[]){
   const scope=this.actions.scope(),checkCurrent=()=>check(scope&&this.actions.scope()===scope,'账号或工作区已切换')
   if(name==='sessionFilter'){
     const picks=await vscode.window.showQuickPick((Object.keys(states) as Status[]).map(key=>({key,label:states[key],picked:this.filters.includes(key)})),{canPickMany:true,title:'按状态筛选',placeHolder:'取消所有勾选以显示全部会话'})
     if(picks){this.filters=picks.map(v=>v.key);this.refresh()}return
   }
   if(name==='activeSessions'){
     this.filters=this.filters.includes('active')?this.filters.filter(f=>f!=='active'):[...this.filters,'active'];this.refresh();return
   }
   if(!node||node.kind==='archive')return
   checkCurrent()
   if(node.kind==='group'){
     const value=name==='removeGroup'?'':await vscode.window.showInputBox({title:'重命名分组',value:node.name})
     if(value===undefined)return
     checkCurrent();this.actions.group(this.actions.list(false).filter(s=>s.group===node.name).map(s=>s.id),value);this.refresh();return
   }
   const {id}=node.value
   if(name==='openSession'||name==='sessionInTab')return this.actions.open(id,name==='sessionInTab')
   if(name==='sessionGroup'||name==='sessionUngroup'){
     const ids=[...new Set([id,...(selection??[]).flatMap(n=>n.kind==='session'&&!n.value.archived?[n.value.id]:[])])]
     let group=''
     if(name==='sessionGroup'){
       const names=[...new Set(this.actions.list(false).flatMap(s=>s.group?[s.group]:[]))]
       const pick=await vscode.window.showQuickPick([{label:'$(add) 新建分组',name:''},...names.map(name=>({label:name,name}))],{title:`移动 ${ids.length} 个会话`});if(!pick)return
       group=pick.name||(await vscode.window.showInputBox({title:'新建分组',placeHolder:'分组名称'}))?.trim()||'';if(!group)return
     }
     checkCurrent();this.actions.group(ids,group);this.refresh();return
   }
   const action=({sessionRename:'重命名',sessionPin:node.value.pinned?'取消置顶':'置顶',sessionDelete:'删除会话',sessionArchive:'归档会话',sessionRestore:'恢复会话',sessionFork:'创建分支'} as Record<string,string>)[name]
   if(action)await this.actions.manage(id,action)
 }
}
