// 零依赖样本生成器：重建两版换乘广播的四段 800ms 录音。
// 规格与题面附件一致：16kHz / 16bit / mono / 每段 0.8s / 恒幅正弦声标。
// 旧版 R1：260Hz（换乘方向段）+ 340Hz（入口段）
// 现行版 R2：440Hz（换乘方向段）+ 520Hz（入口段）
// 四段文件同尺寸（25644 字节），两轮冷开校听复用同一批文件。
import { writeFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const OUT_DIR = join(here, '..', 'public', 'samples')

const SAMPLE_RATE = 16000
const DURATION_S = 0.8
const PEAK = 22937 // 与附件样本相同的 16bit 振幅
const VERSIONS = [
  { id: 'R1', label: '旧版', markers: [260, 340] },
  { id: 'R2', label: '现行版', markers: [440, 520] },
]

function encodeWavPcm16(samples) {
  const dataBytes = samples.length * 2
  const buf = Buffer.alloc(44 + dataBytes)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16) // PCM fmt chunk size
  buf.writeUInt16LE(1, 20) // PCM
  buf.writeUInt16LE(1, 22) // mono
  buf.writeUInt32LE(SAMPLE_RATE, 24)
  buf.writeUInt32LE(SAMPLE_RATE * 2, 28) // byte rate
  buf.writeUInt16LE(2, 32) // block align
  buf.writeUInt16LE(16, 34) // bits per sample
  buf.write('data', 36)
  buf.writeUInt32LE(dataBytes, 40)
  for (let i = 0; i < samples.length; i++) {
    buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(samples[i]))), 44 + i * 2)
  }
  return buf
}

function sine(freqHz) {
  const n = Math.round(SAMPLE_RATE * DURATION_S)
  const out = new Array(n)
  for (let i = 0; i < n; i++) out[i] = PEAK * Math.sin((2 * Math.PI * freqHz * i) / SAMPLE_RATE)
  return out
}

const manifest = {
  scriptName: '换乘方向与东口入口',
  title: '换乘广播（新旧两版共用同一稿名）',
  segmentMs: 800,
  sampleRate: SAMPLE_RATE,
  segments: [
    // 同一句标题可重复：两段都以“换乘”为题，值班员按段号区分
    {
      index: 1,
      role: '换乘方向',
      title: '换乘',
      text: '请从东侧通道换乘。',
      guideClass: 'long',
    },
    {
      index: 2,
      role: '入口',
      title: '换乘',
      text: '请使用东口进站。',
      guideClass: 'short',
    },
  ],
  versions: [],
}

// 补充读音载荷：约晚 600ms 到齐（server 对 guide.json 施加 600ms 延迟，与附件 sample_host.py 同语义）。
// 长稿读音超过一行、需展开边听边看；短稿一行内即可读完，多数情况直接续听。
const guide = {
  segments: [
    {
      index: 1,
      class: 'long',
      text:
        'Eastbound interchange. Use the east-side passage; the west exit is for leaving the station only.',
    },
    {
      index: 2,
      class: 'short',
      text: 'Please enter through the East Gate.',
    },
  ],
}

await mkdir(OUT_DIR, { recursive: true })
for (const v of VERSIONS) {
  const files = []
  for (let seg = 0; seg < 2; seg++) {
    const suffix = seg === 0 ? 'a' : 'b'
    const name = `${v.id}-${suffix}.wav`
    const wav = encodeWavPcm16(sine(v.markers[seg]))
    await writeFile(join(OUT_DIR, name), wav)
    files.push(name)
    console.log(`${name}  ${v.markers[seg]}Hz  ${wav.length}B  ${DURATION_S}s`)
  }
  manifest.versions.push({ id: v.id, label: v.label, files, markerHz: v.markers })
}
await writeFile(join(OUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2))
await writeFile(join(OUT_DIR, 'guide.json'), JSON.stringify(guide, null, 2))
console.log('manifest.json / guide.json 已写出')
