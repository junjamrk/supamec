/**
 * Causal Clue Canvas geometry, zoom (0.3x–2.5x), O(E) parallel-offset & incident-edge indexing,
 * bounded obstacle-avoiding orthogonal wire routing, and O(V+E) topological DAG ordering (`C5`, `C7`, `G1`).
 */

export const CARD_W = 252
export const CARD_H = 152
export const MIN_ZOOM = 0.3
export const MAX_ZOOM = 2.5

const STEP_X = CARD_W + 96
const STEP_Y = CARD_H + 98

export function clampScale(scale) {
  if (!Number.isFinite(scale)) return 1
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(scale * 1000) / 1000))
}

export function arrangeBoard(board, pins = {}) {
  const frameMap = new Map((board.frames ?? []).flatMap(f => f.cards.map(id => [id, f])))
  const singles = (board.cards ?? []).filter(c => !frameMap.has(c.id)).map(c => c.id)
  const columns = Math.max(3, Math.ceil(Math.sqrt(Math.max(1, board.cards?.length ?? 1))))
  const positions = new Map()
  let row = 0

  function placeGroup(ids) {
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]
      const saved = pins[id]
      const x = (i % columns) * STEP_X
      const y = (row + Math.floor(i / columns)) * STEP_Y
      positions.set(
        id,
        saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)
          ? { x: saved.x, y: saved.y }
          : { x, y },
      )
    }
    row += Math.max(1, Math.ceil(ids.length / columns))
  }

  for (const frame of board.frames ?? []) {
    const group = frame.cards.slice()
    if (group.length < columns && singles.length) {
      group.push(...singles.splice(0, columns - group.length))
    }
    placeGroup(group)
  }
  if (singles.length) placeGroup(singles)

  const overlap = (a, b) => Math.abs(a.x - b.x) < CARD_W + 14 && Math.abs(a.y - b.y) < CARD_H + 14
  const occupied = [...positions].filter(([id]) => pins[id]).map(([, p]) => p)
  for (const [id, p] of positions) {
    if (!pins[id]) {
      while (occupied.some(q => overlap(p, q))) p.y += STEP_Y
      occupied.push(p)
    }
  }
  return positions
}

export function frameBounds(ids, positions) {
  const pts = ids.map(id => positions.get(id)).filter(Boolean)
  if (!pts.length) return null
  const x = Math.min(...pts.map(p => p.x)) - 22
  const y = Math.min(...pts.map(p => p.y)) - 50
  const right = Math.max(...pts.map(p => p.x)) + CARD_W + 22
  const bottom = Math.max(...pts.map(p => p.y)) + CARD_H + 22
  return { x, y, w: right - x, h: bottom - y }
}

export function fitViewport(rect, area) {
  if (!rect || area.width < 1 || area.height < 1) return { x: 24, y: 24, scale: 1 }
  const scale = clampScale(Math.min(1.08, area.width / (rect.w + 72), area.height / (rect.h + 56)))
  return {
    scale,
    x: area.width / 2 - (rect.x + rect.w / 2) * scale,
    y: area.height / 2 - (rect.y + rect.h / 2) * scale,
  }
}

export function screenToWorld(view, sx, sy) {
  return { x: (sx - view.x) / view.scale, y: (sy - view.y) / view.scale }
}

export function zoomAround(view, sx, sy, nextScale) {
  const scale = clampScale(nextScale)
  const pt = screenToWorld(view, sx, sy)
  const next = { x: sx - pt.x * scale, y: sy - pt.y * scale, scale }
  return Object.values(next).every(Number.isFinite) ? next : view
}

export function equalCausalLine(a, b) {
  return a.kind === b.kind && (
    (a.from === b.from && a.to === b.to) ||
    (a.kind === 'conflict' && a.from === b.to && a.to === b.from)
  )
}

export function buildLineAdjacency(lines = []) {
  const groups = new Map()
  const incident = new Map()
  lines.forEach((line, idx) => {
    const pairKey = line.from < line.to ? `${line.from}\0${line.to}` : `${line.to}\0${line.from}`
    let list = groups.get(pairKey)
    if (!list) { list = []; groups.set(pairKey, list) }
    list.push(idx)
    for (const cardId of [line.from, line.to]) {
      let inc = incident.get(cardId)
      if (!inc) { inc = []; incident.set(cardId, inc) }
      if (!inc.includes(idx)) inc.push(idx)
    }
  })
  const offsets = new Map()
  for (const list of groups.values()) {
    list.forEach((lineIdx, pos) => {
      offsets.set(lineIdx, (pos - (list.length - 1) / 2) * 28)
    })
  }
  return { offsets, incident }
}

