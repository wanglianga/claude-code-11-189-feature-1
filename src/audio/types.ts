// 校听领域类型与稿件清单
export type VersionId = 'R1' | 'R2'

export interface VersionSpec {
  id: VersionId
  label: string
  files: [string, string]
  markerHz: [number, number]
}

export interface ManifestSegment {
  index: 1 | 2
  role: string
  text: string
  // 同一句标题可重复：两段的标题都写“换乘”也合法
  title: string
  // 该句的双语读音长度档：short 直接续听，long 需要展开边听边看
  guideClass: 'short' | 'long'
}

export interface Manifest {
  scriptName: string
  title: string
  segmentMs: number
  sampleRate: number
  segments: ManifestSegment[]
  versions: VersionSpec[]
}

// 稿件可读部分（正文）与补充读音分离：正文立即呈现，读音约晚 600ms 到齐
export interface ReadSheet {
  scriptName: string
  title: string
  segments: ManifestSegment[]
}

export interface GuideSegment {
  index: 1 | 2
  class: 'short' | 'long'
  text: string
}

export interface GuidePayload {
  segments: GuideSegment[]
}

// 播放锚点：换屏/换段后用于核对“当前段、正在播放的声音、续听位置”三者一致
export interface PlaybackAnchor {
  version: VersionId
  segment: 1 | 2
  offsetSec: number
}

export type RotationPhase = 'portrait' | 'landscape'

export type EngineState = 'idle' | 'loading' | 'playing' | 'stopped' | 'finished'

// 单次音频抓取的完整轨迹：换版中止时 bytesReceived 即“已传到浏览器却未播放”的计量来源
export interface FetchTrace {
  id: number
  url: string
  version: VersionId
  segment: 1 | 2
  requestedAt: number
  headersAt?: number
  ttfbMs?: number
  bytesReceived: number
  bytesTotal?: number
  completed: boolean
  aborted: boolean
  status?: number
}

// worklet 上报帧，附浏览器侧 performance.now() 到达时间与音频时钟窗边界
export interface MeterFrame {
  at: number
  frame: number
  audioEndSec: number
  power: number
  hz: number
  band: VersionId | 'silent' | 'unknown'
}

export interface TimelineEvent {
  at: number
  kind: string
  detail?: string
}

export interface Signature {
  version: VersionId
  scriptName: string
  signedAt: number
  finishedAt: number
  onsetMs: number
  seamGapMs: number
}

export interface EngineSnapshot {
  state: EngineState
  activeVersion: VersionId | null
  finishedVersion: VersionId | null
  currentSegment: 0 | 1 | 2
  signableVersion: VersionId | null
  onsetMs: number | null
  seamGapMs: number | null
  traces: FetchTrace[]
  meter: MeterFrame[]
  events: TimelineEvent[]
  signatures: Signature[]
  lastReject: string | null
  // 换版/停止动作发生时的 AudioContext 时钟（秒），用于按音频时钟而非消息到达时间判定
  switchAudioClock: number | null
  stopAudioClock: number | null
  // 当前播放位置（由 AudioContext 音频时钟推导，转屏不重置）
  playbackAnchor: PlaybackAnchor | null
  // 监听台自身测量的可见性/位移预算（由界面层写入，供自动化回读）
  metrics: ConsoleMetrics
}

export interface ConsoleMetrics {
  // 冷开至正文首句可读（performance.now 相对导航起点）
  bodyReadableMs: number | null
  // 读音请求发出与到齐时刻
  guideRequestedAt: number | null
  guideArrivedAt: number | null
  guideWaitMs: number | null
  // 横竖切换后原先定位句子恢复可见的耗时
  restoreMs: number | null
  // 正文稳定→读音到齐期间，该句操作入口的被动垂直位移（CSS px）
  maxPassiveShiftPx: number
  // 不展开注音时占用的空白高度（注音槽位预留高度）
  blankHeightPx: number | null
  // 展开注音、读音尚未到齐时预留的槽位高度（占位器高度）
  slotReservedPx: number | null
  // 阅读操作数：展开/收起注音的次数 + 续听次数
  guideOps: number
  resumeOps: number
  lastRotation: {
    phase: RotationPhase
    at: number
    visibleSegment: number | null
  } | null
  // 上一轮核对中阅读到的段落编号与操作数（供短稿/长稿对照）
  lastRead: { segment: number; guideOps: number } | null
}
