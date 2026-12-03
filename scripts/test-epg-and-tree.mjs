import test from 'node:test'
import assert from 'node:assert/strict'
import { buildCategoryBuckets, isCommentaryTitle } from '../src/shared/categoryTree.ts'
import { parseLivePlaylist } from '../src/shared/livePlaylist.ts'
import {
  buildEpgRequestUrl,
  findCurrentProgram,
  lookupXmltv,
  normalizeChannelName,
  parseJsonEpg,
  parseXmltv,
  todayDateString
} from '../src/shared/epg.ts'
import { parseLooseJson } from '../src/shared/looseJson.ts'

test('跨站分类树归并到统一大类与子分类，并剔除解说/伦理噪声', () => {
  const buckets = buildCategoryBuckets([
    {
      siteKey: 's1',
      siteName: '片源一',
      classes: [
        { id: '1', name: '电影', pid: '0' },
        { id: '6', name: '动作片', pid: '1' },
        { id: '7', name: '喜剧片', pid: '1' },
        { id: '18', name: '伦理片', pid: '1' },
        { id: '2', name: '连续剧', pid: '0' },
        { id: '13', name: '国产剧', pid: '2' },
        { id: '14', name: '韩剧', pid: '2' }
      ]
    },
    {
      siteKey: 's2',
      siteName: '片源二',
      classes: [
        { id: '10', name: '电影片', pid: '0' },
        { id: '11', name: '动作', pid: '10' },
        { id: '20', name: '韩国剧', pid: '0' },
        { id: '99', name: '电影解说', pid: '0' }
      ]
    }
  ])

  const movie = buckets.find((b) => b.name === '电影')
  assert.ok(movie)
  const action = movie.subs.find((s) => s.name === '动作')
  assert.ok(action)
  assert.equal(action.sites.length, 2)
  assert.equal(movie.subs.some((s) => s.name.includes('伦理')), false)

  const drama = buckets.find((b) => b.name === '电视剧')
  assert.ok(drama)
  const kr = drama.subs.find((s) => s.name === '韩国')
  assert.ok(kr)
  assert.equal(kr.sites.length, 2)

  assert.equal(isCommentaryTitle('[电影解说] 一口气看完三体'), true)
  assert.equal(isCommentaryTitle('街头霸王2026'), false)
})

test('M3U 直播列表保留 HTTP/HTTPS 线路、x-tvg-url 与 tvg 元数据', () => {
  const m3u = [
    '#EXTM3U x-tvg-url="http://epg.example.com/e.xml,https://epg2.example.com/?ch={name}&date={date}"',
    '#EXTINF:-1 tvg-id="cctv1" tvg-name="CCTV1" group-title="央视频道",CCTV-1 综合高清',
    'http://192.168.1.2:8080/live/cctv1.m3u8#https://cdn.example.com/cctv1.m3u8'
  ].join('\n')

  const parsed = parseLivePlaylist(m3u)
  assert.deepEqual(parsed.epgUrls, [
    'http://epg.example.com/e.xml',
    'https://epg2.example.com/?ch={name}&date={date}'
  ])
  assert.equal(parsed.channels.length, 2)
  assert.equal(parsed.channels[0].group, '央视频道')
  assert.equal(parsed.channels[0].tvgId, 'cctv1')
  assert.equal(parsed.channels[0].tvgName, 'CCTV1')
  assert.equal(parsed.channels[0].url, 'http://192.168.1.2:8080/live/cctv1.m3u8')
  assert.equal(parsed.channels[1].url, 'https://cdn.example.com/cctv1.m3u8')
})

test('JSON EPG 与 XMLTV 节目表解析及当前节目定位', () => {
  assert.equal(normalizeChannelName('CCTV-1 综合高清 [HD]'), 'cctv1')
  assert.equal(
    buildEpgRequestUrl('http://epg.example.com/?ch={name}&date={date}', 'CCTV1', '2026-12-03'),
    'http://epg.example.com/?ch=CCTV1&date=2026-12-03'
  )

  const jsonText = JSON.stringify({
    channel_name: 'CCTV1',
    date: '2026-12-03',
    epg_data: [
      { start: '14:00', end: '15:00', title: '午间剧场' },
      { start: '15:00', end: '16:00', title: '新闻直播间' },
      { start: '16:00', end: '17:00', title: '今日说法' }
    ]
  })
  const programs = parseJsonEpg(jsonText, 'CCTV1', '2026-12-03')
  assert.equal(programs.length, 3)
  const at1530 = new Date(2026, 11, 3, 15, 30, 0).getTime()
  const state = findCurrentProgram(programs, at1530)
  assert.equal(state.current?.title, '新闻直播间')
  assert.equal(state.next?.title, '今日说法')
  assert.ok(Math.abs(state.progress - 0.5) < 0.02)

  // 日期边界保持设备本地时间；测试读取 UTC 时间戳所在的本地日期。
  const utcStart = new Date('2026-12-03T07:00:00Z')
  const localDate = todayDateString(utcStart)
  const xml = `<?xml version="1.0" encoding="UTF-8"?>
  <tv>
    <channel id="c1"><display-name>CCTV-1</display-name></channel>
    <programme start="20261203150000 +0800" stop="20261203160000 +0800" channel="c1">
      <title>焦点访谈</title>
    </programme>
  </tv>`
  const idx = parseXmltv(xml, localDate)
  const found = lookupXmltv(idx, 'CCTV1 高清')
  assert.equal(found.length, 1)
  assert.equal(found[0].title, '焦点访谈')
  assert.equal(found[0].startMs, utcStart.getTime())
})

test('宽松 JSON 解析兼容注释与 BOM', () => {
  const raw = '\uFEFF{\n  // 注释行\n  "name": "测试",\n  "url": "http://a.example.com/live.m3u"\n}'
  const obj = parseLooseJson(raw)
  assert.equal(obj.name, '测试')
  assert.equal(obj.url, 'http://a.example.com/live.m3u')
})
