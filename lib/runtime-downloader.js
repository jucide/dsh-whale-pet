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

import { execFile } from 'node:child_process'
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
export const DEFAULT_FALLBACK_MIRRORS = Object.freeze([
  'https://gh-proxy.org/https://github.com/jucide/dsh-whale-pet/releases/download',
  'https://ghfast.top/https://github.com/jucide/dsh-whale-pet/releases/download',
])

const MAX_CHECKSUMS_BYTES = 65_536
const MAX_BINARY_BYTES = 64 * 1024 * 1024
const MAX_REDIRECTS = 5
const DEFAULT_TIMEOUT_MS = 180_000
const DEFAULT_IDLE_TIMEOUT_MS = 45_000
const DEFAULT_RETRY_DELAY_MS = 500
const WINDOWS_PROXY_CACHE_TTL_MS = 5_000
const MAX_PROXY_HEADER_BYTES = 16_384
const STALE_TEMP_AGE_MS = 5 * 60 * 1000
const HEX64_RE = /^[0-9a-fA-F]{64}$/
const SAFE_VERSION_RE = /^[0-9A-Za-z._-]+$/
const WINDOWS_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const TRANSIENT_RETRY_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'EPIPE',
  'ECONNREFUSED',
  'ERR_SSL_UNEXPECTED_EOF_WHILE_READING',
  'ERR_SOCKET_CONNECTION_TIMEOUT',
  'ERR_STREAM_PREMATURE_CLOSE',
])
const TRANSIENT_RETRY_HTTP_STATUSES = new Set([502, 503, 504])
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
  'ERR_SSL_UNEXPECTED_EOF_WHILE_READING',
  'ERR_SOCKET_CONNECTION_TIMEOUT',
  'ERR_STREAM_PREMATURE_CLOSE',
  'EPROTO',
])

/** @type {Map<string, { promise: Promise<any>, controller: AbortController, activeWaiters: Set<{ deadlineMs: number }>, maxDeadlineMs: number }>} */
const inFlightDownloads = new Map()

let cachedWindowsRegProxyOutput = null
let cachedWindowsRegProxyExpiresAt = 0

function nonEmptyString(val) {
  if (typeof val !== 'string') return null
  const trimmed = val.trim()
  return trimmed ? trimmed : null
}

