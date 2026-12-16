import {useEffect,useLayoutEffect,useRef,useState} from 'preact/hooks'
import type {Match} from '../src/types.ts'
import {Search} from 'lucide-preact'
let request=0
export function Find({session,bookmarks,send,back}:{session:string;bookmarks:boolean;send:(type:string,m?:Record<string,unknown>)=>void;back:()=>void}){
 const [text,query]=useState(''),[items,results]=useState<Match[]>([]),[more,next]=useState(false),[waiting,busy]=useState(true),[selected,move]=useState(0)
 const current=useRef(0),field=useRef<HTMLInputElement>(null)
 const fetchPage=(offset=0)=>{busy(true);current.current=++request;send('findMessages',{query:text,bookmarks,request,offset})}
 useLayoutEffect(()=>{field.current?.focus();const receive=(e:MessageEvent)=>{
   const m=e.data;if(m.type!=='matches'||m.session!==session||!current.current||m.request!==current.current)return
   busy(false);results(prev=>m.offset?[...prev,...m.items]:m.items);next(m.more===true)
 };window.addEventListener('message',receive);return()=>window.removeEventListener('message',receive)},[session])
 useEffect(()=>{const timer=setTimeout(()=>fetchPage(),text?90:0);return()=>clearTimeout(timer)},[text,session,bookmarks])
 const jump=(id:string)=>{back();send('jump',{id})}
 const needle=text.trim().toLowerCase()
 return <section class="search-pane">
 <div class="session-search"><Search/><input type="search" aria-label={bookmarks?'搜索书签':'搜索此会话'} ref={field} value={text} placeholder={bookmarks?'搜索书签…':'搜索消息…'} onInput={e=>{current.current=0;query(e.currentTarget.value);move(0);results([]);next(false);busy(true)}} onKeyDown={e=>{
   if(e.isComposing||!items.length)return
   if(e.key==='Enter'){e.preventDefault();jump(items[selected].id)}
   if(e.key==='ArrowUp'||e.key==='ArrowDown'){e.preventDefault();const index=(selected+items.length+(e.key==='ArrowDown'?1:-1))%items.length;move(index);document.getElementById('hit-'+index)?.scrollIntoView({block:'nearest'})}
 }}/></div>
 {items.map((item,i)=>{const pos=item.text.toLowerCase().indexOf(needle);return <button key={item.id} id={'hit-'+i} class={'search-hit'+(i===selected?' selected':'')} onMouseMove={()=>move(i)} onClick={()=>jump(item.id)}><small>{item.role==='user'?'你':item.modelName} · {new Date(item.time).toLocaleString()}</small><span>{needle&&pos>=0?<>{item.text.slice(0,pos)}<mark>{item.text.slice(pos,pos+needle.length)}</mark>{item.text.slice(pos+needle.length)}</>:item.text}</span></button>})}
 {waiting?<p role="status">正在搜索…</p>:more?<button class="line" onClick={()=>fetchPage(items.length)}>更多结果</button>:!items.length&&<p>{bookmarks&&!text?'暂时没有书签。将鼠标移到回复上，点击书签即可保存。':'找不到匹配的消息。'}</p>}
 </section>
}
