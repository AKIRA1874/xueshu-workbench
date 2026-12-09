#!/usr/bin/env node
// Offline, isolated, sequential acceptance for ledger section 15. No production edits.
// node --experimental-strip-types scripts/pi-migration-matrix.mjs --list
// node --experimental-strip-types scripts/pi-migration-matrix.mjs --scenario M-08,M-17 --out ABSOLUTE_NEW_DIRECTORY
// node --experimental-strip-types scripts/pi-migration-matrix.mjs --all --out ABSOLUTE_NEW_DIRECTORY
// --merge accepts only this runner's structured reports, validates their evidence and
// current source fingerprint, and recomputes coverage. It never imports old text logs.
import { promises as fs, writeFileSync, createReadStream } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createHash, randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import { performance } from 'node:perf_hooks'
import { runOwnedProcess } from './verify-packaged-pointer-isolation.mjs'

const script = fileURLToPath(import.meta.url)
const repository = path.resolve(path.dirname(script), '..')
export const SCHEMA = 'pi-migration-matrix/v1'
const hash = (bytes) => createHash('sha256').update(bytes).digest('hex')
const json = (file, value) => fs.writeFile(file, JSON.stringify(value, null, 2) + '\n')
const failure = (error) => ({ name: error?.name ?? 'Error', message: error?.message ?? String(error), stack: error?.stack })
const TOOL_ONLY = new Set(['configSecrets', 'sessionLifecycle', 'piPolicyResources', 'taskResources', 'mcpResourcesPolicy', 'piContextEvidence', 'transcriptUiConsistency', 'requestReceipts', 'piStoreProjection', 'piUiIdentity', 'piSessionMigration', 'piSessionMigrationIpc', 'piSessionRollback', 'piTaskResources', 'academicArtifactVerification', 'rendererTaskControls', 'mcpResourceTools', 'piMigrationMatrix.integration', 'piSessionUsageCompatibility', 'piSessionStore'])
const test = (file, names, contract) => ({ kind: 'tests', file: `tests/${file}.test.mjs`, names, contract,
  modelKind: TOOL_ONLY.has(file) ? 'tool-only' : ['academicTaskTools.integration', 'academicToolRecovery'].includes(file) ? 'domain-service-substitute' : ['academicSummaryContract', 'piRuntimeAuth', 'piStreamSafety'].includes(file) ? 'inline-stream-substitute' : 'fakeModel-stream-substitute' })
const disk = (id, contract, negative = false) => ({ kind: 'disk', id, contract, negative })
const item = (id, title, input, checks, gaps = [], handoff = null) => ({ id, title, input, checks, gaps, handoff })
const branchSummaryContract = test('academicSummaryContract', [
  'D05 oversized branch evidence fails closed with no summary fallback or node change',
  'D05 tree extension cannot bypass the academic contract or mutate the SDK navigation boundary',
  'D05 cancellation rejects a late successful provider reply before the SDK can switch nodes',
  'D05 metadata-only branch uses a bounded extractive SDK hook without dispatching a model'
], '分支证据超限、扩展篡改、取消后迟到成功均不切换节点；纯metadata摘要不发送模型请求。')
const compactionDeadlineContract = test('sdkCompactionDeadline', [
  'D01 real SDK compaction provider deadline preserves disk history and reopens without replay or a false checkpoint'
], '真实SDK压缩的provider超时失败保留历史、叶节点和checkpoint；磁盘重开继续不重放，失败尝试收据与账本恰好结算一次；provider流为确定性替身。')

