# 换乘广播校听台（可转屏的分段读稿）

车站值班员听到换乘广播里的站名会停下来查稿：先看原稿相邻的两句，再看夹在两句之间的双语读音。本台把这件事做成**可转屏的分段读稿**——两句各对应一段录音（同一句标题可重复，按段号区分），**正文先出现、双语读音约晚 600ms 到齐**；短稿多数可直接续听，长稿边听边看。

值班员先读稿，再选版试听、完整校听、停止或签认；只有**完整听完所选版本的两段**才开放该版签认，中途停止、换版或听错版均不可签认，历史签认本机持久化可回查。

技术栈：React 19 + TypeScript + Vite 6，纯前端单页应用 + 零依赖 Node 静态服务器（含网络成型与读音延迟），无后端账号体系，因此**没有测试账号，打开即用**。

## 1. 本题核心：可转屏分段读稿

| 题面要求 | 实现方式 | 自动化核对 |
| --- | --- | --- |
| 可转屏的分段读稿；两句各对应一段录音，同一句标题可重复 | `ProofreadingSheet.tsx`：每段一张卡片，标题都写“换乘”也合法，靠段号区分；两段分别播放 R2-a / R2-b | `report.roundA/roundB` |
| 正文先出现，双语读音约晚 600ms 到齐 | 正文由内联稿件立即渲染；`/samples/guide.json` 由服务器延迟 **600ms** 再回包（与附件 `sample_host.py` 同义），到齐后逐句挂载读音 | 读音到齐 608–641ms |
| 短稿直接续听；长稿边听边看 | 每段标注 `short`/`long` 档：短稿一行、展开也不占太多；长稿读音多行、需展开边听边看 | 到齐后长稿槽 ~72px / 短稿槽 ~28px；到齐前按档位预留（长 52px / 短 30px） |
| 390×844 冷开，1.2s 内读原稿并开始校听 | 稿件内联 + 无延迟 GET；`manifest` 拉取完成即渲染，实测首次布局 150–570ms | `cold.elapsed ≤ 1200ms` |
| 开始第二段后，竖→横（844×390），展开补充读音：当前段号 / 正在播放声音 / 续听位置一致 | 播放锚点全用 **AudioContext 音频时钟**（`SegmentRun.startAtSec + offsetSec`）推导，转屏、展开只重排视图，不重建节点，不重取音 | 展开前后锚点恒为 `{R2, seg 2, offset×}` |
| 横竖切回后 180ms 内看见原先定位的句子 | `resize`/`orientationchange` 后两帧内 `scrollIntoView({block:'nearest'})`，再一帧测可见性；实测恢复可见 **26–34ms** | `restoreMs ≤ 180` |
| 正文稳定→读音到齐期间，该句操作入口被动垂直位移 ≤ 8 CSS px | 操作入口固定在正文下方、注音槽位**上方**；到齐前槽位按档位预留占位高度，到齐后改为内容自适应（完整显示长稿），两种高度切换都在入口下方发生，不挤动入口；采样入口相对卡片顶部的位置 | `maxPassiveShiftPx = 0`（≤8） |

### 续听与“三一致”

- 停止或播完时，引擎按音频时钟把当前段与段内偏移存为续听锚点；点「从当前段续听」从该偏移**重放**，不重新取音、不重新解码。
- 转屏、展开注音、停止/续听全程，“当前段编号 / 正在播放的声音（声标）/ 续听位置”都读同一个 `playbackAnchor`，因此三者始终一致。
- 续听起声加 10ms 淡入，避免从静默切到行波中间的“哒”声。

## 2. 两轮验收（同一份有长短两种注音的稿件）

```sh
npm ci
npm run gen:samples      # 生成 4 段 wav + manifest.json + guide.json（仓库已附带，可重复生成）
npm run build            # tsc 类型检查 + vite build，产物在 release/
npm run test:e2e         # Playwright 驱动本机 Chromium，自动起停 throttle-server
```

- **轮 A**：390×844 冷开 → 起听第 2 段（短读音）→ **不打开注音**竖→横转屏 → 直接停止、续听 → 收尾时展开注音读长短读音。
- **轮 B**：844×390 冷开 → 起听第 2 段 → **横屏展开注音、读音到齐前（约 600ms 前）转回竖屏** → 停止、从长稿续听。自动化断言“展开前/转回时读音均未到齐”。

两轮都核对：冷开可读、读音到齐时延、转回可见时限、被动位移预算、声标、续听位置、阅读操作数；并分别记录**原句可读等待**与**不展开注音一轮的空白高度**。最近连续多轮实测全部通过，精确数值见 `scripts/e2e/results/report.json`。

