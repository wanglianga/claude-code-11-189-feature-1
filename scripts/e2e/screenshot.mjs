// 界面截图（人工复核用）：竖屏读稿/未到齐、横屏到期读音、以及续听定位的界面。
import { chromium } from 'playwright'
import { spawn } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const ROOT = join(here, '..', '..')
const srv = spawn(process.execPath, [join(ROOT, 'server', 'throttle-server.mjs')], {
  cwd: ROOT,
  env: { ...process.env, PORT: '8765' },
  stdio: 'ignore',
})
await new Promise((r) => setTimeout(r, 800))
try {
  const browser = await chromium.launch({ headless: true })
  // 竖屏首屏：正文已可读，读音未到齐
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
  await page.goto('http://127.0.0.1:8765/')
  await page.waitForSelector('[data-testid="sheet"]')
  await page.screenshot({ path: join(here, 'results', 'portrait-body.png'), fullPage: true })

  await page.check('#read-ack')
  await page.click('[data-testid="play-R2"]')
  await page.waitForFunction(() => window.__audition.getSnapshot().playbackAnchor?.segment === 2, null, { timeout: 8000 })
  // 竖→横，展开注音，等到齐
  await page.setViewportSize({ width: 844, height: 390 })
  await page.waitForTimeout(220)
  await page.click('[data-testid="toggle-guide"]')
  await page.waitForFunction(() => document.querySelector('[data-testid="guide-slot-1"]').dataset.arrived === 'yes', null, { timeout: 5000 })
  await page.waitForTimeout(200)
  await page.screenshot({ path: join(here, 'results', 'landscape-guide.png'), fullPage: true })

  // 停止并续听：保留第二段编号与偏移
  await page.setViewportSize({ width: 390, height: 844 })
  await page.waitForTimeout(220)
  await page.click('[data-testid="stop"]')
  await page.waitForTimeout(150)
  await page.screenshot({ path: join(here, 'results', 'stopped-resume.png'), fullPage: true })
  await browser.close()
  console.log('截图已写出到 scripts/e2e/results/')
} finally {
  srv.kill()
}
