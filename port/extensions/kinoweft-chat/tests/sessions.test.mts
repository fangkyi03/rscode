import {test, type TestContext} from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {History,newSession} from '../src/history.ts'
function fixture(t:TestContext){
 const path=mkdtempSync(join(tmpdir(),'kino-tree-'))
 const db=new History(path,'first'),other=new History(path,'second')
 t.after(()=>{db.close();other.close();rmSync(path,{recursive:true,force:true})})
 const items=['idle','current','running','input','unread'].map(title=>{const session=newSession();session.title=title;db.save(session);return session})
 return {db,other,items,path}
}
test('activity bar filter includes current, running, waiting and unread, and combines filters by union',async t=>{
 const {db,items}=fixture(t);const {filterSessions}=await import('../src/sessions.ts')
 const rows=db.search().map(m=>({...m,pending:m.title==='input',running:m.title==='input'||m.title==='running',unread:m.title==='unread'}))
 assert.deepEqual(filterSessions(rows,items[1].id,['active']).map(r=>r.title).sort(),['current','input','running','unread'])
 assert.deepEqual(filterSessions(rows,'',['working']).map(r=>r.title),['running'])
 assert.equal(filterSessions(rows,'',['active','complete']).length,5)
 assert.equal(filterSessions(rows,'',[]).length,5)
})
test('unread state survives reopening, is scoped and does not invalidate pending edits',t=>{
 const {db,other,items:[s]}=fixture(t);db.setUnread(s.id,true);assert.equal(db.search('idle')[0].unread,true);assert.equal(other.search().length,0);db.save(s);assert.equal(db.search('idle')[0].unread,true);db.setUnread(s.id,false);assert.ok(!db.search('idle')[0].unread)
 db.setUnread(s.id,true);db.remove(s);assert.equal(db.search('idle').length,0)
})
test('moving multiple sessions is atomic and renaming or removing groups preserves conversations',t=>{
 const {db,items:[a,b]}=fixture(t);db.group([a,b],'first');assert.equal(db.search().filter(s=>s.group==='first').length,2)
 const stale=db.load(b.id);db.save(b);assert.throws(()=>db.group([a,stale],'broken'));assert.equal(db.load(a.id).group,'first');assert.equal(a.group,'first')
 db.group([a,b],'second');db.group([a,b],'');assert.equal(db.search().length,5);assert.ok(!db.load(b.id).group)
})
test('inactive archive excludes unread, active, grouped, pinned, and plans awaiting review',t=>{
 const {db,items:[idle,current,pinned,grouped,unread]}=fixture(t);db.setUnread(unread.id,true);pinned.pinned=true;db.save(pinned);grouped.group='keep';db.save(grouped);const review=newSession();review.plan={id:'pending',comments:[]};db.save(review)
 db.archiveInactive(0,[current.id],Date.now()+20*86400000);assert.equal(db.search('',true).length,0)
 db.archiveInactive(14,[current.id],Date.now()+20*86400000);assert.deepEqual(db.search('',true).map(s=>s.id),[idle.id]);assert.equal(db.load(idle.id).archived,true)
})

test('prompt recall is bound to a valid cursor, omits synthetic turns and never includes attached file bodies',async()=>{
 const {previousQuestion}=await import('../src/history.ts')
 const meta={turn:'turn',time:1,model:'model',modelName:'model',mode:'agent' as const}
 const entries:import('../src/types.ts').Entry[]=[
  {...meta,id:'a',message:{role:'user',content:'    第一问   '}},
  {...meta,id:'b',message:{role:'user',content:'conversation summary'},compact:true},
  {...meta,id:'c',message:{role:'assistant',content:'answer'}},
  {...meta,id:'d',message:{role:'user',content:'file body'},prompt:'  '},
  {...meta,id:'e',message:{role:'user',content:'file body'},prompt:'第二问'},
 ]
 assert.deepEqual(previousQuestion(entries,''),{id:'e',text:'第二问'})
 assert.deepEqual(previousQuestion(entries,'e'),{id:'a',text:'第一问'})
 assert.equal(previousQuestion(entries,'a'),undefined);assert.equal(previousQuestion(entries,'gone'),undefined)
})