// Each selector is an actual assertion contract, not a claim that a whole file covers
// a ledger row. Unimplemented combinations stay explicit even when selectors pass.
export const MATRIX = [
  item('M-01', '生产高层身份', '实际注册的 main IPC new/send/activate 固定任务；替身回答。', [
    test('taskHostComposition', ['construction', 'ready', 'event'].map((failure) => `A02 actual production factory ${failure} failure releases the SDK writer without legacy replay`), '实际生产factory构造、ready及事件回调失败均释放SDK writer，不回放旧引擎且模型请求为零。'),
    test('taskMainIpc', ['Pi actual new/send/activate uses durable SDK history and a single metadata-only Store projection'], '实际生产处理器构造 SDK 会话、返回事件、重开磁盘，Store只存元数据。'),
    test('sessionMetadataIpc', [false, true].map((switchModel) => `metadata actual IPC/factory: first-turn automatic title → ${switchModel ? 'bridge-a to bridge-b → ' : ''}second send persists without CAS conflict`), '实际IPC/factory自动标题后两轮发送、显式模型切换、磁盘重开和关闭排空均成功；请求为替身。'),
    test('piRuntimeAuth', [
      ...[false, true].map((stored) => `A05 real ModelRuntime missing host key never dispatches another account (stored credential=${stored})`),
      'A05 real ModelRuntime keeps the host key authoritative over stale SDK credentials and refreshes after removal',
      'A05 host custom accounts ignore stale SDK OAuth records without attempting a refresh',
      'A05 builtin credential identity survives ambient competition and unusable stored keys never use ambient auth',
      'A05 explicit provider identity never resolves a neighboring account on the same endpoint',
      'A05 unavailable builtin selection cannot become an adhoc account',
      'A05 adhoc missing credentials fail before dispatch while explicit keyless Ollama remains supported'
    ], '真实ModelRuntime与隔离凭据存储坚持所选账户身份，缺key不借用SDK/环境/邻账户；仅provider传输为内联流替身。'),
    test('piStreamSafety', [
      ...['error', 'throw'].map(kind => `A05 provider ${kind} is clean before SDK history, UI, TaskRun, logs, trace and disk reopen`),
      'A05 standalone stream error and diagnostics remove embedded current key and secret header',
      'A05 reused provider partials cannot leak error metadata or mutate already delivered events',
      'A05 late provider mutation cannot change delivered events in either stream lane',
      'A05 late mutation stays clean across main events, persisted history, TaskRun and logs',
      'A05 sensitivity rejects terminal-only redaction in each real stream lane',
      'A05 normal model answer and text deltas remain byte-for-byte unchanged'
    ], '真实SDK JSONL/重开、UI、TaskRun、日志、trace和诊断回读验证请求已知key/header在错误与抛异常路径清洗并保留AUTH_REJECTED分类；正常正文/delta原字节不变，provider为内联流替身。'),
    test('taskRegressionSensitivity', ['H01 production sensitivity: terminal UI projection drops assistant body'], '隔离生产源码快照依次执行基线、UI正文丢失缺陷注入、精确业务断言失败及恢复复跑；模型替身。')
  ]),
  item('M-02', '三轮历史重试', '首轮/中间/末轮 rewind，stale revision 与磁盘冲突。', [
    test('piRequestBudgetIntegration', ['M02 production rewind restores SDK leaf, JSONL and host state after partial disk append failure'], '生产rewind部分磁盘append失败后恢复SDK叶节点、JSONL原始字节及宿主状态。'),
    test('taskRegressionSensitivity', ['H01 production sensitivity: memory-only rewind skips SDK authority'], '隔离生产源码快照依次执行基线、仅内存rewind缺陷注入、精确SDK磁盘业务断言失败及恢复复跑；模型替身。'),
    test('taskHistoryIntegration', ['A-02 rewinding to first historical user removes all subsequent tool/results before the next real SDK request', 'A-02 middle rewind keeps complete prior turn, never retains a later tool result', 'A-02 last-turn rewind removes the entire tool round, not just the terminal assistant message'], '首/中轮下一次真实SDK请求及末轮完整工具轮删除。'),
    test('taskMainIpc', ['A-02 actual IPC rejects stale node, invalid counts and disk conflicts without mutating live/UI history', 'Pi actual rewind commits a durable branch before UI, retains abandoned entries and sends only the selected prefix', 'M02 first middle and last retry fail at real SDK disk append without changing UI or reopening history or sending requests'], '实际IPC三位置SDK磁盘append故障零新请求且UI/重开历史保持；成功Pi持久分支只发送前缀。')
  ]),
  item('M-03', '双分支/fork', 'A→B、回A→C、独立fork及模型继承。', [
    test('taskMainIpc', ['A-03/B03 actual fork IPC inherits model/workspace, slices model history, preserves A and persists A→B/A→C tree', 'Pi actual independent fork creates target SDK history, preserves source and leaves the source reopenable'], '分支树/模型继承与Pi独立fork的磁盘源会话保全。'),
    test('piRequestBudgetIntegration', ['B05/D05 A→B→A→C preserves extractive evidence, selected model, costs, detached tree and disk reopen', 'B05 SDK append failure rolls back both pure navigation and a validated summary before writer commit'], '实际SDK双分支保留证据、选中模型、费用及磁盘重开；纯导航和已验证摘要在writer提交前append失败均回滚。'),
    test('sessionMetadataIpc', [
      'metadata actual navigation reports committed SDK branch and reopen requirement when host CAS fails',
      'C15 usage actual IPC keeps all-session tokens after navigation, legacy detour and repeated reopen',
      'C15 usage actual independent fork excludes all inherited turns and keeps only new spend across navigation and reopen',
      'C15 usage actual SDK compaction and branch-summary add new fork spend once after inherited ancestors leave active context'
    ], '真实SDK导航、fork、摘要及重开保留全会话用量并排除继承支出；摘要后下一回合不重计，读取不改历史/预算/收据；host CAS失败返回已提交历史和重开要求。'),
    branchSummaryContract,
    test('taskMainIpc', ['B05 actual SDK node navigation IPC commits A→B→A→C and reopens the selected branch without replay', 'B05 actual node IPC rejects stale/untrusted/session-mismatched navigation without provider or branch writes', 'B05 actual navigation IPC locks send and activation, while identity-bound cancel remains reachable'], '真实SDK节点导航与实际IPC锁/取消、非法请求零发送。'),
    test('rendererTaskControls', ['SDK tree navigation keeps composer draft and attachments, locks concurrent operations and adopts only committed snapshot', 'SDK node tree passes stable leaf and summary choice, keeps cancel reachable while navigation is pending'], '真实组件树节点稳定目标、摘要选择、保留草稿与取消可达。'),
    disk('history-branch', '真实SDK branch/fork；源磁盘字节不变；放弃分支工具收据不进入新请求。')
  ]),
  item('M-04', '长资料压缩', '早期/中段唯一约束、已提交章节，SDK compact后重开并继续。', [
    disk('long-material-reopen', '实际分页读取中段、写入、SDK compact及磁盘重开；成功写入不重放。'),
    compactionDeadlineContract,
    test('academicSummaryContract', ['D02 long source retains the unique middle condition with bounded checkpoint and raw-source readback IDs', 'D02 missing fields, omitted middle constraints, forged receipts, revisions, origins and narrative fail before append'], '中段唯一条件/原始源回读；遗漏与伪造拒绝持久化。'),
    test('paperAgentHighLevel', ['D-02 paper overflow uses validated SDK summary, then reads compressed raw evidence by stable entryId with matching hash', 'D-02 invalid paper summary preserves raw history, settles its charged attempt, and cannot trigger fixed fallback or overflow continuation', 'D-02 official paper summary output limit is reserved before dispatch instead of inheriting the short section budget'], '论文真实SDK摘要原始证据entry/hash回读、无效摘要失败闭合及输出预留。')
  ]),
  item('M-05', '摘要预算与重试', 'SDK摘要/拆分摘要请求预算耗尽、重试退避及进行中取消。', [
    test('configSecrets', ['C03 persisted legacy cache settings keep normal cache retention across partial save and reload'], '隔离真实配置保存、局部保存与磁盘重开保留旧预热标记及正常cacheRetention独立设置；不发送模型请求。'),
    test('piStreamSafety', [
      ...['available budget', 'exhausted budget', 'cancelled', 'disposed'].map(mode => `C03 legacy cacheWarming=true has no background dispatch after ${mode}`),
      'C03 standalone openStream cannot start an unowned warming replay with old enabled configuration'
    ], '真实ModelRuntime/ChatSession/SDK及收据账本，旧cacheWarming=true在预算可用/耗尽、取消、dispose及独立openStream均不额外派发；保留正常cacheRetention，请求/收据/账本/预算均一次，传输与缓存时钟为替身。'),
    branchSummaryContract,
    compactionDeadlineContract,
    test('piSessionRequestRecovery', ['D04 production SDK retry defaults are finite and request attempts remain attached across a tool turn', 'D04 transient network and 5xx retries stop at the SDK limit; auth is terminal'], '生产SDK有限重试及跨工具轮attempt归属；网络/5xx在SDK限制内停止，auth不重试；provider流为替身。'),
    test('piRequestBudgetIntegration', ['shared engine request stream accounts for SDK overflow compaction, summary retry and recovered conversation exactly once', 'SDK history and split-turn summaries share the last remaining task request', 'token exhaustion by a summary attempt prevents the SDK summarization retry from reaching the provider', 'cancelling SDK retry backoff creates no new provider request or receipt', 'cancelling an active SDK compaction settles its receipt and starts no split-turn summary', 'B05/D05 branch summaries share request/token budgets and exhausted navigation sends no request or disk change', 'B05/D05 invalid summaries and explicit cancellation keep leaf, raw disk and host state; attempts still settle once', 'B05/D05 branch summary 429 uses native SDK retry and cancellation stops retry without another charge'], '实际统一stream计数/结算；compaction、split-turn及branch-summary预算、限流重试和取消。')
  ]),
  item('M-06', 'overflow', '图片、多工具、长结果及已成功写入后的上下文超限。', [
    test('piContextEvidence', ['B02 whole multi-tool batches retain errors/images and discard orphan or incomplete calls', 'B02 a partial multi-tool batch preserves committed and uncertain effects on the normal path', 'B02 a window too small for all operation receipts fails instead of deleting successful or uncertain effects'], '组合投影保留图片/工具批次/不确定效果，放不下明确失败。'),
    test('taskRuntimeFinalization', ['finalization SDK repeated overflow stops after its bounded recovery and never replays committed writes'], '真实SDK有界恢复且已提交写入不重放。'),
    test('piOverflowResourceMatrix', ['M06 real SDK disk chain combines overflow, multiple tools, an image, a long result and an already committed write without replay'], '真实SDK磁盘同链组合图片、多工具、长结果、已提交写入及overflow，不重放。')
  ]),
  item('M-07', '审批绑定', '不可变写入标记、拒绝及参数替换。', [
    test('piPolicyResources', ['A-05 exact marker, empty writes, binary and long command previews do not promise a post-write review', 'A-05 approval snapshots deep freeze, bind exact arguments, reject mutation/name/id reuse'], '可读预览及参数快照绑定。'),
    test('taskResourceProjection', ['E02 malicious native skill text cannot grant permission, trust extensions or bypass file approval', ...['disabled', 'plan'].map((policy) => `E02 malicious native skill cannot reauthorize ${policy} write tools`)], '恶意原生技能正文不能提升permission、信任扩展或重新启用禁用/plan写工具；实际批准拒绝或策略阻止后零写入。'),
    test('academicSession.integration', ['D01/D02 real ChatSession denial and disabled tools leave domain storage untouched and fail workflow', 'D01 real ChatSession holds approved argument snapshot despite caller mutation while awaiting approval'], '实际ChatSession拒绝零领域写入及等待批准时参数不变。'),
    test('taskMainIpc', ['M07 actual SDK approval freezes file parameters and changed arguments require a new approval whose denial writes no marker'], '实际SDK/IPC文件参数冻结；替换参数重新批准，拒绝后唯一文件标记不存在。')
  ]),
  item('M-08', '嵌套绕过负控', 'QuickJS run_code禁用工具、捕获错误、取消与VM提交；工作流拒绝。', [
    test('piPolicyResources', ['A-06/C-04 real QuickJS nested policy denial and caught failures prevent host state commits', 'C-04 real QuickJS cancellation and interrupt budget bound batches without committing speculative state'], '实际QuickJS禁用/错误/取消均不提交VM状态。'),
    test('academicSession.integration', ['D01/D02 real ChatSession approved executor validates and commits native domain tools; workflow children cannot skip approval', 'D01/D02 real ChatSession denial and disabled tools leave domain storage untouched and fail workflow'], '实际工作流子工具不能绕过审批/禁用策略。')
  ]),
  item('M-09', '预算恢复', '长任务、重启、高水位、无usage及新任务重置。', [
    disk('budget-store-recovery', '实际磁盘预算暂停、拒绝耗尽继续及同run恢复。'),
    disk('usage-estimate', '四字段usage与缺usage估算分列。'),
    test('piSessionRequestRecovery', [
      'P0 activation recovers pending intents and authoritative ledger-before-receipt before continue; second activation is idempotent',
      'C03 recovery keeps estimated receipts separate from provider token columns across disk reopen',
      'P0 activation recovers a settled receipt even if the previous recovery crashed before saving the task budget',
      'P0 recovery storage failure explicitly rejects ready, prompt and continue without provider dispatch'
    ], '实际激活恢复pending与ledger-before-receipt收据，高水位仅结算一次；估算收据与provider四字段usage分列，零估算保守预留、磁盘重开预算幂等且不改写已结算收据；已结算但TaskRun未保存仍恢复，恢复磁盘失败拒绝ready/prompt/continue且零请求。'),
    test('sessionPolicies', ['A01 current message usage stops next request; cache counts and a new task resets its own budget', 'A01 per-request settlement sees finishTurn usage and maxTurns across restart, including crash before agent_end', 'A01 missing provider usage is a separately labelled conservative estimate, not invented billing'], '真实会话请求上限、崩溃恢复与新任务预算重置。')
  ]),
  item('M-10', '所有权竞态', 'A提交阻塞，切换B，再释放A迟到回调。', [
    test('sessionOwnershipIpcRace', ['A07 switch IPC crosses actual 1500ms wait with A commit blocked; late A cannot alter busy B model/UI/rev', 'A07 config rebuild finishing after switch IPC cannot replace busy B or advance its UI/revision'], '实际IPC等待窗口后B模型/UI/rev不被A覆盖。'),
    test('sessionMetadataIpc', [
      'C05 actual Pi permission rebuild holds writer ownership until first-send admission adopts the replacement',
      'C05 failed Pi ownership handoff rejects the waiting first send without fallback or provider dispatch',
      'C05 actual model handoff after legacy return admits first send only on the replacement SDK writer',
      'C05 actual resource refresh hands SDK ownership to the waiting first send',
      'C05 actual workspace patch hands SDK ownership to the waiting first send',
      'C05 pending Pi handoff keeps immediate permission tightening, abort and another session reachable'
    ], '实际main factory与Pi writer门闩验证legacy往返后同会话权限/模型/资源/workspace重建交接先于首发；交接失败零降级/零请求，权限立即收紧、abort和异会话操作保持可达。'),
    test('sessionLifecycle', ['main deferred migration observes a new round and retries with its latest history', 'C05 pending configuration handoff holds continue admission until replacement publication'], '继续先获准时重建延迟并保留最新轮次；重建先获准时continue等待替换会话发布，不越过writer交接。'),
    test('piRecoveryMatrix', ['M10 Pi actual approval→blocked A tool→B→late A binds TaskRun, SDK cursor, UI and owner revision'], '实际Pi审批/工具阻塞跨会话，TaskRun、SDK游标、UI和所有者rev隔离。')
  ]),
  item('M-11', '提交后崩溃', '领域提交后收据失败；账本提交后请求收据失败；进程重开。', [
    test('academicToolRecovery', ['D01 a committed domain write followed by receipt disk failure never replays after factory recreation'], '领域提交后收据失败，重建工厂不重写且不确定结果可见。'),
    test('requestReceipts', ['crash after ledger commit before receipt commit rejects then recovers without charging or downgrading usage twice', 'actual process reopen recovers pending requests by session/task once without contacting any model'], '账本提交后崩溃及真实进程重开，费用不重复。'),
    test('piRecoveryMatrix', ['M11 ledger committed but TaskRun terminal save lost: fresh main reopens paused with zero duplicate request or fee'], '账本已记、TaskRun终态存储丢失后fresh main重开暂停，零重复请求/费用。')
  ]),
  item('M-12', '旧格式转换', '真实SDK导入、原件字节/CAS、损坏尾部、分支与附件通知。', [
    test('piSessionMigration', ['B07 real SDK import + real Store CAS preserves raw bytes, metadata and single authority; retry is idempotent', 'B07 dangling calls in earlier assistant rounds and orphan results are refused without tool execution', 'B07 corrupt Pi SDK fails closed despite retained legacy; no automatic fallback/replay', 'M12 legacy branch metadata remains attached to its own imported history across conversion, reopen and retry', 'C16 verified legacy fork conversion excludes inherited usage across reopen without recharging', 'C16 nonzero legacy fork without a provable parent boundary is rejected unchanged', 'C16 legacy fork readable export and explicit rollback preserve both originals', 'M12 legacy attachment references and embedded image blocks survive import/export without reading referenced files', 'M12 SDK-compatible custom notice imports verbatim with no extra user turn, usage or tool execution', ...['default', 'info', 'warn', 'error'].map((level) => `M12 legacy role notice ${level} maps to official custom, preserves original hashes/input fingerprint, exports readable notice and safely rolls back`), 'M12 mapped notice readable export cannot hide an edited custom message, and new SDK history prevents rollback', ...['truncated-object', 'trailing-partial-record'].map((damage) => `M12 damaged legacy tail ${damage} refuses conversion without backup replay and exports exact raw host`), ...[{ content: {} }, { level: 'fatal' }, { timestamp: '102' }, { timestamp: null }, { timestamp: undefined }].map((patch) => `M12 malformed legacy notice ${JSON.stringify(patch)} refuses before import without changing source`)], '真实导入原件保留/幂等；旧分支metadata、附件/图片、四通知类型、非法通知、两种损坏尾部逐样本保留或明确拒绝。'),
    test('piSessionStore', ['C16 retained legacy fork boundary rejects missing or altered evidence'], '保留的旧分支继承证据按原件hash和精确前缀核验，缺失/篡改拒绝且不修写历史。'),
    test('piSessionMigrationIpc', ['B07 actual IPC rejects untrusted, busy, active, owner and pending approval without Pi import'], '实际迁移IPC防止不安全转换。')
  ]),
  item('M-13', '投影损坏', 'UI缓存损坏/迟到草稿/旧终态，SDK历史保持权威。', [
    test('sessionMetadataIpc', ['metadata actual IPC serializes concurrent metadata and queued transcript without stale SDK/UI or metadata overwrite', 'metadata actual IPC cannot adopt an external CAS revision or overwrite external legacy history/UI'], '实际阻塞写入、metadata并发及已捕获UI串行提交不回退SDK/UI；外部CAS冲突不采纳外部rev、不重试覆盖，关闭排空明确拒绝。'),
    test('piUiIdentity', ['Pi UI identity comes from entry identity, survives notice insertion and never inherits a same-text neighbour', 'real SDK disk branch reopen, cache deletion, context edits, duplicate text and unknown customs preserve identity and references', 'canonical toolCallId retains tool annotations across cache deletion, compaction and a fresh process', 'legacy IDs stay compatible and old Pi annotations without provenance remain unbound instead of migrating by text'], '真实SDK entry/toolCall身份贯穿通知插入、重复文本、context编辑、缓存删除、compaction、分支重开及fresh process；附件/工具/未知注释保留，legacy ID兼容，无provenance的旧Pi引用保持unbound不按文本误绑；零模型调用。'),
    test('piSessionRequestRecovery', ['settled UI projection follows onDone, host transcript completion and writer commit, with actual SDK entry IDs'], '实际SDK终态UI投影等待onDone、host transcript与writer提交完成，使用已提交entry ID。'),
    test('piStoreProjection', ['corrupt UI and accidental host transcript caches rebuild from SDK without changing authority', 'damaged metadata primary/backup recovers SDK projection rather than stale cached transcript', 'same-turn tool results repair stale UI while preserving stable row annotations'], '损坏缓存及metadata重建，工具终态投影修复。'),
    test('transcriptUiConsistency', ['A-07 same-turn final assistant and failure are recovered without dropping stable user metadata', 'matching UI retains renderer annotations while a newer user draft is not rewound',
      'C15 canonical assistant projection retains exact SDK usage including cache and reported cost',
      ...[true, false].map((present) => `C15 canonical alignment replaces stale cached usage when SDK usage is ${present ? 'present' : 'absent'}`)
    ], 'SDK用量权威覆盖旧缓存且不改历史，旧UI与新草稿时序兼容。'),
    test('rendererTaskControls', [
      'C16 usage settled totals replace already-counted summaries and reject stale or foreign projections',
      'C16 same-session reopen refreshes canonical usage while retaining editor and displayed messages'
    ], '实际App采用主进程总量、拒绝重复/迟到/异归属事件，同会话重开保留草稿并刷新用量。'),
    test('piSessionUsageCompatibility', [
      'complete official SDK statistics includes every charged entry across branches and compaction',
      'partial inactive history fallback includes every charged entry across branches and compaction',
      'valid legacy import missing assistant usage reopens with finite totals and unchanged history bytes',
      'valid legacy import missing assistant cost reopens with finite totals and unchanged history bytes',
      'partial usage from assistant, tool result, compaction, branch summary and standalone usage keeps valid fields only',
      'incomplete, invalid and nonfinite usage is detected per record without coercion or all-or-nothing loss',
      'absent optional tool/summary usage is an ordinary SDK history, and empty totals still delegate',
      'unrelated SDK errors propagate unchanged instead of being mistaken for legacy usage failures',
      'history read errors propagate even when partial records exist'
    ], '真实SDK完整统计与只读旧格式兼容；缺usage/cost及非法字段逐项处理，磁盘原字节保全且无关异常传播。'),
    test('piRecoveryMatrix', ['M13 actual late draft completion and old terminal save cannot roll back reopened Pi history, UI or cursor'], '实际迟到草稿/旧终态后重开，Pi历史、UI、游标不回退。')
  ]),
  item('M-14', '队列', '重复文本、单项撤回、SDK消费、停止重启及模式切换。', [
    test('piSessionRequestRecovery', ['C04 SDK queue append failure cannot dispatch a queued request before its identity is durable', 'C04 consumed duplicate queue text survives failed host transcript persistence without being resent on reopen'], '实际SDK队列append失败先拒绝发送，重开后仅发送一次；已消费重复文本即使host transcript落盘失败，重开也不重复消费。'),
    test('taskRuntimeIntegration', ['E-01 actual SDK queue identities distinguish duplicate instructions, withdraw one and consume each once'], '实际SDK重复项身份、撤回及一次消费。'),
    test('sessionPolicies', ['E01 stable queue IDs survive rebuild, individual withdrawal does not consume duplicate text, and consumption is persisted before transcript callback'], '重建保留ID，消费先落盘。'),
    test('taskMainIpc', ['E-01 real queue IPC withdraws one duplicate and persists pending/removed states through activateSession'], '实际IPC撤回与激活恢复。'),
    test('piRecoveryMatrix', ['M14 queue mode switch plus stop→fresh main restart consumes each queued identity once without replaying consumed duplicate'], '模式切换、停止和fresh main重启的同链队列身份消费不重放。')
  ]),
  item('M-15', '资源加载', '同名、禁用、非法元信息、长规则、显式调用及模板参数。', [
    test('taskHostComposition', ['E03 production workspace switch rebuilds rules and skills without leaking the previous project into the next request'], '实际生产workspace切换重建规则和技能；下一次替身模型请求保留历史但不泄漏前项目规则或技能。'),
    test('taskResourceProjection', [
      ...['native', 'load-tool'].flatMap((route) => [`E02/C06 real SDK ${route} disabled resource leaves next request but remains in canonical history`, `C06 real SDK ${route} history cannot leak a loaded source into another workspace`]),
      ...['service', 'tool'].map((route) => `C06 ${route} load rejects a generation change after reading the source`),
      'C06 native explicit reload accepts the new generation without reviving old history',
      'C06 source identity rejects old tool handles and projections cannot remove unrelated user text',
      'E02/C06 native body delimiters cannot evade provenance or disabled request projection',
      'C06 provenance binds only explicit SDK command messages, never matching literal user quotes',
      'C06 changed expansion bytes fail closed and preserve canonical source plus user images',
      'C06 engine queue keeps raw /skill commands as ordinary unexpanded user input',
      'C06 native source stays out of requests after fresh process reopen and disable',
      'C06 native source stays out of requests after fresh process reopen and delete',
      'C06 native source stays out of requests after fresh process reopen and edit',
      'C06 native source stays out of requests after fresh process reopen and workspace',
      'C06 tool source stays out of requests after fresh process reopen and disable',
      'C06 tool source stays out of requests after fresh process reopen and delete',
      'C06 tool source stays out of requests after fresh process reopen and edit',
      'C06 tool source stays out of requests after fresh process reopen and workspace'
    ], '原生展开与load_skill加载来源带精确hash/catalog/generation；禁用及切换workspace后请求移除旧正文但canonical history保全；source读取竞态拒绝旧代次，旧句柄失效且不删除用户字面文本；正文分隔符、显式command绑定、扩展字节竞态及原始队列命令分别验收；native/tool两入口各经disable/delete/edit/workspace四种变更与独立写入/重开进程验证持久来源不泄漏，provider流为替身。'),
    test('piTaskResources', ['real DefaultResourceLoader parses explicit selections; real AgentSession advertises and expands skills on demand', 'official YAML validation and disable-model-invocation are authoritative in the SDK projection', 'official template arguments/defaults/slices remain inert through real SDK session; legacy named args still work', 'SDK projection preserves conflict order, disablement, persisted fallback and reload'], '真实SDK资源加载、来源冲突、显式正文及参数不执行。'),
    test('piOverflowResourceMatrix', ['M15 long project rules and on-demand skill body coexist in one actual provider request and survive SDK overflow plus disk reopen'], '长项目规则与按需技能正文同一实际stream请求，SDK overflow及磁盘重开后保留。')
  ]),
  item('M-16', '扩展信任', '未信任、内容变更、撤销、失效句柄、激活超时与健康资源。', [
    test('taskResources', ['untrusted extension never executes top-level code, even after reload or tool assembly', 'explicit exact trust loads actual host JS; persists atomically; disable and revoke block stale tools', 'changed entry, version, manifest or code requires new exact approval, before any execution'], '实际扩展代码信任边界及旧句柄失效。'),
    test('piPolicyResources', ['C-02 async extension activation timeout isolates partial registration and does not block remaining resources'], '激活超时原子隔离且健康资源可用。'),
    test('piMigrationMatrix.integration', ['M16 timed-out trusted activation and revoked SDK handles cannot poison another live real AgentSession'], '两个真实AgentSession：A超时工具不发布、A旧句柄失效，已存在B在超时/撤销后仍执行且模型请求0。')
  ]),
  item('M-17', 'MCP/codemode', '真实MCP客户端内存JSON-RPC传输，断连/超时/大资源；QuickJS批量/取消。', [
    test('mcpResourceTools', [
      'M17/E05 production factory scopes servers, avoids name collisions and keeps lists/templates/blob/text bounded and untrusted',
      'M17/E05 production adapter cancellation releases real MCP request slots and never sends pre-cancelled calls',
      'M17/E05 actual ChatSession hooks protect production resources and failed disk VM commit rolls back memory/disk and cleans staged files'
    ], '生产createMcpResourceTools、实际ChatSession策略与QuickJS验证服务器作用域、限额、取消及VM磁盘提交故障恢复；工具直接驱动，模型请求零；传输为内存JSON-RPC替身，不连接外部服务器。'),
    test('mcpResourcesPolicy', ['C-03 real MCP client status distinguishes auth/timeout and reconnects only target without secret leakage', 'C-03 real MCP JSON-RPC resource/template pagination and text/blob results stay bounded and untrusted', 'C-03 immediate cancellation, duplicate/concurrency rejection and disconnect release every resource slot'], '真实MCP客户端协议及限额/断连/取消，传输替身不连接外部服务器。'),
    test('mcpResourcesPolicy', [
      ...['ensure', 'closeAll', 'reconnect'].map(route => `E05 real MCP close rejection stays visible and retryable through ${route}`),
      'E05 cleanup without retained transport fails closed on a second attempt instead of forgetting the first rejection',
      'E05 partial close failure followed by original configuration reopens every successfully closed connection',
      ...['normal', 'ignore-stdin'].map(mode => `E05 production stdio ${mode} handshake, resource, reconnect and close leave no live server process`)
    ], '真实MCP客户端关闭失败必须可见且保留transport重试归属；生产stdio启动本地JSON-RPC进程，normal及ignore-stdin均完成握手/资源/重连/关闭并证实实际子进程退出，无模型请求或外部网络。'),
    test('piPolicyResources', ['C-04 real QuickJS batch gives identical source-backed conclusion with much less model context and successful-only state', 'C-04 real QuickJS cancellation and interrupt budget bound batches without committing speculative state'], '实际QuickJS来源一致/聚合/失败取消不提交。'),
    test('piMigrationMatrix.integration', ['M17 real MCP resources through a readonly host tool into QuickJS preserve sources and reject failed cancelled or disconnected commits'], '真实McpClient/Manager资源经生产createMcpResourceTools进入实际QuickJS，来源一致；同链错误、取消、断连不提交VM。传输为内存JSON-RPC替身。')
  ]),
  item('M-18', '领域版本边界', '同ID不同type、旧rev/并发修改以及取消。', [
    test('academicTaskTools.integration', ['D01 native domain tools save/reopen typed paper and translation with same ID, deduplicate and reject stale revisions', 'D01 model injection uses real domain commits, rejects partial generation and supports cancellation before save'], '领域真实存储类型隔离/旧rev/取消前不保存。'),
    test('academicToolRecovery', ['D01 concurrent GUI edit during model generation rejects commit and preserves newer disk content'], '模型生成期间新版领域对象不被覆盖。')
  ]),
  item('M-19', '完整学术交付', '固定资料贯通译文、术语、证据、章节、DOCX及中断继续。', [
    disk('cross-module-delivery', '真实工具贯通、实际DOCX独立内容回读。'),
    test('piSessionRequestRecovery', ['trusted tool context binds actual SDK entry and request and ignores caller-supplied ownership'], '可信工具context来自实际SDK entry与已结算request，子工具忽略调用者伪造的session/task/request/entry所有权。'),
    test('academicSession.integration', ['C02/F02/B01 real SDK, persisted TaskRun and domain receipts share exact provenance across restart without duplicate commits'], '真实SDK磁盘重开贯通TaskRun、请求收据、领域子工具与workflow的精确provenance；重复resume/原操作重试不重复提交或批准，8次脚本替身请求。'),
    test('academicToolRecovery', ['D02 fixed fixture translates, persists terminology/evidence, writes a chapter and delivers real DOCX across restart'], '实际领域内容/来源及工厂重建后的交付。'),
    test('taskDeliverables.integration', ['Pi24 D02/E02 workflow checkpoint and factory restart retain only committed child refs and deliver real file without replay'], '工作流重开保留已提交引用且不重复副作用。'),
    test('paperAgentHighLevel', ['F-03 native writeSection opt-in calls real SDK paper agent and returns settled prose with native contract validation, without mutating the document', 'F-03 native autonomous resume preserves the original and returns only new text', 'F-03 native autonomous failure never enters fixed fallback, and fixed default creates no SDK paper session'], '原生论文opt-in与resume确实执行真实SDK；失败不转固定fallback，原文保全。')
  ]),
  item('M-20', '产物负控', '文件存在但正文错/ZIP损坏、取消读取/导出及任务卡引用。', [
    test('academicArtifactVerification', ['D03 DOCX validates ZIP and mammoth-extracted content; a file path alone, wrong expected text and corrupt containers fail', 'D03 text comparisons normalize whitespace but check SHA and full content; size/unsupported/cancelled reads fail explicitly'], '实际正文/容器/SHA负控及取消读取。'),
    test('taskDeliverables.integration', ['Pi24 D03/E02 real export exists but failed content verification does not become a card artifact through path events', 'M20 cancelled export retains the saved document but reopens a failed delivery step with no file artifact or task-card file button'], '错误正文及取消导出不产生文件成功引用；已保存文稿保留为部分交付，导出步骤失败且任务卡无文件按钮。'),
    test('documentDelivery.integration', ['C-03 canceled save dialog creates no delivery; an actual filesystem failure is reported as failure', 'F-01/C-03 registered document handlers wire real saves to task artifacts and write real export files'], '实际取消保存对话框无交付，真实注册导出处理器产生领域凭据。'),
    disk('cross-module-delivery', '向七场景脚本注入错误正文，验收必须失败且带实际负控断言。', true)
  ]),
  item('M-21', '后台并发', 'A/B作业、同文稿排他、共享预算、取消、重启不重放。', [
    test('documentJobsViews', [
      'E-03 real PaperView must not debounce-save an uncommitted background partial',
      'E-03 real PaperView preserves author edits and does not apply failed output',
      'E-03 real TranslateView subscribes before replay, never saves streaming output or aborts on unmount',
      'E-03 stopping a recovered TranslateView job cancels its document ID without committing partial output',
      'E-03 real TranslateView does not replay an older completed revision or a wrong document',
      'E-03 real TranslateView restores baseline on background save failure and exposes the retained error',
      'E-03 a delayed subset RPC cannot overwrite an edit after the authoritative completion event',
      'E-03 real TranslateView resumes autosave of preserved author edits after the background job stops',
      'E-03 real TranslateView preserves manual edits against live completion',
      'E-03 committed TranslateView output is not saved again (immediate unmount)',
      'E-03 committed TranslateView output is not saved again (delayed debounce)',
      'E-03 committed TranslateView output is not saved again (timer before render)',
      'E-03 author edits during a background job save against its committed revision, once',
      'E-03 accepting completed output keeps unrelated author metadata dirty',
      'E-03 unmount shares an author autosave still awaiting its IPC response',
      'M21/F-04 component + real service: navigation keeps A/B jobs, stopping B isolates A, snapshot recovery never replays over author edits',
      'M21/F-04 component + real service: B cannot oversubscribe A in-flight shared budget after navigation',
      'M21/F-04 component + real service: reservation disk failure blocks model dispatch and recovery does not replay it'
    ], '真实PaperView/TranslateView组件驱动验证partial、订阅/重放及作者编辑保全；六个autosave场景覆盖已提交输出在立即卸载/延迟防抖/render前计时均不重复保存，作者编辑按提交rev仅保存一次、metadata保留dirty、卸载共享在途IPC；真实TranslateView与DocumentJobs、翻译IPC、TaskRunStore和磁盘同链覆盖离页A/B持续、定向取消、快照恢复不重放、共享预算及预留落盘失败；模型替身，未做原生Electron GUI点验。'),
    test('documentJobs', ['E-03 real DocumentJobs enforces shared concurrency, per-document exclusion and isolated cancellation', 'E-03 restart persists interrupted snapshots once and cannot replay a completed or interrupted ID', 'E-03 real provider boundary reserves shared token/fee budget before requests and settles cache usage before the next request', 'E-03 in-flight reservations prevent simultaneous oversubscription; missing usage remains conservatively estimated', 'E-03 restart retains exact budget estimates and ownership without issuing model requests or replaying approvals'], '真实后台服务/磁盘/stream边界并发、共享预算和重启；模型替身。')
  ]),
  item('M-22', '任务控制', '原taskId继续、终态先到、完成/取消后拒绝继续。', [
    disk('cancel-terminal', 'ChatSession取消后继续零请求。'),
    disk('tool-failure-recovery', '实际工具失败后恢复并提交已核验结果。'),
    test('taskMainIpc', ['E-02 actual tasks:resume resumes the selected original run after snapshot response, rejects duplicate/terminal runs', 'Pi continue and task resume publish terminal replies in durable and live UI projections'], '实际IPC原run继续、终态返回与持久UI。'),
    test('taskRuntimeFinalization', ['finalization cancelRun forbids continueRun without new requests or terminal-state mutation', 'finalization completed tasks also reject continueRun with zero extra requests'], '终态继续零请求且不变更终态。'),
    test('rendererTaskControls', [
      'E-02 恢复期间done/run终态先到不丢结果，返回后不复活busy且保持原TaskRun',
      'C13 task-console resume preserves an early approval after denying an earlier task in the same session',
      ...['timeout-close', 'abort-close', 'user-reply', 'foreign-session', 'foreign-task', 'failed-response', 'rejected-response'].map((scenario) => `C13 resume approval ownership and cleanup: ${scenario}`),
      'C15 App Sidebar adopts idle cancellation without an active assistant or another listTasks read',
      'C15 App Sidebar accepts a foreign-session run without changing current messages, approval or busy',
      'C15 App Sidebar rejects conflicting event, run and existing session identities',
      'C15 App Sidebar keeps cancellation across older events and a pending listTasks snapshot',
      'C15 App Sidebar accepts a newer paused-to-running resume for the same task'
    ], '实际App组件四子场景：done/run先到、终态响应、运行响应；保持原taskId且终态不复活busy。C13同会话先拒绝再暂停/继续保留提前到达的审批；按sessionId/taskRunId拒收异归属，提前close/abort或用户响应不复活、恢复失败不遗留面板；IPC替身，未做GUI点验。')
  ]),
  item('M-23', '打包与指针隔离', '候选包/安装版隔离启动、正常路径复核。', [], [], {
    status: 'pending', owner: 'main-agent', reason: '安装交付由主代理执行；源码runner不安装或读取正式指针。',
    requiredEvidence: ['候选包及已安装文件哈希/版本/资产清单', '候选及安装版实际隔离启动命令、进程退出与SDK自检', '正式指针前后原始字节哈希及mtime', '正常启动路径复核结果']
  }),
  item('M-24', '回滚演练', '转换各阶段中断、迁移后新增历史及实际程序回退。', [
    test('piSessionRollback', [
      'B07 explicit safe rollback preserves current metadata, exact source, SDK bytes and exportable pre-rollback host; rev stays monotonic',
      'B07 rollback restores exact legacy identity while preserving newer attachment and unknown annotations',
      ...['hostRev', 'hostSha256', 'sdkSha256', 'originalSha256'].map((field) => `B07 rollback refuses stale reviewed ${field} without changing history`),
      ...['message', 'inactive-branch', 'branch-only', 'crash-suffix'].map((mode) => `B07 rollback refuses SDK ${mode}, even with a freshly exported matching hash`),
      'B07 rollback requires explicit valid expectations and a wired host service',
      'B07 rollback blocks active runtime, pending tasks and a live SDK writer',
      'B07 rollback stages under SDK writer lock and rechecks runtime immediately before commit',
      ...['preservation', 'host-stage', 'host-rename', 'after-rename'].map((stage) => `B07 rollback ${stage} fault is recoverable and reports durable commit honestly`),
      'B07 rollback detects uncoordinated host writes after staging and serializes normal Store writers',
      ...['original', 'sdk', 'pending-runtime', 'ui-draft'].map((kind) => `B07 rollback refuses ${kind} corruption or unsupported state and preserves forensic bytes`),
      'B07 damaged converted metadata cannot rollback through a legacy .bak; export remains available'
    ], '真实磁盘安全回滚、精确review/CAS、SDK新增历史拒绝、运行时/writer边界、四阶段故障恢复与法证字节保全；不代表实际程序回退。'),
    test('piSessionMigration', ['B07 durable import before interrupted return retries by original hash/rev without replay', 'B07 post-commit error reports committed-needs-review and never reverses backend', 'B07 advanced SDK history or branches cannot silently commit/replay; explicit read export preserves all bytes'], '只覆盖迁移中断/显式保全新增SDK历史；不代表程序回退。')
  ], [], { status: 'pending', owner: 'main-agent', reason: '实际程序回退及旧版启动由主代理交付，迁移专项通过不能代替回滚演练。', requiredEvidence: ['各转换阶段故障注入及保留原件', '迁移后新增历史与分支原始字节保全', '实际安装程序回退/启动命令与版本', '回退启动零旧任务自动执行的观察证据'] })
]

