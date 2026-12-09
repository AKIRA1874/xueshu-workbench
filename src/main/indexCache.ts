/**
 * 侧栏索引的进程内缓存。
 * 之前每次 workbench:index 都把三个目录全量 readdir + 逐文件 stat/解析一遍；
 * 现在按「项目 / 会话 / 译文 / 论文」四段各自缓存，谁写盘谁失效，索引只重算变化的那一段。
 * 失效时同时通知界面（变更通知），不必等用户手动刷新。
 */
export type IndexSection = 'projects' | 'sessions' | 'docs' | 'papers'

const cache = new Map<IndexSection, unknown>()
let listener: ((section: IndexSection | 'all') => void) | null = null

/** 主进程启动时注册一次：把失效变成一次变更通知 */
export function onIndexInvalidated(fn: (section: IndexSection | 'all') => void): void {
  listener = fn
}

export function invalidateIndex(section?: IndexSection): void {
  if (section) cache.delete(section)
  else cache.clear()
  listener?.(section ?? 'all')
}

export async function cachedIndex<T>(section: IndexSection, load: () => Promise<T>): Promise<T> {
  if (cache.has(section)) return cache.get(section) as T
  const data = await load()
  cache.set(section, data)
  return data
}
