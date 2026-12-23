import { createCore } from '/data/transport.js'

// 只有本机回环验收会接同源 Core。演示服务不发送消息，不启动实际助手。
export const live = location.hostname === '127.0.0.1' && new URLSearchParams(location.search).get('bridge') === 'local'
const api = live && createCore({ base: '/core', token: null })

export const kinds = { wait: '必须等', order: '时间先后', conflict: '冲突' }
export const states = { pending_me: '待我处理', waiting_other: '等对方', snoozed: '稍后', done: '已完成' }
export const sources = { chat: '聊天', calendar: '日历', github: 'GitHub' }

export function readSaved(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback } catch { return fallback }
}
export function save(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); return true } catch { return false }
}

function sample() {
  const date = (day, time) => `2026-12-${day}T${time}:00+08:00`
  const card = (id, title, project, name, dueAt, source = 'chat', details = {}) => ({
    id, title, project, person: { ref: name, name }, dueAt, source, state: 'pending_me',
    evidence: [{ kind: source === 'chat' ? 'event' : 'observation', ref: 'example/' + id }],
    actionVersion: 'original', scheduleChanges: [], ...details,
  })
  const moved = date(24, '15:00')
  const cards = [
    card('sign', '签署蓝桥服务合同', '蓝桥', '苏晴', date(21, '11:25'), 'chat', {
      state: 'done', progress: { kind: 'done', event: 'example/signed', quote: '蓝桥合同已签。' },
    }),
    card('pay', '核对首期付款', '蓝桥', '赵宁', date(23, '16:00')),
    card('file', '归档付款凭证', '蓝桥', '苏晴', date(25, '18:00')),
    card('meeting', '敲定发布会时间', '冬季发布', '小林', moved, 'chat', {
      progress: { kind: 'rescheduled', event: 'example/moved', quote: '发布会改到周四下午三点。' },
    }),
    card('invite', '更新嘉宾邀请函', '冬季发布', '小周', date(23, '10:00')),
    card('notes', '整理用户访谈纪要', '产品研究', '陈默', date(25, '11:30'), 'chat', { unverifiedWait: true }),
    card('review', '设计评审', '冬季发布', '小周', date(23, '14:00'), 'calendar', { end: '15:00' }),
    card('sync', '渠道例会', '蓝桥', '赵宁', date(23, '14:30'), 'calendar', { end: '15:30' }),
    card('fix', '复核登录页改动', '产品研究', '小林', date(24, '16:00'), 'github', { state: 'waiting_other' }),
  ]
  const frames = [
    { id: 'agreement', title: '蓝桥合同与结算', cards: ['sign', 'pay', 'file'] },
    { id: 'launch', title: '发布会改期', cards: ['meeting', 'invite'] },
  ]
  const lines = [
    { kind: 'wait', from: 'sign', to: 'pay', origin: 'agent', event: 'example/pay' },
    { kind: 'wait', from: 'pay', to: 'file', origin: 'agent', event: 'example/file' },
    { kind: 'order', from: 'meeting', to: 'invite', origin: 'agent', event: 'example/moved' },
    { kind: 'conflict', from: 'review', to: 'sync', origin: 'overlap' },
  ]
  return { cards, frames, lines, moved, original: date(23, '09:00') }
}

export function equalLine(a, b) {
  return a.kind === b.kind && (a.from === b.from && a.to === b.to ||
    a.kind === 'conflict' && a.from === b.to && a.to === b.from)
}

export function ordered(cards, lines) {
  const left = new Set(cards)
  const result = []
  while (left.size) {
    const next = [...left].find(id => !lines.some(l => l.kind !== 'conflict' && l.to === id && left.has(l.from)))
    if (!next) throw new Error('任务先后关系成环，请先改线。')
    result.push(next)
    left.delete(next)
  }
  return result
}

function preview() {
  const key = 'supamec.prototype.clues.example.1'
  const saved = readSaved(key, [])
  const edits = Array.isArray(saved) ? saved : []
  function read() {
    const { cards, frames, lines, original, moved } = sample()
    const byId = new Map(cards.map(c => [c.id, c]))
    for (const op of edits) {
      if (!op || typeof op !== 'object') continue
      const { action, from, to, kind } = op
      const card = byId.get(op.card)
      if (action === 'undo_progress' && card?.progress?.event === op.event) {
        card.progress = undefined
        card.state = 'pending_me'
        if (card.id === 'meeting') card.dueAt = original
      } else if (card && ['detach', 'restore'].includes(action)) {
        card.detached = action === 'detach'
      } else if (card && action === 'prune') {
        card.unverifiedWait = false
      } else if (byId.has(from) && byId.has(to) && from !== to && Object.hasOwn(kinds, kind)) {
        const i = lines.findIndex(l => equalLine(l, op))
        if (action === 'unlink' && i >= 0) lines.splice(i, 1)
        if (action === 'link' && i < 0) lines.push({ from, to, kind, origin: 'owner' })
      }
    }
    const needs = new Set()
    for (const c of cards) {
      c.waitingFor = lines.filter(l => l.kind === 'wait' && l.to === c.id && byId.get(l.from).state !== 'done').map(l => l.from)
      c.readiness = c.state === 'done' ? 'done' : c.waitingFor.length || c.unverifiedWait ? 'waiting' : 'ready'
      if (c.id === 'pay' && c.readiness === 'ready') {
        needs.add(c.id)
        c.evidence.push({ kind: 'draft', ref: 'example/draft' })
      }
      if (c.id === 'invite' && byId.get('meeting').progress && lines.some(l => l.kind === 'order' && l.from === 'meeting' && l.to === c.id))
        c.scheduleChanges = [{ from: 'meeting', previous: original, current: moved }]
    }
    for (const line of lines) if (line.kind === 'conflict' && [line.from, line.to].every(id => byId.get(id).state !== 'done')) {
      needs.add(line.from)
      needs.add(line.to)
    }
    for (const f of frames) f.cards = f.cards.filter(id => !byId.get(id).detached)
    return { cards, frames: frames.filter(f => f.cards.length > 1), lines, needsOwner: [...needs], version: String(edits.length) }
  }
  return {
    read,
    change(op) {
      if (op.kind === 'wait' && op.action === 'link') {
        const scene = read()
        ordered(scene.cards.map(c => c.id), [...scene.lines.filter(l => l.kind === 'wait'), op])
      }
      const next = [...edits, op]
      if (!save(key, next)) throw new Error('浏览器无法保存示例改动。')
      edits.push(op)
      return read()
    },
  }
}

export function canvasData() {
  const demo = !live && preview()
  const read = () => live ? api.get('/api/canvas') : demo.read()
  return {
    read,
    async assistants() {
      if (!live) return [{ id: 'research', title: '研究员' }, { id: 'analyst', title: '分析师' }]
      const result = await api.get('/api/sessions')
      return result.sessions.filter(s => s.specId).map(s => ({ id: s.specId, title: s.title }))
    },
    async change(board, action) {
      if (!live) return demo.change(action)
      const requestId = crypto.randomUUID()
      if (action.action === 'undo_progress') {
        const card = board.cards.find(c => c.id === action.card)
        await api.post('/api/obligations/' + encodeURIComponent(card.id) + '/actions', {
          action: action.action, event: action.event, baseVersion: card.actionVersion, requestId,
        })
        return read()
      }
      return api.post('/api/canvas/actions', { ...action, baseVersion: board.version, requestId })
    },
    async dispatch(request) {
      if (!live) return { runId: request.requestId, tasks: request.cards.map(card => ({ card })) }
      return api.post('/api/canvas/dispatch', request)
    },
  }
}
