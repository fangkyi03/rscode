import type {Summary} from './types.ts'
export const states={active:'活跃',input:'等待确认',working:'运行中',unread:'未读',complete:'已完成'}
export type Status=keyof typeof states
export function filterSessions(sessions:Summary[],current:string,filters:Status[]){
  if(!filters.length)return sessions
  return sessions.filter(s=>!s.archived&&filters.some(f=>{
    if(f==='active')return s.id===current||s.running||s.pending||s.unread
    if(f==='input')return s.pending
    if(f==='unread')return s.unread
    if(f==='working')return s.running&&!s.pending
    return !s.running&&!s.pending
  }))
}

export type SessionOperation='archive'|'restore'|'read'|'unread'|'group'|'ungroup'|'copyId'
export function adjacentSession(rows:Summary[],id:string,step:1|-1){
 const visible=rows.filter(s=>s.id===id||!s.archived)
 return visible[visible.findIndex(s=>s.id===id)+step]?.id
}
export function selectedSessions(rows:Summary[],selection:string[],id:string,anchor:string,range:boolean){
 const index=rows.findIndex(s=>s.id===id),from=rows.findIndex(s=>s.id===anchor)
 if(index<0)return []
 if(range&&from>=0)return rows.slice(Math.min(from,index),Math.max(from,index)+1).map(s=>s.id)
 const next=new Set(selection)
 if(next.has(id))next.delete(id);else next.add(id)
 return rows.filter(s=>next.has(s.id)).map(s=>s.id)
}

// The session picker filters locally. Give it every title, including archived
// conversations, without serializing prompts, plans or file attachments.
export function sessionIndex(active:Summary[],archived:Summary[],names:string[]){
  const items=[...active,...archived].map(({id,title,updated,count,archived,group,unread,mode})=>({id,title,updated,count,archived,group,unread,mode}))
  const members=new Map<string,string[]>()
  for(const item of items){
    if(!item.group)continue
    if(!members.has(item.group))members.set(item.group,[])
    members.get(item.group)!.push(item.id)
  }
  const groups=names.map(name=>({id:name,name,collapsed:false,sessionIds:members.get(name)??[]}))
  return {items,groups}
}
