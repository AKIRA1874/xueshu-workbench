/**
 * 测试用的最小浏览器环境：渲染进程组件在渲染期间会读 localStorage、window、navigator。
 * 只实现「读取不报错、写入留在内存里」这一层，不做布局，也不派发事件。
 */
export function installBrowserGlobals() {
  if (typeof globalThis.localStorage === 'undefined') {
    const mem = new Map()
    globalThis.localStorage = {
      getItem: (k) => (mem.has(k) ? mem.get(k) : null),
      setItem: (k, v) => void mem.set(String(k), String(v)),
      removeItem: (k) => void mem.delete(k),
      clear: () => mem.clear(),
      key: (i) => [...mem.keys()][i] ?? null,
      get length() {
        return mem.size
      }
    }
  }
  if (typeof globalThis.window === 'undefined') {
    const win = {
      localStorage: globalThis.localStorage,
      setTimeout: (fn, ms, ...args) => setTimeout(fn, ms, ...args),
      clearTimeout: (id) => clearTimeout(id),
      setInterval: (fn, ms, ...args) => setInterval(fn, ms, ...args),
      clearInterval: (id) => clearInterval(id),
      requestAnimationFrame: (fn) => setTimeout(() => fn(Date.now()), 0),
      cancelAnimationFrame: (id) => clearTimeout(id),
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      innerWidth: 1600,
      innerHeight: 940,
      api: new Proxy(
        {},
        {
          get: (_target, name) => {
            if (name === 'then') return undefined
            // 事件订阅返回退订函数；其余一律返回挂起的 Promise，组件渲染期间不会被 resolve
            if (name.startsWith('on')) return () => undefined
            return () => new Promise(() => undefined)
          }
        }
      ),
      confirm: () => false
    }
    globalThis.window = win
    globalThis.document = { title: '', body: { classList: { add() {}, remove() {} } }, getElementById: () => null, querySelector: () => null }
    globalThis.navigator ??= { language: 'zh-CN', clipboard: { writeText: async () => undefined } }
  }
}

/** 把渲染结果里所有标签之间的文字拼出来，断言文案用 */
export function textOf(html) {
  return String(html ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
}
