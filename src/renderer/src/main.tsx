import React from 'react'
import ReactDOM from 'react-dom/client'
import App from './App'
import './styles.css'

const root = document.getElementById('root') as HTMLElement

/** 渲染炸了也要看得见原因，不能只剩一块黑屏 */
function CrashScreen({ error }: { error: Error }): React.JSX.Element {
  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        zIndex: 9999,
        display: 'flex',
        flexDirection: 'column',
        gap: 12,
        padding: '48px 56px',
        background: 'var(--bg)',
        color: 'var(--text)',
        fontFamily: 'system-ui, "Microsoft YaHei", sans-serif'
      }}
    >
      <div style={{ fontSize: 15, fontWeight: 600 }}>界面渲染出错，已停下，避免进一步写坏数据</div>
      <div style={{ color: 'var(--err)', fontSize: 12.5, lineHeight: 1.7, wordBreak: 'break-word' }}>
        {String(error?.message || error)}
      </div>
      <pre
        style={{
          flex: 1,
          minHeight: 0,
          overflow: 'auto',
          margin: 0,
          padding: 14,
          borderRadius: 8,
          border: '1px solid var(--line)',
          background: 'var(--bg-3)',
          color: 'var(--muted-2)',
          fontSize: 11,
          lineHeight: 1.6,
          whiteSpace: 'pre-wrap'
        }}
      >
        {String(error?.stack || '')}
      </pre>
      <div style={{ display: 'flex', gap: 8 }}>
        <button
          onClick={() => location.reload()}
          style={{
            height: 30,
            padding: '0 14px',
            borderRadius: 7,
            border: '1px solid var(--accent)',
            background: 'rgba(127,166,255,.12)',
            color: 'var(--text)',
            fontSize: 12,
            cursor: 'pointer'
          }}
        >
          重新加载
        </button>
        <span style={{ color: 'var(--muted-3)', fontSize: 11.5, alignSelf: 'center' }}>
          数据已自动落盘；重新加载不会丢失已保存的内容
        </span>
      </div>
    </div>
  )
}

class Boundary extends React.Component<{ children: React.ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error }
  }

  componentDidCatch(error: Error, info: React.ErrorInfo): void {
    // 主进程会把渲染进程的 console.error 记进 main.log
    console.error('[renderer-crash]', error?.message, error?.stack, info?.componentStack)
  }

  render(): React.ReactNode {
    return this.state.error ? <CrashScreen error={this.state.error} /> : this.props.children
  }
}

// 组件树之外的异常（异步、事件回调）也收进同一个崩溃页
window.addEventListener('error', (e) => {
  console.error('[renderer-error]', e.message, e.error?.stack)
})
window.addEventListener('unhandledrejection', (e) => {
  console.error('[renderer-rejection]', String((e.reason as Error)?.message ?? e.reason))
})

ReactDOM.createRoot(root).render(
  <React.StrictMode>
    <Boundary>
      <App />
    </Boundary>
  </React.StrictMode>
)
