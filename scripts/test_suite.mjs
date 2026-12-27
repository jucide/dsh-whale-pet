#!/usr/bin/env node
/**
 * End-to-end verification suite for DeepSeek Harness Little Whale-Girl Plugin (dsh-whale-pet).
 * Tests:
 *  1. Bundle manifest (package.json, cordis.patch.yml, assets/logo.svg, V3 whale-girl spritesheets)
 *  2. Native macOS WhalePet.app bundle integrity & Info.plist
 *  3. Cordis Host plugin mount (apply), live session/event + agent/status sync, subagent filtering,
 *     Quick Chat creation, race-safe approval/request resolution, and reversible teardown (ctx.effect)!
 */

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { accessSync, chmodSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import plugin, { checkPlatformSupport, openDshSchemeSafely } from '../lib/index.js'

function getFreePort() {
  return new Promise((resolvePort, rejectPort) => {
    const srv = net.createServer()
    srv.unref()
    srv.once('error', rejectPort)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = addr.port
      srv.close((err) => (err ? rejectPort(err) : resolvePort(port)))
    })
  })
}

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '..')
const APP = join(ROOT, 'native', 'dist', 'WhalePet.app')

let passed = 0
let failed = 0

function check(name, cond, detail = '') {
  if (cond) {
    passed++
    console.log(`  [PASS] ${name}${detail ? ` (${detail})` : ''}`)
  } else {
    failed++
    console.error(`  [FAIL] ${name}${detail ? ` (${detail})` : ''}`)
  }
}

function readPngDims(path) {
  const buf = readFileSync(path)
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a')
  return {
    w: buf.readUInt32BE(16),
    h: buf.readUInt32BE(20),
    bd: buf[24],
    ct: buf[25],
  }
}

function httpJson(port, method, path, body = null, extraHeaders = {}) {
  return new Promise((resolveReq, reject) => {
    const raw = body ? Buffer.from(JSON.stringify(body), 'utf8') : null
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        headers: {
          ...(raw ? { 'Content-Type': 'application/json', 'Content-Length': raw.length } : {}),
          ...extraHeaders,
        },
        timeout: 4000,
      },
      (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          resolveReq({ status: res.statusCode, json: JSON.parse(text) })
        })
      },
    )
    req.on('error', reject)
    if (raw) req.write(raw)
    req.end()
  })
}

console.log('== 1. DeepSeek Harness Bundle Manifest & Moe Whale-Girl Assets ==')
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))
check('package.json declares dsh.bundle.patch', pkg?.dsh?.bundle?.patch === './cordis.patch.yml')
check('package.json declares dsh.client & ./client export', pkg?.exports?.['./client'] === './lib/client.js' && pkg?.dsh?.client?.platform === 'web')
check('lib/client.js exists & calls uiWorkspace.openSession', existsSync(join(ROOT, 'lib', 'client.js')) && readFileSync(join(ROOT, 'lib', 'client.js'), 'utf8').includes('openSession'))
check('package.json declares icon assets/logo.svg', pkg?.icon === 'assets/logo.svg')
check('package.json supports darwin/win32 (no linux) & arm64/x64 at v1.1.1',
  pkg?.version === '1.1.1' &&
  Array.isArray(pkg?.os) && pkg.os.length === 2 &&
  pkg.os.includes('darwin') && pkg.os.includes('win32') && !pkg.os.includes('linux') &&
  Array.isArray(pkg?.cpu) && pkg.cpu.includes('arm64') && pkg.cpu.includes('x64') &&
  Array.isArray(pkg?.keywords) && !pkg.keywords.includes('linux'))
check('lib/runtime-downloader.js and lib/release-checksums.json exist',
  existsSync(join(ROOT, 'lib', 'runtime-downloader.js')) && existsSync(join(ROOT, 'lib', 'release-checksums.json')))
check('lib/index.js rejects Intel Mac (darwin/x64) early with clear Chinese notice',
  checkPlatformSupport('darwin', 'x64').supported === false &&
  checkPlatformSupport('darwin', 'x64').message.includes('Apple Silicon'))
check('lib/index.js rejects Linux (linux/x64) as unsupported-platform',
  checkPlatformSupport('linux', 'x64').supported === false &&
  checkPlatformSupport('linux', 'x64').kind === 'unsupported-platform' &&
  checkPlatformSupport('linux', 'x64').message.includes('linux/x64'))
{
  const intelWarnings = []
  let intelEffects = 0
  plugin.apply({ logger: { warn: (m) => intelWarnings.push(m) }, on() {}, inject() {}, effect() { intelEffects++ } }, { _platform: 'darwin', _arch: 'x64' })
  check('apply() exits early on darwin/x64 without starting bridge or GUI', intelEffects === 0 && intelWarnings.length === 1)

  const linuxWarnings = []
  let linuxEffects = 0
  plugin.apply({ logger: { warn: (m) => linuxWarnings.push(m) }, on() {}, inject() {}, effect() { linuxEffects++ } }, { _platform: 'linux', _arch: 'x64' })
  check('apply() exits early on linux/x64 without starting bridge or GUI', linuxEffects === 0 && linuxWarnings.length === 1)
}
check('cordis.patch.yml exists', existsSync(join(ROOT, 'cordis.patch.yml')))
check('assets/logo.svg exists', existsSync(join(ROOT, 'assets', 'logo.svg')))
check('assets/pets-preview.png exists', existsSync(join(ROOT, 'assets', 'pets-preview.png')))

