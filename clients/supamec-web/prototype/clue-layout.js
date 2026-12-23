// 卡片、线和拖动命中区共用一套坐标。筛选只隐藏，不给其他卡片重新排位。
export const W = 248, H = 144
const dx = W + 94, dy = H + 96
export function arrange(board, pins) {
  const boxes = new Map(board.frames.flatMap(frame => frame.cards.map(id => [id, frame])))
  const single = board.cards.filter(c => !boxes.has(c.id)).map(c => c.id)
  const columns = Math.max(3, Math.ceil(Math.sqrt(board.cards.length)))
  const positions = new Map()
  let row = 0
  function place(group) {
    for (let i = 0; i < group.length; i++) {
      const id = group[i]
      const saved = pins[id]
      const x = (i % columns) * dx, y = (row + Math.floor(i / columns)) * dy
      positions.set(id, saved && Number.isFinite(saved.x) && Number.isFinite(saved.y) ? { x:saved.x, y:saved.y } : { x,y })
    }
    row += Math.ceil(group.length / columns)
  }
  for (const frame of board.frames) {
    const group = frame.cards.slice()
    if (group.length < columns) group.push(...single.splice(0, columns - group.length))
    place(group)
  }
  place(single)
  // 拖出后保留位置时，未固定的卡片不能填进已有的位置。
  const overlap = (a,b) => Math.abs(a.x - b.x) < W + 12 && Math.abs(a.y - b.y) < H + 12
  const occupied = [...positions].filter(([id]) => pins[id]).map(([,p]) => p)
  for (const [id,p] of positions) if (!pins[id]) {
    while (occupied.some(q=>overlap(p,q))) p.y += dy
    occupied.push(p)
  }
  return positions
}

export function bounds(ids, positions) {
  const pts = ids.map(id => positions.get(id)).filter(Boolean)
  if (!pts.length) return
  const x = Math.min(...pts.map(p => p.x)) - 21
  const y = Math.min(...pts.map(p => p.y)) - 47
  const right = Math.max(...pts.map(p => p.x)) + W + 21
  const bottom = Math.max(...pts.map(p => p.y)) + H + 21
  return { x, y, w: right - x, h: bottom - y }
}

export function fit(rect, area) {
  if (!rect || area.width < 1 || area.height < 1) return { x:0, y:0, scale:1 }
  const scale = Math.min(1.1, area.width / (rect.w + 66), area.height / (rect.h + 48))
  return {
    scale, x: area.width / 2 - (rect.x + rect.w / 2) * scale,
    y: area.height / 2 - (rect.y + rect.h / 2) * scale,
  }
}

export function project(view, x, y) {
  return { x: (x - view.x) / view.scale, y: (y - view.y) / view.scale }
}

export function zoom(view, x, y, scale) {
  const point = project(view, x, y)
  const next = { x:x-point.x*scale, y:y-point.y*scale, scale }
  return scale > 0 && Object.values(next).every(Number.isFinite) ? next : view
}

// 先试相对的两侧，再试沿上下或左右外缘走线。优先避开途中的卡片。
export function wire(from, to, positions, offset=0) {
  const a = positions.get(from), b = positions.get(to)
  const horizontal = a.x <= b.x ? 1 : -1
  const vertical = a.y <= b.y ? 1 : -1
  const portX = (p,sign) => [p.x + W / 2 + sign * (W/2+3), p.y+H/2+offset]
  const portY = (p,sign) => [p.x + W / 2+offset, p.y+H/2+sign*(H/2+3)]
  const ways = []
  function cross(l,r,x) { ways.push([l,[x,l[1]],[x,r[1]],r]) }
  function across(l,r,y) { ways.push([l,[l[0],y],[r[0],y],r]) }
  if (Math.abs(a.x-b.x) > W+20) cross(portX(a,horizontal),portX(b,-horizontal),(a.x+b.x+W)/2)
  if (Math.abs(a.y-b.y) > H+20) across(portY(a,vertical),portY(b,-vertical),(a.y+b.y+H)/2)
  for (const sign of [-1,1]) {
    if (Math.abs(a.x-b.x)>32) across(portY(a,sign),portY(b,sign),sign<0?Math.min(a.y,b.y)-34:Math.max(a.y,b.y)+H+34)
    if (Math.abs(a.y-b.y)>32) cross(portX(a,sign),portX(b,sign),sign<0?Math.min(a.x,b.x)-47:Math.max(a.x,b.x)+W+47)
  }
  if (!ways.length) cross(portX(a,1),portX(b,1),Math.max(a.x,b.x)+W+46)
  const evaluate = points => {
    let cost=0, longest=0, mid
    if (points[0][0] === points[3][0] || points[0][1] === points[3][1]) {
      if (points[1][0] === points[2][0] && points[1][1] === points[2][1]) points = [points[0],points[3]]
    }
    for (let i=1;i<points.length;i++) {
      const [x,y]=points[i-1], [u,v]=points[i]
      const length=Math.hypot(u-x,v-y)
      if (length>longest) {
        longest=length
        mid={ x:(x+u)/2, y:(y+v)/2 }
      }
      cost+=length
      for (const p of positions.values()) {
        if (Math.min(x,u) < p.x+W && Math.max(x,u)>p.x &&
            Math.min(y,v) < p.y+H && Math.max(y,v)>p.y) cost+=100000
      }
    }
    return { d:'M'+points.map(p=>p.join(' ')).join(' L'), mid:mid??{x:a.x,y:a.y}, cost }
  }
  return ways.map(evaluate).sort((a,b)=>a.cost-b.cost)[0]
}