function sanitizeTextSecrets(text) {
  if (typeof text !== 'string' || !text) return ''
  return text
    .replace(/([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/\s@]+@/g, '$1')
    .replace(/\bBasic\s+[A-Za-z0-9+/=]{4,}/g, 'Basic [REDACTED]')
}

function sanitizeUrlForLog(raw) {
  if (!raw) return ''
  try {
    const u = raw instanceof URL ? new URL(raw.toString()) : new URL(String(raw))
    return `${u.origin}${u.pathname}`
  } catch {
    return sanitizeTextSecrets(String(raw))
  }
}

function sanitizeProxyForLog(proxyUrl) {
  if (!proxyUrl) return null
  try {
    const u = proxyUrl instanceof URL ? proxyUrl : new URL(String(proxyUrl))
    return `${u.protocol}//${u.host}`
  } catch {
    return null
  }
}

function emitDiagnostic(onDiagnostic, stage, message, detail = {}) {
  if (typeof onDiagnostic !== 'function') return
  try {
    onDiagnostic({ stage, message, detail })
  } catch {
    // Diagnostic callbacks must never interrupt download execution
  }
}

class DownloadSecurityError extends Error {
  constructor(message) {
    super(message)
    this.name = 'DownloadSecurityError'
  }
}

class HttpStatusError extends Error {
  constructor(statusCode, url) {
    super(`HTTP ${statusCode} for ${sanitizeUrlForLog(url)}`)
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

function isTunFakeIp(ip) {
  const clean = stripBrackets(ip)
  if (net.isIP(clean) !== 4) return false
  const parts = clean.split('.').map(Number)
  return parts.length === 4 && parts[0] === 198 && (parts[1] === 18 || parts[1] === 19)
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

/**
 * Parses `reg.exe query "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings"`
 * output into a structured proxy configuration object.
 */
export function parseWindowsRegistryProxyOutput(regOutput) {
  const result = {
    enabled: false,
    proxyServer: '',
    proxyOverride: '',
    overrides: [],
  }
  if (typeof regOutput !== 'string' || !regOutput.trim()) {
    return result
  }
  const lines = regOutput.split(/\r?\n/)
  for (const line of lines) {
    const match = /^\s*(ProxyEnable|ProxyServer|ProxyOverride)\s+REG_[A-Z0-9_]+\s*(.*)$/i.exec(line)
    if (!match) continue
    const key = match[1].toLowerCase()
    const val = match[2].trim()
    if (key === 'proxyenable') {
      if (/^0x[0-9a-f]+$/i.test(val)) {
        result.enabled = Number.parseInt(val, 16) !== 0
      } else if (/^\d+$/.test(val)) {
        result.enabled = Number.parseInt(val, 10) !== 0
      } else {
        result.enabled = false
      }
    } else if (key === 'proxyserver') {
      result.proxyServer = val
    } else if (key === 'proxyoverride') {
      result.proxyOverride = val
      result.overrides = val
        .split(/[;\s]+/)
        .map((s) => s.trim())
        .filter(Boolean)
    }
  }
  return result
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function matchesWindowsProxyOverride(targetUrl, overrides) {
  if (!Array.isArray(overrides) || overrides.length === 0) return false
  const targetHost = stripBrackets(targetUrl.hostname)
  const targetPort = targetUrl.port || (targetUrl.protocol === 'https:' ? '443' : '80')
  for (const rawEntry of overrides) {
    const entry = String(rawEntry || '').trim().toLowerCase()
    if (!entry) continue
    if (entry === '<local>') {
      if (!targetHost.includes('.') && net.isIP(targetHost) === 0) return true
      continue
    }
    if (entry === '*') return true

    let work = entry
    const schemeMatch = /^(https?):\/\/(.*)$/i.exec(work)
    if (schemeMatch) {
      if (`${schemeMatch[1].toLowerCase()}:` !== targetUrl.protocol) continue
      work = schemeMatch[2]
    }

    let hostPattern = work
    let portPart = null
    if (work.startsWith('[')) {
      const endBracket = work.indexOf(']')
      if (endBracket > 0) {
        hostPattern = work.slice(1, endBracket)
        if (work[endBracket + 1] === ':') portPart = work.slice(endBracket + 2)
      }
    } else {
      const lastColon = work.lastIndexOf(':')
      if (lastColon > 0 && work.indexOf(':') === lastColon) {
        hostPattern = work.slice(0, lastColon)
        portPart = work.slice(lastColon + 1)
      }
    }

    if (portPart && portPart !== '*' && portPart !== targetPort) continue
    hostPattern = hostPattern.replace(/\.$/, '')
    if (!hostPattern) continue

    if (hostPattern === 'localhost') {
      if (targetHost === 'localhost' || targetHost.endsWith('.localhost')) return true
      continue
    }
    if (hostPattern.includes('*')) {
      const regex = new RegExp(`^${escapeRegExp(hostPattern).replace(/\\\*/g, '.*')}$`, 'i')
      if (regex.test(targetHost)) return true
      continue
    }
    if (hostPattern.startsWith('.')) {
      const bare = hostPattern.slice(1)
      if (targetHost === bare || targetHost.endsWith(hostPattern)) return true
      continue
    }
    if (targetHost === hostPattern) return true
  }
  return false
}

/**
 * Pure resolver mapping a target URL and Windows Internet Settings registry output
 * to a normalized proxy URL string (or null when disabled/bypassed).
 */
export function resolveWindowsSystemProxy(targetUrl, regOutput) {
  let url
  try {
    url = targetUrl instanceof URL ? targetUrl : new URL(String(targetUrl))
  } catch {
    return null
  }
  const parsed = typeof regOutput === 'string'
    ? parseWindowsRegistryProxyOutput(regOutput)
    : regOutput
  if (!parsed || !parsed.enabled) return null
  const rawServer = nonEmptyString(parsed.proxyServer)
  if (!rawServer) return null
  const overrides = Array.isArray(parsed.overrides)
    ? parsed.overrides
    : String(parsed.proxyOverride || '').split(/[;\s]+/).map((s) => s.trim()).filter(Boolean)
  if (matchesWindowsProxyOverride(url, overrides)) return null

  const schemeKey = url.protocol === 'https:' ? 'https' : 'http'
  let selected = null
  const cleanedServer = rawServer.replace(/^[;\s]+|[;\s]+$/g, '')
  if (!cleanedServer) return null
  const looksLikeExplicitUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(cleanedServer)
  if (!looksLikeExplicitUrl && cleanedServer.includes('=')) {
    const map = new Map()
    for (const seg of cleanedServer.replace(/\s*=\s*/g, '=').split(/[;\s]+/)) {
      const eqIdx = seg.indexOf('=')
      if (eqIdx <= 0) continue
      const proto = seg.slice(0, eqIdx).trim().toLowerCase()
      const addr = seg.slice(eqIdx + 1).trim()
      if (proto && addr) map.set(proto, addr)
    }
    if (map.has(schemeKey)) {
      selected = map.get(schemeKey)
    } else {
      const socksKey = ['socks', 'socks5', 'socks4'].find((k) => map.has(k))
      if (socksKey) {
        const val = map.get(socksKey)
        selected = val.includes('://') ? val : `${socksKey}://${val}`
      }
    }
  } else {
    selected = cleanedServer
  }

  if (!selected) return null
  return normalizeProxyEnvValue(selected.trim())
}

function readWindowsSystemProxyFromRegistry() {
  const now = Date.now()
  if (now < cachedWindowsRegProxyExpiresAt) {
    return Promise.resolve(cachedWindowsRegProxyOutput)
  }
  return new Promise((resolveReg) => {
    try {
      const regExe = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'reg.exe')
      execFile(
        regExe,
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
        { windowsHide: true, timeout: 2000, encoding: 'utf8', maxBuffer: 64 * 1024 },
        (err, stdout) => {
          const out = err || typeof stdout !== 'string' ? null : stdout
          cachedWindowsRegProxyOutput = out
          cachedWindowsRegProxyExpiresAt = Date.now() + WINDOWS_PROXY_CACHE_TTL_MS
          resolveReg(out)
        },
      )
    } catch {
      cachedWindowsRegProxyOutput = null
      cachedWindowsRegProxyExpiresAt = Date.now() + WINDOWS_PROXY_CACHE_TTL_MS
      resolveReg(null)
    }
  })
}

function parseAndValidateProxyUrl(rawTrimmed) {
  const normalizedRaw = normalizeProxyEnvValue(rawTrimmed)
  let parsed
  try {
    parsed = new URL(normalizedRaw)
  } catch {
    throw new DownloadSecurityError('Invalid proxy URL configured in environment')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    if (/^socks/i.test(parsed.protocol)) {
      throw new DownloadSecurityError(
        `Unsupported proxy protocol: ${parsed.protocol}（暂不支持 SOCKS 代理，请在代理工具中开启 HTTP/混合端口（Mixed Port），或设置 HTTPS_PROXY=http://127.0.0.1:7890）`,
      )
    }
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

async function resolveProxyInfo(targetUrl, { readWindowsSystemProxy } = {}) {
  if (shouldBypassProxy(targetUrl)) {
    return { proxyUrl: null, proxyMode: 'direct' }
  }
  const envCandidates = targetUrl.protocol === 'https:'
    ? [
        process.env.HTTPS_PROXY,
        process.env.https_proxy,
        process.env.HTTP_PROXY,
        process.env.http_proxy,
        process.env.ALL_PROXY,
        process.env.all_proxy,
      ]
    : [
        process.env.HTTP_PROXY,
        process.env.http_proxy,
        process.env.ALL_PROXY,
        process.env.all_proxy,
      ]
  for (const candidate of envCandidates) {
    const rawTrimmed = nonEmptyString(candidate)
    if (rawTrimmed) {
      return {
        proxyUrl: parseAndValidateProxyUrl(rawTrimmed),
        proxyMode: 'env',
      }
    }
  }

  if (typeof readWindowsSystemProxy === 'function' || process.platform === 'win32') {
    let regOutput = null
    try {
      regOutput = typeof readWindowsSystemProxy === 'function'
        ? await readWindowsSystemProxy()
        : await readWindowsSystemProxyFromRegistry()
    } catch {
      regOutput = null
    }
    const sysProxy = resolveWindowsSystemProxy(targetUrl, regOutput)
    if (sysProxy) {
      return {
        proxyUrl: parseAndValidateProxyUrl(sysProxy),
        proxyMode: 'windows-system',
      }
    }
  }

  return { proxyUrl: null, proxyMode: 'direct' }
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
    }, Math.min(remaining, 0x7fffffff))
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
    if (settled) return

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
        const err = new Error(`Proxy CONNECT failed: ${statusLine || 'invalid response'}`)
        if (statusMatch) {
          err.statusCode = Number(statusMatch[1])
        }
        fail(err)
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
        if (!settled) {
          const err = new Error('Proxy closed tunnel during TLS handshake')
          err.code = 'ECONNRESET'
          fail(err)
        }
      })
      tlsSocket.on('error', fail)
    }

    proxySocket.on('data', onData)
    proxySocket.on('error', fail)
    proxySocket.once('end', () => {
      if (!settled && !headersComplete) {
        const err = new Error('Proxy closed connection before completing CONNECT')
        err.code = 'ECONNRESET'
        fail(err)
      }
    })
    proxySocket.once('close', () => {
      if (!settled && !tlsSocket) {
        const err = new Error('Proxy closed connection before completing CONNECT')
        err.code = 'ECONNRESET'
        fail(err)
      }
    })
  })
}

