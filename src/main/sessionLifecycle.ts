import type { AppConfig } from './config.ts'
import { sessionImpactOf } from '../shared/configDiff.ts'

/** 重建只换外壳：保留真实会话 id、完整历史和运行状态。 */
export interface ReconfigurableSession {
  messages: unknown[]
  setThinking(level: string): void | Promise<void>
  /** Authorization changes apply immediately, including while a confirmation or turn is pending. */
  setPermission?(mode: AppConfig['permission']): void
  captureRuntimeState?(): unknown
  dispose?(): void | Promise<void>
}

export type ConfigApplyAction = 'none' | 'keep' | 'hot' | 'rebuild' | 'deferred'

type Busy = boolean | (() => boolean)

export interface SessionRef<T extends ReconfigurableSession> {
  session: T | null
  activeId: string | null
  busy?: Busy
  /** 每次开始一轮就递增；即使这一轮在重建完成前已经结束，也不能采用旧历史。 */
  turnRevision?: () => number
}

export interface ApplyConfigInput<T extends ReconfigurableSession> extends SessionRef<T> {
  prev: AppConfig
  next: AppConfig
  busy: Busy
}

export type SessionRebuild<T extends ReconfigurableSession> = (
  cfg: AppConfig,
  history: unknown[],
  sessionId: string,
  carry?: unknown,
  restoreSettings?: boolean
) => Promise<T>

export interface ApplyResult<T extends ReconfigurableSession> {
  action: ConfigApplyAction
  session: T | null
}

interface Pending<T> {
  prev: AppConfig
  next: AppConfig
  session: T
  activeId: string
}

export class SessionLifecycle<T extends ReconfigurableSession> {
  /** 重建成功前保留队列；新配置替换目标，但仍相对原会话配置判定。 */
  private pending: Pending<T> | null = null
  private handoffs = new Map<string, Promise<unknown>>()
  private admissions = new Map<string, number>()

  constructor(private readonly rebuild: SessionRebuild<T>) {}

  isAdmitted(id: string | null): boolean {
    return Boolean(id && this.admissions.get(id))
  }

  /** Include publication and old-instance disposal in the same per-session handoff. */
  handoff<R>(id: string | null, operation: () => Promise<R>): Promise<R> {
    if (!id) return operation()
    const previous = this.handoffs.get(id)
    const work = previous ? previous.then(operation, operation) : operation()
    this.handoffs.set(id, work)
    void work.then(() => {
      if (this.handoffs.get(id) === work) this.handoffs.delete(id)
    }, () => {
      if (this.handoffs.get(id) === work) this.handoffs.delete(id)
    })
    return work
  }

  /** Observe the current owner without queuing a second rebuild after its failure. */
  waitForHandoff(id: string | null): Promise<void> | undefined {
    const pending = id ? this.handoffs.get(id) : undefined
    return pending?.then(() => this.waitForHandoff(id))
  }

  /** Already admitted work makes configuration defer; later work awaits publication. */
  run<R>(id: string | null, operation: () => R | Promise<R>): Promise<R> {
    const pending = id ? this.handoffs.get(id) : undefined
    if (pending) return pending.then(() => this.run(id, operation))
    if (id) this.admissions.set(id, (this.admissions.get(id) ?? 0) + 1)
    let work: Promise<R>
    try { work = Promise.resolve(operation()) } catch (error) { work = Promise.reject(error) }
    return work.finally(() => {
      if (!id) return
      const remaining = (this.admissions.get(id) ?? 1) - 1
      if (remaining) this.admissions.set(id, remaining)
      else this.admissions.delete(id)
    })
  }

  get pendingConfig(): AppConfig | null {
    return this.pending?.next ?? null
  }

  async applyConfig(input: ApplyConfigInput<T>): Promise<ApplyResult<T>> {
    const { next, session, activeId } = input
    const previous = this.pending
    this.pending = null
    if (!session || !activeId) return { action: 'none', session }
    // Compare the last requested config too: reverting a queued change to its original
    // baseline must restore the live policy even when no rebuild remains necessary.
    if (input.prev.permission !== next.permission) session.setPermission?.(next.permission)
    const prev = previous?.session === session && previous.activeId === activeId ? previous.prev : input.prev
    const impact = sessionImpactOf(prev, next)
    if (impact === 'keep') return { action: 'keep', session }
    const request = { prev, next, session, activeId }
    this.pending = request
    const isBusy = () => typeof input.busy === 'function' ? input.busy() : input.busy
    if (isBusy()) return { action: 'deferred', session }
    if (impact === 'hot') {
      await session.setThinking(String(next.defaults?.chat?.thinking ?? next.runtime?.thinkingLevel ?? 'medium'))
      if (this.pending !== request) return { action: 'deferred', session }
      this.pending = null
      return { action: 'hot', session }
    }
    const revision = input.turnRevision?.()
    const history = session.messages
    const carry = session.captureRuntimeState?.()
    const settingsOf = (cfg: AppConfig) => JSON.stringify([
      cfg.defaults?.chat?.providerId ?? cfg.activeModel?.providerId,
      cfg.defaults?.chat?.modelId ?? cfg.activeModel?.modelId,
      cfg.defaults?.chat?.thinking ?? cfg.runtime?.thinkingLevel
    ])
    const built = await this.rebuild(next, history, activeId, carry, settingsOf(prev) === settingsOf(next))
    // 新配置/另一轮迁移已经接管时，旧请求既不能覆盖新配置，也不能重新排队。
    if (this.pending !== request || isBusy() || input.turnRevision?.() !== revision) {
      await built.dispose?.()
      return { action: 'deferred', session }
    }
    this.pending = null
    return { action: 'rebuild', session: built }
  }

  /** 一轮结束后重试；忙碌状态与轮次都必须在异步重建后重新检查。 */
  async applyPending(ref: SessionRef<T>): Promise<ApplyResult<T>> {
    const pending = this.pending
    if (!pending) return { action: 'none', session: ref.session }
    if (pending.session !== ref.session || pending.activeId !== ref.activeId) {
      this.pending = null
      return { action: 'none', session: ref.session }
    }
    return this.applyConfig({ ...ref, prev: pending.prev, next: pending.next, busy: ref.busy ?? false })
  }
}
