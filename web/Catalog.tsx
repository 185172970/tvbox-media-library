import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import { leafIds } from '../src/shared/cms'
import type { CmsFilterParams } from '../src/shared/cms'
import {
  extractMetadataFacets,
  hasActiveCategoryFilter,
  matchesVodFilter,
  parseScore,
  SERVER_COMMON_AREAS,
  SERVER_COMMON_LANGS,
  serverCommonYears,
  sortVodsBy,
  toServerAreaParam
} from '../src/shared/filterMeta'
import type {
  BrowseSort,
  CategoryBucket,
  CategoryFilter,
  FilterDimension,
  Site,
  SiteFilterCapability
} from '../src/shared/types'
import {
  catalog,
  cmsBrowseRequest,
  cmsRequest,
  getSiteCapability,
  loadAllCategories,
  mediaToVod,
  mergeMediaItems,
  probeSiteFieldsWeb,
  rememberBaseline,
  siteKey,
  sortSitesByLatency
} from './media'
import type { Media, SiteClassInfo } from './media'

interface Props {
  sites: Site[]
  open: (item: Media) => void
  television?: boolean
  initialSearch?: string
  initialSearchSeq?: number
}

interface PostSearchFilter {
  siteKey: string
  area: string
  year: string
  genre: string
  lang: string
  sort: BrowseSort
}

interface FilterSummary {
  serverSites: string[]
  partialSites: string[]
  localSites: string[]
}

interface PageResult {
  items: Media[]
  pages: number
  failures: number
  totalJobs: number
  firstError: string
  summary: FilterSummary | null
  updatedCaps: Record<string, SiteFilterCapability>
}

const emptyCategoryFilter = (): CategoryFilter => ({
  siteKey: '',
  area: '',
  year: '',
  genre: '',
  lang: '',
  sort: 'default'
})

const emptyPostFilter = (): PostSearchFilter => ({
  siteKey: '',
  area: '',
  year: '',
  genre: '',
  lang: '',
  sort: 'default'
})

const SORT_LABELS: Record<BrowseSort, string> = {
  default: '最新（默认）',
  time: '更新时间',
  score: '评分高',
  year: '年份新',
  sources: '片源多'
}

export function MediaCard({ item, open }: { item: Media; open: (item: Media) => void }) {
  const score = parseScore(item.score)
  const sourceCount = item.allSources?.length ?? 1
  const metaLine = [item.year, item.area, item.note].filter(Boolean).slice(0, 2).join(' · ')
  return (
    <button className="media-card" onClick={() => open(item)}>
      <span className="cover">
        {item.poster ? (
          <img
            src={item.poster}
            alt=""
            loading="lazy"
            referrerPolicy="no-referrer"
            onError={(event) => {
              event.currentTarget.hidden = true
            }}
          />
        ) : null}
        <span aria-hidden="true">▶</span>
        {score !== null && <span className="badge badge-score">{score.toFixed(1)}</span>}
        {sourceCount > 1 && <span className="badge badge-sources">{sourceCount} 源</span>}
      </span>
      <strong>{item.title}</strong>
      {(metaLine || item.note) && <small>{metaLine || item.note}</small>}
    </button>
  )
}

export function MediaGrid({ items, open }: { items: Media[]; open: (item: Media) => void }) {
  return (
    <div className="media-grid">
      {items.map((item) => (
        <MediaCard key={item.key} item={item} open={open} />
      ))}
    </div>
  )
}

function collectNativeOptions(
  caps: SiteFilterCapability[],
  keys: string[]
): Array<{ value: string; label: string }> {
  const out: Array<{ value: string; label: string }> = []
  const seen = new Set<string>()
  for (const cap of caps) {
    if (!cap.nativeFilters) continue
    for (const dims of Object.values(cap.nativeFilters)) {
      for (const dim of dims as FilterDimension[]) {
        if (!keys.includes(dim.key.toLowerCase())) continue
        for (const opt of dim.values) {
          if (seen.has(opt.value)) continue
          seen.add(opt.value)
          out.push(opt)
        }
      }
    }
  }
  return out
}

function aggregateSupport(
  caps: SiteFilterCapability[],
  field: 'area' | 'year' | 'class' | 'lang' | 'byScore'
) {
  let supported = 0
  let unsupported = 0
  let unknown = 0
  for (const c of caps) {
    const st = c.fields[field]
    if (st === 'supported') supported++
    else if (st === 'unsupported') unsupported++
    else unknown++
  }
  return { supported, unsupported, unknown, total: caps.length }
}

function interleave(lists: Media[][]): Media[] {
  const out: Media[] = []
  const seen = new Set<string>()
  const depth = Math.max(0, ...lists.map((l) => l.length))
  for (let i = 0; i < depth; i++) {
    for (const list of lists) {
      const item = list[i]
      if (!item || seen.has(item.key)) continue
      seen.add(item.key)
      out.push(item)
    }
  }
  return out
}

