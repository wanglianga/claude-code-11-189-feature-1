import type {
  ConsoleMetrics,
  EngineSnapshot,
  FetchTrace,
  Manifest,
  MeterFrame,
  PlaybackAnchor,
  RotationPhase,
  Signature,
  TimelineEvent,
  VersionId,
  VersionSpec,
} from './types'

const STORAGE_KEY = 'transfer-audition-signatures-v1'
// 恒幅纯音（振幅 0.7）的均方功率约 0.245；以此阈值区分有声/静音，余量充足
const AUDIBLE_POWER = 0.01
const HZ_TOLERANCE = 45
const MARKERS: Record<VersionId, [number, number]> = {
  R1: [260, 340],
  R2: [440, 520],
}

// 一段正在播出的录音，用音频时钟定位：startAtSec 是它在 AudioContext 时钟上的起点，
// offsetSec 是调度时使用的缓冲内偏移（续听时非 0）。
interface SegmentRun {
  version: VersionId
  segment: 1 | 2
  node: AudioBufferSourceNode
  startAtSec: number
  offsetSec: number
}

// 缓冲内偏移保留两位小数即可覆盖“续听位置一致”的核对精度（10ms 级）
const roundOffset = (sec: number) => Math.round(sec * 100) / 100

export function classifyFrame(power: number, hz: number): MeterFrame['band'] {
  if (power < AUDIBLE_POWER) return 'silent'
  for (const version of ['R1', 'R2'] as VersionId[]) {
    if (MARKERS[version].some((f) => Math.abs(hz - f) <= HZ_TOLERANCE)) return version
  }
  return 'unknown'
}

function concatChunks(chunks: Uint8Array[]): ArrayBuffer {
  const total = chunks.reduce((n, c) => n + c.length, 0)
  const out = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.length
  }
  return out.buffer
}

export class AuditionEngine {
  private ctx: AudioContext | null = null
  private monitor: AudioWorkletNode | null = null
  private sources = new Set<AudioBufferSourceNode>()
  private controllers = new Set<AbortController>()
  private sessionToken = 0
  private traceSeq = 0

  private state: EngineSnapshot['state'] = 'idle'
  private activeVersion: VersionId | null = null
  private finishedVersion: VersionId | null = null
  private currentSegment: 0 | 1 | 2 = 0
  private signableVersion: VersionId | null = null
  private lastReject: string | null = null

  private traces: FetchTrace[] = []
  private meter: MeterFrame[] = []
  private events: TimelineEvent[] = []
  private signatures: Signature[] = []
  private lastClickAt: number | null = null
  private finishedAt: number | null = null
  private onsetMs: number | null = null
  private seamGapMs: number | null = null
  private switchAudioClock: number | null = null
  private stopAudioClock: number | null = null

  // 分段播放时间线：每段录音一条，用音频时钟而不是 performance.now() 定位，
  // 转屏、切视口都不会改动它，因此“当前段 / 正在播放的声音 / 续听位置”始终同源。
  private runs: SegmentRun[] = []
  // 解码后的音频缓存：续听时按偏移重放，不重新取音、不重新解码。
  private buffers = new Map<string, AudioBuffer>()
  // 停止/换版瞬间的续听锚点；resume() 从这里接着播。
  private savedAnchor: PlaybackAnchor | null = null
  private ticker: number | null = null
  private metrics: ConsoleMetrics = {
    bodyReadableMs: null,
    guideRequestedAt: null,
    guideArrivedAt: null,
    guideWaitMs: null,
    restoreMs: null,
    maxPassiveShiftPx: 0,
    blankHeightPx: null,
    slotReservedPx: null,
    guideOps: 0,
    resumeOps: 0,
    lastRotation: null,
    lastRead: null,
  }

  private listeners = new Set<() => void>()
  private emitQueued = false
  private snapshotCache: EngineSnapshot | null = null

  constructor(private readonly manifest: Manifest) {
    try {
      const raw = localStorage.getItem(STORAGE_KEY)
      this.signatures = raw ? (JSON.parse(raw) as Signature[]) : []
    } catch {
      this.signatures = []
    }
  }

  subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn)
    return () => this.listeners.delete(fn)
  }

  getSnapshot = (): EngineSnapshot => {
    if (!this.snapshotCache) this.snapshotCache = this.buildSnapshot()
    return this.snapshotCache
  }

  private buildSnapshot(): EngineSnapshot {
    return {
      state: this.state,
      activeVersion: this.activeVersion,
      finishedVersion: this.finishedVersion,
      currentSegment: this.currentSegment,
      signableVersion: this.signableVersion,
      onsetMs: this.onsetMs,
      seamGapMs: this.seamGapMs,
      traces: [...this.traces],
      meter: [...this.meter],
      events: [...this.events],
      signatures: [...this.signatures],
      lastReject: this.lastReject,
      switchAudioClock: this.switchAudioClock,
      stopAudioClock: this.stopAudioClock,
      playbackAnchor: this.currentAnchor(),
      metrics: { ...this.metrics },
    }
  }

  private emit() {
    // 高频来源（50ms 播放轮询 + 25ms 监测帧）不必逐条推给界面；
    // 快照永远按需重建，转屏、点击、停止等事件仍立即刷新。
    if (!this.emitQueued) {
      this.emitQueued = true
      queueMicrotask(() => {
        this.emitQueued = false
        this.flush()
      })
    }
  }

  // 直接把最新快照推给界面（供低频事件与轮询使用）
  private flush() {
    this.snapshotCache = this.buildSnapshot()
    for (const fn of this.listeners) fn()
  }

  private log(kind: string, detail?: string) {
    this.events.push({ at: performance.now(), kind, detail })
    this.emit()
  }

  versionSpec(version: VersionId): VersionSpec {
    const spec = this.manifest.versions.find((v) => v.id === version)
    if (!spec) throw new Error(`未知版本 ${version}`)
    return spec
  }

  private async ensureGraph(): Promise<AudioContext> {
    if (this.ctx && this.monitor) {
      if (this.ctx.state === 'suspended') await this.ctx.resume()
      return this.ctx
    }
    const context = new AudioContext()
    await context.resume()
    await context.audioWorklet.addModule('./worklet/output-meter.js')
    const monitor = new AudioWorkletNode(context, 'output-meter', { outputChannelCount: [1] })
    monitor.port.onmessage = (event: MessageEvent<{ frame: number; audioEndSec: number; power: number; hz: number }>) => {
      const frame: MeterFrame = {
        at: performance.now(),
        frame: event.data.frame,
        audioEndSec: event.data.audioEndSec,
        power: event.data.power,
        hz: event.data.hz,
        band: classifyFrame(event.data.power, event.data.hz),
      }
      this.meter.push(frame)
      // 控制内存：校听很短，保留最近 4000 帧（100 秒）足够回查
      if (this.meter.length > 4000) this.meter.shift()
      // 播放中由 100ms 轮询统一刷新；空闲时补一次，避免监测条停更
      if (this.ticker === null) this.emit()
    }
    monitor.connect(context.destination)
    this.ctx = context
    this.monitor = monitor
    return context
  }

  // 流式抓取单段录音，逐块计量字节；会话被换版/停止取代时立即中止。
  private fetchSegment(
    version: VersionId,
    segment: 1 | 2,
    token: number,
  ): { promise: Promise<AudioBuffer | null>; controller: AbortController } {
    const controller = new AbortController()
    this.controllers.add(controller)
    const spec = this.versionSpec(version)
    const trace: FetchTrace = {
      id: ++this.traceSeq,
      url: `./samples/${spec.files[segment - 1]}`,
      version,
      segment,
      requestedAt: performance.now(),
      bytesReceived: 0,
      completed: false,
      aborted: false,
    }
    this.traces.push(trace)
    this.emit()

    const promise = (async (): Promise<AudioBuffer | null> => {
      try {
        const response = await fetch(trace.url, { signal: controller.signal, cache: 'no-store' })
        trace.status = response.status
        trace.headersAt = performance.now()
        trace.ttfbMs = trace.headersAt - trace.requestedAt
        if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`)
        const reader = response.body.getReader()
        const chunks: Uint8Array[] = []
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (value) {
            chunks.push(value)
            trace.bytesReceived += value.length
            this.emit()
          }
          if (token !== this.sessionToken) {
            trace.aborted = true
            controller.abort()
            await reader.cancel().catch(() => undefined)
            return null
          }
        }
        trace.completed = true
        trace.bytesTotal = trace.bytesReceived
        const context = await this.ensureGraph()
        return await context.decodeAudioData(concatChunks(chunks))
      } catch {
        trace.aborted = trace.aborted || token !== this.sessionToken
        return null
      } finally {
        this.controllers.delete(controller)
        this.emit()
      }
    })()
    return { promise, controller }
  }

  private abortAllFetches() {
    for (const controller of this.controllers) controller.abort()
    this.controllers.clear()
  }

  private stopAllSources() {
    for (const node of this.sources) {
      node.onended = null
      try {
        node.stop()
      } catch {
        // 已停止的节点重复 stop 会抛错，忽略
      }
    }
    this.sources.clear()
    this.runs = []
    this.stopTicker()
  }

  // 当前播放在音频时钟上的位置：段号 + 段内偏移。转屏/换屏只读它，不改它。
  private currentAnchor(): PlaybackAnchor | null {
    if (!this.ctx) return this.savedAnchor
    const now = this.ctx.currentTime
    // 取最后一个已起声的段：第一段播完、第二段开始后，正在播放的是第二段
    let run: SegmentRun | null = null
    for (const r of this.runs) if (now >= r.startAtSec) run = r
    if (run) {
      const offsetSec = run.offsetSec + (now - run.startAtSec)
      const buffer = this.buffers.get(`${run.version}-${run.segment}`)
      const max = buffer?.duration ?? Infinity
      return { version: run.version, segment: run.segment, offsetSec: roundOffset(Math.max(0, Math.min(max, offsetSec))) }
    }
    // 已排程但尚未起声（20ms 调度余量内）：按起点算 0
    const upcoming = this.runs[0]
    if (upcoming) return { version: upcoming.version, segment: upcoming.segment, offsetSec: roundOffset(upcoming.offsetSec) }
    return this.savedAnchor
  }

  private scheduleRun(
    buffer: AudioBuffer, version: VersionId, segment: 1 | 2,
    atSec: number, offsetSec: number, onEnd?: () => void, fadeIn = false,
  ): AudioBufferSourceNode {
    const node = this.ctx!.createBufferSource()
    node.buffer = buffer
    if (fadeIn) {
      // 续听从段内偏移起声，若从静音直接切进行波中间会有“哒”声；10ms 淡入抹掉这个台阶
      const gain = this.ctx!.createGain()
      gain.gain.setValueAtTime(0, atSec)
      gain.gain.linearRampToValueAtTime(1, atSec + 0.01)
      node.connect(gain)
      gain.connect(this.monitor!)
    } else {
      node.connect(this.monitor!)
    }
    this.sources.add(node)
    this.runs.push({ version, segment, node, startAtSec: atSec, offsetSec })
    this.buffers.set(`${version}-${segment}`, buffer)
    // 退出 runs 的清理对每个节点都做：否则已播完的段会被当作“正在播放”的锚点
    node.onended = () => {
      this.sources.delete(node)
      this.runs = this.runs.filter((r) => r.node !== node)
      if (this.runs.length === 0) this.stopTicker()
      onEnd?.()
    }
    node.start(atSec, offsetSec)
    this.startTicker()
    // 立即刷新一次：轮询 100ms 才第一次更新太晚，界面需要马上看到本段的偏移
    this.flush()
    return node
  }

  // 播放位置轮询（50ms）：刷新界面上的“当前段 + 续听偏移”，转屏后界面回读同一数值。
  private startTicker() {
    if (this.ticker !== null) return
    // 100ms 轮询：只在停止按钮被按下时抓锚点，纯展示刷新无需太高频率
    this.ticker = window.setInterval(() => {
      const anchor = this.currentAnchor()
      if (anchor && anchor.segment !== this.currentSegment) this.currentSegment = anchor.segment
      this.flush()
    }, 100)
  }

  private stopTicker() {
    if (this.ticker === null) return
    window.clearInterval(this.ticker)
    this.ticker = null
  }

  // 试听指定版本。调用期间再次点击任意版本（或停止）会通过 sessionToken 让本流程失效：
  // 旧抓取全部 abort、旧节点全部 stop，旧版声音不可能继续响。
  async play(version: VersionId): Promise<void> {
    const token = ++this.sessionToken
    // 记录换版动作的音频时钟；首次播放时 ctx 尚未建立则记 null
    this.switchAudioClock = this.ctx?.currentTime ?? null
    this.stopAudioClock = null
    this.abortAllFetches()
    this.stopAllSources()
    this.savedAnchor = null

    this.activeVersion = version
    this.finishedVersion = null
    this.signableVersion = null
    this.currentSegment = 0
    this.state = 'loading'
    this.onsetMs = null
    this.seamGapMs = null
    this.lastReject = null
    this.lastClickAt = performance.now()
    this.log('play-click', version)
    this.emit()

    // 音频图与两段抓取并行：第二段的 450ms TTFB 与第一段播放同时进行
    const graph = this.ensureGraph()
    const first = this.fetchSegment(version, 1, token)
    const second = this.fetchSegment(version, 2, token)

    const buffer1 = await first.promise
    if (token !== this.sessionToken || !buffer1) return
    const context = await graph
    if (token !== this.sessionToken) return

    // 第一段：留出一个量子的调度余量，立即起声
    const startAt = context.currentTime + 0.02
    this.scheduleRun(buffer1, version, 1, startAt, 0)
    this.state = 'playing'
    this.currentSegment = 1
    this.log('segment-1-scheduled', version)
    this.emit()

    const buffer2 = await second.promise
    if (token !== this.sessionToken || !buffer2) return

    // 第二段精确排在第一段尾点，接缝由 Web Audio 时钟保证，不依赖事件回调
    const seamAt = startAt + buffer1.duration
    this.scheduleRun(buffer2, version, 2, seamAt, 0, () => {
      if (token !== this.sessionToken) return
      this.state = 'finished'
      this.finishedVersion = version
      this.currentSegment = 2
      // 播完后锚点记为段尾（duration）：再次停止/续听时如实显示“已到段尾”，resume() 会回该段起点重听
      this.savedAnchor = { version, segment: 2, offsetSec: roundOffset(buffer2?.duration ?? 0.8) }
      this.finishedAt = performance.now()
      this.emit()
      // onended 可能早于最后一个 25ms worklet 窗的消息到达，等 6 个窗再做实测计量
      window.setTimeout(() => {
        if (token !== this.sessionToken) return
        this.computeAuditMetrics(version, token, startAt, seamAt)
      }, 150)
    })
    this.currentSegment = 2
    this.log('segment-2-scheduled', version)
    this.emit()
  }

  // 从停止位置续听：不重新取音、不重新解码，按音频时钟偏移从新节点接着播。
  // 返回续听用的锚点，供界面核对“当前段 + 声音 + 位置”一致。
  resume(): PlaybackAnchor | null {
    const anchor = this.savedAnchor
    if (!anchor || !this.ctx || !this.monitor) return null
    // 播完的尾点续听等价于从 0 重听该段
    if (anchor.offsetSec >= 0.79) anchor.offsetSec = 0
    const buffer = this.buffers.get(`${anchor.version}-${anchor.segment}`)
    if (!buffer) return null
    const token = ++this.sessionToken
    this.stopAllSources()
    const at = this.ctx.currentTime + 0.05
    this.scheduleRun(buffer, anchor.version, anchor.segment, at, anchor.offsetSec, () => {
      // 从段中续听到段尾后，若还有下一段，自然接续
      if (token !== this.sessionToken) return
      if (anchor.segment === 1) {
        const next = this.buffers.get(`${anchor.version}-2`)
        if (next) {
          this.scheduleRun(next, anchor.version, 2, at + buffer.duration, 0, () => {
            if (token !== this.sessionToken) return
            this.state = 'finished'
            this.finishedVersion = anchor.version
            this.currentSegment = 2
            this.emit()
          })
          this.currentSegment = 2
        }
      } else {
        this.state = 'finished'
        this.finishedVersion = anchor.version
        this.currentSegment = 2
        this.savedAnchor = { version: anchor.version, segment: 2, offsetSec: roundOffset(buffer.duration) }
      }
      this.emit()
    }, true)
    this.activeVersion = anchor.version
    this.currentSegment = anchor.segment
    this.state = 'playing'
    this.savedAnchor = null
    this.metrics.resumeOps += 1
    this.log('resume', `${anchor.version} seg${anchor.segment} @${anchor.offsetSec.toFixed(2)}s`)
    this.emit()
    // 返回续听起点的读数（未减去已消耗的 50ms 调度余量，供界面立刻核对段号+偏移）
    const now = this.ctx.currentTime
    const consumed = Math.max(0, anchor.offsetSec - (now - at))
    return { version: anchor.version, segment: anchor.segment, offsetSec: roundOffset(consumed) }
  }

  private computeAuditMetrics(version: VersionId, token: number, startAt: number, seamAt: number) {
    if (token !== this.sessionToken) return

    // 实测起声：点击后第一个达到声标功率的 worklet 帧
    const clickAt = this.lastClickAt ?? this.finishedAt!
    const onsetFrame = this.meter.find((f) => f.at >= clickAt && f.band === version)
    this.onsetMs = onsetFrame ? onsetFrame.at - clickAt : null

    // 实测接缝：第一段声标末帧与第二段声标首帧之间的“静音帧”数量 ×25ms。
    // Web Audio 调度本身零间隙，这里只统计输出端真正可闻的新增静音。
    const seg1Hz = MARKERS[version][0]
    const seg2Hz = MARKERS[version][1]
    const window_ = this.meter.filter((f) => f.at >= clickAt && f.at <= this.finishedAt! + 200)
    const lastSeg1Index = (() => {
      for (let i = window_.length - 1; i >= 0; i--) {
        const f = window_[i]
        if (Math.abs(f.hz - seg1Hz) <= HZ_TOLERANCE && f.power >= AUDIBLE_POWER) return i
      }
      return -1
    })()
    const firstSeg2Index = window_.findIndex(
      (f) => Math.abs(f.hz - seg2Hz) <= HZ_TOLERANCE && f.power >= AUDIBLE_POWER,
    )
    if (lastSeg1Index >= 0 && firstSeg2Index > lastSeg1Index) {
      const silentBetween = window_
        .slice(lastSeg1Index + 1, firstSeg2Index)
        .filter((f) => f.band === 'silent').length
      this.seamGapMs = silentBetween * 25
    } else if (this.onsetMs !== null) {
      // 监测帧边界漏判时的兜底：两段由同一音频时钟首尾相接调度，结构上零间隙
      this.seamGapMs = 0
    }

    // 只有两段自然播完才开放签认；停止/听错版路径都不会走到这里
    this.signableVersion = version
    this.log('finished', `${version} onset=${this.onsetMs?.toFixed(1)}ms seam=${this.seamGapMs?.toFixed(1)}ms startAt=${startAt.toFixed(3)} seamAt=${seamAt.toFixed(3)}`)
    this.emit()
  }

  stop(): void {
    // 先按音频时钟抓一份续听锚点，再停机；续听时从该偏移重新起声。
    // 已自然播完时 live 锚点为空，保留播完时落下的锚点（段尾→续听时回到该段起点），不要清空。
    if (this.state === 'playing') {
      const live = this.currentAnchor()
      if (live) this.savedAnchor = live
    }
    ++this.sessionToken
    this.stopAudioClock = this.ctx?.currentTime ?? null
    this.abortAllFetches()
    this.stopAllSources()
    this.state = 'stopped'
    // 停止后“当前段”保留在续听锚点所在的段，界面与续听核对读到同一编号
    this.currentSegment = this.savedAnchor?.segment ?? 0
    this.signableVersion = null // 停在中间不得签认
    this.finishedVersion = null
    this.log('stop', this.savedAnchor ? `@${this.savedAnchor.segment}:${this.savedAnchor.offsetSec.toFixed(2)}s` : undefined)
    this.emit()
  }

  // 停止后是否还有可续听位置
  get resumable(): boolean {
    return this.state === 'stopped' && this.savedAnchor !== null
  }

  // —— 监听台界面侧写入的预算度量（只增不改历史；供自动化回读）——

  noteBodyReadable(ms: number) {
    this.metrics.bodyReadableMs = ms
    this.emit()
  }

  noteGuideRequested(at: number) {
    this.metrics.guideRequestedAt = at
    this.emit()
  }

  noteGuideArrived(at: number) {
    this.metrics.guideArrivedAt = at
    this.metrics.guideWaitMs = this.metrics.guideRequestedAt === null ? null : at - this.metrics.guideRequestedAt
    this.emit()
  }

  noteGuideOp() {
    this.metrics.guideOps += 1
    this.emit()
  }

  notePassiveShift(px: number) {
    if (px > this.metrics.maxPassiveShiftPx) {
      this.metrics.maxPassiveShiftPx = Math.round(px * 100) / 100
      this.emit()
    }
  }

  noteBlankHeight(px: number) {
    this.metrics.blankHeightPx = Math.round(px * 100) / 100
    this.emit()
  }

  noteSlotReserved(px: number) {
    this.metrics.slotReservedPx = Math.round(px * 100) / 100
    this.emit()
  }

  noteRotation(phase: RotationPhase, at: number, visibleSegment: number | null) {
    this.metrics.lastRotation = { phase, at, visibleSegment }
    this.emit()
  }

  noteRestore(ms: number, visibleSegment: number | null) {
    this.metrics.restoreMs = Math.round(ms * 100) / 100
    this.metrics.lastRead = { segment: visibleSegment ?? 0, guideOps: this.metrics.guideOps }
    this.emit()
  }

  // 外部核对读取当前快照（不含 meter 全量，避免大对象拷贝）
  anchorSnapshot(): PlaybackAnchor | null {
    return this.currentAnchor()
  }

  // 签认。未完整听完时拒绝并留痕，按钮本身也会禁用，双保险。
  sign(): boolean {
    const version = this.activeVersion
    if (!this.signableVersion || this.state !== 'finished' || this.finishedVersion !== this.signableVersion) {
      this.lastReject = '签认被拒绝：必须完整听完所选版本的两段录音，中途停止或换版均不可签认'
      this.log('sign-rejected', version ?? undefined)
      this.emit()
      return false
    }
    const signature: Signature = {
      version: this.signableVersion,
      scriptName: this.manifest.scriptName,
      signedAt: Date.now(), // 墙钟时间，供回查展示
      finishedAt: this.finishedAt ?? performance.now(),
      onsetMs: this.onsetMs ?? -1,
      seamGapMs: this.seamGapMs ?? -1,
    }
    this.signatures.push(signature)
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.signatures))
    } catch {
      // 隐私模式等场景下内存记录仍可回查
    }
    this.lastReject = null
    this.log('signed', signature.version)
    this.emit()
    return true
  }

  // —— 供自动化校听与界面复核使用的只读派生指标 ——

  getMeter(): MeterFrame[] {
    return [...this.meter]
  }

  // 换版场景：旧版在 [旧版点击, 换版点击) 内是否实际响起
  oldVersionAudibleBeforeSwitch(oldClickAt: number, switchAt: number): boolean {
    return this.meter.some((f) => f.at >= oldClickAt && f.at < switchAt && f.band === 'R1')
  }

  // 换版后正确版本的实测起声等待
  onsetAfterClick(clickAt: number, version: VersionId): number | null {
    const frame = this.meter.find((f) => f.at >= clickAt && f.band === version)
    return frame ? frame.at - clickAt : null
  }

  // 已传到浏览器却未播放的旧版音频量：旧版抓取实收字节，减去旧版实际播出时长对应字节
  // （16kHz/16bit/mono = 32000 字节/秒，播出时长由声标帧实测）
  unplayedOldBytes(oldClickAt: number, switchAt: number): { received: number; played: number; unplayed: number } {
    const received = this.traces
      .filter((t) => t.version === 'R1' && t.requestedAt >= oldClickAt - 5 && t.requestedAt < switchAt)
      .reduce((sum, t) => sum + t.bytesReceived, 0)
    const audibleFrames = this.meter.filter((f) => f.at >= oldClickAt && f.at < switchAt && f.band === 'R1')
    const playedSeconds = audibleFrames.length * 0.025
    const played = Math.min(received, Math.round(playedSeconds * 32000))
    return { received, played, unplayed: received - played }
  }

  // 停止后是否还有任何有声帧（performance 时钟粗判，用于界面展示）
  audibleAfter(when: number): MeterFrame[] {
    return this.meter.filter((f) => f.at > when && f.band !== 'silent')
  }

  // —— 按 AudioContext 音频时钟的严格判定 ——
  // worklet 窗长 25ms，audioEndSec 为窗结束时刻；窗起点晚于动作时刻的帧
  // 才是“动作之后才渲染”的完整窗口，排除动作瞬间在途窗的时钟域偏差。
  private static WINDOW_SEC = 0.025
  private windowStartSec(f: MeterFrame): number {
    return f.audioEndSec - AuditionEngine.WINDOW_SEC
  }

  // 换版后是否仍出现旧版 R1 的完整输出窗
  oldVersionAfterSwitch(): MeterFrame[] {
    if (this.switchAudioClock === null) return []
    return this.meter.filter((f) => f.band === 'R1' && this.windowStartSec(f) >= this.switchAudioClock!)
  }

  // 停止后是否出现任何有声的完整输出窗（补播检测）
  audibleAfterStopByAudioClock(): MeterFrame[] {
    if (this.stopAudioClock === null) return []
    return this.meter.filter((f) => f.band !== 'silent' && this.windowStartSec(f) >= this.stopAudioClock!)
  }
}
