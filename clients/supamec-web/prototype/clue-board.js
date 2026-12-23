import { canvasData, equalLine, live, readSaved, save } from './clue-data.js'
import { arrange, bounds, fit, zoom } from './clue-layout.js'
import { identity, button, shell, scene, toolbar, visible } from './clue-paint.js'
import { gestures } from './clue-gestures.js'
import { connection, describe, detail, lineInfo, plan } from './clue-panels.js'

const sheet = document.createElement('link')
sheet.rel = 'stylesheet'
sheet.href = new URL('./clue-board.css', import.meta.url).href
document.head.append(sheet)
const key = 'supamec.prototype.clues.positions.' + (live?'bridge':'example')

export function createCanvas() {
  let current
  // 传输中断时，原选择和账本版本再次提交须沿用原请求号。
  const requests = new Map()
  return {
    unmount() { current?.abort() },
    mount(body, head) {
      current = new AbortController()
      body.innerHTML = shell()
      mount(body.firstElementChild,head,current.signal,requests)
    },
  }
}

function mount(root,head,signal,requests) {
  const data=canvasData()
  const find=selector=>root.querySelector(selector)
  const area=find('.tc-area'), world=find('.tc-world'), bar=find('.tc-bar')
  const badge=head.querySelector('.badge'), notice=find('.tc-notice')
  const empty=find('.tc-empty'), dialog=find('dialog'), hint=head.querySelector('.text-xs.muted')
  const chosen=new Set()
  const saved=readSaved(key,{})
  let pins=saved.pins??{}, view=saved.view
  if(!view || !Number.isFinite(view.x) || !Number.isFinite(view.y) || !(view.scale>0 && Number.isFinite(view.scale)))view=null
  let custom=!!view, busy=false, board, positions, points, timer, context, filters={}
  const active=()=>!signal.aborted && root.isConnected
  const filtered=()=>Object.values(filters).some(Boolean)
  const card=id=>board.cards.find(c=>c.id===id)
  function notify(message) {
    notice.textContent=message
    notice.hidden=false
    clearTimeout(timer)
    timer=setTimeout(()=>notice.hidden=true,3500)
  }
  function move(next) {
    view=next
    world.style.transform=`translate(${view.x}px,${view.y}px) scale(${view.scale})`
    find('[data-op="actual"]').textContent=Number((view.scale*100).toPrecision(3))+'%'
  }
  function persist(manual=true) {
    if(manual)custom=true
    if(!save(key,{pins,view:custom?view:null}))notify('只能暂存位置，刷新后将丢失。')
  }
  function center() {
    if(!points)return
    custom=false
    move(fit(bounds([...points.keys()],points),area.getBoundingClientRect()))
  }
  function draw() {
    world.innerHTML=scene(board,points,chosen)
  }
  function header() {
    bar.innerHTML=toolbar(board,filters,chosen.size,points.size)
    badge.textContent=board.verificationIncomplete?identity+' · 部分未核实':identity
    badge.className='badge '+(board.verificationIncomplete?'badge-warn':'badge-green')
    hint.textContent=`${board.frames.length} 条线索 · ${board.cards.length} 张卡片　拖出虚线框可分离，拖动卡片侧面的 ＋ 可连线`
  }
  function render(auto=false) {
    positions=arrange(board,pins)
    points=new Map(board.cards.filter(c=>visible(board,c,filters)).map(c=>[c.id,positions.get(c.id)]))
    for(const id of chosen)if(!points.has(id)||!['ready','waiting'].includes(card(id).readiness))chosen.delete(id)
    header()
    draw()
    empty.hidden=points.size>0
    empty.innerHTML=filtered()?'没有符合条件的任务。'+button('clear','清除筛选'):'账本中还没有可核实的任务。'
    if(auto || !custom)center()
    else move(view)
  }
  function panel(html, args={}) {
    context=args
    dialog.innerHTML=html+'<p class="tc-warning" role="alert" hidden></p>'
    if(!dialog.open)dialog.showModal()
  }
  function connect(id,to) {
    panel(connection(board,id,to),{id})
  }
  function report(error) {
    const forbidden=error.status===403||error.status===401
    if(forbidden) {
      dialog.close()
      dialog.replaceChildren()
      world.replaceChildren()
      bar.replaceChildren()
      hint.textContent=''
      notice.hidden=true
      chosen.clear()
      filters={}
      board=context=points=positions=null
    }
    const text=forbidden?'当前设备无权操作。':error.status===409||error.status===404?
      error.message+'。请刷新核对。':error instanceof TypeError || error.status?'操作结果未取得，请重试。':error.message
    if(!board) {
      badge.textContent='加载失败'
      empty.hidden=false
      empty.innerHTML=(forbidden?text:'暂时无法读取线索画布。')+button('retry','重试')
    }else if(dialog.open){
      const warning=find('[role=alert]')
      warning.textContent=text
      warning.hidden=false
    }else notify(text)
  }
  async function run(work) {
    if(busy)return
    busy=true
    root.setAttribute('aria-busy','true')
    try{await work()}catch(error){if(active())report(error)}
    finally{busy=false;root.removeAttribute('aria-busy')}
  }
  async function read() {
    const fresh=await data.read()
    if(active()){
      board=fresh
      render()
    }
  }
  async function change(op, message, dragged) {
    const updated=await data.change(board,op)
    if(!active())return
    dialog.close()
    board=updated
    if(dragged || op.action==='detach')pins=Object.fromEntries(positions)
    if(dragged)pins[op.card]=dragged
    if(op.action==='restore'){
      const frame=board.frames.find(f=>f.cards.includes(op.card))
      for(const id of frame?.cards??[op.card])delete pins[id]
    }
    render(op.action==='restore')
    notify(message)
    persist(false)
  }
  function place(id,pos,outside,start) {
    const focus=area.contains(document.activeElement)&&document.activeElement.closest('[data-task]')?.dataset.task
    if(outside){
      points.set(id,start)
      draw()
      return run(()=>change({action:'detach',card:id},'已移出线索，保留原来的连线。',pos))
    }
    pins=Object.fromEntries(positions)
    pins[id]=pos
    positions.set(id,pos)
    points.set(id,pos)
    draw()
    persist()
    if(focus)area.querySelector(`[data-task="${CSS.escape(focus)}"] .tc-body`)?.focus({preventScroll:true})
  }
  async function dispatch() {
    const list=chosen.size?await data.assistants():[]
    if(!active())return
    const result=plan(board,chosen,list)
    panel(result.html,{cards:result.cards})
  }
  async function send() {
    if(!find('[name=ack]')?.checked||!context.cards)return
    const assistantId=find('[name=assistant]').value
    const request={baseVersion:board.version,cards:context.cards,assistantId,acknowledgedRedLines:true}
    const fingerprint=JSON.stringify(request)
    if(!requests.has(fingerprint))requests.set(fingerprint,crypto.randomUUID())
    const result=await data.dispatch({...request,requestId:requests.get(fingerprint)})
    requests.delete(fingerprint)
    if(!active())return
    dialog.close()
    chosen.clear()
    draw()
    header()
    notify((live?'已交给助手整理 ':'已按顺序演示派工 ')+result.tasks.length+' 项。')
  }
  async function click(e) {
    const line=e.target.closest('[data-line]')
    if(line) {
      const item=board.lines[Number(line.dataset.line)]
      return panel(lineInfo(board,item),{line:item})
    }
    const control=e.target.closest('[data-op]')
    if(!control)return
    const op=control.dataset.op
    if(op==='retry')return read()
    if(!board)return
    const id=control.closest('[data-task]')?.dataset.task??context?.id
    if(op==='close')return dialog.close()
    if(op==='detail')return panel(detail(board,card(id)),{id})
    if(op==='connect')return connect(id)
    if(op==='link'){
      const link={from:id,to:find('[name=to]').value,kind:find('[name=kind]').value}
      if(board.lines.some(l=>equalLine(l,link)))throw new Error('这条线已经存在。')
      return change({action:'link',...link},'已添加连线。')
    }
    if(op==='unlink'){
      const {from,to,kind}=context.line
      return change({action:'unlink',from,to,kind},'已删除，分身不会补回这条线。')
    }
    if(op==='undo')return change({action:'undo_progress',card:id,event:card(id).progress.event},'已撤回这次判断。')
    if(op==='detach'||op==='restore')return change({action:op,card:id},op==='detach'?'已移出线索。':'已恢复归组。')
    if(op==='prune')return change({action:'prune',card:id},'已清掉指向看不见的任务的线，分身不会补回。')
    if(op==='select'){
      if(chosen.has(id))chosen.delete(id)
      else chosen.add(id)
      control.setAttribute('aria-checked',String(chosen.has(id)))
      control.closest('[data-task]').classList.toggle('tc-selected',chosen.has(id))
      return header()
    }
    if(op==='dispatch')return dispatch()
    if(op==='send')return send()
    if(op==='needs'||op==='clear'){
      if(op==='needs')filters.needs=!filters.needs
      else filters={}
      return render(true)
    }
    if(op==='fit'||op==='reset'){
      if(op==='reset'){pins={};render(true)}
      else center()
      return persist(false)
    }
    if(op==='actual'||op==='in'||op==='out'){
      move(zoom(view,area.clientWidth/2,area.clientHeight/2,op==='actual'?1:view.scale*(op==='in'?1.25:.8)))
      persist()
    }
  }
  root.addEventListener('click',e=>run(()=>click(e)),{signal})
  root.addEventListener('change',e=>{
    const field=e.target.dataset.filter
    if(field){filters[field]=e.target.value;render(true)}
    if(e.target.name==='kind')describe(dialog)
    if(e.target.name==='assistant')find('[name=ack]').checked=false
    if(e.target.name==='ack'||e.target.name==='assistant')find('[data-op=send]').disabled=!find('[name=ack]').checked
  },{signal})
  dialog.addEventListener('cancel',e=>{if(busy)e.preventDefault()},{signal})
  gestures(area,{
    get busy(){return busy||!board},get board(){return board},get points(){return points},get view(){return view},
    draw, move, save:persist, place, connect, notify,
  },signal)
  const observer=new ResizeObserver(()=>{if(!custom)center()})
  observer.observe(area)
  signal.addEventListener('abort',()=>{observer.disconnect();clearTimeout(timer)},{once:true})
  badge.textContent=identity
  hint.textContent='正在读取任务…'
  head.querySelector('#btn-refresh').onclick=()=>run(read)
  run(read)
}
