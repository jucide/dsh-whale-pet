/**
 * Secure zero-dependency cross-platform binary downloader and verifier for dsh-whale-pet.
 *
 * Node.js standard library ESM only:
 * - Pinned SHA-256 trust root (lib/release-checksums.json) with official-only SHA256SUMS.txt fallback
 * - HTTPS-only (explicit loopback-only HTTP override for local tests), no HTTPS->HTTP redirect downgrade
 * - Redirect cap (5) and cross-origin Authorization/Cookie stripping
 * - Zero-dependency HTTP CONNECT proxy support (HTTPS_PROXY / HTTP_PROXY / NO_PROXY)
 * - DNS rebinding / private-IP rejection in production mode
 * - Total wall-clock timeout, 64 MB download cap, 64 KB checksum cap
 * - Symlink rejection across cache dirs, temp files, final binary, and sidecars
 * - Atomic temp-file writes (O_CREAT | O_EXCL | O_NOFOLLOW) with Windows retry backoff
 * - Process-wide per-asset download deduplication with waiter-safe AbortSignal cancellation
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import dns from 'node:dns'
import { constants as fsConstants, readFileSync } from 'node:fs'
import { chmod, lstat, mkdir, open, readdir, realpath, rename, unlink } from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import os from 'node:os'
import { dirname, join, relative, resolve, sep } from 'node:path'
import tls from 'node:tls'
import { fileURLToPath } from 'node:url'

const __dirname = dirname(fileURLToPath(import.meta.url))
const DEFAULT_PKG_ROOT = resolve(__dirname, '..')
const DEFAULT_CHECKSUMS_PATH = join(__dirname, 'release-checksums.json')

export const OFFICIAL_RELEASE_BASE = 'https://github.com/jucide/dsh-whale-pet/releases/download'

const MAX_CHECKSUMS_BYTES = 65_536
const MAX_BINARY_BYTES = 64 * 1024 * 1024
const MAX_REDIRECTS = 5
const DEFAULT_TIMEOUT_MS = 60_000
const MAX_PROXY_HEADER_BYTES = 16_384
const STALE_TEMP_AGE_MS = 5 * 60 * 1000
const HEX64_RE = /^[0-9a-fA-F]{64}$/
const SAFE_VERSION_RE = /^[0-9A-Za-z._-]+$/
const WINDOWS_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const EXPLICIT_SCHEME_BLOCKLIST = new Set([
  'socks',
  'socks4',
  'socks4a',
  'socks5',
  'socks5h',
  'http',
  'https',
  'ftp',
  'file',
  'ws',
  'wss',
  'data',
  'javascript',
  'pac',
  'direct',
])
const OFFLINE_ERROR_CODES = new Set([
  'ENOTFOUND',
  'EAI_AGAIN',
  'EAI_NONAME',
  'EAI_NODATA',
  'ECONNREFUSED',
  'ECONNRESET',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'EHOSTDOWN',
  'ENETUNREACH',
  'ENETDOWN',
  'EPIPE',
])

/** @type {Map<string, { promise: Promise<any>, controller: AbortController, activeWaiters: Set<{ deadlineMs: number }>, maxDeadlineMs: number }>} */
const inFlightDownloads = new Map()

class DownloadSecurityError extends Error {
  constructor(message) {
    super(message)
    this.name = 'DownloadSecurityError'
  }
}

class HttpStatusError extends Error {
  constructor(statusCode, url) {
    super(`HTTP ${statusCode} for ${url}`)
    this.name = 'HttpStatusError'
    this.statusCode = statusCode
  }
}

function makeAbortError(message = 'Download aborted') {
  const err = new Error(message)
  err.name = 'AbortError'
  return err
}

function makeTimeoutError(message = 'Download timed out') {
  const err = new Error(message)
  err.name = 'TimeoutError'
  return err
}

function normalizeVersion(version) {
  const v = String(version || '').trim().replace(/^v/, '')
  if (!v || v === '.' || v === '..' || !SAFE_VERSION_RE.test(v)) {
    throw new DownloadSecurityError(`Invalid release version: ${String(version)}`)
  }
  return v
}

function normalizeBaseUrl(rawUrl) {
  return String(rawUrl || '').trim().replace(/\/+$/, '')
}

/**
 * Resolves the target release asset specification for Windows platforms.
 * Returns null for macOS (uses native Swift 6 app), Linux, and unsupported platforms.
 */
export function resolveTargetAssetSpec(platform, arch) {
  if (platform === 'win32' && arch === 'x64') {
    return {
      assetName: 'whale-pet-win32-x64.exe',
      fallbackAssetNames: [],
      isWindows: true,
      localDevBinName: 'whale-pet.exe',
    }
  }
  if (platform === 'win32' && arch === 'arm64') {
    return {
      assetName: 'whale-pet-win32-arm64.exe',
      fallbackAssetNames: ['whale-pet-win32-x64.exe'],
      isWindows: true,
      localDevBinName: 'whale-pet.exe',
    }
  }
  return null
}

/**
 * Strictly parses a standard SHA256SUMS.txt file (<= 64 KB).
 * Supports LF/CRLF, optional binary '*' prefix, blank lines, and '#' comments.
 * Rejects malformed digests, path separators, traversal names, and duplicate entries.
 */
export function parseSha256Sums(text) {
  if (typeof text !== 'string') {
    throw new DownloadSecurityError('SHA256SUMS content must be a string')
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_CHECKSUMS_BYTES) {
    throw new DownloadSecurityError(`SHA256SUMS exceeds ${MAX_CHECKSUMS_BYTES} byte limit`)
  }
  const map = new Map()
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]
    const trimmed = rawLine.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const match = /^([0-9a-fA-F]{64})[ \t]+\*?(.+)$/.exec(trimmed)
    if (!match) {
      throw new DownloadSecurityError(`Malformed SHA256SUMS line ${i + 1}`)
    }
    const digest = match[1].toLowerCase()
    const fileName = match[2]
    if (
      !fileName ||
      fileName === '.' ||
      fileName === '..' ||
      fileName.includes('/') ||
      fileName.includes('\\') ||
      fileName.includes('\0') ||
      /[\x00-\x1f\x7f]/.test(fileName) ||
      fileName !== fileName.trim()
    ) {
      throw new DownloadSecurityError(`Invalid asset filename in SHA256SUMS line ${i + 1}`)
    }
    if (map.has(fileName)) {
      throw new DownloadSecurityError(`Duplicate SHA256SUMS entry for ${fileName}`)
    }
    map.set(fileName, digest)
  }
  return map
}

let cachedDefaultChecksumsLoaded = false
let cachedDefaultChecksums = null
let cachedDefaultChecksumsError = null

function loadDefaultChecksumsData() {
  if (!cachedDefaultChecksumsLoaded) {
    cachedDefaultChecksumsLoaded = true
    try {
      const parsed = JSON.parse(readFileSync(DEFAULT_CHECKSUMS_PATH, 'utf8'))
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        parsed.schemaVersion !== 1 ||
        !parsed.releases ||
        typeof parsed.releases !== 'object'
      ) {
        cachedDefaultChecksumsError = new DownloadSecurityError(
          'Corrupt or unsupported schema in lib/release-checksums.json',
        )
      } else {
        cachedDefaultChecksums = parsed
      }
    } catch (err) {
      cachedDefaultChecksumsError = new DownloadSecurityError(
        `Failed to load pinned checksums manifest (lib/release-checksums.json): ${err?.message || err}`,
      )
    }
  }
  if (cachedDefaultChecksumsError) {
    throw cachedDefaultChecksumsError
  }
  return cachedDefaultChecksums
}

/**
 * Resolves a pinned 64-hex lowercase SHA-256 digest from lib/release-checksums.json
 * (or a caller-supplied checksums object following schemaVersion 1).
 */
export function resolvePinnedSha256(version, assetName, checksumsData = undefined) {
  let ver
  try {
    ver = normalizeVersion(version)
  } catch {
    return null
  }
  if (typeof assetName !== 'string' || !assetName) return null
  const data = checksumsData === undefined ? loadDefaultChecksumsData() : checksumsData
  if (!data || typeof data !== 'object' || data.schemaVersion !== 1) return null
  if (!data.releases || typeof data.releases !== 'object') return null
  if (!Object.hasOwn(data.releases, ver)) return null
  const releaseMap = data.releases[ver]
  if (!releaseMap || typeof releaseMap !== 'object') return null
  if (!Object.hasOwn(releaseMap, assetName)) return null
  const candidate = releaseMap[assetName]
  if (typeof candidate !== 'string' || !HEX64_RE.test(candidate)) return null
  return candidate.toLowerCase()
}

function digestsEqualConstantTime(hexA, hexB) {
  if (!HEX64_RE.test(hexA) || !HEX64_RE.test(hexB)) return false
  const a = Buffer.from(hexA.toLowerCase(), 'hex')
  const b = Buffer.from(hexB.toLowerCase(), 'hex')
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

/**
 * Verifies a regular (non-symlink) file's SHA-256 digest using constant-time comparison.
 */
export async function verifyFileSha256(filePath, expectedHex) {
  if (typeof filePath !== 'string' || !filePath || typeof expectedHex !== 'string' || !HEX64_RE.test(expectedHex)) {
    return false
  }
  let handle
  try {
    const stLink = await lstat(filePath, { bigint: true })
    if (stLink.isSymbolicLink() || !stLink.isFile() || stLink.size > BigInt(MAX_BINARY_BYTES)) return false
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0)
    handle = await open(filePath, flags)
    const st = await handle.stat({ bigint: true })
    if (!st.isFile() || st.size > BigInt(MAX_BINARY_BYTES)) return false
    if (stLink.dev !== st.dev || stLink.ino !== st.ino) return false
    const hash = createHash('sha256')
    const buf = Buffer.allocUnsafe(64 * 1024)
    while (true) {
      const { bytesRead } = await handle.read(buf, 0, buf.length, null)
      if (bytesRead === 0) break
      hash.update(buf.subarray(0, bytesRead))
    }
    return digestsEqualConstantTime(hash.digest('hex'), expectedHex)
  } catch {
    return false
  } finally {
    if (handle) {
      try { await handle.close() } catch {}
    }
  }
}