console.log('\n== 2. Native macOS WhalePet.app Bundle Integrity ==')
check('WhalePet.app exists', existsSync(APP))
const exe = join(APP, 'Contents', 'MacOS', 'WhalePet')
let isExec = false
try { accessSync(exe, constants.X_OK); isExec = true } catch {}
check('WhalePet binary is executable', isExec, isExec ? `${(statSync(exe).size / 1048576).toFixed(2)} MB` : '')
const icns = join(APP, 'Contents', 'Resources', 'AppIcon.icns')
check('AppIcon.icns exists & non-empty', existsSync(icns) && statSync(icns).size > 10_000)
const plistText = readFileSync(join(APP, 'Contents', 'Info.plist'), 'utf8')
check('Bundle ID is com.deepseek.dsh.whalepet', plistText.includes('com.deepseek.dsh.whalepet'))
check('LSUIElement enabled', plistText.includes('<key>LSUIElement</key>'))
check('Info.plist CFBundleShortVersionString matches package.json version',
  plistText.includes(`<key>CFBundleShortVersionString</key>\n  <string>${pkg.version}</string>`) ||
  new RegExp(`<key>CFBundleShortVersionString</key>\\s*<string>${pkg.version.replace(/\./g, '\\.')}</string>`).test(plistText),
  `v${pkg.version}`)

for (const skin of ['whale-chan', 'sakura-whale', 'starlight-whale', 'snow-beluga']) {
  const sp = join(APP, 'Contents', 'Resources', 'Sprites', `${skin}-spritesheet-v3.png`)
  const d = readPngDims(sp)
  check(`V3 spritesheet ${skin}`, d.w === 1536 && d.h === 3536 && d.bd === 8 && d.ct === 6, `${d.w}x${d.h} RGBA`)
}

console.log('\n== 3. Cordis Plugin Bridge, Subagent Filtering, Quick Chat & Approval Flow ==')
const TEST_BRIDGE_PORT = await getFreePort()
const TEST_AUTH_TOKEN = 'test-whale-secret-token-256bit-0123456789abcdef0123456789abcdef'
const AUTH_HDR = { 'X-Whale-Token': TEST_AUTH_TOKEN }

// Mock push receiver (stands in for native Swift WhalePet push port)
const pushedSnapshots = []
const mockPetServer = http.createServer((req, res) => {
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    try { pushedSnapshots.push(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch {}
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end('{"ok":true}')
  })
})
await new Promise((r) => mockPetServer.listen(0, '127.0.0.1', r))
const TEST_PUSH_PORT = mockPetServer.address().port

// Mock Cordis Context mirroring DeepSeek Harness 0.3.x / 0.4.x runtime
const listeners = new Map()
const listenerOptions = new Map()
const disposers = []
const createdPrompts = []
const mockSessions = [
  {
    sessionId: 'sess-main-1',
    updatedAt: Date.now() - 5000,
    running: false,
    blank: false,
    cwd: '/tmp/my-app',
    projections: { values: { sessionTitle: { title: '重构核心引擎' } } },
  },
  {
    sessionId: 'sess-subagent-1',
    parentSessionId: 'sess-main-1',
    origin: 'subagent',
    updatedAt: Date.now() - 1000,
    running: true,
    blank: false,
  },
  {
    sessionId: 'sess-win-1',
    updatedAt: Date.now() - 8000,
    running: false,
    blank: false,
    cwd: 'C:\\Users\\alice\\demo-repo',
    projections: { values: { sessionTitle: { title: 'Windows 工作区测试' } } },
  },
]

const mockSessionController = {
  async list(signal) {
    signal?.throwIfAborted?.()
    return mockSessions
  },
  async create() { return { sessionId: 'sess-quick-99' } },
  async prompt(req, source) {
    assert.equal(source?.kind, 'user')
    createdPrompts.push(req)
    return { accepted: true }
  },
}

const registeredRoutes = []
const sseWrites = []
const mockWebServer = {
  register(route) {
    registeredRoutes.push(route)
    return () => {
      const idx = registeredRoutes.indexOf(route)
      if (idx >= 0) registeredRoutes.splice(idx, 1)
    }
  },
}

