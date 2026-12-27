#!/usr/bin/env node
/**
 * TDD security & systems test suite for lib/runtime-downloader.js and lib/index.js
 * cross-platform launcher guards.
 */

import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import * as downloader from '../lib/runtime-downloader.js'
import {
  OFFICIAL_RELEASE_BASE,
  ensureDesktopPetBinary,
  parseSha256Sums,
  resolvePinnedSha256,
  resolveTargetAssetSpec,
  verifyFileSha256,
} from '../lib/runtime-downloader.js'
import plugin, { checkPlatformSupport } from '../lib/index.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const ROOT = resolve(__dirname, '..')
const DOWNLOADER_MODULE_URL = pathToFileURL(join(ROOT, 'lib', 'runtime-downloader.js')).href

function makeSymlink(target, linkPath, isDir = false) {
  if (process.platform === 'win32') {
    symlinkSync(target, linkPath, isDir ? 'junction' : 'file')
  } else {
    symlinkSync(target, linkPath)
  }
}

function resolveOpensslBin() {
  const candidates = process.platform === 'win32'
    ? ['openssl', 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe', 'C:\\Program Files\\Git\\mingw64\\bin\\openssl.exe']
    : ['openssl']
  for (const bin of candidates) {
    try {
      execFileSync(bin, ['version'], { stdio: 'ignore' })
      return bin
    } catch {}
  }
  return null
}

// Ensure ambient sandbox/host proxy variables do not hijack loopback mock servers
for (const key of [
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'http_proxy',
  'https_proxy',
  'all_proxy',
  'NO_PROXY',
  'no_proxy',
  'DSH_WHALE_PET_DISABLE_MIRROR_FALLBACK',
]) {
  delete process.env[key]
}

function runNodeAsync(args, env) {
  return new Promise((resolveRun, rejectRun) => {
    execFile(process.execPath, args, { env, encoding: 'utf8', timeout: 10000 }, (err, stdout, stderr) => {
      if (err) {
        rejectRun(new Error(`${err.message}\nstdout: ${stdout}\nstderr: ${stderr}`))
        return
      }
      resolveRun({ stdout, stderr })
    })
  })
}

let passed = 0
let failed = 0

async function runTest(name, fn) {
  try {
    await fn()
    passed++
    console.log(`  [PASS] ${name}`)
  } catch (err) {
    failed++
    console.error(`  [FAIL] ${name}: ${err?.stack || err?.message || err}`)
  }
}

function sha256Hex(bufOrStr) {
  return createHash('sha256').update(bufOrStr).digest('hex')
}

function makeTempDir(prefix = 'dsh-dl-test-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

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

function listenServer(server) {
  return new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen)
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', rejectListen)
      const addr = server.address()
      resolveListen({ server, port: addr.port, url: `http://127.0.0.1:${addr.port}` })
    })
  })
}

function closeServer(server) {
  return new Promise((resolveClose) => {
    try {
      server.closeAllConnections?.()
      server.close(() => resolveClose())
    } catch {
      resolveClose()
    }
  })
}

const tempDirs = []
function trackedTmp(prefix) {
  const dir = makeTempDir(prefix)
  tempDirs.push(dir)
  return dir
}