function stripBrackets(hostname) {
  const s = String(hostname || '').toLowerCase()
  if (s.startsWith('[') && s.endsWith(']')) {
    return s.slice(1, -1)
  }
  return s.endsWith('.') ? s.slice(0, -1) : s
}

function silenceStreamError(stream) {
  if (!stream || stream._dshErrSilenced) return
  stream._dshErrSilenced = true
  stream.on('error', () => {})
}

function isDisallowedIpv4(ip) {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [a, b, c] = parts
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 100 && b >= 64 && b <= 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 0 && c === 0) return true
  if (a === 192 && b === 0 && c === 2) return true
  if (a === 192 && b === 88 && c === 99) return true
  if (a === 192 && b === 168) return true
  if (a === 198 && (b === 18 || b === 19)) return true
  if (a === 198 && b === 51 && c === 100) return true
  if (a === 203 && b === 0 && c === 113) return true
  if (a >= 224) return true
  return false
}

function parseIpv6Hextets(raw) {
  const clean = stripBrackets(raw)
  if (!clean || clean.includes('%')) return null
  if (net.isIP(clean) !== 6) return null

  let work = clean
  let v4Hextets = null
  const lastColon = work.lastIndexOf(':')
  if (lastColon !== -1) {
    const tail = work.slice(lastColon + 1)
    if (tail.includes('.')) {
      const octets = tail.split('.').map(Number)
      if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
        return null
      }
      v4Hextets = [
        (octets[0] << 8) | octets[1],
        (octets[2] << 8) | octets[3],
      ]
      work = work.slice(0, lastColon + 1)
      if (work.endsWith(':') && !work.endsWith('::')) {
        work = work.slice(0, -1)
      }
    }
  }

  const halves = work.split('::')
  if (halves.length > 2) return null

  const parseGroup = (part) => {
    if (!part) return []
    const items = part.split(':')
    const out = []
    for (const item of items) {
      if (!/^[0-9a-f]{1,4}$/i.test(item)) return null
      out.push(parseInt(item, 16))
    }
    return out
  }

  const left = parseGroup(halves[0])
  const right = halves.length === 2 ? parseGroup(halves[1]) : []
  if (!left || !right) return null

  const tailCount = v4Hextets ? 2 : 0
  if (halves.length === 2) {
    const missing = 8 - (left.length + right.length + tailCount)
    if (missing < 1) return null
    const full = [...left, ...new Array(missing).fill(0), ...right, ...(v4Hextets || [])]
    return full.length === 8 ? full : null
  }
  const full = [...left, ...(v4Hextets || [])]
  return full.length === 8 ? full : null
}

function hextetsToIpv4(hi, lo) {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`
}

function isDisallowedIpv6(h, allowLoopback = false) {
  // ::/128 (unspecified)
  if (h.every((v) => v === 0)) return true
  // ::1/128 (loopback)
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0 && h[6] === 0 && h[7] === 1) {
    return !allowLoopback
  }
  // ::/96 (deprecated IPv4-compatible, e.g. ::127.0.0.1)
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) return true
  // ::ffff:0:0/96 (IPv4-mapped)
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
    return isDisallowedIpv4(hextetsToIpv4(h[6], h[7]))
  }
  // ::ffff:0:0:0/96 (IPv4-translated)
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) return true
  // 64:ff9b::/96 (NAT64 well-known)
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) return true
  // 64:ff9b:1::/48 (NAT64 local)
  if (h[0] === 0x0064 && h[1] === 0xff9b && h[2] === 0x0001) return true
  // 100::/64 (discard-only)
  if (h[0] === 0x0100 && h[1] === 0 && h[2] === 0 && h[3] === 0) return true
  // 2001:0000::/32 (Teredo)
  if (h[0] === 0x2001 && h[1] === 0x0000) return true
  // 2001:2::/48 (Benchmarking)
  if (h[0] === 0x2001 && h[1] === 0x0002 && h[2] === 0x0000) return true
  // 2001:10::/28 (ORCHID)
  if (h[0] === 0x2001 && (h[1] & 0xfff0) === 0x0010) return true
  // 2001:20::/28 (ORCHIDv2)
  if (h[0] === 0x2001 && (h[1] & 0xfff0) === 0x0020) return true
  // 2001:db8::/32 (documentation)
  if (h[0] === 0x2001 && h[1] === 0x0db8) return true
  // 2002::/16 (6to4)
  if (h[0] === 0x2002) return true
  // fc00::/7 (ULA)
  if ((h[0] & 0xfe00) === 0xfc00) return true
  // fe80::/10 (link-local)
  if ((h[0] & 0xffc0) === 0xfe80) return true
  // fec0::/10 (deprecated site-local)
  if ((h[0] & 0xffc0) === 0xfec0) return true
  // ff00::/8 (multicast)
  if ((h[0] & 0xff00) === 0xff00) return true
  return false
}

function isDisallowedIp(ip, allowLoopback = false) {
  const clean = stripBrackets(ip)
  if (!clean || clean.includes('%')) return true
  if (allowLoopback && clean === '127.0.0.1') return false
  const family = net.isIP(clean)
  if (family === 4) return isDisallowedIpv4(clean)
  if (family === 6) {
    const hextets = parseIpv6Hextets(clean)
    if (!hextets) return true
    return isDisallowedIpv6(hextets, allowLoopback)
  }
  return true
}

function validateDownloadUrl(rawUrl, { allowHttpLoopback = false, hadHttps = false } = {}) {
  let url
  try {
    url = new URL(rawUrl)
  } catch {
    throw new DownloadSecurityError(`Invalid download URL: ${rawUrl}`)
  }
  if (url.username || url.password) {
    throw new DownloadSecurityError('Refusing URL containing embedded credentials')
  }
  if (url.port !== '') {
    const portNum = Number(url.port)
    if (!/^\d+$/.test(url.port) || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new DownloadSecurityError(`Invalid download URL port: ${url.port}`)
    }
  }
  const rawHostname = String(url.hostname || '').toLowerCase()
  if (!rawHostname) {
    throw new DownloadSecurityError('Download URL missing hostname')
  }
  const isBracketed = rawHostname.startsWith('[') && rawHostname.endsWith(']')
  if (!isBracketed && (rawHostname.startsWith('.') || rawHostname.includes('..'))) {
    throw new DownloadSecurityError(`Refusing invalid hostname with empty DNS label: ${rawHostname}`)
  }
  const hostname = stripBrackets(rawHostname)
  if (!hostname) {
    throw new DownloadSecurityError('Download URL missing hostname')
  }
  if (url.protocol === 'http:') {
    if (!allowHttpLoopback) {
      throw new DownloadSecurityError('Refusing insecure http:// download URL')
    }
    if (hadHttps) {
      throw new DownloadSecurityError('Refusing HTTPS to HTTP redirect downgrade')
    }
    if (hostname !== '127.0.0.1' && hostname !== '::1') {
      throw new DownloadSecurityError('Loopback HTTP override only permits 127.0.0.1 or [::1]')
    }
    return url
  }
  if (url.protocol !== 'https:') {
    throw new DownloadSecurityError(`Unsupported URL protocol: ${url.protocol}`)
  }
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    throw new DownloadSecurityError('Refusing localhost download URL')
  }
  if (net.isIP(hostname) !== 0 && isDisallowedIp(hostname, allowHttpLoopback)) {
    throw new DownloadSecurityError(`Refusing private or loopback IP download URL: ${hostname}`)
  }
  return url
}

function shouldBypassProxy(targetUrl) {
  const rawNoProxy = process.env.NO_PROXY || process.env.no_proxy || ''
  if (!rawNoProxy.trim()) return false
  const targetHost = stripBrackets(targetUrl.hostname)
  const targetPort = targetUrl.port || (targetUrl.protocol === 'https:' ? '443' : '80')
  const entries = rawNoProxy.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
  for (const entry of entries) {
    if (entry === '*') return true
    let hostPart = entry
    let portPart = null
    if (entry.startsWith('[')) {
      const endBracket = entry.indexOf(']')
      if (endBracket > 0) {
        hostPart = entry.slice(1, endBracket)
        if (entry[endBracket + 1] === ':') portPart = entry.slice(endBracket + 2)
      }
    } else {
      const lastColon = entry.lastIndexOf(':')
      if (lastColon > 0 && entry.indexOf(':') === lastColon) {
        hostPart = entry.slice(0, lastColon)
        portPart = entry.slice(lastColon + 1)
      }
    }
    if (portPart && portPart !== targetPort) continue
    const cleanPattern = hostPart.replace(/^\*\./, '').replace(/^\./, '').replace(/\.$/, '')
    if (!cleanPattern) continue
    if (targetHost === cleanPattern) {
      return true
    }
    if (
      net.isIP(targetHost) === 0 &&
      net.isIP(cleanPattern) === 0 &&
      targetHost.endsWith(`.${cleanPattern}`)
    ) {
      return true
    }
  }
  return false
}

function normalizeProxyEnvValue(rawTrimmed) {
  if (rawTrimmed.includes('://')) return rawTrimmed
  // Accept Windows/corporate scheme-less proxy notation like `127.0.0.1:7890`, `proxy.corp:8080`, `[::1]:7890`,
  // or `user:pass@proxy.corp:8080`, while rejecting explicit unsupported schemes such as `socks5:foo`.
  if (rawTrimmed.startsWith('[')) {
    return `http://${rawTrimmed}`
  }
  const colonIdx = rawTrimmed.indexOf(':')
  if (colonIdx === -1) {
    if (!/[\s/@]/.test(rawTrimmed)) {
      return `http://${rawTrimmed}`
    }
    return rawTrimmed
  }
  const beforeColon = rawTrimmed.slice(0, colonIdx).toLowerCase()
  if (EXPLICIT_SCHEME_BLOCKLIST.has(beforeColon)) {
    return rawTrimmed
  }
  if (/^[^/:@\s]+:\d+(?:\/.*)?$/.test(rawTrimmed)) {
    return `http://${rawTrimmed}`
  }
  if (/^[^/:@\s]+:[^@\s]*@(?:\[[^\]]+\]|[^/:@\s]+)(?::\d+)?(?:\/.*)?$/.test(rawTrimmed)) {
    return `http://${rawTrimmed}`
  }
  return rawTrimmed
}