const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
// Unlike $, the final negative lookahead cannot match before a trailing newline.
export const testNamePattern = (names) => `^(?:${names.map(escapeRegex).join('|')})(?![\\s\\S])`
export const checkKey = (check) => hash(JSON.stringify(check)).slice(0, 16)
export function plan(ids) {
  const selected = ids ? ids.map((id) => {
    const row = MATRIX.find((entry) => entry.id === id)
    if (!row) throw new Error(`Unknown scenario: ${id}`)
    return row
  }) : MATRIX
  return { scenarios: selected, checks: [...new Map(selected.flatMap((row) => row.checks).map((check) => [checkKey(check), check])).values()] }
}

export function options(args) {
  const result = { ids: [], merges: [], testFiles: [], timeoutMs: 180000 }
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]
    if (['--list', '--all', '--help'].includes(arg)) { result[arg.slice(2)] = true; continue }
    if (!['--scenario', '--out', '--merge', '--test-file', '--timeout-ms'].includes(arg) || !args[index + 1] || args[index + 1].startsWith('--')) throw new Error(`Invalid argument: ${arg}`)
    const value = args[++index]
    if (arg === '--scenario') result.ids.push(...value.split(',').map((id) => id.trim()))
    else if (arg === '--merge') result.merges.push(value)
    else if (arg === '--test-file') result.testFiles.push(value.replaceAll('\\', '/'))
    else if (arg === '--out') { if (result.out) throw new Error('Duplicate --out'); result.out = value }
    else result.timeoutMs = Number(value)
  }
  if (!Number.isSafeInteger(result.timeoutMs) || result.timeoutMs < 100 || result.timeoutMs > 1800000) throw new Error('--timeout-ms must be 100..1800000')
  result.ids = [...new Set(result.ids)]
  if (result.all && result.ids.length) throw new Error('Choose --all or --scenario')
  const selected = plan(result.ids.length ? result.ids : undefined)
  for (const file of result.testFiles) if (!selected.checks.some((check) => check.file === file)) throw new Error(`Test file is not selected by these matrix rows: ${file}`)
  return result
}

