import { app, BrowserWindow, clipboard, dialog, shell } from 'electron'
import { createHash } from 'crypto'
import type { AuthEvent, AuthInteraction, AuthPrompt } from '@earendil-works/pi-ai'
import { builtinModels } from '@earendil-works/pi-ai/providers/all'
import { piCredentials } from './runtime'

let models: ReturnType<typeof builtinModels> | null = null

function authModels(): ReturnType<typeof builtinModels> {
  if (!models) models = builtinModels({ credentials: piCredentials })
  return models
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] ?? ch)
}

/**
 * 用一个小模态窗口收一次输入。data URL 页面 + executeJavaScript 返回 Promise，
 * 不依赖 preload，也不会把认证信息写进日志。
 */
async function askInWindow(prompt: AuthPrompt): Promise<string> {
  const isSelect = prompt.type === 'select'
  const label = escapeHtml(prompt.message)
  const placeholder = escapeHtml(('placeholder' in prompt ? prompt.placeholder : '') ?? '')
  const options = prompt.type === 'select' ? prompt.options : []
  const buttons = options
    .map(
      (o) =>
        `<button class="opt" data-id="${escapeHtml(o.id)}"><b>${escapeHtml(o.label)}</b>${
          o.description ? `<span>${escapeHtml(o.description)}</span>` : ''
        }</button>`
    )
    .join('')
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    body{font:13px system-ui,"Microsoft YaHei";background:#1f1f22;color:#eee;padding:18px;margin:0}
    h3{font-size:14px;margin:0 0 12px;font-weight:600;line-height:1.5}
    input{width:100%;box-sizing:border-box;padding:9px 10px;border:1px solid #444;border-radius:6px;background:#2a2a2e;color:#fff;outline:none}
    input:focus{border-color:#6b8afd}
    .row{display:flex;gap:8px;justify-content:flex-end;margin-top:14px}
    button{padding:7px 14px;border-radius:6px;border:1px solid #444;background:#333;color:#eee;cursor:pointer}
    button.primary{background:#4f6ef7;border-color:#4f6ef7}
    .opt{display:flex;flex-direction:column;align-items:flex-start;width:100%;margin:6px 0;text-align:left}
    .opt span{opacity:.65;font-size:11px;margin-top:2px}
    .opts{max-height:300px;overflow:auto}
  </style></head><body>
    <h3>${label}</h3>
    ${isSelect ? `<div class="opts">${buttons}</div>` : `<input id="v" type="${prompt.type === 'secret' ? 'password' : 'text'}" placeholder="${placeholder}" autofocus>`}
    <div class="row"><button id="cancel">取消</button>${isSelect ? '' : '<button class="primary" id="ok">确定</button>'}</div>
    <script>
      window.__authResult = new Promise((resolve) => {
        const input = document.getElementById('v')
        const ok = document.getElementById('ok')
        const cancel = document.getElementById('cancel')
        if (ok && input) ok.onclick = () => resolve(input.value)
        if (input) input.onkeydown = (e) => { if (e.key === 'Enter') resolve(input.value) }
        document.querySelectorAll('.opt').forEach((el) => { el.onclick = () => resolve(el.dataset.id) })
        cancel.onclick = () => resolve('__CANCEL__')
      })
    </script>
  </body></html>`
  const win = new BrowserWindow({
    width: isSelect ? 460 : 460,
    height: isSelect ? 420 : 220,
    parent: BrowserWindow.getFocusedWindow() ?? undefined,
    modal: true,
    show: false,
    minimizable: false,
    maximizable: false,
    webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true }
  })
  try {
    await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`)
    win.show()
    win.focus()
    const value = (await win.webContents.executeJavaScript('window.__authResult', true)) as string
    if (value === '__CANCEL__') throw new Error('已取消登录')
    return value
  } finally {
    if (!win.isDestroyed()) win.close()
  }
}

function notify(event: AuthEvent): void {
  if (event.type === 'auth_url') {
    void shell.openExternal(event.url).catch(() => undefined)
    return
  }
  if (event.type === 'device_code') {
    try {
      clipboard.writeText(event.userCode)
    } catch {
      /* 剪贴板不可用不影响登录 */
    }
    void shell.openExternal(event.verificationUri).catch(() => undefined)
    void dialog.showMessageBox({
      type: 'info',
      title: '需要登录授权',
      message: `验证码已复制：${event.userCode}`,
      detail: `浏览器已打开授权页。粘贴验证码完成登录后，这个窗口会自动继续。`
    })
    return
  }
  if (event.type === 'progress' || event.type === 'info') {
    // 进度只留在主进程日志，避免打断用户
  }
}

/** OAuth 登录：provider 自己决定是跳浏览器、设备码还是手填 code */
export async function loginBuiltinOAuth(providerId: string): Promise<{ ok: boolean; error?: string }> {
  const interaction: AuthInteraction = {
    prompt: askInWindow,
    notify
  }
  try {
    await authModels().login(providerId, 'oauth', interaction, {
      agentName: '黑猫',
      getDeviceId: () => createHash('sha1').update(app.getPath('userData')).digest('hex')
    })
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export async function logoutBuiltin(providerId: string): Promise<void> {
  await authModels().logout(providerId)
}