function resolveProxyUrl(targetUrl) {
  if (shouldBypassProxy(targetUrl)) return null
  const raw = targetUrl.protocol === 'https:'
    ? (process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || '')
    : (process.env.HTTP_PROXY || process.env.http_proxy || '')
  const rawTrimmed = raw.trim()
  if (!rawTrimmed) return null
  const normalizedRaw = normalizeProxyEnvValue(rawTrimmed)
  let parsed
  try {
    parsed = new URL(normalizedRaw)
  } catch {
    throw new DownloadSecurityError('Invalid proxy URL configured in environment')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new DownloadSecurityError(`Unsupported proxy protocol: ${parsed.protocol}`)
  }
  if (parsed.port !== '') {
    const portNum = Number(parsed.port)
    if (!/^\d+$/.test(parsed.port) || !Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new DownloadSecurityError(`Invalid proxy URL port: ${parsed.port}`)
    }
  }
  const rawProxyHost = String(parsed.hostname || '').toLowerCase()
  const proxyBracketed = rawProxyHost.startsWith('[') && rawProxyHost.endsWith(']')
  if (!proxyBracketed && (rawProxyHost.startsWith('.') || rawProxyHost.includes('..'))) {
    throw new DownloadSecurityError(`Refusing invalid proxy hostname: ${rawProxyHost}`)
  }
  if (!stripBrackets(rawProxyHost)) {
    throw new DownloadSecurityError('Proxy URL missing hostname')
  }
  return parsed
}

function getDeadlineValue(deadlineOrFn) {
  return typeof deadlineOrFn === 'function' ? deadlineOrFn() : deadlineOrFn
}

function remainingMsOrThrow(deadlineOrFn) {
  const remaining = getDeadlineValue(deadlineOrFn) - Date.now()
  if (remaining <= 0) throw makeTimeoutError('Download deadline exceeded')
  return remaining
}

function setDeadlineTimer(deadlineOrFn, onTimeout) {
  let timer = null
  let cleared = false
  const schedule = () => {
    if (cleared) return
    const remaining = getDeadlineValue(deadlineOrFn) - Date.now()
    if (remaining <= 0) {
      onTimeout()
      return
    }
    timer = setTimeout(() => {
      timer = null
      schedule()
    }, remaining)
  }
  schedule()
  return () => {
    cleared = true
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  }
}

function decodeProxyAuthHeader(proxyUrl) {
  if (!proxyUrl.username && !proxyUrl.password) return null
  let user
  let pass
  try {
    user = decodeURIComponent(proxyUrl.username)
    pass = decodeURIComponent(proxyUrl.password)
  } catch {
    throw new DownloadSecurityError('Invalid percent-encoding in proxy credentials')
  }
  return `Basic ${Buffer.from(`${user}:${pass}`, 'utf8').toString('base64')}`
}

function openConnectTunnel(proxyUrl, targetUrl, deadlineMs, signal) {
  return new Promise((resolveSocket, rejectSocket) => {
    if (signal?.aborted) {
      rejectSocket(makeAbortError())
      return
    }
    let proxyAuthHeader = null
    try {
      remainingMsOrThrow(deadlineMs)
      proxyAuthHeader = decodeProxyAuthHeader(proxyUrl)
    } catch (err) {
      rejectSocket(err)
      return
    }

    const proxyHost = stripBrackets(proxyUrl.hostname)
    const proxyPort = Number(proxyUrl.port || (proxyUrl.protocol === 'https:' ? 443 : 80))
    const rawTargetHost = stripBrackets(targetUrl.hostname)
    const connectHost = net.isIP(rawTargetHost) === 6 ? `[${rawTargetHost}]` : rawTargetHost
    const targetPort = Number(targetUrl.port || 443)
    const authority = `${connectHost}:${targetPort}`

    if (!Number.isInteger(proxyPort) || proxyPort < 1 || proxyPort > 65535) {
      rejectSocket(new DownloadSecurityError(`Invalid proxy port: ${proxyPort}`))
      return
    }
    if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
      rejectSocket(new DownloadSecurityError(`Invalid target port: ${targetPort}`))
      return
    }
    if (/[\r\n\0\s]/.test(authority)) {
      rejectSocket(new DownloadSecurityError('Invalid characters in CONNECT authority'))
      return
    }

    let settled = false
    let proxySocket = null
    let tlsSocket = null
    let clearDeadline = null

    const cleanup = () => {
      if (clearDeadline) {
        clearDeadline()
        clearDeadline = null
      }
      signal?.removeEventListener?.('abort', onAbort)
    }

    const fail = (err) => {
      if (settled) return
      settled = true
      cleanup()
      silenceStreamError(tlsSocket)
      silenceStreamError(proxySocket)
      try { tlsSocket?.destroy() } catch {}
      try { proxySocket?.destroy() } catch {}
      rejectSocket(err)
    }

    const onAbort = () => fail(makeAbortError())
    signal?.addEventListener?.('abort', onAbort, { once: true })
    if (signal?.aborted) {
      fail(makeAbortError())
      return
    }
    clearDeadline = setDeadlineTimer(deadlineMs, () => fail(makeTimeoutError('Proxy CONNECT timed out')))

    const onConnected = () => {
      if (settled) return
      try {
        const lines = [
          `CONNECT ${authority} HTTP/1.1`,
          `Host: ${authority}`,
        ]
        if (proxyAuthHeader) {
          lines.push(`Proxy-Authorization: ${proxyAuthHeader}`)
        }
        lines.push('', '')
        proxySocket.write(lines.join('\r\n'))
      } catch (err) {
        fail(err)
      }
    }

    const connectOpts = { host: proxyHost, port: proxyPort }
    proxySocket = proxyUrl.protocol === 'https:'
      ? tls.connect({
          ...connectOpts,
          servername: net.isIP(proxyHost) ? undefined : proxyHost,
          ...(net.isIP(proxyHost)
            ? { checkServerIdentity: (_h, cert) => tls.checkServerIdentity(proxyHost, cert) }
            : {}),
          minVersion: 'TLSv1.2',
        }, onConnected)
      : net.connect(connectOpts, onConnected)

    const headerChunks = []
    let headerLen = 0
    let tailBuf = Buffer.alloc(0)
    let headersComplete = false
    const onData = (chunk) => {
      if (settled) return
      headerLen += chunk.length
      if (headerLen > MAX_PROXY_HEADER_BYTES) {
        fail(new DownloadSecurityError('Proxy CONNECT response headers exceeded limit'))
        return
      }
      headerChunks.push(chunk)
      const searchBuf = tailBuf.length > 0 ? Buffer.concat([tailBuf, chunk]) : chunk
      if (searchBuf.indexOf('\r\n\r\n') === -1) {
        tailBuf = searchBuf.subarray(Math.max(0, searchBuf.length - 3))
        return
      }
      headersComplete = true
      const headerBuf = Buffer.concat(headerChunks, headerLen)
      const sepIdx = headerBuf.indexOf('\r\n\r\n')
      proxySocket.removeListener('data', onData)
      const headText = headerBuf.subarray(0, sepIdx).toString('latin1')
      const extra = headerBuf.subarray(sepIdx + 4)
      const statusLine = headText.split('\r\n')[0] || ''
      const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})\b/.exec(statusLine)
      if (!statusMatch || statusMatch[1] !== '200') {
        fail(new Error(`Proxy CONNECT failed: ${statusLine || 'invalid response'}`))
        return
      }
      proxySocket.pause()
      if (extra.length > 0) proxySocket.unshift(extra)
      try {
        const targetIsIp = net.isIP(rawTargetHost) !== 0
        tlsSocket = tls.connect({
          socket: proxySocket,
          host: rawTargetHost,
          servername: targetIsIp ? undefined : rawTargetHost,
          ...(targetIsIp
            ? { checkServerIdentity: (_h, cert) => tls.checkServerIdentity(rawTargetHost, cert) }
            : {}),
          minVersion: 'TLSv1.2',
        })
      } catch (err) {
        fail(err)
        return
      }
      tlsSocket.once('secureConnect', () => {
        if (settled) return
        settled = true
        cleanup()
        proxySocket.removeListener('error', fail)
        tlsSocket.removeListener('error', fail)
        const onPreHandoverErr = (err) => {
          if (!tlsSocket._tunnelError) tlsSocket._tunnelError = err
        }
        tlsSocket.on('error', onPreHandoverErr)
        tlsSocket._detachPreHandoverErr = () => {
          tlsSocket.removeListener('error', onPreHandoverErr)
          tlsSocket._detachPreHandoverErr = null
        }
        const forwardErr = (err) => {
          const hasExternalListener = tlsSocket.listeners('error').some((fn) => fn !== onPreHandoverErr)
          if (hasExternalListener) {
            try { tlsSocket.destroy(err) } catch {}
          } else {
            if (!tlsSocket._tunnelError) tlsSocket._tunnelError = err
            try { tlsSocket.destroy() } catch {}
          }
        }
        proxySocket.on('error', forwardErr)
        tlsSocket.once('close', () => {
          proxySocket.removeListener('error', forwardErr)
          silenceStreamError(proxySocket)
          try { proxySocket.destroy() } catch {}
        })
        resolveSocket(tlsSocket)
      })
      tlsSocket.once('close', () => {
        if (!settled) fail(new Error('Proxy closed tunnel during TLS handshake'))
      })
      tlsSocket.on('error', fail)
    }

    proxySocket.on('data', onData)
    proxySocket.on('error', fail)
    proxySocket.once('end', () => {
      if (!settled && !headersComplete) {
        fail(new Error('Proxy closed connection before completing CONNECT'))
      }
    })
    proxySocket.once('close', () => {
      if (!settled && !tlsSocket) {
        fail(new Error('Proxy closed connection before completing CONNECT'))
      }
    })
  })
}