const mockCtx = {
  logger: { info() {}, warn() {}, error() {} },
  get(name) {
    if (name === 'sessionController') return mockSessionController
    if (name === 'webServer') return mockWebServer
    return undefined
  },
  inject(deps, cb) {
    if (Array.isArray(deps) && deps.includes('sessionController')) {
      cb({
        sessionController: mockSessionController,
        effect(fn) {
          const d = fn()
          if (typeof d === 'function') disposers.push(d)
        },
      })
    }
    if (Array.isArray(deps) && deps.includes('webServer')) {
      cb({
        webServer: mockWebServer,
        effect(fn) {
          const d = fn()
          if (typeof d === 'function') disposers.push(d)
        },
      })
    }
  },
  on(event, fn, opts = {}) {
    if (!listeners.has(event)) listeners.set(event, [])
    listeners.get(event).push(fn)
    listenerOptions.set(event, opts)
    return () => {
      const arr = listeners.get(event) || []
      const idx = arr.indexOf(fn)
      if (idx >= 0) arr.splice(idx, 1)
    }
  },
  effect(fn) {
    const dispose = fn()
    if (typeof dispose === 'function') disposers.push(dispose)
  },
}

check('Cordis 4.2 top-level inject is empty array (no nonexistent service key)', Array.isArray(plugin.inject) && plugin.inject.length === 0)

const emitEvent = (ev, ...args) => {
  for (const fn of listeners.get(ev) || []) fn(...args)
}

const TEST_HOST_PLATFORM = process.platform === 'darwin' && process.arch === 'arm64' ? 'darwin' : 'win32'
const TEST_HOST_ARCH = process.platform === 'darwin' && process.arch === 'arm64' ? 'arm64' : 'x64'

plugin.apply(mockCtx, {
  _platform: TEST_HOST_PLATFORM,
  _arch: TEST_HOST_ARCH,
  port: TEST_BRIDGE_PORT,
  petPushPort: TEST_PUSH_PORT,
  authToken: TEST_AUTH_TOKEN,
  autoLaunchNative: false,
})
await new Promise((r) => setTimeout(r, 120))

const health = await httpJson(TEST_BRIDGE_PORT, 'GET', '/api/health')
check('Plugin /api/health responds 200 OK', health.status === 200 && health.json.ok === true && health.json.plugin === 'dsh-whale-pet')

// Security checks: block unauthenticated requests, browser Origin CSRF/RCE, DNS rebinding, and >256KB DoS!
const unauthQc = await httpJson(TEST_BRIDGE_PORT, 'POST', '/api/quick-chat', { prompt: 'evil' })
check('Rejects unauthenticated POST /api/quick-chat with 401', unauthQc.status === 401)
const csrfQc = await httpJson(TEST_BRIDGE_PORT, 'POST', '/api/quick-chat', { prompt: 'evil' }, { ...AUTH_HDR, Origin: 'https://evil.example' })
check('Blocks browser Origin CSRF/RCE with 403', csrfQc.status === 403)
const rebindQc = await httpJson(TEST_BRIDGE_PORT, 'GET', '/api/state', null, { ...AUTH_HDR, Host: `evil.example:${TEST_BRIDGE_PORT}` })
check('Blocks DNS-rebinding Host header with 403', rebindQc.status === 403)
const badUrl = await httpJson(TEST_BRIDGE_PORT, 'GET', '//foo:bar', null, AUTH_HDR)
check('Rejects malformed URL //foo:bar with 400 (no host crash)', badUrl.status === 400)

// Crafted non-primitive JSON payload ({ toString: null }) & >256KB DoS payload
const craftedQc = await httpJson(TEST_BRIDGE_PORT, 'POST', '/api/quick-chat', { prompt: { toString: null }, attachments: [{ toString: null }] }, AUTH_HDR)
check('Handles crafted {toString:null} JSON without host crash', craftedQc.status === 400 && craftedQc.json.ok === false, `status=${craftedQc.status}`)
const hugeQc = await httpJson(TEST_BRIDGE_PORT, 'POST', '/api/quick-chat', { prompt: 'x'.repeat(270 * 1024) }, AUTH_HDR)
check('Rejects >256KB POST /api/quick-chat with 413 Payload Too Large', hugeQc.status === 413, `status=${hugeQc.status}`)

const state1 = await httpJson(TEST_BRIDGE_PORT, 'GET', '/api/state', null, AUTH_HDR)
check('Syncs top-level session with canonical title', state1.json.sessions.some((s) => s.id === 'sess-main-1' && s.title === '重构核心引擎'))
check('Filters out subagent child session automatically', !state1.json.sessions.some((s) => s.id === 'sess-subagent-1'))
const main1 = state1.json.sessions.find((s) => s.id === 'sess-main-1')
check('Keeps parent running when child subagent is running (never premature completion)',
  main1?.status === 'running' && main1?.subtitle?.includes('子任务运行中（1 个）'),
  `${main1?.status} / ${main1?.subtitle}`)