### 实测摘要（最近一次，机身负载不同会有波动）

| 指标 | 轮 A | 轮 B | 限值 |
| --- | --- | --- | --- |
| 冷开可读并开始校听 | ~350–630ms | ~350–440ms | ≤1200ms |
| 读音到齐 | 615ms | 620ms | 约 600ms |
| 横竖切回可见原句 | ~33ms | ~32ms | ≤180ms |
| 入口被动垂直位移 | 0px | 0px | ≤8px |
| 转屏后声标 | R2（持续帧） | R2（持续帧） | 与所选版本一致 |
| 续听位置 | 停 0.51s → 续 0.57s | 停 0.46s → 续 0.53s | 不倒退、不回首段 |
| 不展开注音空白高度 | 0px | 0px | 记录项 |
| 长稿/短稿注音槽高（到齐后） | 72px / 28px | 72px / 28px | 长 > 短 |
| 阅读操作数 | guide 0 + resume 1（短稿直接续听） | guide 1 + resume 1（长稿展开再续听） | 记录项 |

> 冷开时限取“试听按钮可用”时刻的 `performance.now()`；若测量时宿主负载很高（如并行构建），读数会被拉高，属环境噪声，非应用等待。

## 3. 约束与设计对照（沿用前一轮校听台能力）

| 题面要求 | 实现方式 |
| --- | --- |
| 点击试听至实际起声 ≤ 1.2s | 点击后两段抓取并行发起，第一段 TTFB 100ms + 约 51ms 传输，实测起声稳定在 200–260ms |
| 接缝新增静音 ≤ 90ms | 两段都用 Web Audio 时钟调度，第二段 `startAt = 第一段起点 + buffer.duration`，不依赖事件回调；实测接缝静音 0ms |
| 第二段响应额外迟到 350ms | 服务器对 `*-b.wav` 施加 450ms TTFB（100ms RTT + 350ms）；第二段与第一段播放并行预取，不占用播出时间 |
| 4 Mbps 全新会话 | 服务器以 8KiB / 16ms 节拍匀速推送音频（500000 B/s），全部响应 `Cache-Control: no-store`，每次冷开都真实重传 |
| 打开到首次听完音频响应体 ≤ 96 KiB | 单段 25644B，一版两段共 **51288B（50.1 KiB）**，仅在点击后才发起请求 |
| 未点开的播报不得整段取得 | 无预加载；换版/停止立即 `AbortController.abort()`，服务端同步中断推送并记录已送字节 |
| 换版后旧声音不得继续响 | 会话令牌（sessionToken）+ 全部旧 `AudioBufferSourceNode.stop()` + 全部旧抓取 abort，三重失效 |
| 停止后不得补播、不开放签认 | stop 立即令牌递增、停节点、中止抓取；签认按钮禁用且引擎 `sign()` 二次拒绝并留痕 |
| 听错版不能签认 | 签认资格只在对应版本两段自然播完的回调中发放，且校验 `finishedVersion === signableVersion` |
| 之前签认可回查 | 签认写入 `localStorage`（`transfer-audition-signatures-v1`），新页面/刷新后仍展示 |
| 两版可辨声标 | R1 = 260/340Hz，R2 = 440/520Hz 恒幅纯音（16kHz/16bit/mono，每段 800ms，25644B），AudioWorklet 实时测主频与功率 |

### 计量的时钟域说明

AudioWorklet 每 25ms 上报一窗（功率 + 平均过零周期估算主频 + AudioContext 帧时钟）。换版/停止动作瞬间，在途的最后一个 25ms 音频窗会在动作之后才把消息送到主线程，若按 `performance.now()` 判会误报“串声/补播”。因此严格核对使用 **AudioContext 音频时钟**：只有窗起点晚于动作时刻的完整输出窗才计为动作后渲染。

## 4. 本地启动

需要 Node.js 22（仓库按容器内 `/opt/node-22` 验证；用系统 node 亦可）。

```sh
npm ci
npm run gen:samples      # 生成 public/samples 下四段 wav、manifest.json、guide.json
```

### 方式 A：开发态（Vite dev，网络成型与读音延迟插件同样生效）

```sh
npm run dev
# 打开 http://127.0.0.1:5173/
# /samples/*.wav 由 vite-plugin-shaped-audio.ts 施加与生产一致的 4Mbps/100ms/+350ms；
# /samples/guide.json 延迟 600ms 到齐
```

