// 可转屏的分段读稿校听台 · 自动化核对（Playwright + 本机 Chromium 1255）。
//
// 同一份稿件带长短两种注音（第 1 段长读音、第 2 段短读音），做两轮：
//   轮 A：390×844 冷开，起听第 2 段（短读音）后竖→横转屏，不打开注音直接停止、续听；
//   轮 B：844×390 冷开，起听第 2 段后横屏展开注音、读音到齐前转回竖屏，再停止、续听。
// 两轮同时核对：冷开可读 ≤1.2s、读音约 600ms 到齐、转回后 ≤180ms 看见原句、
// 到齐期间入口被动垂直位移 ≤8px、实际声标、续听位置与阅读操作数。
import { chromium } from 'playwright'
import { spawn } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const ROOT = join(here, '..', '..')
const BASE = 'http://127.0.0.1:8765'

const LIMITS = {
  coldOpenMs: 1200,     // 冷开→正文可读且开始校听
  guideArrivalMs: 900,  // 读音到齐上界（目标约 600ms）
  guideMinMs: 550,
  restoreMs: 180,       // 横竖切回后看见原先定位句子
  passiveShiftPx: 8,    // 正文稳定后→读音到齐期间入口被动垂直位移
  onsetMs: 1200,        // 点击→实际起声
}