function makeSafeLookup(allowLoopback) {
  return (hostname, options, callback) => {
    const opts = typeof options === 'object' && options !== null ? options : { family: options }
    dns.lookup(hostname, { ...opts, all: true }, (err, addresses) => {
      if (err) {
        callback(err)
        return
      }
      if (!Array.isArray(addresses) || addresses.length === 0) {
        callback(new DownloadSecurityError(`DNS resolution returned no addresses for ${hostname}`))
        return
      }
      for (const entry of addresses) {
        if (isDisallowedIp(entry.address, allowLoopback)) {
          callback(new DownloadSecurityError(`Refusing private/loopback resolved IP ${entry.address} for ${hostname}`))
          return
        }
      }
      if (opts.all) {
        callback(null, addresses)
      } else {
        callback(null, addresses[0].address, addresses[0].family)
      }
    })
  }
}

async function openHttpResponse(rawUrl, {
  allowHttpLoopback = false,
  deadlineMs,
  signal,
  headers = {},
}) {
  let currentUrl = validateDownloadUrl(rawUrl, { allowHttpLoopback, hadHttps: false })
  let hadHttps = currentUrl.protocol === 'https:'
  let activeHeaders = { ...headers }

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    if (signal?.aborted) throw makeAbortError()
    remainingMsOrThrow(deadlineMs)
    const proxyUrl = resolveProxyUrl(currentUrl)
    const useHttpProxyForward = Boolean(proxyUrl && currentUrl.protocol === 'http:')
    const proxyAuthHeader = useHttpProxyForward ? decodeProxyAuthHeader(proxyUrl) : null
    let tunneledSocket = null
    if (proxyUrl && currentUrl.protocol === 'https:') {
      tunneledSocket = await openConnectTunnel(proxyUrl, currentUrl, deadlineMs, signal)
    }
    if (tunneledSocket?._tunnelError) {
      const tunnelErr = tunneledSocket._tunnelError
      try { tunneledSocket._detachPreHandoverErr?.() } catch {}
      silenceStreamError(tunneledSocket)
      try { tunneledSocket.destroy() } catch {}
      throw tunnelErr
    }
    try {
      if (signal?.aborted) throw makeAbortError()
      remainingMsOrThrow(deadlineMs)
    } catch (err) {
      try { tunneledSocket?._detachPreHandoverErr?.() } catch {}
      silenceStreamError(tunneledSocket)
      try { tunneledSocket?.destroy() } catch {}
      throw err
    }

    const res = await new Promise((resolveRes, rejectRes) => {
      let settled = false
      let req = null
      let clearDeadline = null

      const cleanup = () => {
        if (clearDeadline) {
          clearDeadline()
          clearDeadline = null
        }
        signal?.removeEventListener?.('abort', onAbort)
      }

      const fail = (err) => {
        if (settled) return
        settled = true
        cleanup()
        try { tunneledSocket?._detachPreHandoverErr?.() } catch {}
        silenceStreamError(tunneledSocket)
        try { req?.destroy() } catch {}
        try { tunneledSocket?.destroy() } catch {}
        rejectRes(err)
      }

      const onAbort = () => fail(makeAbortError())
      signal?.addEventListener?.('abort', onAbort, { once: true })
      if (signal?.aborted) {
        fail(makeAbortError())
        return
      }
      clearDeadline = setDeadlineTimer(deadlineMs, () => fail(makeTimeoutError('HTTP request timed out')))

      const transport = useHttpProxyForward
        ? (proxyUrl.protocol === 'https:' ? https : http)
        : (currentUrl.protocol === 'https:' ? https : http)

      const reqHeaders = { Connection: 'close', ...activeHeaders }
      if (useHttpProxyForward && proxyAuthHeader) {
        reqHeaders['Proxy-Authorization'] = proxyAuthHeader
      }
      if (tunneledSocket) {
        reqHeaders.Host = currentUrl.host
      }

      const proxyHost = useHttpProxyForward ? stripBrackets(proxyUrl.hostname) : ''
      const proxyIsIp = useHttpProxyForward && net.isIP(proxyHost) !== 0
      const reqOptions = useHttpProxyForward
        ? {
            hostname: proxyHost,
            port: Number(proxyUrl.port || (proxyUrl.protocol === 'https:' ? 443 : 80)),
            path: currentUrl.toString(),
            method: 'GET',
            headers: {
              ...reqHeaders,
              Host: currentUrl.host,
            },
            agent: false,
            ...(proxyUrl.protocol === 'https:'
              ? {
                  minVersion: 'TLSv1.2',
                  servername: proxyIsIp ? undefined : proxyHost,
                  ...(proxyIsIp
                    ? { checkServerIdentity: (_h, cert) => tls.checkServerIdentity(proxyHost, cert) }
                    : {}),
                }
              : {}),
          }
        : {
            hostname: stripBrackets(currentUrl.hostname),
            port: Number(currentUrl.port || (currentUrl.protocol === 'https:' ? 443 : 80)),
            path: `${currentUrl.pathname}${currentUrl.search}`,
            method: 'GET',
            headers: reqHeaders,
            ...(tunneledSocket
              ? {
                  createConnection: () => {
                    tunneledSocket._detachPreHandoverErr?.()
                    return tunneledSocket
                  },
                }
              : {
                  agent: false,
                  lookup: makeSafeLookup(allowHttpLoopback),
                  ...(currentUrl.protocol === 'https:' ? { minVersion: 'TLSv1.2' } : {}),
                }),
          }

      req = transport.request(reqOptions, (response) => {
        if (settled) {
          silenceStreamError(response)
          response.resume()
          response.destroy()
          return
        }
        let earlyErr = null
        const onEarlyErr = (err) => {
          if (!earlyErr) earlyErr = err
        }
        response.on('error', onEarlyErr)
        response._consumeEarlyError = () => {
          response.removeListener('error', onEarlyErr)
          response._consumeEarlyError = null
          const err = earlyErr
          earlyErr = null
          return err
        }
        settled = true
        cleanup()
        resolveRes(response)
      })
      req.on('error', fail)
      req.end()
    })

    const status = res.statusCode || 0
    if ([301, 302, 303, 307, 308].includes(status)) {
      const loc = res.headers.location
      silenceStreamError(res.socket)
      silenceStreamError(tunneledSocket)
      res.resume()
      res.destroy()
      try { res.socket?.destroy() } catch {}
      try { tunneledSocket?.destroy() } catch {}
      if (!loc || typeof loc !== 'string') {
        throw new DownloadSecurityError(`Redirect response (${status}) missing Location header`)
      }
      if (redirects >= MAX_REDIRECTS) {
        throw new DownloadSecurityError(`Exceeded maximum redirect limit (${MAX_REDIRECTS})`)
      }
      let resolvedNextUrl
      try {
        resolvedNextUrl = new URL(loc, currentUrl).toString()
      } catch {
        throw new DownloadSecurityError(`Invalid redirect Location URL: ${loc}`)
      }
      const nextUrl = validateDownloadUrl(resolvedNextUrl, {
        allowHttpLoopback,
        hadHttps,
      })
      if (nextUrl.origin !== currentUrl.origin) {
        for (const key of Object.keys(activeHeaders)) {
          const lower = key.toLowerCase()
          if (lower === 'authorization' || lower === 'cookie') {
            delete activeHeaders[key]
          }
        }
      }
      currentUrl = nextUrl
      hadHttps = hadHttps || currentUrl.protocol === 'https:'
      continue
    }

    if (status < 200 || status >= 300) {
      silenceStreamError(res.socket)
      silenceStreamError(tunneledSocket)
      res.resume()
      res.destroy()
      try { res.socket?.destroy() } catch {}
      try { tunneledSocket?.destroy() } catch {}
      throw new HttpStatusError(status, currentUrl.toString())
    }

    return { res, finalUrl: currentUrl, tunneledSocket }
  }

  throw new DownloadSecurityError(`Exceeded maximum redirect limit (${MAX_REDIRECTS})`)
}

