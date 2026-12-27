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
import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import plugin, { checkPlatformSupport, openDshSchemeSafely } from '../lib/index.js'

// Isolate diagnostic log writes during test runs so we never pollute real ~/.dsh/whale-pet/plugin.log
const DEFAULT_TEST_LOG_DIR = mkdtempSync(join(tmpdir(), 'dsh-whale-pet-testlog-'))
process.env.DSH_WHALE_PET_LOG_PATH = join(DEFAULT_TEST_LOG_DIR, 'plugin.log')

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
check('package.json supports darwin/win32 (no linux) & arm64/x64 at v1.1.2',
  pkg?.version === '1.1.2' &&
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

console.log('\n== 4. Diagnostic Logger (plugin.log), Redaction, Rotation & Symlink Guard ==')
{
  const logTmpDir = mkdtempSync(join(tmpdir(), 'dsh-log-suite-'))
  try {
    // 4a. Basic lifecycle logging + Cordis logger factory function support + secret redaction
    const logPath1 = join(logTmpDir, 'sub', 'plugin.log')
    const factoryLogs = []
    const localDisposers = []
    const p1 = await getFreePort()
    const push1 = await getFreePort()
    const secretToken = 'super-secret-bridge-token-abcdef1234567890'
    const prevEnvToken = process.env.DSH_WHALE_PET_TOKEN
    process.env.DSH_WHALE_PET_TOKEN = 'env-secret-token-xyz987654321'
    try {
      const factoryCtx = {
        logger(scope) {
          return {
            info(m) { factoryLogs.push(`INFO:${scope}:${m}`) },
            warn(m) { factoryLogs.push(`WARN:${scope}:${m}`) },
            error(m) { factoryLogs.push(`ERROR:${scope}:${m}`) },
          }
        },
        on() {},
        inject() {},
        effect(fn) {
          const d = fn()
          if (typeof d === 'function') localDisposers.push(d)
        },
      }
      plugin.apply(factoryCtx, {
        _platform: TEST_HOST_PLATFORM,
        _arch: TEST_HOST_ARCH,
        _logPath: logPath1,
        port: p1,
        petPushPort: push1,
        authToken: secretToken,
        autoLaunchNative: false,
      })
      await new Promise((r) => setTimeout(r, 120))
      for (const d of localDisposers) d()
      await new Promise((r) => setTimeout(r, 50))
    } finally {
      if (prevEnvToken === undefined) delete process.env.DSH_WHALE_PET_TOKEN
      else process.env.DSH_WHALE_PET_TOKEN = prevEnvToken
    }

    const logExists = existsSync(logPath1)
    const logContent = logExists ? readFileSync(logPath1, 'utf8') : ''
    const logLines = logContent.trim().split('\n').filter(Boolean)
    check('plugin.log created at configured _logPath with structured entries',
      logExists && logLines.length >= 4 && logLines.every((l) => /^\d{4}-\d{2}-\d{2}T\S+ \[(?:INFO|WARN|ERROR|DEBUG)\] \[pid=\d+\] \S+ /.test(l)),
      `lines=${logLines.length}`)
    check('plugin.log records apply.start, platform.check, bridge.listening, and dispose checkpoints',
      logContent.includes(' apply.start ') &&
      logContent.includes(' platform.check ') &&
      logContent.includes(' bridge.listening ') &&
      logContent.includes(' dispose '))
    check('Supports Cordis logger factory function ctx.logger(scope)',
      factoryLogs.some((m) => m.includes('dsh-whale-pet') && m.includes('bridge listening')),
      `factoryLogs=${factoryLogs.length}`)
    check('plugin.log never leaks bridgeToken or DSH_WHALE_PET_TOKEN',
      !logContent.includes(secretToken) && !logContent.includes('env-secret-token-xyz987654321'))

    // 4b. 256 KiB single-backup rotation (plugin.log -> plugin.log.1)
    const rotLogPath = join(logTmpDir, 'rot', 'plugin.log')
    mkdirSync(dirname(rotLogPath), { recursive: true })
    writeFileSync(rotLogPath, 'A'.repeat(260 * 1024) + '\n')
    const rotDisposers = []
    const pRot = await getFreePort()
    const pushRot = await getFreePort()
    plugin.apply(
      {
        logger: { info() {}, warn() {}, error() {} },
        on() {},
        inject() {},
        effect(fn) { const d = fn(); if (typeof d === 'function') rotDisposers.push(d) },
      },
      {
        _platform: TEST_HOST_PLATFORM,
        _arch: TEST_HOST_ARCH,
        _logPath: rotLogPath,
        port: pRot,
        petPushPort: pushRot,
        authToken: TEST_AUTH_TOKEN,
        autoLaunchNative: false,
      },
    )
    await new Promise((r) => setTimeout(r, 100))
    for (const d of rotDisposers) d()
    const rotBackup = `${rotLogPath}.1`
    check('Rotates plugin.log > 256 KiB to plugin.log.1 and writes fresh log',
      existsSync(rotBackup) && statSync(rotBackup).size >= 260 * 1024 &&
      existsSync(rotLogPath) && statSync(rotLogPath).size < 16 * 1024 &&
      readFileSync(rotLogPath, 'utf8').includes(' apply.start '))

    // 4c. Symlink guard refuses writing through symlink
    const symDir = join(logTmpDir, 'sym')
    mkdirSync(symDir, { recursive: true })
    const realTarget = join(symDir, 'victim.txt')
    writeFileSync(realTarget, 'UNTOUCHED')
    const symLog = join(symDir, 'plugin.log')
    symlinkSync(realTarget, symLog)
    const symDisposers = []
    const pSym = await getFreePort()
    const pushSym = await getFreePort()
    let symCrashed = false
    try {
      plugin.apply(
        {
          logger: { info() {}, warn() {}, error() {} },
          on() {},
          inject() {},
          effect(fn) { const d = fn(); if (typeof d === 'function') symDisposers.push(d) },
        },
        {
          _platform: TEST_HOST_PLATFORM,
          _arch: TEST_HOST_ARCH,
          _logPath: symLog,
          port: pSym,
          petPushPort: pushSym,
          authToken: TEST_AUTH_TOKEN,
          autoLaunchNative: false,
        },
      )
      await new Promise((r) => setTimeout(r, 80))
    } catch {
      symCrashed = true
    } finally {
      for (const d of symDisposers) try { d() } catch {}
    }
    check('Symlink guard refuses writing through symlink without crashing',
      !symCrashed && lstatSync(symLog).isSymbolicLink() && readFileSync(realTarget, 'utf8') === 'UNTOUCHED')
  } finally {
    try { rmSync(logTmpDir, { recursive: true, force: true }) } catch {}
  }
}

console.log('\n== 5. Dynamic Port Fallback (bridgePort & petPushPort) ==')
{
  const fbTmpDir = mkdtempSync(join(tmpdir(), 'dsh-port-fallback-'))
  const blockerBridge = net.createServer()
  await new Promise((r) => blockerBridge.listen(0, '127.0.0.1', r))
  const occupiedBridgePort = blockerBridge.address().port
  const fbLogPath = join(fbTmpDir, 'bridge-fb.log')
  const fbDisposers = []
  try {
    plugin.apply(
      {
        logger: { info() {}, warn() {}, error() {} },
        on() {},
        inject() {},
        effect(fn) { const d = fn(); if (typeof d === 'function') fbDisposers.push(d) },
      },
      {
        _platform: TEST_HOST_PLATFORM,
        _arch: TEST_HOST_ARCH,
        _logPath: fbLogPath,
        port: occupiedBridgePort,
        petPushPort: await getFreePort(),
        authToken: TEST_AUTH_TOKEN,
        autoLaunchNative: false,
      },
    )
    await new Promise((r) => setTimeout(r, 150))
    const logText = existsSync(fbLogPath) ? readFileSync(fbLogPath, 'utf8') : ''
    const match = /bridge listening on http:\/\/127\.0\.0\.1:(\d+)/.exec(logText)
    const actualPort = match ? Number(match[1]) : 0
    let healthOk = false
    if (actualPort > 0 && actualPort !== occupiedBridgePort) {
      const h = await httpJson(actualPort, 'GET', '/api/health')
      healthOk = h.status === 200 && h.json.ok === true && h.json.bridgePort === actualPort && Boolean(h.json.petStatus)
    }
    check('bridgePort falls back to ephemeral port when configured port is occupied',
      actualPort > 0 && actualPort !== occupiedBridgePort && healthOk && logText.includes(' bridge.fallback '),
      `occupied=${occupiedBridgePort} -> fallback=${actualPort}`)
  } finally {
    for (const d of fbDisposers) try { d() } catch {}
    await new Promise((r) => blockerBridge.close(() => r()))
    try { rmSync(fbTmpDir, { recursive: true, force: true }) } catch {}
  }
}

if (process.platform !== 'win32') {
  console.log('\n== 6. Push Port Fallback, Env Dedup, Stderr Crash Diagnostics, Auto/Manual Retry & Status/Retry Routes ==')
  const diagTmpDir = mkdtempSync(join(tmpdir(), 'dsh-diag-suite-'))
  const blockerBridge = net.createServer()
  const blockerPush = net.createServer()
  await new Promise((r) => blockerBridge.listen(0, '127.0.0.1', r))
  await new Promise((r) => blockerPush.listen(0, '127.0.0.1', r))
  const occupiedBridge = blockerBridge.address().port
  const occupiedPush = blockerPush.address().port

  // 6a. Spawned child receives fallback bridgePort & pushPort, deduped token env, and early crash stderr is redacted + sets petStatus='error'
  {
    const childInfoFile = join(diagTmpDir, 'child-info.json')
    const crashChildJs = join(diagTmpDir, 'crash-pet.mjs')
    const diagLogPath = join(diagTmpDir, 'crash-plugin.log')
    const crashToken = 'crash-secret-token-998877665544332211'
    writeFileSync(crashChildJs, `
import { writeFileSync } from 'node:fs';
const tokenKeys = Object.keys(process.env).filter((k) => k.toLowerCase() === 'dsh_whale_pet_token');
writeFileSync(${JSON.stringify(childInfoFile)}, JSON.stringify({
  argv: process.argv.slice(2),
  tokenKeys,
  tokenValue: process.env.DSH_WHALE_PET_TOKEN || '',
}));
process.stderr.write('FATAL boot error via https://alice:topsecret@proxy.corp:8080 token=' + (process.env.DSH_WHALE_PET_TOKEN || '') + '\\n');
process.exit(42);
`)
    const testVer = '0.0.0-crash'
    const mockExe = Buffer.from(`#!/bin/sh\nexec "${process.execPath}" "${crashChildJs}" "$@"\n`)
    const mockHash = createHash('sha256').update(mockExe).digest('hex')
    const cacheRoot = join(diagTmpDir, 'cache-crash')
    const verDir = join(cacheRoot, `v${testVer}`)
    mkdirSync(verDir, { recursive: true })
    const cachedExe = join(verDir, 'whale-pet-win32-x64.exe')
    writeFileSync(cachedExe, mockExe)
    chmodSync(cachedExe, 0o755)

    const assetSrv = http.createServer((req, res) => {
      if (req.url === `/v${testVer}/SHA256SUMS.txt`) {
        res.writeHead(200)
        res.end(`${mockHash}  whale-pet-win32-x64.exe\n`)
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise((r) => assetSrv.listen(0, '127.0.0.1', r))
    const assetPort = assetSrv.address().port

    const savedEnv = {
      DSH_WHALE_PET_RELEASE_BASE_URL: process.env.DSH_WHALE_PET_RELEASE_BASE_URL,
      DSH_WHALE_PET_ALLOW_HTTP_LOOPBACK: process.env.DSH_WHALE_PET_ALLOW_HTTP_LOOPBACK,
      DSH_WHALE_PET_TRUST_MIRROR_CHECKSUMS: process.env.DSH_WHALE_PET_TRUST_MIRROR_CHECKSUMS,
      dsh_whale_pet_token: process.env.dsh_whale_pet_token,
      HTTP_PROXY: process.env.HTTP_PROXY,
      HTTPS_PROXY: process.env.HTTPS_PROXY,
      http_proxy: process.env.http_proxy,
      https_proxy: process.env.https_proxy,
    }
    process.env.DSH_WHALE_PET_RELEASE_BASE_URL = `http://127.0.0.1:${assetPort}`
    process.env.DSH_WHALE_PET_ALLOW_HTTP_LOOPBACK = '1'
    process.env.DSH_WHALE_PET_TRUST_MIRROR_CHECKSUMS = '1'
    process.env.dsh_whale_pet_token = 'stale-lowercase-token'
    delete process.env.HTTP_PROXY
    delete process.env.HTTPS_PROXY
    delete process.env.http_proxy
    delete process.env.https_proxy

    const localRoutes = []
    const localDisposers = []
    const localSseFrames = []
    const localWs = {
      register(route) {
        localRoutes.push(route)
        return () => {
          const i = localRoutes.indexOf(route)
          if (i >= 0) localRoutes.splice(i, 1)
        }
      },
    }
    try {
      plugin.apply(
        {
          logger: { info() {}, warn() {}, error() {} },
          get(k) { return k === 'webServer' ? localWs : undefined },
          inject(deps, cb) {
            if (Array.isArray(deps) && deps.includes('webServer')) {
              cb({ webServer: localWs, effect(fn) { const d = fn(); if (typeof d === 'function') localDisposers.push(d) } })
            }
          },
          on() {},
          effect(fn) { const d = fn(); if (typeof d === 'function') localDisposers.push(d) },
        },
        {
          _platform: 'win32',
          _arch: 'x64',
          _version: testVer,
          _logPath: diagLogPath,
          _defaultPushPort: occupiedPush,
          port: occupiedBridge,
          authToken: crashToken,
          cacheRoot,
          autoLaunchNative: true,
        },
      )

      // Connect SSE client to capture live pet-status broadcasts
      const evRoute = localRoutes.find((r) => r.path === '/dsh-whale-pet/events')
      if (evRoute) {
        evRoute.handler(
          { method: 'GET', headers: {}, on() {} },
          { writableEnded: false, destroyed: false, writeHead() {}, write(c) { localSseFrames.push(String(c)) }, end() { this.writableEnded = true } },
        )
      }

      const deadline = Date.now() + 5000
      while (Date.now() < deadline) {
        if (existsSync(childInfoFile) && existsSync(diagLogPath) && readFileSync(diagLogPath, 'utf8').includes(' pet.exit ')) {
          break
        }
        await new Promise((r) => setTimeout(r, 30))
      }
      await new Promise((r) => setTimeout(r, 80))

      const childInfo = existsSync(childInfoFile) ? JSON.parse(readFileSync(childInfoFile, 'utf8')) : null
      const bIdx = childInfo?.argv?.indexOf('--bridge-port') ?? -1
      const pIdx = childInfo?.argv?.indexOf('--push-port') ?? -1
      const childBridgePort = bIdx >= 0 ? Number(childInfo.argv[bIdx + 1]) : 0
      const childPushPort = pIdx >= 0 ? Number(childInfo.argv[pIdx + 1]) : 0
      const crashLog = existsSync(diagLogPath) ? readFileSync(diagLogPath, 'utf8') : ''

      check('Spawned child receives fallback bridgePort and fallback pushPort (neither is occupied)',
        childBridgePort > 0 && childBridgePort !== occupiedBridge &&
        childPushPort > 0 && childPushPort !== occupiedPush &&
        childBridgePort !== childPushPort,
        `bridge=${childBridgePort} (was ${occupiedBridge}), push=${childPushPort} (was ${occupiedPush})`)
      check('Child env deduplicates case-insensitive DSH_WHALE_PET_TOKEN keys',
        Array.isArray(childInfo?.tokenKeys) && childInfo.tokenKeys.length === 1 &&
        childInfo.tokenKeys[0] === 'DSH_WHALE_PET_TOKEN' && childInfo.tokenValue === crashToken,
        `keys=${JSON.stringify(childInfo?.tokenKeys)}`)
      check('Early child crash (<5s) logs pet.exit with code=42 and redacts stderr secrets & URL credentials',
        crashLog.includes(' pet.spawn ') && crashLog.includes(' pet.exit ') &&
        crashLog.includes('code=42') && crashLog.includes('FATAL boot error') &&
        crashLog.includes('https://<redacted>@proxy.corp:8080') &&
        !crashLog.includes(crashToken) && !crashLog.includes('alice:topsecret'))

      // Verify GET /dsh-whale-pet/status reflects error state and enforces same-origin
      const statusRoute = localRoutes.find((r) => r.path === '/dsh-whale-pet/status')
      const retryRoute = localRoutes.find((r) => r.path === '/dsh-whale-pet/retry')
      check('Mounts /dsh-whale-pet/status and /dsh-whale-pet/retry routes on webServer',
        Boolean(statusRoute) && Boolean(retryRoute))
      if (statusRoute && retryRoute) {
        let stCode = 0
        let stBody = ''
        statusRoute.handler(
          { method: 'GET', headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' } },
          { writeHead(c) { stCode = c }, end(b) { stBody = String(b || '') } },
        )
        const stJson = stBody ? JSON.parse(stBody) : {}
        check('GET /dsh-whale-pet/status returns sanitized error petStatus with logPath & canRetry',
          stCode === 200 && stJson.ok === true &&
          stJson.status?.phase === 'error' &&
          stJson.status?.canRetry === true &&
          stJson.status?.logPath === diagLogPath &&
          !JSON.stringify(stJson).includes(crashToken),
          `phase=${stJson.status?.phase}`)

        let stCrossCode = 0
        statusRoute.handler(
          { method: 'GET', headers: { host: '127.0.0.1:3000', origin: 'https://evil.example' } },
          { writeHead(c) { stCrossCode = c }, end() {} },
        )
        let retryCrossCode = 0
        retryRoute.handler(
          { method: 'POST', headers: { host: '127.0.0.1:3000', origin: 'https://evil.example' } },
          { writeHead(c) { retryCrossCode = c }, end() {} },
        )
        let retryMethodCode = 0
        retryRoute.handler(
          { method: 'GET', headers: { host: '127.0.0.1:3000' } },
          { writeHead(c) { retryMethodCode = c }, end() {} },
        )
        let retryRebindCode = 0
        retryRoute.handler(
          { method: 'POST', headers: { host: 'evil.example:3000', origin: 'http://evil.example:3000', 'sec-fetch-site': 'same-origin' } },
          { writeHead(c) { retryRebindCode = c }, end() {} },
        )
        let retryHeaderlessCode = 0
        retryRoute.handler(
          { method: 'POST', headers: { host: '127.0.0.1:3000' } },
          { writeHead(c) { retryHeaderlessCode = c }, end() {} },
        )
        check('Status & retry routes block cross-origin/DNS-rebinding/headerless-POST (403) and wrong methods (405)',
          stCrossCode === 403 && retryCrossCode === 403 && retryMethodCode === 405 && retryRebindCode === 403 && retryHeaderlessCode === 403,
          `stCross=${stCrossCode}, retryCross=${retryCrossCode}, retryGet=${retryMethodCode}, rebind=${retryRebindCode}, headerless=${retryHeaderlessCode}`)
      }

      // Verify SSE received pet-status broadcast and new SSE client gets immediate replay
      check('SSE channel broadcasts pet-status error frame on early crash',
        localSseFrames.some((f) => f.includes('"pet-status"') && f.includes('"error"')))
      if (evRoute) {
        const replayFrames = []
        evRoute.handler(
          { method: 'GET', headers: {}, on() {} },
          { writableEnded: false, destroyed: false, writeHead() {}, write(c) { replayFrames.push(String(c)) }, end() { this.writableEnded = true } },
        )
        check('New SSE client immediately receives replayed current pet-status frame',
          replayFrames.some((f) => f.includes('"pet-status"') && f.includes('"error"')))
      }
    } finally {
      for (const d of localDisposers) try { d() } catch {}
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      assetSrv.closeAllConnections?.()
      await new Promise((r) => assetSrv.close(() => r()))
    }
  }

  // 6b. Startup download failure -> 1 bounded auto-retry + manual POST /dsh-whale-pet/retry recovery
  {
    const retryLogPath = join(diagTmpDir, 'retry-plugin.log')
    const okChildJs = join(diagTmpDir, 'ok-pet.mjs')
    const okReadyFile = join(diagTmpDir, 'ok-ready.txt')
    writeFileSync(okChildJs, `
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(okReadyFile)}, 'running');
setInterval(() => {}, 10000);
`)
    const testVer = '0.0.0-retry'
    const mockExe = Buffer.from(`#!/bin/sh\nexec "${process.execPath}" "${okChildJs}" "$@"\n`)
    const mockHash = createHash('sha256').update(mockExe).digest('hex')
    const cacheRoot = join(diagTmpDir, 'cache-retry')
    let serveOk = false
    let sumsRequests = 0
    const retryAssetSrv = http.createServer((req, res) => {
      if (req.url === `/v${testVer}/SHA256SUMS.txt`) {
        sumsRequests++
        if (!serveOk) {
          res.writeHead(503)
          res.end('temporarily unavailable')
          return
        }
        res.writeHead(200)
        res.end(`${mockHash}  whale-pet-win32-x64.exe\n`)
        return
      }
      if (req.url === `/v${testVer}/whale-pet-win32-x64.exe` && serveOk) {
        res.writeHead(200, { 'Content-Length': mockExe.length })
        res.end(mockExe)
        return
      }
      res.writeHead(503)
      res.end('unavailable')
    })
    await new Promise((r) => retryAssetSrv.listen(0, '127.0.0.1', r))
    const retryAssetPort = retryAssetSrv.address().port

    const savedEnv = {
      DSH_WHALE_PET_RELEASE_BASE_URL: process.env.DSH_WHALE_PET_RELEASE_BASE_URL,
      DSH_WHALE_PET_ALLOW_HTTP_LOOPBACK: process.env.DSH_WHALE_PET_ALLOW_HTTP_LOOPBACK,
      DSH_WHALE_PET_TRUST_MIRROR_CHECKSUMS: process.env.DSH_WHALE_PET_TRUST_MIRROR_CHECKSUMS,
      HTTP_PROXY: process.env.HTTP_PROXY,
      HTTPS_PROXY: process.env.HTTPS_PROXY,
      http_proxy: process.env.http_proxy,
      https_proxy: process.env.https_proxy,
    }
    process.env.DSH_WHALE_PET_RELEASE_BASE_URL = `http://127.0.0.1:${retryAssetPort}`
    process.env.DSH_WHALE_PET_ALLOW_HTTP_LOOPBACK = '1'
    process.env.DSH_WHALE_PET_TRUST_MIRROR_CHECKSUMS = '1'
    delete process.env.HTTP_PROXY
    delete process.env.HTTPS_PROXY
    delete process.env.http_proxy
    delete process.env.https_proxy

    const localRoutes = []
    const localDisposers = []
    const localWs = {
      register(route) {
        localRoutes.push(route)
        return () => {
          const i = localRoutes.indexOf(route)
          if (i >= 0) localRoutes.splice(i, 1)
        }
      },
    }
    try {
      const bPort = await getFreePort()
      const pPort = await getFreePort()
      plugin.apply(
        {
          logger: { info() {}, warn() {}, error() {} },
          get(k) { return k === 'webServer' ? localWs : undefined },
          inject(deps, cb) {
            if (Array.isArray(deps) && deps.includes('webServer')) {
              cb({ webServer: localWs, effect(fn) { const d = fn(); if (typeof d === 'function') localDisposers.push(d) } })
            }
          },
          on() {},
          effect(fn) { const d = fn(); if (typeof d === 'function') localDisposers.push(d) },
        },
        {
          _platform: 'win32',
          _arch: 'x64',
          _version: testVer,
          _logPath: retryLogPath,
          _retryDelayMs: 90,
          port: bPort,
          petPushPort: pPort,
          authToken: TEST_AUTH_TOKEN,
          cacheRoot,
          autoLaunchNative: true,
        },
      )
      // Wait for startup failure + single bounded auto-retry (both fail while serveOk === false)
      await new Promise((r) => setTimeout(r, 420))
      const afterAutoRetryRequests = sumsRequests
      await new Promise((r) => setTimeout(r, 250))
      const laterRequests = sumsRequests
      check('Download failure schedules exactly 1 bounded auto-retry (no infinite loop)',
        afterAutoRetryRequests >= 2 && laterRequests === afterAutoRetryRequests,
        `afterAuto=${afterAutoRetryRequests}, later=${laterRequests}`)

      // Now fix server and trigger manual retry via POST /dsh-whale-pet/retry
      // Note: win32 downloader skips chmod(0o755) on downloaded exe; pre-seed executable cache or check recovery
      const verDir = join(cacheRoot, `v${testVer}`)
      mkdirSync(verDir, { recursive: true })
      const exePath = join(verDir, 'whale-pet-win32-x64.exe')
      writeFileSync(exePath, mockExe)
      chmodSync(exePath, 0o755)
      serveOk = true

      const retryRoute = localRoutes.find((r) => r.path === '/dsh-whale-pet/retry')
      const statusRoute = localRoutes.find((r) => r.path === '/dsh-whale-pet/status')
      let retryStatus = 0
      retryRoute?.handler(
        { method: 'POST', headers: { host: '127.0.0.1:3000', origin: 'http://127.0.0.1:3000' } },
        { writeHead(c) { retryStatus = c }, end() {} },
      )
      const okDeadline = Date.now() + 4000
      while (!existsSync(okReadyFile) && Date.now() < okDeadline) {
        await new Promise((r) => setTimeout(r, 30))
      }
      let finalStatusJson = {}
      statusRoute?.handler(
        { method: 'GET', headers: { host: '127.0.0.1:3000' } },
        { writeHead() {}, end(b) { finalStatusJson = JSON.parse(String(b || '{}')) } },
      )
      check('POST /dsh-whale-pet/retry launches pet and transitions petStatus to running',
        retryStatus === 200 && existsSync(okReadyFile) && finalStatusJson.status?.phase === 'running',
        `retryHttp=${retryStatus}, ready=${existsSync(okReadyFile)}, phase=${finalStatusJson.status?.phase}`)
    } finally {
      for (const d of localDisposers) try { d() } catch {}
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      retryAssetSrv.closeAllConnections?.()
      await new Promise((r) => retryAssetSrv.close(() => r()))
    }
  }

  await new Promise((r) => blockerBridge.close(() => r()))
  await new Promise((r) => blockerPush.close(() => r()))
  try { rmSync(diagTmpDir, { recursive: true, force: true }) } catch {}
}

console.log('\n== 7. In-DSH Toast (lib/client.js), Windows Hide Flags & Docs ==')
{
  const indexSrc = readFileSync(join(ROOT, 'lib', 'index.js'), 'utf8')
  const clientSrc = readFileSync(join(ROOT, 'lib', 'client.js'), 'utf8')
  const readmeSrc = readFileSync(join(ROOT, 'README.md'), 'utf8')

  check('lib/client.js uses ZERO innerHTML/outerHTML/insertAdjacentHTML',
    !/\b(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(clientSrc))
  check('lib/index.js passes windowsHide: true for pet spawn and rundll32.exe',
    (indexSrc.match(/windowsHide:\s*true/g) || []).length >= 3)
  check('README.md documents clicking 立即启用 and Windows plugin.log + desktop.log paths',
    readmeSrc.includes('立即启用') &&
    readmeSrc.includes('plugin.log') &&
    readmeSrc.includes('desktop.log'))

  // Unsupported platform exposes phase='unsupported' over webServer status route without calling ctx.effect
  {
    const unsupRoutes = []
    let unsupCtxEffects = 0
    const unsupDisposers = []
    const unsupWs = {
      register(r) { unsupRoutes.push(r); return () => {} },
    }
    plugin.apply(
      {
        logger: { info() {}, warn() {}, error() {} },
        on() {},
        inject(deps, cb) {
          if (Array.isArray(deps) && deps.includes('webServer')) {
            cb({ webServer: unsupWs, effect(fn) { const d = fn(); if (typeof d === 'function') unsupDisposers.push(d) } })
          }
        },
        effect() { unsupCtxEffects++ },
      },
      { _platform: 'darwin', _arch: 'x64' },
    )
    const stRoute = unsupRoutes.find((r) => r.path === '/dsh-whale-pet/status')
    let stJson = {}
    stRoute?.handler(
      { method: 'GET', headers: { host: '127.0.0.1:3000' } },
      { writeHead() {}, end(b) { stJson = JSON.parse(String(b || '{}')) } },
    )
    for (const d of unsupDisposers) d()
    check('Unsupported platform serves phase=unsupported on /dsh-whale-pet/status without starting bridge',
      unsupCtxEffects === 0 && stJson.status?.phase === 'unsupported' && stJson.status?.canRetry === false)
  }

  // Execute lib/client.js in a minimal DOM/EventSource VM sandbox to test toast lifecycle
  {
    const makeEl = (tag) => {
      const el = {
        tagName: tag.toUpperCase(),
        style: {},
        attrs: {},
        children: [],
        parentNode: null,
        listeners: {},
        textContent: '',
        disabled: false,
        setAttribute(k, v) { this.attrs[k] = String(v) },
        getAttribute(k) { return this.attrs[k] ?? null },
        appendChild(child) {
          child.parentNode = this
          this.children.push(child)
          return child
        },
        remove() {
          if (!this.parentNode) return
          const i = this.parentNode.children.indexOf(this)
          if (i >= 0) this.parentNode.children.splice(i, 1)
          this.parentNode = null
        },
        addEventListener(ev, fn) {
          if (!this.listeners[ev]) this.listeners[ev] = []
          this.listeners[ev].push(fn)
        },
        click() {
          for (const fn of this.listeners.click || []) fn({ preventDefault() {}, stopPropagation() {} })
        },
      }
      return el
    }
    const collectText = (node) => [node.textContent || '', ...node.children.map(collectText)].join(' ')
    const findButtons = (node) => {
      const out = node.tagName === 'BUTTON' ? [node] : []
      for (const c of node.children) out.push(...findButtons(c))
      return out
    }

    const body = makeEl('body')
    let lastEs = null
    const fetchCalls = []
    let loadedMod = null
    const sandbox = {
      window: {
        __ModuleLoader__: {
          load(entry) { loadedMod = entry.factory() },
        },
      },
      document: {
        hidden: false,
        body,
        createElement: makeEl,
        addEventListener() {},
        removeEventListener() {},
      },
      EventSource: class FakeEventSource {
        constructor(url) {
          this.url = url
          this.closed = false
          lastEs = this
        }
        close() { this.closed = true }
      },
      fetch: async (url, opts) => {
        fetchCalls.push({ url, opts })
        return { ok: true, status: 200, json: async () => ({ ok: true }) }
      },
      setTimeout,
      clearTimeout,
      Promise,
    }
    vm.runInNewContext(clientSrc, sandbox)

    const clientDisposers = []
    const openedSessions = []
    loadedMod.apply({
      uiWorkspace: { openSession(id) { openedSessions.push(id) } },
      effect(fn) {
        const d = fn()
        if (typeof d === 'function') clientDisposers.push(d)
      },
    })

    // 1. Downloading toast appears
    lastEs.onmessage({
      data: JSON.stringify({
        type: 'pet-status',
        status: { phase: 'downloading', title: '正在下载小鲸娘', message: '已下载 40%', logPath: '/tmp/plugin.log', canRetry: false, updatedAt: 1 },
      }),
    })
    const downloadingToastOk = body.children.length === 1 && collectText(body.children[0]).includes('正在下载小鲸娘')

    // 2. Error toast shows logPath + 重试 button + 关闭 button; clicking 重试 POSTs /dsh-whale-pet/retry
    lastEs.onmessage({
      data: JSON.stringify({
        type: 'pet-status',
        status: { phase: 'error', title: '启动失败', message: '无法连接 GitHub', logPath: 'C:\\Users\\a\\.dsh\\whale-pet\\plugin.log', canRetry: true, updatedAt: 2 },
      }),
    })
    const errToast = body.children[0]
    const errText = errToast ? collectText(errToast) : ''
    const btns = errToast ? findButtons(errToast) : []
    const retryBtn = btns.find((b) => b.textContent.includes('重试'))
    const closeBtn = btns.find((b) => b.textContent.includes('关闭'))
    retryBtn?.click()
    await new Promise((r) => setTimeout(r, 20))
    const retryFetchOk = fetchCalls.some((c) => c.url === '/dsh-whale-pet/retry' && c.opts?.method === 'POST')

    // 3. Running status auto-removes toast
    lastEs.onmessage({
      data: JSON.stringify({
        type: 'pet-status',
        status: { phase: 'running', title: '运行中', message: '', logPath: '/tmp/plugin.log', canRetry: false, updatedAt: 3 },
      }),
    })
    const autoRemovedOk = body.children.length === 0

    // 4. Error toast -> 关闭 button dismisses, and dispose cleans up mounted toast
    lastEs.onmessage({
      data: JSON.stringify({
        type: 'pet-status',
        status: { phase: 'error', title: '再次出错', message: 'test', logPath: '/tmp/plugin.log', canRetry: false, updatedAt: 4 },
      }),
    })
    const closeBtn2 = body.children[0] ? findButtons(body.children[0]).find((b) => b.textContent.includes('关闭')) : null
    closeBtn2?.click()
    const dismissedOk = body.children.length === 0

    lastEs.onmessage({
      data: JSON.stringify({
        type: 'pet-status',
        status: { phase: 'unsupported', title: '不支持', message: 'Intel Mac', logPath: '/tmp/plugin.log', canRetry: false, updatedAt: 5 },
      }),
    })
    const mountedBeforeDispose = body.children.length === 1
    for (const d of clientDisposers) d()
    const cleanedOnDispose = body.children.length === 0

    check('lib/client.js renders downloading/error/unsupported toast, posts /dsh-whale-pet/retry, and cleans up on running/close/dispose',
      downloadingToastOk &&
      errText.includes('C:\\Users\\a\\.dsh\\whale-pet\\plugin.log') &&
      Boolean(retryBtn) && Boolean(closeBtn) &&
      retryFetchOk && autoRemovedOk && dismissedOk && mountedBeforeDispose && cleanedOnDispose,
      `dl=${downloadingToastOk}, retry=${retryFetchOk}, autoRm=${autoRemovedOk}, dismiss=${dismissedOk}, dispose=${cleanedOnDispose}`)
  }
}

try { rmSync(DEFAULT_TEST_LOG_DIR, { recursive: true, force: true }) } catch {}

console.log(`\nSUMMARY: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
