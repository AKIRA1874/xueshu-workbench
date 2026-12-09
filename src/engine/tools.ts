// @ts-nocheck
// 说明：本文件的核心工具实现从既有构建产物还原，行为与 v0.9.25 一致；
// 目录访问限制已移除：绝对路径直接放行，相对路径以默认工作目录解析。
// 写 / 改 / 移三类文件工具在 ./fileTools.ts：它们决定助手能改哪些文件，单独成模块并有测试覆盖。
import type { AgentTool } from '@earendil-works/pi-agent-core'
import { arr, bool, int, nullable, num, obj, opt, str, unsafe, unknown } from '@earendil-works/pi-schema'
import { promises } from 'fs'
import path from 'path'
import { generateImage } from '../pi/images'
import type { AppConfig } from '../main/config'
import { classifyText } from '../pi/classify'
import { parseJsonWithSchema, validateProjectManifest } from '../pi/schema'
import { enumParam } from '../pi/tooling'
import { asUserFileOperation, writeTextAtomic } from '../main/atomic.ts'
import { assertUserFileWritable } from '../main/paths.ts'
import { normalizeTodos, todoSummary } from '../shared/todo'
import { fail, ok, okImage } from '../shared/toolResult'
import { createEditFileTool, createMoveFileTool, createWriteFileTool, resolveInRoots } from './fileTools.ts'

export { createEditFileTool, createMoveFileTool, createWriteFileTool, resolveInRoots } from './fileTools.ts'

/** 搜文本默认跳过的目录：这些目录要么是依赖/产物，要么是版本库，扫了只会拖慢 */
const SKIP_DIRS = new Set([
	'node_modules',
	'.git',
	'.svn',
	'.hg',
	'out',
	'dist',
	'build',
	'release',
	'.next',
	'.nuxt',
	'.cache',
	'coverage',
	'target',
	'vendor'
])

