import { parseJsonWithRepair } from '@earendil-works/pi-ai'
import {
  arr,
  bigint,
  bool,
  bytes,
  compile,
  int,
  lit,
  map,
  nul,
  nullable,
  num,
  obj,
  oneOf,
  opt,
  recursive,
  str,
  tuple,
  union,
  unknown,
  unsafe
} from '@earendil-works/pi-schema'
import { formats } from '@earendil-works/pi-schema/formats'

/**
 * 学术项目清单 schema：把 pi-schema 的全部 builders 用在真实数据上。
 * 论文/素材/翻译/视觉工具都可以复用它校验 JSON，而不是只依赖手写断言。
 */

const attachment = union([
  obj({ kind: lit('file'), path: str({ description: '白名单目录内的路径' }) }),
  obj({ kind: lit('url'), url: str({ description: 'http(s) 链接' }) })
])

export const projectManifestSchema = obj({
  schemaVersion: int({ minimum: 1, maximum: 99 }),
  title: str(),
  subtitle: opt(str()),
  year: opt(int({ minimum: 1900, maximum: 2100 })),
  tags: arr(str(), { maxItems: 64, uniqueItems: true }),
  authors: arr(
    obj({
      name: str(),
      affiliation: opt(str()),
      orcid: opt(str())
    }),
    { maxItems: 128 }
  ),
  /** 章节树，recursive 演示自引用 */
  outline: opt(
    recursive<{ name: string; children?: unknown[] }>('outlineNode', (self) =>
      obj({
        name: str(),
        children: opt(arr(self))
      }) as never
    )
  ),
  /** 任意键值元数据 */
  metadata: map(unknown()),
  /** 附件字节，仅内部使用 */
  attachmentBytes: opt(bytes({ maxLength: 10_000_000 })),
  /** 文件大小，bytes builder 之外的另一种整数表达 */
  size: opt(bigint({ minimum: 0n })),
  /** 删除标记：null 表示显式清空 */
  deletedAt: opt(nullable(int())),
  /** 复杂载荷交给业务代码自检 */
  payload: opt(unsafe<Record<string, unknown>>(unknown())),
  /** 二选一：本地文件或链接 */
  source: opt(attachment),
  /** 相关链接，走 URL format 校验 */
  url: opt(str({ format: 'url' })),
  /** 置信度，0-1 */
  confidence: opt(num({ minimum: 0, maximum: 1 })),
  /** [引用键, 年份] 二元组 */
  citationKey: opt(tuple([str(), int({ minimum: 1900, maximum: 2100 })])),
  /** 单值枚举 */
  stage: opt(oneOf(['idea', 'outline', 'draft', 'review', 'final'])),
  /** 布尔开关 */
  archived: opt(bool()),
  /** 显式 null 字段 */
  note: opt(nul())
})

export type ProjectManifest = typeof projectManifestSchema extends never ? never : Record<string, unknown>

const validator = compile(projectManifestSchema, { coerce: true, formats })

export function validateProjectManifest(value: unknown):
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; errors: string[] } {
  const result = validator.parse(value)
  if (result.ok) return { ok: true, value: result.value as Record<string, unknown> }
  return {
    ok: false,
    errors: result.errors.map((err) => `${err.path || '/'}: ${err.message}`)
  }
}

/** 设置页表单也复用它，输入空值直接给出可读错误 */
export function parseJsonWithSchema(raw: string): ReturnType<typeof validateProjectManifest> {
  try {
    // 模型手写的 JSON 常有尾逗号/代码围栏/未转义换行，先走 pi-ai 的 repair。
    return validateProjectManifest(parseJsonWithRepair(raw))
  } catch (err) {
    return { ok: false, errors: [String((err as Error)?.message ?? err)] }
  }
}
