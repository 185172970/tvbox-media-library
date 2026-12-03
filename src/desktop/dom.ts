/**
 * 零依赖轻量 HTML 选择器封装（基于浏览器原生 DOMParser）。
 * 替代体积庞大的 cheerio + parse5 依赖，满足网页规则站搜索、详情与连通性测试需求。
 */

export class DomSelection {
  readonly nodes: Element[]

  constructor(nodes: Element[]) {
    this.nodes = nodes
  }

  get length(): number {
    return this.nodes.length
  }

  first(): DomSelection {
    return new DomSelection(this.nodes.length ? [this.nodes[0]] : [])
  }

  slice(start: number, end?: number): DomSelection {
    return new DomSelection(this.nodes.slice(start, end))
  }

  each(fn: (index: number, el: Element) => void): this {
    for (let i = 0; i < this.nodes.length; i++) {
      fn(i, this.nodes[i])
    }
    return this
  }

  find(selector: string): DomSelection {
    const sel = (selector ?? '').trim()
    if (!sel) return new DomSelection([])
    const seen = new Set<Element>()
    const out: Element[] = []
    for (const node of this.nodes) {
      try {
        for (const hit of Array.from(node.querySelectorAll(sel))) {
          if (!seen.has(hit)) {
            seen.add(hit)
            out.push(hit)
          }
        }
      } catch {
        // 站点规则含非标准选择器时静默跳过
      }
    }
    return new DomSelection(out)
  }

  text(): string {
    return this.nodes.map((n) => n.textContent ?? '').join('')
  }

  html(): string | null {
    return this.nodes[0]?.innerHTML ?? null
  }

  outerHtml(): string {
    return this.nodes[0]?.outerHTML ?? ''
  }

  attr(name: string): string | undefined {
    const first = this.nodes[0]
    if (!first) return undefined
    const val = first.getAttribute(name)
    return val === null ? undefined : val
  }
}

export interface DomQuery {
  (target: string | Element | DomSelection): DomSelection
  root(): DomSelection
  html(target: DomSelection): string
}

export function loadHtml(html: string): DomQuery {
  const parser = new DOMParser()
  const doc = parser.parseFromString(html || '', 'text/html')

  const query = ((target: string | Element | DomSelection): DomSelection => {
    if (target instanceof DomSelection) return target
    if (typeof target === 'string') {
      const sel = target.trim()
      if (!sel) return new DomSelection([])
      try {
        return new DomSelection(Array.from(doc.querySelectorAll(sel)))
      } catch {
        return new DomSelection([])
      }
    }
    return target ? new DomSelection([target]) : new DomSelection([])
  }) as DomQuery

  query.root = () => new DomSelection(doc.documentElement ? [doc.documentElement] : [])
  query.html = (sel: DomSelection) => sel.outerHtml()

  return query
}
