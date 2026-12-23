import { assistantControls as original } from '/assistant-ui.js?base'
import { isEn } from '/i18n.js'

const L = (zh, en) => isEn() ? en : zh
const style = document.createElement('link')
style.rel = 'stylesheet'
style.href = '/proto/turn-limits.css'
document.head.append(style)

function editor() {
  let current
  return function show(sheet, id, budget, save, preview = false) {
    if (!sheet || !id) { current = null; return }
    const body = sheet.querySelector('.sx-setup-body')
    const insert = form => body.querySelector('.sx-setup-row:nth-child(3)').after(form)
    const signature = JSON.stringify([id, budget, isEn()])
    if (current?.signature === signature) {
      insert(current.form)
      return
    }
    const form = document.createElement('form')
    form.className = 'sx-setup-row sx-turn-limits'
    form.dataset.turnLimits = ''
    form.setAttribute('aria-labelledby', 'sx-limits-title')
    const fields = [
      ['maxTurns', L('步数', 'Steps'), 1, Number.MAX_SAFE_INTEGER],
      ['maxTokens', L('Token', 'Tokens'), 1, Number.MAX_SAFE_INTEGER],
      ['timeoutMs', L('时间（秒）', 'Seconds'), 1000, 2147483647],
    ]
    form.innerHTML = `
      <h5><span id="sx-limits-title">${L('回合上限', 'Turn limits')}</span>
        <button type="button" class="btn-link">${L('恢复默认', 'Restore defaults')}</button></h5>
      <div class="sx-limit-fields">${fields.map(([name, label, factor, max]) => `
        <label>${label}<input name="${name}" class="inline-input" type="number"
          min="${1 / factor}" max="${max / factor}" step="${1 / factor}"
          placeholder="${L('默认', 'Default')}" aria-describedby="sx-limits-hint"></label>`).join('')}</div>
      <div id="sx-limits-hint" class="text-xs muted">${L(
        '留空沿用默认值。新会话生效，总预算仍适用。',
        'Leave blank for defaults. Applies to new sessions within the total budget.')}</div>
      <div class="sx-limit-actions"><span role="status" class="text-xs muted"></span>
        <button type="submit" class="btn-ink" disabled>${L('保存上限', 'Save limits')}</button></div>`
    current = { id, signature, form }
    const restore = form.querySelector('[type=button]')
    const submit = form.querySelector('[type=submit]')
    const status = form.querySelector('[role=status]')
    const where = preview ? L('仅存当前浏览器', 'This browser only') : ''
    status.textContent = where
    const inputs = fields.map(([name, , factor]) => {
      const input = form.elements.namedItem(name)
      if (Number.isSafeInteger(budget?.[name])) input.value = String(budget[name] / factor)
      return { name, factor, input }
    })
    const values = () => inputs.map(({ input }) => input.value)
    let saved = values()
    function changed() {
      status.textContent = where
      submit.disabled = values().every((v, i) => v === saved[i])
    }
    form.oninput = changed
    restore.onclick = () => {
      for (const { input } of inputs) input.value = ''
      changed()
    }
    form.onsubmit = async event => {
      event.preventDefault()
      if (submit.disabled || !form.reportValidity()) return
      const next = { ...budget }
      for (const { name, input, factor } of inputs) {
        if (input.value === '') delete next[name]
        else next[name] = Math.round(input.valueAsNumber * factor)
      }
      for (const control of form.elements) control.disabled = true
      status.textContent = L('正在保存…', 'Saving…')
      try {
        await save(Object.keys(next).length ? next : null)
        saved = values()
        if (current?.form === form) budget = next
        if (current?.id === id) {
          current.form.querySelector('[role=status]').textContent = [L('已保存', 'Saved'), where].filter(Boolean).join(' · ')
        }
      } catch {
        status.textContent = L('未能保存，请重试', 'Could not save. Try again.')
      } finally {
        for (const control of form.elements) control.disabled = false
        submit.disabled = values().every((v, i) => v === saved[i])
      }
    }
    insert(form)
  }
}

const demoLimits = editor()
export function showDemoLimits(sheet, id) {
  if (!sheet) return demoLimits(null)
  const key = 'supamec.prototype.budget.' + id
  let budget
  try { budget = JSON.parse(localStorage.getItem(key)) } catch {}
  demoLimits(sheet, id, budget, next => {
    if (next) localStorage.setItem(key, JSON.stringify(next))
    else localStorage.removeItem(key)
  }, true)
}

// 回环预览复用正式设定页的本地权限、当前助手标识、更新和刷新。
export function assistantControls(ctx) {
  const setup = original(ctx)
  const mount = editor()
  function attach(sheet) {
    const id = ctx.state.setup
    const spec = ctx.ws.setups[id]?.spec
    if (ctx.ui.data.connection?.mode === 'local' && ctx.ui.data.can?.specs && spec) {
      mount(sheet, id, spec.budget, budget => setup.patch(id, { budget }))
    } else mount(null)
    return sheet
  }
  return {
    ...setup,
    openSetup(id) {
      const loading = setup.openSetup(id)
      attach(ctx.$('sx-setup'))
      return loading
    },
    renderSetup() { return attach(setup.renderSetup()) },
    closeSetup() { mount(null); setup.closeSetup() },
  }
}
