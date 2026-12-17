import {randomUUID,createHash} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {mkdirSync} from 'node:fs'
import {join} from 'node:path'
import {check,type Session,type Summary,type Mode,type Entry,type Edit,type Row} from './types.ts'
export const scopeKey=(root:string,account:string)=>createHash('sha256').update(account+'\0'+root).digest('hex')
export const newSession=(model='',mode:Mode='agent'):Session=>({id:randomUUID(),title:'',model,mode,effort:'default',archived:false,updated:Date.now(),revision:0,entries:[]})
export function branch(s:Session,end=s.entries.length){
  const copy=newSession(s.model,s.mode)
  copy.disabledTools=s.disabledTools?.slice();copy.blockCommands=s.blockCommands;copy.outputStyle=s.outputStyle;copy.effort=s.effort;copy.parent=s.id;copy.title='分支 · '+(s.title||'新会话').replace(/^分支 · /,'');copy.group=s.group
  copy.entries=structuredClone(s.entries.slice(0,end));return copy
}
// The webview identifies an inclusive checkpoint by message UUID. Never split a tool batch.
export function forkAt(s:Session,id:string,manual:boolean){
  const index=s.entries.findIndex(e=>e.id===id)
  check(index>=0,'找不到分支位置，请重新打开会话')
  let end=index+1
  while(end<s.entries.length&&s.entries[end].message.role==='tool')end++
  const copy=branch(s,end)
  if(manual&&copy.mode==='edits')copy.mode='agent'
  return copy
}
export function summary(s:Session):Summary {
  return {disabledTools:s.disabledTools,outputStyle:s.outputStyle,blockCommands:s.blockCommands,id:s.id,title:s.title,updated:s.updated,model:s.model,mode:s.mode,archived:s.archived,parent:s.parent,pinned:s.pinned,group:s.group,count:s.entries.length}
}
export function row(e:Entry):Row {
  const {message,...meta}=e
  return {...meta,role:message.role,text:e.prompt??message.content,tool:message.name,calls:message.tool_calls?.map(c=>c.name)}
}
export function compact(s:Session){
  const last=s.entries.findLastIndex(e=>e.message.role==='user')
  check(last>=0,'没有可压缩的消息')
  const keep=last>0 && JSON.stringify(s.entries.slice(last)).length<20000?last:s.entries.length
  let room=3200
  const outline:string[]=[]
  for (const e of s.entries.slice(0,keep).reverse()){
    if(e.partial || e.message.role==='tool'||!room)continue
    const t=(e.prompt??e.message.content).trim(); if(!t)continue
    const piece=Array.from(t).slice(0,Math.min(500,room)).join(''); room=Math.max(0,room-piece.length)
    outline.unshift(`${e.message.role==='user'?'用户':'助手'} · ${piece}${piece.length<t.length?'…':''}`)
  }
  const copy=branch(s,0);copy.title='精简 · '+s.title.replace(/^精简 · /,'')
  const turn=randomUUID();const base={turn,model:s.model,modelName:'本地摘录',time:Date.now(),mode:s.mode,compact:true}
  copy.entries=[{...base,id:randomUUID(),message:{role:'user',content:'历史对话摘录，仅作参考\n'+outline.join('\n')}},{...base,id:randomUUID(),message:{role:'assistant',content:'已保留以上摘录。原会话仍在历史记录中。'}},...structuredClone(s.entries.slice(keep))]
  return copy
}
export function exportText(s:Session){return '# '+(s.title||'新会话')+'\n\n'+s.entries.map(e=>`## ${e.message.role==='user'?'你':e.message.name || e.modelName}\n\n${e.labels?.length?'附件 · '+e.labels.join('、')+'\n\n':''}${row(e).text}${e.partial?'\n\n（未完成）':''}`).join('\n\n')}
// Messages are immutable except for bookmarks, which live separately in the session header.
// Revisions keep a second IDE window from replacing a newer conversation.
export class History {
  private db:DatabaseSync
  readonly scope:string
  constructor(folder:string,scope:string){
    mkdirSync(folder,{recursive:true,mode:0o700});this.scope=scope;this.db=new DatabaseSync(join(folder,'chat.sqlite3'))
    this.db.exec(`PRAGMA foreign_keys=ON; PRAGMA busy_timeout=3000; PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS permission_lists(scope TEXT PRIMARY KEY, rules TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS memory(scope TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sessions(scope TEXT,id TEXT,title TEXT,updated INTEGER,archived INTEGER,pinned INTEGER,revision INTEGER,meta TEXT,PRIMARY KEY(scope,id));
    CREATE TABLE IF NOT EXISTS session_groups(scope TEXT,name TEXT,position INTEGER,PRIMARY KEY(scope,name));
    CREATE TABLE IF NOT EXISTS unread(scope TEXT,session TEXT,PRIMARY KEY(scope,session),FOREIGN KEY(scope,session) REFERENCES sessions(scope,id) ON DELETE CASCADE);
    CREATE INDEX IF NOT EXISTS ordering ON sessions(scope,archived,pinned DESC,updated DESC);
    CREATE TABLE IF NOT EXISTS entries(scope TEXT,session TEXT,ordinal INTEGER,body TEXT,payload TEXT,PRIMARY KEY(scope,session,ordinal),FOREIGN KEY(scope,session) REFERENCES sessions(scope,id) ON DELETE CASCADE);
    CREATE TABLE IF NOT EXISTS edits(scope TEXT,session TEXT,id TEXT,state TEXT,payload TEXT,PRIMARY KEY(scope,session,id),FOREIGN KEY(scope,session) REFERENCES sessions(scope,id) ON DELETE CASCADE);`)
    // Import groups created before empty folders and manual ordering were supported.
    if(!this.db.prepare('SELECT 1 FROM session_groups WHERE scope=? LIMIT 1').get(scope)){
      this.db.prepare(`INSERT OR IGNORE INTO session_groups
        SELECT scope,json_extract(meta,'$.group'),row_number() OVER (ORDER BY max(updated) DESC)
        FROM sessions WHERE scope=? AND json_extract(meta,'$.group')<>'' GROUP BY scope,json_extract(meta,'$.group')`).run(scope)
    }
  }
  groups(){return this.db.prepare('SELECT name FROM session_groups WHERE scope=? ORDER BY position,name').all(this.scope).map(row=>String(row.name))}
  createGroup(name:string,allowExisting=false){
    name=name.trim();check(name&&name.length<=60,'请输入 1 到 60 个字符的分组名称')
    const result=this.db.prepare(`INSERT OR IGNORE INTO session_groups SELECT ?,?,coalesce(max(position),0)+1 FROM session_groups WHERE scope=?`).run(this.scope,name,this.scope)
    check(allowExisting||result.changes===1,'该分组已存在')
  }
  swapGroups(a:string,b:string){
    check(a!==b,'请选择不同分组')
    this.db.exec('BEGIN IMMEDIATE')
    try{
      const pos=this.db.prepare('SELECT position FROM session_groups WHERE scope=? AND name=?')
      const first=pos.get(this.scope,a),second=pos.get(this.scope,b);check(first&&second,'分组已变化，请刷新列表')
      const move=this.db.prepare('UPDATE session_groups SET position=? WHERE scope=? AND name=?')
      move.run(second.position,this.scope,a);move.run(first.position,this.scope,b)
      this.db.exec('COMMIT')
    }catch(e){this.db.exec('ROLLBACK');throw e}
  }
  editGroup(name:string,value:string,live:Map<string,Session>){
    const next=value.trim();if(name===next)return
    this.updateSessions([],{group:next},live,name)
  }
  readPermissionList(key:string):unknown{
    return JSON.parse(String(this.db.prepare('SELECT rules FROM permission_lists WHERE scope=?').get(key)?.rules??'[]'))
  }
  writePermissionList(key:string,items:import('./permissions.ts').PermissionRule[],previous:unknown){
    const result=this.db.prepare('INSERT INTO permission_lists VALUES(?,?) ON CONFLICT(scope) DO UPDATE SET rules=excluded.rules WHERE permission_lists.rules=?').run(key,JSON.stringify(items),JSON.stringify(previous))
    check(result.changes===1,'其他窗口已修改权限规则，请刷新后重试')
  }
  memory(){return String(this.db.prepare('SELECT body FROM memory WHERE scope=?').get(this.scope)?.body??'')}
  remember(body:string,previous?:string){
    check(body.length<=16000,'项目记忆最多 16000 个字符')
    if(previous!==undefined){
      this.db.exec('BEGIN IMMEDIATE')
      try{
        check(previous===this.memory(),'项目记忆已在另一个窗口修改，请重新加载')
        this.remember(body);this.db.exec('COMMIT');return
      }catch(e){this.db.exec('ROLLBACK');throw e}
    }
    if(!body.trim())this.db.prepare('DELETE FROM memory WHERE scope=?').run(this.scope)
    else this.db.prepare('INSERT INTO memory VALUES(?,?) ON CONFLICT(scope) DO UPDATE SET body=excluded.body').run(this.scope,body.trim())
  }
  close(){this.db.close()}
  save(s:Session){this.commit([s])}
  // Bookmarks never change the conversation's activity date or the stored message payload.
  bookmark(s:Session,id:string,value?:boolean){
    const entry=s.entries.find(e=>e.id===id)
    check(entry?.message.role==='assistant'&&!entry.partial&&entry.message.content,'只能收藏已完成的回复')
    const enabled=value??!entry.bookmark
    if(enabled===!!entry.bookmark)return
    const ids=s.entries.filter(e=>e===entry?enabled:e.bookmark).map(e=>e.id)
    const changed=this.db.prepare(`UPDATE sessions SET meta=json_set(meta,'$.bookmarks',json(?)),revision=revision+1
      WHERE scope=? AND id=? AND revision=?`).run(JSON.stringify(ids),this.scope,s.id,s.revision)
    check(changed.changes===1,'会话已变化，请刷新后重新收藏')
    entry.bookmark=enabled;s.revision++
  }
  // Saving a replacement and archiving the old conversation must either both succeed or both fail.
  rewind(s:Session,end:number,replace:boolean){
    const next=branch(s,end)
    if(!replace){this.save(next);return next}
    next.title=s.title;next.pinned=s.pinned;next.parent=s.parent
    const archived={...s,archived:true};this.commit([archived,next]);Object.assign(s,archived)
    return next
  }
  private commit(sessions:Session[]){
    this.db.exec('BEGIN IMMEDIATE')
    try{
      const patches=sessions.map(s=>this.persist(s))
      this.db.exec('COMMIT');sessions.forEach((s,i)=>Object.assign(s,patches[i]))
    }catch(e){this.db.exec('ROLLBACK');throw e}
  }
  private persist(s:Session){
    if(s.group&&!s.revision)this.createGroup(s.group,true)
    const updated=Date.now(),v=s.revision+1
    const meta=JSON.stringify({...summary(s),updated,effort:s.effort,plan:s.plan,bookmarks:s.entries.filter(e=>e.bookmark).map(e=>e.id)})
      if(!s.revision)this.db.prepare('INSERT INTO sessions VALUES(?,?,?,?,?,?,?,?)').run(this.scope,s.id,s.title,updated,+s.archived,Number(!!s.pinned),v,meta)
      else check(this.db.prepare('UPDATE sessions SET title=?,updated=?,archived=?,pinned=?,revision=?,meta=? WHERE scope=? AND id=? AND revision=?').run(s.title,updated,+s.archived,Number(!!s.pinned),v,meta,this.scope,s.id,s.revision).changes===1,'另一个窗口已更改本会话，请重新打开或创建分支')
      const n=Number(this.db.prepare('SELECT count(*) as n FROM entries WHERE scope=? AND session=?').get(this.scope,s.id)?.n)
      check(n<=s.entries.length,'请通过分支保留原始消息')
      const insert=this.db.prepare('INSERT INTO entries VALUES(?,?,?,?,?)')
      for(let i=n;i<s.entries.length;i++){const e=s.entries[i];insert.run(this.scope,s.id,i,e.prompt??e.message.content,JSON.stringify(e))}
      return {updated,revision:v}
  }
  load(id:string):Session{
    const r=this.db.prepare('SELECT meta,revision FROM sessions WHERE scope=? AND id=?').get(this.scope,id);check(r,'未找到当前账户与工作区中的会话')
    const {bookmarks,...meta}=JSON.parse(String(r.meta));const marked=new Set(bookmarks)
    const entries=this.db.prepare('SELECT payload FROM entries WHERE scope=? AND session=? ORDER BY ordinal').all(this.scope,id).map(r=>{const e=JSON.parse(String(r.payload));e.bookmark=marked.has(e.id);return e})
    return {...meta,entries,revision:Number(r.revision)}
  }
  search(query='',archived=false,offset=0,limit=100):Summary[]{
    const q=query.trim().slice(0,512)
    const rows=this.db.prepare(`SELECT meta,
      EXISTS(SELECT 1 FROM unread u WHERE u.scope=s.scope AND u.session=s.id) AS unread,
      CASE WHEN ?='' OR instr(lower(title),lower(?))>0 THEN '' ELSE (
        SELECT substr(e.body,max(1,instr(lower(e.body),lower(?))-36),length(?)+128)
        FROM entries e WHERE e.scope=s.scope AND e.session=s.id AND instr(lower(e.body),lower(?))>0
          AND json_extract(e.payload,'$.message.role') IN ('user','assistant')
        ORDER BY e.ordinal DESC LIMIT 1
      ) END AS excerpt
      FROM sessions s WHERE scope=? AND archived=? AND excerpt IS NOT NULL
      ORDER BY pinned DESC,updated DESC,rowid DESC LIMIT ? OFFSET ?`).all(q,q,q,q,q,this.scope,+archived,limit,offset)
    return rows.map(row=>{
      const m=JSON.parse(String(row.meta));delete m.bookmarks
      if(row.unread)m.unread=true
      if(m.plan)m.pending=true
      delete m.plan
      if(row.excerpt)m.excerpt=String(row.excerpt).replace(/\s+/g,' ')
      return m
    })
  }
  matchingSessions(query:string){
    const text=query.trim().slice(0,512)
    if(!text)return []
    return [false,true].flatMap(archived=>this.search(text,archived,0,-1)
      .filter(item=>item.excerpt).map(item=>({id:item.id,line:item.excerpt})))
  }
  setUnread(id:string,value:boolean){
    if(value)this.db.prepare('INSERT OR IGNORE INTO unread SELECT scope,id FROM sessions WHERE scope=? AND id=?').run(this.scope,id)
    else this.db.prepare('DELETE FROM unread WHERE scope=? AND session=?').run(this.scope,id)
  }
  // Metadata-only changes must not rewrite messages or change the recent-session order.
  updateSessions(ids:string[],patch:{archived:boolean}|{unread:boolean}|{group:string},live:Map<string,Session>,source?:string){
    check(source!==undefined||ids.length>0&&new Set(ids).size===ids.length,'会话选择无效')
    const group='group' in patch?patch.group.trim():''
    check(group.length<=60,'分组名称过长')
    const get=this.db.prepare('SELECT revision,meta FROM sessions WHERE scope=? AND id=?')
    const write=this.db.prepare('UPDATE sessions SET archived=?,meta=?,revision=revision+1 WHERE scope=? AND id=? AND revision=?')
    const changes:{session:Session;revision:number;group?:string;archived:boolean}[]=[]
    this.db.exec('BEGIN IMMEDIATE')
    try{
      if(source!==undefined){
        check('group' in patch&&this.groups().includes(source),'分组已变化，请刷新列表')
        check(!group||!this.groups().includes(group),'该分组已存在')
        ids=this.db.prepare(`SELECT id FROM sessions WHERE scope=? AND json_extract(meta,'$.group')=?`).all(this.scope,source).map(r=>String(r.id))
        if(group)this.db.prepare('UPDATE session_groups SET name=? WHERE scope=? AND name=?').run(group,this.scope,source)
        else this.db.prepare('DELETE FROM session_groups WHERE scope=? AND name=?').run(this.scope,source)
      }else if(group)this.createGroup(group,true)
      for(const id of ids){
        const row=get.get(this.scope,id);check(row,'会话已移除，请刷新列表')
        if('unread' in patch){this.setUnread(id,patch.unread);continue}
        const session=live.get(id),revision=Number(row.revision),meta=JSON.parse(String(row.meta))
        check(!session||session.revision===revision,'另一个窗口已更改本会话，请刷新列表')
        if('archived' in patch){
          check(meta.archived!==patch.archived,'归档状态已变化，请刷新列表')
          check(!patch.archived||!meta.plan,'请先处理待审阅的计划')
          meta.archived=patch.archived
        }else meta.group=group||undefined
        check(write.run(+meta.archived,JSON.stringify(meta),this.scope,id,revision).changes===1,'会话已变化，请重试')
        if(session)changes.push({session,revision:revision+1,group:meta.group,archived:meta.archived})
      }
      this.db.exec('COMMIT')
    }catch(e){this.db.exec('ROLLBACK');throw e}
    for(const {session,...patch} of changes)Object.assign(session,patch)
  }
  group(sessions:Session[],name:string){
    this.updateSessions(sessions.map(s=>s.id),{group:name},new Map(sessions.map(s=>[s.id,s])))
  }
  archiveInactive(days:number,open:string[],now=Date.now()){
    if(![1,2,7,14].includes(days))return
    this.db.prepare(`UPDATE sessions SET archived=1,revision=revision+1,meta=json_set(meta,'$.archived',json('true'))
      WHERE scope=? AND archived=0 AND pinned=0 AND updated<? AND json_extract(meta,'$.group') IS NULL AND json_extract(meta,'$.plan') IS NULL
      AND id NOT IN (SELECT session FROM unread WHERE scope=?) AND id NOT IN (SELECT value FROM json_each(?))`).run(this.scope,now-days*86400000,this.scope,JSON.stringify(open))
  }
  remove(s:Session){check(this.db.prepare('DELETE FROM sessions WHERE scope=? AND id=? AND revision=?').run(this.scope,s.id,s.revision).changes===1,'会话已变化，请刷新列表')}
  stage(e:Edit){this.db.prepare('INSERT INTO edits VALUES(?,?,?,?,?)').run(this.scope,e.session,e.id,'pending',JSON.stringify(e))}
  mark(session:string,id:string,state:Edit['state']){check(this.db.prepare('UPDATE edits SET state=? WHERE scope=? AND session=? AND id=?').run(state,this.scope,session,id).changes===1,'检查点不存在')}
  edits(session:string):Edit[]{return this.db.prepare('SELECT state,payload FROM edits WHERE scope=? AND session=? ORDER BY rowid DESC').all(this.scope,session).map(r=>({...JSON.parse(String(r.payload)),state:r.state}))}
}