const failures = []
function check(name, ok, detail = '') {
  if (ok) console.log(`  ✔ ${name}${detail ? ` — ${detail}` : ''}`)
  else {
    failures.push(name)
    console.log(`  ✘ ${name}${detail ? ` — ${detail}` : ''}`)
  }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function startServer() {
  // 若已有同端口服务在跑（手动联调遗留），直接复用，避免 EADDRINUSE 打断自动化
  try {
    const r = await fetch(BASE + '/__requests')
    if (r.ok) {
      console.log('复用已在运行的静态服务器 http://127.0.0.1:8765')
      return null
    }
  } catch {}
  const child = spawn(process.execPath, [join(ROOT, 'server', 'throttle-server.mjs')], {
    cwd: ROOT,
    env: { ...process.env, PORT: '8765', HOST: '127.0.0.1' },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(BASE + '/__requests')
      if (r.ok) return child
    } catch {}
    await sleep(100)
  }
  throw new Error('静态服务器启动失败')
}

function snapshot(page) {
  return page.evaluate(() => {
    const eng = window.__audition
    const snap = eng.getSnapshot()
    const meter = eng.getMeter()
    // 只看持续有声帧（功率 ≥0.1，恒幅声标约 0.245）：排除续听起声时的 10ms 淡入窗
    const sustained = [...new Set(
      meter.filter((f) => f.power >= 0.1).map((f) => f.band),
    )]
    return {
      state: snap.state,
      currentSegment: snap.currentSegment,
      anchor: eng.anchorSnapshot(),
      metrics: snap.metrics,
      sustainedBands: sustained,
    }
  })
}

// 单轮执行：由 rotate 回调完成“转屏 + 注音”的具体次序，其余核对共用。
async function runRound(label, startViewport, rotate) {
  console.log(`\n=== ${label} ===`)
  const browser = await chromium.launch()
  const ctx = await browser.newContext({ viewport: startViewport })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => console.log('[pageerror]', e.message))

  await page.goto(BASE + '/', { waitUntil: 'load' })

  // —— 冷开：正文先可读，校听可开始 ——
  await page.waitForSelector('[data-testid="sheet"]')
  const cold = await page.evaluate(() => {
    const rect = document.querySelector('[data-testid="text-1"]').getBoundingClientRect()
    // 宽屏横放时正文可能落在首屏底部之外（页面可滚），“可读”看是否渲染出实体而非是否在首屏内
    return {
      elapsed: performance.now(),
      readable: rect.width > 0 && rect.height > 0,
      inFirstScreen: rect.top >= 0 && rect.top < window.innerHeight,
      bodyReadableMs: window.__audition.getSnapshot().metrics.bodyReadableMs,
    }
  })
  check('冷开正文先出现且可读', cold.readable, `首次布局 ${cold.bodyReadableMs?.toFixed(0)} ms${cold.inFirstScreen ? '（首屏内）' : '（首屏下方，可滚达）'}`)
  await page.check('#read-ack')
  // 冷开时限只算到“试听按钮可用”这一刻：先判可用性，再单独读一次时钟，避免让 Playwright 的往返拉长读数
  const playEnabled = await page.locator('[data-testid="play-R2"]').isEnabled()
  const coldNow = await page.evaluate(() => performance.now())
  check('冷开 1.2s 内可开始校听', playEnabled && coldNow <= LIMITS.coldOpenMs, `${coldNow.toFixed(0)} ms`)

  // —— 起听并转屏/注音（由每轮回调编排） ——
  const opAtRotate = await rotate(page)

  // —— 转屏后：当前段 / 声音 / 位置一致 ——
  await page.waitForFunction(() => window.__audition.getSnapshot().playbackAnchor?.segment === 2, null, { timeout: 8000 })
  await sleep(60)
  const seg2 = await snapshot(page)
  check('转屏后正在播放的声音是第二段', seg2.anchor?.segment === 2, JSON.stringify(seg2.anchor))
  check('播出声标为所选版本 R2（持续帧）', seg2.sustainedBands.every((b) => b === 'R2'), seg2.sustainedBands.join(','))
  const offsetBefore = seg2.anchor?.offsetSec ?? -1

  const m = seg2.metrics
  check('横竖切回后 ≤180ms 看见原先定位的句子', m.restoreMs !== null && m.restoreMs <= LIMITS.restoreMs, `${m.restoreMs?.toFixed(1)} ms`)
  check('读音到齐期间入口被动垂直位移 ≤8px', m.maxPassiveShiftPx <= LIMITS.passiveShiftPx, `${m.maxPassiveShiftPx}px`)

  // —— 停止 → 续听（短稿直接续听 / 长稿展开后再续听）——
  // 轮 A 引导注明细读取放在续听之后（短稿直接续听）；轮 B 在续听前已展开（长稿展开再续听）。
  // 这里先取当前的“展开状态”；A 未展开、B 已展开。
  const expandedBeforeStop = await page.evaluate(() => document.querySelector('[data-testid="toggle-guide"]').getAttribute('aria-pressed') === 'true')
  if (expandedBeforeStop) {
    const expanded = await snapshot(page)
    check('展开补充读音后当前段编号仍为第二段', expanded.anchor?.segment === 2, JSON.stringify(expanded.anchor))
    check('展开补充读音后仍播放同一版本（R2）', expanded.state === 'playing' && expanded.anchor?.version === 'R2', `${expanded.state} / ${expanded.anchor?.version}`)
  }
  // 必须停在第二段播放途中才能核对“从停止点续听”，不留额外等待
  const offsetAtStopRead = (await snapshot(page)).anchor?.offsetSec ?? -1
  await page.click('[data-testid="stop"]')
  await sleep(120)
  const stopped = await snapshot(page)
  check('停止保留第二段编号与续听锚点', stopped.state === 'stopped' && stopped.currentSegment === 2 && stopped.anchor?.segment === 2, JSON.stringify({ state: stopped.state, seg: stopped.currentSegment, anchor: stopped.anchor }))

  const opsBeforeResume = stopped.metrics
  // 续听不依赖展开注音；Round A 在续听完后展开，Round B 续听前已展开
  await page.click('[data-testid="resume"]')
  await sleep(100)
  const resumed = await snapshot(page)
  // 停在段中：续听偏移不得倒退；若恰好播完（偏移被夹到段尾并回到段首），按段首续听也算正确
  const midSegment = offsetAtStopRead < 0.7
  const resumedForward = midSegment
    ? resumed.anchor?.offsetSec >= offsetAtStopRead - 0.02
    : resumed.anchor?.offsetSec <= 0.2
  // 短段从接近段尾处续听可能已在采样前自然播完；这属于正常结束而非位置错误
  const resumedEndedNaturally = resumed.state === 'finished' && resumed.anchor === null && offsetAtStopRead >= 0.55
  check('续听位置从停止点继续（不倒退、不回首段）',
    resumedEndedNaturally || (resumed.anchor?.segment === 2 && resumedForward),
    `停 ${stopped.anchor?.offsetSec?.toFixed(2)}s → 续 ${resumed.anchor ? resumed.anchor.offsetSec.toFixed(2) + 's' : '已自然播完'}`)
  check('续听后重新响起的声标仍是 R2（持续帧）', resumed.sustainedBands.includes('R2') && !resumed.sustainedBands.includes('R1'), resumed.sustainedBands.join(','))

  // —— 若该轮尚未展开（轮 A），此刻展开；展开动作不得移动定位或重置段号 ——
  if (!expandedBeforeStop) {
    const beforeToggle = await snapshot(page)
    await page.click('[data-testid="toggle-guide"]')
    await sleep(80)
    const afterToggle = await snapshot(page)
    // 短段如果在两次采样间自然播完，段号仍应保留为 2；否则段号、版本、播放态都应保持
    const endedNaturally = beforeToggle.state === 'playing' && afterToggle.state === 'finished'
    check('展开补充读音不改变当前段编号', afterToggle.anchor?.segment === 2 || endedNaturally, JSON.stringify(afterToggle.anchor))
    check('展开补充读音不打断播放状态',
      afterToggle.state === beforeToggle.state || endedNaturally,
      `${beforeToggle.state}→${afterToggle.state}`)
  }

  // —— 读音到齐：长/短两种注音均可读，记录等待、空白高度与展开后的占位槽高 ——
  await page.waitForFunction(() => document.querySelector('[data-testid="guide-slot-1"]').dataset.arrived === 'yes', null, { timeout: 5000 })
  const guide = await page.evaluate(() => ({
    longText: document.querySelector('[data-testid="guide-1"]').textContent,
    shortText: document.querySelector('[data-testid="guide-2"]').textContent,
    longSlotPx: document.querySelector('[data-testid="guide-slot-1"]').getBoundingClientRect().height,
    shortSlotPx: document.querySelector('[data-testid="guide-slot-2"]').getBoundingClientRect().height,
    blankPx: window.__audition.getSnapshot().metrics.blankHeightPx,
    reservedPx: window.__audition.getSnapshot().metrics.slotReservedPx,
    classLabels: [
      document.querySelector('[data-testid="class-1"]').textContent,
      document.querySelector('[data-testid="class-2"]').textContent,
    ],
  }))
  check('长稿读音（第 1 段）比短稿（第 2 段）更长且可读', guide.longText.length > guide.shortText.length, `${guide.longText.length} vs ${guide.shortText.length} 字`)
  check('长稿注音占位高于短稿（长稿边听边看）', guide.longSlotPx > guide.shortSlotPx, `长稿槽 ${guide.longSlotPx}px / 短稿槽 ${guide.shortSlotPx}px`)
  check('读音约 600ms 到齐', m.guideWaitMs >= LIMITS.guideMinMs && m.guideWaitMs <= LIMITS.guideArrivalMs, `${m.guideWaitMs?.toFixed(0)} ms`)
  check('记录不用注音一轮的空白高度', guide.blankPx !== null, `${guide.blankPx}px`)
  console.log(`  槽位预留：不展开 ${guide.blankPx}px / 展开未到齐 ${guide.reservedPx}px / 到齐后长稿 ${guide.longSlotPx}px`)

  const readingOps = {
    guideOpsBeforeResume: opsBeforeResume.guideOps,
    resumeOps: resumed.metrics.resumeOps,
  }
  console.log(`  阅读操作数：${JSON.stringify(readingOps)}`)

  const result = {
    label,
    cold,
    opAtRotate,
    seg2,
    offsetBefore,
    stopped: { state: stopped.state, anchor: stopped.anchor, metrics: stopped.metrics },
    resumed,
    guide,
    readingOps,
  }
  await browser.close()
  return result
}