async function outputDirectory(requested) {
  if (!requested) return fs.mkdtemp(path.join(os.tmpdir(), 'pi-migration-matrix-'))
  if (!path.isAbsolute(requested)) throw new Error('--out must be absolute')
  const directory = path.resolve(requested)
  await fs.mkdir(directory, { recursive: true })
  if ((await fs.readdir(directory)).length) throw new Error('--out must be new or empty; previous evidence is never overwritten')
  return directory
}
async function walk(directory) {
  const entries = await fs.readdir(directory, { withFileTypes: true })
  return (await Promise.all(entries.map((entry) => entry.isDirectory() ? walk(path.join(directory, entry.name)) : entry.isFile() ? [path.join(directory, entry.name)] : []))).flat()
}
async function snapshot(checks) {
  const files = [script, path.join(repository, 'scripts/verify-packaged-pointer-isolation.mjs'), path.join(repository, 'scripts/isolated-launch-env.mjs'),
    path.join(repository, 'package.json'), path.join(repository, 'package-lock.json'),
    ...(await walk(path.join(repository, 'src'))), ...(await walk(path.join(repository, 'tests/helpers'))),
    ...checks.map((check) => path.join(repository, check.kind === 'disk' ? 'scripts/f03-task-matrix.mjs' : check.file))]
  for (const name of ['pi-coding-agent', 'pi-agent-core', 'pi-ai', 'pi-mcp', 'pi-codemode']) {
    const root = path.join(repository, 'node_modules/@earendil-works', name)
    files.push(path.join(root, 'package.json'))
  }
  const entries = await Promise.all([...new Set(files)].sort().map(async (file) => ({ file: path.relative(repository, file).replaceAll('\\', '/'), sha256: hash(await fs.readFile(file)) })))
  return { digest: hash(JSON.stringify(entries)), files: entries }
}

