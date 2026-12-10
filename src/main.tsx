import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { AuditionEngine } from './audio/engine'
import type { Manifest, VersionId } from './audio/types'
import './style.css'

async function bootstrap() {
  // 入口先呈现稿件：manifest 体积小且不加网络成型，保证“先读稿”不被读音延迟影响。
  // readsheet.json 若已由构建/内联注入则直接用，避免正文等待任何请求。
  const inline = (window as Window & { __READSHEET__?: Manifest }).__READSHEET__
  const manifest =
    inline ??
    ((await fetch('./samples/manifest.json', { cache: 'no-store' }).then((r) => r.json())) as Manifest)
  const engine = new AuditionEngine(manifest)
  // 自动化校听与控制台复核入口
  ;(window as unknown as { __audition: AuditionEngine }).__audition = engine

  const root = createRoot(document.getElementById('root')!)
  root.render(
    <StrictMode>
      <App engine={engine} manifest={manifest} initialReadsheet={manifest.segments} />
    </StrictMode>,
  )

  // 事件绑定在 React 之外做一次：读稿门控由复选框受控状态保证；停止/续听/签认始终可达
  document.addEventListener('click', (event) => {
    const btn = (event.target as HTMLElement).closest<HTMLButtonElement>('button[data-testid]')
    if (!btn || btn.disabled) return
    const testid = btn.dataset.testid
    if (testid === 'play-R1') void engine.play('R1' as VersionId)
    else if (testid === 'play-R2') void engine.play('R2' as VersionId)
    else if (testid === 'stop') engine.stop()
    else if (testid === 'sign') engine.sign()
    // 续听由 ProofreadingSheet 的按钮直接调用引擎，避免同一点击触发两次
  })
}

void bootstrap()
