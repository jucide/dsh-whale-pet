import Foundation
import CoreGraphics

// MARK: - Spritesheet Contract (V1 / V2 / V3 192x208 8-column sheets)

enum PetSpriteVersion: Int, Codable, CaseIterable {
    case v1 = 1 // 1536 x 1872 (9 rows)
    case v2 = 2 // 1536 x 2288 (11 rows, + 16-direction gaze)
    case v3 = 3 // 1536 x 3536 (17 rows, + 16-direction gaze + 8-direction drag-run)

    static let cellWidth = 192
    static let cellHeight = 208
    static let columns = 8

    var rows: Int {
        switch self {
        case .v1: return 9
        case .v2: return 11
        case .v3: return 17
        }
    }

    var expectedWidth: Int { Self.cellWidth * Self.columns }
    var expectedHeight: Int { Self.cellHeight * rows }

    var supportsGaze: Bool { self == .v2 || self == .v3 }
    var supportsEightDirectionRun: Bool { self == .v3 }

    static func detect(width: Int, height: Int) -> PetSpriteVersion? {
        guard width == Self.cellWidth * Self.columns else { return nil }
        switch height {
        case 1872: return .v1
        case 2288: return .v2
        case 3536: return .v3
        default: return nil
        }
    }
}

enum PetAnimationState: String, CaseIterable, Codable {
    case idle
    case runningRight = "running-right"
    case runningLeft = "running-left"
    case waving
    case jumping
    case failed
    case waiting
    case running
    case review

    var rowIndex: Int {
        switch self {
        case .idle: return 0
        case .runningRight: return 1
        case .runningLeft: return 2
        case .waving: return 3
        case .jumping: return 4
        case .failed: return 5
        case .waiting: return 6
        case .running: return 7
        case .review: return 8
        }
    }

    var displayNameZH: String {
        switch self {
        case .idle: return "待机"
        case .runningRight: return "向右奔跑"
        case .runningLeft: return "向左奔跑"
        case .waving: return "打招呼"
        case .jumping: return "跳跃"
        case .failed: return "出错阻塞"
        case .waiting: return "等待审核"
        case .running: return "执行中"
        case .review: return "已完成"
        }
    }
}

struct SpriteFrameSpec {
    let rowIndex: Int
    let columnIndex: Int
    let durationMs: Int
}

struct PetDescriptor: Identifiable, Codable, Equatable {
    let id: String
    let displayName: String
    let description: String
    let spriteVersionNumber: Int
    let spritesheetFilePath: String
    let isBuiltIn: Bool
    var folderName: String? = nil

    var version: PetSpriteVersion {
        PetSpriteVersion(rawValue: spriteVersionNumber) ?? .v3
    }
}

struct LocalPetManifest: Codable {
    let id: String?
    let displayName: String?
    let name: String?
    let description: String?
    let spriteVersionNumber: Int?
    let spritesheetPath: String?
}

// MARK: - Placement & Settings (~/.dsh/whale-pet/settings.json)

enum PetVisibilityMode: String, Codable, CaseIterable, Identifiable {
    case always = "always"
    case onDemand = "on-demand"
    case hidden = "hidden"

    var id: String { rawValue }
    var titleZH: String {
        switch self {
        case .always: return "常驻桌面"
        case .onDemand: return "按需唤出 (⌥⇧Space)"
        case .hidden: return "已隐藏"
        }
    }
}

enum StashedEdge: String, Codable {
    case left
    case right
}

struct DisplayPosition: Codable, Equatable {
    var centerX: Double
    var centerY: Double
}

