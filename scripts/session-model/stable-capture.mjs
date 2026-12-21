import { capture } from './capture.mjs'

export async function stableCapture(tab, folder) {
  const dimensions = await tab.playwright.evaluate(() => [document.documentElement.clientWidth, document.documentElement.clientHeight])
  if (dimensions.join() !== '1440,960') throw Error('Expected 1440 × 960, got ' + dimensions)
  return capture({
    ax: tab.ax, playwright: tab.playwright,
    async screenshot() {
      let last = await tab.screenshot({})
      for (let i = 0; i < 5; i++) {
        await tab.playwright.waitForTimeout(550)
        const next = await tab.screenshot({})
        if (Buffer.from(last).equals(next)) return next
        last = next
      }
      throw Error('Unstable frames')
    },
  }, folder)
}