/**
 * Creates a DNS lookup function that filters out disallowed/private/Teredo/NAT64 addresses
 * while optionally permitting RFC 2544 TUN Fake-IP (198.18.0.0/15) ONLY for non-IP, non-local
 * hostnames when downloading a SHA-256-verified HTTPS asset.
 */
export function makeSafeLookup(hostnameOrOpts = {}, maybeOpts = undefined) {
  let expectedHostname = null
  let config
  if (typeof hostnameOrOpts === 'boolean') {
    config = { allowLoopback: hostnameOrOpts }
  } else if (typeof hostnameOrOpts === 'string') {
    expectedHostname = hostnameOrOpts
    config = maybeOpts && typeof maybeOpts === 'object' ? maybeOpts : {}
  } else {
    config = hostnameOrOpts && typeof hostnameOrOpts === 'object' ? hostnameOrOpts : {}
  }
  const {
    allowLoopback = false,
    allowFakeIp = false,
    lookupFn = dns.lookup,
  } = config

  return (hostname, options, callback) => {
    const targetHost = hostname || expectedHostname
    let opts = options
    let cb = callback
    if (typeof options === 'function') {
      cb = options
      opts = {}
    } else if (typeof options === 'number') {
      opts = { family: options }
    } else if (!options || typeof options !== 'object') {
      opts = {}
    }

    lookupFn(targetHost, { ...opts, all: true }, (err, addresses) => {
      if (err) {
        cb(err)
        return
      }
      if (!Array.isArray(addresses) || addresses.length === 0) {
        cb(new DownloadSecurityError(`DNS resolution returned no addresses for ${targetHost}`))
        return
      }

      const publicAddrs = addresses.filter((entry) => entry && !isDisallowedIp(entry.address, allowLoopback))
      if (publicAddrs.length > 0) {
        if (opts.all) {
          cb(null, publicAddrs)
        } else {
          cb(null, publicAddrs[0].address, publicAddrs[0].family)
        }
        return
      }

      const cleanHost = stripBrackets(targetHost)
      const canUseFakeIp = Boolean(
        allowFakeIp &&
        cleanHost &&
        cleanHost.includes('.') &&
        net.isIP(cleanHost) === 0 &&
        cleanHost !== 'localhost' &&
        !cleanHost.endsWith('.localhost') &&
        !cleanHost.endsWith('.local'),
      )
      if (canUseFakeIp) {
        const fakeIpAddrs = addresses.filter((entry) => entry && isTunFakeIp(entry.address))
        if (fakeIpAddrs.length > 0) {
          if (opts.all) {
            cb(null, fakeIpAddrs)
          } else {
            cb(null, fakeIpAddrs[0].address, fakeIpAddrs[0].family)
          }
          return
        }
      }

      cb(new DownloadSecurityError(`Refusing private/loopback resolved IP ${addresses[0].address} for ${targetHost}`))
    })
  }
}

