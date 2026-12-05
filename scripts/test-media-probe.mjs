/**
 * 媒体清晰度、码率、文件大小格式化与 m3u8 / H.264 SPS 解析单元测试。
 * 运行：node --test scripts/test-media-probe.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { isAppPromotionPlaylist, parseLiveContent } from '../src/shared/livePlaylist.ts'
import {
  formatBitrate,
  formatDurationBrief,
  formatFileSize,
  parseH264ResolutionFromBuffer,
  parseM3u8Text,
  parseVideoResolutionFromBuffer,
  qualityLabelFromSize,
  srtToVtt
} from '../src/shared/mediaMeta.ts'

test('直播体检识别整份 App 推广片，保留正常直播和混合广告清单', () => {
  const base = 'http://4gtv.cnlive.club/channel/n5ca63a3a/index.m3u8?q=1'
  const stem = String.fromCharCode(115, 97, 105, 108, 101, 105)
  const promotion = `#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:100\n#EXTINF:8.333333,\nhttps://t2.live2.dpdns.org/static/${stem}.0.ts\n#EXTINF:1.666667,\nhttps://t2.live2.dpdns.org/static/${stem}.1.ts\n`
  assert.equal(isAppPromotionPlaylist(promotion, base), true)
  assert.equal(isAppPromotionPlaylist(promotion.replaceAll('https://t2.live2.dpdns.org', ''), 'https://t2.live2.dpdns.org/live/index.m3u8'), true)
  assert.equal(isAppPromotionPlaylist(promotion + '#EXTINF:6,\nhttps://cdn.example.com/news.ts\n', base), false)
  assert.equal(isAppPromotionPlaylist(promotion.replaceAll('t2.live2.dpdns.org', 'other.example.com'), base), false)
  assert.equal(isAppPromotionPlaylist(promotion.replaceAll('t2.live2.dpdns.org', 'live2.dpdns.org.evil.example'), base), false)
  assert.equal(isAppPromotionPlaylist('#EXTM3U\n#EXTINF:6,\nnews001.ts\n', base), false)
  assert.equal(isAppPromotionPlaylist('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=2000000\nlive.m3u8\n', base), false)
  assert.equal(isAppPromotionPlaylist('#EXTM3U\n', base), false)
})

test('TXT 和 M3U 保留同一行的 HTTPS 备用线路与 URL 片段', () => {
  const urls = [
    'http://live.example.invalid/one.m3u8',
    'https://live.example.invalid/two.m3u8?q=1#track',
    'https://live.example.invalid/three.m3u8'
  ]
  const row = urls.join('# ')
  const txt = `新闻,#genre#\n测试频道,${row}`
  const m3u = `#EXTM3U\n#EXTINF:-1 group-title="新闻",测试频道\n${row}`
  for (const content of [txt, m3u]) {
    const channels = parseLiveContent(content)
    assert.deepEqual(channels.map((channel) => channel.url), urls)
    assert.ok(channels.every((channel) => channel.name === '测试频道' && channel.group === '新闻'))
  }
})

test('清晰度分级（兼顾 16:9 与宽银幕电影）', () => {
  assert.equal(qualityLabelFromSize(3840, 2160), '4K')
  assert.equal(qualityLabelFromSize(2560, 1440), '2K')
  assert.equal(qualityLabelFromSize(1920, 1080), '1080P')
  assert.equal(qualityLabelFromSize(1920, 800), '1080P')
  assert.equal(qualityLabelFromSize(1280, 720), '720P')
  assert.equal(qualityLabelFromSize(1080, 468), '480P')
  assert.equal(qualityLabelFromSize(640, 360), '360P')
  assert.equal(qualityLabelFromSize(0, 0), undefined)
})

test('文件大小、码率与时长格式化', () => {
  assert.equal(formatFileSize(1.5 * 1024 * 1024 * 1024, true), '约 1.50 GB')
  assert.equal(formatFileSize(512 * 1024 * 1024, false), '512 MB')
  assert.equal(formatFileSize(42.5 * 1024 * 1024, true), '约 42.5 MB')
  assert.equal(formatFileSize(0, false), '')
  assert.equal(formatBitrate(2_400_000), '2.4 Mbps')
  assert.equal(formatBitrate(800_000), '800 Kbps')
  assert.equal(formatDurationBrief(6126), '1 小时 42 分')
  assert.equal(formatDurationBrief(2700), '45 分钟')
})

test('解析 Master m3u8 并按清晰度择优排序', () => {
  const master = [
    '#EXTM3U',
    '#EXT-X-STREAM-INF:PROGRAM-ID=1,BANDWIDTH=800000,RESOLUTION=1280x720',
    '720p/index.m3u8',
    '#EXT-X-STREAM-INF:PROGRAM-ID=1,BANDWIDTH=2018000,RESOLUTION=2560x1440',
    '1440p/index.m3u8'
  ].join('\n')
  const parsed = parseM3u8Text(master, 'https://cdn.example.com/vod/master.m3u8')
  assert.equal(parsed.isMaster, true)
  assert.equal(parsed.variants.length, 2)
  assert.equal(parsed.variants[0].width, 2560)
  assert.equal(parsed.variants[0].height, 1440)
  assert.equal(parsed.variants[0].url, 'https://cdn.example.com/vod/1440p/index.m3u8')
})

test('解析 Media m3u8 时长、分片数与加密标记', () => {
  const media = [
    '#EXTM3U',
    '#EXT-X-VERSION:3',
    '#EXT-X-TARGETDURATION:10',
    '#EXT-X-KEY:METHOD=AES-128,URI="key.key"',
    '#EXTINF:10.0,',
    'seg0.ts',
    '#EXTINF:8.5,',
    'seg1.ts',
    '#EXT-X-ENDLIST'
  ].join('\n')
  const parsed = parseM3u8Text(media, 'https://cdn.example.com/hls/mixed.m3u8')
  assert.equal(parsed.isMaster, false)
  assert.equal(parsed.encrypted, true)
  assert.equal(parsed.segments.length, 2)
  assert.equal(parsed.durationSec, 18.5)
  assert.equal(parsed.segments[1].url, 'https://cdn.example.com/hls/seg1.ts')
})

test('从 H.264 Annex-B SPS 字节流提取精确分辨率（1920x1080）', () => {
  // 标准 H.264 High profile 1920x1080 (with bottom crop 8px: 1088 - 8 = 1080) SPS NAL
  const sps = Uint8Array.from([
    0x00, 0x00, 0x00, 0x01, 0x67, 0x64, 0x00, 0x28,
    0xac, 0xd9, 0x40, 0x78, 0x02, 0x27, 0xe5, 0xc0,
    0x44, 0x00, 0x00, 0x03, 0x00, 0x04, 0x00, 0x00,
    0x03, 0x00, 0xf0, 0x3c, 0x60, 0xc6, 0x58
  ])
  const res = parseH264ResolutionFromBuffer(sps)
  assert.deepEqual(res, { width: 1920, height: 1080 })
})

test('跳过伪装 PNG 头部的 MPEG-TS 并解析 H.264 分辨率', () => {
  const sps = Uint8Array.from([
    0x00, 0x00, 0x00, 0x01, 0x67, 0x64, 0x00, 0x28,
    0xac, 0xd9, 0x40, 0x78, 0x02, 0x27, 0xe5, 0xc0,
    0x44, 0x00, 0x00, 0x03, 0x00, 0x04, 0x00, 0x00,
    0x03, 0x00, 0xf0, 0x3c, 0x60, 0xc6, 0x58
  ])
  // 构造 64 字节假 PNG 头 + 3 个 188 字节 TS 包（第一个包携带视频 PES + SPS）
  const fakePng = new Uint8Array(64)
  fakePng.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  const ts = new Uint8Array(188 * 3)
  for (let p = 0; p < 3; p++) {
    const off = p * 188
    ts[off] = 0x47
    ts[off + 1] = p === 0 ? 0x41 : 0x01 // PUSI=1 for packet 0, PID=0x0100
    ts[off + 2] = 0x00
    ts[off + 3] = 0x10 // payload only
  }
  // 写入视频 PES 头 (00 00 01 E0 ...) + SPS
  const pes = Uint8Array.from([0x00, 0x00, 0x01, 0xe0, 0x00, 0x00, 0x80, 0x00, 0x00])
  ts.set(pes, 4)
  ts.set(sps, 4 + pes.length)

  const combined = new Uint8Array(fakePng.length + ts.length)
  combined.set(fakePng, 0)
  combined.set(ts, fakePng.length)

  const res = parseVideoResolutionFromBuffer(combined)
  assert.deepEqual(res, { width: 1920, height: 1080, codec: 'H.264' })
})

test('SRT 字幕转 WebVTT 保留时间轴与中文字幕', () => {
  const srt = '\uFEFF1\r\n00:00:01,200 --> 00:00:03,800\r\n对不起，我是警察。\r\n\r\n2\r\n00:00:04,000 --> 00:00:06,500\r\n谁知道？\r\n'
  const vtt = srtToVtt(srt)
  assert.ok(vtt.startsWith('WEBVTT'))
  assert.ok(vtt.includes('00:00:01.200 --> 00:00:03.800'))
  assert.ok(vtt.includes('对不起，我是警察。'))
  assert.ok(vtt.includes('00:00:04.000 --> 00:00:06.500'))
})
