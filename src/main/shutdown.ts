/** Structural host boundary: ChatSession satisfies this without importing the engine. */
export interface ShutdownRuntime {
  abort(): void | Promise<void>
  dispose(): void | Promise<void>
}

export interface ShutdownDrainOptions {
  /** Include runtimes retained across task switches until their host finalizers finish. */
  getRuntimes(): Iterable<ShutdownRuntime>
  /** Full host jobs, including the final transcript projection after SDK settlement. */
  getFinalizers(): Iterable<PromiseLike<unknown>>
  /** Return the actual current promise; drain resamples it after each finalizer. */
  getPersistChain(): PromiseLike<unknown>
  cancelConfirms(): void | Promise<void>
  disposeMcp(): void | Promise<void>
  /** Errors from host chains whose public tails deliberately swallow rejections. */
  getFailures?(): Iterable<unknown>
  timeoutMs?: number
}

export interface ShutdownDrainResult {
  runtimeCount: number
  finalizerCount: number
}
export interface ShutdownFailure {
  stage: string
  error: unknown
}

export class ShutdownDrainError extends AggregateError {
  readonly code = 'SHUTDOWN_DRAIN_FAILED'
  constructor(readonly failures: readonly ShutdownFailure[]) {
    super(failures.map((failure) => failure.error), `退出收尾失败：${failures.map((failure) => failure.stage).join('、')}`)
    this.name = 'ShutdownDrainError'
  }
}

export class ShutdownTimeoutError extends Error {
  readonly code = 'SHUTDOWN_TIMEOUT'
  constructor(readonly timeoutMs: number, readonly pending: readonly string[],
    /** Timeout does not cancel persistence. Keep the process alive and observe this completion. */
    readonly completion: Promise<ShutdownDrainResult>) {
    super(`退出收尾超时（${timeoutMs}ms），退出未获准；仍需等待：${pending.join('、') || '收尾检查'}`)
    this.name = 'ShutdownTimeoutError'
  }
}

/**
 * The host must close its IPC/runtime-creation admission gate before calling this helper.
 * Success alone permits quitting. On timeout/failure, keep before-quit prevented; never
 * turn a deadline into permission to exit while SDK commits or host writes remain alive.
 */
export function drainBeforeQuit(options: ShutdownDrainOptions): Promise<ShutdownDrainResult> {
  const timeoutMs = options.timeoutMs ?? 15_000
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return Promise.reject(new RangeError('退出收尾超时必须为正数'))
  const pending = new Set<string>()
  const runtimes = new Set<ShutdownRuntime>()
  const finalizers = new Set<PromiseLike<unknown>>()
  const failures: ShutdownFailure[] = []
  const observe = async (stage: string, operation: () => unknown): Promise<void> => {
    pending.add(stage)
    try { await operation() }
    catch (error) { failures.push({ stage, error }) }
    finally { pending.delete(stage) }
  }
  const read = <T>(stage: string, operation: () => T, fallback: T): T => {
    try { return operation() }
    catch (error) { failures.push({ stage, error }); return fallback }
  }
  const readRuntimes = () => read('读取存活会话', () => [...options.getRuntimes()], [] as ShutdownRuntime[])
  const readFinalizers = () => read('读取宿主收尾任务', () => [...options.getFinalizers()], [] as PromiseLike<unknown>[])
  const emptyChain = Promise.resolve()
  const readPersistChain = () => read('读取持久化链', () => options.getPersistChain(), emptyChain as PromiseLike<unknown>)

  const converge = async (): Promise<void> => {
    for (;;) {
      const freshRuntimes = readRuntimes().filter((runtime) => !runtimes.has(runtime))
      // Invoke every abort before waiting for disposal, including idle/previous owners.
      const stopped = freshRuntimes.map((runtime) => {
        runtimes.add(runtime)
        const index = runtimes.size
        return { runtime, index, abort: observe(`会话${index}中止`, () => runtime.abort()) }
      })
      const freshFinalizers = readFinalizers().filter((job) => !finalizers.has(job))
      const observedFinalizers = freshFinalizers.map((job) => {
        finalizers.add(job)
        return observe(`宿主收尾${finalizers.size}`, () => job)
      })
      await Promise.all([...observedFinalizers, ...stopped.map(async ({ runtime, index, abort }) => {
        await abort
        await observe(`会话${index}释放`, () => runtime.dispose())
      })])
      const chain = readPersistChain()
      await observe('持久化链', () => chain)
      // Finalizers can replace persistChain or register another finalizer while settling.
      await Promise.resolve()
      if (readRuntimes().some((runtime) => !runtimes.has(runtime)) ||
        readFinalizers().some((job) => !finalizers.has(job)) || readPersistChain() !== chain) continue
      return
    }
  }

  const completion = (async (): Promise<ShutdownDrainResult> => {
    const confirmations = observe('取消所有确认', () => options.cancelConfirms())
    await converge()
    await confirmations
    // Confirm cancellation callbacks may themselves register a finalizer/write.
    await converge()
    await observe('MCP释放', () => options.disposeMcp())
    await converge()
    for (const error of read('读取宿主失败', () => [...(options.getFailures?.() ?? [])], [] as unknown[])) {
      failures.push({ stage: '宿主持久化或收尾', error })
    }
    if (failures.length) throw new ShutdownDrainError(failures)
    return { runtimeCount: runtimes.size, finalizerCount: finalizers.size }
  })()

  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new ShutdownTimeoutError(timeoutMs, [...pending], completion)), timeoutMs)
    // This observer also consumes a late rejection after a deadline; the error still
    // remains available to the caller through ShutdownTimeoutError.completion.
    void completion.then((result) => { clearTimeout(timer); resolve(result) }, (error) => { clearTimeout(timer); reject(error) })
  })
}
