import Foundation
import CoreGraphics
import Darwin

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

// MARK: - Private Atomic File Writer (0700 dir + 0600 O_CREAT|O_EXCL temp + rename)

enum AtomicPrivateFile {
    @discardableResult
    static func write(_ data: Data, to targetURL: URL, directory: URL) -> Bool {
        let fm = FileManager.default
        try? fm.createDirectory(at: directory, withIntermediateDirectories: true)
        _ = chmod(directory.path, 0o700)

        let tmpName = ".\(targetURL.lastPathComponent).tmp-\(getpid())-\(UUID().uuidString.prefix(8))"
        let tmpURL = directory.appendingPathComponent(tmpName)
        let fd = Darwin.open(tmpURL.path, O_CREAT | O_EXCL | O_WRONLY | O_NOFOLLOW, 0o600)
        guard fd >= 0 else { return false }

        var writeOK = true
        data.withUnsafeBytes { rawBuf in
            guard let base = rawBuf.baseAddress else { return }
            var remaining = rawBuf.count
            var offset = 0
            while remaining > 0 {
                let written = Darwin.write(fd, base.advanced(by: offset), remaining)
                if written < 0 {
                    if errno == EINTR { continue }
                    writeOK = false
                    break
                }
                if written == 0 {
                    writeOK = false
                    break
                }
                offset += written
                remaining -= written
            }
        }
        if writeOK {
            _ = fsync(fd)
        }
        let closeResult = Darwin.close(fd)
        let closeOK = (closeResult == 0) || (errno == EINTR)

        if writeOK && closeOK {
            if Darwin.rename(tmpURL.path, targetURL.path) == 0 {
                return true
            }
        }
        _ = Darwin.unlink(tmpURL.path)
        return false
    }
}

// MARK: - Serialized Deduplicated Settings Persistence

private final class PetSettingsStore: @unchecked Sendable {
    static let shared = PetSettingsStore()
    private let queue = DispatchQueue(label: "com.deepseek.dsh.whalepet.settings", qos: .utility)
    private var lastSavedData: Data? = nil

    func seedLastSaved(_ data: Data) {
        queue.async { [weak self] in
            self?.lastSavedData = data
        }
    }

    func saveAsync(_ data: Data, target: URL, directory: URL) {
        queue.async { [weak self] in
            guard let self else { return }
            if self.lastSavedData == data { return }
            if AtomicPrivateFile.write(data, to: target, directory: directory) {
                self.lastSavedData = data
            }
        }
    }

    func saveSync(_ data: Data, target: URL, directory: URL) {
        queue.sync {
            if self.lastSavedData == data { return }
            if AtomicPrivateFile.write(data, to: target, directory: directory) {
                self.lastSavedData = data
            }
        }
    }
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

private struct DynamicCodingKey: CodingKey {
    var stringValue: String
    var intValue: Int? { nil }
    init?(stringValue: String) { self.stringValue = stringValue }
    init?(intValue: Int) { nil }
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
    var lastDisplayKey: String? = nil
    var positionsByDisplay: [String: DisplayPosition] = [:]

    init() {}

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let d = PetSettings()
        selectedPetId = (try? c.decodeIfPresent(String.self, forKey: .selectedPetId)) ?? d.selectedPetId
        pureMiniMode = (try? c.decodeIfPresent(Bool.self, forKey: .pureMiniMode)) ?? d.pureMiniMode
        mascotWidthPx = (try? c.decodeIfPresent(Double.self, forKey: .mascotWidthPx)) ?? d.mascotWidthPx
        glassTintOpacity = (try? c.decodeIfPresent(Double.self, forKey: .glassTintOpacity)) ?? d.glassTintOpacity
        visibilityMode = (try? c.decodeIfPresent(PetVisibilityMode.self, forKey: .visibilityMode)) ?? d.visibilityMode
        autoHidePillWhenFar = (try? c.decodeIfPresent(Bool.self, forKey: .autoHidePillWhenFar)) ?? d.autoHidePillWhenFar
        gazeTrackingEnabled = (try? c.decodeIfPresent(Bool.self, forKey: .gazeTrackingEnabled)) ?? d.gazeTrackingEnabled
        gentleFloatEnabled = (try? c.decodeIfPresent(Bool.self, forKey: .gentleFloatEnabled)) ?? d.gentleFloatEnabled
        hoverJumpEnabled = (try? c.decodeIfPresent(Bool.self, forKey: .hoverJumpEnabled)) ?? d.hoverJumpEnabled
        throwPhysicsEnabled = (try? c.decodeIfPresent(Bool.self, forKey: .throwPhysicsEnabled)) ?? d.throwPhysicsEnabled
        edgeStashEnabled = (try? c.decodeIfPresent(Bool.self, forKey: .edgeStashEnabled)) ?? d.edgeStashEnabled
        soundEffectsEnabled = (try? c.decodeIfPresent(Bool.self, forKey: .soundEffectsEnabled)) ?? d.soundEffectsEnabled
        showWelcomeOnFirstRun = (try? c.decodeIfPresent(Bool.self, forKey: .showWelcomeOnFirstRun)) ?? d.showWelcomeOnFirstRun
        hasSeenWelcome = (try? c.decodeIfPresent(Bool.self, forKey: .hasSeenWelcome)) ?? d.hasSeenWelcome
        stashedEdge = (try? c.decodeIfPresent(StashedEdge.self, forKey: .stashedEdge)) ?? d.stashedEdge
        lastDisplayKey = (try? c.decodeIfPresent(String.self, forKey: .lastDisplayKey)) ?? d.lastDisplayKey
        if let posContainer = try? c.nestedContainer(keyedBy: DynamicCodingKey.self, forKey: .positionsByDisplay) {
            var decodedPositions: [String: DisplayPosition] = [:]
            for key in posContainer.allKeys {
                if let pos = try? posContainer.decode(DisplayPosition.self, forKey: key) {
                    decodedPositions[key.stringValue] = pos
                }
            }
            positionsByDisplay = decodedPositions
        } else {
            positionsByDisplay = d.positionsByDisplay
        }
        sanitize()
    }