try {
  console.log('== 1. Target Asset Resolution & Official Base ==')

  await runTest('OFFICIAL_RELEASE_BASE matches official GitHub release URL', () => {
    assert.equal(OFFICIAL_RELEASE_BASE, 'https://github.com/jucide/dsh-whale-pet/releases/download')
  })

  await runTest('resolveTargetAssetSpec maps win32/x64 and win32/arm64 only', () => {
    assert.deepEqual(resolveTargetAssetSpec('win32', 'x64'), {
      assetName: 'whale-pet-win32-x64.exe',
      fallbackAssetNames: [],
      isWindows: true,
      localDevBinName: 'whale-pet.exe',
    })
    assert.deepEqual(resolveTargetAssetSpec('win32', 'arm64'), {
      assetName: 'whale-pet-win32-arm64.exe',
      fallbackAssetNames: ['whale-pet-win32-x64.exe'],
      isWindows: true,
      localDevBinName: 'whale-pet.exe',
    })
  })

  await runTest('resolveTargetAssetSpec returns null for darwin, linux, and unsupported OS/arch', () => {
    assert.equal(resolveTargetAssetSpec('darwin', 'arm64'), null)
    assert.equal(resolveTargetAssetSpec('darwin', 'x64'), null)
    assert.equal(resolveTargetAssetSpec('linux', 'x64'), null)
    assert.equal(resolveTargetAssetSpec('linux', 'arm64'), null)
    assert.equal(resolveTargetAssetSpec('freebsd', 'x64'), null)
    assert.equal(resolveTargetAssetSpec('win32', 'ia32'), null)
  })

  console.log('\n== 2. SHA256SUMS.txt Parser & Pinned Checksums ==')

  await runTest('parseSha256Sums handles LF, CRLF, binary marker *, comments, blanks, uppercase', () => {
    const h1 = 'A'.repeat(64)
    const h2 = 'b'.repeat(64)
    const text = [
      '# generated by CI',
      '',
      `${h1}  whale-pet-win32-x64.exe`,
      `${h2} *whale-pet-win32-arm64.exe`,
      '   ',
    ].join('\r\n') + '\r\n'
    const map = parseSha256Sums(text)
    assert.equal(map.size, 2)
    assert.equal(map.get('whale-pet-win32-x64.exe'), 'a'.repeat(64))
    assert.equal(map.get('whale-pet-win32-arm64.exe'), 'b'.repeat(64))
  })

  await runTest('parseSha256Sums rejects invalid hex, path separators, duplicates, and >64KB', () => {
    const valid = 'a'.repeat(64)
    const valid2 = 'b'.repeat(64)
    assert.throws(() => parseSha256Sums(`${'a'.repeat(63)}  whale-pet-win32-x64.exe`))
    assert.throws(() => parseSha256Sums(`${'g'.repeat(64)}  whale-pet-win32-x64.exe`))
    assert.throws(() => parseSha256Sums(`${valid}  ../whale-pet-win32-x64.exe`))
    assert.throws(() => parseSha256Sums(`${valid}  sub/whale-pet-win32-x64.exe`))
    assert.throws(() => parseSha256Sums(`${valid}  sub\\whale-pet-win32-x64.exe`))
    assert.throws(() => parseSha256Sums(`${valid}  ..`))
    assert.throws(() => parseSha256Sums(`${valid}  whale-pet-win32-x64.exe\n${valid2}  whale-pet-win32-x64.exe`))
    assert.throws(() => parseSha256Sums(`${valid}  whale-pet-win32-x64.exe\n${valid}  whale-pet-win32-x64.exe`))
    const big = `${'#'.repeat(65537)}\n`
    assert.throws(() => parseSha256Sums(big))
  })

  await runTest('resolvePinnedSha256 resolves canonical schema and blocks prototype keys', () => {
    const digest = '0123456789abcdef'.repeat(4)
    const data = { schemaVersion: 1, releases: { '1.1.0': { 'whale-pet-win32-x64.exe': digest.toUpperCase() } } }
    assert.equal(resolvePinnedSha256('1.1.0', 'whale-pet-win32-x64.exe', data), digest)
    assert.equal(resolvePinnedSha256('v1.1.0', 'whale-pet-win32-x64.exe', data), digest)
    assert.equal(resolvePinnedSha256('1.1.0', 'whale-pet-win32-arm64.exe', data), null)
    assert.equal(resolvePinnedSha256('1.0.0', 'whale-pet-win32-x64.exe', data), null)
    assert.equal(resolvePinnedSha256('__proto__', 'whale-pet-win32-x64.exe', data), null)
    assert.equal(resolvePinnedSha256('1.1.0', 'toString', data), null)
    assert.equal(resolvePinnedSha256('1.1.0', 'whale-pet-win32-x64.exe', { schemaVersion: 2, releases: data.releases }), null)
    assert.equal(resolvePinnedSha256('1.1.0', 'whale-pet-win32-x64.exe', { releases: data.releases }), null)
  })

  await runTest('shipped lib/release-checksums.json pins official v1.1.0 through v1.1.3 Windows x64/arm64 SHA-256 digests', () => {
    assert.equal(
      resolvePinnedSha256('1.1.0', 'whale-pet-win32-x64.exe'),
      '55065f77cbce654a9556abe066c7bd9f8c4dc8ec029dc59164e92b8b4cca7274',
    )
    assert.equal(
      resolvePinnedSha256('1.1.0', 'whale-pet-win32-arm64.exe'),
      'e6eedb84b9d8eebcc8774c19b2fd67086408ad3de314a7b79b06a38834690cfd',
    )
    assert.equal(
      resolvePinnedSha256('1.1.1', 'whale-pet-win32-x64.exe'),
      '8f9c523d2c8dd31d321d06aa22112bc54a1b6f94678849163fab67901c2b8854',
    )
    assert.equal(
      resolvePinnedSha256('1.1.1', 'whale-pet-win32-arm64.exe'),
      '3fed3fb2e54c9f5506299de0cd795fa01534c77a867000315e91c2a1c13798f2',
    )
    assert.equal(
      resolvePinnedSha256('1.1.2', 'whale-pet-win32-x64.exe'),
      'da02167da1b4dead0a8fcc55bc67739f70ea611e83574e9a6d4175273aeceaae',
    )
    assert.equal(
      resolvePinnedSha256('1.1.2', 'whale-pet-win32-arm64.exe'),
      '85a9e2662f11c42d64c86a213ad1473e83d3bc5baf7cf404b43da2b6127720ec',
    )
    assert.equal(
      resolvePinnedSha256('1.1.3', 'whale-pet-win32-x64.exe'),
      '758a3be4e4b430269a28f155b6433411710f104dda4778c95d479903da20bbb4',
    )
    assert.equal(
      resolvePinnedSha256('1.1.3', 'whale-pet-win32-arm64.exe'),
      'a081019a2398e1f5b2809e4e01ff09ab49aa0700606e68aa4945ed685bcf13a5',
    )
  })

  await runTest('verifyFileSha256 validates regular file and rejects symlinks/wrong hash', async () => {
    const dir = trackedTmp('dsh-verify-')
    const file = join(dir, 'bin')
    const link = join(dir, 'bin-link')
    writeFileSync(file, 'hello-whale')
    makeSymlink(file, link, false)
    const h = sha256Hex('hello-whale')
    assert.equal(await verifyFileSha256(file, h), true)
    assert.equal(await verifyFileSha256(file, h.toUpperCase()), true)
    assert.equal(await verifyFileSha256(file, '0'.repeat(64)), false)
    assert.equal(await verifyFileSha256(file, 'bad-hex'), false)
    assert.equal(await verifyFileSha256(link, h), false)
  })

  console.log('\n== 3. Local Override, Fresh Download, Mirror Security & Fallbacks ==')

  await runTest('uses package-local dev binary and rejects symlink local override', async () => {
    const pkgRoot = trackedTmp('dsh-pkg-')
    const cacheRoot = trackedTmp('dsh-cache-')
    const distDir = join(pkgRoot, 'desktop', 'dist')
    mkdirSync(distDir, { recursive: true })
    const realBin = join(trackedTmp('dsh-outside-'), 'evil')
    writeFileSync(realBin, 'outside')
    const symAsset = join(distDir, 'whale-pet-win32-x64.exe')
    makeSymlink(realBin, symAsset, false)

    const badRes = await ensureDesktopPetBinary({
      version: '1.1.0',
      platform: 'win32',
      arch: 'x64',
      pkgRoot,
      cacheRoot,
      releaseBaseUrl: 'http://127.0.0.1:1',
      officialReleaseBaseUrl: 'http://127.0.0.1:1',
      allowHttpLoopback: true,
      checksumsData: { schemaVersion: 1, releases: {} },
    })
    assert.equal(badRes.ok, false)

    rmSync(symAsset)
    writeFileSync(symAsset, 'local-ok')
    const okRes = await ensureDesktopPetBinary({
      version: '1.1.0',
      platform: 'win32',
      arch: 'x64',
      pkgRoot,
      cacheRoot,
      releaseBaseUrl: 'http://127.0.0.1:1',
      officialReleaseBaseUrl: 'http://127.0.0.1:1',
      allowHttpLoopback: true,
      checksumsData: { schemaVersion: 1, releases: {} },
    })
    assert.equal(okRes.ok, true)
    assert.equal(okRes.source, 'local')
    assert.equal(okRes.executablePath, symAsset)
  })

  await runTest('downloads fresh binary, verifies pinned SHA-256, skips chmod on win32 & writes .sha256 sidecar', async () => {
    const payload = Buffer.from('MZ-whale-ok')
    const hash = sha256Hex(payload)
    const server = http.createServer((req, res) => {
      if (req.url === '/v1.1.0/whale-pet-win32-x64.exe') {
        res.writeHead(200, { 'Content-Length': payload.length })
        res.end(payload)
        return
      }
      res.writeHead(404)
      res.end()
    })
    const { url } = await listenServer(server)
    try {
      const pkgRoot = trackedTmp('dsh-pkg-')
      const cacheRoot = trackedTmp('dsh-cache-')
      const res = await ensureDesktopPetBinary({
        version: '1.1.0',
        platform: 'win32',
        arch: 'x64',
        pkgRoot,
        cacheRoot,
        releaseBaseUrl: url,
        officialReleaseBaseUrl: url,
        allowHttpLoopback: true,
        checksumsData: { schemaVersion: 1, releases: { '1.1.0': { 'whale-pet-win32-x64.exe': hash } } },
      })
      assert.equal(res.ok, true)
      assert.equal(res.source, 'download')
      const binPath = join(cacheRoot, 'v1.1.0', 'whale-pet-win32-x64.exe')
      assert.equal(res.executablePath, binPath)
      assert.equal(readFileSync(binPath).equals(payload), true)
      if (process.platform !== 'win32') {
        assert.equal(statSync(binPath).mode & 0o111, 0)
      }
      const sidecar = readFileSync(`${binPath}.sha256`, 'utf8')
      assert.equal(sidecar.startsWith(hash), true)
    } finally {
      await closeServer(server)
    }
  })

  await runTest('mirror cannot override pinned checksum and unpinned mirror SHA256SUMS is rejected', async () => {
    const evilPayload = Buffer.from('evil-binary')
    const evilHash = sha256Hex(evilPayload)
    const goodPayload = Buffer.from('good-binary')
    const goodHash = sha256Hex(goodPayload)
    let mirrorSumsHits = 0
    const mirror = http.createServer((req, res) => {
      if (req.url === '/v1.1.0/SHA256SUMS.txt') {
        mirrorSumsHits++
        res.writeHead(200)
        res.end(`${evilHash}  whale-pet-win32-x64.exe\n`)
        return
      }
      if (req.url === '/v1.1.0/whale-pet-win32-x64.exe') {
        res.writeHead(200, { 'Content-Length': evilPayload.length })
        res.end(evilPayload)
        return
      }
      res.writeHead(404)
      res.end()
    })
    const official = http.createServer((req, res) => {
      if (req.url === '/v1.1.0/SHA256SUMS.txt') {
        res.writeHead(200)
        res.end(`${goodHash}  whale-pet-win32-x64.exe\n`)
        return
      }
      res.writeHead(404)
      res.end()
    })
    const m = await listenServer(mirror)
    const o = await listenServer(official)
    try {
      const pkgRoot = trackedTmp('dsh-pkg-')
      const cacheRoot = trackedTmp('dsh-cache-')
      // Case A: Pinned hash rejects evil mirror binary
      const pinnedRes = await ensureDesktopPetBinary({
        version: '1.1.0',
        platform: 'win32',
        arch: 'x64',
        pkgRoot,
        cacheRoot,
        releaseBaseUrl: m.url,
        officialReleaseBaseUrl: o.url,
        allowHttpLoopback: true,
        checksumsData: { schemaVersion: 1, releases: { '1.1.0': { 'whale-pet-win32-x64.exe': goodHash } } },
      })
      assert.equal(pinnedRes.ok, false)
      assert.equal(mirrorSumsHits, 0)
      assert.equal(existsSync(join(cacheRoot, 'v1.1.0', 'whale-pet-win32-x64.exe')), false)
      const leftover = existsSync(join(cacheRoot, 'v1.1.0')) ? readdirSync(join(cacheRoot, 'v1.1.0')) : []
      assert.deepEqual(leftover, [])

      // Case B: Unpinned pulls SHA256SUMS.txt from official ONLY (never mirror)
      const unpinnedRes = await ensureDesktopPetBinary({
        version: '1.1.0',
        platform: 'win32',
        arch: 'x64',
        pkgRoot,
        cacheRoot,
        releaseBaseUrl: m.url,
        officialReleaseBaseUrl: o.url,
        allowHttpLoopback: true,
        trustMirrorChecksums: false,
        checksumsData: { schemaVersion: 1, releases: { '1.1.0': {} } },
      })
      assert.equal(unpinnedRes.ok, false)
      assert.equal(mirrorSumsHits, 0)

      // Case C: Explicit trustMirrorChecksums=true allows mirror SHA256SUMS.txt
      const trustedMirrorRes = await ensureDesktopPetBinary({
        version: '1.1.0',
        platform: 'win32',
        arch: 'x64',
        pkgRoot,
        cacheRoot,
        releaseBaseUrl: m.url,
        officialReleaseBaseUrl: o.url,
        allowHttpLoopback: true,
        trustMirrorChecksums: true,
        checksumsData: { schemaVersion: 1, releases: { '1.1.0': {} } },
      })
      assert.equal(trustedMirrorRes.ok, true)
      assert.equal(mirrorSumsHits >= 1, true)
    } finally {
      await closeServer(mirror)
      await closeServer(official)
    }
  })

  await runTest('win32/arm64 falls back to whale-pet-win32-x64.exe on 404', async () => {
    const x64Payload = Buffer.from('MZ-fake-x64-exe')
    const x64Hash = sha256Hex(x64Payload)
    const server = http.createServer((req, res) => {
      if (req.url === '/v1.1.0/whale-pet-win32-arm64.exe') {
        res.writeHead(404)
        res.end()
        return
      }
      if (req.url === '/v1.1.0/whale-pet-win32-x64.exe') {
        res.writeHead(200, { 'Content-Length': x64Payload.length })
        res.end(x64Payload)
        return
      }
      res.writeHead(404)
      res.end()
    })
    const { url } = await listenServer(server)
    try {
      const pkgRoot = trackedTmp('dsh-pkg-')
      const cacheRoot = trackedTmp('dsh-cache-')
      const res = await ensureDesktopPetBinary({
        version: '1.1.0',
        platform: 'win32',
        arch: 'arm64',
        pkgRoot,
        cacheRoot,
        releaseBaseUrl: url,
        officialReleaseBaseUrl: url,
        allowHttpLoopback: true,
        checksumsData: {
          schemaVersion: 1,
          releases: {
            '1.1.0': {
              'whale-pet-win32-arm64.exe': 'f'.repeat(64),
              'whale-pet-win32-x64.exe': x64Hash,
            },
          },
        },
      })
      assert.equal(res.ok, true)
      assert.equal(res.source, 'download')
      assert.equal(res.executablePath, join(cacheRoot, 'v1.1.0', 'whale-pet-win32-x64.exe'))
    } finally {
      await closeServer(server)
    }
  })

  console.log('\n== 4. Cache Integrity, Symlink Defense, Dedup, URL Policy, Timeouts & Abort ==')

  await runTest('cache hit is re-verified; tampered cache (and forged sidecar) triggers re-download', async () => {
    const goodPayload = Buffer.from('authentic-pet-binary')
    const goodHash = sha256Hex(goodPayload)
    let downloadHits = 0
    const server = http.createServer((req, res) => {
      if (req.url === '/v1.1.0/SHA256SUMS.txt') {
        res.writeHead(200)
        res.end(`${goodHash}  whale-pet-win32-x64.exe\n`)
        return
      }
      if (req.url === '/v1.1.0/whale-pet-win32-x64.exe') {
        downloadHits++
        res.writeHead(200, { 'Content-Length': goodPayload.length })
        res.end(goodPayload)
        return
      }
      res.writeHead(404)
      res.end()
    })
    const { url } = await listenServer(server)
    try {
      const pkgRoot = trackedTmp('dsh-pkg-')
      const cacheRoot = trackedTmp('dsh-cache-')
      const opts = {
        version: '1.1.0',
        platform: 'win32',
        arch: 'x64',
        pkgRoot,
        cacheRoot,
        releaseBaseUrl: url,
        officialReleaseBaseUrl: url,
        allowHttpLoopback: true,
        checksumsData: { schemaVersion: 1, releases: { '1.1.0': {} } },
      }
      const r1 = await ensureDesktopPetBinary(opts)
      assert.equal(r1.ok, true)
      assert.equal(r1.source, 'download')
      assert.equal(downloadHits, 1)

      const r2 = await ensureDesktopPetBinary(opts)
      assert.equal(r2.ok, true)
      assert.equal(r2.source, 'cache')
      assert.equal(downloadHits, 1)

      // Attacker tampers BOTH cached file and local .sha256 sidecar!
      writeFileSync(r1.executablePath, 'forged-binary')
      writeFileSync(`${r1.executablePath}.sha256`, `${sha256Hex('forged-binary')}  whale-pet-win32-x64.exe\n`)
      const r3 = await ensureDesktopPetBinary(opts)
      assert.equal(r3.ok, true)
      assert.equal(r3.source, 'download')
      assert.equal(downloadHits, 2)
      assert.equal(readFileSync(r3.executablePath).equals(goodPayload), true)
    } finally {
      await closeServer(server)
    }
  })

  await runTest('rejects symlinks in cacheRoot, versionDir, and cached binary path', async () => {
    const pkgRoot = trackedTmp('dsh-pkg-')
    const realTarget = trackedTmp('dsh-real-')
    const payload = Buffer.from('bin')
    const hash = sha256Hex(payload)
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Length': payload.length })
      res.end(payload)
    })
    const { url } = await listenServer(server)
    try {
      const common = {
        version: '1.1.0',
        platform: 'win32',
        arch: 'x64',
        pkgRoot,
        releaseBaseUrl: url,
        officialReleaseBaseUrl: url,
        allowHttpLoopback: true,
        checksumsData: { schemaVersion: 1, releases: { '1.1.0': { 'whale-pet-win32-x64.exe': hash } } },
      }
      // 1) cacheRoot itself is a symlink
      const symCache = join(trackedTmp('dsh-sym-parent-'), 'bin')
      makeSymlink(realTarget, symCache, true)
      assert.equal((await ensureDesktopPetBinary({ ...common, cacheRoot: symCache })).ok, false)

      // 2) versionDir is a symlink
      const cache2 = trackedTmp('dsh-cache2-')
      makeSymlink(realTarget, join(cache2, 'v1.1.0'), true)
      assert.equal((await ensureDesktopPetBinary({ ...common, cacheRoot: cache2 })).ok, false)

      // 3) cached binary file is a symlink
      const cache3 = trackedTmp('dsh-cache3-')
      const vDir = join(cache3, 'v1.1.0')
      mkdirSync(vDir, { recursive: true })
      const victim = join(realTarget, 'victim')
      writeFileSync(victim, payload)
      makeSymlink(victim, join(vDir, 'whale-pet-win32-x64.exe'), false)
      const r3 = await ensureDesktopPetBinary({ ...common, cacheRoot: cache3 })
      assert.equal(r3.ok, false)
      assert.equal(lstatSync(join(vDir, 'whale-pet-win32-x64.exe')).isSymbolicLink(), true)
    } finally {
      await closeServer(server)
    }
  })

  await runTest('deduplicates concurrent downloads for the same asset', async () => {
    const payload = Buffer.from('shared-download-data')
    const hash = sha256Hex(payload)
    let hits = 0
    const server = http.createServer((req, res) => {
      if (req.url === '/v0.0.0-test/SHA256SUMS.txt') {
        res.writeHead(200)
        res.end(`${hash}  whale-pet-win32-x64.exe\n`)
        return
      }
      if (req.url === '/v0.0.0-test/whale-pet-win32-x64.exe') {
        hits++
        setTimeout(() => {
          res.writeHead(200, { 'Content-Length': payload.length })
          res.end(payload)
        }, 80)
        return
      }
      res.writeHead(404)
      res.end()
    })
    const { url } = await listenServer(server)
    try {
      const pkgRoot = trackedTmp('dsh-pkg-')
      const cacheRoot = trackedTmp('dsh-cache-')
      const opts = {
        version: '0.0.0-test',
        platform: 'win32',
        arch: 'x64',
        pkgRoot,
        cacheRoot,
        releaseBaseUrl: url,
        officialReleaseBaseUrl: url,
        allowHttpLoopback: true,
      }
      const results = await Promise.all([
        ensureDesktopPetBinary(opts),
        ensureDesktopPetBinary(opts),
        ensureDesktopPetBinary(opts),
      ])
      assert.equal(hits, 1)
      for (const r of results) assert.equal(r.ok, true)
    } finally {
      await closeServer(server)
    }
  })

  await runTest('aborted sole waiter evicts dedup entry and does not poison subsequent caller', async () => {
    const payload = Buffer.from('post-abort-retry-data')
    const hash = sha256Hex(payload)
    let hits = 0
    const server = http.createServer((req, res) => {
      if (req.url === '/v0.0.0-test/SHA256SUMS.txt') {
        res.writeHead(200)
        res.end(`${hash}  whale-pet-win32-x64.exe\n`)
        return
      }
      if (req.url === '/v0.0.0-test/whale-pet-win32-x64.exe') {
        hits++
        const currentHit = hits
        if (currentHit === 1) {
          // Hold first request open so waiter 1 aborts it
          req.on('close', () => { try { res.destroy() } catch {} })
          return
        }
        res.writeHead(200, { 'Content-Length': payload.length })
        res.end(payload)
        return
      }
      res.writeHead(404)
      res.end()
    })
    const { url } = await listenServer(server)
    try {
      const pkgRoot = trackedTmp('dsh-pkg-')
      const cacheRoot = trackedTmp('dsh-cache-')
      const opts = {
        version: '0.0.0-test',
        platform: 'win32',
        arch: 'x64',
        pkgRoot,
        cacheRoot,
        releaseBaseUrl: url,
        officialReleaseBaseUrl: url,
        allowHttpLoopback: true,
      }
      const ac1 = new AbortController()
      const p1 = ensureDesktopPetBinary({ ...opts, signal: ac1.signal })
      for (let i = 0; i < 40 && hits < 1; i++) {
        await new Promise((r) => setTimeout(r, 15))
      }
      assert.equal(hits, 1)
      ac1.abort()
      const r1 = await p1
      assert.equal(r1.ok, false)
      assert.match(String(r1.error || ''), /abort/i)

      // Immediately start waiter 2 — must NOT join aborted entry
      const r2 = await ensureDesktopPetBinary(opts)
      assert.equal(r2.ok, true, `Waiter 2 failed after waiter 1 abort: ${r2.error}`)
      assert.equal(hits, 2)
    } finally {
      await closeServer(server)
    }
  })

  await runTest('rejects ancestor symlink inside cache path (even when nested subdir exists)', async () => {
    const base = trackedTmp('dsh-anc-')
    const realTarget = trackedTmp('dsh-anc-real-')
    mkdirSync(join(realTarget, 'sub'), { recursive: true })
    const symAnc = join(base, 'sym-ancestor')
    makeSymlink(realTarget, symAnc, true)
    const nestedCacheRoot = join(symAnc, 'sub', 'bin')
    const res = await ensureDesktopPetBinary({
      version: '1.1.0',
      platform: 'win32',
      arch: 'x64',
      pkgRoot: trackedTmp('dsh-pkg-'),
      cacheRoot: nestedCacheRoot,
      releaseBaseUrl: 'http://127.0.0.1:1',
      officialReleaseBaseUrl: 'http://127.0.0.1:1',
      allowHttpLoopback: true,
      checksumsData: { schemaVersion: 1, releases: { '1.1.0': { 'whale-pet-win32-x64.exe': 'a'.repeat(64) } } },
    })
    assert.equal(res.ok, false)
    assert.match(String(res.error || ''), /symlink/i)
  })

  await runTest('verifies cached binary offline via local SHA256SUMS.txt in versionDir', async () => {
    const payload = Buffer.from('offline-cached-whale-bin')
    const hash = sha256Hex(payload)
    const pkgRoot = trackedTmp('dsh-pkg-')
    const cacheRoot = trackedTmp('dsh-offline-cache-')
    const versionDir = join(cacheRoot, 'v1.1.0')
    mkdirSync(versionDir, { recursive: true })
    const binPath = join(versionDir, 'whale-pet-win32-x64.exe')
    writeFileSync(binPath, payload)
    writeFileSync(join(versionDir, 'SHA256SUMS.txt'), `${hash}  whale-pet-win32-x64.exe\n`)

    // Point to closed port to simulate offline (ECONNREFUSED)
    const deadServer = http.createServer()
    const dead = await listenServer(deadServer)
    await closeServer(deadServer)

    const okRes = await ensureDesktopPetBinary({
      version: '1.1.0',
      platform: 'win32',
      arch: 'x64',
      pkgRoot,
      cacheRoot,
      releaseBaseUrl: dead.url,
      officialReleaseBaseUrl: dead.url,
      allowHttpLoopback: true,
      checksumsData: { schemaVersion: 1, releases: { '1.1.0': {} } },
    })
    assert.equal(okRes.ok, true, `Offline SHA256SUMS.txt verification failed: ${okRes.error}`)
    assert.equal(okRes.source, 'cache')
    assert.equal(okRes.executablePath, binPath)

    // Symlinked SHA256SUMS.txt must be rejected
    const outsideSums = join(trackedTmp('dsh-outside-sums-'), 'SHA256SUMS.txt')
    writeFileSync(outsideSums, `${hash}  whale-pet-win32-x64.exe\n`)
    rmSync(join(versionDir, 'SHA256SUMS.txt'))
    makeSymlink(outsideSums, join(versionDir, 'SHA256SUMS.txt'), false)
    const badRes = await ensureDesktopPetBinary({
      version: '1.1.0',
      platform: 'win32',
      arch: 'x64',
      pkgRoot,
      cacheRoot,
      releaseBaseUrl: dead.url,
      officialReleaseBaseUrl: dead.url,
      allowHttpLoopback: true,
      checksumsData: { schemaVersion: 1, releases: { '1.1.0': {} } },
    })
    assert.equal(badRes.ok, false)
  })

  await runTest('unpinned win32/arm64 falls back to win32/x64 via official SHA256SUMS.txt', async () => {
    const x64Payload = Buffer.from('MZ-unpinned-x64-fallback')
    const x64Hash = sha256Hex(x64Payload)
    const server = http.createServer((req, res) => {
      if (req.url === '/v1.1.0/SHA256SUMS.txt') {
        res.writeHead(200)
        res.end(`${'f'.repeat(64)}  whale-pet-win32-arm64.exe\n${x64Hash}  whale-pet-win32-x64.exe\n`)
        return
      }
      if (req.url === '/v1.1.0/whale-pet-win32-arm64.exe') {
        res.writeHead(404)
        res.end()
        return
      }
      if (req.url === '/v1.1.0/whale-pet-win32-x64.exe') {
        res.writeHead(200, { 'Content-Length': x64Payload.length })
        res.end(x64Payload)
        return
      }
      res.writeHead(404)
      res.end()
    })
    const { url } = await listenServer(server)
    try {
      const pkgRoot = trackedTmp('dsh-pkg-')
      const cacheRoot = trackedTmp('dsh-cache-')
      const res = await ensureDesktopPetBinary({
        version: '1.1.0',
        platform: 'win32',
        arch: 'arm64',
        pkgRoot,
        cacheRoot,
        releaseBaseUrl: url,
        officialReleaseBaseUrl: url,
        allowHttpLoopback: true,
        checksumsData: { schemaVersion: 1, releases: { '1.1.0': {} } },
      })
      assert.equal(res.ok, true, `Unpinned win32/arm64 fallback failed: ${res.error}`)
      assert.equal(res.source, 'download')
      assert.equal(res.executablePath, join(cacheRoot, 'v1.1.0', 'whale-pet-win32-x64.exe'))
    } finally {
      await closeServer(server)
    }
  })

  await runTest('blocks IPv6 and special-use IPv4 SSRF bypasses', async () => {
    const pkgRoot = trackedTmp('dsh-pkg-')
    const cacheRoot = trackedTmp('dsh-cache-')
    const blockedUrls = [
      'https://[::127.0.0.1]/x',
      'https://[64:ff9b::127.0.0.1]/x',
      'https://[2002:7f00:1::]/x',
      'https://[fec0::1]/x',
      'https://[100::1]/x',
      'https://[0:0:0:0:0:0:0:1]/x',
      'https://[2001:db8::1]/x',
      'https://[2001:0000::1]/x',
      'https://[64:ff9b:1::1]/x',
      'https://[::ffff:0:127.0.0.1]/x',
      'https://192.0.0.1/x',
      'https://192.0.2.1/x',
      'https://198.18.0.1/x',
      'https://198.51.100.1/x',
      'https://203.0.113.1/x',
      'https://100.64.0.1/x',
      'https://0.0.0.1/x',
      'https://224.0.0.1/x',
      'https://240.0.0.1/x',
      'https://[fe80::1]/x',
      'https://[fc00::1]/x',
      'https://0xa9fea9fe../x',
      'https://127.1../x',
      'https://0177.0.0.1../x',
      'https://.example.com/x',
      'https://a..b.example.com/x',
    ]
    for (const badUrl of blockedUrls) {
      const res = await ensureDesktopPetBinary({
        version: '1.1.0',
        platform: 'win32',
        arch: 'x64',
        pkgRoot,
        cacheRoot,
        releaseBaseUrl: badUrl,
        officialReleaseBaseUrl: badUrl,
        allowHttpLoopback: false,
        checksumsData: { schemaVersion: 1, releases: { '1.1.0': { 'whale-pet-win32-x64.exe': 'a'.repeat(64) } } },
      })
      assert.equal(res.ok, false, `Expected SSRF URL to be blocked: ${badUrl}`)
      assert.match(String(res.error || ''), /refusing|private|loopback/i, `Unexpected error for ${badUrl}: ${res.error}`)
    }
    const zeroPortRes = await ensureDesktopPetBinary({
      version: '1.1.0',
      platform: 'win32',
      arch: 'x64',
      pkgRoot,
      cacheRoot,
      releaseBaseUrl: 'https://example.com:0/x',
      officialReleaseBaseUrl: 'https://example.com:0/x',
      allowHttpLoopback: false,
      checksumsData: { schemaVersion: 1, releases: { '1.1.0': { 'whale-pet-win32-x64.exe': 'a'.repeat(64) } } },
    })
    assert.equal(zeroPortRes.ok, false, 'Expected explicit port :0 to be blocked')
    assert.match(String(zeroPortRes.error || ''), /port/i, `Unexpected error for port :0: ${zeroPortRes.error}`)
  })

  await runTest('rejects explicit port :0 in HTTPS_PROXY', async () => {
    const prevHttpsProxy = process.env.HTTPS_PROXY
    const prevHttpProxy = process.env.HTTP_PROXY
    const prevNoProxy = process.env.NO_PROXY
    process.env.HTTPS_PROXY = 'http://127.0.0.1:0'
    delete process.env.HTTP_PROXY
    delete process.env.NO_PROXY
    try {
      const res = await ensureDesktopPetBinary({
        version: '1.1.0',
        platform: 'win32',
        arch: 'x64',
        pkgRoot: trackedTmp('dsh-pkg-'),
        cacheRoot: trackedTmp('dsh-cache-'),
        releaseBaseUrl: 'https://example.com/releases',
        officialReleaseBaseUrl: 'https://example.com/releases',
        allowHttpLoopback: false,
        checksumsData: { schemaVersion: 1, releases: { '1.1.0': { 'whale-pet-win32-x64.exe': 'a'.repeat(64) } } },
      })
      assert.equal(res.ok, false, 'Expected proxy port :0 to be rejected')
      assert.match(String(res.error || ''), /port/i, `Unexpected error for proxy port :0: ${res.error}`)
    } finally {
      if (prevHttpsProxy === undefined) delete process.env.HTTPS_PROXY
      else process.env.HTTPS_PROXY = prevHttpsProxy
      if (prevHttpProxy === undefined) delete process.env.HTTP_PROXY
      else process.env.HTTP_PROXY = prevHttpProxy
      if (prevNoProxy === undefined) delete process.env.NO_PROXY
      else process.env.NO_PROXY = prevNoProxy
    }
  })

  await runTest('win32/arm64 uses pinned whale-pet-win32-x64.exe even when officialReleaseBaseUrl is unreachable', async () => {
    const x64Payload = Buffer.from('MZ-pinned-x64-offline-official')
    const x64Hash = sha256Hex(x64Payload)
    const deadServer = http.createServer()
    const dead = await listenServer(deadServer)
    await closeServer(deadServer)
    const mirror = http.createServer((req, res) => {
      if (req.url === '/v1.1.0/whale-pet-win32-x64.exe') {
        res.writeHead(200, { 'Content-Length': x64Payload.length })
        res.end(x64Payload)
        return
      }
      res.writeHead(404)
      res.end()
    })
    const m = await listenServer(mirror)
    try {
      const pkgRoot = trackedTmp('dsh-pkg-')
      const cacheRoot = trackedTmp('dsh-cache-')
      const res = await ensureDesktopPetBinary({
        version: '1.1.0',
        platform: 'win32',
        arch: 'arm64',
        pkgRoot,
        cacheRoot,
        releaseBaseUrl: m.url,
        officialReleaseBaseUrl: dead.url,
        allowHttpLoopback: true,
        checksumsData: {
          schemaVersion: 1,
          releases: {
            '1.1.0': {
              'whale-pet-win32-x64.exe': x64Hash,
            },
          },
        },
      })
      assert.equal(res.ok, true, `Pinned win32/arm64 fallback failed: ${res.error}`)
      assert.equal(res.source, 'download')
      assert.equal(res.executablePath, join(cacheRoot, 'v1.1.0', 'whale-pet-win32-x64.exe'))
      assert.equal(readFileSync(res.executablePath).equals(x64Payload), true)
    } finally {
      await closeServer(mirror)
    }
  })

  await runTest('rejects malformed percent-encoded HTTPS_PROXY credentials with DownloadSecurityError', async () => {
    const prevHttpsProxy = process.env.HTTPS_PROXY
    const prevHttpProxy = process.env.HTTP_PROXY
    const prevNoProxy = process.env.NO_PROXY
    process.env.HTTPS_PROXY = 'http://user%ZZ:pass@127.0.0.1:47998'
    delete process.env.HTTP_PROXY
    delete process.env.NO_PROXY
    try {
      const res = await ensureDesktopPetBinary({
        version: '1.1.0',
        platform: 'win32',
        arch: 'x64',
        pkgRoot: trackedTmp('dsh-pkg-'),
        cacheRoot: trackedTmp('dsh-cache-'),
        releaseBaseUrl: 'https://example.com/releases',
        officialReleaseBaseUrl: 'https://example.com/releases',
        allowHttpLoopback: false,
        checksumsData: { schemaVersion: 1, releases: { '1.1.0': { 'whale-pet-win32-x64.exe': 'a'.repeat(64) } } },
      })
      assert.equal(res.ok, false)
      assert.match(String(res.error || ''), /percent-encoding/i)
      assert.doesNotMatch(String(res.error || ''), /URI malformed/i)
    } finally {
      if (prevHttpsProxy === undefined) delete process.env.HTTPS_PROXY
      else process.env.HTTPS_PROXY = prevHttpsProxy
      if (prevHttpProxy === undefined) delete process.env.HTTP_PROXY
      else process.env.HTTP_PROXY = prevHttpProxy
      if (prevNoProxy === undefined) delete process.env.NO_PROXY
      else process.env.NO_PROXY = prevNoProxy
    }
  })

  await runTest('URL policy blocks http:// when disallowed, localhost, credentials, and HTTPS->HTTP downgrade', async () => {
    const pkgRoot = trackedTmp('dsh-pkg-')
    const cacheRoot = trackedTmp('dsh-cache-')
    const baseOpts = {
      version: '1.1.0',
      platform: 'win32',
      arch: 'x64',
      pkgRoot,
      cacheRoot,
      checksumsData: { schemaVersion: 1, releases: { '1.1.0': { 'whale-pet-win32-x64.exe': 'a'.repeat(64) } } },
    }
    assert.equal((await ensureDesktopPetBinary({ ...baseOpts, releaseBaseUrl: 'http://127.0.0.1:47999', allowHttpLoopback: false })).ok, false)
    assert.equal((await ensureDesktopPetBinary({ ...baseOpts, releaseBaseUrl: 'http://localhost:47999', allowHttpLoopback: true })).ok, false)
    assert.equal((await ensureDesktopPetBinary({ ...baseOpts, releaseBaseUrl: 'https://user:pass@github.com/org/repo/releases/download' })).ok, false)
    assert.equal((await ensureDesktopPetBinary({ ...baseOpts, releaseBaseUrl: 'https://127.0.0.1:47999', allowHttpLoopback: false })).ok, false)

    // Real HTTPS -> HTTP redirect downgrade check using ephemeral self-signed cert in a child process with NODE_EXTRA_CA_CERTS
    const certDir = trackedTmp('dsh-cert-')
    const opensslBin = resolveOpensslBin()
    let hasOpenssl = Boolean(opensslBin)
    if (hasOpenssl) {
      try {
        execFileSync(opensslBin, [
          'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
          '-keyout', join(certDir, 'key.pem'),
          '-out', join(certDir, 'cert.pem'),
          '-days', '1',
          '-subj', '/CN=127.0.0.1',
          '-addext', 'subjectAltName=IP:127.0.0.1',
        ], { stdio: 'ignore' })
      } catch {
        hasOpenssl = false
      }
    }
    if (!hasOpenssl) {
      if (process.env.CI === 'true') {
        assert.fail('openssl is required in CI for HTTPS->HTTP redirect downgrade test')
      }
      console.warn('    [WARN] openssl unavailable — skipping HTTPS->HTTP redirect downgrade test')
    } else {
      let httpReached = false
      const httpTarget = http.createServer((req, res) => {
        httpReached = true
        res.writeHead(200)
        res.end('downgraded!')
      })
      const ht = await listenServer(httpTarget)
      const httpsServer = https.createServer({
        key: readFileSync(join(certDir, 'key.pem')),
        cert: readFileSync(join(certDir, 'cert.pem')),
      }, (req, res) => {
        res.writeHead(302, { Location: `${ht.url}/v1.1.0/whale-pet-win32-x64.exe` })
        res.end()
      })
      const hs = await listenServer(httpsServer)
      try {
        const script = `
          import { ensureDesktopPetBinary } from ${JSON.stringify(DOWNLOADER_MODULE_URL)};
          const res = await ensureDesktopPetBinary({
            version: '1.1.0',
            platform: 'win32',
            arch: 'x64',
            pkgRoot: ${JSON.stringify(pkgRoot)},
            cacheRoot: ${JSON.stringify(cacheRoot)},
            releaseBaseUrl: ${JSON.stringify(`https://127.0.0.1:${hs.port}`)},
            officialReleaseBaseUrl: ${JSON.stringify(`https://127.0.0.1:${hs.port}`)},
            allowHttpLoopback: true,
            timeoutMs: 4000,
            checksumsData: { schemaVersion: 1, releases: { '1.1.0': { 'whale-pet-win32-x64.exe': ${JSON.stringify(sha256Hex('downgraded!'))} } } },
          });
          console.log(JSON.stringify(res));
        `
        const { stdout: out } = await runNodeAsync(['--input-type=module', '-e', script], {
          ...process.env,
          NODE_EXTRA_CA_CERTS: join(certDir, 'cert.pem'),
        })
        const parsed = JSON.parse(out.trim())
        assert.equal(parsed.ok, false, `Expected downgrade failure, got: ${out}`)
        assert.equal(httpReached, false)
        assert.match(String(parsed.error || ''), /downgrade|https/i)
      } finally {
        await closeServer(httpsServer)
        await closeServer(httpTarget)
      }
    }
  })

  await runTest('enforces max redirects, cross-origin redirect, wall-clock timeout, and 64 MB size cap', async () => {
    // Redirect loop > 5
    const loopServer = http.createServer((req, res) => {
      res.writeHead(302, { Location: req.url })
      res.end()
    })
    const ls = await listenServer(loopServer)
    // Slow trickle server
    const slowServer = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      res.write('partial')
      // Intentionally never ends
    })
    const ss = await listenServer(slowServer)
    // Oversize Content-Length server
    const bigServer = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Length': String(65 * 1024 * 1024) })
      res.end()
    })
    const bs = await listenServer(bigServer)
    // Cross-origin redirect target
    const redirPayload = Buffer.from('redirected-ok')
    const redirHash = sha256Hex(redirPayload)
    const redirTarget = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Length': redirPayload.length })
      res.end(redirPayload)
    })
    const rt = await listenServer(redirTarget)
    const redirSource = http.createServer((req, res) => {
      res.writeHead(302, { Location: `${rt.url}/v1.1.0/whale-pet-win32-x64.exe` })
      res.end()
    })
    const rs = await listenServer(redirSource)
    try {
      const pkgRoot = trackedTmp('dsh-pkg-')
      const common = {
        version: '1.1.0',
        platform: 'win32',
        arch: 'x64',
        pkgRoot,
        allowHttpLoopback: true,
        checksumsData: { schemaVersion: 1, releases: { '1.1.0': { 'whale-pet-win32-x64.exe': redirHash } } },
      }
      const redirRes = await ensureDesktopPetBinary({ ...common, cacheRoot: trackedTmp('dsh-c-redir-'), releaseBaseUrl: rs.url, officialReleaseBaseUrl: rs.url })
      assert.equal(redirRes.ok, true, `Cross-origin redirect failed: ${redirRes.error}`)

      const loopRes = await ensureDesktopPetBinary({ ...common, cacheRoot: trackedTmp('dsh-c-loop-'), releaseBaseUrl: ls.url, officialReleaseBaseUrl: ls.url })
      assert.equal(loopRes.ok, false)

      const t0 = Date.now()
      const slowRes = await ensureDesktopPetBinary({ ...common, cacheRoot: trackedTmp('dsh-c-slow-'), releaseBaseUrl: ss.url, officialReleaseBaseUrl: ss.url, timeoutMs: 250 })
      const elapsed = Date.now() - t0
      assert.equal(slowRes.ok, false)
      assert.equal(elapsed < 2500, true, `timeout took too long: ${elapsed}ms`)

      const bigRes = await ensureDesktopPetBinary({ ...common, cacheRoot: trackedTmp('dsh-c-big-'), releaseBaseUrl: bs.url, officialReleaseBaseUrl: bs.url })
      assert.equal(bigRes.ok, false)
      assert.match(String(bigRes.error || ''), /size|large|64/i)
    } finally {
      await closeServer(redirSource)
      await closeServer(redirTarget)
      await closeServer(loopServer)
      await closeServer(slowServer)
      await closeServer(bigServer)
    }
  })

  await runTest('supports AbortSignal cancellation without cancelling sibling waiter', async () => {
    const payload = Buffer.from('abort-safe-binary')
    const hash = sha256Hex(payload)
    let releaseResponse = null
    const server = http.createServer((req, res) => {
      if (req.url === '/v0.0.0-test/SHA256SUMS.txt') {
        res.writeHead(200)
        res.end(`${hash}  whale-pet-win32-x64.exe\n`)
        return
      }
      releaseResponse = () => {
        res.writeHead(200, { 'Content-Length': payload.length })
        res.end(payload)
      }
    })
    const { url } = await listenServer(server)
    try {
      const pkgRoot = trackedTmp('dsh-pkg-')
      const cacheRoot = trackedTmp('dsh-cache-')
      const ac1 = new AbortController()
      const ac2 = new AbortController()
      const opts = {
        version: '0.0.0-test',
        platform: 'win32',
        arch: 'x64',
        pkgRoot,
        cacheRoot,
        releaseBaseUrl: url,
        officialReleaseBaseUrl: url,
        allowHttpLoopback: true,
      }
      const p1 = ensureDesktopPetBinary({ ...opts, signal: ac1.signal })
      const p2 = ensureDesktopPetBinary({ ...opts, signal: ac2.signal })
      const deadline = Date.now() + 2000
      while (releaseResponse === null && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10))
      }
      assert.equal(typeof releaseResponse, 'function', 'Timed out waiting for mock server to receive request')
      ac1.abort()
      const r1 = await p1
      assert.equal(r1.ok, false)
      assert.match(String(r1.error || ''), /abort/i)
      releaseResponse()
      const r2 = await p2
      assert.equal(r2.ok, true)
    } finally {
      await closeServer(server)
    }
  })

  await runTest('supports HTTPS_PROXY CONNECT tunnel', async () => {
    const certDir = trackedTmp('dsh-proxy-cert-')
    const opensslBin = resolveOpensslBin()
    let hasOpenssl = Boolean(opensslBin)
    if (hasOpenssl) {
      try {
        execFileSync(opensslBin, [
          'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
          '-keyout', join(certDir, 'key.pem'),
          '-out', join(certDir, 'cert.pem'),
          '-days', '1',
          '-subj', '/CN=proxy-only.invalid',
          '-addext', 'subjectAltName=DNS:proxy-only.invalid',
        ], { stdio: 'ignore' })
      } catch {
        hasOpenssl = false
      }
    }
    if (!hasOpenssl) {
      if (process.env.CI === 'true') {
        assert.fail('openssl is required in CI for HTTPS_PROXY CONNECT tunnel test')
      }
      console.warn('    [WARN] openssl unavailable — skipping HTTPS_PROXY CONNECT tunnel test')
      return
    }
    const payload = Buffer.from('via-connect-proxy')
    const hash = sha256Hex(payload)
    const httpsServer = https.createServer({
      key: readFileSync(join(certDir, 'key.pem')),
      cert: readFileSync(join(certDir, 'cert.pem')),
    }, (req, res) => {
      res.writeHead(200, { 'Content-Length': payload.length })
      res.end(payload)
    })
    const hs = await listenServer(httpsServer)
    let connectCalled = false
    let connectAuthority = ''
    let proxyBytesToTarget = 0
    let proxyBytesFromTarget = 0
    const openTunnelSockets = []
    const proxyServer = http.createServer()
    proxyServer.on('connect', (req, clientSocket, head) => {
      openTunnelSockets.push(clientSocket)
      connectCalled = true
      connectAuthority = String(req.url || '')
      // Route the unresolvable RFC 2606 host strictly inside the proxy so direct connections cannot pass.
      assert.equal(connectAuthority, 'proxy-only.invalid:443')
      const targetSocket = net.connect(hs.port, '127.0.0.1', () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length) {
          proxyBytesToTarget += head.length
          targetSocket.write(head)
        }
        clientSocket.on('data', (chunk) => { proxyBytesToTarget += chunk.length })
        targetSocket.on('data', (chunk) => { proxyBytesFromTarget += chunk.length })
        targetSocket.pipe(clientSocket)
        clientSocket.pipe(targetSocket)
      })
      openTunnelSockets.push(targetSocket)
      targetSocket.on('error', () => clientSocket.destroy())
      clientSocket.on('error', () => targetSocket.destroy())
    })
    const ps = await listenServer(proxyServer)
    try {
      const pkgRoot = trackedTmp('dsh-pkg-')
      const cacheRoot = trackedTmp('dsh-cache-')
      const script = `
        import { ensureDesktopPetBinary } from ${JSON.stringify(DOWNLOADER_MODULE_URL)};
        const res = await ensureDesktopPetBinary({
          version: '1.1.0',
          platform: 'win32',
          arch: 'x64',
          pkgRoot: ${JSON.stringify(pkgRoot)},
          cacheRoot: ${JSON.stringify(cacheRoot)},
          releaseBaseUrl: 'https://proxy-only.invalid',
          officialReleaseBaseUrl: 'https://proxy-only.invalid',
          allowHttpLoopback: false,
          timeoutMs: 4000,
          checksumsData: { schemaVersion: 1, releases: { '1.1.0': { 'whale-pet-win32-x64.exe': ${JSON.stringify(hash)} } } },
        });
        console.log(JSON.stringify(res));
      `
      const { stdout: out } = await runNodeAsync(['--input-type=module', '-e', script], {
        ...process.env,
        NODE_EXTRA_CA_CERTS: join(certDir, 'cert.pem'),
        HTTPS_PROXY: ps.url,
        NO_PROXY: '',
      })
      const parsed = JSON.parse(out.trim())
      assert.equal(parsed.ok, true, `Proxy CONNECT failed: ${parsed.error}`)
      assert.equal(connectCalled, true)
      assert.equal(connectAuthority, 'proxy-only.invalid:443')
      assert.equal(proxyBytesToTarget > 0, true, 'Expected client bytes forwarded through CONNECT proxy')
      assert.equal(proxyBytesFromTarget > 0, true, 'Expected target bytes forwarded through CONNECT proxy')

      // Scheme-less HTTPS_PROXY (host:port) must also work seamlessly
      const makeProxyScript = (cRoot) => `
        import { ensureDesktopPetBinary } from ${JSON.stringify(DOWNLOADER_MODULE_URL)};
        const res = await ensureDesktopPetBinary({
          version: '1.1.0',
          platform: 'win32',
          arch: 'x64',
          pkgRoot: ${JSON.stringify(pkgRoot)},
          cacheRoot: ${JSON.stringify(cRoot)},
          releaseBaseUrl: 'https://proxy-only.invalid',
          officialReleaseBaseUrl: 'https://proxy-only.invalid',
          allowHttpLoopback: false,
          timeoutMs: 4000,
          checksumsData: { schemaVersion: 1, releases: { '1.1.0': { 'whale-pet-win32-x64.exe': ${JSON.stringify(hash)} } } },
        });
        console.log(JSON.stringify(res));
      `
      const schemelessHostPort = `127.0.0.1:${ps.port}`
      const { stdout: out2 } = await runNodeAsync(['--input-type=module', '-e', makeProxyScript(trackedTmp('dsh-cache-p2-'))], {
        ...process.env,
        NODE_EXTRA_CA_CERTS: join(certDir, 'cert.pem'),
        HTTPS_PROXY: schemelessHostPort,
        NO_PROXY: '1.1.1.1,*.other.invalid',
      })
      const parsed2 = JSON.parse(out2.trim())
      assert.equal(parsed2.ok, true, `Scheme-less HTTPS_PROXY CONNECT failed: ${parsed2.error}`)

      // NO_PROXY wildcard (*.invalid) must bypass proxy (and fail to connect directly to .invalid)
      const { stdout: out3 } = await runNodeAsync(['--input-type=module', '-e', makeProxyScript(trackedTmp('dsh-cache-p3-'))], {
        ...process.env,
        NODE_EXTRA_CA_CERTS: join(certDir, 'cert.pem'),
        HTTPS_PROXY: schemelessHostPort,
        NO_PROXY: '*.invalid',
      })
      const parsed3 = JSON.parse(out3.trim())
      assert.equal(parsed3.ok, false, 'Expected NO_PROXY=*.invalid to bypass proxy for proxy-only.invalid')
    } finally {
      for (const sock of openTunnelSockets) {
        try { sock.destroy() } catch {}
      }
      await closeServer(proxyServer)
      await closeServer(httpsServer)
    }
  })

  console.log('\n== 5. Cordis Plugin Platform Support & Teardown Race ==')

  await runTest('checkPlatformSupport rejects Intel Mac, Linux, and unsupported win32 arches', () => {
    const intel = checkPlatformSupport('darwin', 'x64')
    assert.equal(intel.supported, false)
    assert.match(intel.message, /Apple Silicon/)
    assert.match(intel.message, /Intel Mac/)
    assert.equal(checkPlatformSupport('darwin', 'arm64').supported, true)
    assert.equal(checkPlatformSupport('darwin', 'arm64').kind, 'macos-swift')
    assert.equal(checkPlatformSupport('win32', 'x64').supported, true)
    assert.equal(checkPlatformSupport('win32', 'x64').kind, 'tauri-desktop')
    assert.equal(checkPlatformSupport('win32', 'arm64').supported, true)
    assert.equal(checkPlatformSupport('win32', 'arm64').kind, 'tauri-desktop')
    const linuxX64 = checkPlatformSupport('linux', 'x64')
    assert.equal(linuxX64.supported, false)
    assert.equal(linuxX64.kind, 'unsupported-platform')
    assert.match(linuxX64.message, /linux\/x64/)
    assert.equal(checkPlatformSupport('linux', 'arm64').supported, false)
    assert.equal(checkPlatformSupport('linux', 'riscv64').supported, false)
    assert.equal(checkPlatformSupport('win32', 'ia32').supported, false)
    assert.equal(checkPlatformSupport('linux', 'ia32').supported, false)
  })

  await runTest('apply() returns early on darwin/x64 and linux/x64 without binding bridge or listeners', async () => {
    const warnings = []
    let listenCalls = 0
    let effectCalls = 0
    const fakeCtx = {
      logger: { warn: (m) => warnings.push(m), info() {}, error() {} },
      on() { listenCalls++ },
      effect() { effectCalls++ },
      inject() {},
    }
    const unusedPort = await getFreePort()
    plugin.apply(fakeCtx, { _platform: 'darwin', _arch: 'x64', port: unusedPort, autoLaunchNative: true })
    plugin.apply(fakeCtx, { _platform: 'linux', _arch: 'x64', port: unusedPort, autoLaunchNative: true })
    assert.equal(listenCalls, 0)
    assert.equal(effectCalls, 0)
    assert.equal(warnings.some((w) => w.includes('Apple Silicon') && w.includes('x64')), true)
    assert.equal(warnings.some((w) => w.includes('linux/x64')), true)
  })

  await runTest('apply() aborts in-flight download on ctx.effect teardown and spawns no orphan', async () => {
    const cacheRoot = trackedTmp('dsh-teardown-cache-')
    const markerFile = join(cacheRoot, 'orphan-spawned.txt')
    const mockExe = Buffer.from(`#!/bin/sh\necho spawned > "${markerFile}"\n`)
    const mockHash = sha256Hex(mockExe)
    let delayedRes = null
    let binaryRequested = false
    const server = http.createServer((req, res) => {
      if (req.url === '/v0.0.0-test/SHA256SUMS.txt') {
        res.writeHead(200)
        res.end(`${mockHash}  whale-pet-win32-x64.exe\n`)
        return
      }
      if (req.url === '/v0.0.0-test/whale-pet-win32-x64.exe') {
        binaryRequested = true
        delayedRes = () => {
          res.writeHead(200, { 'Content-Length': mockExe.length })
          res.end(mockExe)
        }
        return
      }
      res.writeHead(404)
      res.end()
    })
    const { url } = await listenServer(server)
    const savedEnv = {
      DSH_WHALE_PET_RELEASE_BASE_URL: process.env.DSH_WHALE_PET_RELEASE_BASE_URL,
      DSH_WHALE_PET_ALLOW_HTTP_LOOPBACK: process.env.DSH_WHALE_PET_ALLOW_HTTP_LOOPBACK,
      DSH_WHALE_PET_TRUST_MIRROR_CHECKSUMS: process.env.DSH_WHALE_PET_TRUST_MIRROR_CHECKSUMS,
    }
    process.env.DSH_WHALE_PET_RELEASE_BASE_URL = url
    process.env.DSH_WHALE_PET_ALLOW_HTTP_LOOPBACK = '1'
    process.env.DSH_WHALE_PET_TRUST_MIRROR_CHECKSUMS = '1'
    const disposers = []
    try {
      const fakeCtx = {
        logger: { warn() {}, info() {}, error() {} },
        on() {},
        inject() {},
        effect(fn) {
          const d = fn()
          if (typeof d === 'function') disposers.push(d)
        },
      }
      const bridgePort = await getFreePort()
      const pushPort = await getFreePort()
      plugin.apply(fakeCtx, {
        _platform: 'win32',
        _arch: 'x64',
        _version: '0.0.0-test',
        port: bridgePort,
        petPushPort: pushPort,
        cacheRoot,
        autoLaunchNative: true,
      })
      for (let i = 0; i < 40 && !binaryRequested; i++) {
        await new Promise((r) => setTimeout(r, 25))
      }
      assert.equal(binaryRequested, true)
      for (const d of disposers) d()
      delayedRes?.()
      await new Promise((r) => setTimeout(r, 200))
      assert.equal(existsSync(markerFile), false, 'Orphan pet process must NOT spawn after teardown!')
    } finally {
      for (const d of disposers) try { d() } catch {}
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      await closeServer(server)
    }
  })

  console.log('\n== 6. Windows Proxy, DNS Fake-IP, Mirrors, Retries, Idle Timeout, Junctions & Diagnostics ==')

  await runTest('treats empty/whitespace env vars as unset and honors DSH_HOME for default cacheRoot', async () => {
    const payload = Buffer.from('MZ-dsh-home-binary')
    const hash = sha256Hex(payload)
    let seenUserAgent = ''
    const server = http.createServer((req, res) => {
      seenUserAgent = String(req.headers['user-agent'] || '')
      if (req.url === '/v1.1.1/whale-pet-win32-x64.exe') {
        res.writeHead(200, { 'Content-Length': payload.length })
        res.end(payload)
        return
      }
      res.writeHead(404)
      res.end()
    })
    const { url } = await listenServer(server)
    const dshHome = trackedTmp('dsh-home-env-')
    const saved = {
      DSH_HOME: process.env.DSH_HOME,
      DSH_WHALE_PET_CACHE_DIR: process.env.DSH_WHALE_PET_CACHE_DIR,
      DSH_WHALE_PET_RELEASE_BASE_URL: process.env.DSH_WHALE_PET_RELEASE_BASE_URL,
      DSH_WHALE_PET_DISABLE_MIRROR_FALLBACK: process.env.DSH_WHALE_PET_DISABLE_MIRROR_FALLBACK,
    }
    try {
      // Empty/whitespace DSH_WHALE_PET_CACHE_DIR must fall back to join(DSH_HOME, 'whale-pet', 'bin')
      process.env.DSH_HOME = `  ${dshHome}  `
      process.env.DSH_WHALE_PET_CACHE_DIR = '   '
      process.env.DSH_WHALE_PET_RELEASE_BASE_URL = url
      const res = await ensureDesktopPetBinary({
        version: '1.1.1',
        platform: 'win32',
        arch: 'x64',
        pkgRoot: trackedTmp('dsh-pkg-'),
        releaseBaseUrl: '   ',
        officialReleaseBaseUrl: url,
        allowHttpLoopback: true,
        checksumsData: { schemaVersion: 1, releases: { '1.1.1': { 'whale-pet-win32-x64.exe': hash } } },
      })
      assert.equal(res.ok, true, `Expected DSH_HOME download to succeed: ${res.error}`)
      assert.equal(res.executablePath, join(dshHome, 'whale-pet', 'bin', 'v1.1.1', 'whale-pet-win32-x64.exe'))
      assert.equal(seenUserAgent, 'dsh-whale-pet-downloader/1.1.1')

      // Empty/whitespace DSH_WHALE_PET_RELEASE_BASE_URL must fall back to OFFICIAL_RELEASE_BASE (not "")
      process.env.DSH_WHALE_PET_RELEASE_BASE_URL = '   '
      process.env.DSH_WHALE_PET_DISABLE_MIRROR_FALLBACK = '1'
      const events = []
      const ac = new AbortController()
      const emptyBaseRes = await ensureDesktopPetBinary({
        version: '1.1.1',
        platform: 'win32',
        arch: 'x64',
        pkgRoot: trackedTmp('dsh-pkg-'),
        cacheRoot: trackedTmp('dsh-empty-base-cache-'),
        allowHttpLoopback: false,
        signal: ac.signal,
        checksumsData: { schemaVersion: 1, releases: { '1.1.1': { 'whale-pet-win32-x64.exe': hash } } },
        onDiagnostic(ev) {
          events.push(ev)
          if (ev.stage === 'download-start') ac.abort()
        },
      })
      assert.equal(emptyBaseRes.ok, false)
      const startEv = events.find((e) => e.stage === 'download-start')
      assert.ok(startEv, 'Expected download-start diagnostic event')
      assert.equal(
        startEv.detail?.url,
        `${OFFICIAL_RELEASE_BASE}/v1.1.1/whale-pet-win32-x64.exe`,
      )
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      await closeServer(server)
    }
  })

  await runTest('parseWindowsRegistryProxyOutput and resolveWindowsSystemProxy handle enable, formats, and overrides', () => {
    assert.equal(typeof downloader.parseWindowsRegistryProxyOutput, 'function')
    assert.equal(typeof downloader.resolveWindowsSystemProxy, 'function')

    const disabledReg = [
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      '    ProxyEnable    REG_DWORD    0x0',
      '    ProxyServer    REG_SZ    127.0.0.1:7890',
    ].join('\r\n')
    const parsedDisabled = downloader.parseWindowsRegistryProxyOutput(disabledReg)
    assert.equal(parsedDisabled.enabled, false)
    assert.equal(downloader.resolveWindowsSystemProxy('https://github.com/a', disabledReg), null)

    const bareReg = [
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      '    ProxyEnable    REG_DWORD    0x1',
      '    ProxyServer    REG_SZ    127.0.0.1:7890',
      '    ProxyOverride    REG_SZ    localhost;127.*;*.corp.local;<local>',
    ].join('\r\n')
    assert.equal(
      downloader.resolveWindowsSystemProxy('https://github.com/jucide/dsh-whale-pet', bareReg),
      'http://127.0.0.1:7890',
    )
    assert.equal(downloader.resolveWindowsSystemProxy('http://intranet/pkg', bareReg), null)
    assert.equal(downloader.resolveWindowsSystemProxy('https://localhost/pkg', bareReg), null)
    assert.equal(downloader.resolveWindowsSystemProxy('http://127.0.0.1:8080/pkg', bareReg), null)
    assert.equal(downloader.resolveWindowsSystemProxy('https://api.corp.local/pkg', bareReg), null)
    assert.equal(
      downloader.resolveWindowsSystemProxy('https://notcorp.local/pkg', bareReg),
      'http://127.0.0.1:7890',
    )

    const schemeReg = [
      '    ProxyEnable    REG_DWORD    1',
      '    ProxyServer    REG_SZ    http://127.0.0.1:7899',
    ].join('\n')
    assert.equal(
      downloader.resolveWindowsSystemProxy('https://github.com/x', schemeReg),
      'http://127.0.0.1:7899',
    )

    const protoMapReg = [
      '    ProxyEnable    REG_DWORD    0x1',
      '    ProxyServer    REG_SZ    http=127.0.0.1:7890;https=127.0.0.1:7891',
    ].join('\r\n')
    assert.equal(
      downloader.resolveWindowsSystemProxy('http://example.com/a', protoMapReg),
      'http://127.0.0.1:7890',
    )
    assert.equal(
      downloader.resolveWindowsSystemProxy('https://github.com/a', protoMapReg),
      'http://127.0.0.1:7891',
    )
  })

  await runTest('supports ALL_PROXY, rejects socks* with Chinese hint, uses _readWindowsSystemProxy, and never leaks proxy credentials', async () => {
    const payload = Buffer.from('MZ-win-proxy-ok')
    const hash = sha256Hex(payload)
    let forwardAuthHeader = ''
    let forwardHits = 0
    const targetServer = http.createServer((req, res) => {
      if (req.url === '/v1.1.1/whale-pet-win32-x64.exe') {
        res.writeHead(200, { 'Content-Length': payload.length })
        res.end(payload)
        return
      }
      res.writeHead(404)
      res.end()
    })
    const ts = await listenServer(targetServer)

    const proxyServer = http.createServer((req, res) => {
      forwardHits++
      forwardAuthHeader = String(req.headers['proxy-authorization'] || '')
      const targetUrl = new URL(req.url)
      const up = http.request({
        hostname: targetUrl.hostname,
        port: targetUrl.port,
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method: 'GET',
      }, (upRes) => {
        res.writeHead(upRes.statusCode || 502, upRes.headers)
        upRes.pipe(res)
      })
      up.on('error', () => { res.writeHead(502); res.end() })
      up.end()
    })
    const ps = await listenServer(proxyServer)

    const saved = {
      HTTP_PROXY: process.env.HTTP_PROXY,
      HTTPS_PROXY: process.env.HTTPS_PROXY,
      ALL_PROXY: process.env.ALL_PROXY,
      NO_PROXY: process.env.NO_PROXY,
    }
    try {
      delete process.env.HTTP_PROXY
      delete process.env.HTTPS_PROXY
      delete process.env.NO_PROXY

      // 1) ALL_PROXY with socks5:// must fail with clear Chinese hint and zero credential leakage
      process.env.ALL_PROXY = 'socks5://alice:SuperSecretPass99@127.0.0.1:1080'
      const socksEvents = []
      const socksRes = await ensureDesktopPetBinary({
        version: '1.1.1',
        platform: 'win32',
        arch: 'x64',
        pkgRoot: trackedTmp('dsh-pkg-'),
        cacheRoot: trackedTmp('dsh-socks-cache-'),
        releaseBaseUrl: ts.url,
        officialReleaseBaseUrl: ts.url,
        allowHttpLoopback: true,
        checksumsData: { schemaVersion: 1, releases: { '1.1.1': { 'whale-pet-win32-x64.exe': hash } } },
        onDiagnostic: (ev) => socksEvents.push(ev),
      })
      assert.equal(socksRes.ok, false)
      assert.match(String(socksRes.error || ''), /SOCKS|混合端口|HTTPS_PROXY=http:\/\//i)
      assert.equal(String(socksRes.error || '').includes('SuperSecretPass99'), false)
      assert.equal(JSON.stringify(socksEvents).includes('SuperSecretPass99'), false)

      // 2) ALL_PROXY with http://user:pass@... works and strips credentials from diagnostics
      process.env.ALL_PROXY = `http://alice:TopSecretProxy42@127.0.0.1:${ps.port}`
      const allProxyEvents = []
      const allProxyRes = await ensureDesktopPetBinary({
        version: '1.1.1',
        platform: 'win32',
        arch: 'x64',
        pkgRoot: trackedTmp('dsh-pkg-'),
        cacheRoot: trackedTmp('dsh-allproxy-cache-'),
        releaseBaseUrl: ts.url,
        officialReleaseBaseUrl: ts.url,
        allowHttpLoopback: true,
        checksumsData: { schemaVersion: 1, releases: { '1.1.1': { 'whale-pet-win32-x64.exe': hash } } },
        onDiagnostic: (ev) => allProxyEvents.push(ev),
      })
      assert.equal(allProxyRes.ok, true, `ALL_PROXY http forward failed: ${allProxyRes.error}`)
      assert.equal(forwardHits, 1)
      assert.equal(
        forwardAuthHeader,
        `Basic ${Buffer.from('alice:TopSecretProxy42').toString('base64')}`,
      )
      assert.equal(JSON.stringify(allProxyEvents).includes('TopSecretProxy42'), false)
      assert.equal(JSON.stringify(allProxyEvents).includes('alice'), false)

      // 3) When env proxies are unset, _readWindowsSystemProxy is queried and used
      delete process.env.ALL_PROXY
      const winSysEvents = []
      const winSysRes = await ensureDesktopPetBinary({
        version: '1.1.1',
        platform: 'win32',
        arch: 'x64',
        pkgRoot: trackedTmp('dsh-pkg-'),
        cacheRoot: trackedTmp('dsh-winsys-cache-'),
        releaseBaseUrl: ts.url,
        officialReleaseBaseUrl: ts.url,
        allowHttpLoopback: true,
        checksumsData: { schemaVersion: 1, releases: { '1.1.1': { 'whale-pet-win32-x64.exe': hash } } },
        _readWindowsSystemProxy: () => [
          'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
          '    ProxyEnable    REG_DWORD    0x1',
          `    ProxyServer    REG_SZ    127.0.0.1:${ps.port}`,
        ].join('\r\n'),
        onDiagnostic: (ev) => winSysEvents.push(ev),
      })
      assert.equal(winSysRes.ok, true, `Windows system proxy failed: ${winSysRes.error}`)
      assert.equal(forwardHits, 2)
      const startEv = winSysEvents.find((e) => e.stage === 'download-start')
      assert.equal(startEv?.detail?.proxyMode, 'windows-system')
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      await closeServer(proxyServer)
      await closeServer(targetServer)
    }
  })

  await runTest('makeSafeLookup filters dual-stack Teredo/NAT64 and supports TUN Fake-IP while blocking SSRF ranges', async () => {
    assert.equal(typeof downloader.makeSafeLookup, 'function')

    const callLookup = (lookup, host, opts = {}) => new Promise((resolveLookup, rejectLookup) => {
      lookup(host, opts, (err, addr, family) => {
        if (err) rejectLookup(err)
        else resolveLookup(opts.all ? addr : { address: addr, family })
      })
    })

    // 1) Dual-stack: Teredo + NAT64 + public IPv4 -> returns valid public IPv4 instead of aborting
    const dualLookup = downloader.makeSafeLookup('github.com', {
      allowLoopback: false,
      allowFakeIp: false,
      lookupFn: (_h, _o, cb) => cb(null, [
        { address: '2001:0000:4136:e378:8000:63bf:3fff:fdd2', family: 6 },
        { address: '64:ff9b::8c52:7904', family: 6 },
        { address: '140.82.121.4', family: 4 },
      ]),
    })
    assert.deepEqual(await callLookup(dualLookup, 'github.com'), { address: '140.82.121.4', family: 4 })
    assert.deepEqual(await callLookup(dualLookup, 'github.com', { all: true }), [{ address: '140.82.121.4', family: 4 }])

    // 2) TUN Fake-IP 198.18.0.0/15: blocked when allowFakeIp=false, allowed when allowFakeIp=true
    const fakeIpBlocked = downloader.makeSafeLookup('github.com', {
      allowLoopback: false,
      allowFakeIp: false,
      lookupFn: (_h, _o, cb) => cb(null, [{ address: '198.18.0.10', family: 4 }]),
    })
    await assert.rejects(() => callLookup(fakeIpBlocked, 'github.com'), /refusing|private/i)

    const fakeIpAllowed = downloader.makeSafeLookup('github.com', {
      allowLoopback: false,
      allowFakeIp: true,
      lookupFn: (_h, _o, cb) => cb(null, [{ address: '198.18.0.10', family: 4 }]),
    })
    assert.deepEqual(await callLookup(fakeIpAllowed, 'github.com'), { address: '198.18.0.10', family: 4 })

    // 3) When both public IP and Fake-IP exist, prefer standard public IP
    const preferPublic = downloader.makeSafeLookup('github.com', {
      allowLoopback: false,
      allowFakeIp: true,
      lookupFn: (_h, _o, cb) => cb(null, [
        { address: '198.18.0.10', family: 4 },
        { address: '140.82.121.4', family: 4 },
      ]),
    })
    assert.deepEqual(await callLookup(preferPublic, 'github.com'), { address: '140.82.121.4', family: 4 })

    // 4) Even with allowFakeIp=true, ALL real private/loopback/link-local/CGNAT/ULA SSRF ranges are rejected
    const ssrfIps = [
      { address: '127.0.0.1', family: 4 },
      { address: '10.0.0.1', family: 4 },
      { address: '172.16.0.1', family: 4 },
      { address: '192.168.1.1', family: 4 },
      { address: '169.254.169.254', family: 4 },
      { address: '100.64.0.1', family: 4 },
      { address: '::1', family: 6 },
      { address: 'fe80::1', family: 6 },
      { address: 'fc00::1', family: 6 },
      { address: 'fd12:3456::1', family: 6 },
    ]
    for (const entry of ssrfIps) {
      const l = downloader.makeSafeLookup('github.com', {
        allowLoopback: false,
        allowFakeIp: true,
        lookupFn: (_h, _o, cb) => cb(null, [entry]),
      })
      await assert.rejects(() => callLookup(l, 'github.com'), /refusing|private|loopback/i, `Expected ${entry.address} to be rejected`)
    }
  })

  await runTest('retries transient network/5xx errors once and falls back to pinned-SHA-256 mirrors', async () => {
    assert.equal(Array.isArray(downloader.DEFAULT_FALLBACK_MIRRORS), true)
    assert.equal(downloader.DEFAULT_FALLBACK_MIRRORS.length >= 2, true)

    const payload = Buffer.from('MZ-retry-and-mirror-ok')
    const hash = sha256Hex(payload)

    // Part A: Transient 503 once -> retries and succeeds
    let flakyHits = 0
    const flakyServer = http.createServer((req, res) => {
      flakyHits++
      if (flakyHits === 1) {
        res.writeHead(503)
        res.end('Service Unavailable')
        return
      }
      res.writeHead(200, { 'Content-Length': payload.length })
      res.end(payload)
    })
    const fs1 = await listenServer(flakyServer)

    // Part B: Transient ECONNRESET once -> retries and succeeds
    let resetHits = 0
    const resetServer = http.createServer((req, res) => {
      resetHits++
      if (resetHits === 1) {
        req.socket.destroy()
        return
      }
      res.writeHead(200, { 'Content-Length': payload.length })
      res.end(payload)
    })
    const rs1 = await listenServer(resetServer)

    // Part C: Direct server always returns 502 -> falls back to pinned mirror
    let deadHits = 0
    const badDirect = http.createServer((req, res) => {
      deadHits++
      res.writeHead(502)
      res.end('Bad Gateway')
    })
    const bd = await listenServer(badDirect)

    let mirrorSumsHits = 0
    let mirrorBinHits = 0
    const goodMirror = http.createServer((req, res) => {
      if (req.url === '/v1.1.1/SHA256SUMS.txt') {
        mirrorSumsHits++
        res.writeHead(200)
        res.end(`${'f'.repeat(64)}  whale-pet-win32-x64.exe\n`)
        return
      }
      if (req.url === '/v1.1.1/whale-pet-win32-x64.exe') {
        mirrorBinHits++
        res.writeHead(200, { 'Content-Length': payload.length })
        res.end(payload)
        return
      }
      res.writeHead(404)
      res.end()
    })
    const gm = await listenServer(goodMirror)

    const evilMirror = http.createServer((req, res) => {
      if (req.url === '/v1.1.1/SHA256SUMS.txt') {
        mirrorSumsHits++
        res.writeHead(200)
        res.end(`${sha256Hex('evil')}  whale-pet-win32-x64.exe\n`)
        return
      }
      res.writeHead(200)
      res.end('evil')
    })
    const em = await listenServer(evilMirror)

    try {
      const retryEvents = []
      const rRetry = await ensureDesktopPetBinary({
        version: '1.1.1',
        platform: 'win32',
        arch: 'x64',
        pkgRoot: trackedTmp('dsh-pkg-'),
        cacheRoot: trackedTmp('dsh-retry-cache-'),
        releaseBaseUrl: fs1.url,
        officialReleaseBaseUrl: fs1.url,
        allowHttpLoopback: true,
        _retryDelayMs: 10,
        checksumsData: { schemaVersion: 1, releases: { '1.1.1': { 'whale-pet-win32-x64.exe': hash } } },
        onDiagnostic: (ev) => retryEvents.push(ev),
      })
      assert.equal(rRetry.ok, true, `Transient 503 retry failed: ${rRetry.error}`)
      assert.equal(flakyHits, 2)
      assert.equal(retryEvents.some((e) => e.stage === 'retry'), true)
      assert.equal(retryEvents.some((e) => e.stage === 'download-ok'), true)

      const rReset = await ensureDesktopPetBinary({
        version: '1.1.1',
        platform: 'win32',
        arch: 'x64',
        pkgRoot: trackedTmp('dsh-pkg-'),
        cacheRoot: trackedTmp('dsh-reset-cache-'),
        releaseBaseUrl: rs1.url,
        officialReleaseBaseUrl: rs1.url,
        allowHttpLoopback: true,
        _retryDelayMs: 10,
        checksumsData: { schemaVersion: 1, releases: { '1.1.1': { 'whale-pet-win32-x64.exe': hash } } },
      })
      assert.equal(rReset.ok, true, `Transient ECONNRESET retry failed: ${rReset.error}`)
      assert.equal(resetHits, 2)

      // Pinned mirror fallback succeeds when direct returns 502 (and rejects tampered mirror 1 -> succeeds on mirror 2)
      const mirrorEvents = []
      const cacheMirror = trackedTmp('dsh-mirror-cache-')
      const rMirror = await ensureDesktopPetBinary({
        version: '1.1.1',
        platform: 'win32',
        arch: 'x64',
        pkgRoot: trackedTmp('dsh-pkg-'),
        cacheRoot: cacheMirror,
        releaseBaseUrl: bd.url,
        officialReleaseBaseUrl: bd.url,
        allowHttpLoopback: true,
        _retryDelayMs: 10,
        _fallbackMirrors: [em.url, gm.url],
        checksumsData: { schemaVersion: 1, releases: { '1.1.1': { 'whale-pet-win32-x64.exe': hash } } },
        onDiagnostic: (ev) => mirrorEvents.push(ev),
      })
      assert.equal(rMirror.ok, true, `Pinned mirror fallback failed: ${rMirror.error}`)
      assert.equal(deadHits, 2) // initial + 1 retry
      assert.equal(mirrorBinHits, 1)
      assert.equal(mirrorSumsHits, 0, 'Must NEVER request SHA256SUMS.txt from fallback mirror')
      assert.equal(mirrorEvents.some((e) => e.stage === 'mirror-fallback'), true)

      // Cache-hit diagnostic fires on second call
      const cacheEvents = []
      const rCache = await ensureDesktopPetBinary({
        version: '1.1.1',
        platform: 'win32',
        arch: 'x64',
        pkgRoot: trackedTmp('dsh-pkg-'),
        cacheRoot: cacheMirror,
        releaseBaseUrl: bd.url,
        officialReleaseBaseUrl: bd.url,
        allowHttpLoopback: true,
        checksumsData: { schemaVersion: 1, releases: { '1.1.1': { 'whale-pet-win32-x64.exe': hash } } },
        onDiagnostic: (ev) => cacheEvents.push(ev),
      })
      assert.equal(rCache.ok, true)
      assert.equal(rCache.source, 'cache')
      assert.equal(cacheEvents.some((e) => e.stage === 'cache-hit'), true)

      // Tampered-only mirror is rejected strictly against pinned SHA-256
      const errEvents = []
      const rEvil = await ensureDesktopPetBinary({
        version: '1.1.1',
        platform: 'win32',
        arch: 'x64',
        pkgRoot: trackedTmp('dsh-pkg-'),
        cacheRoot: trackedTmp('dsh-evil-mirror-cache-'),
        releaseBaseUrl: bd.url,
        officialReleaseBaseUrl: bd.url,
        allowHttpLoopback: true,
        _retryDelayMs: 10,
        _fallbackMirrors: [em.url],
        checksumsData: { schemaVersion: 1, releases: { '1.1.1': { 'whale-pet-win32-x64.exe': hash } } },
        onDiagnostic: (ev) => errEvents.push(ev),
      })
      assert.equal(rEvil.ok, false)
      assert.equal(errEvents.some((e) => e.stage === 'download-error'), true)

      // DSH_WHALE_PET_DISABLE_MIRROR_FALLBACK=1 disables fallback mirrors
      process.env.DSH_WHALE_PET_DISABLE_MIRROR_FALLBACK = '1'
      try {
        const beforeMirrorHits = mirrorBinHits
        const rDisabled = await ensureDesktopPetBinary({
          version: '1.1.1',
          platform: 'win32',
          arch: 'x64',
          pkgRoot: trackedTmp('dsh-pkg-'),
          cacheRoot: trackedTmp('dsh-nomirror-cache-'),
          releaseBaseUrl: bd.url,
          officialReleaseBaseUrl: bd.url,
          allowHttpLoopback: true,
          _retryDelayMs: 10,
          _fallbackMirrors: [gm.url],
          checksumsData: { schemaVersion: 1, releases: { '1.1.1': { 'whale-pet-win32-x64.exe': hash } } },
        })
        assert.equal(rDisabled.ok, false)
        assert.equal(mirrorBinHits, beforeMirrorHits)
      } finally {
        delete process.env.DSH_WHALE_PET_DISABLE_MIRROR_FALLBACK
      }

      // Unpinned release must NEVER use fallback mirrors
      const beforeUnpinnedHits = mirrorBinHits
      const rUnpinned = await ensureDesktopPetBinary({
        version: '1.1.1',
        platform: 'win32',
        arch: 'x64',
        pkgRoot: trackedTmp('dsh-pkg-'),
        cacheRoot: trackedTmp('dsh-unpinned-nomirror-cache-'),
        releaseBaseUrl: bd.url,
        officialReleaseBaseUrl: bd.url,
        allowHttpLoopback: true,
        _retryDelayMs: 10,
        _fallbackMirrors: [gm.url],
        checksumsData: { schemaVersion: 1, releases: { '1.1.1': {} } },
      })
      assert.equal(rUnpinned.ok, false)
      assert.equal(mirrorBinHits, beforeUnpinnedHits)
      assert.equal(mirrorSumsHits, 0)
    } finally {
      await closeServer(flakyServer)
      await closeServer(resetServer)
      await closeServer(badDirect)
      await closeServer(goodMirror)
      await closeServer(evilMirror)
    }
  })

  await runTest('supports idle stream timeout resetting on chunks while timing out stalled streams fast', async () => {
    const chunks = [Buffer.from('chunk1-'), Buffer.from('chunk2-'), Buffer.from('chunk3-'), Buffer.from('chunk4-ok')]
    const fullPayload = Buffer.concat(chunks)
    const hash = sha256Hex(fullPayload)

    const trickleServer = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Length': fullPayload.length })
      let idx = 0
      const sendNext = () => {
        if (idx >= chunks.length) {
          res.end()
          return
        }
        res.write(chunks[idx++])
        setTimeout(sendNext, 60)
      }
      sendNext()
    })
    const ts = await listenServer(trickleServer)

    const stallServer = http.createServer((req, res) => {
      res.writeHead(200)
      res.write('stalled-partial')
    })
    const st = await listenServer(stallServer)

    try {
      const rOk = await ensureDesktopPetBinary({
        version: '1.1.1',
        platform: 'win32',
        arch: 'x64',
        pkgRoot: trackedTmp('dsh-pkg-'),
        cacheRoot: trackedTmp('dsh-trickle-cache-'),
        releaseBaseUrl: ts.url,
        officialReleaseBaseUrl: ts.url,
        allowHttpLoopback: true,
        idleTimeoutMs: 160,
        timeoutMs: 3000,
        checksumsData: { schemaVersion: 1, releases: { '1.1.1': { 'whale-pet-win32-x64.exe': hash } } },
      })
      assert.equal(rOk.ok, true, `Trickle download should succeed when chunks reset idle timer: ${rOk.error}`)

      const t0 = Date.now()
      const rStall = await ensureDesktopPetBinary({
        version: '1.1.1',
        platform: 'win32',
        arch: 'x64',
        pkgRoot: trackedTmp('dsh-pkg-'),
        cacheRoot: trackedTmp('dsh-stall-cache-'),
        releaseBaseUrl: st.url,
        officialReleaseBaseUrl: st.url,
        allowHttpLoopback: true,
        idleTimeoutMs: 150,
        timeoutMs: 4000,
        checksumsData: { schemaVersion: 1, releases: { '1.1.1': { 'whale-pet-win32-x64.exe': hash } } },
      })
      const elapsed = Date.now() - t0
      assert.equal(rStall.ok, false)
      assert.equal(elapsed < 1500, true, `Stalled stream waited too long (${elapsed}ms); idle timeout did not trigger`)
    } finally {
      await closeServer(trickleServer)
      await closeServer(stallServer)
    }
  })

  await runTest('Windows ensureSafeDir allows parent .dsh NTFS junction above cacheRoot while blocking symlinks at/below cacheRoot', async () => {
    const payload = Buffer.from('MZ-junction-ok')
    const hash = sha256Hex(payload)
    const server = http.createServer((req, res) => {
      res.writeHead(200, { 'Content-Length': payload.length })
      res.end(payload)
    })
    const { url } = await listenServer(server)
    const savedDshHome = process.env.DSH_HOME
    try {
      const parentTmp = trackedTmp('dsh-junc-parent-')
      const realDsh = trackedTmp('dsh-junc-real-')
      const dshLink = join(parentTmp, '.dsh')
      makeSymlink(realDsh, dshLink, true)
      process.env.DSH_HOME = dshLink

      // 1) Junction at .dsh (parent anchor above cacheRoot) is allowed on Windows
      const okRes = await ensureDesktopPetBinary({
        version: '1.1.1',
        platform: 'win32',
        arch: 'x64',
        pkgRoot: trackedTmp('dsh-pkg-'),
        releaseBaseUrl: url,
        officialReleaseBaseUrl: url,
        allowHttpLoopback: true,
        checksumsData: { schemaVersion: 1, releases: { '1.1.1': { 'whale-pet-win32-x64.exe': hash } } },
      })
      assert.equal(okRes.ok, true, `Expected Windows .dsh junction parent to succeed: ${okRes.error}`)
      assert.equal(okRes.executablePath, join(dshLink, 'whale-pet', 'bin', 'v1.1.1', 'whale-pet-win32-x64.exe'))

      // 2) Symlink AT cacheRoot (whale-pet/bin) underneath the .dsh junction MUST STILL be rejected
      const parentTmp2 = trackedTmp('dsh-junc-parent2-')
      const realDsh2 = trackedTmp('dsh-junc-real2-')
      const evilBinTarget = trackedTmp('dsh-junc-evil-')
      mkdirSync(join(realDsh2, 'whale-pet'), { recursive: true })
      makeSymlink(evilBinTarget, join(realDsh2, 'whale-pet', 'bin'), true)
      const dshLink2 = join(parentTmp2, '.dsh')
      makeSymlink(realDsh2, dshLink2, true)
      process.env.DSH_HOME = dshLink2

      const badRes = await ensureDesktopPetBinary({
        version: '1.1.1',
        platform: 'win32',
        arch: 'x64',
        pkgRoot: trackedTmp('dsh-pkg-'),
        releaseBaseUrl: url,
        officialReleaseBaseUrl: url,
        allowHttpLoopback: true,
        checksumsData: { schemaVersion: 1, releases: { '1.1.1': { 'whale-pet-win32-x64.exe': hash } } },
      })
      assert.equal(badRes.ok, false)
      assert.match(String(badRes.error || ''), /symlink/i)
    } finally {
      if (savedDshHome === undefined) delete process.env.DSH_HOME
      else process.env.DSH_HOME = savedDshHome
      await closeServer(server)
    }
  })

  await runTest('redirected HTTPS CONNECT proxy opens fresh non-pooled tunnel per redirect hop', async () => {
    const certDir = trackedTmp('dsh-proxy-redir-cert-')
    const opensslBin = resolveOpensslBin()
    let hasOpenssl = Boolean(opensslBin)
    if (hasOpenssl) {
      try {
        execFileSync(opensslBin, [
          'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
          '-keyout', join(certDir, 'key.pem'),
          '-out', join(certDir, 'cert.pem'),
          '-days', '1',
          '-subj', '/CN=redir-origin.invalid',
          '-addext', 'subjectAltName=DNS:redir-origin.invalid,DNS:cdn-target.invalid',
        ], { stdio: 'ignore' })
      } catch {
        hasOpenssl = false
      }
    }
    if (!hasOpenssl) {
      if (process.env.CI === 'true') {
        assert.fail('openssl is required in CI for redirected CONNECT proxy test')
      }
      console.warn('    [WARN] openssl unavailable — skipping redirected CONNECT proxy test')
      return
    }
    const payload = Buffer.from('MZ-redirected-connect-ok')
    const hash = sha256Hex(payload)
    const tlsOpts = {
      key: readFileSync(join(certDir, 'key.pem')),
      cert: readFileSync(join(certDir, 'cert.pem')),
    }
    const originServer = https.createServer(tlsOpts, (req, res) => {
      res.writeHead(302, { Location: 'https://cdn-target.invalid/assets/whale-pet-win32-x64.exe' })
      res.end()
    })
    const cdnServer = https.createServer(tlsOpts, (req, res) => {
      res.writeHead(200, { 'Content-Length': payload.length })
      res.end(payload)
    })
    const osrv = await listenServer(originServer)
    const csrv = await listenServer(cdnServer)
    const connectAuthorities = []
    const openSockets = []
    const proxyServer = http.createServer()
    proxyServer.on('connect', (req, clientSocket, head) => {
      openSockets.push(clientSocket)
      const auth = String(req.url || '')
      connectAuthorities.push(auth)
      const port = auth === 'redir-origin.invalid:443' ? osrv.port : csrv.port
      const targetSocket = net.connect(port, '127.0.0.1', () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length) targetSocket.write(head)
        targetSocket.pipe(clientSocket)
        clientSocket.pipe(targetSocket)
      })
      openSockets.push(targetSocket)
      targetSocket.on('error', () => clientSocket.destroy())
      clientSocket.on('error', () => targetSocket.destroy())
    })
    const ps = await listenServer(proxyServer)
    try {
      const pkgRoot = trackedTmp('dsh-pkg-')
      const cacheRoot = trackedTmp('dsh-redir-connect-cache-')
      const script = `
        import { ensureDesktopPetBinary } from ${JSON.stringify(DOWNLOADER_MODULE_URL)};
        const res = await ensureDesktopPetBinary({
          version: '1.1.1',
          platform: 'win32',
          arch: 'x64',
          pkgRoot: ${JSON.stringify(pkgRoot)},
          cacheRoot: ${JSON.stringify(cacheRoot)},
          releaseBaseUrl: 'https://redir-origin.invalid',
          officialReleaseBaseUrl: 'https://redir-origin.invalid',
          allowHttpLoopback: false,
          timeoutMs: 4000,
          checksumsData: { schemaVersion: 1, releases: { '1.1.1': { 'whale-pet-win32-x64.exe': ${JSON.stringify(hash)} } } },
        });
        console.log(JSON.stringify(res));
      `
      const { stdout: out } = await runNodeAsync(['--input-type=module', '-e', script], {
        ...process.env,
        NODE_EXTRA_CA_CERTS: join(certDir, 'cert.pem'),
        HTTPS_PROXY: ps.url,
        NO_PROXY: '',
      })
      const parsed = JSON.parse(out.trim())
      assert.equal(parsed.ok, true, `Redirected CONNECT proxy failed: ${parsed.error}`)
      assert.deepEqual(connectAuthorities, ['redir-origin.invalid:443', 'cdn-target.invalid:443'])
    } finally {
      for (const s of openSockets) {
        try { s.destroy() } catch {}
      }
      await closeServer(proxyServer)
      await closeServer(originServer)
      await closeServer(cdnServer)
    }
  })

  console.log('\n== 7. Track 4 Regression Tests (CONNECT Typing, WinINet Proxy, TLS-EOF, WinLongPath, 32-bit Timer, Sums Retry) ==')

  await runTest('Bug #1: openConnectTunnel types CONNECT 5xx/premature close for retry & mirror fallback while keeping 4xx non-retryable', async () => {
    const certDir = trackedTmp('dsh-connect-err-cert-')
    const opensslBin = resolveOpensslBin()
    let hasOpenssl = Boolean(opensslBin)
    if (hasOpenssl) {
      try {
        execFileSync(opensslBin, [
          'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
          '-keyout', join(certDir, 'key.pem'),
          '-out', join(certDir, 'cert.pem'),
          '-days', '1',
          '-subj', '/CN=connect-primary.invalid',
          '-addext', 'subjectAltName=DNS:connect-primary.invalid,DNS:connect-mirror.invalid',
        ], { stdio: 'ignore' })
      } catch {
        hasOpenssl = false
      }
    }
    if (!hasOpenssl) {
      if (process.env.CI === 'true') {
        assert.fail('openssl is required in CI for CONNECT error typing test')
      }
      console.warn('    [WARN] openssl unavailable — skipping CONNECT error typing test')
      return
    }

    const payload = Buffer.from('MZ-connect-error-typing-ok')
    const hash = sha256Hex(payload)
    const httpsServer = https.createServer({
      key: readFileSync(join(certDir, 'key.pem')),
      cert: readFileSync(join(certDir, 'cert.pem')),
    }, (req, res) => {
      res.writeHead(200, { 'Content-Length': payload.length })
      res.end(payload)
    })
    const hs = await listenServer(httpsServer)

    let mode = '503-once'
    let connectLog = []
    const openSockets = []
    const tunnelToHttps = (clientSocket, head) => {
      const targetSocket = net.connect(hs.port, '127.0.0.1', () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length) targetSocket.write(head)
        targetSocket.pipe(clientSocket)
        clientSocket.pipe(targetSocket)
      })
      openSockets.push(targetSocket)
      targetSocket.on('error', () => clientSocket.destroy())
      clientSocket.on('error', () => targetSocket.destroy())
    }

    const proxyServer = http.createServer()
    proxyServer.on('connect', (req, clientSocket, head) => {
      openSockets.push(clientSocket)
      const auth = String(req.url || '')
      connectLog.push(auth)
      const attempt = connectLog.length

      if (mode === '503-once') {
        if (attempt === 1) {
          clientSocket.end('HTTP/1.1 503 Service Unavailable\r\n\r\n')
          return
        }
        tunnelToHttps(clientSocket, head)
        return
      }
      if (mode === 'premature-close-once') {
        if (attempt === 1) {
          clientSocket.destroy()
          return
        }
        tunnelToHttps(clientSocket, head)
        return
      }
      if (mode === 'tls-close-once') {
        if (attempt === 1) {
          clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n', () => {
            clientSocket.end()
          })
          return
        }
        tunnelToHttps(clientSocket, head)
        return
      }
      if (mode === '502-fallback-mirror') {
        if (auth === 'connect-primary.invalid:443') {
          clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
          return
        }
        tunnelToHttps(clientSocket, head)
        return
      }
      if (mode === '407-always') {
        clientSocket.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')
        return
      }
      if (mode === '403-always') {
        clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n')
        return
      }
      clientSocket.destroy()
    })
    const ps = await listenServer(proxyServer)

    const runConnectCase = async (caseMode, { withMirror = false } = {}) => {
      mode = caseMode
      connectLog = []
      const pkgRoot = trackedTmp('dsh-pkg-')
      const cacheRoot = trackedTmp(`dsh-conn-${caseMode}-`)
      const script = `
        import { ensureDesktopPetBinary } from ${JSON.stringify(DOWNLOADER_MODULE_URL)};
        const events = [];
        const res = await ensureDesktopPetBinary({
          version: '1.1.1',
          platform: 'win32',
          arch: 'x64',
          pkgRoot: ${JSON.stringify(pkgRoot)},
          cacheRoot: ${JSON.stringify(cacheRoot)},
          releaseBaseUrl: 'https://connect-primary.invalid',
          officialReleaseBaseUrl: 'https://connect-primary.invalid',
          allowHttpLoopback: false,
          timeoutMs: 4000,
          _retryDelayMs: 10,
          ${withMirror ? "_fallbackMirrors: ['https://connect-mirror.invalid']," : '_fallbackMirrors: [],'}
          checksumsData: { schemaVersion: 1, releases: { '1.1.1': { 'whale-pet-win32-x64.exe': ${JSON.stringify(hash)} } } },
          onDiagnostic: (ev) => events.push(ev),
        });
        console.log(JSON.stringify({ res, events }));
      `
      const { stdout } = await runNodeAsync(['--input-type=module', '-e', script], {
        ...process.env,
        NODE_EXTRA_CA_CERTS: join(certDir, 'cert.pem'),
        HTTPS_PROXY: ps.url,
        NO_PROXY: '',
      })
      return { ...JSON.parse(stdout.trim()), log: [...connectLog] }
    }

    try {
      // 1) CONNECT 503 retries once and succeeds
      const c503 = await runConnectCase('503-once')
      assert.equal(c503.res.ok, true, `CONNECT 503 should retry and succeed: ${c503.res.error}`)
      assert.equal(c503.log.length, 2, `Expected 2 CONNECT attempts for 503 retry, got ${c503.log.length}`)
      assert.equal(c503.events.some((e) => e.stage === 'retry'), true)

      // 2) Premature close before CONNECT headers retries once and succeeds
      const cPremature = await runConnectCase('premature-close-once')
      assert.equal(cPremature.res.ok, true, `CONNECT premature close should retry and succeed: ${cPremature.res.error}`)
      assert.equal(cPremature.log.length, 2, `Expected 2 CONNECT attempts for premature close, got ${cPremature.log.length}`)

      // 3) Premature close during TLS handshake retries once and succeeds
      const cTlsClose = await runConnectCase('tls-close-once')
      assert.equal(cTlsClose.res.ok, true, `CONNECT TLS handshake close should retry and succeed: ${cTlsClose.res.error}`)
      assert.equal(cTlsClose.log.length, 2, `Expected 2 CONNECT attempts for TLS close, got ${cTlsClose.log.length}`)

      // 4) Persistent CONNECT 502 retries primary once, then falls back to pinned mirror
      const c502Mirror = await runConnectCase('502-fallback-mirror', { withMirror: true })
      assert.equal(c502Mirror.res.ok, true, `CONNECT 502 should fall back to pinned mirror: ${c502Mirror.res.error}`)
      assert.deepEqual(c502Mirror.log, [
        'connect-primary.invalid:443',
        'connect-primary.invalid:443',
        'connect-mirror.invalid:443',
      ])
      assert.equal(c502Mirror.events.some((e) => e.stage === 'mirror-fallback'), true)

      // 5) CONNECT 407 & 403 MUST NOT retry and MUST NOT fall back to mirror
      const c407 = await runConnectCase('407-always', { withMirror: true })
      assert.equal(c407.res.ok, false)
      assert.deepEqual(c407.log, ['connect-primary.invalid:443'])

      const c403 = await runConnectCase('403-always', { withMirror: true })
      assert.equal(c403.res.ok, false)
      assert.deepEqual(c403.log, ['connect-primary.invalid:443'])
    } finally {
      for (const s of openSockets) {
        try { s.destroy() } catch {}
      }
      await closeServer(proxyServer)
      await closeServer(httpsServer)
    }
  })

  await runTest('Bug #2: Windows system proxy parser handles WinINet whitespace delimiters and trailing semicolons', () => {
    // Whitespace-delimited ProxyOverride in registry text
    const wsOverrideReg = [
      'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
      '    ProxyEnable    REG_DWORD    0x1',
      '    ProxyServer    REG_SZ    127.0.0.1:7890',
      '    ProxyOverride    REG_SZ    localhost 127.* *.corp.local <local>',
    ].join('\r\n')
    const parsedWs = downloader.parseWindowsRegistryProxyOutput(wsOverrideReg)
    assert.deepEqual(parsedWs.overrides, ['localhost', '127.*', '*.corp.local', '<local>'])
    assert.equal(downloader.resolveWindowsSystemProxy('https://localhost/pkg', wsOverrideReg), null)
    assert.equal(downloader.resolveWindowsSystemProxy('http://127.0.0.1:8080/pkg', wsOverrideReg), null)
    assert.equal(downloader.resolveWindowsSystemProxy('https://api.corp.local/pkg', wsOverrideReg), null)
    assert.equal(downloader.resolveWindowsSystemProxy('http://intranet/pkg', wsOverrideReg), null)
    assert.equal(
      downloader.resolveWindowsSystemProxy('https://github.com/jucide/dsh-whale-pet', wsOverrideReg),
      'http://127.0.0.1:7890',
    )

    // Pre-parsed object without `overrides` array falls back to splitting `proxyOverride` on whitespace/semicolons
    const preParsedObj = {
      enabled: true,
      proxyServer: '127.0.0.1:7890',
      proxyOverride: 'localhost *.corp.local\t<local>',
    }
    assert.equal(downloader.resolveWindowsSystemProxy('https://api.corp.local/pkg', preParsedObj), null)
    assert.equal(downloader.resolveWindowsSystemProxy('http://intranet/pkg', preParsedObj), null)
    assert.equal(
      downloader.resolveWindowsSystemProxy('https://github.com/pkg', preParsedObj),
      'http://127.0.0.1:7890',
    )

    // Whitespace-delimited per-scheme ProxyServer (WinINet format) & spaces around '='
    const wsPerSchemeReg = [
      '    ProxyEnable    REG_DWORD    0x1',
      '    ProxyServer    REG_SZ    http=127.0.0.1:7890 https=127.0.0.1:7891',
    ].join('\r\n')
    assert.equal(
      downloader.resolveWindowsSystemProxy('http://example.com/a', wsPerSchemeReg),
      'http://127.0.0.1:7890',
    )
    assert.equal(
      downloader.resolveWindowsSystemProxy('https://github.com/a', wsPerSchemeReg),
      'http://127.0.0.1:7891',
    )

    const spacedEqReg = [
      '    ProxyEnable    REG_DWORD    0x1',
      '    ProxyServer    REG_SZ    http = 127.0.0.1:7890 ; https = 127.0.0.1:7891 ;',
    ].join('\r\n')
    assert.equal(
      downloader.resolveWindowsSystemProxy('http://example.com/a', spacedEqReg),
      'http://127.0.0.1:7890',
    )
    assert.equal(
      downloader.resolveWindowsSystemProxy('https://github.com/a', spacedEqReg),
      'http://127.0.0.1:7891',
    )

    // Single-server ProxyServer with leading/trailing semicolons & whitespace
    const trailingSemiReg = [
      '    ProxyEnable    REG_DWORD    0x1',
      '    ProxyServer    REG_SZ    127.0.0.1:7890;',
    ].join('\r\n')
    assert.equal(
      downloader.resolveWindowsSystemProxy('https://github.com/a', trailingSemiReg),
      'http://127.0.0.1:7890',
    )

    const leadingTrailingSemiUrlReg = [
      '    ProxyEnable    REG_DWORD    0x1',
      '    ProxyServer    REG_SZ    ; http://127.0.0.1:7899 ;',
    ].join('\r\n')
    assert.equal(
      downloader.resolveWindowsSystemProxy('https://github.com/a', leadingTrailingSemiUrlReg),
      'http://127.0.0.1:7899',
    )

    const onlySemisReg = [
      '    ProxyEnable    REG_DWORD    0x1',
      '    ProxyServer    REG_SZ    ;;;',
    ].join('\r\n')
    assert.equal(downloader.resolveWindowsSystemProxy('https://github.com/a', onlySemisReg), null)
  })

  await runTest('Bug #3: OFFLINE_ERROR_CODES & TRANSIENT_RETRY_CODES handle Node 22/OpenSSL 3 TLS-EOF & socket timeout codes', async () => {
    // Part A: Real OpenSSL 3 EPROTO (plaintext middlebox response on HTTPS port) triggers offline sidecar & mirror fallback
    const payload = Buffer.from('MZ-openssl3-eproto-fallback-ok')
    const hash = sha256Hex(payload)
    const eprotoSrv = net.createServer((rawSock) => {
      rawSock.on('error', () => {})
      rawSock.once('data', () => {
        rawSock.end('HTTP/1.1 400 Bad Request\r\n\r\n')
      })
    })
    const ep = await listenServer(eprotoSrv)
    const goodMirror = http.createServer((req, res) => {
      if (req.url === '/v1.1.1/whale-pet-win32-x64.exe') {
        res.writeHead(200, { 'Content-Length': payload.length })
        res.end(payload)
        return
      }
      res.writeHead(404)
      res.end()
    })
    const gm = await listenServer(goodMirror)
    try {
      const pkgRoot = trackedTmp('dsh-pkg-')
      // 1) Pinned mirror fallback must engage on EPROTO
      const rMirror = await ensureDesktopPetBinary({
        version: '1.1.1',
        platform: 'win32',
        arch: 'x64',
        pkgRoot,
        cacheRoot: trackedTmp('dsh-eproto-mirror-'),
        releaseBaseUrl: `https://127.0.0.1:${ep.port}`,
        officialReleaseBaseUrl: `https://127.0.0.1:${ep.port}`,
        allowHttpLoopback: true,
        timeoutMs: 4000,
        _retryDelayMs: 10,
        _fallbackMirrors: [gm.url],
        checksumsData: { schemaVersion: 1, releases: { '1.1.1': { 'whale-pet-win32-x64.exe': hash } } },
      })
      assert.equal(rMirror.ok, true, `Pinned mirror fallback on EPROTO failed: ${rMirror.error}`)

      // 2) Offline sidecar fallback must engage on EPROTO for unpinned cache
      const offlineCache = trackedTmp('dsh-eproto-offline-')
      const vDir = join(offlineCache, 'v1.1.1')
      mkdirSync(vDir, { recursive: true })
      const cachedBin = join(vDir, 'whale-pet-win32-x64.exe')
      writeFileSync(cachedBin, payload)
      writeFileSync(`${cachedBin}.sha256`, `${hash}  whale-pet-win32-x64.exe\n`)

      const rOffline = await ensureDesktopPetBinary({
        version: '1.1.1',
        platform: 'win32',
        arch: 'x64',
        pkgRoot,
        cacheRoot: offlineCache,
        releaseBaseUrl: `https://127.0.0.1:${ep.port}`,
        officialReleaseBaseUrl: `https://127.0.0.1:${ep.port}`,
        allowHttpLoopback: true,
        timeoutMs: 4000,
        _retryDelayMs: 10,
        checksumsData: { schemaVersion: 1, releases: { '1.1.1': {} } },
      })
      assert.equal(rOffline.ok, true, `Offline sidecar fallback on EPROTO failed: ${rOffline.error}`)
      assert.equal(rOffline.source, 'cache')
    } finally {
      await closeServer(eprotoSrv)
      await closeServer(goodMirror)
    }

    // Part B: Direct classifier unit assertions for all Node 22 / OpenSSL 3 codes
    assert.equal(typeof downloader.isOfflineNetworkError, 'function')
    assert.equal(typeof downloader.isTransientRetryableError, 'function')
    assert.equal(typeof downloader.isMirrorFallbackEligibleError, 'function')

    for (const code of [
      'ERR_SSL_UNEXPECTED_EOF_WHILE_READING',
      'ERR_SOCKET_CONNECTION_TIMEOUT',
      'ERR_STREAM_PREMATURE_CLOSE',
    ]) {
      const err = Object.assign(new Error(`simulated ${code}`), { code })
      assert.equal(downloader.isOfflineNetworkError(err), true, `Expected ${code} to be offline`)
      assert.equal(downloader.isTransientRetryableError(err), true, `Expected ${code} to be transient-retryable`)
      assert.equal(downloader.isMirrorFallbackEligibleError(err), true, `Expected ${code} to be mirror-fallback eligible`)
    }
    const eproto = Object.assign(new Error('TLS protocol error'), { code: 'EPROTO' })
    assert.equal(downloader.isOfflineNetworkError(eproto), true, 'Expected EPROTO to be offline')
    assert.equal(downloader.isMirrorFallbackEligibleError(eproto), true, 'Expected EPROTO to be mirror-fallback eligible')
    assert.equal(downloader.isTransientRetryableError(eproto), false, 'EPROTO should not be transient-retryable')
  })

  await runTest('Bug #4: normalizeWinLongPath leaves Volume GUID paths untouched and fs syscalls keep \\\\?\\ prefix', async () => {
    assert.equal(typeof downloader.normalizeWinLongPath, 'function')
    assert.equal(typeof downloader.resolveSafeWindowsParentAnchor, 'function')

    // Drive letter and UNC extended paths are normalized for comparison keys only
    assert.equal(downloader.normalizeWinLongPath('\\\\?\\C:\\Users\\alice\\bin', true), 'C:\\Users\\alice\\bin')
    assert.equal(downloader.normalizeWinLongPath('\\\\?\\d:\\deep\\path', true), 'd:\\deep\\path')
    assert.equal(downloader.normalizeWinLongPath('\\\\?\\UNC\\server\\share\\dir', true), '\\\\server\\share\\dir')
    assert.equal(downloader.normalizeWinLongPath('\\\\?\\unc\\server\\share\\dir', true), '\\\\server\\share\\dir')

    // Volume GUID and non-drive device paths MUST NOT be stripped
    const volPath = '\\\\?\\Volume{01234567-89ab-cdef-0123-456789abcdef}\\Users\\alice\\.dsh'
    assert.equal(downloader.normalizeWinLongPath(volPath, true), volPath)
    const globalRootPath = '\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\Users'
    assert.equal(downloader.normalizeWinLongPath(globalRootPath, true), globalRootPath)

    // Non-Windows leaves path untouched
    assert.equal(downloader.normalizeWinLongPath('\\\\?\\C:\\Users\\alice', false), '\\\\?\\C:\\Users\\alice')

    // resolveSafeWindowsParentAnchor passes unstripped realpath() output directly to lstat()
    const lstatCalls = []
    const longRealTarget = `\\\\?\\C:\\${'a'.repeat(270)}\\.dsh`
    const resLong = await downloader.resolveSafeWindowsParentAnchor('C:\\Users\\alice\\.dsh', true, {
      lstatFn: async (p) => {
        lstatCalls.push(p)
        if (p === 'C:\\Users\\alice\\.dsh') {
          return { isSymbolicLink: () => true, isDirectory: () => false }
        }
        assert.equal(p, longRealTarget, `Expected unstripped extended-length path in lstat(), got: ${p}`)
        return { isSymbolicLink: () => false, isDirectory: () => true }
      },
      realpathFn: async () => longRealTarget,
    })
    assert.equal(resLong, 'C:\\Users\\alice\\.dsh')
    assert.deepEqual(lstatCalls, ['C:\\Users\\alice\\.dsh', longRealTarget])

    // Volume GUID junction target is also passed unstripped to lstat()
    const volCalls = []
    const resVol = await downloader.resolveSafeWindowsParentAnchor('C:\\Users\\alice\\.dsh', true, {
      lstatFn: async (p) => {
        volCalls.push(p)
        if (p === 'C:\\Users\\alice\\.dsh') {
          return { isSymbolicLink: () => true, isDirectory: () => false }
        }
        assert.equal(p, volPath, `Expected unstripped Volume GUID path in lstat(), got: ${p}`)
        return { isSymbolicLink: () => false, isDirectory: () => true }
      },
      realpathFn: async () => volPath,
    })
    assert.equal(resVol, 'C:\\Users\\alice\\.dsh')
    assert.deepEqual(volCalls, ['C:\\Users\\alice\\.dsh', volPath])

    // On real Windows, verify extended-length \\?\ cacheRoot & pkgRoot end-to-end
    if (process.platform === 'win32') {
      const payload = Buffer.from('MZ-win-long-path-ok')
      const hash = sha256Hex(payload)
      const server = http.createServer((req, res) => {
        res.writeHead(200, { 'Content-Length': payload.length })
        res.end(payload)
      })
      const { url } = await listenServer(server)
      try {
        const longBase = trackedTmp('dsh-win-long-')
        const extendedCacheRoot = `\\\\?\\${resolve(longBase)}\\${'seg'.repeat(30)}\\${'sub'.repeat(30)}\\bin`
        const resWin = await ensureDesktopPetBinary({
          version: '1.1.1',
          platform: 'win32',
          arch: 'x64',
          pkgRoot: trackedTmp('dsh-pkg-'),
          cacheRoot: extendedCacheRoot,
          releaseBaseUrl: url,
          officialReleaseBaseUrl: url,
          allowHttpLoopback: true,
          checksumsData: { schemaVersion: 1, releases: { '1.1.1': { 'whale-pet-win32-x64.exe': hash } } },
        })
        assert.equal(resWin.ok, true, `Extended-length \\\\?\\ cacheRoot failed on Windows: ${resWin.error}`)
      } finally {
        await closeServer(server)
      }
    }
  })

  await runTest('Bug #5: timeoutMs > 2^31-1 does not overflow 32-bit setTimeout in waitWithSignal or waitForPromiseWithSignalAndTimeout', async () => {
    const payload = Buffer.from('MZ-large-timeout-no-overflow')
    const hash = sha256Hex(payload)
    let binHits = 0
    const server = http.createServer((req, res) => {
      if (req.url === '/v0.0.0-overflow/SHA256SUMS.txt') {
        res.writeHead(200)
        res.end(`${hash}  whale-pet-win32-x64.exe\n`)
        return
      }
      if (req.url === '/v0.0.0-overflow/whale-pet-win32-x64.exe') {
        binHits++
        const hit = binHits
        if (hit === 2) {
          // Hold waiter 1 open in dedup test until aborted
          req.on('close', () => { try { res.destroy() } catch {} })
          return
        }
        // Delay 60ms so an overflowed 1ms setTimeout fails deterministically!
        setTimeout(() => {
          res.writeHead(200, { 'Content-Length': payload.length })
          res.end(payload)
        }, 60)
        return
      }
      res.writeHead(404)
      res.end()
    })
    const { url } = await listenServer(server)
    const overflowWarnings = []
    const onWarning = (w) => {
      if (w?.name === 'TimeoutOverflowWarning') overflowWarnings.push(w.message)
    }
    process.on('warning', onWarning)
    try {
      const HUGE_TIMEOUT_MS = 0x7fffffff + 60_000 // > 2^31 - 1

      // Case A: waitWithSignal with >32-bit timeoutMs must wait cleanly without 1ms overflow
      const r1 = await ensureDesktopPetBinary({
        version: '0.0.0-overflow',
        platform: 'win32',
        arch: 'x64',
        pkgRoot: trackedTmp('dsh-pkg-'),
        cacheRoot: trackedTmp('dsh-big-timeout-a-'),
        releaseBaseUrl: url,
        officialReleaseBaseUrl: url,
        allowHttpLoopback: true,
        timeoutMs: HUGE_TIMEOUT_MS,
        checksumsData: { schemaVersion: 1, releases: { '0.0.0-overflow': { 'whale-pet-win32-x64.exe': hash } } },
      })
      assert.equal(r1.ok, true, `waitWithSignal overflowed on huge timeoutMs: ${r1.error}`)

      // Case B: waitForPromiseWithSignalAndTimeout with >32-bit timeoutMs when joining an aborting dedup entry
      const dedupCache = trackedTmp('dsh-big-timeout-b-')
      const dedupOpts = {
        version: '0.0.0-overflow',
        platform: 'win32',
        arch: 'x64',
        pkgRoot: trackedTmp('dsh-pkg-'),
        cacheRoot: dedupCache,
        releaseBaseUrl: url,
        officialReleaseBaseUrl: url,
        allowHttpLoopback: true,
      }
      const ac1 = new AbortController()
      const p1 = ensureDesktopPetBinary({ ...dedupOpts, signal: ac1.signal })
      for (let i = 0; i < 40 && binHits < 2; i++) {
        await new Promise((r) => setTimeout(r, 15))
      }
      assert.equal(binHits, 2)
      // Synchronously abort waiter 1 and immediately enqueue waiter 2 so waiter 2 hits waitForPromiseWithSignalAndTimeout
      ac1.abort()
      const p2 = ensureDesktopPetBinary({ ...dedupOpts, timeoutMs: HUGE_TIMEOUT_MS })
      const [resAbort, resAfter] = await Promise.all([p1, p2])
      assert.equal(resAbort.ok, false)
      assert.equal(resAfter.ok, true, `waitForPromiseWithSignalAndTimeout overflowed on huge timeoutMs: ${resAfter.error}`)

      // Allow warning event queue to flush
      await new Promise((r) => setImmediate(r))
      assert.deepEqual(overflowWarnings, [], `Unexpected TimeoutOverflowWarning(s): ${overflowWarnings.join('; ')}`)
    } finally {
      process.removeListener('warning', onWarning)
      await closeServer(server)
    }
  })

  await runTest('Bug #6: loadRemoteSumsOnce retries transient errors once while respecting signal, deadline, and error caching', async () => {
    const payload = Buffer.from('MZ-remote-sums-retry-ok')
    const hash = sha256Hex(payload)

    let sumsMode = '503-once'
    let sumsHits = 0
    const server = http.createServer((req, res) => {
      if (req.url === '/v1.1.0/SHA256SUMS.txt') {
        sumsHits++
        if (sumsMode === '503-once') {
          if (sumsHits === 1) {
            res.writeHead(503)
            res.end('Service Unavailable')
            return
          }
          res.writeHead(200)
          res.end(`${hash}  whale-pet-win32-x64.exe\n`)
          return
        }
        if (sumsMode === 'reset-once') {
          if (sumsHits === 1) {
            req.socket.destroy()
            return
          }
          res.writeHead(200)
          res.end(`${hash}  whale-pet-win32-x64.exe\n`)
          return
        }
        if (sumsMode === '404-always') {
          res.writeHead(404)
          res.end('Not Found')
          return
        }
        if (sumsMode === '503-always') {
          res.writeHead(503)
          res.end('Still Unavailable')
          return
        }
      }
      if (req.url === '/v1.1.0/whale-pet-win32-x64.exe') {
        res.writeHead(200, { 'Content-Length': payload.length })
        res.end(payload)
        return
      }
      res.writeHead(404)
      res.end()
    })
    const { url } = await listenServer(server)
    try {
      const baseOpts = {
        version: '1.1.0',
        platform: 'win32',
        arch: 'x64',
        pkgRoot: trackedTmp('dsh-pkg-'),
        releaseBaseUrl: url,
        officialReleaseBaseUrl: url,
        allowHttpLoopback: true,
        _retryDelayMs: 10,
        checksumsData: { schemaVersion: 1, releases: { '1.1.0': {} } },
      }

      // 1) Transient 503 on SHA256SUMS.txt retries once and succeeds
      sumsMode = '503-once'
      sumsHits = 0
      const retryEvents = []
      const r503 = await ensureDesktopPetBinary({
        ...baseOpts,
        cacheRoot: trackedTmp('dsh-sums-503-'),
        onDiagnostic: (ev) => retryEvents.push(ev),
      })
      assert.equal(r503.ok, true, `SHA256SUMS.txt transient 503 retry failed: ${r503.error}`)
      assert.equal(sumsHits, 2)
      assert.equal(retryEvents.some((e) => e.stage === 'retry' && e.detail?.assetName === 'SHA256SUMS.txt'), true)

      // 2) Transient ECONNRESET on SHA256SUMS.txt retries once and succeeds
      sumsMode = 'reset-once'
      sumsHits = 0
      const rReset = await ensureDesktopPetBinary({
        ...baseOpts,
        cacheRoot: trackedTmp('dsh-sums-reset-'),
      })
      assert.equal(rReset.ok, true, `SHA256SUMS.txt transient reset retry failed: ${rReset.error}`)
      assert.equal(sumsHits, 2)

      // 3) Non-transient 404 on SHA256SUMS.txt MUST NOT retry
      sumsMode = '404-always'
      sumsHits = 0
      const r404 = await ensureDesktopPetBinary({
        ...baseOpts,
        cacheRoot: trackedTmp('dsh-sums-404-'),
      })
      assert.equal(r404.ok, false)
      assert.equal(sumsHits, 1)

      // 4) Persistent 503 retries once (2 total hits) then caches error across arm64->x64 candidates
      sumsMode = '503-always'
      sumsHits = 0
      const r503All = await ensureDesktopPetBinary({
        ...baseOpts,
        arch: 'arm64',
        cacheRoot: trackedTmp('dsh-sums-503-all-'),
      })
      assert.equal(r503All.ok, false)
      assert.equal(sumsHits, 2)

      // 5) Insufficient deadline skips retry
      sumsMode = '503-once'
      sumsHits = 0
      const rNoBudget = await ensureDesktopPetBinary({
        ...baseOpts,
        cacheRoot: trackedTmp('dsh-sums-nobudget-'),
        timeoutMs: 100,
        _retryDelayMs: 200,
      })
      assert.equal(rNoBudget.ok, false)
      assert.equal(sumsHits, 1)

      // 6) AbortSignal cancels retry sleep cleanly without firing attempt 2
      sumsMode = '503-once'
      sumsHits = 0
      const ac = new AbortController()
      setTimeout(() => ac.abort(), 30)
      const rAborted = await ensureDesktopPetBinary({
        ...baseOpts,
        cacheRoot: trackedTmp('dsh-sums-abort-'),
        _retryDelayMs: 500,
        signal: ac.signal,
      })
      assert.equal(rAborted.ok, false)
      assert.match(String(rAborted.error || ''), /abort/i)
      assert.equal(sumsHits, 1)
    } finally {
      await closeServer(server)
    }
  })
} finally {
  for (const dir of tempDirs) {
    try { rmSync(dir, { recursive: true, force: true }) } catch {}
  }
}

console.log(`\nSUMMARY: ${passed} passed, ${failed} failed`)
process.exit(failed ? 1 : 0)