export function Catalog({ sites, open, television, initialSearch = '', initialSearchSeq = 0 }: Props) {
  const [query, setQuery] = useState(initialSearch)
  const [search, setSearch] = useState(initialSearch)
  const [filterCommentary, setFilterCommentary] = useState(true)
  const [filtersOpen, setFiltersOpen] = useState(Boolean(television))
  const [showAllGenres, setShowAllGenres] = useState(false)

  // 响应首页快捷搜索跳转
  const lastSearchSeqRef = useRef(initialSearchSeq)
  useEffect(() => {
    if (initialSearchSeq !== lastSearchSeqRef.current) {
      lastSearchSeqRef.current = initialSearchSeq
      const kw = initialSearch.trim()
      setQuery(kw)
      setSearch(kw)
      setPostFilter(emptyPostFilter())
      setPage(1)
    }
  }, [initialSearch, initialSearchSeq])

  // 分类树与站点能力（对齐 PC 端）
  const [buckets, setBuckets] = useState<CategoryBucket[]>([])
  const [bySite, setBySite] = useState<Map<string, SiteClassInfo>>(() => new Map())
  const [categoriesLoading, setCategoriesLoading] = useState(false)
  const [bucketName, setBucketName] = useState('')
  const [subName, setSubName] = useState('')
  const [fallbackClassId, setFallbackClassId] = useState('')
  const [browseFilter, setBrowseFilter] = useState<CategoryFilter>(emptyCategoryFilter)
  const [capabilities, setCapabilities] = useState<Record<string, SiteFilterCapability>>({})

  // 搜索双阶段筛选
  const [preSearchSites, setPreSearchSites] = useState<string[]>([])
  const [appliedSearchSites, setAppliedSearchSites] = useState<string[]>([])
  const [postFilter, setPostFilter] = useState<PostSearchFilter>(emptyPostFilter)

  // 流式进度与分页状态
  const [page, setPage] = useState(1)
  const [pages, setPages] = useState(1)
  const [rawItems, setRawItems] = useState<Media[]>([])
  const [filterSummary, setFilterSummary] = useState<FilterSummary | null>(null)
  const [status, setStatus] = useState('')
  const [loading, setLoading] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [progress, setProgress] = useState<{ done: number; total: number }>({ done: 0, total: 0 })

  const activeAbortRef = useRef<AbortController | null>(null)
  const prefetchRef = useRef<{ key: string; promise: Promise<PageResult> } | null>(null)

  const siteMap = useMemo(() => new Map(sites.map((s) => [siteKey(s), s])), [sites])
  const searchableSites = useMemo(() => sites.filter((s) => s.searchable), [sites])

  // 加载全站归并分类树
  useEffect(() => {
    if (!sites.length) {
      setBuckets([])
      setBySite(new Map())
      return
    }
    const ctrl = new AbortController()
    setCategoriesLoading(true)
    void loadAllCategories(sites, ctrl.signal)
      .then((res) => {
        if (ctrl.signal.aborted) return
        setBuckets(res.buckets)
        setBySite(res.bySite)
        const initCaps: Record<string, SiteFilterCapability> = {}
        for (const site of sites) {
          const sk = siteKey(site)
          initCaps[sk] = getSiteCapability(site, res.bySite.get(sk)?.nativeFilters)
        }
        setCapabilities(initCaps)
        if (res.buckets.length) {
          setBucketName((prev) => (res.buckets.some((b) => b.name === prev) ? prev : res.buckets[0].name))
        }
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setCategoriesLoading(false)
      })
    return () => ctrl.abort()
  }, [sites])

  const activeBucket = useMemo(() => buckets.find((b) => b.name === bucketName) ?? null, [buckets, bucketName])
  const pickedSubs = useMemo(() => {
    if (!activeBucket) return []
    return subName ? activeBucket.subs.filter((s) => s.name === subName) : activeBucket.subs
  }, [activeBucket, subName])

  const availableSites = useMemo(() => {
    if (activeBucket) {
      const map = new Map<string, string>()
      for (const sub of pickedSubs) {
        for (const s of sub.sites) {
          if (!map.has(s.siteKey)) map.set(s.siteKey, s.siteName)
        }
      }
      return [...map.entries()].map(([key, name]) => ({ siteKey: key, siteName: name }))
    }
    return sites.map((s) => ({ siteKey: siteKey(s), siteName: s.name }))
  }, [activeBucket, pickedSubs, sites])

  const scopedSiteKeys = useMemo(
    () => (browseFilter.siteKey ? [browseFilter.siteKey] : availableSites.map((s) => s.siteKey)),
    [browseFilter.siteKey, availableSites]
  )
  const scopedCaps = useMemo(
    () => scopedSiteKeys.map((k) => capabilities[k]).filter((c): c is SiteFilterCapability => Boolean(c)),
    [scopedSiteKeys, capabilities]
  )

  const areaSupport = aggregateSupport(scopedCaps, 'area')
  const yearSupport = aggregateSupport(scopedCaps, 'year')
  const langSupport = aggregateSupport(scopedCaps, 'lang')

  const fallbackSite = useMemo(
    () => (browseFilter.siteKey ? siteMap.get(browseFilter.siteKey) : sites[0]) ?? sites[0],
    [browseFilter.siteKey, siteMap, sites]
  )
  const fallbackClasses = useMemo(
    () => (fallbackSite ? bySite.get(siteKey(fallbackSite))?.classes ?? [] : []),
    [fallbackSite, bySite]
  )

  /**
   * 执行一页流式并发拉取（搜索或分类浏览）：
   * - 按站点最近实测响应速度排序，快站先发、死站垫底；
   * - 6 并发池执行，每完成一个站点立刻回调 onBatch，不再苦等最慢的超时站；
   * - 支持被后台静默预取复用（不传 onBatch 即为预取模式）。
   */
  const runPageQuery = useCallback(
    async (
      targetPage: number,
      signal: AbortSignal,
      onBatch?: (batchItems: Media[], done: number, total: number, maxPages: number) => void
    ): Promise<PageResult> => {
      if (search) {
        const chosenSites = sortSitesByLatency(
          appliedSearchSites.length
            ? searchableSites.filter((s) => appliedSearchSites.includes(siteKey(s)))
            : searchableSites
        )
        if (!chosenSites.length) {
          return {
            items: [],
            pages: 1,
            failures: 0,
            totalJobs: 0,
            firstError: '当前配置没有启用搜索的媒体源。',
            summary: null,
            updatedCaps: {}
          }
        }

        const perSiteItems: Media[][] = new Array(chosenSites.length).fill([])
        let done = 0
        let failures = 0
        let firstError = ''
        let maxPages = targetPage
        let cursor = 0
        const concurrency = Math.min(6, chosenSites.length)

        const worker = async () => {
          while (!signal.aborted) {
            const idx = cursor++
            if (idx >= chosenSites.length) return
            const site = chosenSites[idx]
            try {
              const resp = await cmsRequest(site, { ac: 'detail', wd: search, pg: targetPage }, signal, 8000)
              if (signal.aborted) return
              const pc = Number(resp.pagecount)
              const siteMax = Number.isInteger(pc) && pc > 0 ? pc : targetPage
              if (siteMax > maxPages) maxPages = siteMax
              const items = targetPage > siteMax ? [] : catalog(site, resp.list)
              perSiteItems[idx] = items
              done++
              onBatch?.(items, done, chosenSites.length, maxPages)
            } catch (err) {
              if (signal.aborted) return
              failures++
              if (!firstError) firstError = err instanceof Error ? err.message : '搜索请求失败。'
              done++
              onBatch?.([], done, chosenSites.length, maxPages)
            }
          }
        }

        await Promise.all(Array.from({ length: concurrency }, () => worker()))
        return {
          items: interleave(perSiteItems),
          pages: maxPages,
          failures,
          totalJobs: chosenSites.length,
          firstError,
          summary: null,
          updatedCaps: {}
        }
      }

      // 分类浏览：汇总每个站点要查的叶子分类，并按站点实测延迟排序
      interface Job {
        site: Site
        sk: string
        ids: string[]
      }
      const rawJobs: Job[] = []
      if (activeBucket) {
        const bySk = new Map<string, { site: Site; ids: Set<string> }>()
        for (const sub of pickedSubs) {
          for (const entry of sub.sites) {
            if (browseFilter.siteKey && entry.siteKey !== browseFilter.siteKey) continue
            const site = siteMap.get(entry.siteKey)
            if (!site) continue
            const slot = bySk.get(entry.siteKey) ?? { site, ids: new Set<string>() }
            for (const id of entry.typeIds) slot.ids.add(id)
            bySk.set(entry.siteKey, slot)
          }
        }
        const ordered = sortSitesByLatency([...bySk.values()].map((v) => v.site))
        for (const site of ordered) {
          const sk = siteKey(site)
          const slot = bySk.get(sk)
          if (slot) rawJobs.push({ site, sk, ids: [...slot.ids] })
        }
      } else if (fallbackSite) {
        const ids = fallbackClassId ? leafIds(fallbackClasses, fallbackClassId) : ['']
        rawJobs.push({ site: fallbackSite, sk: siteKey(fallbackSite), ids })
      }

      if (!rawJobs.length) {
        return { items: [], pages: 1, failures: 0, totalJobs: 0, firstError: '', summary: null, updatedCaps: {} }
      }

      const hasCondition = Boolean(
        browseFilter.area || browseFilter.year || browseFilter.genre || browseFilter.lang || browseFilter.sort === 'score'
      )
      const serverSites = new Set<string>()
      const partialSites = new Set<string>()
      const localSites = new Set<string>()
      const updatedCaps: Record<string, SiteFilterCapability> = {}

      const perJobItems: Media[][] = new Array(rawJobs.length).fill([])
      let done = 0
      let failures = 0
      let firstError = ''
      let maxPages = targetPage
      let cursor = 0
      const concurrency = Math.min(6, rawJobs.length)

      const worker = async () => {
        while (!signal.aborted) {
          const idx = cursor++
          if (idx >= rawJobs.length) return
          const job = rawJobs[idx]
          try {
            const tid = job.ids[0] ?? ''
            let cap = capabilities[job.sk] ?? getSiteCapability(job.site, bySite.get(job.sk)?.nativeFilters)
            if (hasCondition && cap.configFilterable && tid) {
              const needProbe: Array<'area' | 'year' | 'class' | 'lang' | 'byScore'> = []
              if (browseFilter.area && cap.fields.area === 'unknown') needProbe.push('area')
              if (browseFilter.year && /^\d{4}$/.test(browseFilter.year) && cap.fields.year === 'unknown') needProbe.push('year')
              if (browseFilter.genre && cap.fields.class === 'unknown') needProbe.push('class')
              if (browseFilter.lang && cap.fields.lang === 'unknown') needProbe.push('lang')
              if (browseFilter.sort === 'score' && cap.fields.byScore === 'unknown') needProbe.push('byScore')
              if (needProbe.length) {
                cap = await probeSiteFieldsWeb(
                  job.site,
                  tid,
                  needProbe,
                  { area: browseFilter.area, year: browseFilter.year, class: browseFilter.genre, lang: browseFilter.lang },
                  bySite.get(job.sk)?.nativeFilters,
                  signal
                )
                updatedCaps[job.sk] = cap
              }
            }

            const extra: CmsFilterParams = {}
            let serverCount = 0
            let localCount = 0
            const localFilter: Pick<CategoryFilter, 'area' | 'year' | 'genre' | 'lang'> = {}

            if (browseFilter.area) {
              if (cap.fields.area === 'supported') { extra.area = toServerAreaParam(browseFilter.area); serverCount++ }
              else { localFilter.area = browseFilter.area; localCount++ }
            }
            if (browseFilter.year) {
              if (/^\d{4}$/.test(browseFilter.year) && cap.fields.year === 'supported') { extra.year = browseFilter.year; serverCount++ }
              else { localFilter.year = browseFilter.year; localCount++ }
            }
            if (browseFilter.genre) {
              if (cap.fields.class === 'supported') { extra.vodClass = browseFilter.genre; serverCount++ }
              else { localFilter.genre = browseFilter.genre; localCount++ }
            }
            if (browseFilter.lang) {
              if (cap.fields.lang === 'supported') { extra.lang = browseFilter.lang; serverCount++ }
              else { localFilter.lang = browseFilter.lang; localCount++ }
            }
            if (browseFilter.sort === 'score' && cap.fields.byScore === 'supported') {
              extra.by = 'score'
              serverCount++
            }
            if (hasCondition) {
              if (serverCount > 0 && localCount === 0) serverSites.add(job.site.name)
              else if (serverCount > 0 && localCount > 0) partialSites.add(job.site.name)
              else if (localCount > 0) localSites.add(job.site.name)
            }

            const fetchLeaf = async (id: string) => {
              const resp = await cmsBrowseRequest(job.site, id ? [id] : [], targetPage, extra, signal, 8000)
              const list = catalog(job.site, resp.list)
              if (!hasCondition && targetPage === 1 && id) {
                rememberBaseline(job.site, id, list, Number(resp.total) || list.length)
              }
              const pc = Number(resp.pagecount)
              const mp = Number.isInteger(pc) && pc > 0 ? pc : targetPage
              return { items: targetPage > mp ? [] : list, pages: mp }
            }
            const leafResults: PromiseSettledResult<Awaited<ReturnType<typeof fetchLeaf>>>[] = []
            for (let offset = 0; offset < job.ids.length && !signal.aborted; offset += 4) {
              const group = job.ids.slice(offset, offset + 4)
              leafResults.push(...await Promise.allSettled(group.map(fetchLeaf)))
            }
            if (signal.aborted) return
            const okLeaves = leafResults.flatMap((r) => (r.status === 'fulfilled' ? [r.value] : []))
            if (!okLeaves.length) {
              const firstLeafErr = leafResults.find((r) => r.status === 'rejected')
              throw firstLeafErr?.status === 'rejected' ? firstLeafErr.reason : new Error(`${job.site.name} 请求失败`)
            }
            let items = interleave(okLeaves.map((r) => r.items))
            if (localCount > 0) {
              items = items.filter((item) => matchesVodFilter(mediaToVod(item), localFilter))
            }
            const jobPages = Math.max(targetPage, ...okLeaves.map((r) => r.pages))
            if (jobPages > maxPages) maxPages = jobPages
            perJobItems[idx] = items
            done++
            onBatch?.(items, done, rawJobs.length, maxPages)
          } catch (err) {
            if (signal.aborted) return
            failures++
            if (!firstError) firstError = err instanceof Error ? err.message : '媒体源请求失败。'
            done++
            onBatch?.([], done, rawJobs.length, maxPages)
          }
        }
      }

      await Promise.all(Array.from({ length: concurrency }, () => worker()))
      return {
        items: interleave(perJobItems),
        pages: maxPages,
        failures,
        totalJobs: rawJobs.length,
        firstError,
        summary: hasCondition
          ? { serverSites: [...serverSites], partialSites: [...partialSites], localSites: [...localSites] }
          : null,
        updatedCaps
      }
    },
    [
      search,
      appliedSearchSites,
      searchableSites,
      activeBucket,
      pickedSubs,
      browseFilter,
      siteMap,
      fallbackSite,
      fallbackClassId,
      fallbackClasses,
      capabilities,
      bySite
    ]
  )

  const filterKey = JSON.stringify([
    search,
    appliedSearchSites,
    bucketName,
    subName,
    fallbackClassId,
    browseFilter.siteKey,
    browseFilter.area,
    browseFilter.year,
    browseFilter.genre,
    browseFilter.lang,
    browseFilter.sort === 'score' ? 'score' : 'default',
    sites.map(siteKey)
  ])

  const startPrefetchNext = useCallback(
    (nextPage: number, maxPages: number, scope: AbortController) => {
      if (nextPage > maxPages || scope.signal.aborted) return
      const key = `${filterKey}::${nextPage}`
      if (prefetchRef.current?.key === key) return
      const promise = runPageQuery(nextPage, scope.signal)
      promise.catch(() => {})
      prefetchRef.current = { key, promise }
    },
    [filterKey, runPageQuery]
  )

  // 首屏流式拉取（每返回 1 个站点节流 120ms 立刻上屏）
  useEffect(() => {
    if (!sites.length) return
    if (!search && buckets.length && !activeBucket) return
    activeAbortRef.current?.abort()
    prefetchRef.current = null
    const ctrl = new AbortController()
    activeAbortRef.current = ctrl

    setLoading(true)
    setLoadingMore(false)
    setStatus('')
    setFilterSummary(null)
    setRawItems([])
    setPage(1)
    setPages(1)
    setProgress({ done: 0, total: 0 })

    const streamed: Media[] = []
    let flushTimer: number | null = null
    const flush = () => {
      flushTimer = null
      if (!ctrl.signal.aborted) setRawItems([...streamed])
    }

    void runPageQuery(1, ctrl.signal, (batch, done, total, maxP) => {
      if (ctrl.signal.aborted) return
      if (batch.length) streamed.push(...batch)
      setProgress({ done, total })
      setPages(maxP)
      if (flushTimer === null) {
        flushTimer = window.setTimeout(flush, 120)
      }
    })
      .then((res) => {
        if (ctrl.signal.aborted) return
        if (flushTimer !== null) {
          window.clearTimeout(flushTimer)
          flushTimer = null
        }
        if (Object.keys(res.updatedCaps).length) {
          setCapabilities((prev) => ({ ...prev, ...res.updatedCaps }))
        }
        setRawItems(res.items)
        setPages(res.pages)
        setFilterSummary(res.summary)
        if (res.failures > 0) {
          setStatus(
            res.failures === res.totalJobs
              ? res.firstError || '全部媒体源暂不可用。'
              : `${res.failures} / ${res.totalJobs} 个媒体源暂不可用，已展示其余结果。`
          )
        } else if (res.firstError && !res.items.length) {
          setStatus(res.firstError)
        }
        // 首屏完成后后台静默预取第 2 页
        if (res.pages > 1) startPrefetchNext(2, res.pages, ctrl)
      })
      .catch((err) => {
        if (!ctrl.signal.aborted) setStatus(err instanceof Error ? err.message : '加载目录失败。')
      })
      .finally(() => {
        if (flushTimer !== null) window.clearTimeout(flushTimer)
        if (!ctrl.signal.aborted) setLoading(false)
      })

    return () => {
      activeAbortRef.current?.abort()
      activeAbortRef.current = null
      prefetchRef.current = null
    }
    // 能力探测结果会流式更新，不因此重拉。站点/分类数据变化仍要刷新查询。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [filterKey, sites, bySite, activeBucket])

  // 追加加载下一页（优先命中后台预取缓存，点一下秒出！）
  const loadNextPage = useCallback(async () => {
    if (loading || loadingMore || page >= pages) return
    const ctrl = activeAbortRef.current
    if (!ctrl || ctrl.signal.aborted) return
    const nextPage = page + 1
    setLoadingMore(true)
    try {
      const cacheKey = `${filterKey}::${nextPage}`
      let res: PageResult
      if (prefetchRef.current?.key === cacheKey) {
        const hit = prefetchRef.current.promise
        prefetchRef.current = null
        res = await hit
      } else {
        res = await runPageQuery(nextPage, ctrl.signal)
      }
      if (ctrl.signal.aborted) return
      if (Object.keys(res.updatedCaps).length) {
        setCapabilities((prev) => ({ ...prev, ...res.updatedCaps }))
      }
      setRawItems((prev) => [...prev, ...res.items])
      setPage(nextPage)
      setPages(Math.max(pages, res.pages))
      if (nextPage < res.pages) startPrefetchNext(nextPage + 1, res.pages, ctrl)
    } catch (err) {
      if (!ctrl.signal.aborted) setStatus(err instanceof Error ? err.message : '加载下一页失败。')
    } finally {
      if (!ctrl.signal.aborted) setLoadingMore(false)
    }
  }, [loading, loadingMore, page, pages, filterKey, runPageQuery, startPrefetchNext])

  const stopCurrentLoad = useCallback(() => {
    activeAbortRef.current?.abort()
    activeAbortRef.current = new AbortController()
    prefetchRef.current = null
    setLoading(false)
    setLoadingMore(false)
  }, [])

  // 同名影片合并 + 解说过滤
  const { merged, hidden } = useMemo(
    () => mergeMediaItems(rawItems, { filterCommentary, mergeByName: true }),
    [rawItems, filterCommentary]
  )

  const vodsForFacets = useMemo(() => merged.map(mediaToVod), [merged])
  const facets = useMemo(() => extractMetadataFacets(vodsForFacets), [vodsForFacets])

  const areaOptions = useMemo(() => {
    const map = new Map<string, { value: string; label: string; count?: number }>()
    for (const o of collectNativeOptions(scopedCaps, ['area', 'region'])) map.set(o.value, o)
    for (const o of facets.areas) {
      const prev = map.get(o.value)
      map.set(o.value, { value: o.value, label: prev?.label ?? o.label, count: o.count })
    }
    if (!search && (areaSupport.supported > 0 || areaSupport.unknown > 0)) {
      for (const a of SERVER_COMMON_AREAS) if (!map.has(a)) map.set(a, { value: a, label: a })
    }
    if (browseFilter.area && !map.has(browseFilter.area)) {
      map.set(browseFilter.area, { value: browseFilter.area, label: browseFilter.area })
    }
    return [...map.values()]
  }, [scopedCaps, facets.areas, search, areaSupport.supported, areaSupport.unknown, browseFilter.area])

  const yearOptions = useMemo(() => {
    const map = new Map<string, { value: string; label: string; count?: number }>()
    for (const o of collectNativeOptions(scopedCaps, ['year'])) map.set(o.value, o)
    for (const o of facets.years) map.set(o.value, { value: o.value, label: o.label, count: o.count })
    if (!search && (yearSupport.supported > 0 || yearSupport.unknown > 0)) {
      for (const y of serverCommonYears()) if (!map.has(y)) map.set(y, { value: y, label: y })
    }
    if (browseFilter.year && !map.has(browseFilter.year)) {
      map.set(browseFilter.year, { value: browseFilter.year, label: browseFilter.year })
    }
    return [...map.values()].sort((a, b) => Number(b.value) - Number(a.value))
  }, [scopedCaps, facets.years, search, yearSupport.supported, yearSupport.unknown, browseFilter.year])

  const genreOptions = useMemo(() => {
    const map = new Map<string, { value: string; label: string; count?: number }>()
    for (const o of collectNativeOptions(scopedCaps, ['class', 'cate', 'genre', 'type'])) map.set(o.value, o)
    for (const o of facets.genres) {
      if (!search && subName && (o.value === subName || o.value === `${subName}片`)) continue
      map.set(o.value, { value: o.value, label: o.label, count: o.count })
    }
    if (browseFilter.genre && !map.has(browseFilter.genre)) {
      map.set(browseFilter.genre, { value: browseFilter.genre, label: browseFilter.genre })
    }
    return [...map.values()]
  }, [scopedCaps, facets.genres, search, subName, browseFilter.genre])

  const langOptions = useMemo(() => {
    const map = new Map<string, { value: string; label: string; count?: number }>()
    for (const o of collectNativeOptions(scopedCaps, ['lang', 'language'])) map.set(o.value, o)
    for (const o of facets.langs) map.set(o.value, { value: o.value, label: o.label, count: o.count })
    if (!search && langSupport.supported > 0) {
      for (const l of SERVER_COMMON_LANGS) if (!map.has(l)) map.set(l, { value: l, label: l })
    }
    if (browseFilter.lang && !map.has(browseFilter.lang)) {
      map.set(browseFilter.lang, { value: browseFilter.lang, label: browseFilter.lang })
    }
    return [...map.values()]
  }, [scopedCaps, facets.langs, search, langSupport.supported, browseFilter.lang])

  const visible = useMemo(() => {
    const sortBy = search ? postFilter.sort : browseFilter.sort ?? 'default'
    let list = merged
    if (search) {
      list = merged.filter((item) => {
        if (postFilter.siteKey && !(item.allSiteKeys ?? [item.site]).includes(postFilter.siteKey)) return false
        return matchesVodFilter(mediaToVod(item), {
          area: postFilter.area || undefined,
          year: postFilter.year || undefined,
          genre: postFilter.genre || undefined,
          lang: postFilter.lang || undefined
        })
      })
    }
    if (sortBy === 'default') return list
    const byKey = new Map(list.map((m) => [m.key, m]))
    const sorted = sortVodsBy(
      list.map((m) => ({ ...mediaToVod(m), _key: m.key })),
      sortBy
    )
    return sorted.map((v) => byKey.get(v._key)!).filter(Boolean)
  }, [search, merged, postFilter, browseFilter.sort])

  // 海报墙分批上屏（对齐 PC 端，避免上百张卡片一次性 DOM 抖动）
  const [renderLimit, setRenderLimit] = useState(48)
  useEffect(() => {
    setRenderLimit(48)
  }, [filterKey])
  useEffect(() => {
    if (renderLimit >= visible.length) return
    const id = requestAnimationFrame(() => setRenderLimit((n) => Math.min(n + 48, visible.length)))
    return () => cancelAnimationFrame(id)
  }, [renderLimit, visible.length])
  const rendered = renderLimit >= visible.length ? visible : visible.slice(0, renderLimit)

  function submit(event: FormEvent) {
    event.preventDefault()
    const kw = query.trim()
    setPostFilter(emptyPostFilter())
    setAppliedSearchSites(preSearchSites)
    setSearch(kw)
  }

  function updateBrowse(patch: Partial<CategoryFilter>) {
    setBrowseFilter((prev) => ({ ...prev, ...patch }))
  }

  const hasBrowseFilter = hasActiveCategoryFilter(browseFilter)
  const hasPostFilter = Boolean(
    postFilter.siteKey ||
      postFilter.area ||
      postFilter.year ||
      postFilter.genre ||
      postFilter.lang ||
      postFilter.sort !== 'default'
  )
  const scopeDirty =
    Boolean(search) && [...preSearchSites].sort().join(',') !== [...appliedSearchSites].sort().join(',')

  return (
    <>
      <form className="search-bar" onSubmit={submit}>
        <label className="sr-only" htmlFor="search">搜索媒体</label>
        <input
          id="search"
          type="search"
          value={query}
          placeholder="搜索片名、演员、关键词…"
          onChange={(event) => setQuery(event.target.value)}
        />
        <button className="primary" type="submit">搜索</button>
        {loading && (
          <button type="button" onClick={stopCurrentLoad}>停止</button>
        )}
        {search && (
          <button
            type="button"
            onClick={() => {
              setQuery('')
              setSearch('')
              setPostFilter(emptyPostFilter())
            }}
          >
            返回分类
          </button>
        )}
        <button
          type="button"
          className={filterCommentary ? 'chip active' : 'chip'}
          aria-pressed={filterCommentary}
          onClick={() => setFilterCommentary((v) => !v)}
        >
          过滤解说{hidden > 0 ? ` (${hidden})` : ''}
        </button>
      </form>

      {/* 流式进度条 */}
      {loading && progress.total > 0 && (
        <div className="stream-progress" role="status">
          <div className="stream-progress-text">
            <span>
              正在{search ? '并发搜索' : '读取'} {progress.done} / {progress.total} 个源 · 已呈现 {visible.length} 部
            </span>
            <small>{Math.round((progress.done / Math.max(1, progress.total)) * 100)}%</small>
          </div>
          <div className="stream-progress-bar">
            <span style={{ width: `${Math.round((progress.done / Math.max(1, progress.total)) * 100)}%` }} />
          </div>
        </div>
      )}

      {/* ---------- 模式 1：分类浏览（对齐 PC 端完整筛选） ---------- */}
      {!search && (
        <section className="filter-card" aria-label="分类与多维筛选">
          {categoriesLoading && !buckets.length && <p className="muted">正在聚合各片源分类…</p>}

          {buckets.length > 0 && (
            <div className="chip-row">
              <span className="chip-label">大类</span>
              <div className="chip-group">
                {buckets.map((b) => (
                  <button
                    key={b.name}
                    type="button"
                    className={`chip${bucketName === b.name ? ' active' : ''}`}
                    aria-pressed={bucketName === b.name}
                    onClick={() => {
                      setBucketName(b.name)
                      setSubName('')
                      setBrowseFilter(emptyCategoryFilter())
                    }}
                  >
                    {b.name}
                  </button>
                ))}
              </div>
            </div>
          )}

          {activeBucket && activeBucket.subs.length > 1 && (
            <div className="chip-row">
              <span className="chip-label">子分类</span>
              <div className="chip-group">
                <button
                  type="button"
                  className={`chip${!subName ? ' active' : ''}`}
                  aria-pressed={!subName}
                  onClick={() => setSubName('')}
                >
                  全部
                </button>
                {activeBucket.subs.map((s) => (
                  <button
                    key={s.name}
                    type="button"
                    className={`chip${subName === s.name ? ' active' : ''}`}
                    aria-pressed={subName === s.name}
                    onClick={() => setSubName(subName === s.name ? '' : s.name)}
                  >
                    {s.name}
                    <small className="chip-num">{s.sites.length}</small>
                  </button>
                ))}
              </div>
            </div>
          )}

          {!activeBucket && fallbackClasses.length > 0 && (
            <div className="chip-row">
              <span className="chip-label">分类</span>
              <div className="chip-group">
                <button
                  type="button"
                  className={`chip${!fallbackClassId ? ' active' : ''}`}
                  onClick={() => setFallbackClassId('')}
                >
                  全部
                </button>
                {fallbackClasses.map((c) => (
                  <button
                    key={c.id}
                    type="button"
                    className={`chip${fallbackClassId === c.id ? ' active' : ''}`}
                    onClick={() => setFallbackClassId(c.id)}
                  >
                    {c.name}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="filter-bar-head">
            <div className="filter-pills">
              {browseFilter.siteKey && (
                <button type="button" className="pill" onClick={() => updateBrowse({ siteKey: '' })}>
                  片源：{availableSites.find((s) => s.siteKey === browseFilter.siteKey)?.siteName ?? '已选'} ×
                </button>
              )}
              {browseFilter.area && (
                <button type="button" className="pill" onClick={() => updateBrowse({ area: '' })}>
                  地区：{browseFilter.area} ×
                </button>
              )}
              {browseFilter.year && (
                <button type="button" className="pill" onClick={() => updateBrowse({ year: '' })}>
                  年份：{browseFilter.year} ×
                </button>
              )}
              {browseFilter.genre && (
                <button type="button" className="pill" onClick={() => updateBrowse({ genre: '' })}>
                  题材：{browseFilter.genre} ×
                </button>
              )}
              {browseFilter.lang && (
                <button type="button" className="pill" onClick={() => updateBrowse({ lang: '' })}>
                  语言：{browseFilter.lang} ×
                </button>
              )}
              {browseFilter.sort && browseFilter.sort !== 'default' && (
                <button type="button" className="pill" onClick={() => updateBrowse({ sort: 'default' })}>
                  排序：{SORT_LABELS[browseFilter.sort]} ×
                </button>
              )}
            </div>
            <div className="filter-head-actions">
              {hasBrowseFilter && (
                <button type="button" className="chip" onClick={() => setBrowseFilter(emptyCategoryFilter())}>
                  清空筛选
                </button>
              )}
              <button
                type="button"
                className={`chip${filtersOpen ? ' active' : ''}`}
                onClick={() => setFiltersOpen((v) => !v)}
              >
                {filtersOpen ? '收起高级筛选' : '地区 / 年份 / 题材 / 排序'}
              </button>
            </div>
          </div>

          {filtersOpen && (
            <div className="filter-advanced">
              {availableSites.length > 1 && (
                <div className="chip-row">
                  <span className="chip-label">片源</span>
                  <div className="chip-group">
                    <button
                      type="button"
                      className={`chip${!browseFilter.siteKey ? ' active' : ''}`}
                      onClick={() => updateBrowse({ siteKey: '' })}
                    >
                      全部片源 <small className="chip-num">{availableSites.length}</small>
                    </button>
                    {availableSites.map((s) => (
                      <button
                        key={s.siteKey}
                        type="button"
                        className={`chip${browseFilter.siteKey === s.siteKey ? ' active' : ''}`}
                        onClick={() => updateBrowse({ siteKey: browseFilter.siteKey === s.siteKey ? '' : s.siteKey })}
                      >
                        {s.siteName}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {areaOptions.length > 0 && (
                <div className="chip-row">
                  <span className="chip-label">地区</span>
                  <div className="chip-group">
                    <button
                      type="button"
                      className={`chip${!browseFilter.area ? ' active' : ''}`}
                      onClick={() => updateBrowse({ area: '' })}
                    >
                      全部
                    </button>
                    {areaOptions.slice(0, 16).map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        className={`chip${browseFilter.area === opt.value ? ' active' : ''}`}
                        onClick={() => updateBrowse({ area: browseFilter.area === opt.value ? '' : opt.value })}
                      >
                        {opt.label}
                        {opt.count ? <small className="chip-num">{opt.count}</small> : null}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {yearOptions.length > 0 && (
                <div className="chip-row">
                  <span className="chip-label">年份</span>
                  <div className="chip-group">
                    <button
                      type="button"
                      className={`chip${!browseFilter.year ? ' active' : ''}`}
                      onClick={() => updateBrowse({ year: '' })}
                    >
                      全部
                    </button>
                    {yearOptions.slice(0, 16).map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        className={`chip${browseFilter.year === opt.value ? ' active' : ''}`}
                        onClick={() => updateBrowse({ year: browseFilter.year === opt.value ? '' : opt.value })}
                      >
                        {opt.label}
                        {opt.count ? <small className="chip-num">{opt.count}</small> : null}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {genreOptions.length > 0 && (
                <div className="chip-row">
                  <span className="chip-label">题材</span>
                  <div className="chip-group">
                    <button
                      type="button"
                      className={`chip${!browseFilter.genre ? ' active' : ''}`}
                      onClick={() => updateBrowse({ genre: '' })}
                    >
                      全部
                    </button>
                    {(showAllGenres ? genreOptions : genreOptions.slice(0, 14)).map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        className={`chip${browseFilter.genre === opt.value ? ' active' : ''}`}
                        onClick={() => updateBrowse({ genre: browseFilter.genre === opt.value ? '' : opt.value })}
                      >
                        {opt.label}
                        {opt.count ? <small className="chip-num">{opt.count}</small> : null}
                      </button>
                    ))}
                    {genreOptions.length > 14 && (
                      <button type="button" className="chip" onClick={() => setShowAllGenres((v) => !v)}>
                        {showAllGenres ? '收起' : `展开全部 (${genreOptions.length})`}
                      </button>
                    )}
                  </div>
                </div>
              )}

              {langOptions.length > 0 && (
                <div className="chip-row">
                  <span className="chip-label">语言</span>
                  <div className="chip-group">
                    <button
                      type="button"
                      className={`chip${!browseFilter.lang ? ' active' : ''}`}
                      onClick={() => updateBrowse({ lang: '' })}
                    >
                      全部
                    </button>
                    {langOptions.slice(0, 12).map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        className={`chip${browseFilter.lang === opt.value ? ' active' : ''}`}
                        onClick={() => updateBrowse({ lang: browseFilter.lang === opt.value ? '' : opt.value })}
                      >
                        {opt.label}
                        {opt.count ? <small className="chip-num">{opt.count}</small> : null}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              <div className="chip-row">
                <span className="chip-label">排序</span>
                <div className="chip-group">
                  {(['default', 'time', 'score', 'year', 'sources'] as BrowseSort[]).map((s) => (
                    <button
                      key={s}
                      type="button"
                      className={`chip${(browseFilter.sort ?? 'default') === s ? ' active' : ''}`}
                      onClick={() => updateBrowse({ sort: s })}
                    >
                      {SORT_LABELS[s]}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          )}

          {filterSummary && (filterSummary.serverSites.length > 0 || filterSummary.partialSites.length > 0 || filterSummary.localSites.length > 0) && (
            <div className="scope-summary">
              {filterSummary.serverSites.length > 0 && (
                <span className="scope-tag scope-server">服务端全库：{filterSummary.serverSites.join('、')}</span>
              )}
              {filterSummary.partialSites.length > 0 && (
                <span className="scope-tag scope-partial">部分服务端：{filterSummary.partialSites.join('、')}</span>
              )}
              {filterSummary.localSites.length > 0 && (
                <span className="scope-tag scope-local">仅过滤已加载：{filterSummary.localSites.join('、')}</span>
              )}
            </div>
          )}
        </section>
      )}

      {/* ---------- 模式 2：聚合搜索（对齐 PC 端双阶段筛选） ---------- */}
      {search && (
        <section className="filter-card" aria-label="搜索双阶段筛选">
          <div className="filter-bar-head">
            <strong>
              搜索「{search}」· 共 {merged.length} 部{hasPostFilter ? ` · 筛选后 ${visible.length} 部` : ''}
            </strong>
            <div className="filter-head-actions">
              {scopeDirty && (
                <button
                  type="button"
                  className="primary"
                  disabled={loading}
                  onClick={() => {
                    setAppliedSearchSites(preSearchSites)
                    setPostFilter(emptyPostFilter())
                  }}
                >
                  按所选片源重搜
                </button>
              )}
              {hasPostFilter && (
                <button type="button" className="chip" onClick={() => setPostFilter(emptyPostFilter())}>
                  清空结果筛选
                </button>
              )}
            </div>
          </div>

          {searchableSites.length > 1 && (
            <div className="chip-row">
              <span className="chip-label">搜索范围</span>
              <div className="chip-group">
                <button
                  type="button"
                  className={`chip${preSearchSites.length === 0 ? ' active' : ''}`}
                  onClick={() => {
                    setPreSearchSites([])
                    if (appliedSearchSites.length) setAppliedSearchSites([])
                  }}
                >
                  全部片源 <small className="chip-num">{searchableSites.length}</small>
                </button>
                {searchableSites.map((s) => {
                  const sk = siteKey(s)
                  const picked = preSearchSites.includes(sk)
                  return (
                    <button
                      key={sk}
                      type="button"
                      className={`chip${picked ? ' active' : ''}`}
                      onClick={() =>
                        setPreSearchSites((prev) => (prev.includes(sk) ? prev.filter((k) => k !== sk) : [...prev, sk]))
                      }
                    >
                      {s.name}
                    </button>
                  )
                })}
              </div>
            </div>
          )}

          {facets.genres.length > 0 && (
            <div className="chip-row">
              <span className="chip-label">类型</span>
              <div className="chip-group">
                <button
                  type="button"
                  className={`chip${!postFilter.genre ? ' active' : ''}`}
                  onClick={() => setPostFilter((f) => ({ ...f, genre: '' }))}
                >
                  全部
                </button>
                {facets.genres.slice(0, 14).map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    className={`chip${postFilter.genre === opt.value ? ' active' : ''}`}
                    onClick={() => setPostFilter((f) => ({ ...f, genre: f.genre === opt.value ? '' : opt.value }))}
                  >
                    {opt.label} <small className="chip-num">{opt.count}</small>
                  </button>
                ))}
              </div>
            </div>
          )}

          {facets.areas.length > 0 && (
            <div className="chip-row">
              <span className="chip-label">地区</span>
              <div className="chip-group">
                <button
                  type="button"
                  className={`chip${!postFilter.area ? ' active' : ''}`}
                  onClick={() => setPostFilter((f) => ({ ...f, area: '' }))}
                >
                  全部
                </button>
                {facets.areas.slice(0, 14).map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    className={`chip${postFilter.area === opt.value ? ' active' : ''}`}
                    onClick={() => setPostFilter((f) => ({ ...f, area: f.area === opt.value ? '' : opt.value }))}
                  >
                    {opt.label} <small className="chip-num">{opt.count}</small>
                  </button>
                ))}
              </div>
            </div>
          )}

          {facets.years.length > 0 && (
            <div className="chip-row">
              <span className="chip-label">年份</span>
              <div className="chip-group">
                <button
                  type="button"
                  className={`chip${!postFilter.year ? ' active' : ''}`}
                  onClick={() => setPostFilter((f) => ({ ...f, year: '' }))}
                >
                  全部
                </button>
                {facets.years.slice(0, 14).map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    className={`chip${postFilter.year === opt.value ? ' active' : ''}`}
                    onClick={() => setPostFilter((f) => ({ ...f, year: f.year === opt.value ? '' : opt.value }))}
                  >
                    {opt.label} <small className="chip-num">{opt.count}</small>
                  </button>
                ))}
              </div>
            </div>
          )}

          {facets.langs.length > 0 && (
            <div className="chip-row">
              <span className="chip-label">语言</span>
              <div className="chip-group">
                <button
                  type="button"
                  className={`chip${!postFilter.lang ? ' active' : ''}`}
                  onClick={() => setPostFilter((f) => ({ ...f, lang: '' }))}
                >
                  全部
                </button>
                {facets.langs.slice(0, 10).map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    className={`chip${postFilter.lang === opt.value ? ' active' : ''}`}
                    onClick={() => setPostFilter((f) => ({ ...f, lang: f.lang === opt.value ? '' : opt.value }))}
                  >
                    {opt.label} <small className="chip-num">{opt.count}</small>
                  </button>
                ))}
              </div>
            </div>
          )}

          {merged.length > 1 && (
            <div className="chip-row">
              <span className="chip-label">排序</span>
              <div className="chip-group">
                {(['default', 'score', 'year', 'sources', 'time'] as BrowseSort[]).map((s) => (
                  <button
                    key={s}
                    type="button"
                    className={`chip${postFilter.sort === s ? ' active' : ''}`}
                    onClick={() => setPostFilter((f) => ({ ...f, sort: s }))}
                  >
                    {SORT_LABELS[s]}
                  </button>
                ))}
              </div>
            </div>
          )}
        </section>
      )}

      <div aria-live="polite" className="results">
        {loading && !rendered.length && <p className="muted">正在高速并发读取首批结果…</p>}
        {status && <p className="alert" role="status">{status}</p>}
        {!loading && !visible.length && !status && (
          <p className="muted">
            {hasBrowseFilter || hasPostFilter
              ? '当前筛选条件下没有匹配影片，可以放宽条件、清空筛选或加载下一页。'
              : '没有找到媒体。'}
          </p>
        )}
        <MediaGrid items={rendered} open={open} />
      </div>

      {!loading && pages > 1 && (
        <div className="pager">
          {page < pages ? (
            <button className="primary" disabled={loadingMore} onClick={() => void loadNextPage()}>
              {loadingMore ? `正在加载第 ${page + 1} 页…` : `加载更多（第 ${page} / ${pages} 页）`}
            </button>
          ) : (
            <span className="muted">已加载全部 {page} 页（共 {visible.length} 部）</span>
          )}
        </div>
      )}
    </>
  )
}