async function openHttpResponse(rawUrl, {
  allowHttpLoopback = false,
  allowFakeIp = false,
  deadlineMs,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  signal,
  headers = {},
  readWindowsSystemProxy,
  onRequestStart,
}) {
  let currentUrl = validateDownloadUrl(rawUrl, { allowHttpLoopback, hadHttps: false })
  let hadHttps = currentUrl.protocol === 'https:'
  let activeHeaders = { ...headers }

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    if (signal?.aborted) throw makeAbortError()
    remainingMsOrThrow(deadlineMs)
    const { proxyUrl, proxyMode } = await resolveProxyInfo(currentUrl, { readWindowsSystemProxy })
    if (redirects === 0 && typeof onRequestStart === 'function') {
      onRequestStart({ url: currentUrl, proxyMode, proxyUrl })
      if (signal?.aborted) throw makeAbortError()
    }
    const hopFixedCap = Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0
      ? Date.now() + idleTimeoutMs
      : Infinity
    const effectiveHopDeadline = () => Math.min(getDeadlineValue(deadlineMs), hopFixedCap)

    const useHttpProxyForward = Boolean(proxyUrl && currentUrl.protocol === 'http:')
    const proxyAuthHeader = useHttpProxyForward ? decodeProxyAuthHeader(proxyUrl) : null
    let tunneledSocket = null
    if (proxyUrl && currentUrl.protocol === 'https:') {
      tunneledSocket = await openConnectTunnel(proxyUrl, currentUrl, effectiveHopDeadline, signal)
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
      remainingMsOrThrow(effectiveHopDeadline)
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
      clearDeadline = setDeadlineTimer(effectiveHopDeadline, () => fail(makeTimeoutError('HTTP request timed out')))
      if (settled) return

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

      const targetHost = stripBrackets(currentUrl.hostname)
      const effectiveAllowFakeIp = Boolean(
        allowFakeIp &&
        currentUrl.protocol === 'https:' &&
        targetHost.includes('.') &&
        net.isIP(targetHost) === 0 &&
        targetHost !== 'localhost' &&
        !targetHost.endsWith('.localhost') &&
        !targetHost.endsWith('.local'),
      )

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
            hostname: targetHost,
            port: Number(currentUrl.port || (currentUrl.protocol === 'https:' ? 443 : 80)),
            path: `${currentUrl.pathname}${currentUrl.search}`,
            method: 'GET',
            headers: reqHeaders,
            ...(tunneledSocket
              ? {
                  // Node's ClientRequest ignores createConnection when agent===false (spawning a fresh Agent);
                  // leaving agent undefined with createConnection explicitly disables agent pooling per hop.
                  agent: undefined,
                  createConnection: () => {
                    tunneledSocket._detachPreHandoverErr?.()
                    return tunneledSocket
                  },
                }
              : {
                  agent: false,
                  lookup: makeSafeLookup(targetHost, {
                    allowLoopback: allowHttpLoopback,
                    allowFakeIp: effectiveAllowFakeIp,
                  }),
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

    return { res, finalUrl: currentUrl, tunneledSocket, proxyMode, proxyUrl }
  }

  throw new DownloadSecurityError(`Exceeded maximum redirect limit (${MAX_REDIRECTS})`)
}

async function fetchTextLimited(url, {
  maxBytes,
  allowHttpLoopback,
  deadlineMs,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  signal,
  version = '1.1.0',
  readWindowsSystemProxy,
}) {
  const { res, tunneledSocket } = await openHttpResponse(url, {
    allowHttpLoopback,
    allowFakeIp: false,
    deadlineMs,
    idleTimeoutMs,
    signal,
    readWindowsSystemProxy,
    headers: { 'User-Agent': `dsh-whale-pet-downloader/${version}` },
  })
  let clearDeadline = null
  let idleTimer = null
  const clearIdleTimer = () => {
    if (idleTimer) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
  }
  const resetIdleTimer = () => {
    clearIdleTimer()
    if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) return
    idleTimer = setTimeout(() => {
      idleTimer = null
      res.destroy(makeTimeoutError(`Download idle timeout exceeded (${idleTimeoutMs}ms)`))
    }, idleTimeoutMs)
  }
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
    resetIdleTimer()
    const earlyErr = res._consumeEarlyError?.()
    if (earlyErr) throw earlyErr
    const chunks = []
    let total = 0
    for await (const chunk of res) {
      resetIdleTimer()
      remainingMsOrThrow(deadlineMs)
      total += chunk.length
      if (total > maxBytes) {
        throw new DownloadSecurityError(`Response body exceeds ${maxBytes} byte limit`)
      }
      chunks.push(chunk)
    }
    clearIdleTimer()
    if (clearDeadline) {
      clearDeadline()
      clearDeadline = null
    }
    signal?.removeEventListener?.('abort', onAbort)
    silenceStreamError(res)
    return Buffer.concat(chunks).toString('utf8')
  } finally {
    clearIdleTimer()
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
  const normCandidate = normalizeWinLongPath(candidate, isWindows)
  const normBaseRaw = normalizeWinLongPath(base, isWindows)
  const cmpCandidate = isWindows ? normCandidate.toLowerCase() : normCandidate
  const cmpBase = isWindows ? normBaseRaw.toLowerCase() : normBaseRaw
  const pathSep = isWindows && (cmpBase.includes('\\') || cmpCandidate.includes('\\')) ? '\\' : sep
  const normBase = cmpBase.endsWith(pathSep) ? cmpBase : `${cmpBase}${pathSep}`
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

export function normalizeWinLongPath(p, isWindows) {
  if (!isWindows || typeof p !== 'string') return p
  if (/^\\\\\?\\UNC\\/i.test(p)) {
    return `\\\\${p.slice(8)}`
  }
  if (/^\\\\\?\\[A-Za-z]:\\/.test(p)) {
    return p.slice(4)
  }
  return p
}

export async function resolveSafeWindowsParentAnchor(
  candidatePath,
  isWindows,
  { lstatFn = lstat, realpathFn = realpath } = {},
) {
  let st
  try {
    st = await lstatFn(candidatePath)
  } catch (err) {
    if (err?.code === 'ENOENT') return null
    throw err
  }
  if (!st.isSymbolicLink()) {
    return st.isDirectory() ? candidatePath : null
  }
  // NTFS junction / symlink at an allowed parent anchor (e.g., os.homedir() or .dsh):
  // verify it resolves to a real existing directory.
  let realTarget
  try {
    realTarget = await realpathFn(candidatePath)
  } catch {
    throw new DownloadSecurityError(`Refusing broken symlink or junction path: ${candidatePath}`)
  }
  const realStat = await lstatFn(realTarget)
  if (realStat.isSymbolicLink() || !realStat.isDirectory()) {
    throw new DownloadSecurityError(`Refusing symlink or non-directory path: ${candidatePath}`)
  }
  return candidatePath
}

async function ensureSafeDir(dirPath, isWindows, { cacheRoot = null, dshHome = null } = {}) {
  const absDir = resolve(dirPath)
  const absCacheRoot = cacheRoot ? resolve(cacheRoot) : absDir
  const absHome = resolve(os.homedir())
  const realHome = await realpath(absHome).catch(() => null)
  const absTmp = resolve(os.tmpdir())
  const realTmp = await realpath(absTmp).catch(() => absTmp)
  const absDshHome = dshHome ? resolve(dshHome) : join(absHome, '.dsh')

  const isSamePath = (a, b) => {
    if (!a || !b) return false
    const na = normalizeWinLongPath(a, isWindows)
    const nb = normalizeWinLongPath(b, isWindows)
    return isWindows ? na.toLowerCase() === nb.toLowerCase() : na === nb
  }

  let anchor = null
  let strictAncestorOwnership = false
  let skipAnchorLstat = false

  // On Windows, allow legitimate parent anchor junctions strictly ABOVE cacheRoot
  // (e.g. redirected os.homedir() or mklink /J .dsh), while still strictly blocking
  // any symlink/junction at or below cacheRoot (whale-pet/bin, versionDir, files).
  if (isWindows) {
    const parentAnchorCandidates = [absDshHome, absHome, absTmp]
      .filter((cand) =>
        cand &&
        !isSamePath(cand, absCacheRoot) &&
        !isSamePath(cand, absDir) &&
        isSameOrUnder(absCacheRoot, cand, true) &&
        isSameOrUnder(absDir, cand, true),
      )
      .sort((a, b) => normalizeWinLongPath(b, true).length - normalizeWinLongPath(a, true).length)

    for (const cand of parentAnchorCandidates) {
      const resolvedAnchor = await resolveSafeWindowsParentAnchor(cand, true)
      if (resolvedAnchor) {
        anchor = resolvedAnchor
        strictAncestorOwnership = true
        skipAnchorLstat = true
        break
      }
    }
  }

  if (!anchor) {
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
      // Stop at extended-length Windows UNC share roots (\\?\UNC\server\share) so
      // dirname() never ascends to invalid \\?\UNC\server.
      const isWinExtendedUncRoot = (p) =>
        isWindows && /^\\\\\?\\UNC\\[^\\]+\\[^\\]+\\?$/i.test(p)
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
        if (isWinExtendedUncRoot(cur)) {
          anchor = cur
          break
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
        if (isWinExtendedUncRoot(checkAnc)) break
        const parent = dirname(checkAnc)
        if (parent === checkAnc) break
        checkAnc = parent
      }
    }
  }

  if (strictAncestorOwnership) {
    if (!skipAnchorLstat) {
      await ensureDirSegment(anchor, {
        isWindows,
        checkOwnership: isSamePath(anchor, absHome) || isSamePath(anchor, realHome) || isSamePath(anchor, absDir),
        enforceMode0700: isSamePath(anchor, absDir),
      })
    }
  } else if (isSamePath(anchor, absDir)) {
    await ensureDirSegment(anchor, {
      isWindows,
      checkOwnership: true,
      enforceMode0700: true,
    })
    return
  }

  const rel = isSamePath(absDir, anchor)
    ? ''
    : relative(normalizeWinLongPath(anchor, isWindows), normalizeWinLongPath(absDir, isWindows))
  if (rel === '..' || rel.startsWith(`..${sep}`) || rel.startsWith('../') || rel.startsWith('..\\')) {
    throw new DownloadSecurityError(`Refusing directory path escaping anchor: ${absDir}`)
  }
  const parts = rel ? rel.split(/[\\/]+/).filter(Boolean) : []
  let current = anchor
  if (isWindows && absDir.startsWith('\\\\?\\') && !current.startsWith('\\\\?\\')) {
    if (/^\\\\\?\\UNC\\/i.test(absDir) && current.startsWith('\\\\')) {
      current = `\\\\?\\UNC\\${current.slice(2)}`
    } else if (/^\\\\\?\\[A-Za-z]:\\/.test(absDir) && /^[A-Za-z]:\\/.test(current)) {
      current = `\\\\?\\${current}`
    }
  }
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

export function isOfflineNetworkError(err) {
  if (!err) return false
  if (
    err.name === 'DownloadSecurityError' ||
    err.name === 'HttpStatusError' ||
    err.name === 'AbortError' ||
    Number.isInteger(err.statusCode)
  ) {
    return false
  }
  if (err.name === 'TimeoutError') return true
  if (Array.isArray(err.errors) && err.errors.length > 0) {
    return err.errors.every((inner) => isOfflineNetworkError(inner))
  }
  return OFFLINE_ERROR_CODES.has(err.code)
}

export function isTransientRetryableError(err) {
  if (!err) return false
  if (err.name === 'AbortError' || err.name === 'DownloadSecurityError') return false
  if (err instanceof HttpStatusError || Number.isInteger(err.statusCode)) {
    return TRANSIENT_RETRY_HTTP_STATUSES.has(err.statusCode)
  }
  if (Array.isArray(err.errors) && err.errors.length > 0) {
    return err.errors.some((inner) => isTransientRetryableError(inner))
  }
  return TRANSIENT_RETRY_CODES.has(err.code)
}

export function isMirrorFallbackEligibleError(err) {
  if (!err) return false
  if (err.name === 'AbortError' || err.name === 'DownloadSecurityError') return false
  if (err.name === 'TimeoutError') return true
  if (err instanceof HttpStatusError || Number.isInteger(err.statusCode)) {
    return err.statusCode >= 500 && err.statusCode < 600
  }
  return isOfflineNetworkError(err)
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
  const msg = typeof err.message === 'string' && err.message.trim() ? sanitizeTextSecrets(err.message.trim()) : ''
  const code = typeof err.code === 'string' && err.code.trim() ? err.code.trim() : ''
  if (msg && code && !msg.includes(code)) return `${msg} (${code})`
  if (msg) return msg
  if (code) return `${err.name || 'Error'}: ${code}`
  return sanitizeTextSecrets(String(err))
}

function formatUserFacingError(err, isWindows = false) {
  const base = describeError(err)
  if (!isWindows || !err) return base
  if (err?.name === 'AbortError') return base
  if (err?.name === 'DownloadSecurityError') {
    if (/unsupported proxy protocol/i.test(base) && !/混合端口|HTTPS_PROXY=http:\/\//.test(base)) {
      return `${base}（Windows 提示：暂不支持 SOCKS 等代理协议，请在代理工具中开启 HTTP/混合端口（Mixed Port），或将 HTTPS_PROXY 设为 http://127.0.0.1:7890）`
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
  version,
  versionDir,
  destPath,
  assetName,
  expectedHash,
  isWindows,
  allowHttpLoopback,
  deadlineMs,
  idleTimeoutMs = DEFAULT_IDLE_TIMEOUT_MS,
  signal,
  logger,
  readWindowsSystemProxy,
  onDiagnostic,
  attempt = 1,
  isMirror = false,
}) {
  await assertNotSymlinkIfExists(destPath)
  const { res, tunneledSocket } = await openHttpResponse(url, {
    allowHttpLoopback,
    allowFakeIp: Boolean(expectedHash),
    deadlineMs,
    idleTimeoutMs,
    signal,
    readWindowsSystemProxy,
    headers: { 'User-Agent': `dsh-whale-pet-downloader/${version}` },
    onRequestStart: ({ url: reqUrl, proxyMode, proxyUrl }) => {
      emitDiagnostic(onDiagnostic, 'download-start', `Starting download for ${assetName}`, {
        assetName,
        version,
        url: sanitizeUrlForLog(reqUrl),
        proxyMode,
        proxy: sanitizeProxyForLog(proxyUrl),
        attempt,
        isMirror,
      })
    },
  })

  const tmpPath = join(versionDir, `.${assetName}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`)
  let handle = null
  let clearDeadline = null
  let idleTimer = null
  const clearIdleTimer = () => {
    if (idleTimer) {
      clearTimeout(idleTimer)
      idleTimer = null
    }
  }
  const resetIdleTimer = () => {
    clearIdleTimer()
    if (!Number.isFinite(idleTimeoutMs) || idleTimeoutMs <= 0) return
    idleTimer = setTimeout(() => {
      idleTimer = null
      res.destroy(makeTimeoutError(`Download idle timeout exceeded (${idleTimeoutMs}ms)`))
    }, idleTimeoutMs)
  }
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
    resetIdleTimer()
    const earlyErr = res._consumeEarlyError?.()
    if (earlyErr) throw earlyErr

    const hash = createHash('sha256')
    let totalBytes = 0
    for await (const chunk of res) {
      resetIdleTimer()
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

    clearIdleTimer()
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
    emitDiagnostic(onDiagnostic, 'download-ok', `Verified and installed ${assetName}`, {
      assetName,
      version,
      url: sanitizeUrlForLog(url),
      executablePath: destPath,
      bytes: totalBytes,
      isMirror,
    })
    return destPath
  } catch (err) {
    clearIdleTimer()
    res._consumeEarlyError?.()
    silenceStreamError(res)
    if (handle) try { await handle.close() } catch {}
    await unlinkWithWindowsRetry(tmpPath, isWindows)
    throw err
  } finally {
    clearIdleTimer()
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

async function resolveLocalOverride(pkgRoot, spec) {
  let realPkgRootKey
  try {
    realPkgRootKey = normalizeWinLongPath(await realpath(pkgRoot), spec.isWindows)
  } catch {
    return null
  }
  const absPkgRoot = resolve(pkgRoot)
  const rootPrefix = realPkgRootKey.endsWith(sep) ? realPkgRootKey : `${realPkgRootKey}${sep}`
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

    const realCandidateKey = normalizeWinLongPath(await realpath(candidate), spec.isWindows)
    const cmpRoot = spec.isWindows ? rootPrefix.toLowerCase() : rootPrefix
    const cmpCandidate = spec.isWindows ? realCandidateKey.toLowerCase() : realCandidateKey
    if (!cmpCandidate.startsWith(cmpRoot)) {
      throw new DownloadSecurityError(`Refusing local binary override outside package root: ${candidate}`)
    }
    if (!spec.isWindows) {
      try { await chmod(candidate, 0o755) } catch {}
    }
    return candidate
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
    let clearDeadline = null
    const finish = (outcome) => {
      if (done) return
      done = true
      if (clearDeadline) {
        clearDeadline()
        clearDeadline = null
      }
      signal?.removeEventListener?.('abort', onAbort)
      resolveWait(outcome)
    }
    const onAbort = () => finish('aborted')
    clearDeadline = setDeadlineTimer(Date.now() + timeoutMs, () => finish('timeout'))
    if (done) return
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
    let clearDeadline = null
    const cleanup = () => {
      if (clearDeadline) {
        clearDeadline()
        clearDeadline = null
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
    clearDeadline = setDeadlineTimer(waiterDeadlineMs, onTimeout)
    if (done) return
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
  const dshHome = nonEmptyString(process.env.DSH_HOME) || join(os.homedir(), '.dsh')
  const defaultCacheRoot = join(dshHome, 'whale-pet', 'bin')
  const cacheRoot =
    nonEmptyString(options.cacheRoot) ||
    nonEmptyString(process.env.DSH_WHALE_PET_CACHE_DIR) ||
    defaultCacheRoot
  const releaseBaseUrl = normalizeBaseUrl(
    nonEmptyString(options.releaseBaseUrl) ||
    nonEmptyString(process.env.DSH_WHALE_PET_RELEASE_BASE_URL) ||
    OFFICIAL_RELEASE_BASE,
  )
  const officialReleaseBaseUrl = normalizeBaseUrl(
    nonEmptyString(options.officialReleaseBaseUrl) || OFFICIAL_RELEASE_BASE,
  )
  const allowHttpLoopback = options.allowHttpLoopback ?? (process.env.DSH_WHALE_PET_ALLOW_HTTP_LOOPBACK === '1')
  const trustMirrorChecksums = options.trustMirrorChecksums ?? (process.env.DSH_WHALE_PET_TRUST_MIRROR_CHECKSUMS === '1')
  const checksumsData = options.checksumsData
  const logger = options.logger
  const onDiagnostic = typeof options.onDiagnostic === 'function' ? options.onDiagnostic : null
  const readWindowsSystemProxy = typeof options._readWindowsSystemProxy === 'function'
    ? options._readWindowsSystemProxy
    : undefined
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : DEFAULT_TIMEOUT_MS
  const idleTimeoutMs = Number.isFinite(options.idleTimeoutMs) && options.idleTimeoutMs > 0
    ? options.idleTimeoutMs
    : DEFAULT_IDLE_TIMEOUT_MS
  const retryDelayMs = Number.isFinite(options._retryDelayMs) && options._retryDelayMs >= 0
    ? options._retryDelayMs
    : DEFAULT_RETRY_DELAY_MS
  const disableMirrorFallback = process.env.DSH_WHALE_PET_DISABLE_MIRROR_FALLBACK === '1'
  const fallbackMirrors = disableMirrorFallback
    ? []
    : (Array.isArray(options._fallbackMirrors)
        ? (releaseBaseUrl === officialReleaseBaseUrl
            ? options._fallbackMirrors.map((u) => normalizeBaseUrl(u)).filter(Boolean)
            : [])
        : (releaseBaseUrl === OFFICIAL_RELEASE_BASE && officialReleaseBaseUrl === OFFICIAL_RELEASE_BASE
            ? Array.from(DEFAULT_FALLBACK_MIRRORS)
            : []))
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
  const canDedup =
    checksumsData === undefined &&
    !Array.isArray(options._fallbackMirrors) &&
    readWindowsSystemProxy === undefined
  const normCacheRoot = spec.isWindows
    ? normalizeWinLongPath(resolve(cacheRoot), true).toLowerCase()
    : resolve(cacheRoot)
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
      const fetchOpts = {
        maxBytes: MAX_CHECKSUMS_BYTES,
        allowHttpLoopback,
        deadlineMs: getSharedDeadlineMs,
        idleTimeoutMs,
        signal: controller.signal,
        version,
        readWindowsSystemProxy,
      }
      try {
        let text
        try {
          text = await fetchTextLimited(sumsUrl, fetchOpts)
        } catch (err) {
          if (
            !controller.signal.aborted &&
            isTransientRetryableError(err) &&
            (getSharedDeadlineMs() - Date.now()) > (retryDelayMs + 50)
          ) {
            emitDiagnostic(onDiagnostic, 'retry', 'Retrying SHA256SUMS.txt after transient error', {
              assetName: 'SHA256SUMS.txt',
              version,
              url: sanitizeUrlForLog(sumsUrl),
              attempt: 2,
              delayMs: retryDelayMs,
              reason: describeError(err),
            })
            if (retryDelayMs > 0) {
              await sleepAbortable(retryDelayMs, controller.signal)
            }
            text = await fetchTextLimited(sumsUrl, fetchOpts)
          } else {
            throw err
          }
        }
        remoteSumsMap = parseSha256Sums(text)
        return remoteSumsMap
      } catch (err) {
        remoteSumsError = err
        throw err
      }
    }

    const downloadWithTransientRetry = async (dlOpts) => {
      try {
        return await downloadFileVerified({ ...dlOpts, attempt: 1 })
      } catch (err) {
        if (
          !controller.signal.aborted &&
          isTransientRetryableError(err) &&
          (getSharedDeadlineMs() - Date.now()) > (retryDelayMs + 50)
        ) {
          emitDiagnostic(onDiagnostic, 'retry', `Retrying ${dlOpts.assetName} after transient error`, {
            assetName: dlOpts.assetName,
            version,
            url: sanitizeUrlForLog(dlOpts.url),
            attempt: 2,
            delayMs: retryDelayMs,
            reason: describeError(err),
          })
          if (retryDelayMs > 0) {
            await sleepAbortable(retryDelayMs, controller.signal)
          }
          return await downloadFileVerified({ ...dlOpts, attempt: 2 })
        }
        throw err
      }
    }

    // Validate existing cache directories are not symlinks before reading/creating
    await ensureSafeDir(cacheRoot, spec.isWindows, { cacheRoot, dshHome })
    await ensureSafeDir(versionDir, spec.isWindows, { cacheRoot, dshHome })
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
          emitDiagnostic(onDiagnostic, 'cache-hit', `Using verified cached binary ${assetName}`, {
            assetName,
            version,
            executablePath: cachedPath,
            verification: 'pinned',
          })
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
          emitDiagnostic(onDiagnostic, 'cache-hit', `Using verified cached binary ${assetName}`, {
            assetName,
            version,
            executablePath: cachedPath,
            verification: 'remote-sums',
          })
          return { ok: true, executablePath: cachedPath, source: 'cache' }
        }
        logger?.warn?.(`[dsh-whale-pet] 缓存与官方校验摘要不一致（将重新下载）: ${assetName}`)
      } catch (err) {
        if (isOfflineNetworkError(err) && (await verifySidecarFallback(cachedPath, assetName, versionDir))) {
          emitDiagnostic(onDiagnostic, 'cache-hit', `Using offline verified cached binary ${assetName}`, {
            assetName,
            version,
            executablePath: cachedPath,
            verification: 'offline-sidecar',
          })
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
      const pinnedHash = resolvePinnedSha256(version, assetName, checksumsData)
      let expectedHash = pinnedHash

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
          emitDiagnostic(onDiagnostic, 'download-error', `Failed to fetch checksums for ${assetName}`, {
            assetName,
            version,
            url: sanitizeUrlForLog(`${checksumBaseUrl}/v${version}/SHA256SUMS.txt`),
            error: formatUserFacingError(err, spec.isWindows),
          })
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
        await downloadWithTransientRetry({
          url: assetUrl,
          version,
          versionDir,
          destPath,
          assetName,
          expectedHash,
          isWindows: spec.isWindows,
          allowHttpLoopback,
          deadlineMs: getSharedDeadlineMs,
          idleTimeoutMs,
          signal: controller.signal,
          logger,
          readWindowsSystemProxy,
          onDiagnostic,
          isMirror: false,
        })
        return { ok: true, executablePath: destPath, source: 'download' }
      } catch (err) {
        lastError = err
        if (err instanceof HttpStatusError && err.statusCode === 404 && hasFallback) {
          logger?.info?.(`[dsh-whale-pet] 未找到 ${assetName}，回退尝试 ${candidates[i + 1]}`)
          continue
        }

        // Pinned-SHA-256 mirror fallback when direct official GitHub fails with network/timeout/5xx error
        if (pinnedHash && fallbackMirrors.length > 0 && isMirrorFallbackEligibleError(err)) {
          let mirrorLastErr = err
          for (let mIdx = 0; mIdx < fallbackMirrors.length; mIdx++) {
            if (controller.signal.aborted) throw makeAbortError()
            if (getSharedDeadlineMs() - Date.now() <= 0) break
            const mirrorBase = fallbackMirrors[mIdx]
            const mirrorAssetUrl = `${mirrorBase}/v${version}/${assetName}`
            emitDiagnostic(onDiagnostic, 'mirror-fallback', `Falling back to pinned-SHA-256 mirror for ${assetName}`, {
              assetName,
              version,
              mirrorUrl: sanitizeUrlForLog(mirrorAssetUrl),
              mirrorIndex: mIdx,
              reason: describeError(mirrorLastErr),
            })
            try {
              await downloadWithTransientRetry({
                url: mirrorAssetUrl,
                version,
                versionDir,
                destPath,
                assetName,
                expectedHash: pinnedHash,
                isWindows: spec.isWindows,
                allowHttpLoopback,
                deadlineMs: getSharedDeadlineMs,
                idleTimeoutMs,
                signal: controller.signal,
                logger,
                readWindowsSystemProxy,
                onDiagnostic,
                isMirror: true,
              })
              return { ok: true, executablePath: destPath, source: 'download' }
            } catch (mErr) {
              mirrorLastErr = mErr
              if (mErr?.name === 'AbortError') throw mErr
              logger?.warn?.(`[dsh-whale-pet] 镜像源下载失败（尝试下一个）: ${describeError(mErr)}`)
            }
          }
          lastError = mirrorLastErr
          if (
            mirrorLastErr instanceof HttpStatusError &&
            mirrorLastErr.statusCode === 404 &&
            hasFallback
          ) {
            logger?.info?.(`[dsh-whale-pet] 镜像源缺少 ${assetName} (404)，自动回退 x64 兼容包`)
            continue
          }
          emitDiagnostic(onDiagnostic, 'download-error', `Failed to download ${assetName}`, {
            assetName,
            version,
            url: sanitizeUrlForLog(assetUrl),
            error: formatUserFacingError(mirrorLastErr, spec.isWindows),
          })
          throw mirrorLastErr
        }

        emitDiagnostic(onDiagnostic, 'download-error', `Failed to download ${assetName}`, {
          assetName,
          version,
          url: sanitizeUrlForLog(assetUrl),
          error: formatUserFacingError(err, spec.isWindows),
        })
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
