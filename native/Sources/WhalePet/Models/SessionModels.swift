import Foundation
import SwiftUI

enum SessionStatus: String, Codable, Equatable {
    case idle
    case running
    case waiting
    case review
    case failed

    var priority: Int {
        switch self {
        case .failed: return 5
        case .waiting: return 4
        case .running: return 3
        case .review: return 2
        case .idle: return 1
        }
    }

    var badgeTitleZH: String {
        switch self {
        case .idle: return "空闲"
        case .running: return "运行中"
        case .waiting: return "等待确认"
        case .review: return "就绪"
        case .failed: return "已阻塞"
        }
    }

    var color: Color {
        switch self {
        case .idle: return Color.secondary
        case .running: return Color(red: 0.24, green: 0.48, blue: 1.0)
        case .waiting: return Color(red: 0.96, green: 0.62, blue: 0.14)
        case .review: return Color(red: 0.18, green: 0.78, blue: 0.46)
        case .failed: return Color(red: 0.94, green: 0.28, blue: 0.30)
        }
    }
}

struct SessionActivity: Identifiable, Codable, Equatable {
    let id: String
    var title: String
    var subtitle: String
    var status: SessionStatus
    var updatedAt: Date
    var workspaceName: String?
    var toolName: String?
    var errorMessage: String?
    var isUnread: Bool
    var isMuted: Bool
    var isWelcomeCard: Bool = false
    var isWaitingApproval: Bool = false
    var hasCanonicalTitle: Bool = false

    init(
        id: String,
        title: String,
        subtitle: String,
        status: SessionStatus,
        updatedAt: Date,
        workspaceName: String?,
        toolName: String?,
        errorMessage: String?,
        isUnread: Bool,
        isMuted: Bool,
        isWelcomeCard: Bool = false,
        isWaitingApproval: Bool = false,
        hasCanonicalTitle: Bool = false
    ) {
        self.id = id
        self.title = title
        self.subtitle = subtitle
        self.status = status
        self.updatedAt = updatedAt.timeIntervalSince1970.isFinite ? updatedAt : .distantPast
        self.workspaceName = workspaceName
        self.toolName = toolName
        self.errorMessage = errorMessage
        self.isUnread = isUnread
        self.isMuted = isMuted
        self.isWelcomeCard = isWelcomeCard
        self.isWaitingApproval = isWaitingApproval
        self.hasCanonicalTitle = hasCanonicalTitle
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(String.self, forKey: .id)
        title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? "DeepSeek 会话"
        subtitle = (try? c.decodeIfPresent(String.self, forKey: .subtitle)) ?? "点击在 DeepSeek Harness 打开"
        status = (try? c.decodeIfPresent(SessionStatus.self, forKey: .status)) ?? .idle
        let decodedDate = (try? c.decodeIfPresent(Date.self, forKey: .updatedAt)) ?? .distantPast
        updatedAt = decodedDate.timeIntervalSince1970.isFinite ? decodedDate : .distantPast
        workspaceName = try? c.decodeIfPresent(String.self, forKey: .workspaceName)
        toolName = try? c.decodeIfPresent(String.self, forKey: .toolName)
        errorMessage = try? c.decodeIfPresent(String.self, forKey: .errorMessage)
        isUnread = (try? c.decodeIfPresent(Bool.self, forKey: .isUnread)) ?? false
        isMuted = (try? c.decodeIfPresent(Bool.self, forKey: .isMuted)) ?? false
        isWelcomeCard = (try? c.decodeIfPresent(Bool.self, forKey: .isWelcomeCard)) ?? false
        isWaitingApproval = (try? c.decodeIfPresent(Bool.self, forKey: .isWaitingApproval)) ?? false
        hasCanonicalTitle = (try? c.decodeIfPresent(Bool.self, forKey: .hasCanonicalTitle)) ?? false
    }

    var relativeTimeText: String {
        guard updatedAt != .distantPast, updatedAt.timeIntervalSince1970 > 0 else { return "刚刚" }
        let raw = Date().timeIntervalSince(updatedAt)
        guard raw.isFinite else { return "刚刚" }
        let clamped = min(max(0.0, raw), Double(Int.max / 2))
        let delta = Int(clamped)
        if delta < 10 { return "刚刚" }
        if delta < 60 { return "\(delta)秒前" }
        if delta < 3600 { return "\(delta / 60)分钟前" }
        if delta < 86400 { return "\(delta / 3600)小时前" }
        return "\(delta / 86400)天前"
    }
}

enum ApprovalSource: String, Codable, Equatable {
    case dshPlugin
    case demo
}

struct PendingApprovalRequest: Identifiable, Codable, Equatable {
    let id: String
    let conversationId: String
    let conversationTitle: String
    let toolName: String
    let actionBadgeZH: String
    let summary: String
    let detail: String
    let createdAt: Date
    let source: ApprovalSource
    let allowLabel: String
    let denyLabel: String
    let alwaysAllowLabel: String?
}

struct QuickChatAttachment: Identifiable, Equatable {
    let id = UUID()
    let fileURL: URL
    let displayName: String
    let isImage: Bool
}

// MARK: - Wire Snapshot pushed from DeepSeek Harness Cordis Plugin

struct DshSessionWireItem: Decodable {
    let id: String
    let title: String?
    let subtitle: String?
    let status: String?
    let updatedAt: Double?
    let workspaceName: String?
    let toolName: String?
    let errorMessage: String?
    let isUnread: Bool?
    let isMuted: Bool?
    let isWaitingApproval: Bool?
    let hasCanonicalTitle: Bool?
}

struct DshApprovalWireItem: Decodable {
    let id: String
    let conversationId: String
    let conversationTitle: String?
    let toolName: String?
    let actionBadgeZH: String?
    let summary: String?
    let detail: String?
    let createdAt: Double?
    let allowLabel: String?
    let denyLabel: String?
    let alwaysAllowLabel: String?
}

struct DshEscalationWire: Decodable {
    let status: String
    let sessionId: String?
    let title: String?
}

struct DshBridgeSnapshot: Decodable {
    let connected: Bool?
    let clientConnected: Bool?
    let sessions: [DshSessionWireItem]?
    let pendingApprovals: [DshApprovalWireItem]?
    let escalation: DshEscalationWire?
    let timestamp: Double?
}