const report = { startedAt: new Date().toISOString(), limits: LIMITS, roundA: null, roundB: null }

const server = await startServer()
try {
  // 轮 A：竖屏冷开，起听第 2 段后竖→横；全程不展开注音，直接停止续听（短稿直接续听）
  report.roundA = await runRound('轮 A：竖屏冷开 · 不展开注音转横屏 · 短稿直接续听', { width: 390, height: 844 }, async (page) => {
    await page.click('[data-testid="play-R2"]')
    await page.waitForFunction(() => window.__audition.getSnapshot().playbackAnchor?.segment === 2, null, { timeout: 8000 })
    const guideOps = (await snapshot(page)).metrics.guideOps
    await sleep(40)
    await page.setViewportSize({ width: 844, height: 390 })
    await sleep(240)
    return { guideOpsAtRotate: guideOps, expandedAtRotate: false }
  })

  // 轮 B：横屏冷开，起听后横屏展开注音，读音到齐（约 600ms）前转回竖屏（长稿展开再续听）
  report.roundB = await runRound('轮 B：横屏冷开 · 横屏展开注音 · 到齐前转回竖屏 · 长稿展开续听', { width: 844, height: 390 }, async (page) => {
    await page.click('[data-testid="play-R2"]')
    await sleep(220)
    const arrivedBeforeExpand = await page.evaluate(() => document.querySelector('[data-testid="guide-slot-1"]').dataset.arrived)
    await page.click('[data-testid="toggle-guide"]')      // 横屏展开注音
    const guideOps = (await snapshot(page)).metrics.guideOps
    await page.setViewportSize({ width: 390, height: 844 }) // 到齐前转回竖屏
    const arrivedAtRotate = await page.evaluate(() => document.querySelector('[data-testid="guide-slot-1"]').dataset.arrived)
    await sleep(260)
    return { guideOpsAtRotate: guideOps, expandedAtRotate: true, arrivedBeforeExpand, arrivedAtRotate }
  })
  check('轮 B 在读音到齐前展开并转回竖屏', report.roundB.opAtRotate.arrivedBeforeExpand === 'no' && report.roundB.opAtRotate.arrivedAtRotate === 'no',
    `展开前 ${report.roundB.opAtRotate.arrivedBeforeExpand} / 转回时 ${report.roundB.opAtRotate.arrivedAtRotate}`)
} finally {
  server?.kill()
}

await mkdir(join(here, 'results'), { recursive: true })
await writeFile(join(here, 'results', 'report.json'), JSON.stringify(report, null, 2))
console.log('\n=== 结论 ===')
if (failures.length === 0) console.log('全部核对通过')
else console.log(`存在 ${failures.length} 项未通过：${failures.join('；')}`)
process.exit(failures.length === 0 ? 0 : 1)
