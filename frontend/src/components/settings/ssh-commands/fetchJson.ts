// The SWR fetcher the SSH settings cards share: the JSON body of a 2xx
// answer, an `HTTP <status>` error otherwise, so SWR reports it as `error`.
export function fetchJson<T>(url: string): Promise<T> {
  return fetch(url).then(r => {
    if (!r.ok) throw new Error(`HTTP ${r.status}`)

    return r.json()
  })
}
