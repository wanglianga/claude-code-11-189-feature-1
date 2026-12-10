import { useEffect, useRef, useState } from 'react'
import type { AuditionEngine } from './audio/engine'
import type { ManifestSegment, RotationPhase } from './audio/types'

// 分段读稿：正文先出现；双语读音约晚 600ms 到齐。
// 转屏只重排视图，不打断播放；“当前段 / 正在播放的声音 / 续听位置”都从同一音频锚点回读。
// 被动位移预算：读音到齐的时刻，不得把该句的操作入口挤下去——展开时注音槽位按档位预留满高，
// 到齐只替换占位内容、不改高度；转屏造成的重排会重置基线，不计入“读音到齐”的被动位移。
export interface SheetProps {
  engine: AuditionEngine
  segments: ManifestSegment[]
  guide: Map<number, { class: 'short' | 'long'; text: string }> | null
  guideArrivedAt: number | null
  activeSegment: number
  currentOffsetSec: number | null
  playing: boolean
  expandedGuide: boolean
  onToggleGuide: () => void
  onResume: () => void
  resumable: boolean
}

function phaseOf(): RotationPhase {
  return window.innerWidth > window.innerHeight ? 'landscape' : 'portrait'
}

// 槽位高度按档位在“展开时”就定死：短稿 1 行、长稿 2 行 + 内边距。
// 到齐后只换内容不换高（无高度过渡），因而操作入口（位于槽位下方）不会被读音到齐挤动，也不会在地量中途测得中间值。
const GUIDE_LINE_HEIGHT_PX = 22
const GUIDE_PAD_PX = 8
const SHORT_LINES = 1
const LONG_LINES = 2
export function guideSlotHeight(seg: ManifestSegment, expanded: boolean): number {
  if (!expanded) return 0
  return ((seg.guideClass === 'long' ? LONG_LINES : SHORT_LINES) * GUIDE_LINE_HEIGHT_PX) + GUIDE_PAD_PX
}

