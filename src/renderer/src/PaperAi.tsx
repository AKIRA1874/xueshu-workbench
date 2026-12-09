import { useEffect, useRef, useState } from 'react'
import StreamText from './StreamText'
import ModuleModelPick from './ModuleModelPick'
import type { AppConfig, ModelSlot, PaperDoc } from './types'

type Msg = { role: 'user' | 'assistant'; content: string; error?: boolean; streaming?: boolean }

export interface PaperAiProps {
  doc: PaperDoc
  sectionId: string
  cfg?: AppConfig | null
  model?: ModelSlot | null
  onModel?: (slot: ModelSlot | null) => void
  onCfg?: (cfg: AppConfig) => void
  onInsert: (text: string) => void
  onClose: () => void
}

const QUICK = [
  { label: '这段怎么改', q: '请针对当前这一节，指出最需要改的三处，并给出改写后的段落。' },
  { label: '找论证漏洞', q: '请检查当前这一节的论证链：结论是否有证据支撑，哪里存在跳跃或过度概括？' },
  { label: '压缩一半', q: '把当前这一节压缩到原来一半左右的篇幅，保留核心论点和引用标记。' },
  { label: '补过渡句', q: '为当前这一节写 2-3 句与上一节衔接的过渡，语气保持学术写作。' }
]

/**
 * 论文页右侧 AI 对话：复用主对话的 user-row / assistant-row / StreamText，
 * 模型输出逐字落到消息里，不再等整段返回后一次性出现。
 */
export default function PaperAi({ doc, sectionId, cfg, model, onModel, onCfg, onInsert, onClose }: PaperAiProps): React.JSX.Element {
  const [msgs, setMsgs] = useState<Msg[]>([])
  const [input, setInput] = useState('')
  const [busy, setBusy] = useState(false)
  const listRef = useRef<HTMLDivElement | null>(null)
  const askRef = useRef('')
  const sec = doc.sections.find((s) => s.id === sectionId)

  useEffect(() => {
    listRef.current?.scrollTo({ top: listRef.current.scrollHeight, behavior: 'smooth' })
  }, [msgs, busy])

  useEffect(() => {
    setMsgs([])
    setInput('')
    setBusy(false)
    askRef.current = ''
    void window.api.abortPaper('ask')
    // 一篇论文一个对话，切文档不把上一份的问答复用过来
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [doc.id])

  useEffect(() => {
    const off = window.api.onPaperAskDelta((payload) => {
      if (!payload || !askRef.current || payload.askId !== askRef.current) return
      setMsgs((prev) => {
        const next = [...prev]
        for (let i = next.length - 1; i >= 0; i -= 1) {
          if (next[i].role === 'assistant') {
            next[i] = { ...next[i], content: payload.text, streaming: true }
            break
          }
        }
        return next
      })
    })
    return off
  }, [])

  const ask = async (q?: string): Promise<void> => {
    const question = String(q ?? input).trim()
    if (!question || busy) return
    const history = msgs
      .filter((m) => m.content.trim() && !m.error)
      .map((m) => ({ role: m.role, content: m.content }))
    const askId = `ask-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`
    askRef.current = askId
    setMsgs((v) => [
      ...v,
      { role: 'user', content: question },
      { role: 'assistant', content: '', streaming: true }
    ])
    setInput('')
    setBusy(true)
    try {
      const res = await window.api.paperAsk({
        doc,
        question,
        sectionId,
        history,
        model: model ?? undefined,
        askId
      })
      setMsgs((v) => {
        const next = [...v]
        for (let i = next.length - 1; i >= 0; i -= 1) {
          if (next[i].role !== 'assistant') continue
          next[i] = res.ok && res.text
            ? { role: 'assistant', content: res.text, streaming: false }
            : {
                role: 'assistant',
                content: next[i].content || res.error || '请求失败',
                error: !next[i].content,
                streaming: false
              }
          break
        }
        return next
      })
    } catch (e) {
      const text = e instanceof Error ? e.message : String(e)
      setMsgs((v) => {
        const next = [...v]
        for (let i = next.length - 1; i >= 0; i -= 1) {
          if (next[i].role !== 'assistant') continue
          next[i] = next[i].content
            ? { ...next[i], streaming: false }
            : { role: 'assistant', content: text, error: true, streaming: false }
          break
        }
        return next
      })
    } finally {
      askRef.current = ''
      setBusy(false)
    }
  }

  return (
    <aside className="pp-ai">
      <div className="pp-ai-head">
        <span className="pp-ai-title">AI 助手</span>
        <span className="pp-ai-ctx" title={sec?.title ?? '全文'}>
          {sec ? `当前：${sec.title}` : '当前：全文'}
        </span>
        <button className="pp-ai-x" onClick={onClose} title="收起侧栏">
          ×
        </button>
      </div>
      {cfg && onModel && (
        <div className="pp-ai-model">
          <ModuleModelPick
            cfg={cfg}
            value={model ?? null}
            fallback={cfg.defaults.paper}
            label="本次模型"
            onChange={onModel}
            onCfg={onCfg}
          />
        </div>
      )}

      <div className="pp-ai-list" ref={listRef}>
        {msgs.length === 0 && (
          <div className="pp-ai-empty">
            <p>不用切模块，直接问。回答可以一键插回当前节。</p>
            <div className="pp-ai-quick">
              {QUICK.map((x) => (
                <button key={x.label} onClick={() => void ask(x.q)} disabled={busy}>
                  {x.label}
                </button>
              ))}
            </div>
          </div>
        )}
        {msgs.map((m, i) =>
          m.role === 'user' ? (
            <div key={i} className="user-row">
              <div className="user-bubble">{m.content}</div>
            </div>
          ) : (
            <div key={i} className="assistant-row">
              <div className="assistant-card">
                {m.error ? (
                  <div className="msg-error">{m.content}</div>
                ) : m.content ? (
                  <StreamText text={m.content} streaming={m.streaming} />
                ) : m.streaming ? (
                  <div className="md thinking">思考中</div>
                ) : null}
                {!m.streaming && !m.error && m.content.trim() && (
                  <div className="msg-acts">
                    <button className="sn-mini" onClick={() => onInsert(m.content)} title="追加到当前节末尾">
                      插入本节
                    </button>
                    <button
                      className="sn-mini"
                      onClick={() => {
                        void navigator.clipboard.writeText(m.content)
                      }}
                    >
                      复制
                    </button>
                  </div>
                )}
              </div>
            </div>
          )
        )}
      </div>

      <div className="pp-ai-input">
        <textarea
          value={input}
          placeholder={sec ? `针对「${sec.title}」提问…` : '针对全文提问…'}
          rows={3}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              void ask()
            }
          }}
        />
        <div className="pp-ai-send">
          <span>Enter 发送 · Shift+Enter 换行</span>
          {busy ? (
            <button className="pp-btn" onClick={() => void window.api.abortPaper('ask')}>
              停止
            </button>
          ) : (
            <button className="pp-btn primary" disabled={!input.trim()} onClick={() => void ask()}>
              发送
            </button>
          )}
        </div>
      </div>
    </aside>
  )
}