function createReadFileTool(ctx): AgentTool {
	return {
		name: "read_file",
		label: "读取文件",
		description: "读取本机任意目录的文本文件全文（txt/md/tex/bib/csv/json/html 等）。路径可以是绝对路径，也可以是相对默认工作目录的路径。超过 200KB 会截断。",
		parameters: obj({ path: str({ description: "要读取的文件路径" }) }),
		outputSchema: obj({
			path: str(),
			size: int({ minimum: 0 }),
			truncated: bool()
		}),
		replay: "safe",
		execute: async (_toolCallId, params) => {
			const resolved = resolveInRoots(params?.path, ctx.roots);
			if (!resolved.ok) return fail(`读取失败：${resolved.reason}`);
			try {
				const stat = await promises.stat(resolved.full);
				if (stat.isDirectory()) return fail(`这是一个目录，不是文件：${resolved.full}`);
				const limit = 204800;
				const buf = await promises.readFile(resolved.full);
				const truncated = buf.byteLength > limit;
				const text = buf.subarray(0, limit).toString("utf-8");
				return ok(`文件：${resolved.full}\n大小：${stat.size} 字节${truncated ? "（已截断到 200KB）" : ""}\n\n${text}`, {
					path: resolved.full,
					size: stat.size,
					truncated
				});
			} catch (err) {
				return fail(`读取失败：${err?.message ?? err}`);
			}
		}
	};
}
var IMAGE_MIME = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".webp": "image/webp",
	".gif": "image/gif",
	".bmp": "image/bmp"
};
var readImageParams = obj({ path: str({ description: "图片路径" }) });
/** 让模型直接“看”图片；图片会作为 toolResult 的图片块回给视觉模型 */
function createReadImageTool(ctx): AgentTool {
	return {
		name: "read_image",
		label: "读取图片",
		description: "读取本机任意目录的图片并直接查看（png/jpg/webp/gif/bmp，最大 10MB）。适合核对截图、图表、扫描页、公式截图。文字类扫描件优先用 OCR 链路。",
		parameters: readImageParams,
		outputSchema: obj({
			path: str(),
			bytes: int({ minimum: 0 }),
			mimeType: str()
		}),
		replay: "safe",
		execute: async (_toolCallId, params) => {
			const resolved = resolveInRoots(params?.path, ctx.roots);
			if (!resolved.ok) return fail(`读取图片失败：${resolved.reason}`);
			const mimeType = IMAGE_MIME[path.extname(resolved.full).toLowerCase()];
			if (!mimeType) return fail(`不支持的图片格式：${path.extname(resolved.full) || "无扩展名"}`);
			try {
				const stat = await promises.stat(resolved.full);
				if (!stat.isFile()) return fail(`不是文件：${resolved.full}`);
				if (stat.size > 0xa00000) return fail(`图片超过 10MB（${stat.size} 字节），先压缩再读`);
				const buf = await promises.readFile(resolved.full);
				return okImage(`图片：${resolved.full}\n大小：${stat.size} 字节\n类型：${mimeType}`, {
					data: buf.toString("base64"),
					mimeType
				}, {
					path: resolved.full,
					bytes: stat.size,
					mimeType
				});
			} catch (err) {
				return fail(`读取图片失败：${err?.message ?? err}`);
			}
		}
	};
}
/** 文生图：优先用设置里接的生图模型，没有再用 pi 内置图像模型；结果落盘并作为图片返回 */
function createGenerateImageTool(cfg, modelId): AgentTool {
	return {
		name: "generate_image",
		label: "生成图片",
		description: "用已配置的图像模型生成一张图片。适合插图、示意图、封面；生成需要调用付费图像接口，返回图片和本地文件路径。",
		replay: "never",
		executionMode: "sequential",
		parameters: obj({
			prompt: str({ description: "图片描述，尽量具体" }),
			aspectRatio: opt(str({ description: "比例，如 1:1、16:9、9:16" })),
			size: opt(str({ description: "分辨率档位，如 1K、2K" }))
		}),
		outputSchema: obj({
			provider: str(),
			model: str(),
			path: opt(str())
		}),
		async execute(_id, params) {
			try {
				const r = await generateImage({
					prompt: String(params.prompt ?? ""),
					aspectRatio: params.aspectRatio ? String(params.aspectRatio) : void 0,
					size: params.size ? String(params.size) : void 0,
					modelId,
					cfg
				});
				if (!r.ok || !r.data || !r.mimeType) return fail(r.error ?? "图像生成失败");
				return {
					...okImage(`已生成图片：${r.path ?? ""}\n模型：${r.provider}/${r.model}`, {
						data: r.data,
						mimeType: r.mimeType
					}, {
						provider: r.provider,
						model: r.model,
						path: r.path
					}),
					...r.usage ? { usage: r.usage } : {}
				};
			} catch (err) {
				return fail(`图像生成失败：${err?.message ?? err}`);
			}
		}
	};
}
/** 文本/图片分类：用 pi 内置分类模型在给定标签中选择 */
function createClassifyTool(ctx, modelId): AgentTool {
	return {
		name: "classify_text",
		label: "文本分类",
		description: "把一段文本或一张图片归到给定标签之一，返回选择、置信度和概率。适合判断文档类型、语气、扫描页质量、图表类型。",
		replay: "safe",
		executionMode: "parallel",
		parameters: obj({
			text: str({ description: "待分类文本；只有图片时可留空" }),
			labels: str({ description: "候选标签，用逗号分隔，例如：论文,合同,新闻,说明书" }),
			image: opt(str({ description: "可选：图片路径，可以是本机任意路径" }))
		}),
		outputSchema: obj({
			choice: str(),
			confidence: opt(num({
				minimum: 0,
				maximum: 1
			})),
			provider: str(),
			model: str()
		}),
		async execute(_id, params) {
			const labels = String(params.labels ?? "").split(/[,，]/).map((s) => s.trim()).filter(Boolean);
			if (labels.length < 2) return fail("至少需要两个候选标签");
			let image;
			if (params.image) {
				const hit = resolveInRoots(String(params.image), ctx.roots);
				if (!hit.ok) return fail(hit.reason);
				const ext = path.extname(hit.full).toLowerCase();
				const mime = ext === ".png" ? "image/png" : ext === ".webp" ? "image/webp" : ext === ".gif" ? "image/gif" : "image/jpeg";
				image = {
					data: (await promises.readFile(hit.full)).toString("base64"),
					mimeType: mime
				};
			}
			const r = await classifyText({
				text: String(params.text ?? ""),
				labels,
				image,
				modelId
			});
			if (!r.ok) return fail(r.error ?? "分类失败");
			return {
				...ok(JSON.stringify(r, null, 2), {
					choice: r.choice,
					confidence: r.confidence,
					provider: r.provider,
					model: r.model
				}),
				...r.usage ? { usage: r.usage } : {}
			};
		}
	};
}
function createListDirTool(ctx): AgentTool {
	return {
		name: "list_dir",
		label: "列目录",
		description: "列出本机任意目录下某个文件夹的文件与子目录，用于定位文件。路径可以是绝对路径或相对根目录的路径。",
		parameters: obj({ path: str({ description: "目录路径" }) }),
		outputSchema: obj({
			path: str(),
			count: int({ minimum: 0 })
		}),
		replay: "safe",
		execute: async (_toolCallId, params) => {
			const resolved = resolveInRoots(params?.path, ctx.roots);
			if (!resolved.ok) return fail(`列目录失败：${resolved.reason}`);
			try {
				const entries = await promises.readdir(resolved.full, { withFileTypes: true });
				const lines = entries.slice(0, 300).map((e) => `${e.isDirectory() ? "[目录]" : "      "} ${e.name}`).join("\n");
				return ok(`${resolved.full}\n${lines || "（空目录）"}`, {
					path: resolved.full,
					count: entries.length
				});
			} catch (err) {
				return fail(`列目录失败：${err?.message ?? err}`);
			}
		}
	};
}
function createSearchTool(ctx): AgentTool {
	return {
		name: "search_text",
		label: "搜文本",
		description: "在本机任意目录里递归搜索文本（正则，忽略大小写），返回命中的文件、行号与该行内容。用于在论文/笔记/课题里找引用、术语、TODO。自动跳过 node_modules、.git、out、dist 等目录。",
		parameters: obj({
			path: str({
				description: "搜索起点目录或单个文件",
				minLength: 1
			}),
			pattern: str({
				description: "搜索内容，按正则解释；含特殊字符时会退回字面匹配",
				minLength: 1
			}),
			max_results: opt(int({
				minimum: 1,
				maximum: 200,
				description: "最多返回多少行，默认 60，上限 200"
			}))
		}),
		outputSchema: obj({
			hits: int({ minimum: 0 }),
			scanned: int({ minimum: 0 })
		}),
		replay: "safe",
		execute: async (_toolCallId, params, signal, onUpdate) => {
			const resolved = resolveInRoots(params?.path, ctx.roots);
			if (!resolved.ok) return fail(`搜索失败：${resolved.reason}`);
			const raw = String(params?.pattern ?? "");
			if (!raw) return fail("搜索失败：pattern 不能为空");
			let re;
			try {
				re = new RegExp(raw, "i");
			} catch {
				re = new RegExp(raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
			}
			const limit = Math.min(Math.max(Number(params?.max_results ?? 60), 1), 200);
			const hits = [];
			let scanned = 0;
			const walk = async (target, depth) => {
				if (hits.length >= limit || depth > 8) return;
				let stat;
				try {
					stat = await promises.stat(target);
				} catch {
					return;
				}
				if (stat.isDirectory()) {
					let entries = [];
					try {
						entries = await promises.readdir(target, { withFileTypes: true });
					} catch {
						return;
					}
					for (const e of entries) {
						if (hits.length >= limit) return;
						if (e.name.startsWith(".") && e.name !== ".cursor") continue;
						if (e.isDirectory() && SKIP_DIRS.has(e.name)) continue;
						await walk(path.join(target, e.name), depth + 1);
					}
					return;
				}
				if (!stat.isFile() || stat.size > 2097152) return;
				scanned++;
				if (onUpdate && scanned % 25 === 0) onUpdate({
					content: [{
						type: "text",
						text: `已扫描 ${scanned} 个文件，命中 ${hits.length} 行`
					}],
					details: {
						scanned,
						hits: hits.length
					}
				});
				let text = "";
				try {
					text = await promises.readFile(target, "utf-8");
				} catch {
					return;
				}
				if (text.includes("\0")) return;
				const lines = text.split(/\r?\n/);
				for (let i = 0; i < lines.length; i++) if (re.test(lines[i])) {
					hits.push(`${target}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
					if (hits.length >= limit) return;
				}
			};
			await walk(resolved.full, 0);
			if (hits.length === 0) return ok(`没有命中「${raw}」（扫描 ${scanned} 个文件）`, {
				hits: 0,
				scanned
			});
			return ok(`命中 ${hits.length} 行（扫描 ${scanned} 个文件）：\n${hits.join("\n")}`, {
				hits: hits.length,
				scanned
			});
		}
	};
}
function createFinishTaskTool(): AgentTool {
	return {
		name: "finish_task",
		label: "任务收尾",
		description: "当用户的所有要求都已落实、不需要再调用其他工具时调用它，明确结束本轮。只做收尾，不产生文件变更。",
		parameters: obj({ summary: opt(str({ description: "一句话总结这次完成了什么" })) }),
		outputSchema: obj({ done: bool() }),
		execute: async (_toolCallId, params) => {
			const summary = String(params?.summary ?? "").trim();
			return {
				content: [{
					type: "text",
					text: summary ? `任务完成：${summary}` : "任务完成"
				}],
				details: { done: true },
				structuredContent: { done: true },
				terminate: true
			};
		}
	};
}
/** 计划/待办（6-12）：多步任务先列清单，之后每次更新整份清单，让用户看见进度 */
export function createTodoTool(ctx: { onTodo?: (items: { text: string; done: boolean }[]) => void }): AgentTool {
	return {
		name: "todo_write",
		label: "更新待办",
		description: "多步任务开始前先列待办清单（3-8 条），之后每完成一步就再次调用并提交完整清单（覆盖旧的），把已完成项 done 置 true。单步小任务不用调用。",
		parameters: obj({
			items: arr(
				obj({
					text: str({ description: "这一步要做什么，一句话" }),
					done: opt(bool({ description: "是否已完成" }))
				})
			)
		}),
		outputSchema: obj({ total: int({ minimum: 0 }), done: int({ minimum: 0 }) }),
		replay: "safe",
		execute: async (_toolCallId, params) => {
			const items = normalizeTodos(params?.items);
			if (items.length === 0) return fail("待办清单为空：items 里至少要有一条 text");
			ctx.onTodo?.(items);
			const sum = todoSummary(items);
			return ok(sum.text, { total: sum.total, done: sum.done });
		}
	};
}
/** 课题清单：读/写 .workbench/project.json，用 pi-schema 全量校验 */
function createProjectMetaTool(ctx): AgentTool {
	return {
		name: "project_meta",
		label: "课题清单",
		description: "读取或写入当前课题的 .workbench/project.json（课题清单）。写入前会用完整 pi-schema 校验；字段包括标题、年份、作者、标签、章节树、附件、阶段等。",
		parameters: obj({
			action: enumParam(["read", "write"], { description: "读或写" }),
			value: opt(unsafe(unknown({ description: "写入时的完整课题清单对象" })))
		}),
		outputSchema: obj({
			action: str(),
			path: str(),
			manifest: opt(unsafe(unknown()))
		}),
		replay: "never",
		executionMode: "sequential",
		execute: async (_toolCallId, params) => {
			const root = ctx.roots[0];
			if (!root) return fail("没有可用的项目目录");
			const file = path.join(root, ".workbench", "project.json");
			if (params.action === "read") try {
				const checked = parseJsonWithSchema(await promises.readFile(file, "utf-8"));
				if (!checked.ok) return fail(`课题清单校验失败：${checked.errors.join("；")}`);
				return ok(JSON.stringify(checked.value, null, 2), {
					action: "read",
					path: file,
					manifest: checked.value
				});
			} catch (err) {
				return fail(`读取课题清单失败：${err?.message ?? err}`);
			}
			const checked = validateProjectManifest(params.value ?? {});
			if (!checked.ok) return fail(`课题清单校验失败：${checked.errors.join("；")}`);
			// 先过边界再建目录、落盘：课题目录落在黑猫数据目录里时直接拒绝，不留痕迹
			try {
				assertUserFileWritable(file);
			} catch (err) {
				return fail(`写入课题清单失败：${err?.message ?? err}`);
			}
			try {
				await promises.mkdir(path.dirname(file), { recursive: true });
				// 和写文件工具同一条边界：用户目录放行，黑猫数据目录禁入
				await asUserFileOperation(() => writeTextAtomic(file, JSON.stringify(checked.value, null, 2)));
				return ok(`课题清单已写入 ${file}`, {
					action: "write",
					path: file,
					manifest: checked.value
				});
			} catch (err) {
				return fail(`写入课题清单失败：${err?.message ?? err}`);
			}
		}
	};
}

export {
  createReadFileTool,
  createReadImageTool,
  createGenerateImageTool,
  createClassifyTool,
  createListDirTool,
  createSearchTool,
  createFinishTaskTool,
  createProjectMetaTool
}
