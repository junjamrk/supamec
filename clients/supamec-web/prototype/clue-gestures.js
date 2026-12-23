import { W, H, project, zoom } from './clue-layout.js'
import { frameRect, edges } from './clue-paint.js'

// 指针在视区内按像素移动，存储和命中用同一张世界坐标表。
export function gestures(area, host, signal) {
  const on = (name, handler, options) => area.addEventListener(name,handler,{signal,...options})
  const local = e => {
    const rect=area.getBoundingClientRect()
    return { x:e.clientX-rect.left, y:e.clientY-rect.top }
  }
  const pointers=new Map()
  let drag, pinch, swallow=false
  const point=e=>{
    const p=local(e)
    return project(host.view,p.x,p.y)
  }
  const target=e=>document.elementFromPoint(e.clientX,e.clientY)?.closest('[data-task]')
  const clean=()=>{
    area.classList.remove('tc-dragging','tc-linking')
    area.querySelector('.tc-target')?.classList.remove('tc-target')
    area.querySelector('.tc-moving')?.classList.remove('tc-moving')
    area.querySelector('.tc-drag-line')?.removeAttribute('d')
  }
  function cancel(){
    if(!drag)return
    if(drag.start && drag.moved) {
      host.points.set(drag.id,drag.start)
      host.draw()
    }
    drag=null
    clean()
  }
  const measure=()=>{
    const [a,b]=pointers.values()
    return {x:(a.x+b.x)/2,y:(a.y+b.y)/2,d:Math.max(Math.hypot(a.x-b.x,a.y-b.y),1)}
  }
  on('pointerdown',e=>{
    if(e.button!==0||host.busy||e.target.closest('.tc-empty'))return
    swallow=false
    const p=local(e)
    pointers.set(e.pointerId,p)
    if(pointers.size>=2) {
      cancel()
      pinch={...measure(),view:host.view}
      area.setPointerCapture(e.pointerId)
      return
    }
    if(e.target.closest('[data-line], [data-op="select"]'))return
    const card=e.target.closest('[data-task]')
    const port=e.target.closest('[data-port]')
    const id=card?.dataset.task
    const frame=host.board.frames.find(f=>f.cards.includes(id))
    drag={
      pointer:e.pointerId,p,view:host.view,card,id,port,start:host.points.get(id),
      box:frame&&frameRect(frame,host.points),moved:false,
    }
    const owner=e.target.closest('button')??area
    owner.setPointerCapture(e.pointerId)
  })
  on('pointermove',e=>{
    if(!pointers.has(e.pointerId))return
    const p=local(e)
    pointers.set(e.pointerId,p)
    if(pinch&&pointers.size>1) {
      const next=measure()
      const view=zoom(pinch.view,pinch.x,pinch.y,pinch.view.scale*next.d/pinch.d)
      host.move({x:view.x+next.x-pinch.x,y:view.y+next.y-pinch.y,scale:view.scale})
      return
    }
    if(!drag||drag.pointer!==e.pointerId)return
    const dx=p.x-drag.p.x,dy=p.y-drag.p.y
    if(!drag.moved&&Math.hypot(dx,dy)<4)return
    drag.moved=true
    e.preventDefault()
    const {view,card,id,start,port}=drag
    if(!id){
      area.classList.add('tc-dragging')
      host.move({...view,x:view.x+dx,y:view.y+dy})
    }else if(port){
      area.classList.add('tc-linking')
      const next=point(e)
      const end=target(e)
      area.querySelector('.tc-target')?.classList.remove('tc-target')
      if(end&&card!==end)end.classList.add('tc-target')
      area.querySelector('.tc-drag-line').setAttribute('d','M'+(start.x+W)+' '+(start.y+H/2)+' L'+next.x+' '+next.y)
    }else{
      area.classList.add('tc-dragging')
      const current={x:start.x+dx/view.scale,y:start.y+dy/view.scale}
      host.points.set(id,current)
      card.classList.add('tc-moving')
      card.style.left=current.x+'px'
      card.style.top=current.y+'px'
      area.querySelector('.tc-edges').innerHTML=edges(host.board,host.points)
    }
  })
  on('pointerup',e=>{
    pointers.delete(e.pointerId)
    if(pinch){
      if(pointers.size<2){pinch=null;host.save()}
      swallow=true
      return
    }
    if(!drag||drag.pointer!==e.pointerId)return
    const {card,id,start,port,box,moved}=drag
    drag=null
    const end=port&&target(e)
    clean()
    if(!moved)return
    swallow=true
    if(!card)host.save()
    else if(port){
      if(end&&end!==card)host.connect(id,end.dataset.task)
      else host.notify('拖向另一张卡片来连线。')
    }else{
      const pos=host.points.get(id)
      const x=pos.x+W/2,y=pos.y+H/2
      const outside=box&&(x<box.x||x>box.x+box.w||y<box.y||y>box.y+box.h)
      host.place(id,pos,outside,start)
    }
  })
  const abort=e=>{
    pointers.delete(e.pointerId)
    if(drag?.pointer===e.pointerId)cancel()
    if(pointers.size<2)pinch=null
  }
  on('lostpointercapture',abort)
  on('pointercancel',abort)
  on('click',e=>{
    if(swallow&&e.detail){
      e.stopPropagation()
      e.preventDefault()
      swallow=false
    }
  },{capture:true})
  on('wheel',e=>{
    e.preventDefault()
    if(host.busy||drag||pinch)return
    const {x,y}=local(e)
    const delta=e.deltaY*(e.deltaMode===1?16:e.deltaMode===2?area.clientHeight:1)
    if(!delta&&e.deltaX)host.move({...host.view,x:host.view.x-e.deltaX})
    else host.move(zoom(host.view,x,y,host.view.scale*Math.exp(-Math.max(-200,Math.min(200,delta))*(e.ctrlKey ? .008 : .002))))
    host.save()
  },{passive:false})
  on('keydown',e=>{
    if(host.busy)return
    if(e.key==='Escape'&&drag){cancel();return}
    const d={ArrowLeft:[1,0],ArrowRight:[-1,0],ArrowUp:[0,1],ArrowDown:[0,-1]}[e.key]
    if(!d)return
    e.preventDefault()
    e.stopPropagation()
    const id=e.target.closest('[data-task]')?.dataset.task
    if(id&&e.shiftKey){
      const pos=host.points.get(id)
      host.place(id,{x:pos.x-d[0]*10,y:pos.y-d[1]*10},false,pos)
    }else{
      host.move({...host.view,x:host.view.x+d[0]*48,y:host.view.y+d[1]*48})
      host.save()
    }
  })
}