// Search only the text the user can see. A user entry's message can contain hidden
// file bodies, while `prompt` contains the displayed question.
export function findMessages(entries:Entry[],query:string,bookmarks:boolean,offset=0){
 const needle=query.trim().slice(0,512).toLowerCase()
 const items:import('./types.ts').Match[]=[]
 for(let i=entries.length-1;i>=0;i--){
  const e=entries[i]
  if(bookmarks&&!e.bookmark)continue
  const text=e.prompt??e.message.content
  if(!text&&e.message.tool_calls?.length)continue
  const pos=needle?text.toLowerCase().indexOf(needle):0
  if(pos<0)continue
  if(offset>0){offset--;continue}
  if(items.length===50)return {items,more:true}
  const start=Math.max(0,pos-36),end=pos+Math.max(128,needle.length+48)
  items.push({id:e.id,role:e.message.role,modelName:e.message.name??e.modelName,time:e.time,text:(start?'…':'')+text.slice(start,end).replace(/\s+/g,' ')+(end<text.length?'…':'')})
 }
 return {items,more:false}
}
// Page backwards by stable message ID, independent of the currently rendered transcript.
export function rewindPoints(entries:Entry[],before=''){
 const end=before?entries.findIndex(e=>e.id===before):entries.length
 check(end>=0,'提问已失效，请重新打开会话')
 const points=[]
 for(let i=end-1;i>=0;i--){
  const e=entries[i]
  if(e.message.role!=='user'||e.compact)continue
  if(points.length===40)return {points,more:true}
  const label=e.prompt?.trim()||e.labels?.join('、')||'附件提问'
  points.push({id:e.id,text:label.length>180?label.slice(0,179)+'…':label,time:e.time})
 }
 return {points,more:false}
}
export function previousQuestion(entries:Entry[],before:string){
 const end=before?entries.findIndex(e=>e.id===before):entries.length
 for(let i=end-1;i>=0;i--){
  const e=entries[i]
  if(e.message.role!=='user'||e.compact)continue
  const text=(e.prompt??e.message.content).trim()
  if(text)return {id:e.id,text}
 }
}
export function adjacentPrompt(entries:Entry[],from:string,step:1|-1){
 const start=from?entries.findIndex(e=>e.id===from):step===1?-1:entries.length
 if(from&&start<0)return
 for(let i=start+step;i>=0&&i<entries.length;i+=step)if(entries[i].message.role==='user')return entries[i]
}
export function messagePage(entries:Entry[],at=entries.length){
 const start=Math.max(0,Math.min(entries.length-60,at-24)),end=start+60
 return {rows:entries.slice(start,end).map(row),earlier:start>0,later:end<entries.length}
}

// Claude Code requests older messages by cursor. Keep the cursor stable even
// when the transcript is longer than the visible page.
export function olderMessagePage(entries:Entry[],before:string){
 const end=entries.findIndex(e=>e.id===before)
 check(end>=0,'历史消息已变化，请重新加载会话')
 const start=Math.max(0,end-60)
 return {rows:entries.slice(start,end).map(row),older:start?{before:entries[start].id}:undefined}
}

export function sessionBookmarks(s:Session){
  return s.entries.filter(e=>e.bookmark&&e.message.role==='assistant'&&!e.partial&&e.message.content)
    .map(e=>({uuid:e.id,writtenAt:e.time,addedAt:e.time}))
}
export function bookmarkedResponses(s:Session,ids:unknown){
  check(Array.isArray(ids)&&ids.length<=1000&&ids.every(id=>typeof id==='string'&&id.length<=128),'无效的书签列表')
  const requested=new Set(ids)
  return Object.fromEntries(s.entries.filter(e=>requested.has(e.id)&&e.bookmark&&e.message.role==='assistant'&&!e.partial)
    .map(e=>[e.id,e.message.content]))
}