async function fetchTextLimited(url, { maxBytes, allowHttpLoopback, deadlineMs, signal }) {
  const { res, tunneledSocket } = await openHttpResponse(url, {
    allowHttpLoopback,
    deadlineMs,
    signal,
    headers: { 'User-Agent': 'dsh-whale-pet-downloader/1.1.0' },
  })
  let clearDeadline = null
  const onAbort = () => res.destroy(makeAbortError())
  signal?.addEventListener?.('abort', onAbort, { once: true })
  try {
    if (signal?.aborted) throw makeAbortError()
    const contentLengthHeader = res.headers['content-length']
    if (contentLengthHeader !== undefined) {
      const expectedLen = Number(contentLengthHeader)
      if (Number.isFinite(expectedLen) && expectedLen > maxBytes) {
        throw new DownloadSecurityError(`Response size ${expectedLen} exceeds ${maxBytes} byte limit`)
      }
    }
    remainingMsOrThrow(deadlineMs)
    clearDeadline = setDeadlineTimer(deadlineMs, () => res.destroy(makeTimeoutError('Download deadline exceeded')))
    const earlyErr = res._consumeEarlyError?.()
    if (earlyErr) throw earlyErr
    const chunks = []
    let total = 0
    for await (const chunk of res) {
      remainingMsOrThrow(deadlineMs)
      total += chunk.length
      if (total > maxBytes) {
        throw new DownloadSecurityError(`Response body exceeds ${maxBytes} byte limit`)
      }
      chunks.push(chunk)
    }
    if (clearDeadline) {
      clearDeadline()
      clearDeadline = null
    }
    signal?.removeEventListener?.('abort', onAbort)
    silenceStreamError(res)
    return Buffer.concat(chunks).toString('utf8')
  } finally {
    if (clearDeadline) clearDeadline()
    signal?.removeEventListener?.('abort', onAbort)
    res._consumeEarlyError?.()
    silenceStreamError(res)
    silenceStreamError(res.socket)
    silenceStreamError(tunneledSocket)
    try { res.destroy() } catch {}
    try { res.socket?.destroy() } catch {}
    try { tunneledSocket?.destroy() } catch {}
  }
}

function isSameOrUnder(candidate, base, isWindows = false) {
  const cmpCandidate = isWindows ? candidate.toLowerCase() : candidate
  const cmpBase = isWindows ? base.toLowerCase() : base
  const normBase = cmpBase.endsWith(sep) ? cmpBase : `${cmpBase}${sep}`
  return cmpCandidate === cmpBase || cmpCandidate.startsWith(normBase)
}

function assertSafePosixDirStat(st, cur, { requireSelfOwned = false } = {}) {
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new DownloadSecurityError(`Refusing symlink or non-directory path: ${cur}`)
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : null
  if (uid !== null) {
    if (requireSelfOwned) {
      if (st.uid !== uid) {
        throw new DownloadSecurityError(`Refusing directory not owned by current user: ${cur}`)
      }
    } else if (st.uid !== uid && st.uid !== 0) {
      throw new DownloadSecurityError(`Refusing directory owned by untrusted user (uid ${st.uid}): ${cur}`)
    }
  }
  const isWorldWritable = (st.mode & 0o002) !== 0
  const isRootSticky = st.uid === 0 && (st.mode & 0o1000) !== 0
  if (isWorldWritable && !isRootSticky) {
    throw new DownloadSecurityError(`Refusing world-writable directory without root sticky bit: ${cur}`)
  }
}

async function ensureDirSegment(cur, { isWindows, checkOwnership, enforceMode0700 }) {
  let exists = false
  let st = null
  try {
    st = await lstat(cur)
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new DownloadSecurityError(`Refusing symlink or non-directory path: ${cur}`)
    }
    exists = true
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err
  }
  if (!exists) {
    try {
      await mkdir(cur, { mode: 0o700 })
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err
    }
    st = await lstat(cur)
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new DownloadSecurityError(`Refusing symlink or non-directory path: ${cur}`)
    }
  }
  if (!isWindows) {
    assertSafePosixDirStat(st, cur, { requireSelfOwned: checkOwnership })
    if (enforceMode0700 || !exists) {
      let dirHandle = null
      try {
        const flags = fsConstants.O_RDONLY
          | (fsConstants.O_NOFOLLOW || 0)
          | (fsConstants.O_DIRECTORY || 0)
        dirHandle = await open(cur, flags)
        const fdStat = await dirHandle.stat()
        assertSafePosixDirStat(fdStat, cur, { requireSelfOwned: checkOwnership })
        await dirHandle.chmod(0o700)
      } catch (err) {
        if (err?.name === 'DownloadSecurityError' || err?.code === 'ELOOP' || err?.code === 'ENOTDIR') {
          throw err?.name === 'DownloadSecurityError'
            ? err
            : new DownloadSecurityError(`Refusing symlink or non-directory path: ${cur}`)
        }
        const stCheck = await lstat(cur)
        assertSafePosixDirStat(stCheck, cur, { requireSelfOwned: checkOwnership })
        if ((stCheck.mode & 0o077) !== 0) {
          throw new DownloadSecurityError(`Failed to restrict cache directory permissions to 0700: ${cur}`)
        }
      } finally {
        if (dirHandle) try { await dirHandle.close() } catch {}
      }
    }
  }
}

async function ensureSafeDir(dirPath, isWindows) {
  const absDir = resolve(dirPath)
  const absHome = resolve(os.homedir())
  const realHome = await realpath(absHome).catch(() => null)
  const absTmp = resolve(os.tmpdir())
  const realTmp = await realpath(absTmp).catch(() => absTmp)

  let anchor = null
  let strictAncestorOwnership = false
  if (isSameOrUnder(absDir, absHome, isWindows)) {
    anchor = absHome
    strictAncestorOwnership = true
  } else if (realHome && isSameOrUnder(absDir, realHome, isWindows)) {
    anchor = realHome
    strictAncestorOwnership = true
  } else if (isSameOrUnder(absDir, absTmp, isWindows)) {
    anchor = absTmp
    strictAncestorOwnership = true
  } else if (isSameOrUnder(absDir, realTmp, isWindows)) {
    anchor = realTmp
    strictAncestorOwnership = true
  } else {
    // Walk up the existing parent chain to verify every segment down to dirPath
    let cur = absDir
    while (true) {
      try {
        await lstat(cur)
        anchor = cur
        break
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err
      }
      const parent = dirname(cur)
      if (parent === cur) {
        anchor = cur
        break
      }
      cur = parent
    }
    // Also continue walking above anchor if parent exists, up to root, stopping only at root
    let checkAnc = anchor
    while (true) {
      const st = await lstat(checkAnc)
      if (!isWindows) {
        assertSafePosixDirStat(st, checkAnc, { requireSelfOwned: false })
      } else if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new DownloadSecurityError(`Refusing symlink or non-directory path: ${checkAnc}`)
      }
      const parent = dirname(checkAnc)
      if (parent === checkAnc) break
      checkAnc = parent
    }
  }

  const isSamePath = (a, b) => {
    if (!a || !b) return false
    return isWindows ? a.toLowerCase() === b.toLowerCase() : a === b
  }

  if (strictAncestorOwnership) {
    await ensureDirSegment(anchor, {
      isWindows,
      checkOwnership: isSamePath(anchor, absHome) || isSamePath(anchor, realHome) || isSamePath(anchor, absDir),
      enforceMode0700: isSamePath(anchor, absDir),
    })
  } else if (isSamePath(anchor, absDir)) {
    await ensureDirSegment(anchor, {
      isWindows,
      checkOwnership: true,
      enforceMode0700: true,
    })
    return
  }

  const rel = isSamePath(absDir, anchor) ? '' : relative(anchor, absDir)
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || rel.startsWith('..\\')) {
    throw new DownloadSecurityError(`Refusing directory path escaping anchor: ${absDir}`)
  }
  const parts = rel ? rel.split(/[\\/]+/).filter(Boolean) : []
  let current = anchor
  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i])
    const isTarget = i === parts.length - 1
    await ensureDirSegment(current, {
      isWindows,
      checkOwnership: strictAncestorOwnership || isTarget,
      enforceMode0700: isTarget,
    })
  }
}

async function assertNotSymlinkIfExists(filePath) {
  try {
    const st = await lstat(filePath)
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new DownloadSecurityError(`Refusing symlink or non-regular file in cache: ${filePath}`)
    }
    return st
  } catch (err) {
    if (err?.code === 'ENOENT') return null
    throw err
  }
}

function sleepAbortable(ms, signal) {
  if (signal?.aborted) return Promise.reject(makeAbortError())
  return new Promise((resolveSleep, rejectSleep) => {
    const onAbort = () => {
      clearTimeout(timer)
      rejectSleep(makeAbortError())
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolveSleep()
    }, ms)
    signal?.addEventListener?.('abort', onAbort, { once: true })
    if (signal?.aborted) onAbort()
  })
}

