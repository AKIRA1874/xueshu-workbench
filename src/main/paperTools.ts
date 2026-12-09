import type { AgentTool } from '@earendil-works/pi-agent-core'
import { obj, opt, str } from '@earendil-works/pi-schema'

/**
 * 论文写作时给模型的只读工具集：术语、证据、别的章节、大纲。
 * 单独放一个文件，方便不启 electron 也能单测。
 */

export interface PaperToolCtx {
  evidence: string
  glossary: { src: string; dst: string }[]
  sections: { title: string; content: string }[]
  outline: string
  refs: string
}

function textOf(text: string, details: Record<string, unknown> = {}) {
  return { content: [{ type: 'text' as const, text }], details, structuredContent: details as never }
}

export function paperTools(ctx: PaperToolCtx): AgentTool<any>[] {
  return [
    {
      name: 'read_glossary',
      label: '查术语表',
      description: '按关键词查作者定下的译法/术语。写作时提到这些概念必须用表里的译法。',
      parameters: obj({ query: opt(str({ description: '关键词，留空返回全部' })) }),
      execute: async (_id: string, params: { query?: string }) => {
        const q = String(params?.query ?? '')
          .trim()
          .toLowerCase()
        const hits = ctx.glossary
          .filter((g) => !q || g.src.toLowerCase().includes(q) || g.dst.toLowerCase().includes(q))
          .slice(0, 40)
        if (!hits.length) return textOf('术语表里没有匹配项。', { count: 0 })
        return textOf(hits.map((g) => `${g.src} → ${g.dst}`).join('\n'), { count: hits.length })
      }
    },
    {
      name: 'read_evidence',
      label: '读证据',
      description: '读本节挂着的译文段 / 素材原文。写作时的事实与数据以它为准。',
      parameters: obj({}),
      execute: async () => textOf(ctx.evidence || '本节没有挂证据。', { chars: ctx.evidence.length })
    },
    {
      name: 'read_section',
      label: '读其他章节',
      description: '读其他章节已经写好的正文片段，用来保持术语、符号、结论一致。不给标题就返回相关章节。',
      parameters: obj({ title: opt(str({ description: '章节标题，可只给一部分' })) }),
      execute: async (_id: string, params: { title?: string }) => {
        const q = String(params?.title ?? '').trim()
        const hits = ctx.sections.filter((s) => !q || s.title.includes(q))
        if (!hits.length) return textOf('没有找到对应章节。', { count: 0 })
        const body = hits
          .slice(0, 3)
          .map((s) => `## ${s.title}\n${s.content.trim().slice(0, 1500) || '（还没写）'}`)
          .join('\n\n')
        return textOf(body, { count: hits.length })
      }
    },
    {
      name: 'read_outline',
      label: '读大纲',
      description: '读全文大纲与文献表，确认本节位置和可引用的 key。',
      parameters: obj({}),
      execute: async () => textOf(`大纲：\n${ctx.outline}\n\n文献：\n${ctx.refs || '（空）'}`, { chars: ctx.outline.length })
    }
  ]
}
