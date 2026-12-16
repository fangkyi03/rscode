// Only a choice made in the editor creates an attachment. Text alone never authorizes a read.
export function referenceName(label:string){return '@'+(/[\s"]/u.test(label)?JSON.stringify(label):label)}
export function mentionAt(text:string,caret:number){
  const match=text.slice(0,caret).match(/(?:^|[\s（(，。:：])@([^\s@"]*)$/u)
  if(!match)return
  const start=caret-match[1].length-1
  return {query:match[1],start,end:caret}
}
export function insertReference(text:string,reference:string,start:number,end:number){
  const before=text.slice(0,start),after=text.slice(end)
  const prefix=before&& !/\s$/u.test(before)?' ':''
  const suffix=/^\s/u.test(after)?'':' '
  const head=before+prefix+reference+suffix
  return {text:head+after,caret:head.length+(suffix?0:1)}
}
export function referenceSpans(text:string,ref:string){
  if(!ref)return []
  const spans:number[]=[]
  for(let pos=text.indexOf(ref);pos>=0;pos=text.indexOf(ref,pos+ref.length)){
    const left=text[pos-1],right=text[pos+ref.length]
    if((!left||/[\s（(，。:：]/u.test(left))&&(!right||/[\s)）。，；、！？,;:：!?]/u.test(right)))spans.push(pos)
  }
  return spans
}
export const hasReference=(text:string,reference:string)=>referenceSpans(text,reference).length>0
export function dropReference(text:string,ref:string){
  for(const i of referenceSpans(text,ref).reverse()){
    const rest=text.slice(i+ref.length)
    text=text.slice(0,i)+rest.replace(/^ /,'')
  }
  return text
}
