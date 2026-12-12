// 仅用于手动验收仓库内的直连 HLS 清单。每轮每台最多取一个 TS 分片。
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { parseLivePlaylist } from '../src/shared/livePlaylist.ts'

const { channels } = parseLivePlaylist(await readFile(new URL('../samples/verified-live.m3u', import.meta.url), 'utf8'))
const ffmpeg = process.env.FFMPEG_BIN || 'ffmpeg'
const regions = ['香港', '澳门', '台湾', '大陆']
const threshold = 0.8

function run(binary, args, input) {
  return new Promise((resolve, reject) => {
    const child = execFile(binary, args, { encoding: 'buffer', maxBuffer: 10_000_000, timeout: 20_000 },
      (error, stdout) => error ? reject(new Error(`${binary} ${error.code ?? '超时'}`)) : resolve(stdout))
    child.stdin.on('error', () => {}) // FFmpeg 取够帧后可提前关闭管道
    child.stdin.end(input)
  })
}

async function sample(channel) {
  const origin = new URL(channel.url).origin
  function get(url, limit) {
    if (url.origin !== origin || url.username || url.password) throw new Error('分片或子列表不是同源直连')
    return run('curl', ['-q', '-gsSf', '--proto', '=https', '--noproxy', '*', '--connect-timeout', '6',
      '--max-time', '16', '--max-filesize', String(limit), '-A', 'Mozilla/5.0', url.href])
  }

  let url = new URL(channel.url)
  for (let i = 0; i < 3; i++) {
    const text = (await get(url, 200_000)).toString().trim()
    if (!text.startsWith('#EXTM3U') || text.includes('#EXT-X-ENDLIST')) throw new Error('无直播列表')
    const entries = text.split(/\r?\n/).map(line => line.trim()).filter(line => line && !line.startsWith('#'))
    if (!entries.length) throw new Error('无分片')
    if (text.includes('#EXT-X-STREAM-INF:')) {
      url = new URL(entries[0], url)
      continue
    }
    const index = Math.max(0, entries.length - 2)
    const sequence = text.match(/^#EXT-X-MEDIA-SEQUENCE:(\d+)/m)
    if (!sequence) throw new Error('缺少媒体序号')
    const data = await get(new URL(entries[index], url), 9_000_000)
    const raw = await run(ffmpeg, ['-v', 'error', '-protocol_whitelist', 'pipe', '-f', 'mpegts',
      '-threads', '1', '-i', 'pipe:0', '-map', '0:v:0', '-t', '2', '-vf', 'fps=4,scale=32:24',
      '-pix_fmt', 'gray', '-threads', '1', '-f', 'rawvideo', 'pipe:1'], data)
    const frameSize = 32 * 24
    const first = raw.subarray(0, frameSize)
    if (raw.length < frameSize * 3 || Math.max(...first) - Math.min(...first) < 15 ||
        raw.subarray(frameSize).equals(raw.subarray(0, -frameSize))) throw new Error('无有效运动画面')
    return { sequence: Number(sequence[1]) + index, hash: createHash('sha256').update(data).digest('hex') }
  }
  throw new Error('主列表层级过深')
}

await run(ffmpeg, ['-version'])
const previous = new Map()
const passed = new Set()
for (const round of [1, 2]) {
  // 各地区并行、区内串行，避免同一个 CDN 的多个高清流抢带宽。
  await Promise.all(regions.map(async region => {
    for (const channel of channels.filter(c => c.group === region)) {
      const label = `第${round}轮 ${region} · ${channel.name}`
      try {
        const result = await sample(channel)
        if (round === 1) previous.set(channel, result)
        else {
          const old = previous.get(channel)
          if (!old) throw new Error('首轮未通过')
          if (result.sequence <= old.sequence || result.hash === old.hash) throw new Error('媒体未更新')
          passed.add(channel)
        }
        console.log(label, '通过', result.sequence)
      } catch (err) {
        console.log(label, '未通过', err.message)
      }
    }
  }))
  if (round === 1) await delay(15_000)
}

for (const region of [...regions, '总计']) {
  const entries = channels.filter(c => region === '总计' || c.group === region)
  const count = entries.filter(c => passed.has(c)).length
  const ratio = count / (entries.length || 1)
  console.log(`${region} ${count}/${entries.length} (${(ratio * 100).toFixed(1)}%)`)
  if (ratio < threshold) process.exitCode = 1
}
