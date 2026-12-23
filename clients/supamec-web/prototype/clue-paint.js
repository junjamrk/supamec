import { kinds, states, sources, live } from './clue-data.js'
import { W, H, bounds, wire } from './clue-layout.js'

export const esc = value => String(value ?? '').replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replaceAll('"','&quot;')

const icons = {
  check: 'M5 12l4.5 4.5L19 7',
  lock: 'M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3M12 14v3',
  date: 'M4 5h16v16H4zM4 10h16M8 3v4m8-4v4',
  chat: 'M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-9l-5 3v-3a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM8 10h8m-8 4h4',
  branch: 'M6 8v8M18 16V9a4 4 0 0 0-4-4h-2m2-2-2 2 2 2M8.5 5.5a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0Zm0 13a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0Zm12 0a2.5 2.5 0 1 1-5 0 2.5 2.5 0 1 1 5 0Z',
  layers: 'M3 8l9-5 9 5-9 5zM3 12l9 5 9-5M3 16l9 5 9-5',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 7v5l4 2',
  flag: 'M5 21V4h9l2 3h4l-2 4 2 4h-6l-2-3H5',
  conflict:'M11 4 2 20h20L13 4a1.15 1.15 0 0 0-2 0ZM12 9v4m0 3v.1',
  fit:'M4 9V4h5m6 0h5v5m0 6v5h-5M9 20H4v-5M9 9h6v6H9z',
  reset:'M4 4v6h6M4 10a8 8 0 1 1 1 7',
  close:'M6 6 18 18M6 18 18 6',
  arrow:'M4 12h16m-6-6 6 6-6 6',
  next:'M4 12h3m4 0h3m3 0h3m-5-5 5 5-5 5',
  link:'M9 15l6-6m-3-2 3-3a4 4 0 0 1 6 6l-3 3M6 11l-3 3a4 4 0 0 0 6 6l3-3',
  send:'M3 5h10v14H3zM7 9h3m-3 4h2M16 12h6m-3-3 3 3-3 3',
  undo:'M4 12l6-6m-6 6 6 6M4 12h12a5 5 0 0 1 5 5',
  plus:'M5 12h14M12 5v14', minus:'M5 12h14',
}
export const icon=(key,size=15)=>`<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="${icons[key]}"/></svg>`
export const button=(op,label,cls='',glyph='')=>`<button type="button" data-op="${op}" class="tc-btn ${cls}">${glyph && icon(glyph)}${esc(label)}</button>`
const control=(op,label,glyph)=>`<button data-op="${op}" class="tc-icon" title="${label}" aria-label="${label}">${icon(glyph,16)}</button>`
export const option=(key,label,selected)=>`<option value="${esc(key)}" ${selected===key?'selected':''}>${esc(label)}</option>`
export const date = s => {
  const d=new Date(s)
  return Number.isFinite(d.getTime()) ? `${d.getMonth()+1} 月 ${d.getDate()} 日 ${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}` : ''
}
export const person=c=>c.person?.name||'未指定'
export const conflict=(board,c)=>board.needsOwner.includes(c.id)&&board.lines.some(l=>l.kind==='conflict'&&
  (l.from===c.id||l.to===c.id)&&board.cards.find(x=>x.id===(l.from===c.id?l.to:l.from))?.state!=='done')
export function status(board,c) {
  if (c.state==='done') return ['done','已完成','check']
  if (conflict(board,c)) return ['error','有冲突','conflict']
  if (c.readiness==='waiting') return ['muted','等待前件','lock']
  if (board.needsOwner.includes(c.id)) return ['ask','等你确认','flag']
  if (c.readiness==='paused') return ['muted','稍后','clock']
  if (c.state==='waiting_other') return ['muted','等对方','clock']
  return ['ready','可开始','']
}
export const visible = (board,c,f) => (!f.project||c.project===f.project) && (!f.person||person(c)===f.person) &&
  (!f.state||c.state===f.state||(f.state==='waiting'&&c.readiness==='waiting')||(f.state==='ready'&&c.readiness==='ready')||
    (f.state==='moved'&&c.scheduleChanges.length>0)) && (!f.needs||board.needsOwner.includes(c.id))

export function shell() {
  return `<section class="tc" data-twin-canvas aria-label="线索画布">
    <div class="tc-bar"></div>
    <div class="tc-area" data-viewport tabindex="0" aria-label="拖动空白处平移，滚轮缩放">
      <div class="tc-world"></div>
      <div class="tc-empty" hidden></div>
      <div class="tc-notice" role="status" aria-live="polite" hidden></div>
    </div>
    <footer class="tc-footer">
      <div class="tc-guide">
        <span><i></i>线索</span><span>${icon('arrow',19)}必须等</span><span>${icon('next',19)}时间先后</span>
        <span class="tc-danger"><b></b>冲突</span>
      </div>
      <div class="tc-zoom">
        ${control('out','缩小','minus')}<button data-op="actual" title="恢复 100%" aria-label="恢复 100%"></button>${control('in','放大','plus')}
        <em></em>${control('fit','显示全部','fit')}${control('reset','重置排布','reset')}
      </div>
    </footer>
    <dialog class="tc-dialog" aria-labelledby="tc-caption"></dialog>
  </section>`
}