const win1 = state1.json.sessions.find((s) => s.id === 'sess-win-1')
check('Windows backslash cwd extracts workspaceName demo-repo', win1?.workspaceName === 'demo-repo', win1?.workspaceName)

// Emit live session/event turn/start + tool/call + turn/end
emitEvent('session/event', { id: 'sess-main-1', header: { meta: {} } }, { type: 'turn/start', data: {} })
emitEvent('session/event', { id: 'sess-main-1', header: { meta: {} } }, { type: 'tool/call', data: { name: 'bash' } })
await new Promise((r) => setTimeout(r, 90))
const stateRunning = await httpJson(TEST_BRIDGE_PORT, 'GET', '/api/state', null, AUTH_HDR)
const sRun = stateRunning.json.sessions.find((s) => s.id === 'sess-main-1')
check('Live tool/call updates session to running', sRun?.status === 'running' && sRun?.subtitle === '正在运行命令', sRun?.subtitle)

// Test Quick Chat API -> sessionController.create + prompt
const qc = await httpJson(TEST_BRIDGE_PORT, 'POST', '/api/quick-chat', { prompt: '帮我写一个单元测试', attachments: ['/tmp/demo.png'] }, AUTH_HDR)
check('POST /api/quick-chat creates DSH session & enqueues prompt', qc.status === 200 && qc.json.sessionId === 'sess-quick-99' && createdPrompts.length === 1)

// Test race-safe approval/request waterfall resolved directly from Pet!
const approvalListeners = listeners.get('approval/request') || []
check('Registers approval/request waterfall listener with prepend:true', approvalListeners.length === 1 && listenerOptions.get('approval/request')?.prepend === true)
const neverEndingNext = () => new Promise(() => {})
const approvalPromise = approvalListeners[0](
  { requestId: 'apr-test-1', agent: { id: 'sess-main-1' }, toolName: 'bash', displayReason: '运行 git status' },
  neverEndingNext,
)
await new Promise((r) => setTimeout(r, 60))
const stateApr = await httpJson(TEST_BRIDGE_PORT, 'GET', '/api/state', null, AUTH_HDR)
check('Pending approval exposed in /api/state', stateApr.json.pendingApprovals.some((a) => a.id === 'apr-test-1'))
const aprRes = await httpJson(TEST_BRIDGE_PORT, 'POST', '/api/approval', { id: 'apr-test-1', decision: 'allow' }, AUTH_HDR)
const outcome = await approvalPromise
check('Pet approval click resolves Cordis waterfall to allowed-once', aprRes.json.ok === true && outcome === 'allowed-once', outcome)

// Regression 1: Pet winning approval MUST abort downstream DSH gateway signal (so DSH UI unmounts card)
// while keeping the caller's original exec.signal UN-ABORTED (so tool execution succeeds!)
{
  const execAc = new AbortController()
  const reqObj = {
    agent: { id: 'sess-main-1' },
    toolName: 'plugin_manager',
    displayReason: {
      en: 'Allow danger-full-access for plugin_manager',
      zh: '允许本次操作使用 danger-full-access 权限：plugin_manager install_bundle',
    },
    signal: execAc.signal,
  }
  let downstreamSignalSeen = null
  let downstreamCancelled = false
  let downstreamSettled = false
  // Simulate dsh-api-remotes async queue + dsh-api-gateway startRemoteEvent() reading request.signal
  const gatewayNext = () => new Promise((resolve, reject) => {
    setTimeout(() => {
      downstreamSignalSeen = reqObj.signal
      const onCancel = () => {
        downstreamCancelled = true
        downstreamSettled = true
        reject(new Error('typert gateway: Remote event was cancelled'))
      }
      if (downstreamSignalSeen?.aborted) {
        onCancel()
        return
      }
      downstreamSignalSeen?.addEventListener?.('abort', onCancel, { once: true })
    }, 15)
  })

  const racePromise = approvalListeners[0](reqObj, gatewayNext)
  await new Promise((r) => setTimeout(r, 50))
  const st = await httpJson(TEST_BRIDGE_PORT, 'GET', '/api/state', null, AUTH_HDR)
  const card = st.json.pendingApprovals.find((a) => a.toolName === 'plugin_manager')
  check('Localized displayReason object extracts Chinese text (never [object Object])',
    Boolean(card) && card.detail.includes('danger-full-access') && !card.detail.includes('[object Object]'),
    card?.detail)

  // Invalid decision must be rejected with 400 instead of silently denying the real approval!
  const badDec = await httpJson(TEST_BRIDGE_PORT, 'POST', '/api/approval', { id: card?.id, decision: 'invalid-choice' }, AUTH_HDR)
  check('Invalid approval decision returns 400 without silently rejecting pending request',
    badDec.status === 400 && badDec.json.ok === false,
    `status=${badDec.status}, body=${JSON.stringify(badDec.json)}`)

  const allowRes = await httpJson(TEST_BRIDGE_PORT, 'POST', '/api/approval', { id: card?.id, decision: 'allow' }, AUTH_HDR)
  const raceOutcome = await racePromise
  await new Promise((r) => setTimeout(r, 40))

  check('Pet allow click cancels downstream DSH gateway signal while keeping exec.signal un-aborted',
    allowRes.json.ok === true
      && raceOutcome === 'allowed-once'
      && downstreamSignalSeen instanceof AbortSignal
      && downstreamCancelled === true
      && downstreamSettled === true
      && execAc.signal.aborted === false,
    `outcome=${raceOutcome}, cancelled=${downstreamCancelled}, execAborted=${execAc.signal.aborted}`)

  check('Restores original request.signal after downstream gateway settles',
    reqObj.signal === execAc.signal,
    `restored=${reqObj.signal === execAc.signal}`)
}

