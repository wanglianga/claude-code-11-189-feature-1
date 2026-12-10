# 换乘广播校听台

车站值班员交班前的浏览器校听台：同稿名的换乘广播分新旧两版，每版由两段 800ms 录音接成（第一段讲换乘方向、第二段讲入口）。值班员先读稿，再选版试听、完整校听、停止或签认；只有**完整听完所选版本的两段**才开放该版签认，中途停止、换版或听错版均不可签认，历史签认本机持久化可回查。

技术栈：React 19 + TypeScript + Vite 6，纯前端单页应用 + 零依赖 Node 静态服务器（含网络成型），无后端账号体系，因此**没有测试账号，打开即用**。

## 1. 约束与设计对照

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

AudioWorklet 每 25ms 上报一窗（功率 + 平均过零周期估算主频 + AudioContext 帧时钟）。换版/停止动作瞬间，在途的最后一个 25ms 音频窗会在动作之后才把消息送到主线程，若按 `performance.now()` 判会误报“串声/补播”。因此严格核对使用 **AudioContext 音频时钟**：只有窗起点晚于动作时刻的完整输出窗才计为动作后渲染。脚本同时输出两个时钟域的原始计数供对照。

## 2. 本地启动

需要 Node.js 22（仓库按容器内 `/opt/node-22` 验证；用系统 node 亦可）。

```sh
npm ci
npm run gen:samples      # 生成 public/samples 下四段 wav 与 manifest.json（仓库已附带，可重复生成）
```

### 方式 A：开发态（Vite dev，网络成型插件同样生效）

```sh
npm run dev
# 打开 http://127.0.0.1:5173/
# /samples/*.wav 由 vite-plugin-shaped-audio.ts 施加与生产一致的 4Mbps/100ms/+350ms
```

### 方式 B：静态发布版（推荐的验收形态）

```sh
npm run build            # tsc 类型检查 + vite build，产物在 release/
npm run serve:release    # node server/throttle-server.mjs，托管 release/
# 打开 http://127.0.0.1:8765/
```

`release/` 是纯静态文件，也可放到任意静态托管；但题面要求的 4Mbps / 100ms / +350ms 网络条件由 `server/throttle-server.mjs` 提供，直接用普通静态服务器会失去网络成型。服务器另暴露两个只读接口：`GET /__requests`（音频请求与字节日志）、`GET /__reset-log`（清空日志）。

### 方式 C：Docker 一键启动

```sh
docker compose up --build
# 打开 http://127.0.0.1:8765/
```

多阶段 Dockerfile：构建期 `npm ci` → 生成样本 → `vite build`，运行期镜像仅含 node、`release/` 与 `server/`。当前验收容器内没有 Docker 守护进程，未实际执行镜像构建；宿主等价路径（`npm ci` + 生成 + 构建 + 启动服务器）已完整跑通。

## 3. 手动验证方式

1. 打开页面，确认两个试听按钮默认禁用（必须先勾选“我已读完上述稿件”）。
2. 点「试听现行版 R2」：观察状态从“取音中”到“试听中”，第 1 段（440Hz）结束后无缝接第 2 段（520Hz），播完前签认按钮始终禁用。
3. 两段播完后状态变为“两段已听完”，面板显示实测起声与接缝，签认按钮变为「签认 R2」，点击后进入下方签认记录。
4. 点「试听旧版 R1」后立刻再点「试听现行版 R2」：旧声立即消失，不会再听到 260Hz；只响起 R2。
5. 试听途中点「停止」：声音立即中断，等待超过 1 秒确认无补播，签认保持禁用。
6. 刷新页面，签认记录仍在。
7. 「网络抓取轨迹」表实时显示每个文件的 TTFB、已收字节、完整/中止状态。

## 4. 自动化校听（两轮冷开）

```sh
npm run build
npm run test:e2e        # Playwright 驱动本机 Chromium，自动起停 throttle-server
```