export function topologicalOrder(cardIds, lines = []) {
  const selected = new Set(cardIds)
  const inDegree = new Map()
  const outgoing = new Map()
  for (const id of cardIds) {
    inDegree.set(id, 0)
    outgoing.set(id, [])
  }
  for (const l of lines) {
    if (l.kind === 'conflict') continue
    if (selected.has(l.from) && selected.has(l.to)) {
      outgoing.get(l.from).push(l.to)
      inDegree.set(l.to, (inDegree.get(l.to) ?? 0) + 1)
    }
  }
  const queue = []
  for (const [id, deg] of inDegree) {
    if (deg === 0) queue.push(id)
  }
  const result = []
  for (let head = 0; head < queue.length; head++) {
    const cur = queue[head]
    result.push(cur)
    for (const next of outgoing.get(cur) ?? []) {
      const deg = (inDegree.get(next) ?? 1) - 1
      inDegree.set(next, deg)
      if (deg === 0) queue.push(next)
    }
  }
  if (result.length !== selected.size) {
    throw new Error('Cyclic dependency detected across wait/order lines.')
  }
  return result
}

export function routeWire(fromId, toId, positions, offset = 0) {
  const a = positions.get(fromId)
  const b = positions.get(toId)
  if (!a || !b) return { d: '', mid: { x: 0, y: 0 }, cost: 0 }
  const horizontal = a.x <= b.x ? 1 : -1
  const vertical = a.y <= b.y ? 1 : -1
  const portX = (p, sign) => [p.x + CARD_W / 2 + sign * (CARD_W / 2 + 3), p.y + CARD_H / 2 + offset]
  const portY = (p, sign) => [p.x + CARD_W / 2 + offset, p.y + CARD_H / 2 + sign * (CARD_H / 2 + 3)]
  const ways = []
  const cross = (l, r, x) => ways.push([l, [x, l[1]], [x, r[1]], r])
  const across = (l, r, y) => ways.push([l, [l[0], y], [r[0], y], r])

  if (Math.abs(a.x - b.x) > CARD_W + 20) cross(portX(a, horizontal), portX(b, -horizontal), (a.x + b.x + CARD_W) / 2)
  if (Math.abs(a.y - b.y) > CARD_H + 20) across(portY(a, vertical), portY(b, -vertical), (a.y + b.y + CARD_H) / 2)
  for (const sign of [-1, 1]) {
    if (Math.abs(a.x - b.x) > 32) across(portY(a, sign), portY(b, sign), sign < 0 ? Math.min(a.y, b.y) - 34 : Math.max(a.y, b.y) + CARD_H + 34)
    if (Math.abs(a.y - b.y) > 32) cross(portX(a, sign), portX(b, sign), sign < 0 ? Math.min(a.x, b.x) - 48 : Math.max(a.x, b.x) + CARD_W + 48)
  }
  if (!ways.length) cross(portX(a, 1), portX(b, 1), Math.max(a.x, b.x) + CARD_W + 46)

  const minBx = Math.min(a.x, b.x) - 52
  const maxBx = Math.max(a.x, b.x) + CARD_W + 52
  const minBy = Math.min(a.y, b.y) - 40
  const maxBy = Math.max(a.y, b.y) + CARD_H + 40
  const obstacles = []
  for (const [cid, p] of positions) {
    if (cid === fromId || cid === toId) continue
    if (p.x + CARD_W < minBx || p.x > maxBx || p.y + CARD_H < minBy || p.y > maxBy) continue
    obstacles.push(p)
  }

  const evaluate = pts => {
    let points = pts
    let cost = 0
    let longest = 0
    let mid = null
    if ((points[0][0] === points[3][0] || points[0][1] === points[3][1]) &&
        points[1][0] === points[2][0] && points[1][1] === points[2][1]) {
      points = [points[0], points[3]]
    }
    for (let i = 1; i < points.length; i++) {
      const [x, y] = points[i - 1]
      const [u, v] = points[i]
      const len = Math.hypot(u - x, v - y)
      if (len > longest) {
        longest = len
        mid = { x: (x + u) / 2, y: (y + v) / 2 }
      }
      cost += len
      const segMinX = Math.min(x, u)
      const segMaxX = Math.max(x, u)
      const segMinY = Math.min(y, v)
      const segMaxY = Math.max(y, v)
      for (let k = 0; k < obstacles.length; k++) {
        const p = obstacles[k]
        if (segMinX < p.x + CARD_W && segMaxX > p.x && segMinY < p.y + CARD_H && segMaxY > p.y) {
          cost += 100000
        }
      }
    }
    return { d: 'M' + points.map(p => p.join(' ')).join(' L'), mid: mid ?? { x: a.x, y: a.y }, cost }
  }
  let best = evaluate(ways[0])
  for (let i = 1; i < ways.length; i++) {
    const candidate = evaluate(ways[i])
    if (candidate.cost < best.cost) best = candidate
  }
  return best
}
