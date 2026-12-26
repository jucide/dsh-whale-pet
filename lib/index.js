/**
 * DeepSeek Harness Cordis Host Plugin: dsh-whale-pet (萌化小鲸娘桌面宠物)
 *
 * Zero third-party npm dependencies — runs directly inside DeepSeek Harness's Node runtime.
 * Bridges real-time Cordis session/agent/approval events to the ultra-lightweight native macOS
 * Swift 6 Little Whale-Girl desktop pet overlay and manages its full lifecycle via ctx.effect().
 */

import http from 'node:http'
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { accessSync, chmodSync, constants as fsConstants, existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ensureDesktopPetBinary } from './runtime-downloader.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = resolve(__dirname, '..')
const PKG_VERSION = (() => {
  try {
    const raw = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8'))
    return typeof raw?.version === 'string' && raw.version.trim() ? raw.version.trim() : '1.1.0'
  } catch {
    return '1.1.0'
  }
})()

export const name = 'dsh-whale-pet'

export function checkPlatformSupport(platform = process.platform, arch = process.arch) {
  if (platform === 'darwin' && arch !== 'arm64') {
    return {
      supported: false,
      kind: 'unsupported-intel-mac',
      message: `当前小鲸娘仅支持 Apple Silicon (arm64) Mac，检测到 ${arch}，暂不支持 Intel Mac`,
    }
  }
  if (platform === 'darwin' && arch === 'arm64') {
    return { supported: true, kind: 'macos-swift' }
  }
  if (platform === 'win32' && (arch === 'x64' || arch === 'arm64')) {
    return { supported: true, kind: 'tauri-desktop' }
  }
  return {
    supported: false,
    kind: 'unsupported-platform',
    message: `当前小鲸娘仅支持 Apple Silicon macOS 与 Windows 10/11 (x64/arm64)，检测到 ${platform}/${arch}，已跳过启动`,
  }
}

// Note: In Cordis 4.2, top-level `inject` treats every key as a REQUIRED service.
// Leave top-level `inject` empty so the plugin mounts immediately in any DSH profile,
// and dynamically bind optional services via ctx.inject(...) / ctx.get(...).
export const inject = []

const DEFAULT_BRIDGE_PORT = 47829
const DEFAULT_PET_PUSH_PORT = 47830

function humanToolSubtitle(toolName, completed) {
  const t = String(toolName || 'tool').toLowerCase()
  if (t.includes('bash') || t.includes('shell') || t.includes('pwsh') || t.includes('command')) {
    return completed ? '已执行终端命令' : '正在运行命令'
  }
  if (t.includes('edit') || t.includes('write') || t.includes('patch') || t.includes('replace')) {
    return completed ? '已编辑文件' : '正在编辑文件'
  }
  if (t.includes('read') || t.includes('view') || t.includes('glob') || t.includes('grep') || t.includes('search_file')) {
    return completed ? '已阅读代码' : '正在阅读文件'
  }
  if (t.includes('web') || t.includes('fetch') || t.includes('search')) {
    return completed ? '已完成联网查询' : '正在联网检索'
  }
  if (t.includes('subagent') || t.includes('spawn') || t.includes('team')) {
    return completed ? '子代理已调度' : '正在协作子任务'
  }
  return completed ? `已调用 ${toolName}` : `正在调用 ${toolName}`
}

function cleanTitle(raw) {
  if (typeof raw !== 'string') return null
  const trimmed = raw.replace(/\s+/g, ' ').trim()
  if (!trimmed) return null
  return trimmed.length > 42 ? `${trimmed.slice(0, 42)}…` : trimmed
}

function extractTitleFromSummary(summary) {
  const values = summary?.projections?.values
  if (values && typeof values === 'object') {
    // DeepSeek Harness 0.3.x official projection key is `values.title`
    if (typeof values.title === 'string' && values.title.trim()) return cleanTitle(values.title)
    if (values.title && typeof values.title === 'object' && typeof values.title.title === 'string') {
      const t = cleanTitle(values.title.title)
      if (t) return t
    }
    const snap = values.titleSnapshot
    if (typeof snap === 'string' && snap.trim()) return cleanTitle(snap)
    if (snap && typeof snap === 'object' && typeof snap.title === 'string' && snap.title.trim()) {
      return cleanTitle(snap.title)
    }
    const st = values.sessionTitle
    if (typeof st === 'string' && st.trim()) return cleanTitle(st)
    if (st && typeof st === 'object') {
      if (typeof st.title === 'string' && st.title.trim()) return cleanTitle(st.title)
      if (typeof st.text === 'string' && st.text.trim()) return cleanTitle(st.text)
    }
    const ti = values.titleInput
    if (ti && typeof ti === 'object' && typeof ti.first?.text === 'string' && ti.first.text.trim()) {
      return cleanTitle(ti.first.text)
    }
    const meta = values.sessionListMetadata
    if (meta && typeof meta === 'object') {
      if (typeof meta.title === 'string' && meta.title.trim()) return cleanTitle(meta.title)
      if (typeof meta.firstUserText === 'string' && meta.firstUserText.trim()) return cleanTitle(meta.firstUserText)
      if (typeof meta.preview === 'string' && meta.preview.trim()) return cleanTitle(meta.preview)
    }
  }
  if (typeof summary?.title === 'string' && summary.title.trim()) {
    return cleanTitle(summary.title)
  }
  return null
}