async function unlinkWithWindowsRetry(filePath, isWindows) {
  const backoffs = [50, 150, 300, 600]
  const maxAttempts = isWindows ? backoffs.length + 1 : 1
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      await unlink(filePath)
      return true
    } catch (err) {
      if (err?.code === 'ENOENT') return true
      if (!isWindows || !WINDOWS_RETRY_CODES.has(err?.code) || attempt >= maxAttempts) {
        return false
      }
      await new Promise((r) => setTimeout(r, backoffs[attempt - 1] || 600))
    }
  }
  return false
}

async function pruneStaleTempFiles(versionDir, isWindows) {
  try {
    const entries = await readdir(versionDir)
    const cutoff = Date.now() - STALE_TEMP_AGE_MS
    for (const name of entries) {
      const isStaleTmp = name.startsWith('.') && name.endsWith('.tmp')
      const isStaleOld = /\.old\.\d+\.[0-9a-f]+$/i.test(name)
      if (!isStaleTmp && !isStaleOld) continue
      const fullPath = join(versionDir, name)
      try {
        const st = await lstat(fullPath)
        if (st.isSymbolicLink() || !st.isFile()) continue
        if (st.mtimeMs < cutoff) {
          await unlinkWithWindowsRetry(fullPath, isWindows)
        }
      } catch {
        // Ignore per-file cleanup failures
      }
    }
  } catch {
    // Ignore directory scan failures
  }
}

async function renameWithWindowsRetry(srcPath, destPath, isWindows, signal) {
  const backoffs = [100, 250, 500, 1000, 1500, 2000]
  const maxAttempts = isWindows ? backoffs.length + 1 : 1
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (signal?.aborted) throw makeAbortError()
    try {
      await rename(srcPath, destPath)
      return
    } catch (err) {
      if (!isWindows || !WINDOWS_RETRY_CODES.has(err?.code)) {
        throw err
      }
      // On Windows, a running .exe cannot be replaced directly, but CAN be renamed aside first!
      const destStat = await assertNotSymlinkIfExists(destPath)
      if (destStat) {
        const oldPath = `${destPath}.old.${process.pid}.${randomBytes(4).toString('hex')}`
        let movedAside = false
        try {
          await rename(destPath, oldPath)
          movedAside = true
        } catch {
          movedAside = false
        }
        if (movedAside) {
          try {
            await rename(srcPath, destPath)
            try { await unlink(oldPath) } catch {}
            return
          } catch (swapErr) {
            try { await rename(oldPath, destPath) } catch {}
            err = swapErr
          }
        }
      }
      if (attempt >= maxAttempts || !WINDOWS_RETRY_CODES.has(err?.code)) {
        throw err
      }
      await sleepAbortable(backoffs[attempt - 1] || 2000, signal)
    }
  }
}

async function writeSidecarAtomic(destPath, assetName, expectedHash, isWindows, signal) {
  if (signal?.aborted) throw makeAbortError()
  const sidecarPath = `${destPath}.sha256`
  await assertNotSymlinkIfExists(sidecarPath)
  const dir = dirname(destPath)
  const tmpSidecar = join(dir, `.${assetName}.${process.pid}.${randomBytes(6).toString('hex')}.sha256.tmp`)
  let handle = null
  try {
    const flags = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW || 0)
    handle = await open(tmpSidecar, flags, 0o600)
    const content = Buffer.from(`${expectedHash.toLowerCase()}  ${assetName}\n`, 'utf8')
    let offset = 0
    while (offset < content.length) {
      const { bytesWritten } = await handle.write(content, offset, content.length - offset, null)
      offset += bytesWritten
    }
    if (signal?.aborted) throw makeAbortError()
    await handle.sync()
    await handle.close()
    handle = null
    if (signal?.aborted) throw makeAbortError()
    await assertNotSymlinkIfExists(sidecarPath)
    await renameWithWindowsRetry(tmpSidecar, sidecarPath, isWindows, signal)
  } catch (err) {
    if (handle) try { await handle.close() } catch {}
    await unlinkWithWindowsRetry(tmpSidecar, isWindows)
    throw err
  }
}

async function readRegularChecksumFile(filePath) {
  let handle = null
  try {
    const stLink = await lstat(filePath, { bigint: true })
    if (stLink.isSymbolicLink() || !stLink.isFile() || stLink.size > BigInt(MAX_CHECKSUMS_BYTES)) {
      return null
    }
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0)
    handle = await open(filePath, flags)
    const st = await handle.stat({ bigint: true })
    if (!st.isFile() || st.size > BigInt(MAX_CHECKSUMS_BYTES)) return null
    if (stLink.dev !== st.dev || stLink.ino !== st.ino) return null
    const size = Number(st.size)
    const buf = Buffer.alloc(size)
    let offset = 0
    while (offset < size) {
      const { bytesRead } = await handle.read(buf, offset, size - offset, null)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    return buf.subarray(0, offset).toString('utf8')
  } catch {
    return null
  } finally {
    if (handle) try { await handle.close() } catch {}
  }
}

async function verifySidecarFallback(destPath, assetName, versionDir) {
  const candidates = [
    `${destPath}.sha256`,
    ...(versionDir ? [join(versionDir, 'SHA256SUMS.txt')] : []),
  ]
  for (const checksumPath of candidates) {
    const text = await readRegularChecksumFile(checksumPath)
    if (!text) continue
    try {
      const parsed = parseSha256Sums(text)
      const expected = parsed.get(assetName)
      if (expected && (await verifyFileSha256(destPath, expected))) {
        return true
      }
    } catch {
      continue
    }
  }
  return false
}

function isOfflineNetworkError(err) {
  if (!err) return false
  if (err.name === 'DownloadSecurityError' || err.name === 'HttpStatusError' || err.name === 'AbortError') {
    return false
  }
  if (err.name === 'TimeoutError') return true
  if (Array.isArray(err.errors) && err.errors.length > 0) {
    return err.errors.every((inner) => isOfflineNetworkError(inner))
  }
  return OFFLINE_ERROR_CODES.has(err.code)
}

function describeError(err) {
  if (!err) return 'Unknown error'
  if (Array.isArray(err.errors) && err.errors.length > 0) {
    const parts = err.errors
      .map((inner) => describeError(inner))
      .filter(Boolean)
    const unique = Array.from(new Set(parts))
    if (unique.length > 0) return unique.join('; ')
  }
  const msg = typeof err.message === 'string' && err.message.trim() ? err.message.trim() : ''
  const code = typeof err.code === 'string' && err.code.trim() ? err.code.trim() : ''
  if (msg && code && !msg.includes(code)) return `${msg} (${code})`
  if (msg) return msg
  if (code) return `${err.name || 'Error'}: ${code}`
  return String(err)
}

function formatUserFacingError(err, isWindows = false) {
  const base = describeError(err)
  if (!isWindows || !err) return base
  if (err?.name === 'AbortError') return base
  if (err?.name === 'DownloadSecurityError') {
    if (/unsupported proxy protocol/i.test(base)) {
      return `${base}（Windows 提示：暂不支持 SOCKS 等代理协议，请将 HTTPS_PROXY/HTTP_PROXY 设为 http://IP:端口，例如 http://127.0.0.1:7890）`
    }
    return base
  }
  const isFsLockError =
    (WINDOWS_RETRY_CODES.has(err?.code) || /\b(?:EPERM|EBUSY|EACCES)\b/.test(base)) &&
    err?.syscall !== 'connect' &&
    !/\bconnect\s+E(?:PERM|ACCES)\b/i.test(base)
  if (isFsLockError) {
    return `${base}（Windows 提示：目标 .exe 可能正被运行中的旧进程或杀毒软件占用，请先关闭旧版小鲸娘或在安全软件中放行后重试）`
  }
  if (isOfflineNetworkError(err)) {
    return `${base}（Windows 提示：网络连接失败或超时，请检查网络/防火墙，或设置 HTTPS_PROXY / DSH_WHALE_PET_RELEASE_BASE_URL 镜像后重试）`
  }
  return base
}

