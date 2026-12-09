import { spawn } from 'child_process'
import { promises as fs } from 'fs'
import path from 'path'
import { dataDir } from './config'

/**
 * 扫描件识别：调用 Windows 自带的 OCR 引擎（Windows.Media.Ocr）。
 * 不装任何第三方模型，离线可用；中文识别语言跟随系统已安装的语言包。
 * 走 Windows PowerShell 5.1（WinRT 投影只有它认），脚本落盘时必须带 BOM，
 * 否则中文路径会被按 ANSI 解码成乱码。
 */

const SCRIPT = String.raw`param([string]$Path)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Runtime.WindowsRuntime
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType = WindowsRuntime]
$null = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Foundation, ContentType = WindowsRuntime]

$asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -like 'IAsyncOperation*'
})[0]
function Await($op, $type) {
  $task = $asTask.MakeGenericMethod($type).Invoke($null, @($op))
  $task.Wait(-1) | Out-Null
  $task.Result
}

$bytes = [System.IO.File]::ReadAllBytes($Path)
$stream = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
$writer = New-Object Windows.Storage.Streams.DataWriter($stream)
$writer.WriteBytes($bytes)
Await ($writer.StoreAsync()) ([uint32]) | Out-Null
$writer.DetachStream() | Out-Null
$stream.Seek(0)

$decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if (-not $engine) { [Console]::Error.Write('NO_ENGINE'); exit 2 }

$result = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
$lines = @()
foreach ($line in $result.Lines) { $lines += $line.Text }
[Console]::Out.Write(($lines -join [Environment]::NewLine))
`

let scriptReady: Promise<string> | null = null

function psExe(): string {
  return process.env.SystemRoot
    ? path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe'
}

async function ensureScript(): Promise<string> {
  if (!scriptReady) {
    scriptReady = (async () => {
      const dir = path.join(dataDir(), 'ocr')
      await fs.mkdir(dir, { recursive: true })
      const file = path.join(dir, 'ocr.ps1')
      await fs.writeFile(file, `\uFEFF${SCRIPT}`, 'utf8')
      return file
    })()
  }
  return scriptReady
}

/** Windows OCR 会在中文字之间插空格，这里把汉字/中文标点之间的空白收掉 */
function tidy(text: string): string {
  let out = text.replace(/\r\n/g, '\n').replace(/[ \t]+/g, ' ')
  const cjk = '\\u4e00-\\u9fa5，。；：！？、（）《》“”‘’【】—…'
  const re = new RegExp(`([${cjk}])\\s+(?=[${cjk}])`, 'g')
  for (let i = 0; i < 4; i++) out = out.replace(re, '$1')
  return out
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .join('\n')
    .trim()
}

export interface OcrResult {
  ok: boolean
  text: string
  error?: string
}

/** 对单张图片做 OCR */
export async function ocrImageFile(file: string): Promise<OcrResult> {
  try {
    await fs.access(file)
  } catch {
    return { ok: false, text: '', error: '图片不存在' }
  }
  const script = await ensureScript()
  return new Promise<OcrResult>((resolve) => {
    const child = spawn(psExe(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, file], {
      windowsHide: true
    })
    let out = ''
    let err = ''
    const timer = setTimeout(() => {
      child.kill()
      resolve({ ok: false, text: '', error: '识别超时（120 秒）' })
    }, 120000)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      out += chunk
    })
    child.stderr.on('data', (chunk: string) => {
      err += chunk
    })
    child.on('error', (e) => {
      clearTimeout(timer)
      resolve({ ok: false, text: '', error: `调用系统 OCR 失败：${e.message}` })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 2 || err.includes('NO_ENGINE')) {
        resolve({ ok: false, text: '', error: '系统里没有可用的 OCR 语言包，请在「设置 → 时间和语言 → 语言」里安装中文/英文的 OCR 组件' })
        return
      }
      const text = tidy(out)
      if (code !== 0 && !text) {
        resolve({ ok: false, text: '', error: tidy(err).slice(0, 300) || `识别进程退出码 ${code}` })
        return
      }
      if (!text) {
        resolve({ ok: false, text: '', error: '这一页没识别出文字，换一张更清晰的图再试' })
        return
      }
      resolve({ ok: true, text })
    })
  })
}

/** 对 base64 图片做 OCR（PDF 每页在渲染进程栅格化后送过来） */
export async function ocrBase64(base64: string): Promise<OcrResult> {
  const dir = path.join(dataDir(), 'ocr', 'tmp')
  await fs.mkdir(dir, { recursive: true })
  const file = path.join(dir, `p-${Date.now()}-${Math.random().toString(36).slice(2, 7)}.png`)
  try {
    await fs.writeFile(file, Buffer.from(String(base64).replace(/^data:image\/\w+;base64,/, ''), 'base64'))
    return await ocrImageFile(file)
  } catch (err) {
    return { ok: false, text: '', error: err instanceof Error ? err.message : String(err) }
  } finally {
    fs.unlink(file).catch(() => undefined)
  }
}
