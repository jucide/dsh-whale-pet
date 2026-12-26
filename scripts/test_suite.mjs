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
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs'
import http from 'node:http'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import plugin from '../lib/index.js'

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

for (const skin of ['whale-chan', 'sakura-whale', 'starlight-whale', 'snow-beluga']) {
  const sp = join(APP, 'Contents', 'Resources', 'Sprites', `${skin}-spritesheet-v3.png`)
  const d = readPngDims(sp)
  check(`V3 spritesheet ${skin}`, d.w === 1536 && d.h === 3536 && d.bd === 8 && d.ct === 6, `${d.w}x${d.h} RGBA`)
}

console.log('\n== 3. Cordis Plugin Bridge, Subagent Filtering, Quick Chat & Approval Flow ==')
const TEST_BRIDGE_PORT = 47929
const TEST_PUSH_PORT = 47930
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
await new Promise((r) => mockPetServer.listen(TEST_PUSH_PORT, '127.0.0.1', r))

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

plugin.apply(mockCtx, {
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
const rebindQc = await httpJson(TEST_BRIDGE_PORT, 'GET', '/api/state', null, { ...AUTH_HDR, Host: 'evil.example:47929' })
check('Blocks DNS-rebinding Host header with 403', rebindQc.status === 403)
const badUrl = await httpJson(TEST_BRIDGE_PORT, 'GET', '//foo:bar', null, AUTH_HDR)
check('Rejects malformed URL //foo:bar with 400 (no host crash)', badUrl.status === 400)

const state1 = await httpJson(TEST_BRIDGE_PORT, 'GET', '/api/state', null, AUTH_HDR)
check('Syncs top-level session with canonical title', state1.json.sessions.some((s) => s.id === 'sess-main-1' && s.title === '重构核心引擎'))
check('Filters out subagent child session automatically', !state1.json.sessions.some((s) => s.id === 'sess-subagent-1'))
const main1 = state1.json.sessions.find((s) => s.id === 'sess-main-1')
check('Keeps parent running when child subagent is running (never premature completion)',
  main1?.status === 'running' && main1?.subtitle?.includes('子任务运行中（1 个）'),
  `${main1?.status} / ${main1?.subtitle}`)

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
mockPetServer.close()

console.log(`\nSUMMARY: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
