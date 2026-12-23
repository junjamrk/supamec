// 在真正启动前核对选项，避免失败用例本身触发 macOS 钥匙串弹窗。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { basename } from 'node:path'
import { openTab } from '../session-model/edge.mjs'

assert.equal(process.env.MEC_NETWORK_DISABLED, '1')
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_CORE ?? 'playwright-core')
const launch = chromium.launch.bind(chromium)
chromium.launch = async options => {
  assert.equal(options.headless, true)
  if (process.platform === 'darwin') {
    assert.equal(options.channel, undefined, '临时主目录不可启动个人浏览器')
    assert.equal(options.executablePath, undefined, '仅使用配套的无界面浏览器')
  }
  return launch(options)
}
const { browser, page, errors } = await openTab({ url: 'about:blank' })
try {
  if (process.platform === 'darwin') {
    const session = await browser.newBrowserCDPSession()
    const { processInfo } = await session.send('SystemInfo.getProcessInfo')
    const pid = processInfo.find(entry => entry.type === 'browser')?.id
    assert.ok(Number.isInteger(pid) && pid > 0)
    const name = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'comm='], { encoding: 'utf8' }).trim()
    const executable = basename(name)
    assert.match(executable, /^(chrome-headless-shell|headless_shell)$/i)
    console.log('验收进程', executable, pid)
  }
  await page.setContent('<p>本地浏览器检查</p>')
  assert.equal(await page.locator('p').innerText(), '本地浏览器检查')
  assert.deepEqual(errors, [])
  console.log('隔离页面通过', browser.version())
} finally {
  await browser.close()
}