脚本用两个**全新浏览器页面**模拟两轮冷开（`no-store` 保证无缓存），共 29 项核对，最近一次连续三轮运行全部通过。机器可读结果写入 `scripts/e2e/results/report.json`，界面截图在同目录 `initial.png` / `finished.png`。

### 轮 1：现行版完整校听后签认（多次运行实测）

- 点击 → 实际起声 **约 200–260ms**（限值 1200ms）；接缝新增静音 **0ms**（限值 90ms）
- 可签认时点：点击后 **约 2.0s**（两段各 800ms 自然播完之后才开放）
- 首次听完音频响应体 **51288B = 50.1 KiB**（预算 96 KiB，每次运行恒定）
- R2-a TTFB 约 106–121ms、R2-b TTFB 约 453–474ms，两段均完整（25644B）；播出声标全程 R2，无 R1 串入
- 签认写入并可在轮 2 页面回查

### 轮 2：旧版起听 250ms 后改点现行版，听到第一段后停止（多次运行实测）

- 旧版换版前**确实响起**（260Hz 声标帧存在）
- 换版后现行版正确起声等待 **约 196–248ms**（限值 1200ms）
- 换版后旧版完整输出窗 **0**（音频时钟严格判定；performance 时钟原始计数 1–3 帧均为动作瞬间在途窗）
- 停止后有声完整输出窗 **0**，无补播；签认按钮禁用且引擎 `sign()` 被拒绝
- 已传到浏览器却未播放的旧版音频（最近一次）：**收到 25644B / 实际播出约 2400B / 未播 23244B**
  - 4Mbps 下单段 25644B 约 51ms 即可传完，故 R1-a 在 250ms 换版前已完整入库但只播了约 75ms；R1-b（450ms TTFB）零字节中止
- 服务端日志交叉核对：R1-b、R2-b 均 0 字节中断；服务端送达字节与浏览器计量完全一致；不存在四个样本之外的 wav 请求
- 追加场景：同页完整听完 R2 后仅开放 R2 签认，全部签认记录无 R1 混入

每次运行的精确数值见 `scripts/e2e/results/report.json`。

### 网络条件实测

`curl` 直连成型服务器：`R1-a.wav` TTFB ≈ 107–111ms，`R2-b.wav` TTFB ≈ 453–456ms；Vite 开发态插件数值相同。

## 5. 目录结构

```
├── Dockerfile / docker-compose.yml / .dockerignore   # 一键容器交付
├── index.html / vite.config.ts / tsconfig.json
├── vite-plugin-shaped-audio.ts        # dev 态网络成型插件
├── public/
│   ├── samples/                       # R1/R2 四段 wav + manifest.json（gen:samples 生成）
│   └── worklet/output-meter.js        # 25ms 窗输出监测（功率/主频/音频时钟）
├── src/
│   ├── main.tsx                       # 启动、manifest 拉取、事件绑定
│   ├── App.tsx                        # 校听台界面（读稿/操作/实测/轨迹/签认/日志）
│   ├── style.css
│   └── audio/
│       ├── engine.ts                  # 令牌化换版、流式抓取计量、无缝调度、签认规则
│       └── types.ts
├── server/
│   ├── shape-audio.mjs                # 4Mbps/100ms/+350ms 成型与请求日志（dev 与 prod 共用）
│   ├── shape-audio.d.mts
│   └── throttle-server.mjs            # 零依赖静态发布服务器
├── scripts/
│   ├── generate-samples.mjs           # 零依赖样本生成器
│   └── e2e/run.mjs                    # 两轮冷开 29 项自动化核对
└── release/                           # 构建产物（静态发布版）
```

## 6. 说明与限制

- 样本为合成纯音声标，用于机读核对实际播出，不是正式人声广播。
- 本项目为前端/全静态形态，按任务约定不提供 Swagger/OpenAPI。
- 自动化校听依赖 Playwright 1.65.2 与本机缓存的 Chromium（修订版 1255）；`npm ci` 后无需再下载浏览器。
