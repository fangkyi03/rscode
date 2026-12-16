import type {PublicState} from '../src/types.ts'

type Prompt={id:string;text:string}
// Only text is recalled. A past selection, attachment or tool permission must never be reactivated by a key press.
export class Recall {
 private prompts:Prompt[]=[]
 private index=-1
 private original=''
 private edits=new Map<string,string>()
 private more=false
 private serial=0
 private pending?:number
 cancel(){this.pending=undefined}
 reset(){
  this.cancel();this.index=-1;this.prompts=[];this.original='';this.edits.clear()
 }
 private remember(text:string){
  const item=this.prompts[this.index]
  if(!item)this.original=text
  else if(text!==item.text)this.edits.set(item.id,text)
  else this.edits.delete(item.id)
 }
 private move(index:number){
  this.index=index
  const item=this.prompts[index]
  return item?this.edits.get(item.id)??item.text:this.original
 }
 step(state:PublicState,text:string,older:boolean,repeat:boolean,fetch:(id:string,request:number)=>void){
  if(!older&&this.index<0){this.cancel();return}
  if(repeat&&text&&this.prompts[this.index]?.text!==text)return
  if(older&&this.pending!==undefined)return
  this.cancel()
  if(this.index<0){
   this.prompts=state.later?[]:state.rows.filter(r=>r.role==='user'&&!r.compact&&r.text.trim()).map(r=>({id:r.id,text:r.text.trim()})).reverse()
   this.more=!!state.later||!!state.earlier||state.total>state.rows.length
  }
  this.remember(text)
  const next=this.index+(older?1:-1)
  if(next<this.prompts.length)return this.move(next)
  if(this.more){
   this.pending=++this.serial
   fetch(this.prompts.at(-1)?.id??'',this.pending)
  }
 }
 receive(request:number,item?:Prompt){
  if(this.pending===undefined||request!==this.pending)return
  this.cancel()
  if(!item){this.more=false;return}
  this.prompts.push(item)
  return this.move(this.index+1)
 }
}