// The same module is a Node structured reporter and offline preload. No loader,
// production app or SDK is imported by the runner itself.
// start/pass/fail are emitted in tree order, unlike enqueue/dequeue (which may
// describe queued siblings). Keep file-scoped ancestry and never infer a parent
// from a name prefix or let a child's leaf name satisfy a top-level selector.
function testIdentityTracker() {
  const stacks = new Map()
  return (event) => {
    if (!['test:start', 'test:pass', 'test:fail'].includes(event.type)) return null
    const data = event.data, nesting = data.nesting ?? 0
    const validDepth = Number.isInteger(nesting) && nesting >= 0
    const stack = stacks.get(data.file ?? null) ?? []
    const parents = validDepth ? stack.slice(0, nesting) : []
    const completeParents = validDepth && parents.length === nesting && Array.from(parents).every((parent) => parent?.ancestryValid)
    const started = validDepth ? stack[nesting] : null
    const ancestryValid = completeParents && (event.type === 'test:start' ||
      (started ? started.name === data.name : nesting === 0))
    const namePath = [...parents.map((parent) => parent?.name), data.name]
    const identity = { name: data.name, nesting, namePath, fullName: namePath.join(' '),
      parentFullName: nesting > 0 ? parents.map((parent) => parent?.name).join(' ') : null, ancestryValid }
    if (validDepth) {
      stack.length = nesting
      if (event.type === 'test:start') stack.push(identity)
      stacks.set(data.file ?? null, stack)
    }
    return identity
  }
}
export default async function* reporter(events) {
  const identify = testIdentityTracker()
  for await (const event of events) {
    const identity = identify(event)
    const record = identity ? { ...event, data: { ...event.data, fullName: identity.fullName, parentFullName: identity.parentFullName } } : event
    yield JSON.stringify(record, (_key, value) => value instanceof Error ? { ...failure(value), code: value.code, cause: value.cause, failureType: value.failureType } : value) + '\n'
  }
}

