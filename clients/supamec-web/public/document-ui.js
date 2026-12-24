import { t } from './i18n.js'
import { whenRevealed } from './session-view.js'
import { droppedItems, uploadFiles } from './document-files.js'

const reasons = new Set(['secret', 'unsafe_path', 'binary', 'unsupported', 'malformed', 'empty', 'too_large', 'needs_developer_tools', 'too_many'])
const reasonText = reason => t('docs_' + (reasons.has(reason) ? reason : 'unavailable'))
const describe = row => t('docs_line', { first: row.startLine, last: row.endLine })

function currentSession({ ui, ws }) {
  const match = (kind, key, value) => ws.sessions.find(s => s.kind === kind && (!key || s[key] === value))
  if (ui.route === 'chief' || ui.route === 'briefings') return match('superagent')
  if (ui.route === 'brain') return match('brain')
  if (ui.route.startsWith('runtime:')) return match('assistant', 'specId', ui.route.slice(8))
  if (ui.route.startsWith('session:')) return ws.sessions.find(s => s.executions?.some(run => run.id === ui.route.slice(8)))
  return ws.sessions.find(s => ui.route === 'view:' + s.id)
}

function documentDialog(ctx, row, notes) {
  const { esc, apiGet, apiPost, apiWrite } = ctx
  const scope = notes ? { kind: 'assistant', specId: row.specId } : { kind: 'session', sessionId: row.id }
  const endpoint = notes ? '/core/brain/notes/' + encodeURIComponent(row.specId)
    : '/core/sessions/' + encodeURIComponent(row.id) + '/knowledge'
  const box = document.createElement('dialog')
  box.className = 'doc-browser'
  box.setAttribute('aria-labelledby', 'doc-heading')
  box.innerHTML = `<header class="between">
    <div><div class="text-xs muted">${esc(row.title)}</div><h2 id="doc-heading">${t(notes ? 'docs_notes' : 'docs_title')}</h2></div>
    <button type="button" class="btn-pill" data-close>${t('docs_close')}</button>
  </header>
  <div class="doc-content">
    <div class="doc-import">
      <div class="text-sm">${t(notes ? 'docs_private' : 'docs_drop')}</div>
      ${notes ? `<form data-note><textarea class="composer-textarea" rows="3" placeholder="${t('docs_write')}" required></textarea>
        <button class="btn-ink-sm">${t('docs_save')}</button></form>` : `
        <div class="row-wrap">
          <button class="btn-pill" data-files>${t('docs_files')}</button>
          <button class="btn-pill" data-folder>${t('docs_folder')}</button>
          <button class="btn-link" data-link>${t('docs_link')}</button>
          <input type="file" accept=".pdf,.md,.txt,.json,.ts,.tsx,.js,.py,.swift,.html,.css,*/*" multiple hidden><input type="file" webkitdirectory multiple hidden>
        </div>
        <form data-url hidden><input type="url" placeholder="https://" aria-label="${t('docs_link')}" required>
          <button class="btn-ink-sm">${t('docs_import')}</button></form>`}
      <div data-report role="status" aria-live="polite"></div>
    </div>
    <form data-ask>
      <input type="text" aria-label="${t('docs_query')}" placeholder="${t('docs_query')}" maxlength="2000" required>
      <button type="submit" class="btn-ink-sm">${t('docs_ask')}</button>
    </form>
    <div data-answer aria-live="polite"></div>
    <div data-display></div>
    <div data-list></div>
  </div>`
  const $ = selector => box.querySelector(selector)
  const report = $('[data-report]')
  const list = $('[data-list]')
  const result = $('[data-answer]')
  const detail = $('[data-display]')
  const ask = $('[data-ask]')
  let reading = 0
  let version = 0
  let busy = false
  const active = () => box.open
  function lock(locked) {
    busy = locked
    box.querySelectorAll('.doc-import button, .doc-import input, .doc-import textarea, [data-ask] button').forEach(el => { el.disabled = locked })
  }

  async function excerpt(page, part = 1) {
    const current = ++reading
    detail.innerHTML = ''
    try {
      const { excerpt: ref } = await apiPost('/core/brain/excerpt', { scope, id: page.id, revision: page.revision, part })
      if (current !== reading || !active()) return
      detail.innerHTML = `<article>
        <div class="between"><b>${esc(ref.path)}</b><button class="btn-link" data-hide>${t('docs_hide')}</button></div>
        <div class="text-xs muted">${describe(ref)} · ${part} / ${page.parts}</div>
        <pre>${esc(ref.text)}</pre>
        <div class="between"><button class="btn-link" data-prev ${part === 1 ? 'disabled' : ''}>${t('docs_prev')}</button>
        <button class="btn-link" data-next ${part === page.parts ? 'disabled' : ''}>${t('docs_next')}</button></div>
      </article>`
      $('[data-hide]').onclick = () => { detail.innerHTML = '' }
      $('[data-prev]').onclick = () => excerpt(page, part - 1)
      $('[data-next]').onclick = () => excerpt(page, part + 1)
      detail.scrollIntoView({ block: 'nearest' })
    } catch {
      if (current === reading) detail.textContent = t('docs_stale')
    }
  }

  async function reload(selected) {
    const current = ++version
    try {
      const { items } = await apiGet(endpoint)
      if (!active() || current !== version) return
      // All Brain, session, and assistant note documents can be removed cleanly by the owner (I1).
      list.innerHTML = items.map((page, i) => `<div class="doc-row"><button class="doc-item" data-page="${i}">
        <span>${esc(page.title)}<small>${esc(page.path)}</small></span>
        <span>${t('docs_parts', { n: page.parts })}</span></button><button type="button" class="btn-link" data-remove="${i}">${t('docs_remove')}</button></div>`).join('') || `<div class="text-sm muted">${t('docs_empty_list')}</div>`
      list.querySelectorAll('[data-page]').forEach(btn => { btn.onclick = () => excerpt(items[btn.dataset.page]) })
      list.querySelectorAll('[data-remove]').forEach(btn => { btn.onclick = () => remove(items[btn.dataset.remove]) })
      if (selected) await excerpt(selected)
    } catch {
      if (current === version) list.textContent = t('docs_unavailable')
    }
  }

  const save = source => apiPost('/core/brain/documents', { scope, source })
  async function remove(page) {
    if (busy || !active()) return
    lock(true)
    try {
      const isBrain = row.kind === 'brain' || row.id === 'brain'
      const sessionQuery = !isBrain && row.id ? `?sessionId=${encodeURIComponent(row.id)}` : ''
      const deleteUrl = notes
        ? endpoint + '/' + encodeURIComponent(page.id)
        : '/core/brain/documents/' + encodeURIComponent(page.id) + sessionQuery
      await apiWrite('DELETE', deleteUrl)
      resetAnswer()
      report.removeAttribute('data-error')
      report.textContent = t('docs_removed', { title: page.title })
      await reload()
      await ctx.refresh()
    } catch (error) {
      report.setAttribute('data-error', '1')
      report.textContent = error?.message || t('docs_unavailable')
      ctx.error?.(error?.message || t('docs_unavailable'))
    } finally {
      lock(false)
    }
  }
  function resetAnswer() {
    reading++
    detail.innerHTML = ''
    result.innerHTML = ''
  }
  async function upload(items) {
    if (busy || !active() || notes || !items.length) return
    resetAnswer()
    lock(true)
    try {
      const { completed, chunks, skipped } = await uploadFiles(items, save, active, (progress, path) => {
        report.textContent = t('docs_loading', { n: progress.completed + progress.skipped.length + 1, path })
      })
      report.innerHTML = `<div>${t('docs_uploaded', { completed, chunks })}</div>`
      if (skipped.length) report.innerHTML += `<details><summary>${t('docs_skipped', { n: skipped.length })}</summary>
        ${skipped.map(s => `<div>${esc(s.path)} · ${reasonText(s.reason)}</div>`).join('')}</details>`
      if (completed) {
        await reload()
        await ctx.refresh()
        ask.querySelector('input').focus()
      }
    } finally { lock(false) }
  }

  ask.onsubmit = async event => {
    event.preventDefault()
    const query = ask.querySelector('input').value.trim()
    if (!query || busy) return
    resetAnswer()
    lock(true)
    try {
      const { answer, citations } = await apiPost('/core/brain/ask', { scope, query })
      if (!answer || !citations.length) {
        result.textContent = t('docs_no_answer')
        return
      }
      result.innerHTML = `<article><p>${esc(answer)}</p>${citations.map((ref, i) => `<button class="btn-link" data-cite-part="${i}">
        [${i + 1}] ${esc(ref.path)} · ${describe(ref)}</button>`).join('')}</article>`
      result.querySelectorAll('[data-cite-part]').forEach(btn => {
        const page = citations[btn.dataset.citePart]
        btn.onclick = () => excerpt(page, page.part)
      })
    } catch { result.textContent = t('docs_unavailable') } finally { lock(false) }
  }

  if (notes) {
    const form = $('[data-note]')
    form.onsubmit = async event => {
      event.preventDefault()
      const field = form.querySelector('textarea')
      if (!field.value.trim() || busy) return
      lock(true)
      resetAnswer()
      try {
        const { page } = await save({ kind: 'note', text: field.value.trim() })
        field.value = ''
        report.textContent = t('docs_saved')
        await reload(page)
      } catch (err) { report.textContent = reasonText(err.message) } finally { lock(false) }
    }
  } else {
    const files = box.querySelectorAll('[type=file]')
    $('[data-files]').onclick = () => files[0].click()
    $('[data-folder]').onclick = () => files[1].click()
    files.forEach(input => {
      input.onchange = () => {
        const items = [...input.files].map(file => ({ file, path: file.webkitRelativePath || file.name }))
        input.value = ''
        void upload(items)
      }
    })
    const url = $('[data-url]')
    const link = url.querySelector('input')
    $('[data-link]').onclick = () => { url.hidden = !url.hidden; if (!url.hidden) link.focus() }
    url.onsubmit = event => {
      event.preventDefault()
      const href = link.value.trim()
      void upload([{ url: href, path: href }])
    }
  }

  box.addEventListener('keydown', event => event.stopPropagation())
  $('[data-close]').onclick = () => box.close()
  box.onclose = () => box.remove()
  document.body.append(box)
  box.showModal()
  return { box, reload, upload }
}