test('batch changes preserve order, isolate accounts and roll back if another window changed a session',t=>{
 const {db,other,items:[a,b]}=fixture(t),ids=[a.id,b.id],live=new Map([[a.id,a],[b.id,b]])
 const order=db.search().map(s=>s.id)
 db.updateSessions(ids,{group:'Release'},live);assert.equal(b.group,'Release');assert.deepEqual(db.search().map(s=>s.id),order)
 db.updateSessions(ids,{unread:true},live);assert.equal(db.search().filter(s=>s.unread).length,2)
 assert.throws(()=>other.updateSessions(ids,{unread:false},new Map()))
 assert.throws(()=>db.updateSessions([a.id,'missing'],{unread:false},live));assert.equal(db.search().filter(s=>s.unread).length,2)
 db.updateSessions(ids,{archived:true},live);assert.equal(db.search('',true).length,2);assert.equal(a.archived,true)
 db.updateSessions(ids,{archived:false},live);assert.deepEqual(db.search().map(s=>s.id),order)
 const latest=db.load(b.id);latest.title='elsewhere';db.save(latest)
 assert.throws(()=>db.updateSessions(ids,{archived:true},live));assert.equal(db.load(a.id).archived,false);assert.equal(a.archived,false)
 assert.throws(()=>db.updateSessions([a.id,a.id],{group:''},live));assert.equal(a.group,'Release')
})
test('step commands stop at boundaries, skip archived sessions and range selection follows visual order',async t=>{
 const {db}=fixture(t),{selectedSessions,adjacentSession}=await import('../src/sessions.ts')
 const rows=db.search(),[a,b,c,d,e]=rows; b.archived=true
 assert.equal(adjacentSession(rows,a.id,1),c.id);assert.equal(adjacentSession(rows,c.id,-1),a.id)
 assert.equal(adjacentSession(rows,a.id,-1),undefined);assert.equal(adjacentSession(rows,e.id,1),undefined)
 assert.equal(adjacentSession(rows,'new',1),a.id)
 assert.deepEqual(selectedSessions(rows,[],a.id,d.id,true),[a.id,b.id,c.id,d.id]);assert.deepEqual(selectedSessions(rows,[a.id,c.id],a.id,c.id,false),[c.id])
})

test('empty groups and custom order survive reopening, filtered moves swap only visible groups',t=>{
 const {db,other,path}=fixture(t)
 for(const name of ['first','hidden','last'])db.createGroup(name)
 assert.throws(()=>db.createGroup(' first '));assert.throws(()=>db.createGroup(' '))
 db.swapGroups('last','first');assert.deepEqual(db.groups(),['last','hidden','first'])
 assert.throws(()=>db.swapGroups('first','missing'))
 const reopened=new History(path,'first');t.after(()=>reopened.close())
 assert.deepEqual(reopened.groups(),db.groups());assert.deepEqual(other.groups(),[])
 db.editGroup('hidden','new',new Map());assert.deepEqual(reopened.groups(),['last','new','first'])
 db.editGroup('new','',new Map());assert.deepEqual(db.groups(),['last','first'])
})
test('group edits include archived sessions, preserve dates and roll back on stale live sessions',t=>{
 const {db,items:[a,b]}=fixture(t),live=new Map([[a.id,a],[b.id,b]])
 db.group([a,b],'Inbox');db.updateSessions([b.id],{archived:true},live);db.createGroup('Work')
 const updated=a.updated
 assert.throws(()=>db.editGroup('Inbox','Work',live))
 const stale={...b};db.save(b)
 assert.throws(()=>db.editGroup('Inbox','Review',new Map([[b.id,stale]])))
 assert.deepEqual(db.groups(),['Inbox','Work']);assert.equal(db.load(a.id).group,'Inbox')
 db.editGroup('Inbox','Review',live);assert.equal(a.group,'Review');assert.equal(db.load(b.id).group,'Review')
 db.editGroup('Review','',live);assert.equal(db.load(a.id).group,undefined);assert.equal(db.load(b.id).archived,true)
 assert.equal(db.load(a.id).updated,updated);assert.deepEqual(db.groups(),['Work'])
})

test('picker index covers older conversations, archived members and empty groups without exporting message data',async t=>{
 const {sessionIndex}=await import('../src/sessions.ts')
 const {db,other,items}=fixture(t)
 const past=items[0];past.entries=[{id:'draft',time:Date.now(),model:'a',modelName:'a',turn:'t',mode:'agent',message:{role:'user',content:'private content'}}];db.save(past)
 db.group([past,items[1]],'Saved');db.updateSessions([past.id],{archived:true},new Map([[past.id,past]]));db.createGroup('Empty')
 for(let i=0;i<60;i++)db.save(newSession())
 const index=sessionIndex(db.search('',false,0,-1),db.search('',true,0,-1),db.groups())
 assert.equal(index.items.length,65);assert.equal(index.items.find(s=>s.id===past.id)?.archived,true)
 assert.deepEqual(index.groups.map(g=>[g.name,g.sessionIds]),[['Saved',[items[1].id,past.id]],['Empty',[]]])
 assert.ok(!JSON.stringify(index).includes('private content'));assert.deepEqual(sessionIndex(other.search(),other.search('',true),other.groups()),{items:[],groups:[]})
})