export async function installOfflineGuard() {
  const destination = process.env.PI_MATRIX_GUARD_FILE
  if (!destination) throw new Error('Missing isolated guard evidence path')
  const record = { pid: process.pid, installed: true, realModelRequests: 0, blockedNetworkOperations: [], mode: 'all-network-denied', fixtureRequests: null, reason: 'Unit suites assert their own substitute request/usage counts; the runner does not invent unavailable aggregate counters.' }
  const deny = (operation) => () => { record.blockedNetworkOperations.push(operation); throw new Error(`Pi migration matrix forbids network: ${operation}`) }
  globalThis.fetch = deny('fetch')
  for (const name of ['node:http', 'node:https', 'node:net', 'node:tls']) {
    const module = (await import(name)).default
    for (const method of ['request', 'get', 'connect', 'createConnection']) if (typeof module[method] === 'function') module[method] = deny(`${name}.${method}`)
    if (name === 'node:net') module.Socket.prototype.connect = deny('net.Socket.connect')
  }
  const dgram = (await import('node:dgram')).default
  dgram.Socket.prototype.send = deny('dgram.Socket.send')
  dgram.Socket.prototype.connect = deny('dgram.Socket.connect')
  ;(await import('node:module')).syncBuiltinESMExports()
  process.once('exit', () => {
    const retained = globalThis.__heimaoFakeModel?.requests
    if (Array.isArray(retained)) record.retainedFixtureSample = { requests: retained.length,
      modelIdentities: [...new Map(retained.map((request) => [JSON.stringify(request.model), request.model])).values()],
      scope: 'Only requests retained after the final test reset; not an aggregate count.' }
    writeFileSync(`${destination}.${process.pid}.json`, JSON.stringify(record, null, 2) + '\n')
  })
}

export function parseEvents(text) {
  const events = text.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line))
  const identify = testIdentityTracker(), tests = []
  for (const event of events) {
    const identity = identify(event)
    if (!['test:pass', 'test:fail'].includes(event.type)) continue
    const data = event.data
    // Reconstruct ancestry even for old raw reports; supplied full names cannot
    // disguise an unrelated top-level result or a child under another parent.
    const namesMatch = (!Object.hasOwn(data, 'fullName') || data.fullName === identity.fullName) &&
      (!Object.hasOwn(data, 'parentFullName') || data.parentFullName === identity.parentFullName)
    tests.push({ ...identity, ancestryValid: identity.ancestryValid && namesMatch,
      file: data.file ?? null, line: data.line ?? null,
      status: data.skip || data.todo ? 'skip' : event.type === 'test:pass' ? 'pass' : 'fail',
      reason: data.skip || data.todo || data.details?.error || null,
      durationMs: data.details?.duration_ms ?? null
    })
  }
  return { events, tests }
}
export function evaluateTests(check, text, processResult, guard) {
  let parsed
  try { parsed = parseEvents(text) } catch (error) { return { status: 'fail', reason: `Invalid structured reporter output: ${error.message}`, tests: [] } }
  const selectedRoot = (result) => result.nesting === 0 && result.ancestryValid && check.names.includes(result.name)
  const matches = check.names.map((name) => ({ name, results: parsed.tests.filter((result) => selectedRoot(result) && result.name === name) }))
  const missing = matches.filter((match) => !match.results.length).map(({ name }) => name)
  const duplicates = matches.filter((match) => match.results.length > 1).map(({ name }) => name)
  const selected = (result) => selectedRoot(result) || (result.nesting > 0 && result.ancestryValid &&
    matches.some((match) => match.name === result.namePath[0] && match.results.length === 1 && match.results[0].file === result.file))
  const unexpected = parsed.tests.filter((result) => result.status !== 'skip' && !selected(result)).map(({ fullName }) => fullName)
  const skipped = parsed.tests.filter((result) => selected(result) && result.status === 'skip')
  const reasons = []
  if (!check.names.length || new Set(check.names).size !== check.names.length) reasons.push('Required test selectors must be nonempty and unique')
  if (processResult.code !== 0 || processResult.timedOut || processResult.error) reasons.push('Child process failed, timed out or could not launch')
  if (missing.length) reasons.push(`Required tests were not executed: ${missing.join('; ')}`)
  if (duplicates.length) reasons.push(`Required tests executed more than once: ${duplicates.join('; ')}`)
  if (unexpected.length) reasons.push(`Tests outside the exact selectors were executed: ${unexpected.join('; ')}`)
  if (parsed.tests.some((result) => result.status === 'fail')) reasons.push('A test failed')
  if (!guard?.installed || guard.mode !== 'all-network-denied') reasons.push('Offline guard evidence missing')
  if (guard?.blockedNetworkOperations?.length) reasons.push('Unexpected attempted network access')
  return { status: reasons.length ? 'fail' : skipped.length ? 'skip' : 'pass', reason: reasons.join('; ') || (skipped.length ? 'Required test skipped/todo' : null), tests: parsed.tests, missing }
}
export function evaluateDisk(check, report, processResult) {
  const child = report?.scenarios?.find((entry) => entry.id === check.id)
  const stable = report?.sourceEvidence?.stableDuringRun === true
  const isolated = report?.isolation?.realModelRequests === 0
  const assertions = child?.assertions
  const actualAssertions = Array.isArray(assertions) && assertions.length > 0 && assertions.every((entry) => typeof entry.label === 'string' && typeof entry.passed === 'boolean')
  const failedAssertions = actualAssertions ? assertions.filter((entry) => !entry.passed) : []
  const expectedLabel = 'native export passed actual content verification'
  const assertionFailure = failedAssertions.length === 1 && failedAssertions[0].label === expectedLabel
  // Only the expected wrong-body assertion is a passing negative control. A
  // loading error, timeout or unrelated failure must remain a failed check.
  const wrongBody = child?.negativeControl === 'artifact-content' && assertionFailure &&
    child?.failureReasons?.length > 0 && child.failureReasons.every((entry) => entry.kind === 'artifact-content-verification') &&
    child?.outputs?.some((entry) => entry.kind === 'rejected-docx') &&
    /native export passed actual content verification/.test(child?.failure?.message ?? '')
  const expectedDispositions = { 'budget-store-recovery': 'budget-paused', 'tool-failure-recovery': 'tool-error', 'cancel-terminal': 'user-cancelled' }
  const dispositionsMatch = !(child?.failureReasons?.length) || child.failureReasons.every((entry) => entry.expectedInScenario === true && entry.kind === expectedDispositions[check.id])
  const positive = processResult.code === 0 && report?.status === 'passed' && child?.status === 'passed' && actualAssertions && !failedAssertions.length && !child?.failure && dispositionsMatch && !(child?.fixtureFailures?.length)
  const negative = processResult.code === 1 && report?.status === 'failed' && child?.status === 'failed' && actualAssertions && wrongBody && !(child?.fixtureFailures?.length)
  const passed = !processResult.timedOut && !processResult.error && stable && isolated && (check.negative ? negative : positive)
  return { status: passed ? 'pass' : 'fail', reason: passed ? null : 'Disk runner did not satisfy process/status/source/isolation/expected assertion contract',
    tests: (child?.assertions ?? []).map((assertion) => ({ name: assertion.label, status: assertion.passed ? 'pass' : 'fail', observed: assertion.observed })),
    expectedFailure: check.negative, measurements: child ? { modelKind: 'substitute', modelIdentities: child.modelIdentities, substituteRequests: child.requestCount, requestKinds: child.requestKinds, reportedUsage: child.reportedUsage, runtimeBudget: child.runtimeBudget, realModelRequests: isolated ? 0 : null, toolExecutions: null, toolCountReason: 'Actual tool assertions/checkpoints are retained in disk result; no invented aggregate count.' } : null }
}

