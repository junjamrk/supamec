import { isEn } from '/i18n.js'

const css = document.createElement('link')
css.rel = 'stylesheet'
css.href = '/proto/release.css'
document.head.append(css)

const L = (zh, en) => isEn() ? en : zh
const label = pair => L(...pair)
const owners = { lin: ['小林', 'Xiao Lin'], zhou: ['小周', 'Xiao Zhou'], mo: ['陈默', 'Chen Mo'] }
const lanes = { todo: ['待处理', 'To do'], doing: ['进行中', 'In progress'], done: ['已完成', 'Done'] }

const records = [
  { id: 'A-17', title: ['核对灰度名单', 'Check the rollout list'], owner: 'lin', lane: 'todo', due: '2026-12-24T10:00',
    note: ['首批开放给 5% 的用户。核对名单中是否有重复账号。', 'The first rollout covers 5% of users. Check the list for duplicate accounts.'] },
  { id: 'A-18', title: ['复查画布缩放', 'Retest canvas zoom'], owner: 'zhou', lane: 'doing', due: '2026-12-23T16:30',
    note: ['把画布拖到左侧再放大两倍，检查光标是否还指向同一条线索。', 'Pan left and zoom in twice. Check that the pointer stays on the same clue.'] },
  { id: 'A-19', title: ['核对回退步骤', 'Review rollback steps'], owner: 'mo', lane: 'todo', due: '2026-12-24T14:00',
    note: ['逐项核对上一版的版本号、配置备份位置和恢复顺序。', 'Verify the previous version, the configuration backup location and the recovery order.'] },
  { id: 'A-20', title: ['检查会话排序', 'Check session order'], owner: 'zhou', lane: 'done', due: '2026-12-22T16:00',
    note: ['相同时间创建的会话保持原顺序，重开后顺序也一致。', 'Sessions created at the same time kept their order after reopening.'] },
  { id: 'A-21', title: ['整理发布说明', 'Draft release notes'], owner: 'mo', lane: 'doing', due: '2026-12-23T18:00',
    note: ['补充会话列表排序的示例，把尚未复验的缩放问题单独列出。', 'Add an example of session sorting. List the zoom issue separately until the retest.'] },
  { id: 'A-22', title: ['确认发布窗口', 'Confirm release window'], owner: 'lin', lane: 'done', due: '2026-12-22T11:00',
    note: ['已预留周四下午两点到四点，前半小时只看灰度数据。', 'Thursday from 2 to 4 pm is reserved. The first half hour is for reviewing rollout data.'] },
]

const due = row => `<time datetime="${row.due}">${row.due.slice(5).replace('-', '/').replace('T', ' ')}</time>`
const status = key => `<span class="release-state ${key}">${label(lanes[key])}</span>`
const name = row => `<button type="button" data-open-record="${row.id}" aria-haspopup="dialog">${label(row.title)}</button>`

function table(rows, ascending) {
  return `<table class="release-table" aria-label="${L('发布 A 清单', 'Release A checklist')}">
    <thead><tr><th scope="col">${L('事项', 'Task')}</th><th scope="col">${L('负责人', 'Owner')}</th>
      <th scope="col">${L('进度', 'Status')}</th><th scope="col" aria-sort="${ascending ? 'ascending' : 'descending'}">
        <button type="button" data-release-sort>${L('截止时间', 'Due')} <span aria-hidden="true">${ascending ? '↑' : '↓'}</span></button>
      </th></tr></thead>
    <tbody>${rows.map(row => `<tr data-record="${row.id}">
      <td><span class="release-id">${row.id}</span>${name(row)}</td><td>${label(owners[row.owner])}</td>
      <td>${status(row.lane)}</td><td>${due(row)}</td>
    </tr>`).join('')}</tbody>
  </table>`
}

function board(rows) {
  return `<div class="release-board">${Object.keys(lanes).map(key => {
    const lane = rows.filter(row => row.lane === key)
    return `<section data-lane="${key}">
      <h2>${status(key)} <span data-lane-count>${lane.length}</span></h2>
      ${lane.map(row => `<article data-record="${row.id}">
        <div class="release-id">${row.id}</div>${name(row)}
        <p>${label(row.note)}</p>
        <footer>${label(owners[row.owner])} ${due(row)}</footer>
      </article>`).join('') || `<div data-empty-lane>${L('暂无事项', 'No tasks')}</div>`}
    </section>`
  }).join('')}</div>`
}

function showRecord(dialog, row) {
  dialog.innerHTML = `<form method="dialog" class="between">
      <span class="release-id">${row.id}</span><button class="btn-pill">${L('关闭', 'Close')}</button>
    </form>
    <h2 id="release-title">${label(row.title)}</h2>
    <div class="row-wrap">${status(row.lane)} · ${label(owners[row.owner])} · ${L('截止', 'Due')} ${due(row)}</div>
    <p>${label(row.note)}</p>`
  dialog.showModal()
}

export function releasePage(s, state, header, frame) {
  const hud = `<div class="row" role="group" aria-label="${L('清单视图', 'Checklist view')}">
      <button class="sx-chip" data-release-view="table">${L('表格', 'Table')}</button>
      <button class="sx-chip" data-release-view="board">${L('看板', 'Board')}</button>
    </div>
    <div class="row"><output class="text-xs muted"></output>
      <select class="mini-select" data-release-owner aria-label="${L('负责人', 'Owner')}">
        <option value="">${L('所有负责人', 'All owners')}</option>
        ${Object.entries(owners).map(([id, text]) => `<option value="${id}">${label(text)}</option>`).join('')}
      </select>
    </div>`
  const stream = `<div data-release-contents></div><dialog class="release-detail" aria-labelledby="release-title"></dialog>`
  return {
    header: header(s, L('只读样例 · 12 月 24 日发布', 'Read-only sample · December 24 release')),
    body: frame(hud, stream, '', null),
    bind(root) {
      const contents = root.querySelector('[data-release-contents]')
      const controls = root.querySelectorAll('[data-release-view]')
      const owner = root.querySelector('[data-release-owner]')
      const render = () => {
        const rows = records.filter(row => !state.owner || state.owner === row.owner)
          .sort((a,b) => state.ascending ? a.due.localeCompare(b.due) : b.due.localeCompare(a.due))
        for (const button of controls) {
          const active = button.dataset.releaseView === state.view
          button.classList.toggle('on', active)
          button.setAttribute('aria-pressed', String(active))
        }
        root.querySelector('.mec-live-hud output').textContent = rows.length + L(' 项', ' tasks')
        contents.innerHTML = state.view === 'board' ? board(rows) : table(rows, state.ascending)
      }
      owner.value = state.owner
      owner.onchange = () => { state.owner = owner.value; render() }
      for (const button of controls) button.onclick = () => { state.view = button.dataset.releaseView; render() }
      contents.onclick = event => {
        const id = event.target.closest('[data-open-record]')?.dataset.openRecord
        if (id) showRecord(root.querySelector('.release-detail'), records.find(row => row.id === id))
        if (event.target.closest('[data-release-sort]')) {
          state.ascending = !state.ascending
          render()
          contents.querySelector('[data-release-sort]').focus()
        }
      }
      render()
    },
  }
}
