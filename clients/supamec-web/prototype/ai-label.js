import { isEn } from '/i18n.js'

const styles = document.createElement('link')
styles.rel = 'stylesheet'
styles.href = new URL('./ai-label.css', import.meta.url).href
document.head.append(styles)

const storageKey = id => 'supamec.prototype.aiLabel.' + id
export const demoLabel = id => localStorage.getItem(storageKey(id)) !== 'false'

export function labelControl(enabled) {
  const title = isEn() ? 'Show AI twin label' : '显示 AI 分身标记'
  const lead = isEn() ? 'Automatic messages in this chat' : '本会话自动发出的消息'
  const sample = isEn() ? 'It’s the blue version.' : '是蓝色那一版。'
  return `<section class="sx-side-card sx-label-setting">
    <button type="button" role="switch" data-twin-label aria-checked="${enabled}" aria-describedby="twin-label-note">
      <span>${title}</span><span class="sx-label-track" aria-hidden="true"></span>
    </button>
    <div role="alert" hidden></div>
    <div id="twin-label-note">${lead}</div>
    <div class="sx-label-sample">${sample}<span${enabled ? '' : ' hidden'}> 〔AI分身 · h1〕</span></div>
  </section>`
}

export function bindLabel(root, id, save = value => localStorage.setItem(storageKey(id), String(value))) {
  const control = root.querySelector('[data-twin-label]')
  if (!control) return
  control.onclick = async () => {
    control.disabled = true
    const alert = control.parentElement.querySelector('[role=alert]')
    alert.hidden = true
    const value = control.getAttribute('aria-checked') !== 'true'
    try {
      await save(value)
      control.setAttribute('aria-checked', String(value))
      control.parentElement.querySelector('.sx-label-sample span').hidden = !value
    } catch {
      alert.textContent = isEn() ? 'Could not save. Try again.' : '设置暂时无法保存，请重试。'
      alert.hidden = false
    } finally {
      control.disabled = false
    }
  }
}