// Regression 2: Ultra-fast pet resolution BEFORE dsh-api-gateway pops its async queue still delivers aborted signal
{
  const execAc = new AbortController()
  const reqObj = {
    agent: { id: 'sess-main-1' },
    toolName: 'bash',
    reason: '快速点击测试',
    signal: execAc.signal,
  }
  let sawAlreadyAbortedAtQueuePop = false
  const slowQueueGatewayNext = () => new Promise((resolve, reject) => {
    setTimeout(() => {
      sawAlreadyAbortedAtQueuePop = Boolean(reqObj.signal?.aborted)
      reject(new Error('cancelled before delivery'))
    }, 90)
  })
  const fastPromise = approvalListeners[0](reqObj, slowQueueGatewayNext)
  await new Promise((r) => setTimeout(r, 15))
  const stFast = await httpJson(TEST_BRIDGE_PORT, 'GET', '/api/state', null, AUTH_HDR)
  const fastCard = stFast.json.pendingApprovals.find((a) => a.detail === '快速点击测试')
  await httpJson(TEST_BRIDGE_PORT, 'POST', '/api/approval', { id: fastCard?.id, decision: 'deny' }, AUTH_HDR)
  const fastOutcome = await fastPromise
  await new Promise((r) => setTimeout(r, 110))
  check('Fast pet decision before gateway queue pop still surfaces aborted downstream signal',
    fastOutcome === 'rejected' && sawAlreadyAbortedAtQueuePop === true && execAc.signal.aborted === false && reqObj.signal === execAc.signal,
    `outcome=${fastOutcome}, abortedAtPop=${sawAlreadyAbortedAtQueuePop}, restored=${reqObj.signal === execAc.signal}`)
}

// Regression 3: When DSH native UI answers first (next() resolves), pet clears card cleanly without aborting downstream
{
  const execAc = new AbortController()
  const reqObj = {
    agent: { id: 'sess-main-1' },
    toolName: 'edit_file',
    reason: 'DSH 主窗口优先批准',
    signal: execAc.signal,
  }
  let downstreamWasAborted = false
  const dshUiWinsNext = () => new Promise((resolve) => {
    const sig = reqObj.signal
    sig?.addEventListener?.('abort', () => { downstreamWasAborted = true }, { once: true })
    setTimeout(() => resolve('allowed-once'), 35)
  })
  const uiWinOutcome = await approvalListeners[0](reqObj, dshUiWinsNext)
  await new Promise((r) => setTimeout(r, 30))
  const stAfterUi = await httpJson(TEST_BRIDGE_PORT, 'GET', '/api/state', null, AUTH_HDR)
  check('DSH UI answering first resolves waterfall and clears pet card without spurious downstream abort',
    uiWinOutcome === 'allowed-once'
      && downstreamWasAborted === false
      && !stAfterUi.json.pendingApprovals.some((a) => a.detail === 'DSH 主窗口优先批准')
      && reqObj.signal === execAc.signal,
    `outcome=${uiWinOutcome}, aborted=${downstreamWasAborted}`)
}

// Regression 4: Caller exec.signal abort propagates to BOTH pet and downstream DSH gateway
{
  const execAc = new AbortController()
  const reqObj = {
    agent: { id: 'sess-main-1' },
    toolName: 'bash',
    reason: '任务被用户取消',
    signal: execAc.signal,
  }
  let downstreamGotAbort = false
  const waitGatewayNext = () => new Promise((resolve, reject) => {
    reqObj.signal?.addEventListener?.('abort', () => {
      downstreamGotAbort = true
      reject(new Error('aborted'))
    }, { once: true })
  })
  const abortPromise = approvalListeners[0](reqObj, waitGatewayNext)
  await new Promise((r) => setTimeout(r, 25))
  execAc.abort(new Error('user aborted run'))
  const abortOutcome = await abortPromise
  await new Promise((r) => setTimeout(r, 25))
  check('Caller exec.signal abort propagates to both pet and downstream gateway',
    abortOutcome === 'cancelled' && downstreamGotAbort === true,
    `outcome=${abortOutcome}, downstreamAbort=${downstreamGotAbort}`)
}

