// A whole Kubernetes list read page by page with the continue token, up to a bound.

export const PAGE_SIZE = 500
const DEFAULT_MAX_PAGES = 10
const DEFAULT_PAGE_DEADLINE_MS = 15_000
/** The whole list stays under nginx's 60 s answer limit. */
const DEFAULT_BUDGET_MS = 45_000

type Page<T> = { items?: T[]; metadata?: { _continue?: string } }

function withDeadline<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(Object.assign(new Error('list page deadline'), { code: 'ETIMEDOUT' })), ms)
  })
  return Promise.race([p, deadline]).finally(() => clearTimeout(timer))
}

/**
 * Every item of a list, `maxPages` pages at most (the caller asks for PAGE_SIZE
 * items a page) and within `budgetMs` overall. `truncated` when the cluster
 * still had more.
 */
export async function listAll<T>(
  page: (cont?: string) => Promise<Page<T>>,
  maxPages = DEFAULT_MAX_PAGES,
  pageDeadlineMs = DEFAULT_PAGE_DEADLINE_MS,
  budgetMs = DEFAULT_BUDGET_MS,
  now: () => number = Date.now,
): Promise<{ items: T[]; truncated: boolean }> {
  const items: T[] = []
  const start = now()
  let cont: string | undefined
  for (let i = 0; i < maxPages; i++) {
    const left = budgetMs - (now() - start)
    if (i > 0 && left <= 0) return { items, truncated: true }
    const r = await withDeadline(page(cont), i > 0 ? Math.min(pageDeadlineMs, left) : pageDeadlineMs)
    items.push(...(r.items ?? []))
    cont = r.metadata?._continue || undefined
    if (!cont) return { items, truncated: false }
  }
  return { items, truncated: true }
}