export function toolbar(board,filters,count,shown) {
  const choices=(field,name,items)=>`<select aria-label="${name}" data-filter="${field}" class="${filters[field]?'tc-active':''}">
    ${option('','全部'+name,filters[field])}${items.map(([value,text])=>option(value,text,filters[field])).join('')}</select>`
  const values=fn=>[...new Set(board.cards.map(fn).filter(Boolean))].map(t=>[t,t])
  return `<div class="tc-filters">
    ${choices('project','项目',values(c=>c.project))}
    ${choices('person','人物',values(person))}
    ${choices('state','状态',Object.entries({...states,ready:'可开始',waiting:'等待前件',moved:'前件改期'}))}
    <button class="tc-btn tc-needs" data-op="needs" aria-pressed="${!!filters.needs}">${icon('flag',14)}需要你 <b>${board.needsOwner.length}</b></button>
    ${Object.values(filters).some(Boolean)?button('clear','清除筛选','tc-clear'):''}
    </div><div class="tc-tools">
    <span class="tc-count">${shown} 张卡片</span>
    <button class="tc-btn tc-main" data-op="dispatch">${icon('send',17)}${count?'派工 · '+count:'成组派工'}</button></div>`
}

function note(c,board) {
  if (c.progress?.kind==='done') return '“'+c.progress.quote+'”'
  if (c.unverifiedWait) return '前件暂时无法核实'
  if (c.waitingFor.length) return '等「'+(board.cards.find(t=>t.id===c.waitingFor[0])?.title||'前件')+'」'
  if (c.scheduleChanges.length) return '前件改至 '+date(c.scheduleChanges[0].current)
  if (c.evidence.some(e=>e.kind==='draft')) return '已有草稿，待核对'
  if (c.progress?.kind==='rescheduled') return '改至 '+date(c.dueAt)
  return date(c.scheduledAt??c.dueAt)+(c.end?' – '+c.end:'')||c.progress?.quote||states[c.state]||'暂无期限'
}
function card(board,c,p,selected) {
  const [tone,label,glyph]=status(board,c)
  const type=c.source==='calendar'?'date':c.source==='github'?'branch':'chat'
  const changed=c.scheduleChanges.length>0
  const canSelect=c.readiness==='ready'||c.readiness==='waiting'
  const id=esc(c.id)
  const stamp=note(c,board)
  return `<article class="tc-card tc-${tone} ${selected?'tc-selected':''}" data-task="${id}"
      style="left:${p.x}px;top:${p.y}px;width:${W}px;height:${H}px">
    <button class="tc-body" data-op="detail" aria-label="查看${esc(c.title)}">
      <span class="tc-label">${glyph?icon(glyph,13):'<i></i>'}${label}</span>
      <strong title="${esc(c.title)}">${esc(c.title)}</strong>
      <span class="tc-note ${changed?'tc-changed':''}">${changed?icon('clock',13):''}${esc(stamp)}</span>
      <span class="tc-meta"><span>${icon(type,14)}${esc(sources[c.source]??c.source)} · ${esc(c.project)}</span><span>${esc(person(c))}</span></span>
    </button>
    ${canSelect?`<button class="tc-select" data-op="select" role="checkbox" aria-checked="${selected}" aria-label="选择${esc(c.title)}">${icon('check',12)}</button>`:''}
    <button class="tc-link" data-port="${id}" data-op="connect" aria-label="从${esc(c.title)}连线" title="拖向另一张卡片，或点此连线">${icon('plus',13)}</button>
  </article>`
}

export function frameRect(f,points) { return bounds(f.cards.filter(id=>points.has(id)),points) }
export function scene(board,points,chosen) {
  const cards=board.cards.filter(c=>points.has(c.id))
  const frames=board.frames.map((f,i)=>{
    const r=frameRect(f,points)
    if(!r)return ''
    const count=f.cards.filter(id=>points.has(id)).length
    return `<div class="tc-frame tc-f${i%3}" style="left:${r.x}px;top:${r.y}px;width:${r.w}px;height:${r.h}px" data-frame="${esc(f.id)}">
      <div>${icon('layers',16)}<b>${esc(f.title)}</b><span>${count} 项</span></div></div>`
  }).join('')
  return `${frames}<div class="tc-edges">${edges(board,points)}</div>${cards.map(c=>card(board,c,points.get(c.id),chosen.has(c.id))).join('')}`
}

export function edges(board,points) {
  const paths=[], tags=[]
  const marker=(kind)=>`<marker id="tc-${kind}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0 0L10 5L0 10Z" fill="var(--tc-${kind})"/></marker>`
  board.lines.forEach((line,i)=>{
    const {from,to,kind}=line
    if(!points.has(from)||!points.has(to))return
    const parallel=board.lines.filter(l=>l.from===from&&l.to===to||l.from===to&&l.to===from)
    const offset=(parallel.indexOf(line)-(parallel.length-1)/2)*29
    const {d,mid}=wire(from,to,points,offset)
    paths.push(`<path class="tc-wire" d="${d}" stroke="var(--tc-${kind})" ${kind==='order'?'stroke-dasharray="5 5"':''}
      ${kind==='conflict'?'':`marker-end="url(#tc-${kind})"`}/><path d="${d}" class="tc-hit" data-line="${i}"/>`)
    const title=id=>board.cards.find(c=>c.id===id)?.title
    tags.push(`<button class="tc-tag" data-line="${i}" data-edge-kind="${kind}" style="left:${mid.x}px;top:${mid.y}px;color:var(--tc-${kind})"
      aria-label="${esc(title(from))} · ${kinds[kind]} · ${esc(title(to))}">${kinds[kind]}</button>`)
  })
  return `<svg class="tc-svg" aria-hidden="true" width="1" height="1" fill="none"><defs>${marker('wait')}${marker('order')}</defs>${paths.join('')}<path class="tc-drag-line"/></svg>${tags.join('')}`
}

export const top = text=>`<div class="tc-dialog-top"><h2 id="tc-caption">${esc(text)}</h2>${control('close','关闭','close')}</div>`
export const identity = live ? '本机回环' : '演示数据'
