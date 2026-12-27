import Foundation
import AppKit
import Network

@MainActor
final class DshBridge: ObservableObject {
    let bridgePort: UInt16
    let pushPort: UInt16
    private let bridgeAuthToken: String

    @Published var sessions: [SessionActivity] = []
    @Published var pendingApprovals: [PendingApprovalRequest] = []
    @Published var isConnectedToPlugin: Bool = false
    @Published var isClientBridgeConnected: Bool = false
    var latestBridgeNotice: String? = nil

    private let pushIOQueue = DispatchQueue(label: "com.deepseek.dsh.whalepet.push", qos: .utility)
    private let cacheIOQueue = DispatchQueue(label: "com.deepseek.dsh.whalepet.cache", qos: .background)
    private let localSession: URLSession = {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.urlCache = nil
        cfg.httpCookieStorage = nil
        cfg.httpShouldSetCookies = false
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        cfg.connectionProxyDictionary = [:] // Never leak loopback token/prompts to system HTTP/PAC proxies
        cfg.waitsForConnectivity = false
        cfg.timeoutIntervalForRequest = 5.0
        cfg.timeoutIntervalForResource = 10.0
        cfg.httpMaximumConnectionsPerHost = 4
        return URLSession(configuration: cfg)
    }()

    private let connectionRegistry = PushConnectionRegistry(maxConnections: 16)
    private var listener: NWListener?
    private var pollTimer: Timer?
    private var refreshTask: Task<Void, Never>?
    private var cacheSaveWorkItem: DispatchWorkItem?
    private var disconnectedStreak: Int = 0
    private var mutedSessionIds: Set<String> = []
    private var lastSavedSessionsData: Data? = nil
    private var isPowerPaused: Bool = false
    private var isLowPowerMode: Bool = ProcessInfo.processInfo.isLowPowerModeEnabled
    private var isShutDown: Bool = false

    private var lastAppliedSnapshotTimestamp: Double? = nil
    private var lastContactAt: Date? = nil
    private var lastPollDeferralAt: Date = .distantPast
    private var resolvingApprovalIds: Set<String> = []
    private var recentlyResolvedApprovals: [String: Date] = [:]
    private var seenApprovalIds: Set<String> = []

    var onStatusEscalation: ((SessionStatus, String) -> Void)?
    var onPendingApprovalArrived: ((PendingApprovalRequest) -> Void)?
    var onNewSessionWave: (() -> Void)?
    var onShutdownRequested: (() -> Void)?

    nonisolated private static let maxHeaderBytes = 65_536
    nonisolated private static let maxBodyBytes = 512_000
    private static let maxPendingApprovals = 32
    private static let approvalTombstoneTTL: TimeInterval = 5.0