function isChildSubagentSummary(summary) {
  if (!summary || typeof summary !== 'object') return false
  if (summary.parentSessionId) return true
  if (summary.origin === 'subagent' || summary.origin === 'delegation' || summary.origin === 'side') return true
  return false
}

function isChildSubagentSession(session) {
  const meta = session?.header?.meta
  const headerOrigin = session?.header?.origin
  if (headerOrigin === 'subagent' || headerOrigin === 'delegation' || headerOrigin === 'side') return true
  if (!meta || typeof meta !== 'object') return false
  if (meta.parentSession) return true
  if (meta.origin === 'subagent' || meta.origin === 'delegation' || meta.origin === 'side') return true
  return false
}

function resolveNativePetExecutable() {
  const candidates = [
    join(PKG_ROOT, 'native', 'dist', 'WhalePet.app', 'Contents', 'MacOS', 'WhalePet'),
    '/Applications/WhalePet.app/Contents/MacOS/WhalePet',
  ]
  for (const p of candidates) {
    if (existsSync(p)) return p
  }
  return null
}

export function openDshSchemeSafely(platform, isDisposed = () => false) {
  if (isDisposed()) return
  if (platform === 'darwin') {
    const opener = spawn('/usr/bin/open', ['dsh://open'], { stdio: 'ignore' })
    opener.on('error', () => {})
    opener.unref()
    return
  }
  if (platform === 'win32') {
    const sys32 = join(process.env.SystemRoot || 'C:\\Windows', 'System32')
    const regExe = join(sys32, 'reg.exe')
    const rundllExe = join(sys32, 'rundll32.exe')
    const runRegQuery = (args, onOk) => {
      if (isDisposed()) return
      const probe = spawn(regExe, args, {
        stdio: 'ignore',
        windowsHide: true,
      })
      let settled = false
      const probeTimer = setTimeout(() => {
        if (settled) return
        settled = true
        try { probe.kill() } catch {}
      }, 2000)
      probeTimer.unref?.()
      probe.on('error', () => {
        settled = true
        clearTimeout(probeTimer)
      })
      probe.on('close', (code) => {
        if (settled) return
        settled = true
        clearTimeout(probeTimer)
        if (isDisposed() || code !== 0) return
        onOk()
      })
      probe.unref?.()
    }
    runRegQuery(['query', 'HKCR\\dsh', '/v', 'URL Protocol'], () => {
      runRegQuery(['query', 'HKCR\\dsh\\shell\\open\\command'], () => {
        if (isDisposed()) return
        const opener = spawn(rundllExe, ['url.dll,FileProtocolHandler', 'dsh://open'], {
          stdio: 'ignore',
        })
        opener.on('error', () => {})
        opener.unref()
      })
    })
  }
}

function isAllowedLoopbackHost(rawHost) {
  if (!rawHost || typeof rawHost !== 'string') return true
  const s = rawHost.trim().toLowerCase()
  return /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/.test(s)
}

function safeTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string' || !expected) return false
  const a = Buffer.from(provided, 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

export function apply(ctx, rawConfig = {}) {
  const runtimePlatform = typeof rawConfig?._platform === 'string' ? rawConfig._platform : process.platform
  const runtimeArch = typeof rawConfig?._arch === 'string' ? rawConfig._arch : process.arch
  const runtimeVersion = typeof rawConfig?._version === 'string' && rawConfig._version.trim()
    ? rawConfig._version.trim()
    : PKG_VERSION
  const platformSupport = checkPlatformSupport(runtimePlatform, runtimeArch)
  if (!platformSupport.supported) {
    ctx.logger?.warn?.(`[dsh-whale-pet] ${platformSupport.message}`)
    return
  }

  const bridgePort = Number(rawConfig?.port || process.env.DSH_WHALE_PET_PORT || DEFAULT_BRIDGE_PORT)
  const petPushPort = Number(rawConfig?.petPushPort || process.env.DSH_WHALE_PET_PUSH_PORT || DEFAULT_PET_PUSH_PORT)
  const autoLaunchNative = rawConfig?.autoLaunchNative !== false && process.env.DSH_WHALE_PET_NO_GUI !== '1'
  const bridgeToken = String(rawConfig?.authToken || process.env.DSH_WHALE_PET_TOKEN || randomBytes(32).toString('hex'))
  const cacheRootOverride = typeof rawConfig?.cacheRoot === 'string' && rawConfig.cacheRoot.trim()
    ? rawConfig.cacheRoot.trim()
    : undefined

  /** @type {Map<string, any>} */
  const sessionsMap = new Map()
  /** @type {Map<string, { req: any, resolve: (outcome: string) => void }>} */
  const pendingApprovals = new Map()
  /** @type {Set<import('node:http').ServerResponse>} */
  const sseClients = new Set()

  let petChild = null
  let launchAbortController = null
  let pushTimer = null
  let syncTimer = null
  let syncDebounceTimer = null
  let syncInFlight = null
  let lastSyncAt = 0
  let lastPushedDigest = ''
  let disposed = false

  function broadcastClientEvent(payload) {
    if (sseClients.size === 0) return 0
    const frame = `data: ${JSON.stringify(payload)}\n\n`
    let delivered = 0
    for (const res of Array.from(sseClients)) {
      try {
        if (!res.writableEnded && !res.destroyed) {
          res.write(frame)
          delivered++
        } else {
          sseClients.delete(res)
        }
      } catch {
        sseClients.delete(res)
      }
    }
    return delivered
  }

  // Reactive optional service references (Cordis 4.2 forbids direct ctx.prop without inject)
  let sessionControllerRef = null
  let agentsRef = null
  let workspaceRegistryRef = null

  function getOptionalService(serviceName, refValue) {
    if (refValue) return refValue
    if (typeof ctx.get === 'function') {
      try {
        return ctx.get(serviceName) || null
      } catch {
        return null
      }
    }
    return ctx[serviceName] || null
  }

  if (typeof ctx.inject === 'function') {
    ctx.inject(['sessionController'], (scCtx) => {
      sessionControllerRef = scCtx.sessionController
      void syncSessionsFromController()
      scCtx.effect(() => () => {
        if (sessionControllerRef === scCtx.sessionController) sessionControllerRef = null
      })
    })
    ctx.inject(['agents'], (aCtx) => {
      agentsRef = aCtx.agents
      aCtx.effect(() => () => {
        if (agentsRef === aCtx.agents) agentsRef = null
      })
    })
    ctx.inject(['workspaceRegistry'], (wrCtx) => {
      workspaceRegistryRef = wrCtx.workspaceRegistry
      void syncSessionsFromController()
      wrCtx.effect(() => () => {
        if (workspaceRegistryRef === wrCtx.workspaceRegistry) workspaceRegistryRef = null
      })
    })
    // Register same-origin SSE channel on DeepSeek Harness's webServer so lib/client.js
    // can call ctx.uiWorkspace.openSession(sessionId) with ZERO macOS Accessibility permissions!
    ctx.inject(['webServer'], (wsCtx) => {
      const ws = wsCtx.webServer
      if (!ws || typeof ws.register !== 'function') return
      const disposeRoute = ws.register({
        kind: 'exact',
        path: '/dsh-whale-pet/events',
        handler: (request, response) => {
          if (request.method !== 'GET') {
            response.writeHead(405, { Allow: 'GET' })
            response.end()
            return
          }
          const fetchSite = String(request.headers['sec-fetch-site'] || '').toLowerCase()
          if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
            response.writeHead(403, { 'Content-Type': 'application/json' })
            response.end('{"ok":false,"error":"cross-site blocked"}')
            return
          }
          const origin = request.headers.origin
          const host = request.headers.host
          if (typeof origin === 'string' && host) {
            try {
              if (new URL(origin).host.toLowerCase() !== String(host).toLowerCase()) {
                response.writeHead(403, { 'Content-Type': 'application/json' })
                response.end('{"ok":false,"error":"cross-origin blocked"}')
                return
              }
            } catch {
              response.writeHead(403, { 'Content-Type': 'application/json' })
              response.end('{"ok":false,"error":"invalid origin"}')
              return
            }
          }
          // Loopback SSE needs no idle socket timeout -> 0 periodic keepalive timer wakeups/hr!
          request.socket?.setTimeout?.(0)
          response.setTimeout?.(0)
          response.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache, no-transform',
            Connection: 'keep-alive',
          })
          response.write(': dsh-whale-pet connected\n\n')
          sseClients.add(response)
          schedulePush(null)
          const onDisconnect = () => {
            if (sseClients.delete(response)) {
              schedulePush(null)
            }
          }
          if (typeof response.on === 'function') {
            response.on('close', onDisconnect)
          } else {
            request.on('close', onDisconnect)
          }
        },
      })
      wsCtx.effect(() => () => {
        for (const res of Array.from(sseClients)) {
          try { res.end() } catch {}
        }
        sseClients.clear()
        try { disposeRoute?.() } catch {}
      })
    })
  }

  function sortedSessionsList() {
    const prio = { failed: 5, waiting: 4, running: 3, review: 2, idle: 1 }
    return Array.from(sessionsMap.values())
      .sort((a, b) => {
        const pa = prio[a.status] || 0
        const pb = prio[b.status] || 0
        if (pa !== pb) return pb - pa
        return (b.updatedAt || 0) - (a.updatedAt || 0)
      })
      .slice(0, 14)
  }

  function snapshotPayload(escalation = null) {
    return {
      connected: true,
      clientConnected: sseClients.size > 0,
      host: 'deepseek-harness',
      bridgePort,
      sessions: sortedSessionsList(),
      pendingApprovals: Array.from(pendingApprovals.values()).map((entry) => entry.req),
      escalation,
      timestamp: Date.now() / 1000,
    }
  }

  let pushBackoffUntil = 0

  function pushToPetNow(escalation = null) {
    if (disposed) return
    if (!petChild && Date.now() < pushBackoffUntil) return
    const payload = snapshotPayload(escalation)
    // Skip redundant HTTP pushes when nothing changed (eliminates idle wakeups on WhalePet:47830!)
    if (!escalation) {
      const digest = JSON.stringify({
        clientConnected: payload.clientConnected,
        sessions: payload.sessions,
        pendingApprovals: payload.pendingApprovals,
      })
      if (digest === lastPushedDigest) return
      lastPushedDigest = digest
    }
    const body = Buffer.from(JSON.stringify(payload), 'utf8')
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port: petPushPort,
        path: '/state',
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': body.length,
          'X-Whale-Token': bridgeToken,
        },
        timeout: 450,
      },
      (res) => {
        pushBackoffUntil = 0
        res.on('error', () => {})
        res.resume()
      },
    )
    req.on('error', () => {
      // Pet GUI might be closed/hidden; back off redundant pushes briefly when no managed child is alive
      if (!petChild) pushBackoffUntil = Date.now() + 10000
    })
    req.on('timeout', () => req.destroy())
    req.end(body)
  }

  function schedulePush(escalation = null) {
    if (disposed) return
    if (escalation) {
      if (pushTimer) {
        clearTimeout(pushTimer)
        pushTimer = null
      }
      pushToPetNow(escalation)
      return
    }
    if (pushTimer) return
    pushTimer = setTimeout(() => {
      pushTimer = null
      pushToPetNow(null)
    }, 50)
  }

  function upsertSession(sessionId, patch = {}, escalationStatus = null) {
    if (!sessionId || typeof sessionId !== 'string') return
    const existing = sessionsMap.get(sessionId)
    const nowSec = Date.now() / 1000
    const next = existing
      ? { ...existing, ...patch }
      : {
          id: sessionId,
          title: patch.title || 'DeepSeek 会话',
          subtitle: patch.subtitle || '点击在 DeepSeek Harness 打开',
          status: patch.status || 'idle',
          updatedAt: patch.updatedAt || nowSec,
          workspaceName: patch.workspaceName || null,
          toolName: patch.toolName || null,
          errorMessage: patch.errorMessage || null,
          isUnread: Boolean(patch.isUnread),
          isMuted: false,
          isWaitingApproval: Boolean(patch.isWaitingApproval),
          hasCanonicalTitle: Boolean(patch.hasCanonicalTitle),
        }

    // Protect canonical title from being overwritten by generic fallback
    if (existing?.hasCanonicalTitle && !patch.hasCanonicalTitle) {
      next.title = existing.title
      next.hasCanonicalTitle = true
    }
    next.lastLiveEventAt = nowSec

    sessionsMap.set(sessionId, next)
    const esc = escalationStatus
      ? { status: escalationStatus, sessionId, title: next.title }
      : null
    schedulePush(esc)
  }

  function scheduleSyncSessionsFromController() {
    if (disposed || syncDebounceTimer) return
    syncDebounceTimer = setTimeout(() => {
      syncDebounceTimer = null
      void syncSessionsFromController()
    }, 250)
    syncDebounceTimer.unref?.()
  }

  async function syncSessionsFromController() {
    if (disposed) return
    if (syncInFlight) return syncInFlight
    const run = (async () => {
    const controller = getOptionalService('sessionController', sessionControllerRef)
    if (!controller || typeof controller.list !== 'function') return
    const workspaceRegistry = getOptionalService('workspaceRegistry', workspaceRegistryRef)
    const archivedSet = new Set(
      Array.isArray(workspaceRegistry?.archivedSessionIds) ? workspaceRegistry.archivedSessionIds : [],
    )
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), 3000)
    try {
      // In DeepSeek Harness 0.3.x, sessionController.list(signal) takes AbortSignal as 1st arg and returns Array
      const result = await controller.list(ac.signal)
      const items = Array.isArray(result) ? result : (Array.isArray(result?.items) ? result.items : [])
      const liveIds = new Set()
      // First pass: count actively running child subagents per parent so a parent waiting
      // on subagents is NEVER prematurely flipped to "任务已完成"!
      /** @type {Map<string, number>} */
      const runningChildrenByParent = new Map()
      for (const item of items) {
        if (!item?.sessionId || item.blank || !isChildSubagentSummary(item)) continue
        const pId = item.parentSessionId ? String(item.parentSessionId) : null
        if (pId && item.running) {
          runningChildrenByParent.set(pId, (runningChildrenByParent.get(pId) || 0) + 1)
        }
      }

      for (const item of items) {
        if (!item?.sessionId || item.blank || isChildSubagentSummary(item)) continue
        const id = String(item.sessionId)
        if (archivedSet.has(id)) continue
        liveIds.add(id)
        const title = extractTitleFromSummary(item)
        const updatedSec = typeof item.updatedAt === 'number'
          ? (item.updatedAt > 1e12 ? item.updatedAt / 1000 : item.updatedAt)
          : Date.now() / 1000
        const prev = sessionsMap.get(id)
        const isRunning = Boolean(item.running)
        const runningChildCount = runningChildrenByParent.get(id) || 0
        const liveAgeSec = (Date.now() / 1000) - (prev?.lastLiveEventAt || 0)
        // Never let a slightly stale list() snapshot downgrade an actively running session
        // that received a live Cordis event within the last 15 seconds, or still has running subagents!
        const keepLiveRunning = !isRunning && prev?.status === 'running' && liveAgeSec < 15
        const effectiveRunning = isRunning || runningChildCount > 0 || keepLiveRunning
        const nextStatus = effectiveRunning
          ? 'running'
          : (prev?.status === 'running' ? 'review' : (prev?.status || 'idle'))
        const nextSubtitle = effectiveRunning
          ? (!isRunning && runningChildCount > 0
              ? `子任务运行中（${runningChildCount} 个）...`
              : (prev?.subtitle && !prev.subtitle.includes('任务已完成') && !prev.subtitle.includes('点击在')
                  ? prev.subtitle
                  : '正在运行中...'))
          : (prev?.status === 'running'
              ? '任务已完成 · 点击查看'
              : (prev?.subtitle || '点击在 DeepSeek Harness 打开'))

        sessionsMap.set(id, {
          id,
          title: title || prev?.title || 'DeepSeek 会话',
          subtitle: nextSubtitle,
          status: nextStatus,
          updatedAt: Math.max(prev?.updatedAt || 0, updatedSec),
          lastLiveEventAt: prev?.lastLiveEventAt || 0,
          workspaceName: item.cwd ? (item.cwd.split(/[\\/]/).filter(Boolean).pop() || prev?.workspaceName || null) : (prev?.workspaceName || null),
          toolName: prev?.toolName || null,
          errorMessage: prev?.errorMessage || null,
          isUnread: nextStatus === 'review' ? true : Boolean(prev?.isUnread),
          isMuted: Boolean(prev?.isMuted),
          isWaitingApproval: Boolean(prev?.isWaitingApproval),
          hasCanonicalTitle: Boolean(title || prev?.hasCanonicalTitle),
        })
      }

      // Automatically prune conversations deleted or archived in DeepSeek Harness sidebar!
      for (const existingId of Array.from(sessionsMap.keys())) {
        if (!liveIds.has(existingId)) {
          const item = sessionsMap.get(existingId)
          // Keep brand-new sessions (<10s) created via quick-chat until indexed
          const ageSec = (Date.now() / 1000) - (item?.updatedAt || 0)
          if (ageSec > 10) {
            sessionsMap.delete(existingId)
          }
        }
      }
      lastSyncAt = Date.now()
      schedulePush(null)
    } catch {
      // Transient list error during startup; retry on next poll
    } finally {
      clearTimeout(timer)
    }
    })()
    syncInFlight = run
    try {
      await run
    } finally {
      if (syncInFlight === run) syncInFlight = null
    }
  }

  async function handleQuickChat(payload) {
    let promptText = typeof payload?.prompt === 'string' ? payload.prompt.trim() : ''
    const attachments = Array.isArray(payload?.attachments) ? payload.attachments : []
    if (attachments.length > 0) {
      const paths = attachments.map((a) => String(a)).filter(Boolean).join('\n')
      if (paths) {
        promptText = promptText
          ? `${promptText}\n\n[Attached files / screenshots]\n${paths}`
          : `[Attached files / screenshots]\n${paths}`
      }
    }
    if (!promptText) {
      return { ok: false, error: '请输入消息内容' }
    }

    const controller = getOptionalService('sessionController', sessionControllerRef)
    if (controller && typeof controller.create === 'function' && typeof controller.prompt === 'function') {
      try {
        const created = await controller.create({})
        const sessionId = String(created.sessionId)
        upsertSession(sessionId, {
          title: cleanTitle(promptText) || '快捷对话',
          subtitle: '已发送给 DeepSeek Harness · 思考中...',
          status: 'running',
          updatedAt: Date.now() / 1000,
          isUnread: false,
          hasCanonicalTitle: false,
        })
        await controller.prompt(
          {
            requestId: randomUUID(),
            sessionId,
            mode: 'queue',
            content: [{ type: 'text', text: promptText }],
          },
          { kind: 'user' },
        )
        return { ok: true, sessionId }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }

    // Fallback: direct agents creation if sessionController is not mounted
    const agents = getOptionalService('agents', agentsRef)
    if (agents && typeof agents.create === 'function') {
      try {
        const handle = await agents.create({})
        const sessionId = String(handle.agent.id)
        upsertSession(sessionId, {
          title: cleanTitle(promptText) || '快捷对话',
          subtitle: '已发送给 DeepSeek Harness · 思考中...',
          status: 'running',
          updatedAt: Date.now() / 1000,
          isUnread: false,
        })
        handle.agent.followup({
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: promptText }],
          source: { kind: 'user' },
        })
        return { ok: true, sessionId }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }

    return { ok: false, error: 'DeepSeek Harness 会话服务尚未就绪' }
  }

  function handleApprovalResolution(payload) {
    const id = String(payload?.id || '')
    const rawDecision = String(payload?.decision || 'rejected').toLowerCase()
    const entry = pendingApprovals.get(id)
    if (!entry) {
      return { ok: false, error: '该审核请求已处理或已超时' }
    }
    pendingApprovals.delete(id)
    const outcome = (rawDecision === 'allow' || rawDecision === 'allowed-once')
      ? 'allowed-once'
      : 'rejected'
    entry.resolve(outcome)

    const sid = entry.req.conversationId
    if (sid && sessionsMap.has(sid)) {
      upsertSession(sid, {
        isWaitingApproval: false,
        status: outcome === 'allowed-once' ? 'running' : 'idle',
        subtitle: outcome === 'allowed-once' ? '已批准 · 执行中...' : '已在小鲸娘中拒绝',
        updatedAt: Date.now() / 1000,
      })
    } else {
      lastSyncAt = Date.now()
      schedulePush(null)
    }
    return { ok: true, outcome }
  }

  // MARK: - Cordis Event Subscriptions

  ctx.on('session/created', (session) => {
    if (!session?.id || isChildSubagentSession(session)) return
    // Debounced single-flight sync so burst session creations never pile up controller.list() calls!
    scheduleSyncSessionsFromController()
  })

  ctx.on('session/disposed', (session) => {
    if (!session?.id || isChildSubagentSession(session)) return
    // Re-sync with controller so truly deleted/archived sessions disappear immediately
    scheduleSyncSessionsFromController()
  })

  ctx.on('agent/status', (payload) => {
    const agent = payload?.agent
    if (!agent?.id || isChildSubagentSession(agent.session)) return
    const id = String(agent.id)
    const running = payload?.status === 'running'
    const prev = sessionsMap.get(id)
    if (running) {
      upsertSession(id, {
        status: 'running',
        subtitle: prev?.subtitle && prev.status === 'running' ? prev.subtitle : 'Thinking · 正在思考...',
        isUnread: false,
        isWaitingApproval: false,
        errorMessage: null,
        updatedAt: Date.now() / 1000,
      })
    } else if (prev?.status === 'running') {
      upsertSession(id, {
        status: 'review',
        subtitle: '任务已完成 · 点击查看',
        isUnread: true,
        isWaitingApproval: false,
        updatedAt: Date.now() / 1000,
      }, 'review')
    }
  })

  ctx.on('agent/error', (payload) => {
    const agent = payload?.agent
    if (!agent?.id || isChildSubagentSession(agent.session)) return
    const id = String(agent.id)
    const msg = payload?.error instanceof Error ? payload.error.message : String(payload?.error || '执行出错')
    upsertSession(id, {
      status: 'failed',
      subtitle: `执行出错: ${msg.slice(0, 48)}`,
      errorMessage: msg,
      isUnread: true,
      isWaitingApproval: false,
      updatedAt: Date.now() / 1000,
    }, 'failed')
  })

  ctx.on('session/event', (session, event) => {
    if (!session?.id || !event?.type || isChildSubagentSession(session)) return
    const id = String(session.id)
    const nowSec = Date.now() / 1000

    switch (event.type) {
      case 'session/title': {
        const title = cleanTitle(event.data?.title)
        if (title) {
          upsertSession(id, { title, hasCanonicalTitle: true, updatedAt: nowSec })
        }
        break
      }
      case 'user/message': {
        const parts = event.data?.content
        if (Array.isArray(parts)) {
          const textPart = parts.find((p) => p?.type === 'text' && typeof p.text === 'string' && p.text.trim())
          const t = cleanTitle(textPart?.text)
          if (t && !sessionsMap.get(id)?.hasCanonicalTitle) {
            upsertSession(id, { title: t, updatedAt: nowSec })
          }
        }
        break
      }
      case 'turn/start': {
        upsertSession(id, {
          status: 'running',
          subtitle: 'Thinking · 正在思考...',
          isUnread: false,
          isWaitingApproval: false,
          errorMessage: null,
          updatedAt: nowSec,
        })
        break
      }
      case 'tool/call': {
        const toolName = event.data?.name || event.data?.toolName || 'tool'
        upsertSession(id, {
          status: 'running',
          toolName: String(toolName),
          subtitle: humanToolSubtitle(toolName, false),
          isWaitingApproval: false,
          updatedAt: nowSec,
        })
        break
      }
      case 'tool/result': {
        const toolName = event.data?.name || event.data?.toolName || sessionsMap.get(id)?.toolName || 'tool'
        const hasErr = Boolean(event.data?.isError || event.data?.error)
        upsertSession(id, {
          subtitle: hasErr ? `工具返回错误 · ${toolName}` : humanToolSubtitle(toolName, true),
          updatedAt: nowSec,
        })
        break
      }
      case 'turn/end': {
        const reasonKind = event.data?.reason?.kind
        if (reasonKind === 'error') {
          upsertSession(id, {
            status: 'failed',
            subtitle: '任务受阻 · 点击查看',
            isUnread: true,
            isWaitingApproval: false,
            updatedAt: nowSec,
          }, 'failed')
        } else if (reasonKind === 'aborted' || reasonKind === 'interrupted') {
          upsertSession(id, {
            status: 'idle',
            subtitle: '已取消',
            isUnread: false,
            isWaitingApproval: false,
            updatedAt: nowSec,
          })
        } else {
          const prevStatus = sessionsMap.get(id)?.status
          upsertSession(id, {
            status: 'review',
            subtitle: '任务已完成 · 点击查看',
            isUnread: true,
            isWaitingApproval: false,
            updatedAt: nowSec,
          }, prevStatus === 'review' ? null : 'review')
        }
        break
      }
      case 'approval/decided': {
        const reqId = String(event.data?.requestId || '')
        if (reqId && pendingApprovals.has(reqId)) {
          pendingApprovals.delete(reqId)
          lastSyncAt = Date.now()
      schedulePush(null)
        }
        break
      }
      default:
        break
    }
  })

  // Race-safe approval waterfall bridge: BOTH DeepSeek Harness UI and Little Whale-Girl Pet
  // receive the approval prompt simultaneously; whichever the user clicks first wins!
  ctx.on('approval/request', async (request, next) => {
    const reqId = String(request?.requestId || `dsh-apr-${randomUUID().slice(0, 8)}`)
    const sessionId = String(request?.agent?.id || 'dsh-session')
    const toolName = String(request?.toolName || 'tool')
    const reason = String(request?.displayReason || request?.reason || `请求执行 ${toolName}`)
    const sessionTitle = sessionsMap.get(sessionId)?.title || 'DeepSeek 任务'

    let resolvePetDecision
    const petDecisionPromise = new Promise((resolve) => {
      resolvePetDecision = resolve
    })

    const approvalCard = {
      id: reqId,
      conversationId: sessionId,
      conversationTitle: sessionTitle,
      toolName,
      actionBadgeZH: `权限确认 · ${toolName}`,
      summary: reason.slice(0, 100),
      detail: reason,
      createdAt: Date.now() / 1000,
      source: 'dshPlugin',
      allowLabel: '允许本次',
      denyLabel: '拒绝',
      alwaysAllowLabel: null,
    }

    pendingApprovals.set(reqId, {
      req: approvalCard,
      resolve: resolvePetDecision,
    })

    upsertSession(sessionId, {
      status: 'waiting',
      subtitle: `等待确认 · ${toolName}`,
      isWaitingApproval: true,
      isUnread: true,
      updatedAt: Date.now() / 1000,
    }, 'waiting')

    const onAbort = () => {
      if (pendingApprovals.delete(reqId)) {
        resolvePetDecision('cancelled')
        lastSyncAt = Date.now()
      schedulePush(null)
      }
    }
    request?.signal?.addEventListener?.('abort', onAbort, { once: true })

    try {
      const outcome = await Promise.race([
        petDecisionPromise,
        Promise.resolve().then(() => next()),
      ])
      return outcome
    } finally {
      request?.signal?.removeEventListener?.('abort', onAbort)
      if (pendingApprovals.delete(reqId)) {
        lastSyncAt = Date.now()
        schedulePush(null)
      }
    }
  }, { prepend: true })

  // MARK: - Reversible Lifecycle Effect (HTTP Bridge + Native WhalePet Process)

  ctx.effect(() => {
    const server = http.createServer((req, res) => {
      const sendJSON = (status, obj) => {
        const body = Buffer.from(JSON.stringify(obj), 'utf8')
        res.writeHead(status, {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': body.length,
        })
        res.end(body)
      }

      // Block browser CSRF / Drive-By RCE and DNS rebinding BEFORE parsing req.url!
      if (req.headers.origin !== undefined || req.headers['sec-fetch-site'] !== undefined) {
        sendJSON(403, { ok: false, error: 'Browser origin blocked' })
        return
      }
      if (!isAllowedLoopbackHost(req.headers.host)) {
        sendJSON(403, { ok: false, error: 'Non-loopback host rejected' })
        return
      }

      let urlObj
      try {
        urlObj = new URL(req.url || '/', `http://127.0.0.1:${bridgePort}`)
      } catch {
        sendJSON(400, { ok: false, error: 'Invalid request URL' })
        return
      }

      if (req.method === 'GET' && urlObj.pathname === '/api/health') {
        sendJSON(200, {
          ok: true,
          plugin: name,
          connected: true,
          clientConnected: sseClients.size > 0,
        })
        return
      }

      // Require 256-bit shared token for all state reads and mutating endpoints (/api/quick-chat, /api/approval, /api/focus)!
      const providedToken = Array.isArray(req.headers['x-whale-token'])
        ? req.headers['x-whale-token'][0]
        : req.headers['x-whale-token']
      if (!safeTokenEqual(providedToken, bridgeToken)) {
        sendJSON(401, { ok: false, error: 'Missing or invalid X-Whale-Token' })
        return
      }

      if (req.method === 'GET' && urlObj.pathname === '/api/state') {
        pushBackoffUntil = 0
        if (Date.now() - lastSyncAt > 30000) {
          void syncSessionsFromController().finally(() => {
            sendJSON(200, snapshotPayload(null))
          })
        } else {
          sendJSON(200, snapshotPayload(null))
        }
        return
      }

      if (req.method === 'POST') {
        const MAX_POST_BYTES = 262_144
        const chunks = []
        let totalBytes = 0
        let aborted = false
        req.on('data', (c) => {
          if (aborted) return
          totalBytes += c.length
          if (totalBytes > MAX_POST_BYTES) {
            aborted = true
            sendJSON(413, { ok: false, error: 'Payload Too Large' })
            req.destroy()
            return
          }
          chunks.push(c)
        })
        req.on('end', () => {
          if (aborted) return
          let body = {}
          try {
            const raw = Buffer.concat(chunks).toString('utf8').trim()
            if (raw) body = JSON.parse(raw)
          } catch {
            sendJSON(400, { ok: false, error: 'Invalid JSON body' })
            return
          }

          if (urlObj.pathname === '/api/quick-chat') {
            void handleQuickChat(body).then((result) => {
              sendJSON(result.ok ? 200 : 400, result)
            })
            return
          }

          if (urlObj.pathname === '/api/approval') {
            const result = handleApprovalResolution(body)
            sendJSON(result.ok ? 200 : 404, result)
            return
          }

          if (urlObj.pathname === '/api/focus') {
            const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : ''
            let delivered = 0
            if (sessionId) {
              delivered = broadcastClientEvent({ type: 'open-session', sessionId })
            }
            if (body?.skipOpen !== true) {
              openDshSchemeSafely(runtimePlatform, () => disposed)
            }
            sendJSON(200, { ok: true, delivered })
            return
          }

          sendJSON(404, { ok: false, error: 'Not Found' })
        })
        return
      }

      sendJSON(404, { ok: false, error: 'Not Found' })
    })

    server.headersTimeout = 5000
    server.requestTimeout = 15000
    server.keepAliveTimeout = 5000

    server.on('error', (err) => {
      ctx.logger?.warn?.(`[dsh-whale-pet] local bridge port ${bridgePort} error: ${err?.message || err}`)
    })

    server.listen(bridgePort, '127.0.0.1', () => {
      if (disposed) return
      ctx.logger?.info?.(`[dsh-whale-pet] bridge listening on http://127.0.0.1:${bridgePort}`)
      void syncSessionsFromController()

      // Launch native macOS WhalePet overlay or verified Windows 10/11 Tauri desktop pet!
      if (autoLaunchNative) {
        const spawnPetExecutable = (exePath) => {
          if (disposed) return
          try {
            if (runtimePlatform !== 'win32') {
              // Ensure executable bit is intact even if installed via tarball/zip extraction
              try {
                accessSync(exePath, fsConstants.X_OK)
              } catch {
                try { chmodSync(exePath, 0o755) } catch {}
              }
            }
            petChild = spawn(
              exePath,
              [
                '--bridge-port', String(bridgePort),
                '--push-port', String(petPushPort),
                '--parent-pid', String(process.pid),
              ],
              {
                stdio: 'ignore',
                detached: false,
                env: {
                  ...process.env,
                  DSH_WHALE_PET_TOKEN: bridgeToken,
                },
              },
            )
            petChild.on('error', (err) => {
              ctx.logger?.warn?.(`[dsh-whale-pet] WhalePet process error: ${err?.message || err}`)
              petChild = null
            })
            petChild.on('exit', () => {
              petChild = null
            })
          } catch (err) {
            ctx.logger?.warn?.(`[dsh-whale-pet] failed to spawn WhalePet: ${err?.message || err}`)
          }
        }

        if (platformSupport.kind === 'macos-swift') {
          const exePath = resolveNativePetExecutable()
          if (exePath) {
            spawnPetExecutable(exePath)
          } else {
            ctx.logger?.warn?.('[dsh-whale-pet] 未找到原生 WhalePet.app，可运行 `npm run build` 重新编译')
          }
        } else if (platformSupport.kind === 'tauri-desktop') {
          launchAbortController = new AbortController()
          const ac = launchAbortController
          void ensureDesktopPetBinary({
            version: runtimeVersion,
            platform: runtimePlatform,
            arch: runtimeArch,
            pkgRoot: PKG_ROOT,
            cacheRoot: cacheRootOverride,
            signal: ac.signal,
            logger: ctx.logger,
          }).then((res) => {
            if (disposed || ac.signal.aborted) return
            if (!res?.ok || !res.executablePath) {
              ctx.logger?.warn?.(`[dsh-whale-pet] 未能获取已校验的桌面宠物程序: ${res?.error || 'unknown error'}`)
              return
            }
            if (disposed) return
            spawnPetExecutable(res.executablePath)
          }).catch((err) => {
            if (disposed || ac.signal.aborted) return
            ctx.logger?.warn?.(`[dsh-whale-pet] 桌面宠物程序准备失败: ${err?.message || err}`)
          })
        }
      }
    })

    syncTimer = setInterval(() => {
      const hasActive = Array.from(sessionsMap.values()).some((s) => s.status === 'running' || s.status === 'waiting')
      if (!hasActive && Date.now() - lastSyncAt < 180000) return
      void syncSessionsFromController()
    }, 30000)
    syncTimer.unref?.()

    // Reversible teardown: cleanly stops bridge & closes native Little Whale-Girl pet!
    return () => {
      disposed = true
      if (launchAbortController) {
        try { launchAbortController.abort() } catch {}
        launchAbortController = null
      }
      if (pushTimer) {
        clearTimeout(pushTimer)
        pushTimer = null
      }
      if (syncDebounceTimer) {
        clearTimeout(syncDebounceTimer)
        syncDebounceTimer = null
      }
      if (syncTimer) {
        clearInterval(syncTimer)
        syncTimer = null
      }
      for (const [, entry] of pendingApprovals) {
        try { entry.resolve('cancelled') } catch {}
      }
      pendingApprovals.clear()
      try {
        server.close()
        server.closeAllConnections?.()
      } catch {}
      if (petChild && !petChild.killed) {
        const child = petChild
        petChild = null
        if (runtimePlatform === 'darwin') {
          try { child.kill('SIGTERM') } catch {}
        } else {
          const req = http.request(
            {
              hostname: '127.0.0.1',
              port: petPushPort,
              path: '/shutdown',
              method: 'POST',
              headers: {
                'X-Whale-Token': bridgeToken,
                'Content-Length': 0,
              },
              timeout: 350,
            },
            (res) => {
              res.on('error', () => {})
              res.resume()
            },
          )
          req.on('error', () => {})
          req.on('timeout', () => req.destroy())
          req.end()
          const killTimer = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null && !child.killed) {
              try { child.kill('SIGTERM') } catch {}
            }
          }, 400)
          killTimer.unref?.()
          child.once?.('exit', () => clearTimeout(killTimer))
        }
      }
    }
  }, 'dsh-whale-pet: native overlay bridge & supervisor')
}

export default { name, inject, apply }
