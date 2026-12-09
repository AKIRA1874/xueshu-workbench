/**
 * 工具结果的三段式：content 给模型看，details/structuredContent 给界面与审计用。
 * 之前这组 helper 在还原 tools.ts 时整段丢了，运行时直接 `fail is not defined`，
 * 所有文件工具（read_file/list_dir/search_text…）必挂。放在 shared 里，单测能直接打到。
 */
export interface ToolTextBlock {
  type: 'text'
  text: string
}

export interface ToolImageBlock {
  type: 'image'
  data: string
  mimeType: string
}

export interface ToolResult {
  content: Array<ToolTextBlock | ToolImageBlock>
  details?: Record<string, unknown>
  structuredContent?: Record<string, unknown>
  isError?: boolean
}

export function ok(text: string, structured?: Record<string, unknown>): ToolResult {
  const body = String(text ?? '')
  return {
    content: [{ type: 'text', text: body }],
    details: structured ?? {},
    structuredContent: structured ?? {}
  }
}

export function fail(text: string, structured?: Record<string, unknown>): ToolResult {
  const body = String(text ?? '') || '工具执行失败，但没有给出原因'
  return {
    content: [{ type: 'text', text: body }],
    details: structured ?? { error: body },
    structuredContent: structured ?? { error: body },
    isError: true
  }
}

/** 图片结果：文字说明 + image 块，视觉模型才能真的“看”到 */
export function okImage(
  text: string,
  image: { data: string; mimeType: string },
  structured?: Record<string, unknown>
): ToolResult {
  return {
    content: [{ type: 'text', text: String(text ?? '') }, { type: 'image', data: image.data, mimeType: image.mimeType }],
    details: structured ?? {},
    structuredContent: structured ?? {}
  }
}