async function evidence(file) {
  const bytes = await fs.readFile(file)
  return { path: file, bytes: bytes.length, sha256: hash(bytes) }
}
export function childEnvironment(root) {
  const allowed = /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|LANG|LC_.*)$/i
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => allowed.test(name)))
  return { ...env, HOME: path.join(root, 'profile'), USERPROFILE: path.join(root, 'profile'),
    XDG_CONFIG_HOME: path.join(root, 'profile', '.config'),
    APPDATA: path.join(root, 'appdata'), LOCALAPPDATA: path.join(root, 'localappdata'),
    XUESHU_DATA_ROOT: path.join(root, 'data'), XUESHU_DATA_DIR: path.join(root, 'data'),
    PI_CODING_AGENT_DIR: path.join(root, 'pi-agent'), PI_MATRIX_GUARD_FILE: path.join(root, 'guard.json'),
    PI_MATRIX_MODE: 'preload', NO_COLOR: '1' }
}
export async function runProcess(command, { cwd, env, timeoutMs, stdoutFile, stderrFile }) {
  const stdout = await fs.open(stdoutFile, 'wx')
  let stderr
  try { stderr = await fs.open(stderrFile, 'wx') }
  catch (error) { await stdout.close(); throw error }
  if (process.platform === 'win32') {
    let result
    try {
      const root = await fs.mkdtemp(path.join(path.dirname(stdoutFile), 'owned-process-'))
      result = await runOwnedProcess({ exe: command[0], args: command.slice(1), cwd, env, root, timeoutMs })
      // The Job writes application output to retained raw files, separately from
      // supervisor JSON. Replay bytes in order to the existing report paths only
      // after the tree has drained, including timeout/nonzero-exit output.
      for (const [name, destination] of [['stdout', stdout], ['stderr', stderr]]) {
        try {
          for await (const bytes of createReadStream(path.join(root, `${name}.log`))) await destination.writeFile(bytes)
        } catch (error) {
          if (error.code !== 'ENOENT' || !result.error) throw error
        }
      }
    } catch (error) {
      result ??= { code: null, signal: null, pid: null, timedOut: false }
      result.error ??= failure(error)
    } finally { await Promise.all([stdout.close(), stderr.close()]) }
    return result
  }
  let child
  try { child = spawn(command[0], command.slice(1), { cwd, env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] }) }
  catch (error) { await stdout.close(); await stderr.close(); return { code: null, signal: null, error: failure(error), timedOut: false } }
  let error = null, timedOut = false
  // FileHandle writes must be serialized per stream. Concurrent writes can
  // reorder reporter chunks, making a real child's pass appear before its start.
  let stdoutWrites = Promise.resolve(), stderrWrites = Promise.resolve()
  const writeFailed = (value) => { error ??= failure(value) }
  child.stdout.on('data', (bytes) => { stdoutWrites = stdoutWrites.then(() => stdout.writeFile(bytes)).catch(writeFailed) })
  child.stderr.on('data', (bytes) => { stderrWrites = stderrWrites.then(() => stderr.writeFile(bytes)).catch(writeFailed) })
  const watchdog = setTimeout(() => {
    timedOut = true
    try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
  }, timeoutMs)
  const result = await new Promise((resolve) => {
    child.once('error', (value) => { error = failure(value) })
    child.once('close', (code, signal) => resolve({ code, signal, pid: child.pid ?? null }))
  })
  clearTimeout(watchdog)
  try { await Promise.all([stdoutWrites, stderrWrites]) } finally { await stdout.close(); await stderr.close() }
  return { ...result, error, timedOut }
}

async function execute(check, directory, timeoutMs, fingerprint) {
  const key = checkKey(check), root = path.join(directory, key)
  await fs.mkdir(root)
  const live = await fs.mkdtemp(path.join(os.tmpdir(), 'pi-migration-check-'))
  const env = childEnvironment(live)
  const args = ['--experimental-strip-types']
  if (check.kind === 'tests') args.push('--import', pathToFileURL(script).href, '--test', '--test-concurrency=1', `--test-reporter=${pathToFileURL(script).href}`, `--test-name-pattern=${testNamePattern(check.names)}`, path.join(repository, check.file))
  else {
    args.push(path.join(repository, 'scripts/f03-task-matrix.mjs'), '--scenario', check.id, '--out', path.join(root, 'disk'))
    if (check.negative) args.push('--negative-control', 'artifact-content')
    delete env.PI_MATRIX_MODE
  }
  const command = [process.execPath, ...args], startedAt = new Date().toISOString(), started = performance.now()
  const stdoutFile = path.join(root, 'stdout.jsonl'), stderrFile = path.join(root, 'stderr.log')
  const before = await snapshot([check])
  let assessment, processResult
  try {
    processResult = await runProcess(command, { cwd: repository, env, timeoutMs, stdoutFile, stderrFile })
    if (check.kind === 'tests') {
      let guard = null
      try {
        const records = await Promise.all((await fs.readdir(live)).filter((name) => /^guard\.json\.\d+\.json$/.test(name)).map(async (name) => JSON.parse(await fs.readFile(path.join(live, name), 'utf8'))))
        if (records.length) guard = { installed: records.every((entry) => entry.installed) && records.some((entry) => entry.pid === processResult.pid) && records.some((entry) => entry.pid !== processResult.pid),
          mode: 'all-network-denied', realModelRequests: 0, blockedNetworkOperations: records.flatMap((entry) => entry.blockedNetworkOperations), processes: records }
      } catch {}
      if (guard) await json(path.join(root, 'guard.json'), guard)
      assessment = evaluateTests(check, await fs.readFile(stdoutFile, 'utf8'), processResult, guard)
      assessment.measurements = { modelKind: check.modelKind, substituteRequests: check.modelKind === 'tool-only' ? 0 : null, realModelRequests: guard?.installed ? 0 : null, reportedUsage: null, toolExecutions: null,
        observedModelIdentities: guard?.processes?.flatMap((entry) => entry.retainedFixtureSample?.modelIdentities ?? []) ?? [], modelIdentitySampleIsPartial: check.modelKind !== 'tool-only',
        reason: 'Tool-only suites do not invoke a model. Substitute totals/usage remain null when not exposed; final retained fixture samples are partial. Actual named assertions are evidence, not real-provider quality/billing.', guard }
    } else {
      let report
      try { report = JSON.parse(await fs.readFile(path.join(root, 'disk/matrix.json'), 'utf8')) } catch {}
      assessment = evaluateDisk(check, report, processResult)
    }
  } catch (error) { assessment = { status: 'fail', reason: failure(error), tests: [] } }
  const after = await snapshot([check])
  if (before.digest !== after.digest) { assessment.status = 'fail'; assessment.reason = 'Source changed during this check; rerun after the coordinator freezes sources' }
  const files = await walk(root)
  const result = { key, check, ...assessment, command, cwd: repository, startedAt, completedAt: new Date().toISOString(), durationMs: performance.now() - started,
    process: processResult, sourceEvidence: { stableDuringRun: before.digest === after.digest, before, after, matrixBaseline: fingerprint },
    isolation: { liveRoot: live, environment: 'allowlist; no inherited credentials, proxy, NODE_OPTIONS or mutation flags', productionDataAccess: 'isolated HOME/USERPROFILE/XDG_CONFIG_HOME/APPDATA/LOCALAPPDATA/data and PI_CODING_AGENT_DIR', cleanup: 'pending' },
    evidence: await Promise.all(files.map(evidence)) }
  try { await fs.rm(live, { recursive: true, force: true }); result.isolation.cleanup = 'pass' }
  catch (error) { result.isolation.cleanup = failure(error); result.status = 'fail'; result.reason = 'Isolated live data cleanup failed' }
  await json(path.join(root, 'execution.json'), result)
  return result
}

