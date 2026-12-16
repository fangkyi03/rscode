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
