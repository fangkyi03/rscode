import {Gauge} from 'lucide-preact'
import {useLayoutEffect,useState} from 'preact/hooks'
import {effortLabels,type Effort} from '../src/types.ts'

type Props={levels:Effort[];value:Effort;select:(level:Effort)=>void}
export function EffortControl({levels,value,select}:Props){
 const [current,set]=useState(value)
 useLayoutEffect(()=>set(value),[value])
 if(levels.length<2)return null
 const index=Math.max(0,levels.indexOf(current))
 const pick=(position:number)=>{
  const next=levels[position]
  if(next&&next!==levels[index]){set(next);select(next)}
 }
 return <div class="effort-control">
  <button class="effort-cycle" title="单击切换思考强度" onClick={()=>pick((index+1)%levels.length)}>
   <Gauge/>思考强度 <span>({effortLabels[levels[index]]})</span>
  </button>
  <EffortSlider levels={levels} index={index} pick={pick}/>
 </div>
}
export type SliderProps={levels:Effort[];index:number;pick:(index:number)=>void}
export function EffortSlider({levels,index,pick}:SliderProps){
 const last=levels.length-1
 return <div class="effort-track" style={{'--position':index/last}}>
  <div class="level-dots" aria-hidden="true">{levels.map(level=><i key={level}/>)}</div>
  <input type="range" aria-label="思考强度" min={0} max={last} step={1} value={index} aria-valuetext={effortLabels[levels[index]]} title="点击或拖动调整思考强度" onInput={e=>pick(e.currentTarget.valueAsNumber)} onKeyDown={e=>{
    if(['ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Home','End','Enter'].includes(e.key))e.stopPropagation()
  }}/>
 </div>
}
