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
