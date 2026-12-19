import {useEffect,useLayoutEffect,useState,useRef} from 'preact/hooks'
import {Check,ChevronRight,Gauge,RefreshCw,Search} from 'lucide-preact'
import {effortLabels,modelKey,orderedModels,type Model,type PublicState} from '../src/types.ts'

type Props={s:PublicState;send:(type:string,data?:Record<string,unknown>)=>void;close:()=>void;effort:()=>void}
function details(m:Model){
 return [m.id,m.provider,m.context+' tokens',m.tools?'支持工具':'',m.vision?'支持图片':'',
  `每百万 token 输入 ¥${m.input_price} / 输出 ¥${m.output_price} / 缓存 ¥${m.cache_price}`,
  m.free?'优先使用充值余额，余额不足时可用签到积分':'仅充值余额'].filter(Boolean).join(' · ')
}
export function ModelMenu({s,send,close,effort}:Props){
 const [freeOnly,filterFree]=useState(false),[query,filter]=useState('')
 const [cursor,move]=useState<string>(),input=useRef<HTMLInputElement>(null)
 const selected=s.models.find(m=>modelKey(m)===s.session.model)
 const needle=query.trim().toLowerCase()
 const list=orderedModels(s.models.filter(m=>(!freeOnly||m.free)&&`${m.name} ${m.id} ${m.provider}`.toLowerCase().includes(needle)))
 const key=cursor??s.session.model
 const index=list.findIndex(m=>modelKey(m)===key)
 // A refresh can delete or reorder rows while the user is navigating the catalog.
 const active=index<0&&!cursor&&list.length?0:index
 const choose=(m:Model)=>{if(modelKey(m)!==s.session.model)send('model',{model:modelKey(m)});close()}
 useLayoutEffect(()=>{input.current?.focus()},[])
 useEffect(()=>{if(active>=0)document.getElementById('model-'+active)?.scrollIntoView({block:'nearest'})},[active,query,freeOnly])
 const hasCredits=s.models.some(m=>m.free)
 return <>
  <div class="session-search"><Search/>
   <input type="search" role="combobox" aria-expanded="true" aria-controls="model-list" aria-autocomplete="list" ref={input} aria-label="搜索模型" aria-activedescendant={active>=0?'model-'+active:undefined} placeholder="搜索模型…" value={query}
    onInput={e=>{filter(e.currentTarget.value);move(undefined)}} onKeyDown={e=>{
     if(!list.length||e.isComposing||e.keyCode===229)return
     if(e.key==='Enter'){
      e.preventDefault();if(!e.repeat&&list[active])choose(list[active]);return
     }
     const up=e.key==='ArrowUp',down=e.key==='ArrowDown'
     if(up||down||(!query&&(e.key==='Home'||e.key==='End'))){
      e.preventDefault()
      const i=up||down?(active<0?(up?list.length-1:0):(active+list.length+(up?-1:1))%list.length):e.key==='Home'?0:list.length-1
      move(modelKey(list[i]))
     }
    }}/>
   <button class="icon" aria-label="刷新模型" disabled={s.loading} onClick={()=>{send('refresh');input.current?.focus()}}><RefreshCw class={s.loading?'spin':''}/></button>
  </div>
  {(hasCredits||freeOnly)&&<label class="credit-filter"><input type="checkbox" checked={freeOnly} onChange={e=>{filterFree(e.currentTarget.checked);move(undefined);input.current?.focus()}}/>仅显示可用签到积分的模型</label>}
  <div id="model-list" role="listbox" aria-label="可用模型" aria-busy={s.loading} class="catalog">
   {list.map((m,i)=><button role="option" aria-selected={modelKey(m)===s.session.model} tabIndex={-1} id={'model-'+i} key={modelKey(m)} title={details(m)} class={'catalog-row'+(active===i?' selected':'')}
    onMouseMove={e=>{if((e.movementX||e.movementY)&&i!==active)move(modelKey(m))}} onMouseDown={e=>e.preventDefault()} onClick={()=>choose(m)}>
    <span>{m.name}</span>{m.free&&<small class="free-label">可用积分</small>}<small>{Math.round(m.context/1024)}k</small>{modelKey(m)===s.session.model?<Check/>:<i/>}
   </button>)}
  </div>
  {!list.length&&<p role="status">{s.loading?'正在获取模型…':query||freeOnly?'没有匹配的模型':s.cloudError||'后台尚未启用对话模型'}</p>}
  {!!list.length&&cursor&&active<0&&<p role="status">该模型已下线，请重新选择。</p>}
  {!!selected?.efforts?.length&&<div class="model-options"><button class="line" onClick={effort}><Gauge/>思考强度<span class="spacer"/><small>{effortLabels[s.effort]}</small><ChevronRight/></button></div>}
 </>
}