### 方式 B：静态发布版（推荐的验收形态）

```sh
npm run build            # tsc 类型检查 + vite build，产物在 release/
npm run serve:release    # node server/throttle-server.mjs，托管 release/
# 打开 http://127.0.0.1:8765/
```

`release/` 是纯静态文件，也可放到任意静态托管；但题面要求的 4Mbps / 100ms / +350ms 网络条件与读音 600ms 延迟由 `server/throttle-server.mjs` 提供，直接用普通静态服务器会失去网络成型。服务器另暴露两个只读接口：`GET /__requests`（音频请求与字节日志）、`GET /__reset-log`（清空日志）。

### 方式 C：Docker 一键启动

```sh
docker compose up --build
# 打开 http://127.0.0.1:8765/
```

多阶段 Dockerfile：构建期 `npm ci` → 生成样本 → `vite build`，运行期镜像仅含 node、`release/` 与 `server/`。当前验收容器内没有 Docker 守护进程，未实际执行镜像构建；宿主等价路径（`npm ci` + 生成 + 构建 + 启动服务器）已完整跑通（见下方验证结论）。

## 5. 手动验证方式

1. 打开页面（390×844 或任意视口），确认「② 分段读稿」两张卡片正文已可读；读音槽位先显示“补充读音即将到齐…”，约 600ms 后出现双语读音。
2. 勾选“我已读完上述稿件”，点「试听现行版 R2」：状态进入“试听中”，第 1 段（440Hz）结束后无缝接第 2 段（520Hz）。
3. 第 2 段响起后，把视口从 390×844 改为 844×390：读稿卡片排成两栏，**当前段仍是第 2 段、声音仍是 R2、段内偏移连续递增**，页面在 180ms 内回到原句。
4. 点「展开补充读音」：长稿两行、短稿一行，展开动作不改变当前段与声音；操作入口不被读音到齐挤动。
5. 「停止」后「从当前段续听」：从停止时的段内偏移继续，不重头、不换段。
6. 完整听完两段后开放签认；刷新页面签认记录仍在。
7. 「网络抓取轨迹」表实时显示每个文件的 TTFB、已收字节、完整/中止状态。

## 6. 目录结构

```
├── Dockerfile / docker-compose.yml / .dockerignore   # 一键容器交付
├── index.html / vite.config.ts / tsconfig.json
├── vite-plugin-shaped-audio.ts        # dev 态网络成型与读音 600ms 延迟插件
├── public/
│   ├── samples/                       # R1/R2 四段 wav + manifest.json + guide.json
│   └── worklet/output-meter.js        # 25ms 窗输出监测（功率/主频/音频时钟）
├── src/
│   ├── main.tsx                       # 启动、manifest 拉取、事件绑定
│   ├── App.tsx                        # 校听台界面（读稿/读稿机/实测/轨迹/签认/日志）
│   ├── ProofreadingSheet.tsx          # 可转屏分段读稿（正文先出、读音后到、转屏恢复、位移预算）
│   ├── style.css
│   └── audio/
│       ├── engine.ts                  # 令牌化换版、音频时钟锚点、续听、签认规则
│       └── types.ts
├── server/
│   ├── shape-audio.mjs                # 4Mbps/100ms/+350ms 成型与请求日志（dev 与 prod 共用）
│   ├── shape-audio.d.mts
│   └── throttle-server.mjs            # 零依赖静态发布服务器（含读音 600ms 延迟）
├── scripts/
│   ├── generate-samples.mjs           # 零依赖样本生成器（含 guide.json）
│   └── e2e/run.mjs                    # 两轮转屏续听自动化核对
└── release/                           # 构建产物（静态发布版）
```

## 7. 说明与限制

- 样本为合成纯音声标，用于机读核对实际播出，不是正式人声广播。
- 双语读音为文本载荷，不合成人声；读音“到齐”指文本约 600ms 送达并挂载。
- 本项目为前端/全静态形态，按任务约定不提供 Swagger/OpenAPI。
- 自动化核对依赖 Playwright 1.65.2 与本机缓存的 Chromium（修订版 1255）；`npm ci` 后无需再下载浏览器。

## 8. 验证结论（实际执行）

- `npm ci` → `npm run gen:samples` → `npm run build`（tsc + vite）执行通过。
- `npm run test:e2e` 连续多轮执行：两轮全部核对通过；数值见 `scripts/e2e/results/report.json`。
- `npm run shot` 生成 `portrait-body.png` / `landscape-guide.png` / `stopped-resume.png` 供人工复核。