test('bookmark writes are idempotent, scoped, revision checked and preserve recent order',async t=>{
 const {db,other,items:[s]}=fixture(t)
 const {sessionBookmarks,bookmarkedResponses}=await import('../src/history.ts')
 for(const role of ['assistant','user','tool'] as const)s.entries.push({id:role,time:120,mode:'agent',model:'x',modelName:'X',turn:'one',message:{role,content:role==='assistant'?'actual response':'secret'}})
 db.save(s);const stale=db.load(s.id),updated=s.updated
 db.bookmark(s,'assistant',true);const version=s.revision
 db.bookmark(s,'assistant',true);assert.equal(s.revision,version)
 const loaded=db.load(s.id)
 assert.equal(loaded.updated,updated)
 assert.deepEqual(sessionBookmarks(loaded),[{uuid:'assistant',writtenAt:120,addedAt:120}])
 assert.deepEqual(bookmarkedResponses(loaded,['user','assistant','tool']),{assistant:'actual response'})
 assert.throws(()=>db.bookmark(stale,'assistant',true),/会话已变化/)
 assert.equal(stale.entries[0].bookmark,false)
 assert.throws(()=>other.bookmark(s,'assistant',false))
 for(const id of ['tool','user','missing'])assert.throws(()=>db.bookmark(s,id,true))
 db.bookmark(s,'assistant',false);assert.deepEqual(sessionBookmarks(db.load(s.id)),[])
 assert.deepEqual(bookmarkedResponses(s,['assistant']),{})
})

test('body search finds visible conversation text across archives without indexing tool or attachment payloads',t=>{
 const {db,other,items:[a,b,c]}=fixture(t)
 for(const s of [a,b,c]){
   s.entries.push({id:'prompt',time:1,mode:'agent',model:'x',modelName:'X',turn:'t',prompt:'查看配置',message:{role:'user',content:'查看配置\nsecret attachment'}})
   s.entries.push({id:'tool',time:2,mode:'agent',model:'x',modelName:'X',turn:'t',message:{role:'tool',content:'secret output'}})
   s.entries.push({id:'reply',time:3,mode:'agent',model:'x',modelName:'X',turn:'t',message:{role:'assistant',content:'A'.repeat(500)+'Matching body details'+'B'.repeat(500)}})
   s.archived=s===b;db.save(s)
 }
 assert.equal(db.search('matching body',false,0,1).length,1)
 assert.equal(db.search('matching body',false,1,1).length,1)
 assert.equal(db.search('matching body',true)[0].id,b.id)
 assert.equal(db.matchingSessions('查看配置').length,3)
 for(const row of db.matchingSessions('matching body')){
   assert.match(row.line!,/Matching body/);assert.ok(row.line!.length<150);assert.deepEqual(Object.keys(row),['id','line'])
 }
 assert.deepEqual(db.search('secret'),[]);assert.deepEqual(db.matchingSessions('secret'),[])
 assert.deepEqual(other.matchingSessions('matching body'),[]);assert.deepEqual(db.matchingSessions(''),[])
})

test('older transcript pages use the Claude Code cursor and preserve ordering',async()=>{
 const {olderMessagePage}=await import('../src/history.ts')
 const meta={time:1,model:'x',modelName:'X',turn:'t',mode:'agent' as const}
 const entries:import('../src/types.ts').Entry[]=Array.from({length:125},(_,i)=>({...meta,id:`m${i}`,message:{role:i%3===0?'user':'assistant',content:`message ${i}`}}))
 entries[42].prompt='visible question';entries[42].message.content='hidden attachment'
 const page=olderMessagePage(entries,'m100')
 assert.equal(page.rows.length,60)
 assert.equal(page.rows[0].id,'m40')
 assert.equal(page.rows.at(-1)?.id,'m99')
 assert.deepEqual(page.older,{before:'m40'})
 assert.doesNotMatch(JSON.stringify(page),/hidden attachment/)
 const last=olderMessagePage(entries,page.older!.before)
 assert.equal(last.rows[0].id,'m0')
 assert.equal(last.rows.at(-1)?.id,'m39')
 assert.equal(last.older,undefined)
 assert.throws(()=>olderMessagePage(entries,'missing'),/历史消息已变化/)
})
