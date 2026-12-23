import { kinds, sources, live, ordered } from './clue-data.js'
import { button, top, esc, status, person, option, date, icon } from './clue-paint.js'

const name = (board, id) => esc(board.cards.find(c => c.id === id)?.title ?? '未核实的卡片')
const origins = { agent:'分身判断', owner:'本人添加', reply:'直接回复', overlap:'日历重叠', closure:'合并后关闭' }
const types = { draft:'草稿', event:'原消息', observation:'来源', artifact:'原记录', receipt:'回执' }
const effect = {
  wait:'后一项要等前一项办完才能开始。',
  order:'前一项改期会标出后一项，不阻止开工。',
  conflict:'两项同时未完成时都列入「需要你」。',
}

export function detail(board, card) {
  const { progress, scheduleChanges, evidence, detached, waitingFor } = card
  const inFrame = board.frames.some(f => f.cards.includes(card.id))
  const due = date(card.scheduledAt ?? card.dueAt)
  const kind = { done:'已完成', progress:'有进展', rescheduled:'已改期' }
  return `${top(card.title)}
    <strong>${status(board,card)[1]}</strong> · ${esc(person(card))} · ${esc(card.project)}
    <p>${esc(sources[card.source] ?? card.source)}${due ? ' · '+due : ''}</p>
    ${card.unverifiedWait ? `<p class="tc-warning">还有无法核实的前件，请先检查来源。</p>
      ${button('prune','清掉无法核实的前件','','close')}` : ''}
    ${waitingFor.map(id=>'<p>正在等「'+name(board,id)+'」完成。</p>').join('')}
    ${scheduleChanges.map(s=>`<p class="tc-changed">「${name(board,s.from)}」从 ${date(s.previous)} 改至 ${date(s.current)}。请核对这张卡的时间。</p>`).join('')}
    ${progress ? `<blockquote data-progress><b>按原话判断 · ${kind[progress.kind]}</b>
      <p>“${esc(progress.quote)}”</p>${button('undo','撤回判断','','undo')}</blockquote>` : ''}
    ${evidence.some(e=>e.kind==='draft') ? '<p>请在原对话检查草稿。仅派工不会发出回复。</p>' : ''}
    <details><summary>查看依据 · ${evidence.length}</summary>
      ${evidence.map(e=>`<div>${types[e.kind] ?? '记录'} <code>${esc(e.ref)}</code></div>`).join('')}
      ${progress && !evidence.some(e=>e.ref===progress.event) ? `<div>进展 <code>${esc(progress.event)}</code></div>` : ''}
    </details>
    <div class="tc-actions">
      ${detached ? button('restore','放回线索') : inFrame ? button('detach','移出线索') : ''}
      ${board.cards.length>1 ? button('connect','连线','tc-main','link') : ''}</div>`
}

export function lineInfo(board, line) {
  return `${top(kinds[line.kind])}<div class="tc-flow"><span>${name(board,line.from)}</span>
    ${icon(line.kind==='conflict'?'conflict':'arrow',20)}<span>${name(board,line.to)}</span></div>
    <p>${effect[line.kind]}</p><p>${origins[line.origin] ?? '来源记录'}${line.event ? ' · <code>'+esc(line.event)+'</code>' : ''}</p>
    <p>删除后，分身不会自动补回。两张卡片都保留。</p>
    <div class="tc-actions">${button('close','取消')}${button('unlink','删除这条线','tc-remove')}</div>`
}

export function connection(board, from, to) {
  const targets = board.cards.filter(c=>c.id!==from)
  if (!targets.length) return top('连线')+'还没有另一张卡片。'
  return `${top('连线')}从「${name(board,from)}」
    <label>连到<select name="to">${targets.map(c=>option(c.id,c.title,to)).join('')}</select></label>
    <label>关系<select name="kind">${Object.entries(kinds).map(([key,value])=>option(key,value,'wait')).join('')}</select></label>
    <p data-effect>${effect.wait}</p>
    <div class="tc-actions">${button('close','取消')}${button('link','添加连线','tc-main','link')}</div>`
}

export function describe(panel) {
  panel.querySelector('[data-effect]').textContent = effect[panel.querySelector('[name=kind]').value]
}

export function plan(board, chosen, assistants) {
  const title=top('成组派工')
  const selection=board.cards.filter(c=>chosen.has(c.id))
  if (!selection.length) return {html:title+'先勾选卡片右上角，再派给一位助手。'}
  let warning
  if (selection.some(c=>board.needsOwner.includes(c.id))) warning='请先处理选中的冲突或待审核回复。'
  else if (selection.some(c=>c.unverifiedWait || c.waitingFor.some(id=>!chosen.has(id)))) warning='还有前件未完成。请同时选中前件，或等它完成。'
  else if (!assistants.length) warning='还没有可用助手。'
  if (warning) return { html:title+`<p>${warning}</p>${button('close','返回选择')}` }
  const cards=ordered([...chosen],board.lines)
  const html=`${title}<p>按以下顺序，只把标题交给助手整理，不对外联系。等待中的任务会在前件整理完后开始。</p>
    <ol>${cards.map(id=>'<li>'+name(board,id)+'</li>').join('')}</ol>
    <label>交给<select name="assistant">${assistants.map(a=>option(a.id,a.title)).join('')}</select></label>
    <label class="tc-ack"><input type="checkbox" name="ack">我核对过标题中的金额、承诺和敏感信息，同意交给所选助手只读整理。</label>
    <div class="tc-actions">${button('close','取消')}<button data-op="send" class="tc-btn tc-main" disabled>${live?'确认派工':'演示派工'}</button></div>`
  return { html, cards }
}
