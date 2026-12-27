/**
 * DeepSeek Harness Cordis Host Plugin: dsh-whale-pet (萌化小鲸娘桌面宠物)
 *
 * Zero third-party npm dependencies — runs directly inside DeepSeek Harness's Node runtime.
 * Bridges real-time Cordis session/agent/approval events to the ultra-lightweight native macOS
 * Swift 6 Little Whale-Girl desktop pet overlay and manages its full lifecycle via ctx.effect().
 */

import http from 'node:http'
import net from 'node:net'
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import {
  accessSync,
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from 'node:fs'
import { homedir } from 'node:os'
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
const LOG_ROTATE_BYTES = 256 * 1024
const MAX_STDERR_TAIL_BYTES = 4096
const DEFAULT_RETRY_DELAY_MS = 30_000

function resolvePluginLogPath(rawConfig) {
  if (typeof rawConfig?._logPath === 'string' && rawConfig._logPath.trim()) {
    return rawConfig._logPath.trim()
  }
  if (typeof process.env.DSH_WHALE_PET_LOG_PATH === 'string' && process.env.DSH_WHALE_PET_LOG_PATH.trim()) {
    return process.env.DSH_WHALE_PET_LOG_PATH.trim()
  }
  const dshHome = typeof process.env.DSH_HOME === 'string' && process.env.DSH_HOME.trim()
    ? process.env.DSH_HOME.trim()
    : join(homedir(), '.dsh')
  return join(dshHome, 'whale-pet', 'plugin.log')
}

function redactSecrets(text, secretTokens = []) {
  let s = String(text ?? '')
  if (!s) return ''
  // Redact embedded URL credentials (e.g. http://user:pass@proxy -> http://<redacted>@proxy)
  s = s.replace(/:\/\/[^/\s@]+@/g, '://<redacted>@')
  // Redact explicit token & proxy auth header/env patterns
  s = s.replace(/(X-Whale-Token\s*[:=]\s*)\S+/gi, '$1<redacted>')
  s = s.replace(/(DSH_WHALE_PET_TOKEN\s*=\s*)\S+/gi, '$1<redacted>')
  s = s.replace(/(Proxy-Authorization\s*[:=]\s*Basic\s+)\S+/gi, '$1<redacted>')
  s = s.replace(/\b(Basic\s+)[A-Za-z0-9+/=]{8,}\b/g, '$1<redacted>')
  const allSecrets = [...secretTokens]
  for (const [k, v] of Object.entries(process.env)) {
    if (k.toLowerCase() === 'dsh_whale_pet_token' && typeof v === 'string' && v.length >= 4) {
      allSecrets.push(v)
    }
  }
  for (const secret of allSecrets) {
    if (typeof secret === 'string' && secret.length >= 4) {
      s = s.split(secret).join('<redacted>')
    }
  }
  return s
}

function appendPluginLogLine(logPath, line) {
  try {
    if (!logPath || typeof logPath !== 'string') return
    const dir = dirname(logPath)
    if (existsSync(dir)) {
      const dirStat = lstatSync(dir)
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return
    } else {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
    }

    let existingStat = null
    try {
      existingStat = lstatSync(logPath)
    } catch {}
    if (existingStat) {
      if (existingStat.isSymbolicLink() || !existingStat.isFile()) return
      if (existingStat.size >= LOG_ROTATE_BYTES) {
        const backupPath = `${logPath}.1`
        let backupStat = null
        try {
          backupStat = lstatSync(backupPath)
        } catch {}
        if (backupStat && (backupStat.isSymbolicLink() || !backupStat.isFile())) return
        try {
          renameSync(logPath, backupPath)
        } catch {
          try {
            if (backupStat) unlinkSync(backupPath)
            renameSync(logPath, backupPath)
          } catch {
            return
          }
        }
      }
    }

    const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | (fsConstants.O_NOFOLLOW || 0)
    const fd = openSync(logPath, flags, 0o600)
    try {
      if (process.platform !== 'win32') {
        try { fchmodSync(fd, 0o600) } catch {}
      }
      writeSync(fd, `${line}\n`, undefined, 'utf8')
    } finally {
      closeSync(fd)
    }
  } catch {
    // Fail-safe: diagnostic logging must never crash the host plugin
  }
}

function resolveCordisLogger(ctx) {
  const isLoggerLike = (obj) =>
    Boolean(
      obj &&
      (typeof obj === 'object' || typeof obj === 'function') &&
      (typeof obj.info === 'function' || typeof obj.warn === 'function' || typeof obj.error === 'function'),
    )
  try {
    if (typeof ctx?.logger === 'function') {
      try {
        const scoped = ctx.logger(name)
        if (isLoggerLike(scoped)) return scoped
      } catch {}
      if (isLoggerLike(ctx.logger)) return ctx.logger
    }
    if (isLoggerLike(ctx?.logger)) {
      return ctx.logger
    }
  } catch {}
  return null
}

function buildPetChildEnv(baseEnv, token) {
  const out = {}
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (k.toLowerCase() === 'dsh_whale_pet_token') continue
    out[k] = v
  }
  out.DSH_WHALE_PET_TOKEN = token
  return out
}

function probeLoopbackPort(port) {
  return new Promise((resolveProbe) => {
    const probe = net.createServer()
    probe.unref()
    probe.once('error', (err) => {
      resolveProbe({ ok: false, code: err?.code || 'ERR', port: null })
    })
    probe.listen(port, '127.0.0.1', () => {
      const addr = probe.address()
      const boundPort = addr && typeof addr === 'object' ? addr.port : port
      probe.close(() => resolveProbe({ ok: true, code: null, port: boundPort }))
    })
  })
}

function isSameOriginBrowserRequest(request, { requireExplicitTrigger = false } = {}) {
  const headers = request?.headers || {}
  const fetchSite = String(headers['sec-fetch-site'] || '').toLowerCase()
  if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    return { ok: false, error: 'cross-site blocked' }
  }
  const host = headers.host
  if (typeof host !== 'string' || host.trim().length === 0) {
    return { ok: false, error: 'missing host header' }
  }
  const trimmedHost = host.trim()
  if (!isAllowedLoopbackHost(trimmedHost)) {
    return { ok: false, error: 'non-loopback host blocked' }
  }
  const origin = headers.origin
  let hasMatchingOrigin = false
  if (origin !== undefined) {
    let originAllowed = false
    if (typeof origin === 'string' && origin.trim().length > 0) {
      try {
        const originUrl = new URL(origin.trim())
        if (
          (originUrl.protocol === 'http:' || originUrl.protocol === 'https:') &&
          !originUrl.username &&
          !originUrl.password &&
          originUrl.pathname === '/' &&
          !originUrl.search &&
          !originUrl.hash
        ) {
          const hostUrl = new URL(`${originUrl.protocol}//${trimmedHost}`)
          originAllowed = originUrl.host.toLowerCase() === hostUrl.host.toLowerCase()
        }
      } catch {
        originAllowed = false
      }
    }
    if (!originAllowed) {
      return { ok: false, error: 'cross-origin blocked' }
    }
    hasMatchingOrigin = true
  }
  if (requireExplicitTrigger) {
    const customHdr = String(headers['x-dsh-whale-pet'] || '').trim()
    const hasSameOriginSignal = fetchSite === 'same-origin' || hasMatchingOrigin
    if (customHdr !== '1' && !hasSameOriginSignal) {
      return { ok: false, error: 'missing same-origin header' }
    }
  }
  return { ok: true }
}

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
  if (meta.parentSession || meta.parentSessionId) return true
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
          windowsHide: true,
        })
        opener.on('error', () => {})
        opener.unref()
      })
    })
  }
}

function isAllowedLoopbackHost(rawHost) {
  if (typeof rawHost !== 'string') return false
  const s = rawHost.trim().toLowerCase()
  if (!s) return false
  const match = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::(\d{1,5}))?$/.exec(s)
  if (!match) return false
  if (match[1] !== undefined) {
    if (match[1].startsWith('0')) return false
    const port = Number(match[1])
    if (!Number.isInteger(port) || port < 1 || port > 65535) return false
  }
  return true
}

function resolveValidPort(configVal, envVal, fallback) {
  for (const candidate of [configVal, envVal]) {
    if (candidate === undefined || candidate === null || candidate === '') continue
    const n = typeof candidate === 'number' ? candidate : Number(String(candidate).trim())
    if (Number.isInteger(n) && n >= 1 && n <= 65535) return n
  }
  return fallback
}

function resolveValidBridgeToken(configVal, envVal) {
  for (const candidate of [configVal, envVal]) {
    if (typeof candidate !== 'string') continue
    if (!candidate.trim()) continue
    if (/[\x00-\x1f\x7f]/.test(candidate)) continue
    return candidate
  }
  return randomBytes(32).toString('hex')
}

const MAX_SSE_CLIENTS = 16
const MAX_SSE_WRITE_BUFFER = 65_536
const MAX_ATTACHMENTS = 20
const MAX_SESSIONS_MAP_SIZE = 64
const MAX_PARENT_BY_CHILD_SIZE = 512
const PENDING_FOCUS_TTL_MS = 3000
const PET_DISPOSED = Symbol('PET_DISPOSED')
const SESSION_STATUS_PRIO = { failed: 5, waiting: 4, running: 3, review: 2, idle: 1 }
const ALLOWED_POST_PATHS = new Set(['/api/quick-chat', '/api/approval', '/api/focus'])

/** Module-level tracker so fast plugin reloads wait briefly for the previous pet child to exit. */
let previousPetExitPromise = Promise.resolve()

function compareSessions(a, b) {
  const pa = SESSION_STATUS_PRIO[a.status] || 0
  const pb = SESSION_STATUS_PRIO[b.status] || 0
  if (pa !== pb) return pb - pa
  return (b.updatedAt || 0) - (a.updatedAt || 0)
}

