import type { CategoryBucket, CategorySiteIds, CategorySub, SiteClass } from './types'

function collectLeafIds(classes: SiteClass[], rootId: string): string[] {
  const children = new Map<string, string[]>()
  for (const { id, pid } of classes) {
    if (id === pid) continue
    const siblings = children.get(pid) ?? []
    siblings.push(id)
    children.set(pid, siblings)
  }
  const visited = new Set<string>()
  const pending = [rootId]
  const leaves: string[] = []
  while (pending.length) {
    const id = pending.pop()!
    if (visited.has(id)) continue
    visited.add(id)
    const descendants = children.get(id)
    if (descendants) pending.push(...[...descendants].reverse())
    else leaves.push(id)
  }
  return leaves.length ? leaves : [rootId]
}

/**
 * 跨端共享的分类树归并引擎（桌面端与手机/TV端共用同一套大类/子分类规则）。
 * 把各采集站杂乱的分类树归并到固定中文大类 + 规范子分类，并剔除非作品类噪声子树。
 */

export const CATEGORY_SKIP = /(解说|演员|明星|资讯|新闻|预告|花絮|伦理|福利|写真|片花|榜单)/

const BUCKETS: Array<{ name: string; re: RegExp }> = [
  { name: '电影', re: /电影|影院/ },
  { name: '短剧', re: /短剧|微剧|竖屏/ },
  { name: '纪录片', re: /纪录|记录|纪实/ },
  { name: '动漫', re: /动漫|动画|番剧|漫画|漫剧/ },
  { name: '综艺', re: /综艺|真人秀|脱口秀/ },
  { name: '体育', re: /体育|赛事|足球|篮球|台球/ },
  { name: '少儿', re: /少儿|儿童|亲子|幼教|益智/ },
  { name: '电视剧', re: /电视剧|连续剧|电视|剧集|国产剧|大陆剧|美剧|欧美剧|韩剧|韩国剧|日剧|日本剧|港剧|香港剧|台剧|台湾剧|泰剧|泰国剧|海外剧/ }
]

const ORDER = ['电影', '电视剧', '动漫', '综艺', '纪录片', '短剧', '体育', '少儿']

const LEAF_FOLLOWS_PARENT: Array<{ leaf: RegExp; parent: RegExp; bucket: string }> = [
  { leaf: /^动画片$/, parent: /电影/, bucket: '电影' }
]

const SUBS: Record<string, Array<{ name: string; re: RegExp }>> = {
  电影: [
    { name: '动作', re: /动作/ },
    { name: '喜剧', re: /喜剧/ },
    { name: '爱情', re: /爱情/ },
    { name: '科幻', re: /科幻/ },
    { name: '恐怖', re: /恐怖|惊悚/ },
    { name: '剧情', re: /剧情/ },
    { name: '战争', re: /战争/ },
    { name: '动画', re: /动画|动漫/ }
  ],
  电视剧: [
    { name: '国产', re: /国产|大陆/ },
    { name: '香港', re: /香港|港澳|港剧/ },
    { name: '台湾', re: /台湾|台剧/ },
    { name: '韩国', re: /韩国|韩剧/ },
    { name: '日本', re: /日本|日剧/ },
    { name: '欧美', re: /欧美|美剧/ },
    { name: '泰国', re: /泰国|泰剧/ },
    { name: '海外', re: /海外|其他/ }
  ],
  动漫: [
    { name: '国产', re: /国产|中国/ },
    { name: '日本', re: /日本|日韩/ },
    { name: '欧美', re: /欧美/ },
    { name: '港台', re: /港台/ },
    { name: '海外', re: /海外/ },
    { name: '动画电影', re: /电影/ },
    { name: '动画片', re: /动画片/ }
  ],
  综艺: [
    { name: '大陆', re: /大陆|国产/ },
    { name: '港台', re: /港台/ },
    { name: '日韩', re: /日韩/ },
    { name: '欧美', re: /欧美/ }
  ],
  体育: [
    { name: '足球', re: /足球/ },
    { name: '篮球', re: /篮球/ },
    { name: '网球', re: /网球/ },
    { name: '台球', re: /台球|斯诺克/ },
    { name: '其他', re: /其他|综合/ }
  ],
  短剧: [
    { name: '擦边短剧', re: /擦边/ },
    { name: '古装仙侠', re: /古装|仙侠/ },
    { name: '现代都市', re: /现代|都市/ },
    { name: '穿越年代', re: /穿越|年代/ },
    { name: '言情总裁', re: /言情|总裁/ },
    { name: '重生民国', re: /重生|民国/ },
    { name: '反转爽剧', re: /反转|爽剧/ },
    { name: '脑洞悬疑', re: /脑洞|悬疑/ },
    { name: '短剧', re: /短剧|微剧|竖屏/ }
  ],
  纪录片: [{ name: '纪录片', re: /纪录|记录|纪实/ }]
}