    mutating func sanitize() {
        let trimmedId = selectedPetId.trimmingCharacters(in: .whitespacesAndNewlines)
        selectedPetId = trimmedId.isEmpty ? "whale-chan" : trimmedId

        if mascotWidthPx.isFinite {
            mascotWidthPx = min(224.0, max(80.0, mascotWidthPx))
        } else {
            mascotWidthPx = 112.0
        }

        if glassTintOpacity.isFinite {
            glassTintOpacity = min(0.65, max(0.05, glassTintOpacity))
        } else {
            glassTintOpacity = 0.24
        }

        if pureMiniMode || !edgeStashEnabled {
            stashedEdge = nil
        }

        if let key = lastDisplayKey?.trimmingCharacters(in: .whitespacesAndNewlines), !key.isEmpty {
            lastDisplayKey = key
        } else {
            lastDisplayKey = nil
        }

        positionsByDisplay = positionsByDisplay.filter { key, pos in
            !key.isEmpty &&
            pos.centerX.isFinite && pos.centerY.isFinite &&
            abs(pos.centerX) <= 100_000.0 && abs(pos.centerY) <= 100_000.0
        }
    }

    var mascotHeightPx: Double {
        let safeW = mascotWidthPx.isFinite ? min(224.0, max(80.0, mascotWidthPx)) : 112.0
        return ceil(safeW / (192.0 / 208.0))
    }

    static var settingsDirectory: URL {
        if let raw = ProcessInfo.processInfo.environment["DSH_HOME"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !raw.isEmpty {
            return URL(fileURLWithPath: raw, isDirectory: true).appendingPathComponent("whale-pet", isDirectory: true)
        }
        return FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".dsh/whale-pet", isDirectory: true)
    }

    static var customPetsDirectory: URL {
        settingsDirectory.appendingPathComponent("pets", isDirectory: true)
    }

    static var settingsFileURL: URL {
        settingsDirectory.appendingPathComponent("settings.json")
    }

    static func load() -> PetSettings {
        guard let data = try? Data(contentsOf: settingsFileURL),
              var decoded = try? JSONDecoder().decode(PetSettings.self, from: data) else {
            return PetSettings()
        }
        decoded.sanitize()
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        if let canonical = try? encoder.encode(decoded), canonical == data {
            PetSettingsStore.shared.seedLastSaved(canonical)
        }
        return decoded
    }

    private func encodedSanitizedData() -> Data? {
        var copy = self
        copy.sanitize()
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        return try? encoder.encode(copy)
    }

    /// Synchronous atomic flush (safe for shutdown/termination; drains any queued async save).
    func save() {
        guard let data = encodedSanitizedData() else { return }
        PetSettingsStore.shared.saveSync(data, target: Self.settingsFileURL, directory: Self.settingsDirectory)
    }

    /// Background serialized deduplicated save (never blocks MainActor UI thread).
    func saveAsync() {
        guard let data = encodedSanitizedData() else { return }
        PetSettingsStore.shared.saveAsync(data, target: Self.settingsFileURL, directory: Self.settingsDirectory)
    }
}
