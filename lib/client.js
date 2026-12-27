/**
 * DeepSeek Harness Browser/Electron Client Plugin Entry: dsh-whale-pet
 *
 * Zero third-party dependencies. Subscribes to the host plugin's same-origin SSE channel
 * (`/dsh-whale-pet/events`) and invokes `ctx.uiWorkspace.openSession(sessionId)` directly
 * whenever the user clicks a session card in Little Whale-Girl Pet — 100% zero macOS
 * Accessibility permissions required!
 */
window.__ModuleLoader__.load({
  id: 'dsh-whale-pet',
  factory: () => {
    const name = 'dsh-whale-pet'
    const inject = ['uiWorkspace']

    function apply(ctx) {
      let es = null
      let retryTimer = null
      let disposed = false
      let retryDelayMs = 1500
      let toastEl = null
      let dismissedKey = null

      const removeToast = () => {
        if (toastEl) {
          try {
            toastEl.remove()
          } catch {}
          toastEl = null
        }
      }

      const renderStatusToast = (status) => {
        if (disposed || typeof document === 'undefined' || !document.body) return
        if (!status || typeof status !== 'object') return
        const phase = typeof status.phase === 'string' ? status.phase : ''
        if (phase === 'running' || phase === 'starting') {
          dismissedKey = null
          removeToast()
          return
        }
        if (phase !== 'downloading' && phase !== 'error' && phase !== 'unsupported') {
          return
        }

        const key = `${phase}:${status.updatedAt ?? ''}:${status.title ?? ''}:${status.message ?? ''}`
        if (dismissedKey && dismissedKey === key) {
          return
        }
        dismissedKey = null
        removeToast()

        const container = document.createElement('div')
        container.setAttribute('data-dsh-whale-pet-toast', '1')
        container.setAttribute('role', phase === 'error' ? 'alert' : 'status')
        container.style.position = 'fixed'
        container.style.top = '44px'
        container.style.left = '50%'
        container.style.transform = 'translateX(-50%)'
        container.style.zIndex = '1100'
        container.style.maxWidth = '520px'
        container.style.width = 'max-content'
        container.style.boxSizing = 'border-box'
        container.style.padding = '10px 14px'
        container.style.borderRadius = 'var(--dsw-radius-lg, 12px)'
        container.style.background = 'var(--dsw-alias-toast-bg, rgba(24, 24, 28, 0.94))'
        container.style.color = 'var(--dsw-alias-toast-label, #f5f5f7)'
        container.style.boxShadow = 'var(--dsw-shadow-lv3, 0 8px 28px rgba(0, 0, 0, 0.35))'
        container.style.border = phase === 'error'
          ? '1px solid rgba(255, 107, 107, 0.45)'
          : '1px solid rgba(255, 255, 255, 0.14)'
        container.style.fontSize = '13px'
        container.style.lineHeight = '1.45'
        container.style.display = 'flex'
        container.style.alignItems = 'flex-start'
        container.style.gap = '12px'
        container.style.backdropFilter = 'blur(10px)'

        const textWrap = document.createElement('div')
        textWrap.style.display = 'flex'
        textWrap.style.flexDirection = 'column'
        textWrap.style.gap = '3px'
        textWrap.style.minWidth = '0'

        const titleEl = document.createElement('div')
        titleEl.style.fontWeight = '600'
        titleEl.textContent = typeof status.title === 'string' && status.title.trim()
          ? status.title.trim()
          : (phase === 'downloading' ? '正在准备小鲸娘' : '小鲸娘状态提示')
        textWrap.appendChild(titleEl)

        if (typeof status.message === 'string' && status.message.trim()) {
          const msgEl = document.createElement('div')
          msgEl.style.opacity = '0.9'
          msgEl.style.wordBreak = 'break-word'
          msgEl.textContent = status.message.trim()
          textWrap.appendChild(msgEl)
        }

        if ((phase === 'error' || phase === 'unsupported') && typeof status.logPath === 'string' && status.logPath.trim()) {
          const logEl = document.createElement('div')
          logEl.style.fontSize = '11px'
          logEl.style.opacity = '0.72'
          logEl.style.fontFamily = 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace'
          logEl.style.wordBreak = 'break-all'
          logEl.textContent = `日志: ${status.logPath.trim()}`
          textWrap.appendChild(logEl)
        }

        container.appendChild(textWrap)

        const actionsWrap = document.createElement('div')
        actionsWrap.style.display = 'flex'
        actionsWrap.style.alignItems = 'center'
        actionsWrap.style.gap = '6px'
        actionsWrap.style.flexShrink = '0'

        const styleBtn = (btn, primary) => {
          btn.setAttribute('type', 'button')
          btn.style.cursor = 'pointer'
          btn.style.borderRadius = '6px'
          btn.style.padding = '4px 10px'
          btn.style.fontSize = '12px'
          btn.style.lineHeight = '1.3'
          btn.style.border = primary
            ? '1px solid rgba(99, 179, 237, 0.65)'
            : '1px solid rgba(255, 255, 255, 0.18)'
          btn.style.background = primary
            ? 'rgba(59, 130, 246, 0.28)'
            : 'rgba(255, 255, 255, 0.08)'
          btn.style.color = 'inherit'
        }

        if (phase === 'error' && status.canRetry) {
          const retryBtn = document.createElement('button')
          styleBtn(retryBtn, true)
          retryBtn.textContent = '重试'
          retryBtn.addEventListener('click', () => {
            if (retryBtn.disabled) return
            if (typeof fetch !== 'function') return
            retryBtn.disabled = true
            retryBtn.textContent = '重试中…'
            const restoreRetryBtn = () => {
              if (!disposed) {
                retryBtn.disabled = false
                retryBtn.textContent = '重试'
              }
            }
            Promise.resolve(
              fetch('/dsh-whale-pet/retry', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'X-DSH-Whale-Pet': '1' },
              }),
            )
              .then(async (res) => {
                if (disposed) return
                if (!res) {
                  restoreRetryBtn()
                  return
                }
                let data = null
                if (typeof res.json === 'function') {
                  try {
                    data = await res.json()
                  } catch {
                    data = null
                  }
                }
                if (disposed) return
                if (data && typeof data === 'object' && data.status && typeof data.status === 'object') {
                  renderStatusToast(data.status)
                }
                if (!res.ok || data?.ok === false || (!data?.triggered && !data?.inFlight)) {
                  restoreRetryBtn()
                }
              })
              .catch(() => {
                restoreRetryBtn()
              })
          })
          actionsWrap.appendChild(retryBtn)
        }

        const closeBtn = document.createElement('button')
        styleBtn(closeBtn, false)
        closeBtn.textContent = '关闭'
        closeBtn.addEventListener('click', () => {
          dismissedKey = key
          removeToast()
        })
        actionsWrap.appendChild(closeBtn)

        container.appendChild(actionsWrap)
        document.body.appendChild(container)
        toastEl = container
      }

      const scheduleReconnect = () => {
        if (disposed || retryTimer) return
        const isHidden = typeof document !== 'undefined' && Boolean(document.hidden)
        const baseWait = retryDelayMs
        const wait = isHidden ? Math.min(30000, Math.max(baseWait, 15000)) : baseWait
        retryDelayMs = Math.min(30000, Math.round(retryDelayMs * 1.6))
        retryTimer = setTimeout(() => {
          retryTimer = null
          connect()
        }, wait)
      }

      const connect = () => {
        if (disposed || es || typeof EventSource === 'undefined') return
        try {
          const currentEs = new EventSource('/dsh-whale-pet/events')
          es = currentEs
          currentEs.onopen = () => {
            if (disposed || es !== currentEs) return
            retryDelayMs = 1500
          }
          currentEs.onmessage = (ev) => {
            if (disposed || es !== currentEs) return
            try {
              const msg = JSON.parse(ev.data)
              if (
                msg &&
                msg.type === 'open-session' &&
                typeof msg.sessionId === 'string' &&
                msg.sessionId.length > 0
              ) {
                Promise.resolve(ctx.uiWorkspace?.openSession?.(msg.sessionId)).catch(() => {})
              } else if (msg && msg.type === 'pet-status' && msg.status && typeof msg.status === 'object') {
                renderStatusToast(msg.status)
              }
            } catch {
              // Ignore malformed events
            }
          }
          currentEs.onerror = () => {
            if (es !== currentEs) return
            try {
              currentEs.close()
            } catch {}
            es = null
            scheduleReconnect()
          }
        } catch {
          es = null
          scheduleReconnect()
        }
      }

      const onVisibilityChange = () => {
        if (disposed) return
        if (typeof document !== 'undefined' && !document.hidden && !es) {
          if (retryTimer) {
            clearTimeout(retryTimer)
            retryTimer = null
          }
          retryDelayMs = 1500
          connect()
        }
      }
      if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', onVisibilityChange)
      }

      connect()

      ctx.effect(
        () => () => {
          disposed = true
          removeToast()
          if (typeof document !== 'undefined') {
            document.removeEventListener('visibilitychange', onVisibilityChange)
          }
          if (retryTimer) {
            clearTimeout(retryTimer)
            retryTimer = null
          }
          const currentEs = es
          es = null
          try {
            currentEs?.close()
          } catch {}
        },
        'dsh-whale-pet: zero-permission native session switcher',
      )
    }

    return { name, inject, apply }
  },
})