struct PetSettings: Codable, Equatable {
    var selectedPetId: String = "whale-chan"
    var pureMiniMode: Bool = false
    var mascotWidthPx: Double = 112.0
    var glassTintOpacity: Double = 0.24
    var visibilityMode: PetVisibilityMode = .always
    var autoHidePillWhenFar: Bool = false
    var gazeTrackingEnabled: Bool = true
    var gentleFloatEnabled: Bool = true
    var hoverJumpEnabled: Bool = true
    var throwPhysicsEnabled: Bool = true
    var edgeStashEnabled: Bool = true
    var soundEffectsEnabled: Bool = true
    var showWelcomeOnFirstRun: Bool = true
    var hasSeenWelcome: Bool = false
    var stashedEdge: StashedEdge? = nil
    var positionsByDisplay: [String: DisplayPosition] = [:]

    init() {}

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let d = PetSettings()
        selectedPetId = try c.decodeIfPresent(String.self, forKey: .selectedPetId) ?? d.selectedPetId
        pureMiniMode = try c.decodeIfPresent(Bool.self, forKey: .pureMiniMode) ?? d.pureMiniMode
        mascotWidthPx = try c.decodeIfPresent(Double.self, forKey: .mascotWidthPx) ?? d.mascotWidthPx
        glassTintOpacity = try c.decodeIfPresent(Double.self, forKey: .glassTintOpacity) ?? d.glassTintOpacity
        visibilityMode = try c.decodeIfPresent(PetVisibilityMode.self, forKey: .visibilityMode) ?? d.visibilityMode
        autoHidePillWhenFar = try c.decodeIfPresent(Bool.self, forKey: .autoHidePillWhenFar) ?? d.autoHidePillWhenFar
        gazeTrackingEnabled = try c.decodeIfPresent(Bool.self, forKey: .gazeTrackingEnabled) ?? d.gazeTrackingEnabled
        gentleFloatEnabled = try c.decodeIfPresent(Bool.self, forKey: .gentleFloatEnabled) ?? d.gentleFloatEnabled
        hoverJumpEnabled = try c.decodeIfPresent(Bool.self, forKey: .hoverJumpEnabled) ?? d.hoverJumpEnabled
        throwPhysicsEnabled = try c.decodeIfPresent(Bool.self, forKey: .throwPhysicsEnabled) ?? d.throwPhysicsEnabled
        edgeStashEnabled = try c.decodeIfPresent(Bool.self, forKey: .edgeStashEnabled) ?? d.edgeStashEnabled
        soundEffectsEnabled = try c.decodeIfPresent(Bool.self, forKey: .soundEffectsEnabled) ?? d.soundEffectsEnabled
        showWelcomeOnFirstRun = try c.decodeIfPresent(Bool.self, forKey: .showWelcomeOnFirstRun) ?? d.showWelcomeOnFirstRun
        hasSeenWelcome = try c.decodeIfPresent(Bool.self, forKey: .hasSeenWelcome) ?? d.hasSeenWelcome
        stashedEdge = try c.decodeIfPresent(StashedEdge.self, forKey: .stashedEdge) ?? d.stashedEdge
        positionsByDisplay = try c.decodeIfPresent([String: DisplayPosition].self, forKey: .positionsByDisplay) ?? d.positionsByDisplay
    }

    var mascotHeightPx: Double {
        ceil(mascotWidthPx / (192.0 / 208.0))
    }

    static var settingsDirectory: URL {
        FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".dsh/whale-pet", isDirectory: true)
    }

    static var customPetsDirectory: URL {
        settingsDirectory.appendingPathComponent("pets", isDirectory: true)
    }

    static var settingsFileURL: URL {
        settingsDirectory.appendingPathComponent("settings.json")
    }

    static func load() -> PetSettings {
        guard let data = try? Data(contentsOf: settingsFileURL),
              let decoded = try? JSONDecoder().decode(PetSettings.self, from: data) else {
            return PetSettings()
        }
        return decoded
    }

    func save() {
        let fm = FileManager.default
        try? fm.createDirectory(at: Self.settingsDirectory, withIntermediateDirectories: true)
        try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: Self.settingsDirectory.path)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        if let data = try? encoder.encode(self) {
            try? data.write(to: Self.settingsFileURL, options: .atomic)
            try? fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: Self.settingsFileURL.path)
        }
    }
}
