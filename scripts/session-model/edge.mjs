// 隔离的 macOS 验收使用 Playwright 配套的无界面浏览器，其他环境沿用 Edge。
//   npm install --prefix /tmp/pw playwright-core
//   PLAYWRIGHT_CORE=/tmp/pw/node_modules/playwright-core node scripts/session-model/edge.mjs <url> <out-dir> [--lang=en] [--theme=dark] [--size=1440x960] [--pages=chief,brain-you]
// Writes one PNG per page, pages.json, and errors.json (console errors, page errors, failed requests).
import { createRequire } from 'node:module'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { capture } from './capture.mjs'

const require = createRequire(import.meta.url)
// 早期回放器会清空环境。没有指定缓存时，从临时 Playwright 包旁取配套程序。
if (process.platform === 'darwin' && process.env.MEC_NETWORK_DISABLED === '1') {
  process.env.PLAYWRIGHT_BROWSERS_PATH ??= '0'
}
const { chromium } = require(process.env.PLAYWRIGHT_CORE ?? 'playwright-core')

const THEMES = { light: 'supamec-ligne-claire', dark: 'supamec-dakar-night' }

export function launchBrowser(args, env = process.env) {
  // 即使设置了 --use-mock-keychain，Edge 在空主目录中也会查找登录钥匙串。
  const isolated = process.platform === 'darwin' && (env.MEC_NETWORK_DISABLED === '1' || env.HOME !== process.env.HOME)
  return chromium.launch({ channel: isolated ? undefined : 'msedge', headless: true, args, env })
}

export async function openTab({ url, lang = 'zh', theme = 'light', width = 1440, height = 960 }) {
  const browser = await launchBrowser(['--hide-scrollbars', '--font-render-hinting=none', '--disable-gpu', '--force-color-profile=srgb', '--disable-partial-raster'])
  const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 1, locale: lang === 'en' ? 'en-US' : 'zh-CN', timezoneId: 'Asia/Shanghai' })
  await context.addInitScript(([lang, colorTheme]) => {
    // Sandboxed frames (pack surfaces) have no storage; seed only the app's own origin.
    try { sessionStorage.getItem('edge-seeded') } catch { return }
    if (sessionStorage.getItem('edge-seeded')) return
    sessionStorage.setItem('edge-seeded', '1')
    localStorage.setItem('supamec.workbench.locale.v1', lang)
    localStorage.setItem('supamec.workbench.themeSettings.v1', JSON.stringify({
      colorTheme, autoDetectColorScheme: false, preferredLightColorTheme: 'supamec-ligne-claire', preferredDarkColorTheme: 'supamec-dakar-night',
    }))
  }, [lang, THEMES[theme]])
  const page = await context.newPage()
  const errors = []
  page.on('console', msg => { if (msg.type() === 'error') errors.push({ kind: 'console', text: msg.text(), at: msg.location()?.url }) })
  page.on('pageerror', error => errors.push({ kind: 'pageerror', text: String(error?.stack ?? error) }))
  page.on('response', response => { if (response.status() >= 400) errors.push({ kind: 'http', status: response.status(), url: response.url() }) })
  await page.goto(url)
  const tab = {
    extension: 'png',
    playwright: page,
    // The dock shows its hover card 450 ms after a pointer enters and hides it 150 ms after it leaves.
    ax: {
      async move([x, y]) {
        await page.mouse.move(x, y)
        await page.waitForTimeout(700)
      },
    },
    screenshot: () => page.screenshot({ type: 'png' }),
    size: [width, height],
  }
  return { browser, context, page, tab, errors }
}

/**
 * What a reader would call broken on the current page: visible text still in Chinese while the UI is in English
 * (data from Core, such as names and messages, is listed too, so the reader decides), and text cut off without an
 * ellipsis or spilling out of its box.
 */