export function bucketOf(name: string): string | null {
  if (!name || CATEGORY_SKIP.test(name)) return null
  for (const { name: bucket, re } of BUCKETS) if (re.test(name)) return bucket
  return null
}

export function subOf(bucket: string, leafName: string): string {
  for (const { name, re } of SUBS[bucket] ?? []) if (re.test(leafName)) return name
  return leafName
}

function ancestry(leaf: SiteClass, byId: Map<string, SiteClass>): SiteClass[] {
  const chain: SiteClass[] = []
  let cur: SiteClass | undefined = leaf
  for (let depth = 0; cur && depth < 8; depth++) {
    chain.push(cur)
    if (cur.pid === '0') break
    cur = byId.get(cur.pid)
  }
  return chain
}

export interface CategoryLeaf {
  id: string
  bucket: string
  sub: string
  order: number
}

export function collectCategoryLeaves(classes: SiteClass[]): CategoryLeaf[] {
  const byId = new Map(classes.map((c) => [c.id, c]))
  const parents = new Set(classes.filter((c) => c.pid !== '0').map((c) => c.pid))
  const leaves: CategoryLeaf[] = []

  for (const leaf of classes) {
    if (parents.has(leaf.id)) continue
    const chain = ancestry(leaf, byId)
    if (chain.some((c) => CATEGORY_SKIP.test(c.name))) continue

    let bucket = chain.map((c) => bucketOf(c.name)).find((b): b is string => Boolean(b))
    const follow = LEAF_FOLLOWS_PARENT.find(
      (r) => r.leaf.test(leaf.name) && chain.some((c) => r.parent.test(c.name))
    )
    if (follow) bucket = follow.bucket
    if (!bucket) continue

    const sub = subOf(bucket, leaf.name)
    const rules = SUBS[bucket] ?? []
    const at = rules.findIndex((r) => r.name === sub)
    leaves.push({ id: leaf.id, bucket, sub, order: at < 0 ? rules.length : at })
  }
  return leaves
}

export function buildCategoryBuckets(
  trees: Array<{ siteKey: string; siteName: string; classes: SiteClass[] }>
): CategoryBucket[] {
  const grouped = new Map<
    string,
    Map<string, Map<string, { name: string; ids: Set<string>; order: number }>>
  >()

  for (const { siteKey, siteName, classes } of trees) {
    for (const leaf of collectCategoryLeaves(classes)) {
      const subs = grouped.get(leaf.bucket) ?? new Map()
      grouped.set(leaf.bucket, subs)
      const sitesOfSub = subs.get(leaf.sub) ?? new Map()
      subs.set(leaf.sub, sitesOfSub)
      const entry = sitesOfSub.get(siteKey) ?? {
        name: siteName,
        ids: new Set<string>(),
        order: leaf.order
      }
      for (const id of collectLeafIds(classes, leaf.id)) entry.ids.add(id)
      sitesOfSub.set(siteKey, entry)
    }
  }

  const buckets: CategoryBucket[] = []
  for (const [bucket, subs] of grouped) {
    const list: Array<CategorySub & { order: number }> = []
    for (const [name, sitesOfSub] of subs) {
      const sitesOf: CategorySiteIds[] = [...sitesOfSub.entries()]
        .filter(([, v]) => v.ids.size)
        .map(([siteKey, v]) => ({ siteKey, siteName: v.name, typeIds: [...v.ids] }))
      if (!sitesOf.length) continue
      list.push({
        name,
        sites: sitesOf,
        order: Math.min(...[...sitesOfSub.values()].map((v) => v.order))
      })
    }
    list.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name, 'zh-CN'))
    if (list.length) buckets.push({ name: bucket, subs: list.map(({ name, sites: s }) => ({ name, sites: s })) })
  }

  const byName = new Map(buckets.map((b) => [b.name, b]))
  const known = ORDER.filter((n) => byName.has(n)).map((n) => byName.get(n)!)
  const rest = buckets
    .filter((b) => !ORDER.includes(b.name))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  return [...known, ...rest]
}

/** 识别「电影解说 / 一口气看完 / 速看」这类二创短片，对齐 PC 端 */
const COMMENTARY_RE =
  /(\[?\s*(电影|影视|剧集|动漫|动画)?解说\s*\]?|一口气看完|几分钟看完|\d+分钟看完|分钟带你?看完|深度解说|影视速看|速看|剧情解说|影评解说)/i

export function isCommentaryTitle(name: string, typeName = ''): boolean {
  return COMMENTARY_RE.test(name) || /解说/.test(typeName)
}
