import {useEffect,useState,useRef} from 'preact/hooks'
import {Check, ChevronRight, Gauge, RefreshCw, Search} from 'lucide-preact'
import {effortLabels,modelKey,type Model,type PublicState} from '../src/types.ts'

type Props={s:PublicState;send:(type:string,data?:Record<string,unknown>)=>void;close:()=>void;effort:()=>void}
export function ModelMenu({s,send,close,effort}:Props){
 const [freeOnly,filterFree]=useState(false)
 const [query,filter]=useState(''),[cursor,move]=useState(-1),input=useRef<HTMLInputElement>(null)
 const list=s.models.filter(m=>(!freeOnly||m.free)&&`${m.name} ${m.id} ${m.provider}`.toLowerCase().includes(query.trim().toLowerCase()))
 const selected=s.models.find(m=>modelKey(m)===s.session.model)
 const index=cursor<0?Math.max(0,list.findIndex(m=>modelKey(m)===s.session.model)):Math.min(list.length-1,cursor)
 const choose=(m:Model)=>{send('model',{model:modelKey(m)});close()}
 useEffect(()=>{input.current?.focus()},[])
 useEffect(()=>{document.getElementById(`model-${index}`)?.scrollIntoView({block:'nearest'})},[index,query])
 return <>
 <div class="session-search"><Search/><input type="search" ref={input} aria-label="搜索模型" aria-activedescendant={`model-${index}`} placeholder="搜索模型…" value={query} onInput={e=>{filter(e.currentTarget.value);move(0)}} onKeyDown={e=>{
   if(!list.length||e.isComposing)return
   if(e.key==='ArrowUp'||e.key==='ArrowDown'){e.preventDefault();move((index+list.length+(e.key==='ArrowDown'?1:-1))%list.length)}else if(e.key==='Enter'&&list[index]){e.preventDefault();choose(list[index])}
 }}/><button class="icon" aria-label="刷新模型" disabled={s.loading} onClick={()=>send('refresh')}><RefreshCw class={s.loading?'spin':''}/></button></div>
 {s.models.some(m=>m.free)&&<label class="credit-filter"><input type="checkbox" checked={freeOnly} onChange={e=>{filterFree(e.currentTarget.checked);move(-1);input.current?.focus()}}/>仅显示可用签到积分的模型</label>}
 <div class="catalog">
 {list.map((m,i)=><button id={`model-${i}`} key={m.id} title={[m.id,m.provider,m.context+' tokens',m.tools?'支持工具':'',m.vision?'支持图片':'',`每百万 token 输入 ¥${m.input_price} / 输出 ¥${m.output_price} / 缓存 ¥${m.cache_price}`,m.free?'优先使用充值余额，余额不足时可用签到积分':'仅充值余额'].filter(Boolean).join(' · ')} class={'catalog-row'+(index===i?' selected':'')} onMouseMove={()=>{if(i!==index)move(i)}} onClick={()=>choose(m)}><span>{m.name}</span>{m.free&&<small class="free-label">可用积分</small>}<small>{Math.round(m.context/1024)}k</small>{modelKey(m)===s.session.model?<Check/>:<i/>}</button>)}
 {!list.length&&<p>{s.loading?'正在获取模型…':query||freeOnly?'没有匹配的模型':s.cloudError||'后台尚未启用对话模型'}</p>}
 </div>
 <div class="model-options">
 {!!selected?.efforts?.length&&<button class="line" onClick={effort}><Gauge/>思考强度<span class="spacer"/><small>{effortLabels[s.effort]}</small><ChevronRight/></button>}
 </div></>
}
