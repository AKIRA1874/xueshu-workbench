import { isUserFileOperation, setWriteGuard } from './atomic.ts'
import { assertDeletable, assertManagedWritable, assertUserFileDeletable, assertUserFileWritable } from './paths.ts'

/**
 * 全部落盘的唯一边界（主进程启动时装一次）。
 *
 * 两条边界，按「这段代码在替谁落盘」区分（见 atomic.asUserFileOperation）：
 * - 应用内部存储（配置、会话、论文、译文、备份）：只许写数据目录与缓存目录，安装目录永远只读；
 * - 用户授权的文件操作（助手的 write_file / edit_file / move_file 及其撤销）：
 *   用户目录放行，但数据目录、缓存目录、安装目录一律拒绝——助手不能借工具改应用自己的状态。
 */
export function installWriteGuard(): void {
  setWriteGuard((file, mode) => {
    const userScope = isUserFileOperation()
    if (mode === 'delete') {
      if (userScope) assertUserFileDeletable(file)
      else assertDeletable(file)
      return
    }
    if (userScope) assertUserFileWritable(file)
    else assertManagedWritable(file)
  })
}
