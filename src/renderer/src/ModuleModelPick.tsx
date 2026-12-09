import { Select } from './ui'
import { useState } from 'react'
import type { AppConfig, ModelSlot, ProviderModel, ThinkingLevel } from './types'
import ModelPicker from './ModelPicker'

/**
 * 模块内的小型模型选择器：翻译页 / 论文页各放一个。
 * 不再自己实现一套下拉 —— 直接复用 ModelPicker（紧凑形态），
 * 保证「供应商 → 模型名」的结构在所有入口一致。
 * 空值 = 跟随默认；只覆盖本模块这一次，不动设置里的功能模型默认值。
 */
export default function ModuleModelPick(props: {
  cfg: AppConfig
  value: ModelSlot | null
  fallback: ModelSlot
  label: string
  onChange: (slot: ModelSlot | null) => void
  onCfg?: (cfg: AppConfig) => void
  onManage?: () => void
}): React.JSX.Element {
  const { cfg, value, fallback, label, onChange, onCfg, onManage } = props
  const [adding, setAdding] = useState(false)
  const [newId, setNewId] = useState('')
  const [pid, setPid] = useState(cfg.providers.filter((p) => p.enabled)[0]?.id ?? '')
  const [err, setErr] = useState('')

  const add = async (): Promise<void> => {
    const id = newId.trim()
    const provider = cfg.providers.find((p) => p.id === pid)
    if (!id || !provider) return
    if (provider.models.some((m) => m.id === id)) {
      onChange({ providerId: pid, modelId: id, thinking: value?.thinking })
      setAdding(false)
      return
    }
    const model: ProviderModel = {
      id,
      label: id,
      kind: 'chat',
      enabled: true,
      source: 'manual',
      addedAt: Date.now(),
      contextWindow: 0,
      maxOutput: 0,
      vision: false,
      tools: true,
      reasoning: false,
      reasoningDialect: 'none',
      capsSource: 'manual'
    }
    const providers = cfg.providers.map((p) => (p.id === pid ? { ...p, models: [...p.models, model] } : p))
    try {
      const saved = await window.api.saveConfig({ providers } as never)
      onCfg?.(saved)
      onChange({ providerId: pid, modelId: id, thinking: value?.thinking })
      setNewId('')
      setErr('')
      setAdding(false)
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e))
    }
  }

  return (
    <div className="mod-model" title={`${label}：本模块这次使用的模型`}>
      <ModelPicker
        compact
        cfg={cfg}
        value={value ? { providerId: value.providerId, modelId: value.modelId } : null}
        fallback={{ providerId: fallback.providerId, modelId: fallback.modelId }}
        onPick={(ref) => onChange({ ...ref, thinking: value?.thinking })}
        onManage={() => onManage?.()}
        thinking={(value?.thinking as AppConfig['runtime']['thinkingLevel']) ?? undefined}
        onThinking={(level: ThinkingLevel | AppConfig['runtime']['thinkingLevel']) =>
          onChange({
            providerId: value?.providerId ?? fallback.providerId,
            modelId: value?.modelId ?? fallback.modelId,
            thinking: level as ThinkingLevel
          })
        }
      />
      <button
        className={`mod-model-add ${adding ? 'on' : ''}`}
        title="直接添加一个模型 id（接口没返回也能用）"
        onClick={() => {
          setAdding((v) => !v)
          setErr('')
          if (!pid) setPid(cfg.providers.filter((p) => p.enabled)[0]?.id ?? '')
        }}
      >
        ＋
      </button>
      {adding && (
        <div className="mod-model-new">
          <div className="mmn-title">添加自定义模型</div>
          <Select className="mmn-provider" value={pid} onChange={(e) => setPid(e.target.value)}>
            {cfg.providers
              .filter((p) => p.enabled)
              .map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name || p.id}
                </option>
              ))}
          </Select>
          <input
            className="mmn-input"
            autoFocus
            placeholder="模型 id，例如 deepseek-v4.1"
            value={newId}
            onChange={(e) => setNewId(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void add()
              if (e.key === 'Escape') setAdding(false)
            }}
          />
          {err && <div className="mmn-err">{err}</div>}
          <div className="mmn-acts">
            <button onClick={() => setAdding(false)}>取消</button>
            <button className="primary" onClick={() => void add()} disabled={!newId.trim() || !pid}>
              添加并使用
            </button>
          </div>
        </div>
      )}
    </div>
  )
}