export function ProofreadingSheet(props: SheetProps) {
  const {
    engine, segments, guide, guideArrivedAt, activeSegment, currentOffsetSec,
    playing, expandedGuide, onToggleGuide, onResume, resumable,
  } = props
  const cardRefs = useRef<Map<number, HTMLElement>>(new Map())
  const entryRefs = useRef<Map<number, HTMLElement>>(new Map())
  const [phase, setPhase] = useState<RotationPhase>(phaseOf)
  const stableRef = useRef(false)
  // 基线是“最近一次重排之后”的操作入口相对卡片顶部的垂直位置；读音到齐把它挤下去多少即被动位移
  const baselineRef = useRef<Map<number, number>>(new Map())
  const [blankHeight, setBlankHeight] = useState<number | null>(null)

  useEffect(() => {
    // 正文首屏渲染完成：此后开始采样
    const id = requestAnimationFrame(() => {
      engine.noteBodyReadable(performance.now())
      stableRef.current = true
      baselineRef.current.clear()
    })
    return () => cancelAnimationFrame(id)
  }, [engine])

  // 不展开注音时占用的空白高度：槽位完全收起，为 0（把这一点作为“不用注音的一轮”的读数记录）。
  // 展开时按稿件档位记录“占位器应预留的槽高”，读数与到齐后实际槽高一致。
  useEffect(() => {
    if (expandedGuide) {
      const seg = segments.find((s) => s.index === 1)
      if (seg) engine.noteSlotReserved(guideSlotHeight(seg, true))
      return
    }
    setBlankHeight(0)
    engine.noteBlankHeight(0)
    // 收起/展开都会改版式，下一次读数从新基线开始
    baselineRef.current.clear()
  }, [expandedGuide, segments, engine])

  // 被动位移采样：只在读音尚未到齐时进行，度量入口相对卡片顶部的变化（排除滚动/视口位移）。
  // 入口固定在正文与注音槽位之间，槽位按档位预留满高——展开、到齐都改不动它的垂直位置。
  useEffect(() => {
    let raf = 0
    const sample = () => {
      if (stableRef.current && guideArrivedAt === null) {
        for (const seg of segments) {
          const entry = entryRefs.current.get(seg.index)
          const card = cardRefs.current.get(seg.index)
          if (!entry || !card) continue
          const relTop = entry.getBoundingClientRect().top - card.getBoundingClientRect().top
          // 每次布局变化（展开/转屏）都从新基线起算：只计“被动”，不计用户主动展开造成的重排
          if (!baselineRef.current.has(seg.index)) baselineRef.current.set(seg.index, relTop)
          engine.notePassiveShift(Math.abs(relTop - baselineRef.current.get(seg.index)!))
        }
      }
      raf = requestAnimationFrame(sample)
    }
    raf = requestAnimationFrame(sample)
    return () => cancelAnimationFrame(raf)
  }, [segments, guideArrivedAt, engine])

  // 转屏：只重排视图，不打断播放；恢复原先定位的句子可见，并测量恢复耗时。
  useEffect(() => {
    const onRotate = () => {
      const next = phaseOf()
      setPhase(next)
      const rotateAt = performance.now()
      engine.noteRotation(next, rotateAt, activeSegment)
      // 转屏造成的重排不计入“读音到齐”的被动位移：重排后重新取基线
      baselineRef.current.clear()
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          const card = cardRefs.current.get(activeSegment) ?? cardRefs.current.get(1)
          if (!card) return
          card.scrollIntoView({ block: 'nearest', inline: 'nearest' })
          requestAnimationFrame(() => {
            const rect = card.getBoundingClientRect()
            const visible =
              rect.top >= -1 && rect.left >= -1 &&
              rect.bottom <= window.innerHeight + 1 && rect.right <= window.innerWidth + 1
            if (visible) engine.noteRestore(performance.now() - rotateAt, activeSegment)
          })
        }),
      )
    }
    window.addEventListener('resize', onRotate)
    window.addEventListener('orientationchange', onRotate)
    return () => {
      window.removeEventListener('resize', onRotate)
      window.removeEventListener('orientationchange', onRotate)
    }
  }, [activeSegment, engine])

  const orientation = phase === 'landscape' ? '844×390' : '390×844'

  return (
    <section className="card sheet-card" aria-label="分段读稿" data-testid="sheet" data-phase={phase}>
      <h2>② 分段读稿 · 转屏续听</h2>
      <p className="sheet-meta" data-testid="sheet-meta">
        {orientation}｜
        {playing
          ? `正在播放：第 ${activeSegment} 段${currentOffsetSec !== null ? ` · 段内 ${currentOffsetSec.toFixed(2)}s` : ''}`
          : resumable ? '已暂停，可续听' : '未开始'}
      </p>
      <ol className="segment-list">
        {segments.map((seg) => {
          const g = guide?.get(seg.index) ?? null
          const arrived = guideArrivedAt !== null && g !== null
          const active = activeSegment === seg.index && playing
          // 未到齐：占位器按档位预留满高；到齐：槽位改为内容自适应，保证整句读音都能读到。
          // 操作入口固定在槽位**上方**，两种高度切换都不会挪动它。
          const slotHeight = guideSlotHeight(seg, expandedGuide)
          return (
            <li
              key={seg.index}
              className={`segment-card${active ? ' active' : ''}`}
              data-segment={seg.index}
              data-testid={`segment-${seg.index}`}
              ref={(el) => {
                if (el) cardRefs.current.set(seg.index, el)
                else cardRefs.current.delete(seg.index)
              }}
            >
              <div className="segment-head">
                <span className="segment-index">第 {seg.index} 段</span>
                {/* 同一句标题可重复：两段都显示“换乘”，靠段号区分 */}
                <span className="segment-title">{seg.title}</span>
                <span className="segment-role">{seg.role}</span>
              </div>
              {/* 正文先出现，不依赖读音请求 */}
              <p className="segment-text" data-testid={`text-${seg.index}`}>{seg.text}</p>
              <p className="segment-guide-class" data-testid={`class-${seg.index}`}>
                {seg.guideClass === 'long' ? '长稿读音 · 需展开边听边看' : '短稿读音 · 多数情况可直接续听'}
              </p>
              {/* 该句的操作入口固定在正文下方、注音槽位上方：扩展开合或读音到齐都不会把它挤动 */}
              <div
                className="segment-entry"
                data-testid={`entry-${seg.index}`}
                ref={(el) => {
                  if (el) entryRefs.current.set(seg.index, el)
                  else entryRefs.current.delete(seg.index)
                }}
              >
                <button
                  type="button"
                  className="entry-action"
                  data-testid={`focus-${seg.index}`}
                  onClick={() => cardRefs.current.get(seg.index)?.scrollIntoView({ block: 'nearest' })}
                >
                  定位本句
                </button>
                {active && (
                  <span className="entry-state">
                    正在播第 {seg.index} 段{currentOffsetSec !== null ? ` · ${currentOffsetSec.toFixed(2)}s` : ''}
                  </span>
                )}
              </div>
              <div
                className="guide-slot"
                data-testid={`guide-slot-${seg.index}`}
                data-class={seg.guideClass}
                data-arrived={arrived ? 'yes' : 'no'}
                style={{ height: arrived ? 'auto' : `${slotHeight}px` }}
              >
                {!expandedGuide ? null : arrived ? (
                  <p className="guide-text" data-testid={`guide-${seg.index}`}>{g!.text}</p>
                ) : (
                  <p className="guide-wait" data-testid={`guide-wait-${seg.index}`}>补充读音即将到齐…</p>
                )}
              </div>
            </li>
          )
        })}
      </ol>
      <div className="sheet-actions">
        <button
          className="toggle-guide"
          data-testid="toggle-guide"
          onClick={onToggleGuide}
          aria-pressed={expandedGuide}
        >
          {expandedGuide ? '收起补充读音' : '展开补充读音'}
        </button>
        <button
          className="resume"
          data-testid="resume"
          onClick={onResume}
          disabled={!resumable}
        >
          从当前段续听
        </button>
        {blankHeight !== null && (
          <span className="blank-note" data-testid="blank-height">不展开注音占用空白：{blankHeight}px</span>
        )}
      </div>
    </section>
  )
}
