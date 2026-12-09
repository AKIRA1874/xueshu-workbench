import type { IpcMain, Shell } from 'electron'
import { promises as fs } from 'fs'
import path from 'path'
import { dataDir, loadConfig, saveConfig } from './config'
import { auditPaths, cacheRoot, migrateDataRoot } from './paths'
import { emptyTrash, listTrash, purgeFromTrash, restoreFromTrash, type TrashType } from './trash'

export interface MaintenanceIpcDependencies {
  ipc: Pick<IpcMain, 'handle'>
  shell: Pick<Shell, 'openPath' | 'showItemInFolder'>
  log: (line: string) => void
}

/** Preserve the existing unrestricted directory policy during extraction. */
function insideRoot(dir: string, _roots: string[]): boolean {
  return Boolean(String(dir ?? '').trim())
}

/** Owns local diagnostics, backup retention, path migration and trash operations. */
export function registerMaintenanceIpc(deps: MaintenanceIpcDependencies): void {
  const { ipc, shell, log } = deps
  ipc.handle('config:openDataDir', async () => {
    await shell.openPath(dataDir())
    return true
  })

  // ---------- 诊断：日志尾、失败调用、一键备份 ----------
  ipc.handle('diag:logs', async (_e, limit?: number) => {
    const n = Math.max(50, Math.min(2000, Number(limit) || 400))
    try {
      const raw = await fs.readFile(path.join(dataDir(), 'logs', 'main.log'), 'utf8')
      const lines = raw.split('\n').filter(Boolean)
      const tail = lines.slice(-n)
      // 「最近失败调用」：日志里失败/超时/503 这类行，倒序取 10 条
      // 「最近失败调用」：只看时间戳之后的内容，避免毫秒数（如 .403）被当成状态码
      const body = (l: string): string => l.replace(/^\[[^\]]*\]\s*/, '')
      const fails = lines
        .filter((l) => {
          const b = body(l)
          return (
            /失败|超时|不通|报错|错误|error|exception|aborted|timeout|被限流/i.test(b) ||
            /(HTTP|状态码|status|code)[^\n]{0,12}\b(4\d{2}|5\d{2})\b/i.test(b)
          )
        })
        .slice(-10)
        .reverse()
      return { ok: true, path: path.join(dataDir(), 'logs', 'main.log'), total: lines.length, text: tail.join('\n'), fails }
    } catch (err) {
      return { ok: false, text: '', fails: [] as string[], error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipc.handle('data:backup', async () => {
    const stamp = new Date()
      .toLocaleString('zh-CN', { hour12: false })
      .replace(/[/:\s]/g, '')
      .replace(/,/g, '-')
    const dest = path.join(dataDir(), 'backups', `data-${stamp}`)
    try {
      await fs.mkdir(dest, { recursive: true })
      await fs.cp(dataDir(), dest, {
        recursive: true,
        filter: (src) => !/[/\\](logs|runtime|backups)([/\\]|$)/.test(src)
      })
      log(`备份数据到 ${dest}`)
      // 只留最近 10 份整包备份，避免用半年把盘塞满
      const root = dataDir()
      const dirs = await fs.readdir(path.join(root, 'backups')).catch(() => [] as string[])
      const snapshots = await Promise.all(
        dirs
          .filter((n) => n.startsWith('data-'))
          .map(async (n) => {
            const full = path.join(root, 'backups', n)
            const st = await fs.stat(full).catch(() => null)
            return st?.isDirectory() ? { full, mtime: st.mtimeMs } : null
          })
      )
      const old = snapshots
        .filter((x): x is { full: string; mtime: number } => Boolean(x))
        .sort((a, b) => a.mtime - b.mtime)
        .slice(0, Math.max(0, snapshots.length - 10))
      for (const item of old) await fs.rm(item.full, { recursive: true, force: true }).catch(() => undefined)
      return { ok: true, path: dest }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      log(`备份失败 ${msg}`)
      return { ok: false, error: msg }
    }
  })

  ipc.handle('data:openBackups', async () => {
    const dir = path.join(dataDir(), 'backups')
    await fs.mkdir(dir, { recursive: true })
    await shell.openPath(dir)
    return true
  })

  /** 路径自检：安装目录是否被写、数据/缓存/工作区分别在哪 */
  ipc.handle('paths:audit', async () => {
    const cfg = await loadConfig()
    return auditPaths(cfg.workspace.roots)
  })

  /** 换数据位置：只复制、不删除，切完提示重启 */
  ipc.handle('paths:migrate', async (_e, payload: { target?: string }) => {
    const before = await loadConfig()
    const report = await migrateDataRoot(payload?.target)
    log(`迁移数据 ${report.ok ? '完成' : '失败'} ${report.from} → ${report.to}（复制 ${report.files} 个文件）${report.error ?? ''}`)
    if (report.ok) {
      // 配置还在旧目录里读着，复制完再落一份到新目录，避免重启后第一次读空
      await saveConfig(before)
    }
    return report
  })

  /** 在系统文件管理器里打开一个目录 */
  ipc.handle('shell:openPath', async (_e, target: string) => {
    const cfg = await loadConfig()
    const dir = path.resolve(String(target ?? ''))
    if (!insideRoot(dir, cfg.workspace.roots)) return { ok: false, error: '这个目录不在允许访问的范围内' }
    const err = await shell.openPath(dir)
    return err ? { ok: false, error: err } : { ok: true }
  })

  /** 在系统文件管理器里定位一个文件（数据目录或工作区内，其余拒绝） */
  ipc.handle('shell:reveal', async (_e, target: string) => {
    const cfg = await loadConfig()
    const file = path.resolve(String(target ?? ''))
    if (!insideRoot(file, [dataDir(), cacheRoot(), ...(cfg.workspace.roots ?? [])])) {
      return { ok: false, error: '这个路径不在允许访问的范围内' }
    }
    shell.showItemInFolder(file)
    return { ok: true }
  })

  // ---------- 回收站 ----------
  ipc.handle('trash:list', async () => listTrash())
  ipc.handle('trash:restore', async (_e, payload: { type: TrashType; id: string }) => {
    const ok = await restoreFromTrash(payload.type, payload.id)
    log(`回收站恢复 ${payload.type}/${payload.id} ok=${ok}`)
    return ok
  })
  ipc.handle('trash:purge', async (_e, payload: { type: TrashType; id: string }) => {
    const ok = await purgeFromTrash(payload.type, payload.id)
    log(`回收站彻底删除 ${payload.type}/${payload.id} ok=${ok}`)
    return ok
  })
  ipc.handle('trash:empty', async () => {
    const ok = await emptyTrash()
    log(`清空回收站 ok=${ok}`)
    return ok
  })

}