export function installDocuments(ctx) {
  let dialog
  const local = () => ctx.ui.data?.connection?.mode === 'local'
  const current = () => local() ? currentSession(ctx) : null
  function button(row = current()) {
    return row && local()
      ? `<button class="btn-pill" data-docs-for="${ctx.esc(row.id)}">${t('brain_knowledge')}</button>` : ''
  }
  function open(row = current(), selected, notes = false) {
    if (!row || !local()) return
    dialog?.box.close()
    dialog = documentDialog(ctx, row, notes)
    void dialog.reload(selected)
    return dialog
  }
  const stage = ctx.$('stage-wrap')
  let hoverTarget
  async function transfer(row, items) {
    if (!row || !items.length) return
    await ctx.openSession(row.id)
    await whenRevealed(() => open(row)?.upload(items))
  }
  function resetDrop() {
    delete stage.dataset.docsDrop
    hoverTarget?.classList.remove('doc-hover')
    hoverTarget = undefined
  }
  function dropTarget(e) {
    if (ctx.ui.privacy) {
      e.preventDefault()
      return
    }
    if (!local()) return
    const types = e.dataTransfer?.types ?? []
    if (!(types.includes('Files') || types.includes('text/uri-list'))) return
    if (dialog?.box.open) return { dialog }
    const button = e.target.closest?.('[data-sx-session]')
    const row = button ? ctx.ws.sessions.find(s => s.id === button.dataset.sxSession) : stage.contains(e.target) && current()
    if (row) return { row, button }
  }
  document.addEventListener('dragover', event => {
    const target = dropTarget(event)
    if (!target) return resetDrop()
    event.preventDefault()
    event.dataTransfer.dropEffect = 'copy'
    if (!target.dialog) {
      if (target.button !== hoverTarget) {
        resetDrop()
        hoverTarget = target.button
        hoverTarget?.classList.add('doc-hover')
      }
      if (!target.button) stage.dataset.docsDrop = t('docs_drop_here', { name: target.row.title })
    }
  }, true)
  document.addEventListener('dragleave', event => {
    if (!event.relatedTarget || !(hoverTarget ?? stage).contains(event.relatedTarget)) resetDrop()
  }, true)
  document.addEventListener('drop', event => {
    resetDrop()
    const target = dropTarget(event)
    if (!target) return
    event.preventDefault()
    event.stopPropagation()
    const items = droppedItems(event.dataTransfer)
    if (target.dialog) void target.dialog.upload(items)
    else if (target.row.id === current()?.id) {
      void open(target.row)?.upload(items)
    } else void transfer(target.row, items)
  }, true)
  document.addEventListener('click', event => {
    const trigger = event.target.closest('[data-docs-for],[data-docs-note]')
    if (!trigger) return
    const notes = trigger.dataset.docsNote
    const row = ctx.ws.sessions.find(s => notes ? s.specId === notes : s.id === trigger.dataset.docsFor)
    if (row) open(row, undefined, Boolean(notes))
  })
  return { current, open, button }
}