function toWireSession(session) {
  const { lastLiveEventAt: _l, createdViaQuickChatAt: _c, waitingOnChildren: _w, ...wire } = session
  return wire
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
  const logPath = resolvePluginLogPath(rawConfig)
  const autoLaunchNative = rawConfig?.autoLaunchNative !== false && process.env.DSH_WHALE_PET_NO_GUI !== '1'
  const bridgeToken = resolveValidBridgeToken(rawConfig?.authToken, process.env.DSH_WHALE_PET_TOKEN)
  const cordisLogger = resolveCordisLogger(ctx)

  function logHost(level, stage, msg) {
    const normLevel = level === 'error' || level === 'warn' || level === 'debug' ? level : 'info'
    const lvlTag = normLevel.toUpperCase()
    const cleanStage = String(stage || 'plugin').replace(/\s+/g, '_').trim() || 'plugin'
    const safeMsg = redactSecrets(msg, [bridgeToken]).replace(/[\r\n]+/g, ' ').trim()
    appendPluginLogLine(logPath, `${new Date().toISOString()} [${lvlTag}] [pid=${process.pid}] ${cleanStage} ${safeMsg}`)
    try {
      const fn = cordisLogger?.[normLevel] || cordisLogger?.info
      if (typeof fn === 'function') {
        fn.call(cordisLogger, `[dsh-whale-pet] ${safeMsg}`)
      }
    } catch {}
  }

  logHost(
    'info',
    'apply.start',
    `version=${runtimeVersion} platform=${runtimePlatform} arch=${runtimeArch} autoLaunchNative=${autoLaunchNative}`,
  )

  const platformSupport = checkPlatformSupport(runtimePlatform, runtimeArch)

  let petStatus = platformSupport.supported
    ? {
        phase: autoLaunchNative ? 'starting' : 'running',
        title: autoLaunchNative ? '正在启动小鲸娘' : '小鲸娘桥接已就绪',
        message: autoLaunchNative ? '正在初始化本地桥接与桌面宠物…' : '无头桥接模式运行中',
        logPath,
        canRetry: false,
        updatedAt: Date.now(),
      }
    : {
        phase: 'unsupported',
        title: '当前系统暂不支持小鲸娘',
        message: platformSupport.message,
        logPath,
        canRetry: false,
        updatedAt: Date.now(),
      }

  function getSanitizedPetStatus() {
    return {
      phase: petStatus.phase,
      title: petStatus.title,
      message: petStatus.message,
      logPath: petStatus.logPath,
      canRetry: Boolean(petStatus.canRetry),
      updatedAt: petStatus.updatedAt,
    }
  }

  function writeWebJson(response, statusCode, obj, extraHeaders = {}) {
    try {
      const body = Buffer.from(JSON.stringify(obj), 'utf8')
      response.writeHead(statusCode, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': body.length,
        ...extraHeaders,
      })
      response.end(body)
    } catch {
      try { response.destroy?.() } catch {}
    }
  }

  if (!platformSupport.supported) {
    logHost('warn', 'platform.check', platformSupport.message)
    if (typeof ctx.inject === 'function') {
      ctx.inject(['webServer'], (wsCtx) => {
        const ws = wsCtx.webServer
        if (!ws || typeof ws.register !== 'function') return
        const disposeStatus = ws.register({
          kind: 'exact',
          path: '/dsh-whale-pet/status',
          handler: (request, response) => {
            if (request.method !== 'GET') {
              response.writeHead(405, { Allow: 'GET' })
              response.end()
              return
            }
            const originCheck = isSameOriginBrowserRequest(request)
            if (!originCheck.ok) {
              writeWebJson(response, 403, { ok: false, error: originCheck.error })
              return
            }
            writeWebJson(response, 200, { ok: true, status: getSanitizedPetStatus() })
          },
        })
        const disposeRetry = ws.register({
          kind: 'exact',
          path: '/dsh-whale-pet/retry',
          handler: (request, response) => {
            if (request.method !== 'POST') {
              response.writeHead(405, { Allow: 'POST' })
              response.end()
              return
            }
            const originCheck = isSameOriginBrowserRequest(request, { requireExplicitTrigger: true })
            if (!originCheck.ok) {
              writeWebJson(response, 403, { ok: false, error: originCheck.error })
              return
            }
            writeWebJson(response, 400, { ok: false, error: platformSupport.message, status: getSanitizedPetStatus() })
          },
        })
        const unsupClients = new Set()
        const disposeEvents = ws.register({
          kind: 'exact',
          path: '/dsh-whale-pet/events',
          handler: (request, response) => {
            if (request.method !== 'GET') {
              response.writeHead(405, { Allow: 'GET' })
              response.end()
              return
            }
            const originCheck = isSameOriginBrowserRequest(request)
            if (!originCheck.ok) {
              writeWebJson(response, 403, { ok: false, error: originCheck.error })
              return
            }
            for (const client of Array.from(unsupClients)) {
              if (client.writableEnded || client.destroyed) {
                unsupClients.delete(client)
              }
            }
            if (unsupClients.size >= MAX_SSE_CLIENTS) {
              writeWebJson(response, 503, { ok: false, error: 'too many sse clients' }, { 'Retry-After': '5' })
              return
            }
            request.socket?.setTimeout?.(0)
            response.setTimeout?.(0)
            try {
              response.writeHead(200, {
                'Content-Type': 'text/event-stream; charset=utf-8',
                'Cache-Control': 'no-cache, no-transform',
                Connection: 'keep-alive',
              })
              response.write(': dsh-whale-pet connected\n\n')
              response.write(`data: ${JSON.stringify({ type: 'pet-status', status: getSanitizedPetStatus() })}\n\n`)
            } catch {
              unsupClients.delete(response)
              try { response.destroy?.() } catch {}
              return
            }
            if (response.writableEnded || response.destroyed) {
              return
            }
            unsupClients.add(response)
            const cleanup = () => { unsupClients.delete(response) }
            if (typeof response.on === 'function') {
              response.on('close', cleanup)
              response.on('error', cleanup)
              response.on('finish', cleanup)
            } else if (typeof request.on === 'function') {
              request.on('close', cleanup)
            }
          },
        })
        wsCtx.effect(() => () => {
          for (const res of Array.from(unsupClients)) {
            try { res.end() } catch {}
          }
          unsupClients.clear()
          try { disposeStatus?.() } catch {}
          try { disposeRetry?.() } catch {}
          try { disposeEvents?.() } catch {}
        })
      })
    }
    return
  }

  logHost('info', 'platform.check', `supported kind=${platformSupport.kind}`)

  let bridgePort = resolveValidPort(rawConfig?.port, process.env.DSH_WHALE_PET_PORT, DEFAULT_BRIDGE_PORT)
  const initialBridgePort = bridgePort
  const defaultPushPort = resolveValidPort(rawConfig?._defaultPushPort, undefined, DEFAULT_PET_PUSH_PORT)
  const explicitPushPort =
    (rawConfig?.petPushPort !== undefined && rawConfig?.petPushPort !== null && rawConfig?.petPushPort !== '') ||
    (process.env.DSH_WHALE_PET_PUSH_PORT !== undefined && process.env.DSH_WHALE_PET_PUSH_PORT !== '')
  let petPushPort = resolveValidPort(rawConfig?.petPushPort, process.env.DSH_WHALE_PET_PUSH_PORT, defaultPushPort)
  const shouldProbePushPort = !explicitPushPort && autoLaunchNative
  const retryDelayMs = Number.isFinite(rawConfig?._retryDelayMs) && rawConfig._retryDelayMs >= 0
    ? rawConfig._retryDelayMs
    : DEFAULT_RETRY_DELAY_MS
  const cacheRootOverride = typeof rawConfig?.cacheRoot === 'string' && rawConfig.cacheRoot.trim()
    ? rawConfig.cacheRoot.trim()
    : undefined

  /** @type {Map<string, any>} */
  const sessionsMap = new Map()
  /** @type {Map<string, { req: any, resolve: (outcome: any) => void }>} */
  const pendingApprovals = new Map()
  /** @type {Set<import('node:http').ServerResponse>} */
  const sseClients = new Set()
  /** @type {Map<string, number>} */
  let runningChildrenByParent = new Map()
  /** @type {Map<string, string>} */
  const parentByChildId = new Map()
  /** @type {{ sessionId: string, at: number } | null} */
  let lastPendingFocus = null

  let petChild = null
  let launchAbortController = null
  let launchInFlight = false
  let autoRetryUsed = false
  let autoRetryTimer = null
  let bridgeReady = false
  let pushTimer = null
  let syncTimer = null
  let syncDebounceTimer = null
  let syncInFlight = null
  let syncResyncNeeded = false
  let lastSyncAt = 0
  let lastPushedDigest = ''
  let pushSeq = 0
  let disposed = false

  function updatePetStatus(patch) {
    const nextTitle = redactSecrets(patch?.title ?? petStatus.title ?? '', [bridgeToken])
      .replace(/[\r\n]+/g, ' ')
      .trim()
      .slice(0, 120)
    const nextMessage = redactSecrets(patch?.message ?? petStatus.message ?? '', [bridgeToken])
      .replace(/[\r\n]+/g, ' ')
      .trim()
      .slice(0, 400)
    petStatus = {
      phase: patch?.phase || petStatus.phase,
      title: nextTitle,
      message: nextMessage,
      logPath,
      canRetry: patch?.canRetry !== undefined ? Boolean(patch.canRetry) : Boolean(petStatus.canRetry),
      updatedAt: Date.now(),
    }
    broadcastClientEvent({ type: 'pet-status', status: getSanitizedPetStatus() })
  }

  const safeDownloaderLogger = {
    info: (m) => logHost('info', 'binary.downloader', m),
    warn: (m) => logHost('warn', 'binary.downloader', m),
    error: (m) => logHost('error', 'binary.downloader', m),
  }

  function handleDownloadDiagnostic(ev) {
    if (!ev || typeof ev !== 'object') return
    const rawStage = typeof ev.stage === 'string' && ev.stage.trim() ? ev.stage.trim() : 'diagnostic'
    const stage = rawStage.startsWith('binary.') ? rawStage : `binary.${rawStage}`
    const detail = ev.detail && typeof ev.detail === 'object' ? ev.detail : {}
    const level = ev.level === 'error' || rawStage === 'download-error'
      ? 'error'
      : (ev.level === 'warn' || rawStage === 'retry' || rawStage === 'mirror-fallback' ? 'warn' : 'info')
    const parts = []
    if (typeof ev.message === 'string' && ev.message.trim()) parts.push(ev.message.trim())
    const fields = [
      ['source', ev.source ?? detail.source],
      ['url', ev.url ?? detail.url],
      ['mirrorUrl', detail.mirrorUrl],
      ['proxyMode', detail.proxyMode],
      ['proxy', detail.proxy],
      ['attempt', detail.attempt],
      ['isMirror', detail.isMirror],
      ['verification', detail.verification],
      ['bytes', detail.bytes],
      ['reason', detail.reason],
      ['error', detail.error],
    ]
    for (const [k, v] of fields) {
      if (v !== undefined && v !== null && String(v).trim() !== '') {
        parts.push(`${k}=${String(v).trim()}`)
      }
    }
    if (typeof ev.percent === 'number' && Number.isFinite(ev.percent)) {
      parts.push(`percent=${Math.round(ev.percent)}%`)
    }
    logHost(level, stage, parts.join(' ') || 'diagnostic event')
    if (disposed) return
    if (rawStage === 'download-start' || rawStage === 'retry' || rawStage === 'mirror-fallback') {
      const progressMsg = rawStage === 'mirror-fallback'
        ? '直连较慢，正在切换国内加速镜像下载（SHA-256 严格校验）…'
        : (rawStage === 'retry'
            ? '网络波动，正在重试下载 Windows 小鲸娘桌面程序…'
            : '正在首次下载 Windows 小鲸娘桌面程序，请稍候…')
      updatePetStatus({
        phase: 'downloading',
        title: '正在下载小鲸娘桌面组件',
        message: progressMsg,
        canRetry: false,
      })
    }
  }

  async function spawnPetExecutable(exePath) {
    if (disposed) return false
    try {
      await previousPetExitPromise
    } catch {}
    if (disposed) return false

    if (shouldProbePushPort) {
      const probe = await probeLoopbackPort(petPushPort)
      if (disposed) return false
      if (!probe.ok && (probe.code === 'EACCES' || probe.code === 'EADDRINUSE')) {
        let fallback = await probeLoopbackPort(0)
        if (fallback.ok && fallback.port === bridgePort) {
          fallback = await probeLoopbackPort(0)
        }
        if (disposed) return false
        if (fallback.ok && fallback.port) {
          const prevPushPort = petPushPort
          petPushPort = fallback.port
          logHost('warn', 'bridge.fallback', `pet push port ${prevPushPort} unavailable (${probe.code}); using fallback port ${petPushPort}`)
        } else {
          logHost('warn', 'bridge.error', `pet push port ${petPushPort} unavailable (${probe.code}) and ephemeral fallback failed`)
        }
      }
    }

    try {
      if (runtimePlatform !== 'win32') {
        // Ensure executable bit is intact even if installed via tarball/zip extraction
        try {
          accessSync(exePath, fsConstants.X_OK)
        } catch {
          try { chmodSync(exePath, 0o755) } catch {}
        }
      }
      const spawnedAt = Date.now()
      const child = spawn(
        exePath,
        [
          '--bridge-port', String(bridgePort),
          '--push-port', String(petPushPort),
          '--parent-pid', String(process.pid),
        ],
        {
          stdio: ['ignore', 'ignore', 'pipe'],
          detached: false,
          windowsHide: true,
          env: buildPetChildEnv(process.env, bridgeToken),
        },
      )
      petChild = child
      let stderrTail = Buffer.alloc(0)
      if (child.stderr) {
        child.stderr.on('data', (chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
          if (buf.length >= MAX_STDERR_TAIL_BYTES) {
            stderrTail = buf.subarray(buf.length - MAX_STDERR_TAIL_BYTES)
          } else {
            const combined = Buffer.concat([stderrTail, buf])
            stderrTail = combined.length > MAX_STDERR_TAIL_BYTES
              ? combined.subarray(combined.length - MAX_STDERR_TAIL_BYTES)
              : combined
          }
        })
        child.stderr.on('error', () => {})
        child.stderr.unref?.()
      }
      logHost('info', 'pet.spawn', `spawned pid=${child.pid ?? 'unknown'} bridgePort=${bridgePort} pushPort=${petPushPort}`)
      lastPushedDigest = ''
      pushBackoffUntil = 0
      schedulePush(null)
      updatePetStatus({
        phase: 'running',
        title: '小鲸娘已启动',
        message: '桌面宠物运行中',
        canRetry: false,
      })
      child.on('error', (err) => {
        logHost('error', 'pet.error', `WhalePet process error: ${err?.message || err}`)
        if (petChild === child) petChild = null
        if (!disposed) {
          updatePetStatus({
            phase: 'error',
            title: '小鲸娘进程启动失败',
            message: `无法启动桌面宠物进程：${err?.message || err}`,
            canRetry: true,
          })
        }
      })
      let exitedAt = 0
      let stderrDrainTimer = null
      child.on('exit', () => {
        if (petChild === child) petChild = null
        exitedAt = Date.now()
        if (child.stderr && !child.stderr.destroyed) {
          stderrDrainTimer = setTimeout(() => {
            stderrDrainTimer = null
            try { child.stderr?.destroy?.() } catch {}
          }, 250)
          stderrDrainTimer.unref?.()
        }
      })
      child.on('close', (code, signal) => {
        if (stderrDrainTimer) {
          clearTimeout(stderrDrainTimer)
          stderrDrainTimer = null
        }
        if (petChild === child) petChild = null
        const uptimeMs = (exitedAt || Date.now()) - spawnedAt
        const stderrSnippet = redactSecrets(stderrTail.toString('utf8'), [bridgeToken])
          .replace(/[\r\n]+/g, ' ')
          .trim()
          .slice(-600)
        const isAbnormal = !disposed && ((code !== null && code !== 0) || Boolean(signal))
        logHost(
          isAbnormal ? 'warn' : 'info',
          'pet.exit',
          `code=${code ?? 'null'} signal=${signal ?? 'null'} uptimeMs=${uptimeMs}${stderrSnippet ? ` stderr="${stderrSnippet}"` : ''}`,
        )
        if (isAbnormal && uptimeMs < 5000) {
          const exitDesc = signal ? `信号 ${signal}` : `退出码 ${code}`
          updatePetStatus({
            phase: 'error',
            title: '小鲸娘启动异常',
            message: `桌面宠物进程意外退出（${exitDesc}），请查看日志或点击重试`,
            canRetry: true,
          })
        }
      })
      return true
    } catch (err) {
      logHost('error', 'pet.error', `failed to spawn WhalePet: ${err?.message || err}`)
      if (!disposed) {
        updatePetStatus({
          phase: 'error',
          title: '小鲸娘进程启动失败',
          message: `无法拉起桌面宠物：${err?.message || err}`,
          canRetry: true,
        })
      }
      return false
    }
  }

  function triggerDesktopPetLaunch(reason = 'manual') {
    if (disposed || !autoLaunchNative) {
      return { ok: false, triggered: false, reason: 'disabled' }
    }
    if (!bridgeReady) {
      return { ok: false, triggered: false, reason: 'bridge-not-ready' }
    }
    if (petChild && petChild.exitCode === null && petChild.signalCode === null && !petChild.killed) {
      return { ok: true, triggered: false, alreadyRunning: true }
    }
    if (launchInFlight) {
      return { ok: true, triggered: false, inFlight: true }
    }
    if (reason === 'manual' && autoRetryTimer) {
      clearTimeout(autoRetryTimer)
      autoRetryTimer = null
    }
    launchInFlight = true

    if (platformSupport.kind === 'macos-swift') {
      logHost('info', 'binary.resolve.start', `reason=${reason} kind=macos-swift`)
      const exePath = resolveNativePetExecutable()
      if (exePath) {
        logHost('info', 'binary.resolve.ok', `source=bundle path=${exePath}`)
        void spawnPetExecutable(exePath).finally(() => {
          launchInFlight = false
        })
      } else {
        launchInFlight = false
        const msg = '未找到原生 WhalePet.app，可运行 `npm run build` 重新编译'
        logHost('warn', 'binary.resolve.error', msg)
        updatePetStatus({
          phase: 'error',
          title: '未找到小鲸娘程序',
          message: msg,
          canRetry: true,
        })
      }
      return { ok: true, triggered: true }
    }

    if (platformSupport.kind === 'tauri-desktop') {
      logHost('info', 'binary.resolve.start', `reason=${reason} kind=tauri-desktop version=${runtimeVersion} arch=${runtimeArch}`)
      updatePetStatus({
        phase: 'downloading',
        title: '正在准备小鲸娘桌面组件',
        message: reason === 'startup' ? '正在校验或下载 Windows 桌面程序，请稍候…' : '正在重试获取 Windows 桌面程序，请稍候…',
        canRetry: false,
      })
      launchAbortController = new AbortController()
      const ac = launchAbortController

      const handleResolveFailure = (errMsg) => {
        if (disposed || ac.signal.aborted) return
        logHost('warn', 'binary.resolve.error', `reason=${reason} error=${errMsg}`)
        if (reason === 'startup' && !autoRetryUsed) {
          autoRetryUsed = true
          updatePetStatus({
            phase: 'error',
            title: '小鲸娘桌面组件获取失败',
            message: `${errMsg}（稍后将自动重试一次，也可立即点击重试）`,
            canRetry: true,
          })
          autoRetryTimer = setTimeout(() => {
            autoRetryTimer = null
            if (!disposed) {
              triggerDesktopPetLaunch('auto-retry')
            }
          }, retryDelayMs)
          autoRetryTimer.unref?.()
        } else {
          updatePetStatus({
            phase: 'error',
            title: '小鲸娘桌面组件获取失败',
            message: errMsg,
            canRetry: true,
          })
        }
      }

      void ensureDesktopPetBinary({
        version: runtimeVersion,
        platform: runtimePlatform,
        arch: runtimeArch,
        pkgRoot: PKG_ROOT,
        cacheRoot: cacheRootOverride,
        signal: ac.signal,
        logger: safeDownloaderLogger,
        onDiagnostic: handleDownloadDiagnostic,
      }).then(async (res) => {
        if (disposed || ac.signal.aborted) return
        if (!res?.ok || !res.executablePath) {
          handleResolveFailure(res?.error || 'unknown error')
          return
        }
        logHost('info', 'binary.resolve.ok', `source=${res.source || 'unknown'} path=${res.executablePath}`)
        if (autoRetryTimer) {
          clearTimeout(autoRetryTimer)
          autoRetryTimer = null
        }
        if (disposed) return
        await spawnPetExecutable(res.executablePath)
      }).catch((err) => {
        handleResolveFailure(err?.message || String(err))
      }).finally(() => {
        if (launchAbortController === ac) launchAbortController = null
        launchInFlight = false
      })
      return { ok: true, triggered: true }
    }

    launchInFlight = false
    return { ok: false, triggered: false, reason: 'unsupported' }
  }

  function broadcastClientEvent(payload) {
    if (sseClients.size === 0) return 0
    const frame = `data: ${JSON.stringify(payload)}\n\n`
    const beforeSize = sseClients.size
    let delivered = 0
    for (const res of Array.from(sseClients)) {
      try {
        if (res.writableEnded || res.destroyed || (res.writableLength || 0) > MAX_SSE_WRITE_BUFFER) {
          sseClients.delete(res)
          try { res.destroy?.() } catch {}
          continue
        }
        res.write(frame)
        delivered++
      } catch {
        sseClients.delete(res)
        try { res.destroy?.() } catch {}
      }
    }
    if (sseClients.size !== beforeSize) {
      schedulePush(null)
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
    // Register same-origin SSE, status, and retry routes on DeepSeek Harness's webServer so
    // lib/client.js can call ctx.uiWorkspace.openSession(sessionId) and show status/error toasts
    // with ZERO macOS Accessibility permissions!
    ctx.inject(['webServer'], (wsCtx) => {
      const ws = wsCtx.webServer
      if (!ws || typeof ws.register !== 'function') return
      const disposeEventsRoute = ws.register({
        kind: 'exact',
        path: '/dsh-whale-pet/events',
        handler: (request, response) => {
          if (request.method !== 'GET') {
            response.writeHead(405, { Allow: 'GET' })
            response.end()
            return
          }
          const originCheck = isSameOriginBrowserRequest(request)
          if (!originCheck.ok) {
            writeWebJson(response, 403, { ok: false, error: originCheck.error })
            return
          }
          // Prune any stale/closed SSE clients before checking the connection cap
          for (const client of Array.from(sseClients)) {
            if (client.writableEnded || client.destroyed) {
              sseClients.delete(client)
            }
          }
          if (sseClients.size >= MAX_SSE_CLIENTS) {
            writeWebJson(response, 503, { ok: false, error: 'too many sse clients' }, { 'Retry-After': '5' })
            return
          }
          // Loopback SSE needs no idle socket timeout -> 0 periodic keepalive timer wakeups/hr!
          request.socket?.setTimeout?.(0)
          response.setTimeout?.(0)
          try {
            response.writeHead(200, {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache, no-transform',
              Connection: 'keep-alive',
            })
            response.write(': dsh-whale-pet connected\n\n')
            response.write(`data: ${JSON.stringify({ type: 'pet-status', status: getSanitizedPetStatus() })}\n\n`)
          } catch {
            try { response.destroy?.() } catch {}
            return
          }
          sseClients.add(response)
          if (lastPendingFocus) {
            const pending = lastPendingFocus
            lastPendingFocus = null
            if (Date.now() - pending.at <= PENDING_FOCUS_TTL_MS) {
              try {
                response.write(`data: ${JSON.stringify({ type: 'open-session', sessionId: pending.sessionId })}\n\n`)
              } catch {
                sseClients.delete(response)
                try { response.destroy?.() } catch {}
                return
              }
            }
          }
          schedulePush(null)
          const onDisconnect = () => {
            if (sseClients.delete(response)) {
              schedulePush(null)
            }
          }
          if (typeof response.on === 'function') {
            response.on('close', onDisconnect)
            response.on('error', onDisconnect)
            response.on('finish', onDisconnect)
          } else if (typeof request.on === 'function') {
            request.on('close', onDisconnect)
          }
        },
      })
      const disposeStatusRoute = ws.register({
        kind: 'exact',
        path: '/dsh-whale-pet/status',
        handler: (request, response) => {
          if (request.method !== 'GET') {
            response.writeHead(405, { Allow: 'GET' })
            response.end()
            return
          }
          const originCheck = isSameOriginBrowserRequest(request)
          if (!originCheck.ok) {
            writeWebJson(response, 403, { ok: false, error: originCheck.error })
            return
          }
          writeWebJson(response, 200, { ok: true, status: getSanitizedPetStatus() })
        },
      })
      const disposeRetryRoute = ws.register({
        kind: 'exact',
        path: '/dsh-whale-pet/retry',
        handler: (request, response) => {
          if (request.method !== 'POST') {
            response.writeHead(405, { Allow: 'POST' })
            response.end()
            return
          }
          const originCheck = isSameOriginBrowserRequest(request, { requireExplicitTrigger: true })
          if (!originCheck.ok) {
            writeWebJson(response, 403, { ok: false, error: originCheck.error })
            return
          }
          const result = triggerDesktopPetLaunch('manual')
          const statusCode = result.ok ? 200 : 400
          writeWebJson(response, statusCode, { ...result, status: getSanitizedPetStatus() })
        },
      })
      wsCtx.effect(() => () => {
        for (const res of Array.from(sseClients)) {
          try { res.end() } catch {}
        }
        sseClients.clear()
        try { disposeEventsRoute?.() } catch {}
        try { disposeStatusRoute?.() } catch {}
        try { disposeRetryRoute?.() } catch {}
      })
    })
  }

  function findPendingApprovalForSession(sessionId) {
    if (!sessionId) return null
    for (const entry of pendingApprovals.values()) {
      if (entry?.req?.conversationId === sessionId) {
        return entry.req
      }
    }
    return null
  }

  function rememberParentForChild(childId, parentId) {
    if (!childId || !parentId || childId === parentId) return
    if (parentByChildId.has(childId)) {
      parentByChildId.delete(childId)
    }
    parentByChildId.set(childId, parentId)
    while (parentByChildId.size > MAX_PARENT_BY_CHILD_SIZE) {
      const oldestKey = parentByChildId.keys().next().value
      if (oldestKey === undefined) break
      parentByChildId.delete(oldestKey)
    }
  }

  function resolveRootParentId(sessionId, sessionObj = null, extraParentId = null) {
    let cur = sessionId ? String(sessionId) : ''
    const meta = sessionObj?.header?.meta
    const directParent = (meta && typeof meta === 'object' && (meta.parentSession || meta.parentSessionId))
      || extraParentId
      || null
    if (directParent) {
      const pStr = String(directParent)
      if (cur && pStr !== cur) {
        rememberParentForChild(cur, pStr)
      }
      cur = pStr
    }
    const visited = new Set()
    while (cur && parentByChildId.has(cur) && !visited.has(cur)) {
      visited.add(cur)
      cur = parentByChildId.get(cur)
    }
    return cur || (sessionId ? String(sessionId) : 'dsh-session')
  }

  function pruneSessionsMapToCap() {
    if (sessionsMap.size <= MAX_SESSIONS_MAP_SIZE) return
    const sorted = Array.from(sessionsMap.entries()).sort(([, a], [, b]) => compareSessions(a, b))
    const keepIds = new Set(sorted.slice(0, MAX_SESSIONS_MAP_SIZE).map(([id]) => id))
    for (const id of Array.from(sessionsMap.keys())) {
      if (!keepIds.has(id)) {
        sessionsMap.delete(id)
      }
    }
  }

  function sortedSessionsList() {
    return Array.from(sessionsMap.values())
      .sort(compareSessions)
      .slice(0, 14)
      .map(toWireSession)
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
    // Never leak X-Whale-Token or session state to an unverified/conflicted default port before petChild spawns!
    if (autoLaunchNative && !petChild) return
    if (!petChild && Date.now() < pushBackoffUntil) return
    const payload = snapshotPayload(escalation)
    // Skip redundant HTTP pushes when nothing changed (eliminates idle wakeups on WhalePet:47830!)
    const digest = JSON.stringify({
      clientConnected: payload.clientConnected,
      sessions: payload.sessions,
      pendingApprovals: payload.pendingApprovals,
    })
    if (!escalation && digest === lastPushedDigest) return
    const seq = ++pushSeq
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
        const statusCode = res.statusCode || 0
        if (statusCode >= 200 && statusCode < 300) {
          pushBackoffUntil = 0
          if (seq === pushSeq) {
            lastPushedDigest = digest
          }
        } else {
          if (seq === pushSeq) {
            lastPushedDigest = ''
          }
          if (!petChild) pushBackoffUntil = Date.now() + 10000
        }
        res.on('error', () => {})
        res.resume()
      },
    )
    req.on('error', () => {
      if (seq === pushSeq) {
        lastPushedDigest = ''
      }
      // Pet GUI might be closed/hidden; back off redundant pushes briefly when no managed child is alive
      if (!petChild) pushBackoffUntil = Date.now() + 10000
    })
    req.on('timeout', () => {
      if (seq === pushSeq) {
        lastPushedDigest = ''
      }
      if (!petChild) pushBackoffUntil = Date.now() + 10000
      req.destroy()
    })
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

  function upsertSession(sessionId, patch = {}, escalationStatus = null, { refreshLiveEventAt = true } = {}) {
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
          createdViaQuickChatAt: patch.createdViaQuickChatAt || 0,
          workspaceName: patch.workspaceName || null,
          toolName: patch.toolName || null,
          errorMessage: patch.errorMessage || null,
          isUnread: Boolean(patch.isUnread),
          isMuted: false,
          isWaitingApproval: Boolean(patch.isWaitingApproval),
          waitingOnChildren: Boolean(patch.waitingOnChildren),
          hasCanonicalTitle: Boolean(patch.hasCanonicalTitle),
        }

    // Protect canonical title from being overwritten by generic fallback
    if (existing?.hasCanonicalTitle && !patch.hasCanonicalTitle) {
      next.title = existing.title
      next.hasCanonicalTitle = true
    }
    if (refreshLiveEventAt !== false) {
      next.lastLiveEventAt = nowSec
    } else {
      next.lastLiveEventAt = existing?.lastLiveEventAt || 0
    }

    sessionsMap.set(sessionId, next)
    pruneSessionsMapToCap()
    const esc = escalationStatus
      ? { status: escalationStatus, sessionId, title: next.title }
      : null
    schedulePush(esc)
  }

  function reconcileSessionAfterApproval(reqId, outcomeHint = null) {
    if (!reqId) return false
    const entry = pendingApprovals.get(reqId)
    if (!entry) return false
    if (entry.timer) {
      clearTimeout(entry.timer)
      entry.timer = null
    }
    pendingApprovals.delete(reqId)

    const sid = entry.req?.conversationId
    if (sid && sessionsMap.has(sid)) {
      const remaining = findPendingApprovalForSession(sid)
      if (remaining) {
        upsertSession(sid, {
          status: 'waiting',
          isWaitingApproval: true,
          subtitle: `等待确认 · ${remaining.toolName}`,
          updatedAt: Date.now() / 1000,
        })
      } else {
        const cur = sessionsMap.get(sid)
        const hint = typeof outcomeHint === 'string' ? outcomeHint.trim().toLowerCase() : ''
        const isAllow = hint === 'allow' || hint === 'allowed' || hint === 'allowed-once' || hint === 'allowed-always' || hint === 'approved'
        const isCancel = hint === 'cancelled' || hint === 'canceled'
        const isReject = hint === 'rejected' || hint === 'reject' || hint === 'denied' || hint === 'deny'
        const patch = {
          isWaitingApproval: false,
          updatedAt: Date.now() / 1000,
        }
        if (cur.status === 'waiting') {
          if (isAllow) {
            patch.status = 'running'
            patch.subtitle = '已批准 · 执行中...'
          } else if (isCancel) {
            patch.status = 'idle'
            patch.subtitle = '审核已取消'
          } else if (isReject) {
            patch.status = 'idle'
            patch.subtitle = '已在小鲸娘中拒绝'
          } else {
            patch.status = 'idle'
            patch.subtitle = '审核已处理'
          }
        }
        upsertSession(sid, patch)
      }
    } else {
      schedulePush(null)
    }
    return true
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
    if (syncInFlight) {
      syncResyncNeeded = true
      return syncInFlight
    }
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
      if (disposed) return
      const items = Array.isArray(result) ? result : (Array.isArray(result?.items) ? result.items : [])
      const liveIds = new Set()
      // First pass: index items & parent links, then count actively running child subagents
      // resolved up to their root non-subagent ancestor (skipping archived children) so a parent
      // waiting on subagents/grandchildren is NEVER prematurely flipped to "任务已完成"!
      /** @type {Map<string, any>} */
      const itemById = new Map()
      for (const item of items) {
        if (!item?.sessionId) continue
        const itemId = String(item.sessionId)
        itemById.set(itemId, item)
        if (item.parentSessionId) {
          const pId = String(item.parentSessionId)
          if (pId !== itemId) {
            parentByChildId.set(itemId, pId)
          }
        }
      }

      const resolveRootAncestor = (childItem) => {
        let curId = childItem?.parentSessionId ? String(childItem.parentSessionId) : null
        const visited = new Set([String(childItem.sessionId)])
        while (curId && !visited.has(curId)) {
          visited.add(curId)
          const parentItem = itemById.get(curId)
          if (parentItem) {
            if (!isChildSubagentSummary(parentItem)) {
              return curId
            }
            curId = parentItem.parentSessionId
              ? String(parentItem.parentSessionId)
              : (parentByChildId.get(curId) || null)
          } else if (parentByChildId.has(curId)) {
            curId = parentByChildId.get(curId)
          } else {
            return curId
          }
        }
        return null
      }

      /** @type {Map<string, number>} */
      const nextRunningChildrenByParent = new Map()
      /** @type {Set<string>} */
      const runningChildIds = new Set()
      for (const item of items) {
        if (!item?.sessionId || item.blank || !isChildSubagentSummary(item)) continue
        const childId = String(item.sessionId)
        if (archivedSet.has(childId) || !item.running) continue
        runningChildIds.add(childId)
        const rootParentId = resolveRootAncestor(item)
        if (rootParentId && !archivedSet.has(rootParentId)) {
          nextRunningChildrenByParent.set(
            rootParentId,
            (nextRunningChildrenByParent.get(rootParentId) || 0) + 1,
          )
        }
      }
      runningChildrenByParent = nextRunningChildrenByParent

      /** @type {Array<{ status: string, sessionId: string, title: string }>} */
      const reviewEscalations = []
      for (const item of items) {
        if (!item?.sessionId || isChildSubagentSummary(item)) continue
        const id = String(item.sessionId)
        const activeApproval = findPendingApprovalForSession(id)
        if (item.blank && !activeApproval) continue
        if (archivedSet.has(id) && !activeApproval) continue
        liveIds.add(id)
        const title = extractTitleFromSummary(item)
        const updatedSec = typeof item.updatedAt === 'number'
          ? (item.updatedAt > 1e12 ? item.updatedAt / 1000 : item.updatedAt)
          : Date.now() / 1000
        const prev = sessionsMap.get(id)
        const isRunning = Boolean(item.running)
        const runningChildCount = runningChildrenByParent.get(id) || 0
        const liveAgeSec = (Date.now() / 1000) - (prev?.lastLiveEventAt || 0)
        const wasWaitingOnChildren = Boolean(prev?.waitingOnChildren)
        // Never let a slightly stale list() snapshot downgrade an actively running session
        // that received a live Cordis event within the last 15 seconds, unless it was only
        // held in 'running' waiting on child subagents that have all now finished!
        const keepLiveRunning = !isRunning && prev?.status === 'running' && liveAgeSec < 15 && !(wasWaitingOnChildren && runningChildCount === 0)
        const effectiveRunning = isRunning || runningChildCount > 0 || keepLiveRunning
        let nextStatus
        let nextSubtitle
        let isWaitingApproval
        if (activeApproval) {
          nextStatus = 'waiting'
          nextSubtitle = `等待确认 · ${activeApproval.toolName}`
          isWaitingApproval = true
        } else {
          isWaitingApproval = false
          nextStatus = effectiveRunning
            ? 'running'
            : (prev?.status === 'running'
                ? 'review'
                : (prev?.status === 'waiting' ? 'idle' : (prev?.status || 'idle')))
          nextSubtitle = effectiveRunning
            ? (!isRunning && runningChildCount > 0
                ? `子任务运行中（${runningChildCount} 个）...`
                : (prev?.subtitle && !prev.subtitle.includes('任务已完成') && !prev.subtitle.includes('点击在') && !prev.subtitle.startsWith('等待确认')
                    ? prev.subtitle
                    : '正在运行中...'))
            : (prev?.status === 'running'
                ? '任务已完成 · 点击查看'
                : (prev?.status === 'waiting'
                    ? '点击在 DeepSeek Harness 打开'
                    : (prev?.subtitle || '点击在 DeepSeek Harness 打开')))
        }
        const nextTitle = title || prev?.title || 'DeepSeek 会话'
        const nextWaitingOnChildren = !isRunning && runningChildCount > 0
        if (wasWaitingOnChildren && prev?.status === 'running' && nextStatus === 'review' && !prev?.isMuted) {
          reviewEscalations.push({ status: 'review', sessionId: id, title: nextTitle })
        }

        sessionsMap.set(id, {
          id,
          title: nextTitle,
          subtitle: nextSubtitle,
          status: nextStatus,
          updatedAt: Math.max(prev?.updatedAt || 0, updatedSec),
          lastLiveEventAt: prev?.lastLiveEventAt || 0,
          createdViaQuickChatAt: 0,
          workspaceName: item.cwd ? (item.cwd.split(/[\\/]/).filter(Boolean).pop() || prev?.workspaceName || null) : (prev?.workspaceName || null),
          toolName: prev?.toolName || null,
          errorMessage: prev?.errorMessage || null,
          isUnread: (nextStatus === 'review' || nextStatus === 'waiting') ? true : Boolean(prev?.isUnread),
          isMuted: Boolean(prev?.isMuted),
          isWaitingApproval,
          waitingOnChildren: nextWaitingOnChildren,
          hasCanonicalTitle: Boolean(title || prev?.hasCanonicalTitle),
        })
      }

      // Automatically prune conversations deleted or archived in DeepSeek Harness sidebar!
      const nowSec = Date.now() / 1000
      for (const existingId of Array.from(sessionsMap.keys())) {
        if (!liveIds.has(existingId)) {
          if (findPendingApprovalForSession(existingId)) {
            continue
          }
          const item = sessionsMap.get(existingId)
          if (archivedSet.has(existingId)) {
            sessionsMap.delete(existingId)
            continue
          }
          // Only keep brand-new sessions (<10s) created via quick-chat until indexed
          const qcAt = item?.createdViaQuickChatAt || 0
          if (!qcAt || (nowSec - qcAt) > 10) {
            sessionsMap.delete(existingId)
          }
        }
      }
      pruneSessionsMapToCap()

      // Prune stale child->parent links and bound Map size to prevent memory growth
      for (const [childId, parentId] of Array.from(parentByChildId.entries())) {
        if (!runningChildIds.has(childId) && !sessionsMap.has(parentId)) {
          parentByChildId.delete(childId)
        }
      }
      while (parentByChildId.size > MAX_PARENT_BY_CHILD_SIZE) {
        const oldestKey = parentByChildId.keys().next().value
        if (oldestKey === undefined) break
        parentByChildId.delete(oldestKey)
      }

      lastSyncAt = Date.now()
      if (reviewEscalations.length > 0) {
        for (const esc of reviewEscalations) {
          schedulePush(esc)
        }
      } else {
        schedulePush(null)
      }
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
      if (syncInFlight === run) {
        syncInFlight = null
        if (syncResyncNeeded && !disposed) {
          syncResyncNeeded = false
          void syncSessionsFromController()
        }
      }
    }
  }

  async function handleQuickChat(payload) {
    let promptText = typeof payload?.prompt === 'string' ? payload.prompt.trim() : ''
    const rawAttachments = Array.isArray(payload?.attachments) ? payload.attachments : []
    const cleanAttachments = []
    for (const a of rawAttachments) {
      if (cleanAttachments.length >= MAX_ATTACHMENTS) break
      if (typeof a !== 'string') continue
      if (/[\0\r\n]/.test(a)) continue
      const trimmed = a.trim()
      if (!trimmed) continue
      cleanAttachments.push(trimmed)
    }
    if (cleanAttachments.length > 0) {
      const paths = cleanAttachments.join('\n')
      promptText = promptText
        ? `${promptText}\n\n[Attached files / screenshots]\n${paths}`
        : `[Attached files / screenshots]\n${paths}`
    }
    if (!promptText) {
      return { ok: false, error: '请输入消息内容' }
    }

    const controller = getOptionalService('sessionController', sessionControllerRef)
    if (controller && typeof controller.create === 'function' && typeof controller.prompt === 'function') {
      let sessionId = null
      try {
        const created = await controller.create({})
        const rawSessionId = created?.sessionId
        if (typeof rawSessionId !== 'string' || rawSessionId.trim().length === 0) {
          throw new Error('创建会话失败：未返回有效会话 ID')
        }
        sessionId = rawSessionId.trim()
        const nowSec = Date.now() / 1000
        upsertSession(sessionId, {
          title: cleanTitle(promptText) || '快捷对话',
          subtitle: '已发送给 DeepSeek Harness · 思考中...',
          status: 'running',
          updatedAt: nowSec,
          createdViaQuickChatAt: nowSec,
          isUnread: false,
          waitingOnChildren: false,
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
        const msg = err instanceof Error ? err.message : String(err)
        if (sessionId && sessionsMap.has(sessionId)) {
          upsertSession(sessionId, {
            status: 'failed',
            subtitle: `发送失败: ${msg.slice(0, 48)}`,
            errorMessage: msg,
            isUnread: true,
            isWaitingApproval: false,
            waitingOnChildren: false,
            updatedAt: Date.now() / 1000,
          })
        }
        return { ok: false, error: msg }
      }
    }

    // Fallback: direct agents creation if sessionController is not mounted
    const agents = getOptionalService('agents', agentsRef)
    if (agents && typeof agents.create === 'function') {
      let sessionId = null
      try {
        const handle = await agents.create({})
        const rawAgentId = handle?.agent?.id
        if (typeof rawAgentId !== 'string' || rawAgentId.trim().length === 0) {
          throw new Error('创建会话失败：未返回有效会话 ID')
        }
        sessionId = rawAgentId.trim()
        const nowSec = Date.now() / 1000
        upsertSession(sessionId, {
          title: cleanTitle(promptText) || '快捷对话',
          subtitle: '已发送给 DeepSeek Harness · 思考中...',
          status: 'running',
          updatedAt: nowSec,
          createdViaQuickChatAt: nowSec,
          isUnread: false,
          waitingOnChildren: false,
        })
        await Promise.resolve(handle.agent.followup({
          id: randomUUID(),
          role: 'user',
          content: [{ type: 'text', text: promptText }],
          source: { kind: 'user' },
        }))
        return { ok: true, sessionId }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (sessionId && sessionsMap.has(sessionId)) {
          upsertSession(sessionId, {
            status: 'failed',
            subtitle: `发送失败: ${msg.slice(0, 48)}`,
            errorMessage: msg,
            isUnread: true,
            isWaitingApproval: false,
            waitingOnChildren: false,
            updatedAt: Date.now() / 1000,
          })
        }
        return { ok: false, error: msg }
      }
    }

    return { ok: false, error: 'DeepSeek Harness 会话服务尚未就绪' }
  }

  function extractLocalizedText(val) {
    if (typeof val === 'string') {
      const trimmed = val.trim()
      return trimmed.length > 0 ? trimmed : ''
    }
    if (val && typeof val === 'object' && !Array.isArray(val)) {
      for (const key of ['zh', 'zh-CN', 'zh_CN', 'zh-Hans', 'en', 'en-US']) {
        if (typeof val[key] === 'string' && val[key].trim().length > 0) {
          return val[key].trim()
        }
      }
      for (const v of Object.values(val)) {
        if (typeof v === 'string' && v.trim().length > 0) {
          return v.trim()
        }
      }
    }
    return ''
  }

  function findSignalDescriptor(request) {
    let cur = request
    let isOwn = true
    while (cur) {
      const desc = Object.getOwnPropertyDescriptor(cur, 'signal')
      if (desc) return { desc, isOwn }
      cur = Object.getPrototypeOf(cur)
      isOwn = false
    }
    return null
  }

  function canReplaceRequestSignal(request) {
    if (!request || typeof request !== 'object') return false
    if (Object.isFrozen(request)) return false
    const found = findSignalDescriptor(request)
    if (!found) return Object.isExtensible(request)
    const { desc, isOwn } = found
    if ('value' in desc) {
      if (!desc.writable) return false
      return isOwn ? true : Object.isExtensible(request)
    }
    if (typeof desc.set !== 'function') return false
    return isOwn ? true : Object.isExtensible(request)
  }

  function handleApprovalResolution(payload) {
    if (typeof payload?.id !== 'string' || payload.id.trim().length === 0) {
      return { ok: false, statusCode: 400, error: '无效的审核 ID' }
    }
    const id = payload.id.trim()
    const rawDecision = typeof payload?.decision === 'string'
      ? payload.decision.trim().toLowerCase()
      : ''
    let outcome = null
    if (rawDecision === 'allow' || rawDecision === 'allowed-once') {
      outcome = 'allowed-once'
    } else if (rawDecision === 'deny' || rawDecision === 'reject' || rawDecision === 'rejected') {
      outcome = 'rejected'
    } else if (rawDecision === 'cancel' || rawDecision === 'cancelled' || rawDecision === 'canceled') {
      outcome = 'cancelled'
    } else {
      return { ok: false, statusCode: 400, error: '不支持的审核决定' }
    }
    const entry = pendingApprovals.get(id)
    if (!entry) {
      return { ok: false, statusCode: 404, error: '该审核请求已处理或已超时' }
    }
    entry.resolve(outcome)
    reconcileSessionAfterApproval(id, outcome)
    return { ok: true, statusCode: 200, outcome }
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
    if (!agent?.id) return
    if (isChildSubagentSession(agent.session)) {
      const meta = agent.session?.header?.meta
      const pId = meta?.parentSession || meta?.parentSessionId
      if (pId && String(pId) !== String(agent.id)) {
        rememberParentForChild(String(agent.id), String(pId))
      }
      scheduleSyncSessionsFromController()
      return
    }
    const id = String(agent.id)
    const running = payload?.status === 'running'
    const prev = sessionsMap.get(id)
    const activeApproval = findPendingApprovalForSession(id)
    if (activeApproval) {
      upsertSession(id, {
        status: 'waiting',
        subtitle: `等待确认 · ${activeApproval.toolName}`,
        isWaitingApproval: true,
        updatedAt: Date.now() / 1000,
      })
      return
    }
    if (running) {
      upsertSession(id, {
        status: 'running',
        subtitle: prev?.subtitle && prev.status === 'running' ? prev.subtitle : 'Thinking · 正在思考...',
        isUnread: false,
        isWaitingApproval: false,
        waitingOnChildren: false,
        errorMessage: null,
        updatedAt: Date.now() / 1000,
      })
    } else if (prev?.status === 'running') {
      const runningChildren = runningChildrenByParent.get(id) || 0
      if (runningChildren > 0) {
        upsertSession(id, {
          status: 'running',
          subtitle: `子任务运行中（${runningChildren} 个）...`,
          isUnread: false,
          isWaitingApproval: false,
          waitingOnChildren: true,
          updatedAt: Date.now() / 1000,
        }, null, { refreshLiveEventAt: false })
        scheduleSyncSessionsFromController()
      } else {
        upsertSession(id, {
          status: 'review',
          subtitle: '任务已完成 · 点击查看',
          isUnread: true,
          isWaitingApproval: false,
          waitingOnChildren: false,
          updatedAt: Date.now() / 1000,
        }, 'review')
      }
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
      waitingOnChildren: false,
      updatedAt: Date.now() / 1000,
    }, 'failed')
  })

  ctx.on('session/event', (session, event) => {
    if (!session?.id || !event?.type) return
    if (event.type === 'approval/decided') {
      const reqId = typeof event.data?.requestId === 'string'
        ? event.data.requestId
        : (typeof event.data?.id === 'string' ? event.data.id : '')
      const decisionHint = typeof event.data?.outcome === 'string'
        ? event.data.outcome
        : (typeof event.data?.decision === 'string' ? event.data.decision : null)
      if (reqId && pendingApprovals.has(reqId)) {
        const entry = pendingApprovals.get(reqId)
        if (entry) {
          entry.decidedExternally = true
          entry.externalDecision = decisionHint || 'cancelled'
          if (entry.timer) {
            clearTimeout(entry.timer)
            entry.timer = null
          }
          if (!entry.hasDownstream) {
            entry.resolve?.(decisionHint || 'cancelled')
          }
        }
        reconcileSessionAfterApproval(reqId, decisionHint)
      }
      return
    }
    if (isChildSubagentSession(session)) {
      const meta = session?.header?.meta
      const pId = meta?.parentSession || meta?.parentSessionId
      if (pId && String(pId) !== String(session.id)) {
        rememberParentForChild(String(session.id), String(pId))
      }
      if (event.type === 'turn/end') {
        scheduleSyncSessionsFromController()
      }
      return
    }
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
        const activeApproval = findPendingApprovalForSession(id)
        if (activeApproval) {
          upsertSession(id, {
            status: 'waiting',
            subtitle: `等待确认 · ${activeApproval.toolName}`,
            isWaitingApproval: true,
            waitingOnChildren: false,
            errorMessage: null,
            updatedAt: nowSec,
          })
        } else {
          upsertSession(id, {
            status: 'running',
            subtitle: 'Thinking · 正在思考...',
            isUnread: false,
            isWaitingApproval: false,
            waitingOnChildren: false,
            errorMessage: null,
            updatedAt: nowSec,
          })
        }
        break
      }
      case 'tool/call': {
        const toolName = event.data?.name || event.data?.toolName || 'tool'
        const activeApproval = findPendingApprovalForSession(id)
        if (activeApproval) {
          upsertSession(id, {
            status: 'waiting',
            toolName: String(toolName),
            subtitle: `等待确认 · ${activeApproval.toolName}`,
            isWaitingApproval: true,
            waitingOnChildren: false,
            updatedAt: nowSec,
          })
        } else {
          upsertSession(id, {
            status: 'running',
            toolName: String(toolName),
            subtitle: humanToolSubtitle(toolName, false),
            isWaitingApproval: false,
            waitingOnChildren: false,
            updatedAt: nowSec,
          })
        }
        break
      }
      case 'tool/result': {
        const toolName = event.data?.name || event.data?.toolName || sessionsMap.get(id)?.toolName || 'tool'
        const hasErr = Boolean(event.data?.isError || event.data?.error)
        const activeApproval = findPendingApprovalForSession(id)
        if (activeApproval) {
          upsertSession(id, {
            status: 'waiting',
            subtitle: `等待确认 · ${activeApproval.toolName}`,
            isWaitingApproval: true,
            updatedAt: nowSec,
          })
        } else {
          upsertSession(id, {
            subtitle: hasErr ? `工具返回错误 · ${toolName}` : humanToolSubtitle(toolName, true),
            updatedAt: nowSec,
          })
        }
        break
      }
      case 'turn/end': {
        const reasonKind = event.data?.reason?.kind
        if (reasonKind === 'error') {
          const prev = sessionsMap.get(id)
          const alreadyFailedWithDetail = prev?.status === 'failed' && Boolean(
            prev?.errorMessage || (prev?.subtitle && prev.subtitle !== '任务受阻 · 点击查看' && prev.subtitle !== '执行失败'),
          )
          upsertSession(id, {
            status: 'failed',
            subtitle: alreadyFailedWithDetail ? prev.subtitle : '任务受阻 · 点击查看',
            isUnread: true,
            isWaitingApproval: false,
            waitingOnChildren: false,
            updatedAt: nowSec,
          }, prev?.status === 'failed' ? null : 'failed')
        } else if (reasonKind === 'aborted' || reasonKind === 'interrupted') {
          upsertSession(id, {
            status: 'idle',
            subtitle: '已取消',
            isUnread: false,
            isWaitingApproval: false,
            waitingOnChildren: false,
            updatedAt: nowSec,
          })
        } else {
          const activeApproval = findPendingApprovalForSession(id)
          if (activeApproval) {
            upsertSession(id, {
              status: 'waiting',
              subtitle: `等待确认 · ${activeApproval.toolName}`,
              isWaitingApproval: true,
              updatedAt: nowSec,
            })
            break
          }
          const runningChildren = runningChildrenByParent.get(id) || 0
          if (runningChildren > 0) {
            upsertSession(id, {
              status: 'running',
              subtitle: `子任务运行中（${runningChildren} 个）...`,
              isUnread: false,
              isWaitingApproval: false,
              waitingOnChildren: true,
              updatedAt: nowSec,
            }, null, { refreshLiveEventAt: false })
            scheduleSyncSessionsFromController()
          } else {
            const prevStatus = sessionsMap.get(id)?.status
            upsertSession(id, {
              status: 'review',
              subtitle: '任务已完成 · 点击查看',
              isUnread: true,
              isWaitingApproval: false,
              waitingOnChildren: false,
              updatedAt: nowSec,
            }, prevStatus === 'review' ? null : 'review')
          }
        }
        break
      }
      default:
        break
    }
  })

  // Race-safe approval waterfall bridge: BOTH DeepSeek Harness UI and Little Whale-Girl Pet
  // receive the approval prompt simultaneously; whichever the user clicks first wins, AND when
  // the pet wins we abort a private child AbortSignal passed to downstream typertGateway so DSH
  // immediately sends { type: 'cancel', eventId } and unmounts its native `等待审批` card while
  // keeping the tool's original exec.signal un-aborted!
  ctx.on('approval/request', async (request, next) => {
    if (disposed || request?.signal?.aborted) {
      return await next()
    }
    const reqId = String(request?.requestId || `dsh-apr-${randomUUID().slice(0, 8)}`)
    const rawSessionId = String(request?.agent?.id || 'dsh-session')
    const sessionObj = request?.agent?.session || request?.session || null
    const sessionId = resolveRootParentId(rawSessionId, sessionObj, request?.parentSessionId || null)
    const toolName = String(request?.toolName || 'tool')
    const reason = extractLocalizedText(request?.displayReason)
      || extractLocalizedText(request?.reason)
      || `请求执行 ${toolName}`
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

    const canDualRace = canReplaceRequestSignal(request)
    const pendingEntry = {
      req: approvalCard,
      resolve: resolvePetDecision,
      hasDownstream: canDualRace,
      timer: null,
      decidedExternally: false,
      externalDecision: null,
    }
    pendingApprovals.set(reqId, pendingEntry)

    upsertSession(sessionId, {
      status: 'waiting',
      subtitle: `等待确认 · ${toolName}`,
      isWaitingApproval: true,
      isUnread: true,
      updatedAt: Date.now() / 1000,
    }, 'waiting')

    const origSignal = request?.signal
    const onAbort = () => {
      if (pendingApprovals.has(reqId)) {
        resolvePetDecision('cancelled')
        reconcileSessionAfterApproval(reqId, 'cancelled')
      }
    }
    if (origSignal?.aborted) {
      onAbort()
    } else {
      origSignal?.addEventListener?.('abort', onAbort, { once: true })
      if (origSignal?.aborted) {
        onAbort()
      }
    }

    let resolvedOutcome = null
    let forwardOrigAbort = null

    const runPetOnlyFallback = async () => {
      pendingEntry.hasDownstream = false
      const outcome = await petDecisionPromise
      if (outcome === PET_DISPOSED) {
        resolvedOutcome = await next()
        return resolvedOutcome
      }
      resolvedOutcome = outcome
      return outcome
    }

    try {
      if (!canDualRace) {
        // Frozen/non-writable request: cannot attach cancellable child signal, so avoid spawning
        // an uncancellable zombie card in DSH UI; delegate to next() only if plugin disposes.
        return await runPetOnlyFallback()
      }

      const signalDescInfo = findSignalDescriptor(request)
      const hadOwnSignal = Boolean(signalDescInfo?.isOwn)
      const hasSetterSignal = Boolean(signalDescInfo && typeof signalDescInfo.desc?.set === 'function')
      const downstreamAc = new AbortController()
      forwardOrigAbort = () => {
        if (!downstreamAc.signal.aborted) {
          downstreamAc.abort(origSignal?.reason)
        }
      }
      if (origSignal?.aborted) {
        forwardOrigAbort()
      } else {
        origSignal?.addEventListener?.('abort', forwardOrigAbort, { once: true })
        if (origSignal?.aborted) {
          forwardOrigAbort()
        }
      }

      let signalRestored = false
      const restoreRequestSignal = () => {
        if (signalRestored) return
        signalRestored = true
        origSignal?.removeEventListener?.('abort', forwardOrigAbort)
        try {
          if (hadOwnSignal || hasSetterSignal) {
            request.signal = origSignal
          } else {
            delete request.signal
          }
        } catch {}
      }

      try {
        request.signal = downstreamAc.signal
      } catch (err) {
        if (err instanceof TypeError) {
          origSignal?.removeEventListener?.('abort', forwardOrigAbort)
          forwardOrigAbort = null
          return await runPetOnlyFallback()
        }
        throw err
      }

      const nextPromise = Promise.resolve().then(() => next())
      // Keep downstreamAc.signal attached until nextPromise settles so even ultra-fast pet clicks
      // deliver an already-aborted signal when dsh-api-gateway pops RemoteEventQueue asynchronously!
      nextPromise.then(
        () => { restoreRequestSignal() },
        () => { restoreRequestSignal() },
      ).catch(() => {})

      const winner = await Promise.race([
        petDecisionPromise.then((value) => ({ source: 'pet', value })),
        nextPromise.then(
          (value) => ({ source: 'next', value }),
          (error) => ({ source: 'next-error', error }),
        ),
      ])

      if (winner.source === 'pet') {
        if (winner.value === PET_DISPOSED) {
          resolvedOutcome = await nextPromise
          return resolvedOutcome
        }
        if (!downstreamAc.signal.aborted) {
          downstreamAc.abort(new Error('dsh-whale-pet: approval resolved in desktop pet'))
        }
        origSignal?.removeEventListener?.('abort', forwardOrigAbort)
        resolvedOutcome = winner.value
        return resolvedOutcome
      }

      if (winner.source === 'next') {
        if (winner.value === undefined || winner.value === null) {
          if (pendingEntry.decidedExternally) {
            resolvedOutcome = pendingEntry.externalDecision
            return resolvedOutcome
          }
          pendingEntry.hasDownstream = false
          if (origSignal?.aborted) {
            resolvedOutcome = 'cancelled'
            return resolvedOutcome
          }
          const fallbackOutcome = await petDecisionPromise
          if (fallbackOutcome === PET_DISPOSED) {
            resolvedOutcome = winner.value
            return resolvedOutcome
          }
          resolvedOutcome = fallbackOutcome
          return resolvedOutcome
        }
        resolvedOutcome = winner.value
        return resolvedOutcome
      }

      if (pendingEntry.decidedExternally) {
        resolvedOutcome = pendingEntry.externalDecision
        return resolvedOutcome
      }
      if (origSignal?.aborted) {
        resolvedOutcome = 'cancelled'
        return resolvedOutcome
      }
      pendingEntry.hasDownstream = false
      const fallbackOutcome = await petDecisionPromise
      if (fallbackOutcome === PET_DISPOSED) {
        throw winner.error
      }
      resolvedOutcome = fallbackOutcome
      return resolvedOutcome
    } finally {
      origSignal?.removeEventListener?.('abort', onAbort)
      if (forwardOrigAbort) {
        origSignal?.removeEventListener?.('abort', forwardOrigAbort)
      }
      reconcileSessionAfterApproval(reqId, resolvedOutcome)
    }
  }, { prepend: true })

  // MARK: - Reversible Lifecycle Effect (HTTP Bridge + Native WhalePet Process)

  ctx.effect(() => {
    const server = http.createServer((req, res) => {
      req.on('error', () => {})
      const sendJSON = (status, obj, extraHeaders = {}) => {
        if (res.headersSent || res.writableEnded || res.destroyed) return
        try {
          const body = Buffer.from(JSON.stringify(obj), 'utf8')
          res.writeHead(status, {
            'Content-Type': 'application/json; charset=utf-8',
            'Content-Length': body.length,
            ...extraHeaders,
          })
          res.end(body)
        } catch {
          try { res.destroy() } catch {}
        }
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
          bridgePort,
          petPushPort,
          petStatus: getSanitizedPetStatus(),
        })
        return
      }

      // Require 256-bit shared token for all state reads and mutating endpoints (/api/quick-chat, /api/approval, /api/focus)!
      const providedToken = req.headers['x-whale-token']
      if (typeof providedToken !== 'string' || !safeTokenEqual(providedToken, bridgeToken)) {
        sendJSON(401, { ok: false, error: 'Missing or invalid X-Whale-Token' })
        return
      }

      if (req.method === 'GET' && urlObj.pathname === '/api/state') {
        pushBackoffUntil = 0
        if (Date.now() - lastSyncAt > 30000) {
          void syncSessionsFromController()
            .finally(() => {
              sendJSON(200, snapshotPayload(null))
            })
            .catch((err) => {
              sendJSON(500, { ok: false, error: err instanceof Error ? err.message : String(err) })
            })
        } else {
          sendJSON(200, snapshotPayload(null))
        }
        return
      }

      if (req.method === 'POST') {
        if (!ALLOWED_POST_PATHS.has(urlObj.pathname)) {
          sendJSON(404, { ok: false, error: 'Not Found' })
          return
        }
        const MAX_POST_BYTES = 262_144
        const chunks = []
        let totalBytes = 0
        let aborted = false
        req.on('data', (c) => {
          if (aborted) return
          totalBytes += c.length
          if (totalBytes > MAX_POST_BYTES) {
            aborted = true
            req.pause?.()
            res.once('finish', () => {
              try { req.socket?.destroy() } catch {}
            })
            sendJSON(413, { ok: false, error: 'Payload Too Large' }, { Connection: 'close' })
            return
          }
          chunks.push(c)
        })
        req.on('end', () => {
          if (aborted) return
          try {
            let body = {}
            try {
              const raw = Buffer.concat(chunks).toString('utf8').trim()
              if (raw) {
                const parsed = JSON.parse(raw)
                if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                  sendJSON(400, { ok: false, error: 'Invalid JSON body' })
                  return
                }
                body = parsed
              }
            } catch {
              sendJSON(400, { ok: false, error: 'Invalid JSON body' })
              return
            }

            if (urlObj.pathname === '/api/quick-chat') {
              void handleQuickChat(body)
                .then((result) => {
                  sendJSON(result.ok ? 200 : 400, result)
                })
                .catch((err) => {
                  sendJSON(500, { ok: false, error: err instanceof Error ? err.message : String(err) })
                })
              return
            }

            if (urlObj.pathname === '/api/approval') {
              const result = handleApprovalResolution(body)
              const status = result.ok ? 200 : (result.statusCode || 400)
              const { statusCode: _sc, ...publicBody } = result
              sendJSON(status, publicBody)
              return
            }

            if (urlObj.pathname === '/api/focus') {
              const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : ''
              let delivered = 0
              if (sessionId) {
                if (sessionsMap.has(sessionId)) {
                  const cur = sessionsMap.get(sessionId)
                  const patch = { isUnread: false }
                  if (cur.status === 'review') {
                    patch.status = 'idle'
                    patch.subtitle = '点击在 DeepSeek Harness 打开'
                  }
                  sessionsMap.set(sessionId, { ...cur, ...patch })
                  schedulePush(null)
                }
                delivered = broadcastClientEvent({ type: 'open-session', sessionId })
                if (delivered === 0) {
                  lastPendingFocus = { sessionId, at: Date.now() }
                } else {
                  lastPendingFocus = null
                }
              }
              if (body?.skipOpen !== true) {
                openDshSchemeSafely(runtimePlatform, () => disposed)
              }
              sendJSON(200, { ok: true, delivered })
              return
            }

            sendJSON(404, { ok: false, error: 'Not Found' })
          } catch (err) {
            sendJSON(500, { ok: false, error: err instanceof Error ? err.message : String(err) })
          }
        })
        return
      }

      sendJSON(404, { ok: false, error: 'Not Found' })
    })

    server.headersTimeout = 5000
    server.requestTimeout = 15000
    server.keepAliveTimeout = 5000

    let bridgePortFallbackTried = false

    server.on('error', (err) => {
      if (!disposed && !bridgePortFallbackTried && (err?.code === 'EACCES' || err?.code === 'EADDRINUSE')) {
        bridgePortFallbackTried = true
        logHost('warn', 'bridge.fallback', `bridge port ${bridgePort} unavailable (${err.code}); retrying ephemeral loopback port 0`)
        try {
          server.listen(0, '127.0.0.1')
          return
        } catch (retryErr) {
          logHost('error', 'bridge.error', `ephemeral bridge fallback listen threw: ${retryErr?.message || retryErr}`)
        }
      }
      logHost('error', 'bridge.error', `local bridge port ${bridgePort} error (${err?.code || 'unknown'}): ${err?.message || err}`)
      if (!disposed) {
        updatePetStatus({
          phase: 'error',
          title: '小鲸娘本地桥接启动失败',
          message: `无法监听本地回环端口（${err?.code || err?.message || 'error'}），请查看日志`,
          canRetry: false,
        })
      }
    })

    server.on('listening', () => {
      if (disposed) {
        try {
          server.close()
          server.closeAllConnections?.()
        } catch {}
        return
      }
      const addr = server.address()
      if (addr && typeof addr === 'object' && typeof addr.port === 'number' && addr.port > 0) {
        bridgePort = addr.port
      }
      bridgeReady = true
      if (bridgePortFallbackTried) {
        logHost('info', 'bridge.fallback', `bound fallback bridge port ${bridgePort} (requested ${initialBridgePort})`)
      }
      logHost('info', 'bridge.listening', `bridge listening on http://127.0.0.1:${bridgePort}`)
      void syncSessionsFromController()

      if (!syncTimer) {
        syncTimer = setInterval(() => {
          const hasActive = Array.from(sessionsMap.values()).some((s) => s.status === 'running' || s.status === 'waiting')
          if (!hasActive && Date.now() - lastSyncAt < 180000) return
          void syncSessionsFromController()
        }, 30000)
        syncTimer.unref?.()
      }

      // Launch native macOS WhalePet overlay or verified Windows 10/11 Tauri desktop pet!
      if (autoLaunchNative) {
        triggerDesktopPetLaunch('startup')
      }
    })

    server.listen(bridgePort, '127.0.0.1')

    // Reversible teardown: cleanly stops bridge & closes native Little Whale-Girl pet!
    return () => {
      disposed = true
      bridgeReady = false
      syncResyncNeeded = false
      lastPendingFocus = null
      logHost('info', 'dispose', `stopping bridgePort=${bridgePort} pushPort=${petPushPort}`)
      if (autoRetryTimer) {
        clearTimeout(autoRetryTimer)
        autoRetryTimer = null
      }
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
        if (entry?.timer) {
          clearTimeout(entry.timer)
          entry.timer = null
        }
        try { entry.resolve(PET_DISPOSED) } catch {}
      }
      pendingApprovals.clear()
      parentByChildId.clear()
      runningChildrenByParent.clear()
      try {
        server.close()
        server.closeAllConnections?.()
      } catch {}
      if (petChild && petChild.exitCode === null && petChild.signalCode === null && !petChild.killed) {
        const child = petChild
        petChild = null
        try { child.stderr?.destroy?.() } catch {}
        previousPetExitPromise = new Promise((resolveExit) => {
          let done = false
          const finish = () => {
            if (done) return
            done = true
            clearTimeout(capTimer)
            child.removeListener?.('exit', finish)
            child.removeListener?.('error', finish)
            resolveExit()
          }
          const capTimer = setTimeout(finish, 600)
          capTimer.unref?.()
          child.once?.('exit', finish)
          child.once?.('error', finish)
        })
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
      } else {
        petChild = null
      }
    }
  }, 'dsh-whale-pet: native overlay bridge & supervisor')
}

export default { name, inject, apply }