// Regression 5: Frozen request object (cannot replace signal) degrades safely without TypeError
{
  const frozenReq = Object.freeze({
    agent: { id: 'sess-main-1' },
    toolName: 'bash',
    reason: '冻结请求对象兼容测试',
  })
  let nextCalledForFrozen = false
  const frozenPromise = approvalListeners[0](frozenReq, () => {
    nextCalledForFrozen = true
    return new Promise(() => {})
  })
  await new Promise((r) => setTimeout(r, 30))
  const stFrozen = await httpJson(TEST_BRIDGE_PORT, 'GET', '/api/state', null, AUTH_HDR)
  const frozenCard = stFrozen.json.pendingApprovals.find((a) => a.detail === '冻结请求对象兼容测试')
  const frozenRes = await httpJson(TEST_BRIDGE_PORT, 'POST', '/api/approval', { id: frozenCard?.id, decision: 'allow' }, AUTH_HDR)
  const frozenOutcome = await frozenPromise
  check('Frozen request object resolves via pet cleanly without throwing TypeError or leaking zombie next()',
    frozenRes.json.ok === true && frozenOutcome === 'allowed-once' && nextCalledForFrozen === false,
    `outcome=${frozenOutcome}, nextCalled=${nextCalledForFrozen}`)
}

// Test zero-permission SSE session focus bridge (/dsh-whale-pet/events + POST /api/focus)
const sseRoute = registeredRoutes.find((r) => r.path === '/dsh-whale-pet/events')
check('Registers same-origin SSE route /dsh-whale-pet/events on webServer', Boolean(sseRoute))
if (sseRoute) {
  const fakeReq = { method: 'GET', headers: {}, on() {} }
  const fakeRes = {
    writableEnded: false,
    destroyed: false,
    writeHead() {},
    write(chunk) { sseWrites.push(String(chunk)) },
    end() { this.writableEnded = true },
  }
  sseRoute.handler(fakeReq, fakeRes)
  const focusRes = await httpJson(TEST_BRIDGE_PORT, 'POST', '/api/focus', { sessionId: 'sess-main-1', skipOpen: true }, AUTH_HDR)
  check('POST /api/focus delivers open-session over SSE (zero Accessibility needed)',
    focusRes.status === 200 && focusRes.json.delivered === 1 && sseWrites.some((w) => w.includes('"open-session"') && w.includes('sess-main-1')))

  // Cross-origin or missing-Host Origin SSE request must be rejected with 403
  let badOriginStatus = 0
  sseRoute.handler(
    { method: 'GET', headers: { origin: 'https://evil.example', host: '127.0.0.1:47829' }, on() {} },
    { writableEnded: false, destroyed: false, writeHead(code) { badOriginStatus = code }, write() {}, end() { this.writableEnded = true } },
  )
  let missingHostOriginStatus = 0
  sseRoute.handler(
    { method: 'GET', headers: { origin: 'http://127.0.0.1:47829' }, on() {} },
    { writableEnded: false, destroyed: false, writeHead(code) { missingHostOriginStatus = code }, write() {}, end() { this.writableEnded = true } },
  )
  check('SSE route blocks cross-origin and missing-Host Origin requests with 403',
    badOriginStatus === 403 && missingHostOriginStatus === 403,
    `cross=${badOriginStatus}, missingHost=${missingHostOriginStatus}`)

  // SSE client cap (16 max) rejects excess connections with 503
  const extraClients = []
  const closeHandlers = []
  for (let i = 0; i < 15; i++) {
    const cReq = { method: 'GET', headers: {}, on(ev, fn) { if (ev === 'close') closeHandlers.push(fn) } }
    const cRes = { writableEnded: false, destroyed: false, writeHead() {}, write() {}, end() { this.writableEnded = true } }
    sseRoute.handler(cReq, cRes)
    extraClients.push(cRes)
  }
  let capStatus = 0
  sseRoute.handler(
    { method: 'GET', headers: {}, on() {} },
    { writableEnded: false, destroyed: false, writeHead(code) { capStatus = code }, write() {}, end() { this.writableEnded = true } },
  )
  for (const fn of closeHandlers) fn()
  check('SSE route enforces 16-client cap and rejects 17th with 503', capStatus === 503, `status=${capStatus}`)
}

// Verify push delivery occurred
check('Real-time state pushes delivered to native pet receiver', pushedSnapshots.length >= 2, `pushes=${pushedSnapshots.length}`)

// Test reversible ctx.effect cleanup
for (const d of disposers) d()
await new Promise((r) => setTimeout(r, 80))
let closedCleanly = false
try {
  await httpJson(TEST_BRIDGE_PORT, 'GET', '/api/health')
} catch {
  closedCleanly = true
}
check('Reversible ctx.effect teardown closes bridge cleanly', closedCleanly)