async function downloadFileVerified({
  url,
  versionDir,
  destPath,
  assetName,
  expectedHash,
  isWindows,
  allowHttpLoopback,
  deadlineMs,
  signal,
  logger,
}) {
  await assertNotSymlinkIfExists(destPath)
  const { res, tunneledSocket } = await openHttpResponse(url, {
    allowHttpLoopback,
    deadlineMs,
    signal,
    headers: { 'User-Agent': 'dsh-whale-pet-downloader/1.1.0' },
  })

  const tmpPath = join(versionDir, `.${assetName}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`)
  let handle = null
  let clearDeadline = null
  const onAbort = () => res.destroy(makeAbortError())
  signal?.addEventListener?.('abort', onAbort, { once: true })

  try {
    if (signal?.aborted) throw makeAbortError()
    const contentLengthHeader = res.headers['content-length']
    if (contentLengthHeader !== undefined) {
      const expectedLen = Number(contentLengthHeader)
      if (Number.isFinite(expectedLen) && expectedLen > MAX_BINARY_BYTES) {
        throw new DownloadSecurityError(`Binary size ${expectedLen} exceeds 64 MB limit`)
      }
    }

    const flags = fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | (fsConstants.O_NOFOLLOW || 0)
    handle = await open(tmpPath, flags, 0o600)
    remainingMsOrThrow(deadlineMs)
    clearDeadline = setDeadlineTimer(deadlineMs, () => res.destroy(makeTimeoutError('Download deadline exceeded')))
    const earlyErr = res._consumeEarlyError?.()
    if (earlyErr) throw earlyErr

    const hash = createHash('sha256')
    let totalBytes = 0
    for await (const chunk of res) {
      if (signal?.aborted) throw makeAbortError()
      remainingMsOrThrow(deadlineMs)
      totalBytes += chunk.length
      if (totalBytes > MAX_BINARY_BYTES) {
        throw new DownloadSecurityError('Binary download exceeds 64 MB limit')
      }
      hash.update(chunk)
      let written = 0
      while (written < chunk.length) {
        const result = await handle.write(chunk, written, chunk.length - written, null)
        written += result.bytesWritten
      }
    }

    if (clearDeadline) {
      clearDeadline()
      clearDeadline = null
    }
    signal?.removeEventListener?.('abort', onAbort)
    silenceStreamError(res)

    if (totalBytes === 0) {
      throw new DownloadSecurityError('Downloaded binary is empty')
    }

    const actualHex = hash.digest('hex')
    if (!digestsEqualConstantTime(actualHex, expectedHash)) {
      throw new DownloadSecurityError(
        `SHA-256 verification failed for ${assetName} (expected ${expectedHash}, got ${actualHex})`,
      )
    }

    if (signal?.aborted) throw makeAbortError()
    await handle.sync()
    if (!isWindows) {
      await handle.chmod(0o755)
    }
    await handle.close()
    handle = null

    if (signal?.aborted) throw makeAbortError()
    await assertNotSymlinkIfExists(destPath)
    await assertNotSymlinkIfExists(`${destPath}.sha256`)
    await renameWithWindowsRetry(tmpPath, destPath, isWindows, signal)
    if (signal?.aborted) throw makeAbortError()
    try {
      await writeSidecarAtomic(destPath, assetName, expectedHash, isWindows, signal)
    } catch (err) {
      if (err?.name === 'DownloadSecurityError' || err?.name === 'AbortError') throw err
      logger?.warn?.(`[dsh-whale-pet] 写入校验侧车文件失败（已忽略）: ${describeError(err)}`)
    }
    return destPath
  } catch (err) {
    res._consumeEarlyError?.()
    silenceStreamError(res)
    if (handle) try { await handle.close() } catch {}
    await unlinkWithWindowsRetry(tmpPath, isWindows)
    throw err
  } finally {
    if (clearDeadline) clearDeadline()
    signal?.removeEventListener?.('abort', onAbort)
    res._consumeEarlyError?.()
    silenceStreamError(res)
    silenceStreamError(res.socket)
    silenceStreamError(tunneledSocket)
    try { res.destroy() } catch {}
    try { res.socket?.destroy() } catch {}
    try { tunneledSocket?.destroy() } catch {}
  }
}

function normalizeWinLongPath(p, isWindows) {
  if (!isWindows || typeof p !== 'string') return p
  if (p.startsWith('\\\\?\\UNC\\') || p.startsWith('\\\\?\\unc\\')) {
    return `\\\\${p.slice(8)}`
  }
  if (p.startsWith('\\\\?\\')) {
    return p.slice(4)
  }
  return p
}

async function resolveLocalOverride(pkgRoot, spec) {
  let realPkgRoot
  try {
    realPkgRoot = normalizeWinLongPath(await realpath(pkgRoot), spec.isWindows)
  } catch {
    return null
  }
  const absPkgRoot = normalizeWinLongPath(resolve(pkgRoot), spec.isWindows)
  const rootPrefix = realPkgRoot.endsWith(sep) ? realPkgRoot : `${realPkgRoot}${sep}`
  const relCandidates = [
    ['desktop', 'dist', spec.assetName],
    ...spec.fallbackAssetNames.map((name) => ['desktop', 'dist', name]),
    ['desktop', 'src-tauri', 'target', 'release', spec.localDevBinName],
  ]
  for (const segments of relCandidates) {
    const candidate = join(pkgRoot, ...segments)
    let st
    try {
      st = await lstat(candidate)
    } catch (err) {
      if (err?.code === 'ENOENT') continue
      throw new DownloadSecurityError(`Unable to inspect local binary override: ${candidate}`)
    }
    if (st.isSymbolicLink()) {
      throw new DownloadSecurityError(`Refusing symlink local binary override: ${candidate}`)
    }
    if (!st.isFile() || st.size === 0) continue

    // Verify no intermediate directory component inside pkgRoot is a symlink
    let cur = absPkgRoot
    for (let i = 0; i < segments.length - 1; i++) {
      cur = join(cur, segments[i])
      let segStat
      try {
        segStat = await lstat(cur)
      } catch {
        throw new DownloadSecurityError(`Unable to inspect local binary override directory: ${cur}`)
      }
      if (segStat.isSymbolicLink() || !segStat.isDirectory()) {
        throw new DownloadSecurityError(`Refusing symlink directory in local binary override: ${cur}`)
      }
    }

    const realCandidate = normalizeWinLongPath(await realpath(candidate), spec.isWindows)
    const cmpRoot = spec.isWindows ? rootPrefix.toLowerCase() : rootPrefix
    const cmpCandidate = spec.isWindows ? realCandidate.toLowerCase() : realCandidate
    if (!cmpCandidate.startsWith(cmpRoot)) {
      throw new DownloadSecurityError(`Refusing local binary override outside package root: ${candidate}`)
    }
    if (!spec.isWindows) {
      try { await chmod(candidate, 0o755) } catch {}
    }
    return normalizeWinLongPath(candidate, spec.isWindows)
  }
  return null
}

function updateEntryMaxDeadline(entry) {
  let max = 0
  for (const w of entry.activeWaiters) {
    if (w.deadlineMs > max) max = w.deadlineMs
  }
  if (max > 0) entry.maxDeadlineMs = max
}

function waitForPromiseWithSignalAndTimeout(promise, signal, timeoutMs) {
  if (signal?.aborted) return Promise.resolve('aborted')
  if (timeoutMs <= 0) return Promise.resolve('timeout')
  return new Promise((resolveWait) => {
    let done = false
    const finish = (outcome) => {
      if (done) return
      done = true
      clearTimeout(timer)
      signal?.removeEventListener?.('abort', onAbort)
      resolveWait(outcome)
    }
    const onAbort = () => finish('aborted')
    const timer = setTimeout(() => finish('timeout'), timeoutMs)
    signal?.addEventListener?.('abort', onAbort, { once: true })
    if (signal?.aborted) {
      onAbort()
      return
    }
    promise.then(() => finish('settled'), () => finish('settled'))
  })
}

function waitWithSignal(promise, signal, entry, waiterDeadlineMs, isWindows) {
  const waiterRecord = { deadlineMs: waiterDeadlineMs }
  entry.activeWaiters.add(waiterRecord)
  updateEntryMaxDeadline(entry)

  const leaveAndAbortIfIdle = () => {
    if (!entry.activeWaiters.delete(waiterRecord)) return
    if (entry.activeWaiters.size === 0) {
      // Do NOT delete dedupKey here; promise.finally() removes it once cleanup finishes!
      entry.controller.abort()
    } else {
      updateEntryMaxDeadline(entry)
    }
  }

  if (signal?.aborted) {
    leaveAndAbortIfIdle()
    return Promise.resolve({ ok: false, error: 'Download aborted' })
  }

  const remainingMs = waiterDeadlineMs - Date.now()
  if (remainingMs <= 0) {
    leaveAndAbortIfIdle()
    return Promise.resolve({
      ok: false,
      error: formatUserFacingError(makeTimeoutError('Download deadline exceeded'), isWindows),
    })
  }

  return new Promise((resolveWait) => {
    let done = false
    let timer = null
    const cleanup = () => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      signal?.removeEventListener?.('abort', onAbort)
    }
    const onAbort = () => {
      if (done) return
      done = true
      cleanup()
      leaveAndAbortIfIdle()
      resolveWait({ ok: false, error: 'Download aborted' })
    }
    const onTimeout = () => {
      if (done) return
      done = true
      cleanup()
      leaveAndAbortIfIdle()
      resolveWait({
        ok: false,
        error: formatUserFacingError(makeTimeoutError('Download deadline exceeded'), isWindows),
      })
    }
    timer = setTimeout(onTimeout, remainingMs)
    signal?.addEventListener?.('abort', onAbort, { once: true })
    if (signal?.aborted) {
      onAbort()
      return
    }
    promise.then((res) => {
      if (done) return
      done = true
      cleanup()
      entry.activeWaiters.delete(waiterRecord)
      if (entry.activeWaiters.size > 0) updateEntryMaxDeadline(entry)
      resolveWait(res)
    }, (err) => {
      if (done) return
      done = true
      cleanup()
      entry.activeWaiters.delete(waiterRecord)
      if (entry.activeWaiters.size > 0) updateEntryMaxDeadline(entry)
      resolveWait({ ok: false, error: formatUserFacingError(err, isWindows) })
    })
  })
}

/**
 * Ensures a verified desktop pet executable exists locally (dev override, versioned cache,
 * or SHA-256 verified Release download).
 *
 * Returns `{ ok: boolean, executablePath?: string, source?: 'local' | 'cache' | 'download', error?: string }`.
 */