export function summarize(ids, executions) {
  return plan(ids).scenarios.map((row) => {
    const checks = row.checks.map((check) => ({ key: checkKey(check), contract: check.contract, execution: executions.find((entry) => entry.key === checkKey(check)) ?? null }))
    const missing = checks.filter((check) => !check.execution).map((check) => check.key)
    const failed = checks.some((check) => check.execution?.status === 'fail')
    const skipped = checks.some((check) => check.execution?.status === 'skip')
    const complete = !row.handoff && !row.gaps.length && !missing.length && !skipped
    return { ...row, checks, status: failed ? 'fail' : complete ? 'pass' : 'skip',
      executionStatus: failed ? 'fail' : missing.length || skipped || !checks.length ? 'skip' : 'pass',
      coverage: row.handoff ? 'pending-delivery' : row.gaps.length ? 'partial' : missing.length || skipped ? 'not-executed' : 'verified',
      missingChecks: missing }
  })
}

export async function loadMerge(file, currentSnapshot) {
  const report = JSON.parse(await fs.readFile(file, 'utf8'))
  if (report.schema !== SCHEMA || report.repository !== repository || !Array.isArray(report.executions)) throw new Error('Merge requires this runner schema and repository')
  const current = new Map(currentSnapshot.files.map((entry) => [entry.file, entry.sha256]))
  for (const execution of report.executions) {
    if (execution.key !== checkKey(execution.check) || !MATRIX.some((row) => row.checks.some((check) => checkKey(check) === execution.key))) throw new Error('Merge contains unknown or modified check contracts')
    if (!execution.sourceEvidence?.stableDuringRun || execution.sourceEvidence.before?.digest !== execution.sourceEvidence.after?.digest) throw new Error('Cannot merge source-unstable evidence')
    for (const entry of execution.sourceEvidence.after.files) if (current.get(entry.file) !== entry.sha256) throw new Error(`Merge evidence is stale: ${entry.file}`)
    const required = currentSnapshot.files.filter((entry) => entry.file.startsWith('tests/') ? entry.file.startsWith('tests/helpers/') || entry.file === execution.check.file : entry.file === 'scripts/f03-task-matrix.mjs' ? execution.check.kind === 'disk' : true)
    if (!required.length || JSON.stringify(required) !== JSON.stringify(execution.sourceEvidence.after.files) || hash(JSON.stringify(required)) !== execution.sourceEvidence.after.digest) throw new Error('Merge source scope/fingerprint is incomplete or stale')
    if (!execution.evidence?.length) throw new Error('Merge evidence is empty')
    for (const entry of execution.evidence) if ((await evidence(entry.path)).sha256 !== entry.sha256) throw new Error(`Merge evidence changed: ${entry.path}`)
    // Re-evaluate raw evidence rather than accepting a copied status label.
    const stdout = execution.evidence.find((entry) => path.basename(entry.path) === 'stdout.jsonl')
    let verified
    if (execution.check.kind === 'tests') {
      const guard = execution.evidence.find((entry) => path.basename(entry.path) === 'guard.json')
      verified = evaluateTests(execution.check, await fs.readFile(stdout.path, 'utf8'), execution.process, guard ? JSON.parse(await fs.readFile(guard.path, 'utf8')) : null)
    } else {
      const diskReport = execution.evidence.find((entry) => entry.path.endsWith(`${path.sep}disk${path.sep}matrix.json`))
      verified = evaluateDisk(execution.check, diskReport ? JSON.parse(await fs.readFile(diskReport.path, 'utf8')) : null, execution.process)
    }
    if (execution.status !== verified.status || execution.isolation?.cleanup !== 'pass') throw new Error('Merge execution status does not match replayed evidence/cleanup')
  }
  return report
}

export async function main(opts) {
  if (opts.help) { console.log('Usage: node --experimental-strip-types scripts/pi-migration-matrix.mjs --list | --all | --scenario M-08,M-17 [--test-file tests/piPolicyResources.test.mjs] [--out ABS_NEW_DIR] [--merge REPORT_JSON] [--timeout-ms 180000]\nNo selection prints the coverage plan. --test-file restricts execution to catalogued checks and preserves missing-check status. --all runs sequentially; installation/rollback remain pending. Exit: 0 complete, 1 failure, 2 incomplete/pending.'); return 0 }
  const selected = plan(opts.ids.length ? opts.ids : undefined)
  if (opts.testFiles.length) selected.checks = selected.checks.filter((check) => opts.testFiles.includes(check.file))
  if (opts.list || (!opts.all && !opts.ids.length && !opts.merges.length && !opts.testFiles.length)) {
    console.log(JSON.stringify({ schema: SCHEMA, mode: 'plan-only', scenarios: selected.scenarios, status: 'skip', reason: 'No tests executed; use --scenario or --all explicitly' }, null, 2)); return 0
  }
  const directory = await outputDirectory(opts.out), runId = randomUUID(), startedAt = new Date().toISOString()
  // Include all selectable test paths in the merge validation snapshot.
  const before = await snapshot(plan().checks), executions = [], mergedReports = []
  for (const file of opts.merges) {
    const merged = await loadMerge(path.resolve(file), before)
    mergedReports.push(await evidence(path.resolve(file)))
    for (const execution of merged.executions) {
      if (executions.some((entry) => entry.key === execution.key)) throw new Error('Duplicate merge check; use disjoint scenario reports or rerun explicitly')
      executions.push(execution)
    }
  }
  const shouldRun = opts.all || opts.ids.length > 0 || opts.testFiles.length > 0
  if (shouldRun) for (const check of selected.checks) {
    if (executions.some((entry) => entry.key === checkKey(check))) continue
    const result = await execute(check, directory, opts.timeoutMs, before.digest)
    executions.push(result)
    console.log(`${result.status.toUpperCase()} ${check.kind === 'disk' ? `disk:${check.id}${check.negative ? ':negative' : ''}` : check.file} (${Math.round(result.durationMs)}ms)`)
    // Keep a readable partial report even if an outer process interrupts later.
    await json(path.join(directory, 'progress.json'), { schema: SCHEMA, runId, status: 'running', executions })
  }
  const after = await snapshot(plan().checks), stable = before.digest === after.digest
  const scenarios = summarize(undefined, executions)
  const counts = Object.fromEntries(['pass', 'fail', 'skip'].map((status) => [status, scenarios.filter((entry) => entry.status === status).length]))
  const status = counts.fail || !stable ? 'fail' : counts.skip ? 'skip' : 'pass'
  const report = { schema: SCHEMA, runId, repository, startedAt, completedAt: new Date().toISOString(), command: [process.execPath, script, ...process.argv.slice(2)],
    status, selectedScenarios: selected.scenarios.map((row) => row.id), sourceEvidence: { stableDuringRun: stable, before, after },
    mode: 'offline-real-SDK-and-production-handler-tests; deterministic substitutes; no real provider',
    realConditions: { status: 'pending', realModelRequests: executions.every((entry) => entry.measurements?.realModelRequests === 0) ? 0 : null, quality: 'not-validated', billing: 'not-validated', visual: 'not-validated' },
    summary: { scenarios: counts, checks: Object.fromEntries(['pass', 'fail', 'skip'].map((value) => [value, executions.filter((entry) => entry.status === value).length])), totalChecksExecuted: executions.length },
    measurements: { substituteRequests: executions.reduce((sum, entry) => sum + (entry.measurements?.substituteRequests ?? 0), 0), substituteRequestsArePartial: executions.some((entry) => entry.measurements?.substituteRequests == null), tools: 'See actual named assertions and disk checkpoints; uninstrumented totals remain null.' },
    mergeInterface: { schema: SCHEMA, command: '--merge REPORT_JSON [--merge REPORT_JSON ...] --out ABS_NEW_DIR', rules: 'Explicit report imports only; actual evidence hashes and current source fingerprints must match; raw events/disk report are re-evaluated; duplicate checks rejected.', externalDelivery: scenarios.filter((row) => row.handoff).map(({ id, handoff }) => ({ id, ...handoff })), note: 'Main agent may consume scenarios[].handoff.requiredEvidence and append its separate installation/rollback delivery report. This source runner never converts M-23/M-24 to pass.' },
    mergedReports, executions, scenarios }
  await json(path.join(directory, 'matrix.json'), report)
  console.log(`EVIDENCE ${path.join(directory, 'matrix.json')}\n${status.toUpperCase()} scenarios: ${counts.pass} pass / ${counts.fail} fail / ${counts.skip} skip; checks: ${executions.length}`)
  return status === 'pass' ? 0 : status === 'fail' ? 1 : 2
}

if (process.env.PI_MATRIX_MODE === 'preload') await installOfflineGuard()
else if (process.argv[1] && path.resolve(process.argv[1]) === script) {
  try { process.exitCode = await main(options(process.argv.slice(2))) }
  catch (error) { console.error(JSON.stringify({ status: 'fail', failure: failure(error) })); process.exitCode = 1 }
}