// Test server.listen teardown race: dispose immediately after apply() before listen callback fires
{
  const racePort = await getFreePort()
  const racePushPort = await getFreePort()
  const raceDisposers = []
  const raceLogs = []
  const raceCtx = {
    logger: {
      info(m) { raceLogs.push(String(m)) },
      warn() {},
      error() {},
    },
    on() {},
    inject() {},
    effect(fn) {
      const d = fn()
      if (typeof d === 'function') raceDisposers.push(d)
    },
  }
  plugin.apply(raceCtx, {
    _platform: TEST_HOST_PLATFORM,
    _arch: TEST_HOST_ARCH,
    port: racePort,
    petPushPort: racePushPort,
    authToken: TEST_AUTH_TOKEN,
    autoLaunchNative: true,
  })
  for (const d of raceDisposers) d()
  await new Promise((r) => setTimeout(r, 120))
  let raceClosed = false
  try {
    await httpJson(racePort, 'GET', '/api/health')
  } catch {
    raceClosed = true
  }
  check('Immediate teardown after apply() races safely with server.listen',
    raceClosed && !raceLogs.some((m) => m.includes('bridge listening')))
}

// Test win32 graceful POST /shutdown (with valid X-Whale-Token) and 400ms SIGTERM fallback
// (Uses a POSIX #!/bin/sh mock child; on real win32 runners, Rust cargo test covers /shutdown directly.)
if (process.platform !== 'win32') {
  const runWin32TeardownCase = async (ignoreShutdown) => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'dsh-shutdown-test-'))
    const readyFile = join(tmpDir, 'ready.txt')
    const outcomeFile = join(tmpDir, 'outcome.txt')
    const childJsPath = join(tmpDir, 'mock-pet.mjs')
    const mockChildJs = `
import http from 'node:http';
import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const pushIdx = args.indexOf('--push-port');
const pushPort = Number(args[pushIdx + 1]);
const token = process.env.DSH_WHALE_PET_TOKEN || '';
const ignoreShutdown = ${JSON.stringify(ignoreShutdown)};
const srv = http.createServer((req, res) => {
  if (req.method === 'POST' && req.url === '/shutdown') {
    if (ignoreShutdown) {
      res.writeHead(500);
      res.end('ignored');
      return;
    }
    const hdr = req.headers['x-whale-token'] || '';
    writeFileSync(${JSON.stringify(outcomeFile)}, hdr === token ? 'shutdown-ok' : 'shutdown-bad-token');
    res.writeHead(200);
    res.end('ok');
    srv.close(() => process.exit(0));
    return;
  }
  res.writeHead(200);
  res.end('ok');
});
process.on('SIGTERM', () => {
  writeFileSync(${JSON.stringify(outcomeFile)}, 'sigterm-ok');
  try { srv.close(); } catch {}
  process.exit(0);
});
srv.listen(pushPort, '127.0.0.1', () => {
  writeFileSync(${JSON.stringify(readyFile)}, 'ready');
});
`
    writeFileSync(childJsPath, mockChildJs)
    const testVer = '0.0.0-test'
    const mockExe = Buffer.from(`#!/bin/sh\nexec "${process.execPath}" "${childJsPath}" "$@"\n`)
    const mockHash = createHash('sha256').update(mockExe).digest('hex')
    const cacheRoot = join(tmpDir, 'cache')
    const versionDir = join(cacheRoot, `v${testVer}`)
    mkdirSync(versionDir, { recursive: true })
    const cachedExePath = join(versionDir, 'whale-pet-win32-x64.exe')
    writeFileSync(cachedExePath, mockExe)
    // win32 downloader intentionally skips chmod(0o755); pre-seed +x cached binary so POSIX mock runs cleanly
    chmodSync(cachedExePath, 0o755)
    const assetServer = http.createServer((req, res) => {
      if (req.url === `/v${testVer}/SHA256SUMS.txt`) {
        res.writeHead(200)
        res.end(`${mockHash}  whale-pet-win32-x64.exe\n`)
        return
      }
      if (req.url === `/v${testVer}/whale-pet-win32-x64.exe`) {
        res.writeHead(200, { 'Content-Length': mockExe.length })
        res.end(mockExe)
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise((r) => assetServer.listen(0, '127.0.0.1', r))
    const assetPort = assetServer.address().port
    const bridgePort = await getFreePort()
    const pushPort = await getFreePort()
    const savedEnv = {
      DSH_WHALE_PET_RELEASE_BASE_URL: process.env.DSH_WHALE_PET_RELEASE_BASE_URL,
      DSH_WHALE_PET_ALLOW_HTTP_LOOPBACK: process.env.DSH_WHALE_PET_ALLOW_HTTP_LOOPBACK,
      DSH_WHALE_PET_TRUST_MIRROR_CHECKSUMS: process.env.DSH_WHALE_PET_TRUST_MIRROR_CHECKSUMS,
      HTTP_PROXY: process.env.HTTP_PROXY,
      HTTPS_PROXY: process.env.HTTPS_PROXY,
      http_proxy: process.env.http_proxy,
      https_proxy: process.env.https_proxy,
    }
    process.env.DSH_WHALE_PET_RELEASE_BASE_URL = `http://127.0.0.1:${assetPort}`
    process.env.DSH_WHALE_PET_ALLOW_HTTP_LOOPBACK = '1'
    process.env.DSH_WHALE_PET_TRUST_MIRROR_CHECKSUMS = '1'
    delete process.env.HTTP_PROXY
    delete process.env.HTTPS_PROXY
    delete process.env.http_proxy
    delete process.env.https_proxy
    const localDisposers = []
    try {
      const fakeCtx = {
        logger: { info() {}, warn() {}, error() {} },
        on() {},
        inject() {},
        effect(fn) {
          const d = fn()
          if (typeof d === 'function') localDisposers.push(d)
        },
      }
      plugin.apply(fakeCtx, {
        _platform: 'win32',
        _arch: 'x64',
        _version: testVer,
        port: bridgePort,
        petPushPort: pushPort,
        authToken: TEST_AUTH_TOKEN,
        cacheRoot,
        autoLaunchNative: true,
      })
      const readyDeadline = Date.now() + 5000
      while (!existsSync(readyFile) && Date.now() < readyDeadline) {
        await new Promise((r) => setTimeout(r, 25))
      }
      assert.equal(existsSync(readyFile), true, 'Mock pet child failed to become ready')
      const t0 = Date.now()
      for (const d of localDisposers) d()
      const outcomeDeadline = Date.now() + 3000
      while (!existsSync(outcomeFile) && Date.now() < outcomeDeadline) {
        await new Promise((r) => setTimeout(r, 25))
      }
      const elapsed = Date.now() - t0
      const outcome = existsSync(outcomeFile) ? readFileSync(outcomeFile, 'utf8').trim() : 'missing'
      return { outcome, elapsed }
    } finally {
      for (const d of localDisposers) try { d() } catch {}
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      assetServer.closeAllConnections?.()
      await new Promise((r) => assetServer.close(() => r()))
      await new Promise((r) => setTimeout(r, 50))
      try { rmSync(tmpDir, { recursive: true, force: true }) } catch {}
    }
  }

  const graceful = await runWin32TeardownCase(false)
  check('win32 teardown sends POST /shutdown with valid X-Whale-Token',
    graceful.outcome === 'shutdown-ok', `${graceful.outcome} in ${graceful.elapsed}ms`)

  const fallback = await runWin32TeardownCase(true)
  check('win32 teardown falls back to SIGTERM after ~400ms when /shutdown ignored',
    fallback.outcome === 'sigterm-ok' && fallback.elapsed >= 300 && fallback.elapsed < 2500,
    `${fallback.outcome} in ${fallback.elapsed}ms`)
}

// Test openDshSchemeSafely (win32 disposed guard + linux no-op)
{
  const shimDir = mkdtempSync(join(tmpdir(), 'dsh-scheme-test-'))
  const mimeLog = join(shimDir, 'mime.log')
  const openLog = join(shimDir, 'open.log')
  const xdgMimePath = join(shimDir, 'xdg-mime')
  const xdgOpenPath = join(shimDir, 'xdg-open')
  writeFileSync(xdgMimePath, `#!/bin/sh\necho "$@" >> "${mimeLog}"\necho "deepseek-harness.desktop"\nexit 0\n`)
  writeFileSync(xdgOpenPath, `#!/bin/sh\necho "$@" >> "${openLog}"\nexit 0\n`)
  chmodSync(xdgMimePath, 0o755)
  chmodSync(xdgOpenPath, 0o755)
  const prevPath = process.env.PATH
  process.env.PATH = `${shimDir}:${prevPath || ''}`
  try {
    let win32Threw = false
    let disposedCalls = 0
    try {
      openDshSchemeSafely('win32', () => { disposedCalls++; return true })
    } catch {
      win32Threw = true
    }
    check('openDshSchemeSafely(win32, () => true) skips spawn cleanly',
      !win32Threw && disposedCalls === 1)

    openDshSchemeSafely('linux', () => false)
    await new Promise((r) => setTimeout(r, 100))
    check('openDshSchemeSafely(linux) is a no-op (does not spawn xdg-mime/xdg-open)',
      !existsSync(mimeLog) && !existsSync(openLog))
  } finally {
    process.env.PATH = prevPath
    try { rmSync(shimDir, { recursive: true, force: true }) } catch {}
  }
}

mockPetServer.closeAllConnections?.()
mockPetServer.close()

console.log(`\nSUMMARY: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