    init(bridgePort: UInt16 = 47829, pushPort: UInt16 = 47830, authToken: String = "") {
        self.bridgePort = bridgePort
        self.pushPort = pushPort
        self.bridgeAuthToken = Self.sanitizeAuthToken(authToken)
        try? FileManager.default.createDirectory(at: PetSettings.settingsDirectory, withIntermediateDirectories: true)
        try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: PetSettings.settingsDirectory.path)
        loadCachedSessions()
        if !self.bridgeAuthToken.isEmpty {
            startPushReceiver()
            startPollingPlugin()
        }
    }

    nonisolated private static func sanitizeAuthToken(_ raw: String) -> String {
        let filtered = raw.unicodeScalars.filter { scalar in
            let v = scalar.value
            return v >= 0x20 && v != 0x7F
        }
        return String(String.UnicodeScalarView(filtered)).trimmingCharacters(in: .whitespaces)
    }

    nonisolated private static func constantTimeEqual(_ a: String, _ b: String) -> Bool {
        let ab = Array(a.utf8)
        let bb = Array(b.utf8)
        guard ab.count == bb.count, !ab.isEmpty else { return false }
        var diff: UInt8 = 0
        for i in 0..<ab.count { diff |= ab[i] ^ bb[i] }
        return diff == 0
    }

    nonisolated private static func isValidPortDigits(_ raw: Substring) -> Bool {
        guard !raw.isEmpty, raw.count <= 5, raw.first != "0",
              raw.allSatisfy({ $0.isASCII && $0.isNumber }),
              let p = Int(raw), (1...65535).contains(p) else {
            return false
        }
        return true
    }

    nonisolated private static func isAllowedLoopbackHost(_ raw: String) -> Bool {
        let s = raw.trimmingCharacters(in: .whitespaces).lowercased()
        if s.isEmpty { return false }
        if s == "127.0.0.1" || s == "localhost" || s == "[::1]" { return true }
        guard !s.contains("/"), !s.contains("@"), !s.contains("?"), !s.contains("#"), !s.contains(" ") else { return false }
        if s.hasPrefix("[::1]:") {
            return isValidPortDigits(s.dropFirst("[::1]:".count))
        }
        let parts = s.split(separator: ":", omittingEmptySubsequences: false)
        guard parts.count == 2,
              parts[0] == "127.0.0.1" || parts[0] == "localhost",
              isValidPortDigits(parts[1]) else { return false }
        return true
    }

    nonisolated private static func isValidHeaderName(_ name: Substring) -> Bool {
        guard !name.isEmpty else { return false }
        for b in name.utf8 {
            let ok = (b >= 0x41 && b <= 0x5A) || (b >= 0x61 && b <= 0x7A) || (b >= 0x30 && b <= 0x39)
                || b == 0x21 || b == 0x23 || b == 0x24 || b == 0x25 || b == 0x26 || b == 0x27
                || b == 0x2A || b == 0x2B || b == 0x2D || b == 0x2E || b == 0x5E || b == 0x5F
                || b == 0x60 || b == 0x7C || b == 0x7E
            if !ok { return false }
        }
        return true
    }

    nonisolated private static func isValidHeaderValue(_ value: Substring) -> Bool {
        for b in value.utf8 {
            if b == 0x09 { continue } // HTAB allowed
            if b < 0x20 || b == 0x7F { return false }
        }
        return true
    }

    // MARK: - Bounded Connection Tracking & Strict Push Receiver

    private final class PushConnectionRegistry: @unchecked Sendable {
        private let maxConnections: Int
        private var active: [ObjectIdentifier: NWConnection] = [:]

        init(maxConnections: Int) {
            self.maxConnections = maxConnections
        }

        func tryRegister(_ conn: NWConnection) -> Bool {
            guard active.count < maxConnections else { return false }
            active[ObjectIdentifier(conn)] = conn
            return true
        }

        func unregister(_ conn: NWConnection) {
            active.removeValue(forKey: ObjectIdentifier(conn))
        }

        func cancelAll() {
            let conns = Array(active.values)
            active.removeAll()
            for conn in conns {
                conn.cancel()
            }
        }
    }

    private final class ReadDeadlineBox: @unchecked Sendable {
        let item: DispatchWorkItem
        init(_ item: DispatchWorkItem) { self.item = item }
        func cancel() { item.cancel() }
    }

    private struct ParsedHeaders: Sendable {
        let target: String
        let expectedLength: Int
        let bodyStartOffset: Int
    }

    private enum HeaderParseResult: Sendable {
        case ok(ParsedHeaders)
        case error(status: String, json: String)
    }

    nonisolated private func sendHTTPStatus(
        on connection: NWConnection,
        status: String,
        json: String,
        onSent: (@Sendable () -> Void)? = nil
    ) {
        let http = "HTTP/1.1 \(status)\r\nContent-Type: application/json\r\nContent-Length: \(json.utf8.count)\r\nConnection: close\r\n\r\n\(json)"
        connection.send(content: http.data(using: .utf8), completion: .contentProcessed { [weak self] _ in
            self?.connectionRegistry.unregister(connection)
            connection.cancel()
            onSent?()
        })
    }

    nonisolated private func closeConnection(_ connection: NWConnection) {
        connectionRegistry.unregister(connection)
        connection.cancel()
    }

    nonisolated private func parseHeaders(_ headerBytes: Data, bodyStartOffset: Int) -> HeaderParseResult {
        guard let headerStr = String(data: headerBytes, encoding: .utf8) else {
            return .error(status: "400 Bad Request", json: #"{"ok":false,"error":"invalid utf8 headers"}"#)
        }
        let rawLines = headerStr.components(separatedBy: "\r\n")
        guard let requestLine = rawLines.first, !requestLine.isEmpty else {
            return .error(status: "400 Bad Request", json: #"{"ok":false,"error":"missing request line"}"#)
        }
        if rawLines.contains(where: { $0.contains("\n") || $0.contains("\r") }) {
            return .error(status: "400 Bad Request", json: #"{"ok":false,"error":"malformed header line"}"#)
        }

        let parts = requestLine.split(separator: " ", omittingEmptySubsequences: false)
        guard parts.count == 3 else {
            return .error(status: "400 Bad Request", json: #"{"ok":false,"error":"malformed request line"}"#)
        }
        let method = String(parts[0])
        let rawTarget = String(parts[1])
        let version = String(parts[2])
        guard version == "HTTP/1.1" || version == "HTTP/1.0" else {
            return .error(status: "400 Bad Request", json: #"{"ok":false,"error":"unsupported http version"}"#)
        }
        guard method == "POST" else {
            return .error(status: "405 Method Not Allowed", json: #"{"ok":false,"error":"method not allowed"}"#)
        }

        var contentLength: Int? = nil
        var hostHeader: String? = nil
        var tokenHeader: String? = nil
        var hasOriginOrFetchSite = false

        for line in rawLines.dropFirst() {
            guard let colonIdx = line.firstIndex(of: ":") else {
                return .error(status: "400 Bad Request", json: #"{"ok":false,"error":"malformed header"}"#)
            }
            let rawName = line[..<colonIdx]
            let rawValue = line[line.index(after: colonIdx)...]
            guard Self.isValidHeaderName(rawName), Self.isValidHeaderValue(rawValue) else {
                return .error(status: "400 Bad Request", json: #"{"ok":false,"error":"invalid header syntax"}"#)
            }
            let name = rawName.lowercased()
            let value = rawValue.trimmingCharacters(in: CharacterSet(charactersIn: " \t"))

            switch name {
            case "content-length":
                guard contentLength == nil,
                      !value.isEmpty,
                      value.allSatisfy({ $0.isASCII && $0.isNumber }),
                      let parsed = Int(value), parsed >= 0 else {
                    return .error(status: "400 Bad Request", json: #"{"ok":false,"error":"invalid content-length"}"#)
                }
                contentLength = parsed
            case "transfer-encoding":
                return .error(status: "400 Bad Request", json: #"{"ok":false,"error":"transfer-encoding not allowed"}"#)
            case "origin", "sec-fetch-site":
                hasOriginOrFetchSite = true
            case "host":
                guard hostHeader == nil else {
                    return .error(status: "400 Bad Request", json: #"{"ok":false,"error":"duplicate host header"}"#)
                }
                hostHeader = value
            case "x-whale-token":
                guard tokenHeader == nil else {
                    return .error(status: "400 Bad Request", json: #"{"ok":false,"error":"duplicate token header"}"#)
                }
                tokenHeader = value
            default:
                break
            }
        }

        guard let hostHeader, !hostHeader.isEmpty else {
            return .error(status: "400 Bad Request", json: #"{"ok":false,"error":"missing host header"}"#)
        }
        if hasOriginOrFetchSite {
            return .error(status: "403 Forbidden", json: #"{"ok":false,"error":"browser origin blocked"}"#)
        }
        if !Self.isAllowedLoopbackHost(hostHeader) {
            return .error(status: "403 Forbidden", json: #"{"ok":false,"error":"non-loopback host rejected"}"#)
        }
        // Fail-closed token authentication (empty server token ALWAYS rejects)
        guard !self.bridgeAuthToken.isEmpty,
              let provided = tokenHeader,
              Self.constantTimeEqual(provided, self.bridgeAuthToken) else {
            return .error(status: "401 Unauthorized", json: #"{"ok":false,"error":"unauthorized"}"#)
        }

        let pathOnly = rawTarget.split(separator: "?", maxSplits: 1, omittingEmptySubsequences: false).first.map(String.init) ?? rawTarget
        guard pathOnly == "/state" || pathOnly == "/shutdown" else {
            return .error(status: "404 Not Found", json: #"{"ok":false,"error":"not found"}"#)
        }

        let expectedLength = contentLength ?? 0
        if expectedLength > Self.maxBodyBytes {
            return .error(status: "413 Payload Too Large", json: #"{"ok":false,"error":"payload too large"}"#)
        }

        return .ok(ParsedHeaders(target: pathOnly, expectedLength: expectedLength, bodyStartOffset: bodyStartOffset))
    }

    func shutdown() {
        isShutDown = true
        refreshTask?.cancel()
        refreshTask = nil
        pollTimer?.invalidate()
        pollTimer = nil
        listener?.cancel()
        listener = nil
        let registry = connectionRegistry
        pushIOQueue.async {
            registry.cancelAll()
        }
        localSession.invalidateAndCancel()
        flushCachedSessionsNow()
    }

    private func startPushReceiver() {
        guard !bridgeAuthToken.isEmpty else { return }
        do {
            let params = NWParameters.tcp
            params.allowLocalEndpointReuse = true
            guard let port = NWEndpoint.Port(rawValue: pushPort) else { return }
            // Strictly bind loopback 127.0.0.1 so LAN/Wi-Fi peers cannot inject forged snapshots
            params.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: port)
            let listener = try NWListener(using: params)
            let ioQueue = self.pushIOQueue
            listener.stateUpdateHandler = { [weak self] state in
                if case .failed(let err) = state {
                    print("[DshBridge] Push listener failed: \(err)")
                    Task { @MainActor [weak self] in
                        self?.listener?.cancel()
                        self?.listener = nil
                    }
                }
            }
            listener.newConnectionHandler = { [weak self] connection in
                guard let self else {
                    connection.cancel()
                    return
                }
                guard self.connectionRegistry.tryRegister(connection) else {
                    connection.cancel()
                    return
                }
                connection.start(queue: ioQueue)
                let deadline = ReadDeadlineBox(DispatchWorkItem { [weak self] in
                    self?.closeConnection(connection)
                })
                ioQueue.asyncAfter(deadline: .now() + 5.0, execute: deadline.item)
                self.receiveHTTPRequest(on: connection, buffer: Data(), parsed: nil, chunkCount: 0, readDeadline: deadline)
            }
            listener.start(queue: ioQueue)
            self.listener = listener
        } catch {
            print("[DshBridge] Push receiver start failed: \(error)")
        }
    }

    nonisolated private func receiveHTTPRequest(
        on connection: NWConnection,
        buffer: Data,
        parsed: ParsedHeaders?,
        chunkCount: Int,
        readDeadline: ReadDeadlineBox
    ) {
        let maxReadLen: Int
        if let parsed {
            let bodyReceived = max(0, buffer.count - parsed.bodyStartOffset)
            let remaining = max(1, parsed.expectedLength - bodyReceived)
            maxReadLen = min(65_536, remaining)
        } else {
            let remainingHeaderBudget = max(1, (Self.maxHeaderBytes + 4) - buffer.count)
            maxReadLen = min(65_536, remainingHeaderBudget)
        }

        connection.receive(minimumIncompleteLength: 1, maximumLength: maxReadLen) { [weak self] data, _, isComplete, error in
            guard let self else {
                readDeadline.cancel()
                connection.cancel()
                return
            }
            if error != nil {
                readDeadline.cancel()
                self.closeConnection(connection)
                return
            }
            if (data == nil || data!.isEmpty) && !isComplete {
                readDeadline.cancel()
                self.closeConnection(connection)
                return
            }

            var accumulated = buffer
            if let data, !data.isEmpty {
                accumulated.append(data)
            }

            var activeHeaders = parsed
            if activeHeaders == nil {
                let sep = Data("\r\n\r\n".utf8)
                if let sepRange = accumulated.range(of: sep) {
                    if sepRange.lowerBound > Self.maxHeaderBytes {
                        readDeadline.cancel()
                        self.sendHTTPStatus(on: connection, status: "431 Request Header Fields Too Large", json: #"{"ok":false,"error":"headers too large"}"#)
                        return
                    }
                    switch self.parseHeaders(Data(accumulated[..<sepRange.lowerBound]), bodyStartOffset: sepRange.upperBound) {
                    case .ok(let hdrs):
                        activeHeaders = hdrs
                    case .error(let status, let json):
                        readDeadline.cancel()
                        self.sendHTTPStatus(on: connection, status: status, json: json)
                        return
                    }
                } else if accumulated.count >= Self.maxHeaderBytes + 4 {
                    readDeadline.cancel()
                    self.sendHTTPStatus(on: connection, status: "431 Request Header Fields Too Large", json: #"{"ok":false,"error":"headers too large"}"#)
                    return
                } else if isComplete || chunkCount >= 64 {
                    readDeadline.cancel()
                    self.sendHTTPStatus(on: connection, status: "400 Bad Request", json: #"{"ok":false,"error":"incomplete headers"}"#)
                    return
                } else {
                    self.receiveHTTPRequest(on: connection, buffer: accumulated, parsed: nil, chunkCount: chunkCount + 1, readDeadline: readDeadline)
                    return
                }
            }

            guard let hdrs = activeHeaders else {
                readDeadline.cancel()
                self.closeConnection(connection)
                return
            }

            let bodyReceived = max(0, accumulated.count - hdrs.bodyStartOffset)
            if bodyReceived < hdrs.expectedLength {
                if isComplete || chunkCount >= 128 {
                    readDeadline.cancel()
                    self.sendHTTPStatus(on: connection, status: "400 Bad Request", json: #"{"ok":false,"error":"truncated body"}"#)
                    return
                }
                self.receiveHTTPRequest(on: connection, buffer: accumulated, parsed: hdrs, chunkCount: chunkCount + 1, readDeadline: readDeadline)
                return
            }

            readDeadline.cancel()

            if hdrs.target == "/shutdown" {
                self.sendHTTPStatus(on: connection, status: "200 OK", json: #"{"ok":true}"#) { [weak self] in
                    guard let self else { return }
                    Task { @MainActor [weak self] in
                        guard let self, !self.isShutDown else { return }
                        self.onShutdownRequested?()
                    }
                }
                return
            }

            let bodySlice = accumulated[hdrs.bodyStartOffset..<(hdrs.bodyStartOffset + hdrs.expectedLength)]
            guard !bodySlice.isEmpty,
                  let snap = try? JSONDecoder().decode(DshBridgeSnapshot.self, from: Data(bodySlice)) else {
                self.sendHTTPStatus(on: connection, status: "400 Bad Request", json: #"{"ok":false,"error":"invalid snapshot json"}"#)
                return
            }

            self.sendHTTPStatus(on: connection, status: "200 OK", json: #"{"ok":true}"#)
            Task { @MainActor [weak self] in
                guard let self, !self.isShutDown else { return }
                self.applyPluginSnapshot(snap, isPush: true)
            }
        }
    }

    // MARK: - True Adaptive One-Shot Backup Poll (Single-Flight + Push Deferral)

    func setPowerState(paused: Bool, lowPowerMode: Bool) {
        let wasPaused = isPowerPaused
        guard isPowerPaused != paused || isLowPowerMode != lowPowerMode else { return }
        isPowerPaused = paused
        isLowPowerMode = lowPowerMode
        if paused {
            pollTimer?.invalidate()
            pollTimer = nil
            refreshTask?.cancel()
            refreshTask = nil
        } else if !bridgeAuthToken.isEmpty && !isShutDown {
            scheduleNextPluginPoll(immediate: wasPaused)
        }
    }

    private func startPollingPlugin() {
        guard !bridgeAuthToken.isEmpty, !isShutDown else { return }
        scheduleNextPluginPoll(immediate: true)
    }

    private func scheduleNextPluginPoll(immediate: Bool) {
        pollTimer?.invalidate()
        pollTimer = nil
        guard !isPowerPaused, !isShutDown, !bridgeAuthToken.isEmpty else { return }

        if immediate {
            Task { @MainActor [weak self] in
                guard let self, !self.isPowerPaused, !self.isShutDown else { return }
                await self.refreshStateFromPlugin()
                self.scheduleNextPluginPoll(immediate: false)
            }
            return
        }

        // Plugin pushes live snapshots over :47830; quiet backup check (60s normal / 120s LPM; backoff 15->30->60->120s when disconnected)
        let interval: TimeInterval
        if !isConnectedToPlugin {
            let base: TimeInterval = isLowPowerMode ? 30.0 : 15.0
            let factor = pow(2.0, Double(min(3, max(0, disconnectedStreak - 1))))
            interval = min(120.0, base * factor)
        } else {
            interval = isLowPowerMode ? 120.0 : 60.0
        }

        let timer = Timer.scheduledTimer(withTimeInterval: interval, repeats: false) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, !self.isPowerPaused, !self.isShutDown else { return }
                await self.refreshStateFromPlugin()
                self.scheduleNextPluginPoll(immediate: false)
            }
        }
        timer.tolerance = min(15.0, interval * 0.25)
        pollTimer = timer
    }

    private func deferBackupPollIfConnected() {
        guard isConnectedToPlugin, !isPowerPaused, !isShutDown, !bridgeAuthToken.isEmpty else { return }
        let now = Date()
        guard now.timeIntervalSince(lastPollDeferralAt) >= 15.0 else { return }
        lastPollDeferralAt = now
        scheduleNextPluginPoll(immediate: false)
    }

    private func authenticatedRequest(url: URL, method: String = "GET", timeout: TimeInterval = 4.5) -> URLRequest {
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.timeoutInterval = timeout
        if !bridgeAuthToken.isEmpty {
            req.setValue(bridgeAuthToken, forHTTPHeaderField: "X-Whale-Token")
        }
        return req
    }

    private func markDisconnectedIfStale(since startedAt: Date) {
        if let lastContactAt, lastContactAt >= startedAt {
            return
        }
        disconnectedStreak = min(10, disconnectedStreak + 1)
        if isConnectedToPlugin { isConnectedToPlugin = false }
        if isClientBridgeConnected { isClientBridgeConnected = false }

        let prunedApprovals = pendingApprovals.filter { $0.source != .dshPlugin }
        if prunedApprovals != pendingApprovals {
            pendingApprovals = prunedApprovals
        }
        var sessionsChanged = false
        var updatedSessions = sessions
        for i in updatedSessions.indices where !updatedSessions[i].id.hasPrefix("demo-") && updatedSessions[i].isWaitingApproval {
            updatedSessions[i].isWaitingApproval = false
            if updatedSessions[i].status == .waiting {
                updatedSessions[i].status = .idle
            }
            sessionsChanged = true
        }
        if sessionsChanged {
            sessions = updatedSessions
        }
    }

    func refreshStateFromPlugin() async {
        guard !isShutDown, !bridgeAuthToken.isEmpty else { return }
        if let existing = refreshTask {
            await existing.value
            return
        }
        let task = Task { @MainActor [weak self] in
            guard let self, !self.isShutDown else { return }
            let startedAt = Date()
            guard let url = URL(string: "http://127.0.0.1:\(self.bridgePort)/api/state") else { return }
            let req = self.authenticatedRequest(url: url, method: "GET", timeout: 4.5)
            do {
                let (data, resp) = try await self.localSession.data(for: req)
                guard !Task.isCancelled, !self.isShutDown else { return }
                guard let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode),
                      let snap = try? JSONDecoder().decode(DshBridgeSnapshot.self, from: data) else {
                    self.markDisconnectedIfStale(since: startedAt)
                    return
                }
                self.disconnectedStreak = 0
                self.applyPluginSnapshot(snap, isPush: false)
            } catch {
                guard !Task.isCancelled, !self.isShutDown else { return }
                self.markDisconnectedIfStale(since: startedAt)
            }
        }
        refreshTask = task
        await task.value
        if refreshTask == task {
            refreshTask = nil
        }
    }

    private func pruneExpiredApprovalTombstones(now: Date) {
        recentlyResolvedApprovals = recentlyResolvedApprovals.filter { now.timeIntervalSince($0.value) < Self.approvalTombstoneTTL }
    }

    private func applyPluginSnapshot(_ snap: DshBridgeSnapshot, isPush: Bool) {
        guard !isShutDown else { return }
        let now = Date()
        lastContactAt = now

        // Reject stale out-of-order snapshots (within 30s backward window; tolerates NTP clock step >30s)
        if let ts = snap.timestamp, ts.isFinite {
            if let prevTs = lastAppliedSnapshotTimestamp {
                let delta = prevTs - ts
                if delta > 0.0 && delta <= 30.0 {
                    return
                }
                if !isPush && delta == 0.0 && snap.escalation == nil {
                    return
                }
            }
            lastAppliedSnapshotTimestamp = ts
        }

        let nextConnected = snap.connected ?? true
        if nextConnected {
            disconnectedStreak = 0
        }
        if isConnectedToPlugin != nextConnected {
            isConnectedToPlugin = nextConnected
        }
        if !nextConnected {
            if isClientBridgeConnected { isClientBridgeConnected = false }
        } else if let cc = snap.clientConnected, isClientBridgeConnected != cc {
            isClientBridgeConnected = cc
        }

        if isPush && nextConnected {
            deferBackupPollIfConnected()
        }

        pruneExpiredApprovalTombstones(now: now)

        if let wireSessions = snap.sessions {
            let existingById = Dictionary(sessions.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
            let welcomeCards = sessions.filter { $0.isWelcomeCard }
            let demoCards = sessions.filter { $0.id.hasPrefix("demo-") }
            let prevRealIds = Set(sessions.filter { !$0.isWelcomeCard && !$0.id.hasPrefix("demo-") }.map(\.id))

            var seenWireIds: Set<String> = []
            var mapped: [SessionActivity] = []
            for w in wireSessions {
                guard !w.id.isEmpty, seenWireIds.insert(w.id).inserted else { continue }
                let st = SessionStatus(rawValue: w.status ?? "idle") ?? .idle
                let date: Date
                if let rawTs = w.updatedAt, rawTs.isFinite {
                    date = Date(timeIntervalSince1970: rawTs)
                } else {
                    date = existingById[w.id]?.updatedAt ?? .distantPast
                }
                mapped.append(SessionActivity(
                    id: w.id,
                    title: w.title ?? "DeepSeek 会话",
                    subtitle: w.subtitle ?? "点击在 DeepSeek Harness 打开",
                    status: st,
                    updatedAt: date,
                    workspaceName: w.workspaceName,
                    toolName: w.toolName,
                    errorMessage: w.errorMessage,
                    isUnread: w.isUnread ?? false,
                    isMuted: mutedSessionIds.contains(w.id) || (w.isMuted ?? false),
                    isWelcomeCard: false,
                    isWaitingApproval: w.isWaitingApproval ?? false,
                    hasCanonicalTitle: w.hasCanonicalTitle ?? false
                ))
            }

            var seenFinalIds = Set(mapped.map(\.id))
            let nonCollidingWelcome = welcomeCards.filter { seenFinalIds.insert($0.id).inserted }
            mapped.insert(contentsOf: nonCollidingWelcome, at: 0)
            for d in demoCards where seenFinalIds.insert(d.id).inserted {
                mapped.append(d)
            }
            mapped.sort { a, b in
                if a.isWelcomeCard != b.isWelcomeCard { return a.isWelcomeCard }
                if a.status.priority != b.status.priority { return a.status.priority > b.status.priority }
                return a.updatedAt > b.updatedAt
            }
            let finalSessions = mapped.count > 14 ? Array(mapped.prefix(14)) : mapped

            let hasNewRealSession = !prevRealIds.isEmpty && finalSessions.contains(where: {
                !$0.isWelcomeCard && !$0.id.hasPrefix("demo-") && !prevRealIds.contains($0.id)
            })

            if sessions != finalSessions {
                sessions = finalSessions
                saveCachedSessions()
            }
            if hasNewRealSession {
                onNewSessionWave?()
            }
        }

        var firedApprovalArrival = false
        if let wireApprovals = snap.pendingApprovals {
            let existingById = Dictionary(pendingApprovals.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
            let existingDemo = pendingApprovals.filter { $0.source == .demo }
            var seenBatchIds: Set<String> = []
            var newItems: [PendingApprovalRequest] = []

            for a in wireApprovals {
                guard !a.id.isEmpty,
                      !resolvingApprovalIds.contains(a.id),
                      recentlyResolvedApprovals[a.id] == nil,
                      seenBatchIds.insert(a.id).inserted else {
                    continue
                }
                let created: Date
                if let rawCreated = a.createdAt, rawCreated.isFinite {
                    created = Date(timeIntervalSince1970: rawCreated)
                } else {
                    created = existingById[a.id]?.createdAt ?? .distantPast
                }
                newItems.append(PendingApprovalRequest(
                    id: a.id,
                    conversationId: a.conversationId,
                    conversationTitle: a.conversationTitle ?? "DeepSeek 任务",
                    toolName: a.toolName ?? "tool",
                    actionBadgeZH: a.actionBadgeZH ?? "权限确认",
                    summary: a.summary ?? "等待用户确认",
                    detail: a.detail ?? a.summary ?? "等待用户确认",
                    createdAt: created,
                    source: .dshPlugin,
                    allowLabel: a.allowLabel ?? "允许本次",
                    denyLabel: a.denyLabel ?? "拒绝",
                    alwaysAllowLabel: a.alwaysAllowLabel
                ))
                if newItems.count >= Self.maxPendingApprovals { break }
            }

            let filteredDemo = existingDemo.filter { !seenBatchIds.contains($0.id) }
            let combined = newItems + filteredDemo
            if pendingApprovals != combined {
                pendingApprovals = combined
            }
            for item in newItems where !seenApprovalIds.contains(item.id) {
                seenApprovalIds.insert(item.id)
                firedApprovalArrival = true
                onPendingApprovalArrived?(item)
            }
            // Keep seenApprovalIds bounded without forgetting active/tombstoned approvals
            if seenApprovalIds.count > 256 {
                let keep = Set(combined.map(\.id))
                    .union(resolvingApprovalIds)
                    .union(recentlyResolvedApprovals.keys)
                seenApprovalIds = keep
            }
        }

        if let esc = snap.escalation,
           let st = SessionStatus(rawValue: esc.status),
           !(esc.sessionId.map { mutedSessionIds.contains($0) } ?? false) {
            // Suppress duplicate .waiting chime/alert when onPendingApprovalArrived already fired on this snapshot
            if !(firedApprovalArrival && st == .waiting) {
                onStatusEscalation?(st, esc.title ?? "DeepSeek 任务")
            }
        }
    }

    // MARK: - Quick Chat -> DeepSeek Harness Cordis Plugin

    func createQuickChat(prompt: String, attachments: [QuickChatAttachment]) async -> Result<String, Error> {
        let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !attachments.isEmpty else {
            return .failure(NSError(domain: "WhalePet", code: 400, userInfo: [NSLocalizedDescriptionKey: "请输入消息内容"]))
        }

        if !bridgeAuthToken.isEmpty, let url = URL(string: "http://127.0.0.1:\(bridgePort)/api/quick-chat") {
            var req = authenticatedRequest(url: url, method: "POST", timeout: 8.0)
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            let body: [String: Any] = [
                "prompt": trimmed,
                "attachments": attachments.map { $0.fileURL.path }
            ]
            req.httpBody = try? JSONSerialization.data(withJSONObject: body)
            do {
                let (data, resp) = try await localSession.data(for: req)
                if let http = resp as? HTTPURLResponse {
                    if (200..<300).contains(http.statusCode),
                       let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                       (json["ok"] as? Bool) == true {
                        let sid = (json["sessionId"] as? String) ?? "dsh-new"
                        await refreshStateFromPlugin()
                        return .success(sid)
                    } else if [400, 413, 422].contains(http.statusCode),
                              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                              let errMsg = json["error"] as? String {
                        return .failure(NSError(domain: "WhalePet", code: http.statusCode, userInfo: [NSLocalizedDescriptionKey: errMsg]))
                    }
                }
            } catch {
                // Fall through to clipboard fallback if plugin host is temporarily unreachable
            }
        }

        // Graceful fallback: copy prompt & focus DeepSeek Harness
        var fallback = trimmed
        if !attachments.isEmpty {
            let paths = attachments.map { $0.fileURL.path }.joined(separator: "\n")
            fallback = fallback.isEmpty ? paths : "\(fallback)\n\n\(paths)"
        }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(fallback, forType: .string)
        openDeepSeekHarness(conversationId: nil)
        latestBridgeNotice = "已复制内容并唤起 DeepSeek Harness"
        return .success("clipboard-fallback")
    }

    // MARK: - Approval Resolution -> DeepSeek Harness Cordis Plugin

    func clearDemoApprovals() {
        let filtered = pendingApprovals.filter { $0.source != .demo }
        if filtered != pendingApprovals {
            pendingApprovals = filtered
        }
    }

    func resolveApproval(id: String, decision: String) {
        guard let idx = pendingApprovals.firstIndex(where: { $0.id == id }) else { return }
        // Keep unresolved approval card intact when user only clicks "View in main window"!
        if decision == "open" {
            let req = pendingApprovals[idx]
            openDeepSeekHarness(conversationId: req.conversationId, title: req.conversationTitle)
            return
        }
        guard !resolvingApprovalIds.contains(id) else { return }
        let req = pendingApprovals.remove(at: idx)

        switch req.source {
        case .demo:
            if let sIdx = sessions.firstIndex(where: { $0.id == req.conversationId }) {
                sessions[sIdx].isWaitingApproval = false
                sessions[sIdx].status = (decision == "allow") ? .review : .idle
                sessions[sIdx].subtitle = (decision == "allow") ? "模拟审核已通过 ✓" : "模拟审核已拒绝 ✕"
            }

        case .dshPlugin:
            resolvingApprovalIds.insert(id)
            recentlyResolvedApprovals[id] = Date()
            Task { @MainActor [weak self] in
                guard let self else { return }
                var postSucceededOrGone = false
                var cleanedUp = false
                defer {
                    if !cleanedUp {
                        self.resolvingApprovalIds.remove(id)
                        if postSucceededOrGone {
                            self.recentlyResolvedApprovals[id] = Date()
                        } else {
                            self.recentlyResolvedApprovals.removeValue(forKey: id)
                        }
                    }
                }
                if !self.bridgeAuthToken.isEmpty,
                   let url = URL(string: "http://127.0.0.1:\(self.bridgePort)/api/approval") {
                    var httpReq = self.authenticatedRequest(url: url, method: "POST", timeout: 4.0)
                    httpReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
                    httpReq.httpBody = try? JSONSerialization.data(withJSONObject: ["id": id, "decision": decision])
                    if let (data, resp) = try? await self.localSession.data(for: httpReq),
                       let http = resp as? HTTPURLResponse {
                        if http.statusCode == 404 {
                            postSucceededOrGone = true
                        } else if (200..<300).contains(http.statusCode) {
                            let parsed = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
                            if (parsed?["ok"] as? Bool) != false {
                                postSucceededOrGone = true
                            }
                        }
                    }
                }
                cleanedUp = true
                self.resolvingApprovalIds.remove(id)
                if postSucceededOrGone {
                    self.recentlyResolvedApprovals[id] = Date()
                } else {
                    self.recentlyResolvedApprovals.removeValue(forKey: id)
                }
                await self.refreshStateFromPlugin()
            }
        }
    }

    func simulateApprovalRequest() {
        let req = PendingApprovalRequest(
            id: "demo-\(UUID().uuidString.prefix(6))",
            conversationId: "demo-preview",
            conversationTitle: "终端命令权限示例",
            toolName: "bash",
            actionBadgeZH: "权限确认 · bash",
            summary: "npm run build && pnpm test",
            detail: "DeepSeek Harness 请求执行终端命令：npm run build && pnpm test",
            createdAt: Date(),
            source: .demo,
            allowLabel: "允许本次",
            denyLabel: "拒绝",
            alwaysAllowLabel: nil
        )
        pendingApprovals.removeAll(where: { $0.source == .demo })
        pendingApprovals.insert(req, at: 0)
        onPendingApprovalArrived?(req)
    }

    // MARK: - Zero-Permission Native Session Jump (DeepSeek Harness Client Plugin Bridge)

    func openDeepSeekHarness(conversationId: String?, title: String? = nil) {
        if let id = conversationId, let idx = sessions.firstIndex(where: { $0.id == id }) {
            if sessions[idx].isWelcomeCard {
                sessions.remove(at: idx)
                return
            }
            sessions[idx].isUnread = false
            if sessions[idx].status == .review {
                sessions[idx].status = .idle
            }
        }

        // 1. Focus DeepSeek Harness Desktop window (zero macOS permissions required)
        if let running = NSRunningApplication.runningApplications(withBundleIdentifier: "com.deepseek.dsh").first {
            running.unhide()
            running.activate(options: [.activateAllWindows])
        } else if let url = URL(string: "dsh://open"), NSWorkspace.shared.open(url) {
            // Opened via registered dsh:// URL scheme
        } else {
            let appURL = URL(fileURLWithPath: "/Applications/DeepSeek Harness.app")
            if FileManager.default.fileExists(atPath: appURL.path) {
                let config = NSWorkspace.OpenConfiguration()
                config.activates = true
                NSWorkspace.shared.openApplication(at: appURL, configuration: config)
            }
        }

        // 2. Ask the plugin's browser client entry (`lib/client.js`) to call `ctx.uiWorkspace.openSession(sessionId)`
        //    directly by exact session ID — 100% zero Accessibility permission needed!
        guard let id = conversationId,
              !id.hasPrefix("welcome-"),
              !id.hasPrefix("demo-"),
              !bridgeAuthToken.isEmpty else {
            return
        }

        let port = bridgePort
        let token = bridgeAuthToken
        let session = localSession
        Task {
            guard let url = URL(string: "http://127.0.0.1:\(port)/api/focus") else { return }
            var req = URLRequest(url: url)
            req.httpMethod = "POST"
            req.timeoutInterval = 3.0
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.setValue(token, forHTTPHeaderField: "X-Whale-Token")
            req.httpBody = try? JSONSerialization.data(withJSONObject: [
                "sessionId": id,
                "skipOpen": true
            ])
            _ = try? await session.data(for: req)
        }
    }

    // MARK: - Session Helpers, Appshot & Cache

    func toggleMuteSession(id: String) {
        if mutedSessionIds.contains(id) {
            mutedSessionIds.remove(id)
        } else {
            mutedSessionIds.insert(id)
        }
        if let idx = sessions.firstIndex(where: { $0.id == id }) {
            sessions[idx].isMuted = mutedSessionIds.contains(id)
            saveCachedSessions()
        }
    }

    func injectWelcomeCard(petName: String) {
        let welcomeId = "welcome-first-awake"
        guard !sessions.contains(where: { $0.id == welcomeId }) else { return }
        sessions.insert(SessionActivity(
            id: welcomeId,
            title: "你好，我是 \(petName) 🐳",
            subtitle: "我是 DeepSeek Harness 插件小宠物，会实时同步你的任务进度哦～",
            status: .review,
            updatedAt: Date(),
            workspaceName: "DeepSeek Harness",
            toolName: nil,
            errorMessage: nil,
            isUnread: true,
            isMuted: false,
            isWelcomeCard: true
        ), at: 0)
    }

    func simulateState(_ status: SessionStatus, title: String, subtitle: String) {
        let id = "demo-preview"
        sessions.removeAll(where: { $0.id == id })
        if status != .idle {
            sessions.insert(SessionActivity(
                id: id,
                title: title,
                subtitle: subtitle,
                status: status,
                updatedAt: Date(),
                workspaceName: "Preview",
                toolName: nil,
                errorMessage: status == .failed ? "模拟错误状态" : nil,
                isUnread: status == .review || status == .waiting || status == .failed,
                isMuted: false
            ), at: 0)
            onStatusEscalation?(status, title)
        }
        sortSessions()
    }

    func captureAppshot() async -> QuickChatAttachment? {
        let dir = PetSettings.settingsDirectory.appendingPathComponent("appshots", isDirectory: true)
        let fm = FileManager.default
        try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: PetSettings.settingsDirectory.path)
        try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dir.path)

        // Auto-prune old appshots (>24h) to protect disk & screen privacy
        let cutoff = Date().addingTimeInterval(-86_400)
        if let files = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.contentModificationDateKey]) {
            for f in files where f.pathExtension.lowercased() == "png" {
                if let mtime = (try? f.resourceValues(forKeys: [.contentModificationDateKey]))?.contentModificationDate,
                   mtime < cutoff {
                    try? fm.removeItem(at: f)
                }
            }
        }

        let fileName = "appshot-\(UUID().uuidString.lowercased()).png"
        let outURL = dir.appendingPathComponent(fileName)

        return await withCheckedContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                let proc = Process()
                proc.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
                proc.arguments = ["-i", "-x", outURL.path]
                do {
                    try proc.run()
                    proc.waitUntilExit()
                    if proc.terminationStatus == 0 && FileManager.default.fileExists(atPath: outURL.path) {
                        try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: outURL.path)
                        continuation.resume(returning: QuickChatAttachment(fileURL: outURL, displayName: fileName, isImage: true))
                    } else {
                        continuation.resume(returning: nil)
                    }
                } catch {
                    continuation.resume(returning: nil)
                }
            }
        }
    }

    private func sortSessions() {
        sessions.sort { a, b in
            if a.isWelcomeCard != b.isWelcomeCard { return a.isWelcomeCard }
            if a.status.priority != b.status.priority { return a.status.priority > b.status.priority }
            return a.updatedAt > b.updatedAt
        }
        if sessions.count > 14 {
            sessions = Array(sessions.prefix(14))
        }
        saveCachedSessions()
    }

    private static var sessionsCacheURL: URL {
        PetSettings.settingsDirectory.appendingPathComponent("sessions_cache.json")
    }

    private func loadCachedSessions() {
        guard let data = try? Data(contentsOf: Self.sessionsCacheURL),
              let cached = try? JSONDecoder().decode([SessionActivity].self, from: data) else { return }
        var seenIds: Set<String> = []
        self.sessions = cached.filter {
            !$0.id.isEmpty && !$0.isWelcomeCard && !$0.id.hasPrefix("demo-") && seenIds.insert($0.id).inserted
        }
        self.mutedSessionIds = Set(self.sessions.filter(\.isMuted).map(\.id))
        self.lastSavedSessionsData = data
    }

    private func saveCachedSessions() {
        guard !isShutDown else { return }
        cacheSaveWorkItem?.cancel()
        let item = DispatchWorkItem { [weak self] in
            MainActor.assumeIsolated {
                guard let self, !self.isShutDown else { return }
                self.cacheSaveWorkItem = nil
                self.writeSessionsCache(asyncOnBackground: true)
            }
        }
        cacheSaveWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.5, execute: item)
    }

    private func flushCachedSessionsNow() {
        cacheSaveWorkItem?.cancel()
        cacheSaveWorkItem = nil
        writeSessionsCache(asyncOnBackground: false)
    }

    private func writeSessionsCache(asyncOnBackground: Bool) {
        let toSave = sessions.filter { !$0.isWelcomeCard && !$0.id.hasPrefix("demo-") }
        guard let data = try? JSONEncoder().encode(toSave) else {
            if !asyncOnBackground { cacheIOQueue.sync {} }
            return
        }
        if data == lastSavedSessionsData {
            if !asyncOnBackground { cacheIOQueue.sync {} }
            return
        }
        lastSavedSessionsData = data
        let dir = PetSettings.settingsDirectory
        let target = Self.sessionsCacheURL
        let work: @Sendable () -> Void = {
            AtomicPrivateFile.write(data, to: target, directory: dir)
        }
        if asyncOnBackground {
            cacheIOQueue.async(execute: work)
        } else {
            cacheIOQueue.sync(execute: work)
        }
    }

    var aggregatePetState: PetAnimationState {
        if !pendingApprovals.isEmpty { return .waiting }
        let active = sessions.filter { !$0.isWelcomeCard }
        if active.contains(where: { $0.status == .failed && $0.isUnread }) { return .failed }
        if active.contains(where: { $0.status == .waiting }) { return .waiting }
        if active.contains(where: { $0.status == .running }) { return .running }
        if active.contains(where: { $0.status == .review && $0.isUnread }) { return .review }
        return .idle
    }

    var unreadOrActiveCount: Int {
        pendingApprovals.count + sessions.filter { $0.status == .running || $0.status == .waiting || $0.status == .failed || $0.isUnread }.count
    }
}