export function inspectPage(page) {
  return page.evaluate(() => {
    const visible = el => { const r = el.getBoundingClientRect(); const s = getComputedStyle(el); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth }
    const where = el => { const parts = []; for (let e = el; e && e !== document.body && parts.length < 4; e = e.parentElement) parts.unshift(e.tagName.toLowerCase() + (e.id ? '#' + e.id : '') + (e.classList.length ? '.' + [...e.classList].slice(0, 2).join('.') : '')); return parts.join(' > ') }
    const cjk = []
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const text = n.textContent.trim()
      if (!/[\u3400-\u9fff]/u.test(text) || !n.parentElement || !visible(n.parentElement)) continue
      cjk.push({ text: text.slice(0, 80), at: where(n.parentElement) })
    }
    for (const el of document.querySelectorAll('[placeholder],[title],[aria-label]')) {
      if (!visible(el)) continue
      for (const attr of ['placeholder', 'title', 'aria-label']) {
        const v = el.getAttribute(attr)
        if (v && /[\u3400-\u9fff]/u.test(v)) cjk.push({ text: attr + '=' + v.slice(0, 80), at: where(el) })
      }
    }
    const clipped = []
    for (const el of document.querySelectorAll('body *')) {
      if (!visible(el) || !el.childNodes.length || ![...el.childNodes].some(c => c.nodeType === 3 && c.textContent.trim())) continue
      const s = getComputedStyle(el)
      const over = el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 2
      if (!over) continue
      const hides = /hidden|clip/.test(s.overflowX + s.overflowY)
      if (hides && s.textOverflow === 'ellipsis' && el.scrollHeight <= el.clientHeight + 2) continue
      if (!hides && s.overflowX === 'visible' && el.scrollWidth <= el.clientWidth + 1) continue
      if (/auto|scroll/.test(s.overflowX + s.overflowY)) continue
      clipped.push({ text: el.textContent.trim().slice(0, 60), at: where(el), box: [el.clientWidth, el.scrollWidth, el.clientHeight, el.scrollHeight], hides })
    }
    // WCAG contrast of each text run against the nearest opaque background (gradients and images are skipped).
    const rgb = c => { const m = c.match(/rgba?\(([^)]+)\)/); if (!m) return null; const [r, g, b, a = 1] = m[1].split(/[ ,/]+/).filter(Boolean).map(Number); return { r, g, b, a } }
    const lum = ({ r, g, b }) => [r, g, b].map(v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4 }).reduce((s, v, i) => s + v * [0.2126, 0.7152, 0.0722][i], 0)
    const backdrop = el => { for (let e = el; e; e = e.parentElement) { const s = getComputedStyle(e); if (s.backgroundImage !== 'none') return null; const c = rgb(s.backgroundColor); if (c && c.a >= 0.9) return c } return { r: 255, g: 255, b: 255, a: 1 } }
    const lowContrast = []
    for (const el of document.querySelectorAll('body *')) {
      if (!visible(el) || ![...el.childNodes].some(c => c.nodeType === 3 && c.textContent.trim())) continue
      const s = getComputedStyle(el)
      const fg = rgb(s.color), bg = backdrop(el)
      if (!fg || !bg || fg.a < 0.5 || Number(s.opacity) < 0.5) continue
      const [hi, lo] = [lum(fg), lum(bg)].sort((x, y) => y - x)
      const ratio = (hi + 0.05) / (lo + 0.05)
      const large = parseFloat(s.fontSize) >= 18 || (parseFloat(s.fontSize) >= 14 && Number(s.fontWeight) >= 700)
      if (ratio < (large ? 3 : 4.5)) lowContrast.push({ text: el.textContent.trim().slice(0, 40), at: where(el), ratio: Math.round(ratio * 100) / 100 })
    }
    return { cjk, clipped, lowContrast }
  })
}

/** Two identical consecutive frames, so a capture never lands mid-transition. */
export function stable(tab) {
  return {
    ...tab,
    async screenshot() {
      let last = await tab.screenshot()
      for (let i = 0; i < 6; i++) {
        await tab.playwright.waitForTimeout(450)
        const next = await tab.screenshot()
        if (Buffer.from(last).equals(next)) return next
        last = next
      }
      throw Error('Unstable frames')
    },
  }
}

if (import.meta.url === 'file://' + process.argv[1]) {
  const [url, out] = process.argv.slice(2).filter(a => !a.startsWith('--'))
  const flag = name => process.argv.find(a => a.startsWith('--' + name + '='))?.split('=')[1]
  const [width, height] = (flag('size') ?? '1440x960').split('x').map(Number)
  const only = flag('pages')?.split(',')
  const { browser, page, tab, errors } = await openTab({ url, lang: flag('lang') ?? 'zh', theme: flag('theme') ?? 'light', width, height })
  if (process.argv.includes('--audit')) tab.inspect = () => inspectPage(page)
  try {
    const names = await capture(stable(tab), out, { only })
    process.stdout.write(names.join('\n') + '\n')
  } finally {
    writeFileSync(join(out, 'errors.json'), JSON.stringify(errors, null, 2))
    await browser.close()
  }
}
