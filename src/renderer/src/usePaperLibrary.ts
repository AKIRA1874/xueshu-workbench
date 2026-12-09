import { useEffect, useState } from 'react'
import type { BookHit, BookMeta } from './types'

export function usePaperLibrary(openId: string) {
  const [books, setBooks] = useState<BookMeta[]>([])
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<BookHit[]>([])
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')

  useEffect(() => {
    let active = true
    void window.api.libraryList().catch(() => []).then((items) => { if (active) setBooks(items) })
    return () => { active = false }
  }, [openId])

  const importBooks = async (paths?: string[]): Promise<void> => {
    setBusy(true)
    setMessage('')
    try {
      const result = paths ? await window.api.libraryImportPaths(paths) : await window.api.libraryImport()
      if (!('canceled' in result) || !result.canceled) {
        setBooks(await window.api.libraryList())
        setMessage(result.added.length
          ? `已加入 ${result.added.length} 本${result.errors.length ? `，${result.errors.length} 个失败` : ''}`
          : result.errors[0] || '没有导入任何文件')
      }
    } finally {
      setBusy(false)
    }
  }

  const search = async (): Promise<void> => {
    const q = query.trim()
    if (q.length < 2) {
      setHits([])
      setMessage('至少输入 2 个字')
      return
    }
    setBusy(true)
    try {
      setHits(await window.api.librarySearch({ query: q, limit: 24 }))
    } finally {
      setBusy(false)
    }
  }

  const context = async (hit: BookHit): Promise<void> => {
    setQuery(hit.text.slice(0, 30))
    const result = await window.api.libraryRead({ id: hit.bookId, index: Math.max(0, hit.index - 2), count: 6 })
    if (result.ok) setMessage(result.text.slice(0, 500))
  }

  const remove = async (id: string): Promise<void> => {
    if (await window.api.libraryRemove(id)) setBooks(await window.api.libraryList())
  }

  return { books, query, hits, busy, message, setQuery, importBooks, search, context, remove }
}

export type PaperLibrary = ReturnType<typeof usePaperLibrary>