export async function ensureDesktopPetBinary(options = {}) {
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const spec = resolveTargetAssetSpec(platform, arch)
  if (!spec) {
    return { ok: false, error: `Unsupported Tauri desktop target: ${platform}/${arch}` }
  }

  let version
  try {
    version = normalizeVersion(options.version)
  } catch (err) {
    return { ok: false, error: err.message }
  }

  if (options.signal?.aborted) {
    return { ok: false, error: 'Download aborted' }
  }

  const pkgRoot = options.pkgRoot ?? DEFAULT_PKG_ROOT
  const cacheRoot = options.cacheRoot ?? process.env.DSH_WHALE_PET_CACHE_DIR ?? join(os.homedir(), '.dsh', 'whale-pet', 'bin')
  const releaseBaseUrl = normalizeBaseUrl(
    options.releaseBaseUrl ?? process.env.DSH_WHALE_PET_RELEASE_BASE_URL ?? OFFICIAL_RELEASE_BASE,
  )
  const officialReleaseBaseUrl = normalizeBaseUrl(options.officialReleaseBaseUrl ?? OFFICIAL_RELEASE_BASE)
  const allowHttpLoopback = options.allowHttpLoopback ?? (process.env.DSH_WHALE_PET_ALLOW_HTTP_LOOPBACK === '1')
  const trustMirrorChecksums = options.trustMirrorChecksums ?? (process.env.DSH_WHALE_PET_TRUST_MIRROR_CHECKSUMS === '1')
  const checksumsData = options.checksumsData
  const logger = options.logger
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_TIMEOUT_MS
  const signal = options.signal
  const callerDeadlineMs = Date.now() + timeoutMs

  // Step A: Local package-controlled dev/bundled override
  try {
    const localPath = await resolveLocalOverride(pkgRoot, spec)
    if (signal?.aborted) {
      return { ok: false, error: 'Download aborted' }
    }
    if (localPath) {
      return { ok: true, executablePath: localPath, source: 'local' }
    }
  } catch (err) {
    return { ok: false, error: formatUserFacingError(err, spec.isWindows) }
  }

  const versionDir = join(cacheRoot, `v${version}`)
  const candidates = [spec.assetName, ...spec.fallbackAssetNames]
  const checksumBaseUrl = trustMirrorChecksums ? releaseBaseUrl : officialReleaseBaseUrl
  const canDedup = checksumsData === undefined
  const normCacheRoot = spec.isWindows ? resolve(cacheRoot).toLowerCase() : resolve(cacheRoot)
  const dedupKey = canDedup
    ? `${normCacheRoot}::v${version}::${spec.assetName}::${releaseBaseUrl}::${checksumBaseUrl}::${allowHttpLoopback ? 1 : 0}`
    : null

  if (dedupKey) {
    while (true) {
      if (signal?.aborted) {
        return { ok: false, error: 'Download aborted' }
      }
      const existing = inFlightDownloads.get(dedupKey)
      if (!existing) break
      if (existing.controller.signal.aborted) {
        const waitRemaining = callerDeadlineMs - Date.now()
        if (waitRemaining <= 0) {
          return {
            ok: false,
            error: formatUserFacingError(makeTimeoutError('Download deadline exceeded'), spec.isWindows),
          }
        }
        const status = await waitForPromiseWithSignalAndTimeout(
          existing.promise.catch(() => {}),
          signal,
          waitRemaining,
        )
        if (status === 'aborted') return { ok: false, error: 'Download aborted' }
        if (status === 'timeout') {
          return {
            ok: false,
            error: formatUserFacingError(makeTimeoutError('Download deadline exceeded'), spec.isWindows),
          }
        }
        continue
      }
      return waitWithSignal(existing.promise, signal, existing, callerDeadlineMs, spec.isWindows)
    }
  }

  const controller = new AbortController()
  const entry = {
    promise: null,
    controller,
    activeWaiters: new Set(),
    maxDeadlineMs: callerDeadlineMs,
  }
  const getSharedDeadlineMs = () => entry.maxDeadlineMs

  const runTask = async () => {
    if (controller.signal.aborted) throw makeAbortError()
    let remoteSumsMap = null
    let remoteSumsLoaded = false
    let remoteSumsError = null

    const loadRemoteSumsOnce = async () => {
      if (remoteSumsLoaded) {
        if (remoteSumsError) throw remoteSumsError
        return remoteSumsMap
      }
      remoteSumsLoaded = true
      const sumsUrl = `${checksumBaseUrl}/v${version}/SHA256SUMS.txt`
      try {
        const text = await fetchTextLimited(sumsUrl, {
          maxBytes: MAX_CHECKSUMS_BYTES,
          allowHttpLoopback,
          deadlineMs: getSharedDeadlineMs,
          signal: controller.signal,
        })
        remoteSumsMap = parseSha256Sums(text)
        return remoteSumsMap
      } catch (err) {
        remoteSumsError = err
        throw err
      }
    }

    // Validate existing cache directories are not symlinks before reading/creating
    await ensureSafeDir(cacheRoot, spec.isWindows)
    await ensureSafeDir(versionDir, spec.isWindows)
    await pruneStaleTempFiles(versionDir, spec.isWindows)

    // Step B: Verify cached candidates
    for (let i = 0; i < candidates.length; i++) {
      const assetName = candidates[i]
      const hasFallback = i < candidates.length - 1
      const cachedPath = join(versionDir, assetName)
      const st = await assertNotSymlinkIfExists(cachedPath)
      if (!st) continue

      const pinned = resolvePinnedSha256(version, assetName, checksumsData)
      if (pinned) {
        if (await verifyFileSha256(cachedPath, pinned)) {
          return { ok: true, executablePath: cachedPath, source: 'cache' }
        }
        logger?.warn?.(`[dsh-whale-pet] 缓存校验未通过（将重新下载）: ${assetName}`)
        continue
      }

      const laterHasPinned = hasFallback && candidates
        .slice(i + 1)
        .some((fallbackName) => resolvePinnedSha256(version, fallbackName, checksumsData) !== null)
      if (laterHasPinned) {
        continue
      }

      // No pinned hash yet: prefer remote SHA256SUMS.txt strictly from official base
      // (or mirror only when trustMirrorChecksums === true).
      try {
        const sums = await loadRemoteSumsOnce()
        const expected = sums.get(assetName)
        if (expected && (await verifyFileSha256(cachedPath, expected))) {
          return { ok: true, executablePath: cachedPath, source: 'cache' }
        }
        logger?.warn?.(`[dsh-whale-pet] 缓存与官方校验摘要不一致（将重新下载）: ${assetName}`)
      } catch (err) {
        if (isOfflineNetworkError(err) && (await verifySidecarFallback(cachedPath, assetName, versionDir))) {
          return { ok: true, executablePath: cachedPath, source: 'cache' }
        }
        if (err?.name === 'DownloadSecurityError' || err?.name === 'AbortError') {
          throw err
        }
        logger?.warn?.(`[dsh-whale-pet] 获取校验表失败，尝试重新校验下载: ${describeError(err)}`)
      }
    }

    // Step C: Download & strictly verify candidates (with architecture fallback on 404)
    let lastError = null
    for (let i = 0; i < candidates.length; i++) {
      if (controller.signal.aborted) throw makeAbortError()
      const assetName = candidates[i]
      const hasFallback = i < candidates.length - 1
      let expectedHash = resolvePinnedSha256(version, assetName, checksumsData)

      if (!expectedHash) {
        const laterHasPinned = hasFallback && candidates
          .slice(i + 1)
          .some((fallbackName) => resolvePinnedSha256(version, fallbackName, checksumsData) !== null)
        if (laterHasPinned) {
          lastError = new DownloadSecurityError(`No pinned SHA-256 digest for ${assetName} (v${version}); trying pinned fallback`)
          continue
        }
        try {
          const sums = await loadRemoteSumsOnce()
          expectedHash = sums.get(assetName) || null
        } catch (err) {
          lastError = err
          if (err?.name === 'DownloadSecurityError' || err?.name === 'AbortError' || err?.name === 'TimeoutError') {
            throw err
          }
          break
        }
      }

      if (!expectedHash) {
        lastError = new DownloadSecurityError(`No trusted SHA-256 digest available for ${assetName} (v${version})`)
        if (hasFallback) continue
        throw lastError
      }

      const destPath = join(versionDir, assetName)
      const assetUrl = `${releaseBaseUrl}/v${version}/${assetName}`
      try {
        await downloadFileVerified({
          url: assetUrl,
          versionDir,
          destPath,
          assetName,
          expectedHash,
          isWindows: spec.isWindows,
          allowHttpLoopback,
          deadlineMs: getSharedDeadlineMs,
          signal: controller.signal,
          logger,
        })
        return { ok: true, executablePath: destPath, source: 'download' }
      } catch (err) {
        lastError = err
        if (err instanceof HttpStatusError && err.statusCode === 404 && hasFallback) {
          logger?.info?.(`[dsh-whale-pet] 未找到 ${assetName}，回退尝试 ${candidates[i + 1]}`)
          continue
        }
        throw err
      }
    }

    throw lastError || new Error(`Failed to obtain verified binary for ${platform}/${arch}`)
  }

  const promise = runTask()
    .catch((err) => ({ ok: false, error: formatUserFacingError(err, spec.isWindows) }))
    .finally(() => {
      if (dedupKey && inFlightDownloads.get(dedupKey) === entry) {
        inFlightDownloads.delete(dedupKey)
      }
    })
  entry.promise = promise

  if (dedupKey) {
    inFlightDownloads.set(dedupKey, entry)
  }
  return waitWithSignal(promise, signal, entry, callerDeadlineMs, spec.isWindows)
}
