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
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        cfg.timeoutIntervalForRequest = 4.0
        return URLSession(configuration: cfg)
    }()
    private var listener: NWListener?
    private var pollTimer: Timer?
    private var cacheSaveWorkItem: DispatchWorkItem?
    private var disconnectedStreak: Int = 0
    private var mutedSessionIds: Set<String> = []
    private var lastSavedSessionsData: Data? = nil
    private var isPowerPaused: Bool = false
    private var isLowPowerMode: Bool = ProcessInfo.processInfo.isLowPowerModeEnabled

    var onStatusEscalation: ((SessionStatus, String) -> Void)?
    var onPendingApprovalArrived: ((PendingApprovalRequest) -> Void)?
    var onNewSessionWave: (() -> Void)?

    init(bridgePort: UInt16 = 47829, pushPort: UInt16 = 47830, authToken: String? = nil) {
        self.bridgePort = bridgePort
        self.pushPort = pushPort
        self.bridgeAuthToken = authToken ?? ProcessInfo.processInfo.environment["DSH_WHALE_PET_TOKEN"] ?? ""
        try? FileManager.default.createDirectory(at: PetSettings.settingsDirectory, withIntermediateDirectories: true)
        try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: PetSettings.settingsDirectory.path)
        loadCachedSessions()
        startPushReceiver()
        startPollingPlugin()
    }

    nonisolated private static func constantTimeEqual(_ a: String, _ b: String) -> Bool {
        let ab = Array(a.utf8)
        let bb = Array(b.utf8)
        guard ab.count == bb.count, !ab.isEmpty else { return false }
        var diff: UInt8 = 0
        for i in 0..<ab.count { diff |= ab[i] ^ bb[i] }
        return diff == 0
    }

    nonisolated private static func isAllowedLoopbackHost(_ raw: String) -> Bool {
        let s = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if s == "127.0.0.1" || s == "localhost" || s == "[::1]" { return true }
        guard !s.contains("/"), !s.contains("@"), !s.contains("?"), !s.contains("#") else { return false }
        if s.hasPrefix("[::1]:") {
            return Int(s.dropFirst("[::1]:".count)).map { (1...65535).contains($0) } ?? false
        }
        let parts = s.split(separator: ":", omittingEmptySubsequences: false)
        guard parts.count == 2,
              parts[0] == "127.0.0.1" || parts[0] == "localhost",
              let p = Int(parts[1]), (1...65535).contains(p) else { return false }
        return true
    }

    nonisolated private static func sendHTTPStatus(on connection: NWConnection, status: String, json: String) {
        let http = "HTTP/1.1 \(status)\r\nContent-Type: application/json\r\nContent-Length: \(json.utf8.count)\r\nConnection: close\r\n\r\n\(json)"
        connection.send(content: http.data(using: .utf8), completion: .contentProcessed { _ in
            connection.cancel()
        })
    }

    // MARK: - Local Push Receiver (receives instant state snapshots from dsh-whale-pet Cordis plugin)

    private final class ReadDeadlineBox: @unchecked Sendable {
        let item: DispatchWorkItem
        init(_ item: DispatchWorkItem) { self.item = item }
        func cancel() { item.cancel() }
    }

    func shutdown() {
        flushCachedSessionsNow()
        pollTimer?.invalidate()
        pollTimer = nil
        listener?.cancel()
        listener = nil
    }

    private func startPushReceiver() {
        do {
            let params = NWParameters.tcp
            params.allowLocalEndpointReuse = true
            guard let port = NWEndpoint.Port(rawValue: pushPort) else { return }
            // Strictly bind loopback 127.0.0.1 so LAN/Wi-Fi peers cannot inject forged snapshots
            params.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: port)
            let listener = try NWListener(using: params)
            let ioQueue = self.pushIOQueue
            listener.newConnectionHandler = { [weak self] connection in
                connection.start(queue: ioQueue)
                let deadline = ReadDeadlineBox(DispatchWorkItem {
                    connection.cancel()
                })
                ioQueue.asyncAfter(deadline: .now() + 5.0, execute: deadline.item)
                self?.receiveHTTPRequest(on: connection, buffer: Data(), chunkCount: 0, readDeadline: deadline)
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
        chunkCount: Int,
        readDeadline: ReadDeadlineBox
    ) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 131072) { [weak self] data, _, isComplete, error in
            guard let self else {
                readDeadline.cancel()
                connection.cancel()
                return
            }
            if (data == nil || data!.isEmpty) && !isComplete && error == nil {
                readDeadline.cancel()
                connection.cancel()
                return
            }
            var accumulated = buffer
            if let data, !data.isEmpty {
                accumulated.append(data)
            }

            let sep = Data("\r\n\r\n".utf8)
            var ready = isComplete || error != nil
            var bodyData: Data? = nil

            if let sepRange = accumulated.range(of: sep) {
                let headerStr = String(data: accumulated[..<sepRange.lowerBound], encoding: .utf8) ?? ""
                let rawLines = headerStr.components(separatedBy: "\r\n")
                let requestLineParts = (rawLines.first ?? "").split(separator: " ", omittingEmptySubsequences: true)
                let method = requestLineParts.first.map(String.init) ?? ""
                if method != "POST" {
                    readDeadline.cancel()
                    Self.sendHTTPStatus(on: connection, status: "405 Method Not Allowed", json: #"{"ok":false,"error":"method not allowed"}"#)
                    return
                }
                if rawLines.contains(where: { $0.contains("\n") || $0.contains("\r") }) {
                    readDeadline.cancel()
                    Self.sendHTTPStatus(on: connection, status: "400 Bad Request", json: #"{"ok":false,"error":"malformed header line"}"#)
                    return
                }

                var contentLength: Int? = nil
                var invalidFraming = false
                var hasOriginOrFetchSite = false
                var hostHeader: String? = nil
                var duplicateHost = false
                var tokenHeader: String? = nil

                for line in rawLines.dropFirst() {
                    let lower = line.lowercased()
                    if lower.hasPrefix("content-length:") {
                        if contentLength != nil { invalidFraming = true }
                        let raw = line.dropFirst("content-length:".count).trimmingCharacters(in: .whitespaces)
                        if !raw.isEmpty, raw.allSatisfy(\.isASCII), raw.allSatisfy(\.isNumber), let parsed = Int(raw), parsed >= 0 {
                            contentLength = parsed
                        } else {
                            invalidFraming = true
                        }
                    } else if lower.hasPrefix("transfer-encoding:") {
                        invalidFraming = true
                    } else if lower.hasPrefix("origin:") || lower.hasPrefix("sec-fetch-site:") {
                        hasOriginOrFetchSite = true
                    } else if lower.hasPrefix("host:") {
                        if hostHeader != nil { duplicateHost = true }
                        hostHeader = line.dropFirst("host:".count).trimmingCharacters(in: .whitespaces)
                    } else if lower.hasPrefix("x-whale-token:") {
                        tokenHeader = line.dropFirst("x-whale-token:".count).trimmingCharacters(in: .whitespaces)
                    }
                }

                if invalidFraming || duplicateHost || hostHeader == nil {
                    readDeadline.cancel()
                    Self.sendHTTPStatus(on: connection, status: "400 Bad Request", json: #"{"ok":false,"error":"invalid http framing"}"#)
                    return
                }
                let expectedLength = contentLength ?? 0
                if expectedLength > 512_000 {
                    readDeadline.cancel()
                    Self.sendHTTPStatus(on: connection, status: "413 Payload Too Large", json: #"{"ok":false,"error":"payload too large"}"#)
                    return
                }
                if hasOriginOrFetchSite {
                    readDeadline.cancel()
                    Self.sendHTTPStatus(on: connection, status: "403 Forbidden", json: #"{"ok":false,"error":"browser origin blocked"}"#)
                    return
                }
                if let hostHeader, !Self.isAllowedLoopbackHost(hostHeader) {
                    readDeadline.cancel()
                    Self.sendHTTPStatus(on: connection, status: "403 Forbidden", json: #"{"ok":false,"error":"non-loopback host rejected"}"#)
                    return
                }
                if !self.bridgeAuthToken.isEmpty {
                    guard let provided = tokenHeader, Self.constantTimeEqual(provided, self.bridgeAuthToken) else {
                        readDeadline.cancel()
                        Self.sendHTTPStatus(on: connection, status: "401 Unauthorized", json: #"{"ok":false,"error":"unauthorized"}"#)
                        return
                    }
                }

                let bodySlice = accumulated[sepRange.upperBound...]
                if bodySlice.count >= expectedLength {
                    bodyData = expectedLength > 0 ? Data(bodySlice.prefix(expectedLength)) : Data()
                    ready = true
                }
            } else if accumulated.count >= 65_536 {
                readDeadline.cancel()
                Self.sendHTTPStatus(on: connection, status: "431 Request Header Fields Too Large", json: #"{"ok":false,"error":"headers too large"}"#)
                return
            }

            if !ready && accumulated.count < 512_000 && chunkCount < 64 {
                self.receiveHTTPRequest(on: connection, buffer: accumulated, chunkCount: chunkCount + 1, readDeadline: readDeadline)
                return
            }

            readDeadline.cancel()

            if accumulated.range(of: sep) == nil {
                connection.cancel()
                return
            }

            Self.sendHTTPStatus(on: connection, status: "200 OK", json: #"{"ok":true}"#)

            if let bodyData, !bodyData.isEmpty,
               let snap = try? JSONDecoder().decode(DshBridgeSnapshot.self, from: bodyData) {
                Task { @MainActor in
                    self.applyPluginSnapshot(snap)
                }
            }
        }
    }

    // MARK: - True Adaptive One-Shot Backup Poll (zero empty 15s counter wakeups!)

    func setPowerState(paused: Bool, lowPowerMode: Bool) {
        guard isPowerPaused != paused || isLowPowerMode != lowPowerMode else { return }
        isPowerPaused = paused
        isLowPowerMode = lowPowerMode
        if paused {
            pollTimer?.invalidate()
            pollTimer = nil
        } else {
            scheduleNextPluginPoll(immediate: false)
        }
    }

    private func startPollingPlugin() {
        scheduleNextPluginPoll(immediate: true)
    }

    private func scheduleNextPluginPoll(immediate: Bool) {
        pollTimer?.invalidate()
        pollTimer = nil
        guard !isPowerPaused else { return }

        if immediate {
            Task { @MainActor [weak self] in
                guard let self, !self.isPowerPaused else { return }
                await self.refreshStateFromPlugin()
                self.scheduleNextPluginPoll(immediate: false)
            }
            return
        }

        // Plugin pushes live snapshots over :47830; quiet backup check (60s normal / 120s LPM; exponential backoff 15->30->60->120s when disconnected!)
        let interval: TimeInterval
        if !isConnectedToPlugin {
            let base: TimeInterval = isLowPowerMode ? 30.0 : 15.0
            let factor = pow(2.0, Double(min(3, disconnectedStreak)))
            interval = min(120.0, base * factor)
        } else {
            interval = isLowPowerMode ? 120.0 : 60.0
        }

        let timer = Timer.scheduledTimer(withTimeInterval: interval, repeats: false) { [weak self] _ in
            Task { @MainActor [weak self] in
                guard let self, !self.isPowerPaused else { return }
                await self.refreshStateFromPlugin()
                self.scheduleNextPluginPoll(immediate: false)
            }
        }
        timer.tolerance = min(15.0, interval * 0.25)
        pollTimer = timer
    }

    private func authenticatedRequest(url: URL, method: String = "GET", timeout: TimeInterval = 3.0) -> URLRequest {
        var req = URLRequest(url: url)
        req.httpMethod = method
        req.timeoutInterval = timeout
        if !bridgeAuthToken.isEmpty {
            req.setValue(bridgeAuthToken, forHTTPHeaderField: "X-Whale-Token")
        }
        return req
    }

    func refreshStateFromPlugin() async {
        guard let url = URL(string: "http://127.0.0.1:\(bridgePort)/api/state") else { return }
        let req = authenticatedRequest(url: url, method: "GET", timeout: 2.5)
        do {
            let (data, resp) = try await localSession.data(for: req)
            guard let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode),
                  let snap = try? JSONDecoder().decode(DshBridgeSnapshot.self, from: data) else {
                if isConnectedToPlugin { isConnectedToPlugin = false }
                disconnectedStreak = min(10, disconnectedStreak + 1)
                return
            }
            disconnectedStreak = 0
            applyPluginSnapshot(snap)
        } catch {
            if isConnectedToPlugin { isConnectedToPlugin = false }
            disconnectedStreak = min(10, disconnectedStreak + 1)
        }
    }

    private func applyPluginSnapshot(_ snap: DshBridgeSnapshot) {
        let nextConnected = snap.connected ?? true
        if nextConnected { disconnectedStreak = 0 }
        if isConnectedToPlugin != nextConnected {
            isConnectedToPlugin = nextConnected
        }
        if let cc = snap.clientConnected, isClientBridgeConnected != cc {
            isClientBridgeConnected = cc
        }

        if let wireSessions = snap.sessions {
            let welcomeCards = sessions.filter { $0.isWelcomeCard }
            let demoCards = sessions.filter { $0.id.hasPrefix("demo-") }
            let prevIds = Set(sessions.map(\.id))

            var mapped: [SessionActivity] = wireSessions.map { w in
                let st = SessionStatus(rawValue: w.status ?? "idle") ?? .idle
                let date = w.updatedAt.map { Date(timeIntervalSince1970: $0) } ?? Date()
                return SessionActivity(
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
                )
            }

            if !prevIds.isEmpty && mapped.contains(where: { !prevIds.contains($0.id) }) {
                onNewSessionWave?()
            }

            mapped.insert(contentsOf: welcomeCards, at: 0)
            for d in demoCards where !mapped.contains(where: { $0.id == d.id }) {
                mapped.append(d)
            }
            mapped.sort { a, b in
                if a.isWelcomeCard != b.isWelcomeCard { return a.isWelcomeCard }
                if a.status.priority != b.status.priority { return a.status.priority > b.status.priority }
                return a.updatedAt > b.updatedAt
            }
            if mapped.count > 14 {
                mapped = Array(mapped.prefix(14))
            }
            // Skip @Published mutation & JSON disk serialization when snapshot is identical!
            if sessions != mapped {
                sessions = mapped
                saveCachedSessions()
            }
        }

        if let wireApprovals = snap.pendingApprovals {
            let existingDemo = pendingApprovals.filter { $0.source == .demo }
            let existingIds = Set(pendingApprovals.map(\.id))
            let newItems: [PendingApprovalRequest] = wireApprovals.map { a in
                PendingApprovalRequest(
                    id: a.id,
                    conversationId: a.conversationId,
                    conversationTitle: a.conversationTitle ?? "DeepSeek 任务",
                    toolName: a.toolName ?? "tool",
                    actionBadgeZH: a.actionBadgeZH ?? "权限确认",
                    summary: a.summary ?? "等待用户确认",
                    detail: a.detail ?? a.summary ?? "等待用户确认",
                    createdAt: a.createdAt.map { Date(timeIntervalSince1970: $0) } ?? Date(),
                    source: .dshPlugin,
                    allowLabel: a.allowLabel ?? "允许本次",
                    denyLabel: a.denyLabel ?? "拒绝",
                    alwaysAllowLabel: a.alwaysAllowLabel
                )
            }
            let combined = newItems + existingDemo
            if pendingApprovals != combined {
                pendingApprovals = combined
            }
            for item in newItems where !existingIds.contains(item.id) {
                onPendingApprovalArrived?(item)
            }
        }

        if let esc = snap.escalation,
           let st = SessionStatus(rawValue: esc.status),
           !(esc.sessionId.map { mutedSessionIds.contains($0) } ?? false) {
            onStatusEscalation?(st, esc.title ?? "DeepSeek 任务")
        }
    }

    // MARK: - Quick Chat -> DeepSeek Harness Cordis Plugin

    func createQuickChat(prompt: String, attachments: [QuickChatAttachment]) async -> Result<String, Error> {
        let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty || !attachments.isEmpty else {
            return .failure(NSError(domain: "WhalePet", code: 400, userInfo: [NSLocalizedDescriptionKey: "请输入消息内容"]))
        }

        if let url = URL(string: "http://127.0.0.1:\(bridgePort)/api/quick-chat") {
            var req = authenticatedRequest(url: url, method: "POST", timeout: 8.0)
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            let body: [String: Any] = [
                "prompt": trimmed,
                "attachments": attachments.map { $0.fileURL.path }
            ]
            req.httpBody = try? JSONSerialization.data(withJSONObject: body)
            do {
                let (data, resp) = try await localSession.data(for: req)
                if let http = resp as? HTTPURLResponse, (200..<300).contains(http.statusCode),
                   let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                   (json["ok"] as? Bool) == true {
                    let sid = (json["sessionId"] as? String) ?? "dsh-new"
                    await refreshStateFromPlugin()
                    return .success(sid)
                } else if let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                          let errMsg = json["error"] as? String {
                    return .failure(NSError(domain: "WhalePet", code: 500, userInfo: [NSLocalizedDescriptionKey: errMsg]))
                }
            } catch {
                // Fall through to clipboard fallback if plugin host is temporarily unreachable
            }
        }

        // Graceful fallback: copy prompt & focus DeepSeek Harness
        var fallback = trimmed
        if !attachments.isEmpty {
            fallback += "\n\n" + attachments.map { $0.fileURL.path }.joined(separator: "\n")
        }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(fallback, forType: .string)
        openDeepSeekHarness(conversationId: nil)
        latestBridgeNotice = "已复制内容并唤起 DeepSeek Harness"
        return .success("clipboard-fallback")
    }

    // MARK: - Approval Resolution -> DeepSeek Harness Cordis Plugin

    func resolveApproval(id: String, decision: String) {
        guard let idx = pendingApprovals.firstIndex(where: { $0.id == id }) else { return }
        // Keep unresolved approval card intact when user only clicks "View in main window"!
        if decision == "open" {
            let req = pendingApprovals[idx]
            openDeepSeekHarness(conversationId: req.conversationId, title: req.conversationTitle)
            return
        }
        let req = pendingApprovals.remove(at: idx)

        switch req.source {
        case .demo:
            if let sIdx = sessions.firstIndex(where: { $0.id == req.conversationId }) {
                sessions[sIdx].isWaitingApproval = false
                sessions[sIdx].status = (decision == "allow") ? .review : .idle
                sessions[sIdx].subtitle = (decision == "allow") ? "模拟审核已通过 ✓" : "模拟审核已拒绝 ✕"
            }

        case .dshPlugin:
            Task {
                guard let url = URL(string: "http://127.0.0.1:\(bridgePort)/api/approval") else { return }
                var httpReq = authenticatedRequest(url: url, method: "POST", timeout: 4.0)
                httpReq.setValue("application/json", forHTTPHeaderField: "Content-Type")
                httpReq.httpBody = try? JSONSerialization.data(withJSONObject: ["id": id, "decision": decision])
                _ = try? await localSession.data(for: httpReq)
                await refreshStateFromPlugin()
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
              !id.hasPrefix("demo-") else {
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
            if !token.isEmpty {
                req.setValue(token, forHTTPHeaderField: "X-Whale-Token")
            }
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
        self.sessions = cached.filter { !$0.isWelcomeCard && !$0.id.hasPrefix("demo-") }
        self.lastSavedSessionsData = data
    }

    private func saveCachedSessions() {
        cacheSaveWorkItem?.cancel()
        let item = DispatchWorkItem { [weak self] in
            MainActor.assumeIsolated {
                guard let self else { return }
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
        guard let data = try? JSONEncoder().encode(toSave), data != lastSavedSessionsData else { return }
        lastSavedSessionsData = data
        let dir = PetSettings.settingsDirectory
        let target = Self.sessionsCacheURL
        let work: @Sendable () -> Void = {
            let fm = FileManager.default
            try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
            try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dir.path)
            try? data.write(to: target, options: .atomic)
            try? fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: target.path)
        }
        if asyncOnBackground {
            cacheIOQueue.async(execute: work)
        } else {
            work()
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
