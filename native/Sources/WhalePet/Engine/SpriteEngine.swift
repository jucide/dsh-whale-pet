import Foundation
import CoreGraphics
import ImageIO
import AppKit
import Darwin

// MARK: - Sprite Catalog (4 Built-In Moe Whale-Girls + Custom V1/V2/V3 Importer)

@MainActor
final class SpriteCatalog: ObservableObject {
    @Published private(set) var pets: [PetDescriptor] = []

    init() {
        reload()
    }

    func reload() {
        var list: [PetDescriptor] = []

        let builtIns: [(id: String, name: String, desc: String, file: String)] = [
            ("whale-chan", "深海小鲸娘", "DeepSeek 经典深海蓝鲸卫衣 + 银白萌发与水花呆毛", "whale-chan-spritesheet-v3.png"),
            ("sakura-whale", "樱花小鲸娘", "甜美樱花粉鲸卫衣 + 奶油浅金发与水蓝蝴蝶结", "sakura-whale-spritesheet-v3.png"),
            ("starlight-whale", "星海小鲸娘", "幻夜星紫鲸卫衣 + 浅紫星光发与金星水花", "starlight-whale-spritesheet-v3.png"),
            ("snow-beluga", "白鲸小团子", "软萌雪白白鲸卫衣 + 晴空蓝短发与粉红领结", "snow-beluga-spritesheet-v3.png"),
        ]

        for item in builtIns {
            if let path = locateBuiltInSprite(filename: item.file) {
                list.append(PetDescriptor(
                    id: item.id,
                    displayName: item.name,
                    description: item.desc,
                    spriteVersionNumber: 3,
                    spritesheetFilePath: path,
                    isBuiltIn: true
                ))
            }
        }

        // Custom V1 / V2 / V3 spritesheets in ~/.dsh/whale-pet/pets/
        let customDir = PetSettings.customPetsDirectory
        if let entries = try? FileManager.default.contentsOfDirectory(
            at: customDir,
            includingPropertiesForKeys: [.isDirectoryKey, .isSymbolicLinkKey],
            options: [.skipsHiddenFiles]
        ) {
            for url in entries.sorted(by: { $0.lastPathComponent < $1.lastPathComponent }) {
                if let vals = try? url.resourceValues(forKeys: [.isSymbolicLinkKey]),
                   vals.isSymbolicLink == true {
                    continue
                }
                if let custom = loadCustomPet(at: url) {
                    list.append(custom)
                }
            }
        }

        self.pets = list
    }

    func descriptor(for id: String) -> PetDescriptor? {
        pets.first(where: { $0.id == id }) ?? pets.first
    }

    private func locateBuiltInSprite(filename: String) -> String? {
        if let resURL = Bundle.main.resourceURL {
            let bundled = resURL.appendingPathComponent("Sprites").appendingPathComponent(filename)
            if FileManager.default.fileExists(atPath: bundled.path) {
                return bundled.path
            }
        }
        let execDir = URL(fileURLWithPath: CommandLine.arguments[0]).deletingLastPathComponent()
        let candidates = [
            execDir.appendingPathComponent("../Resources/Sprites/\(filename)").standardizedFileURL,
            URL(fileURLWithPath: FileManager.default.currentDirectoryPath).appendingPathComponent("native/Resources/Sprites/\(filename)"),
        ]
        for c in candidates where FileManager.default.fileExists(atPath: c.path) {
            return c.path
        }
        return nil
    }

    /// Reads manifest.json ONLY if it is a regular file strictly inside `folderPrefix` and <= 64 KB (blocks /dev/zero symlinks & OOM!).
    private static func readConfinedManifest(in folder: URL, folderPrefix: String) -> LocalPetManifest? {
        let manifestURL = folder.appendingPathComponent("manifest.json")
        var st = stat()
        guard lstat(manifestURL.path, &st) == 0,
              (st.st_mode & S_IFMT) == S_IFREG,
              st.st_size > 0, st.st_size <= 65_536 else {
            return nil
        }
        let resolved = manifestURL.standardizedFileURL.resolvingSymlinksInPath()
        guard resolved.path.hasPrefix(folderPrefix) else { return nil }
        guard let data = try? Data(contentsOf: resolved), data.count <= 65_536 else { return nil }
        return try? JSONDecoder().decode(LocalPetManifest.self, from: data)
    }

    private static func containsEscapingSymlink(in folder: URL) -> Bool {
        let canonicalFolder = folder.standardizedFileURL.resolvingSymlinksInPath()
        let folderPrefix = canonicalFolder.path.hasSuffix("/") ? canonicalFolder.path : canonicalFolder.path + "/"
        guard let enumerator = FileManager.default.enumerator(
            at: canonicalFolder,
            includingPropertiesForKeys: [.isSymbolicLinkKey],
            options: []
        ) else {
            return false
        }
        var count = 0
        for case let itemURL as URL in enumerator {
            count += 1
            if count > 500 { return true }
            if (try? itemURL.resourceValues(forKeys: [.isSymbolicLinkKey]))?.isSymbolicLink == true {
                let target = itemURL.standardizedFileURL.resolvingSymlinksInPath()
                if !target.path.hasPrefix(folderPrefix) {
                    return true
                }
            }
        }
        return false
    }

    private static func sanitizedFolderSlug(_ raw: String) -> String {
        let allowed = raw.lowercased().map { ch -> Character in
            if ch.isASCII && (ch.isLetter || ch.isNumber || ch == "-" || ch == "_") {
                return ch
            }
            return "-"
        }
        var slug = String(allowed)
            .replacingOccurrences(of: "-+", with: "-", options: .regularExpression)
            .trimmingCharacters(in: CharacterSet(charactersIn: "-_."))
        if slug.count > 48 {
            slug = String(slug.prefix(48))
        }
        if slug.isEmpty || slug == "." || slug == ".." {
            slug = "pet-\(UUID().uuidString.prefix(6).lowercased())"
        }
        return slug
    }

    private func loadCustomPet(at url: URL) -> PetDescriptor? {
        let fm = FileManager.default
        var st = stat()
        guard lstat(url.path, &st) == 0 else { return nil }
        let fileType = st.st_mode & S_IFMT
        guard fileType == S_IFDIR || fileType == S_IFREG else { return nil }

        if fileType == S_IFDIR {
            let canonicalFolder = url.standardizedFileURL.resolvingSymlinksInPath()
            let folderPrefix = canonicalFolder.path.hasSuffix("/") ? canonicalFolder.path : canonicalFolder.path + "/"
            let manifestURL = url.appendingPathComponent("manifest.json")
            var mst = stat()
            if lstat(manifestURL.path, &mst) == 0 && (mst.st_mode & S_IFMT) != S_IFREG {
                return nil
            }
            let manifest = Self.readConfinedManifest(in: url, folderPrefix: folderPrefix)
            let sheetURL: URL? = {
                if let rel = manifest?.spritesheetPath {
                    let candidate = url.appendingPathComponent(rel).standardizedFileURL.resolvingSymlinksInPath()
                    var sst = stat()
                    if candidate.path.hasPrefix(folderPrefix), lstat(candidate.path, &sst) == 0, (sst.st_mode & S_IFMT) == S_IFREG {
                        return candidate
                    }
                }
                let exts = ["png", "webp"]
                if let files = try? fm.contentsOfDirectory(at: url, includingPropertiesForKeys: nil) {
                    for f in files where exts.contains(f.pathExtension.lowercased()) {
                        let resolved = f.standardizedFileURL.resolvingSymlinksInPath()
                        var sst = stat()
                        if resolved.path.hasPrefix(folderPrefix), lstat(resolved.path, &sst) == 0, (sst.st_mode & S_IFMT) == S_IFREG {
                            return resolved
                        }
                    }
                }
                return nil
            }()
            guard let sheetURL, let version = Self.inspectImageVersion(at: sheetURL) else { return nil }
            let folderName = url.lastPathComponent
            let builtInIds: Set<String> = ["whale-chan", "sakura-whale", "starlight-whale", "snow-beluga"]
            let rawId = manifest?.id?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            let id = (!rawId.isEmpty && !builtInIds.contains(rawId)) ? rawId : "custom-\(folderName)"
            let name = manifest?.displayName ?? manifest?.name ?? folderName
            let desc = manifest?.description ?? "自定义 V\(version.rawValue) 精灵图集"
            return PetDescriptor(id: id, displayName: name, description: desc, spriteVersionNumber: version.rawValue, spritesheetFilePath: sheetURL.path, isBuiltIn: false, folderName: folderName)
        } else {
            let ext = url.pathExtension.lowercased()
            guard ext == "png" || ext == "webp" else { return nil }
            guard let version = Self.inspectImageVersion(at: url) else { return nil }
            let stem = url.deletingPathExtension().lastPathComponent
            return PetDescriptor(
                id: "custom-\(stem)",
                displayName: stem,
                description: "自定义 V\(version.rawValue) 精灵图集",
                spriteVersionNumber: version.rawValue,
                spritesheetFilePath: url.path,
                isBuiltIn: false,
                folderName: url.lastPathComponent
            )
        }
    }

    nonisolated static func inspectImageVersion(at url: URL) -> PetSpriteVersion? {
        guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
              let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any],
              let w = (props[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue,
              let h = (props[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue else {
            return nil
        }
        return PetSpriteVersion.detect(width: w, height: h)
    }

    func importCustomPet(from sourceURL: URL) throws -> PetDescriptor {
        let fm = FileManager.default
        let destRoot = PetSettings.customPetsDirectory
        try fm.createDirectory(at: destRoot, withIntermediateDirectories: true)
        try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: PetSettings.settingsDirectory.path)
        try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: destRoot.path)

        let destRootCanonical = destRoot.standardizedFileURL.resolvingSymlinksInPath()
        let destRootPrefix = destRootCanonical.path.hasSuffix("/") ? destRootCanonical.path : destRootCanonical.path + "/"
        let srcCanonical = sourceURL.standardizedFileURL.resolvingSymlinksInPath()

        var isDir: ObjCBool = false
        guard fm.fileExists(atPath: srcCanonical.path, isDirectory: &isDir) else {
            throw NSError(domain: "WhalePet", code: 1, userInfo: [NSLocalizedDescriptionKey: "找不到所选文件或文件夹"])
        }

        if isDir.boolValue {
            let srcPrefix = srcCanonical.path.hasSuffix("/") ? srcCanonical.path : srcCanonical.path + "/"
            guard srcCanonical != destRootCanonical,
                  !destRootPrefix.hasPrefix(srcPrefix) else {
                throw NSError(domain: "WhalePet", code: 5, userInfo: [NSLocalizedDescriptionKey: "不允许导入系统根目录或宠物存放目录本身及其上级目录"])
            }
            guard !Self.containsEscapingSymlink(in: srcCanonical) else {
                throw NSError(domain: "WhalePet", code: 6, userInfo: [NSLocalizedDescriptionKey: "检测到指向目录外部的符号链接或过大目录，已拒绝导入"])
            }
            guard loadCustomPet(at: srcCanonical) != nil else {
                throw NSError(
                    domain: "WhalePet",
                    code: 2,
                    userInfo: [NSLocalizedDescriptionKey: "精灵图尺寸不符合 V1 (1536×1872) / V2 (1536×2288) / V3 (1536×3536) 规范"]
                )
            }

            let safeName = Self.sanitizedFolderSlug(srcCanonical.lastPathComponent)
            let destURL = destRootCanonical.appendingPathComponent(safeName, isDirectory: true)
            let dstCanonical = destURL.standardizedFileURL.resolvingSymlinksInPath()
            guard dstCanonical.deletingLastPathComponent() == destRootCanonical else {
                throw NSError(domain: "WhalePet", code: 7, userInfo: [NSLocalizedDescriptionKey: "目标目录名称非法"])
            }
            if srcCanonical != dstCanonical {
                let stageFolder = destRootCanonical.appendingPathComponent(".import-stage-\(UUID().uuidString.prefix(8))", isDirectory: true)
                defer { try? fm.removeItem(at: stageFolder) }
                try fm.copyItem(at: srcCanonical, to: stageFolder)
                guard loadCustomPet(at: stageFolder) != nil else {
                    throw NSError(domain: "WhalePet", code: 2, userInfo: [NSLocalizedDescriptionKey: "复制后的图集校验失败"])
                }
                if fm.fileExists(atPath: destURL.path) {
                    try fm.removeItem(at: destURL)
                }
                try fm.moveItem(at: stageFolder, to: destURL)
            }
            SpriteSheetCache.shared.evictFullSheetsNow()
            reload()
            guard let desc = loadCustomPet(at: destURL) else {
                throw NSError(domain: "WhalePet", code: 2, userInfo: [NSLocalizedDescriptionKey: "导入后读取图集失败"])
            }
            return desc
        } else {
            // Header-only dimension check BEFORE allocating pixels (blocks 30000x30000 decompression bombs!)
            guard Self.inspectImageVersion(at: srcCanonical) != nil,
                  SpriteSheetCache.decodeExactCGImage(at: srcCanonical) != nil else {
                throw NSError(
                    domain: "WhalePet",
                    code: 2,
                    userInfo: [NSLocalizedDescriptionKey: "精灵图尺寸不符合 V1 (1536×1872) / V2 (1536×2288) / V3 (1536×3536) 规范"]
                )
            }
            let rawStem = sourceURL.deletingPathExtension().lastPathComponent
            let slug = Self.sanitizedFolderSlug(rawStem)
            let ext = sourceURL.pathExtension.lowercased()
            let safeExt = ["png", "webp"].contains(ext) ? ext : "png"
            let destURL = destRootCanonical.appendingPathComponent("\(slug).\(safeExt)")
            let dstCanonical = destURL.standardizedFileURL.resolvingSymlinksInPath()
            if srcCanonical != dstCanonical {
                if fm.fileExists(atPath: destURL.path) {
                    try fm.removeItem(at: destURL)
                }
                try fm.copyItem(at: srcCanonical, to: destURL)
            }
            SpriteSheetCache.shared.evictFullSheetsNow()
            reload()
            guard let desc = loadCustomPet(at: destURL) else {
                throw NSError(domain: "WhalePet", code: 2, userInfo: [NSLocalizedDescriptionKey: "导入后读取图集失败"])
            }
            return desc
        }
    }

    func deleteCustomPet(_ pet: PetDescriptor) {
        guard !pet.isBuiltIn else { return }
        let customRoot = PetSettings.customPetsDirectory.standardizedFileURL.resolvingSymlinksInPath()
        let rootPrefix = customRoot.path.hasSuffix("/") ? customRoot.path : customRoot.path + "/"

        let target: URL
        if let name = pet.folderName, !name.isEmpty, !name.contains("/"), name != ".", name != ".." {
            target = customRoot.appendingPathComponent(name)
        } else {
            let sheetURL = URL(fileURLWithPath: pet.spritesheetFilePath).standardizedFileURL.resolvingSymlinksInPath()
            let parentDir = sheetURL.deletingLastPathComponent()
            target = (parentDir == customRoot) ? sheetURL : parentDir
        }

        // Reject symlinks (never follow a symlink to delete another pet or external dir!)
        var st = stat()
        guard lstat(target.path, &st) == 0,
              ((st.st_mode & S_IFMT) == S_IFDIR || (st.st_mode & S_IFMT) == S_IFREG) else {
            return
        }
        let canonical = target.standardizedFileURL.resolvingSymlinksInPath()
        guard canonical != customRoot,
              canonical.path.hasPrefix(rootPrefix),
              canonical.deletingLastPathComponent() == customRoot else {
            return
        }
        try? FileManager.default.removeItem(at: canonical)
        SpriteSheetCache.shared.invalidate(path: pet.spritesheetFilePath)
        reload()
    }
}

// MARK: - Memory-Efficient ImageIO Sprite Cache (Standalone 192x208 cells + 2.5s full-sheet eviction!)

@MainActor
final class SpriteSheetCache {
    static let shared = SpriteSheetCache()
    private var activeSheetPath: String?
    private var activeSheetImage: CGImage?
    private var cellCache: [String: CGImage] = [:]
    private var previewCellCache: [String: CGImage] = [:]
    private var activePetPathForCells: String?
    private var evictTask: Task<Void, Never>?

    nonisolated static func decodeExactCGImage(at url: URL) -> CGImage? {
        guard SpriteCatalog.inspectImageVersion(at: url) != nil,
              let src = CGImageSourceCreateWithURL(url as CFURL, nil),
              let cg = CGImageSourceCreateImageAtIndex(src, 0, nil) else {
            return nil
        }
        return cg
    }

    func sheetImage(at path: String) -> CGImage? {
        if activeSheetPath == path, let cached = activeSheetImage {
            scheduleFullSheetEviction()
            return cached
        }
        let url = URL(fileURLWithPath: path)
        guard let cg = Self.decodeExactCGImage(at: url) else {
            return nil
        }
        activeSheetPath = path
        activeSheetImage = cg
        scheduleFullSheetEviction()
        return cg
    }

    func cellImage(for pet: PetDescriptor, row: Int, col: Int) -> CGImage? {
        let clampedRow = max(0, min(pet.version.rows - 1, row))
        let clampedCol = max(0, min(PetSpriteVersion.columns - 1, col))
        let key = "\(pet.spritesheetFilePath)#\(clampedRow):\(clampedCol)"
        if let cached = cellCache[key] { return cached }

        guard let full = sheetImage(at: pet.spritesheetFilePath) else { return nil }
        let rect = CGRect(
            x: clampedCol * PetSpriteVersion.cellWidth,
            y: clampedRow * PetSpriteVersion.cellHeight,
            width: PetSpriteVersion.cellWidth,
            height: PetSpriteVersion.cellHeight
        )
        guard let cropped = full.cropping(to: rect) else { return nil }
        // Never cache uncopied sub-image (would pin the entire 21MB full sheet in RAM!)
        guard let standalone = Self.makeStandaloneCopy(of: cropped) else { return cropped }
        let activePrefix = "\(pet.spritesheetFilePath)#"
        if activePetPathForCells != pet.spritesheetFilePath {
            cellCache = cellCache.filter { $0.key.hasPrefix(activePrefix) }
            activePetPathForCells = pet.spritesheetFilePath
        } else if cellCache.count > 128 {
            cellCache.removeAll(keepingCapacity: true)
        }
        cellCache[key] = standalone

        // Batch-slice sibling cells in this row while the 21MB sheet is already decoded in memory!
        let siblingCols = (clampedRow == 9 || clampedRow == 10) ? PetSpriteVersion.columns : 6
        for sibCol in 0..<siblingCols where sibCol != clampedCol {
            let sibKey = "\(pet.spritesheetFilePath)#\(clampedRow):\(sibCol)"
            if cellCache[sibKey] == nil {
                let sibRect = CGRect(
                    x: sibCol * PetSpriteVersion.cellWidth,
                    y: clampedRow * PetSpriteVersion.cellHeight,
                    width: PetSpriteVersion.cellWidth,
                    height: PetSpriteVersion.cellHeight
                )
                if let sibCropped = full.cropping(to: sibRect),
                   let sibStandalone = Self.makeStandaloneCopy(of: sibCropped) {
                    cellCache[sibKey] = sibStandalone
                }
            }
        }
        return standalone
    }

    /// Separate small gallery preview cache so SettingsView never evicts the active desktop pet's cells!
    func previewCellImage(for pet: PetDescriptor, row: Int, col: Int) -> CGImage? {
        let clampedRow = max(0, min(pet.version.rows - 1, row))
        let clampedCol = max(0, min(PetSpriteVersion.columns - 1, col))
        let key = "\(pet.spritesheetFilePath)#\(clampedRow):\(clampedCol)"
        if let cached = previewCellCache[key] { return cached }
        if let activeCached = cellCache[key] {
            previewCellCache[key] = activeCached
            return activeCached
        }
        guard let full = sheetImage(at: pet.spritesheetFilePath) else { return nil }
        let rect = CGRect(
            x: clampedCol * PetSpriteVersion.cellWidth,
            y: clampedRow * PetSpriteVersion.cellHeight,
            width: PetSpriteVersion.cellWidth,
            height: PetSpriteVersion.cellHeight
        )
        guard let cropped = full.cropping(to: rect),
              let standalone = Self.makeStandaloneCopy(of: cropped) else { return nil }
        if previewCellCache.count > 40 {
            previewCellCache.removeAll(keepingCapacity: true)
        }
        previewCellCache[key] = standalone
        return standalone
    }

    func clearPreviewCache() {
        previewCellCache.removeAll(keepingCapacity: false)
        evictFullSheetsNow()
    }

    func evictFullSheetsNow() {
        evictTask?.cancel()
        evictTask = nil
        activeSheetPath = nil
        activeSheetImage = nil
    }

    func invalidate(path: String) {
        if activeSheetPath == path {
            activeSheetPath = nil
            activeSheetImage = nil
        }
        cellCache = cellCache.filter { !$0.key.hasPrefix(path + "#") }
        previewCellCache = previewCellCache.filter { !$0.key.hasPrefix(path + "#") }
    }

    private func scheduleFullSheetEviction() {
        evictTask?.cancel()
        evictTask = Task { @MainActor [weak self] in
            do {
                try await Task.sleep(for: .seconds(2.5))
            } catch {
                return
            }
            guard let self, !Task.isCancelled else { return }
            self.activeSheetPath = nil
            self.activeSheetImage = nil
            self.evictTask = nil
        }
    }

    private static func makeStandaloneCopy(of image: CGImage) -> CGImage? {
        let w = image.width
        let h = image.height
        guard let ctx = CGContext(
            data: nil,
            width: w,
            height: h,
            bitsPerComponent: 8,
            bytesPerRow: w * 4,
            space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { return nil }
        ctx.interpolationQuality = .none
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
        return ctx.makeImage()
    }
}

// MARK: - Sprite Timing & 16-Direction Gaze Math

enum SpriteTiming {
    static func frames(for state: PetAnimationState, version: PetSpriteVersion) -> [SpriteFrameSpec] {
        let r = state.rowIndex
        switch state {
        case .idle:
            return [
                SpriteFrameSpec(rowIndex: r, columnIndex: 0, durationMs: 1800),
                SpriteFrameSpec(rowIndex: r, columnIndex: 1, durationMs: 1200),
                SpriteFrameSpec(rowIndex: r, columnIndex: 2, durationMs: 1800),
                SpriteFrameSpec(rowIndex: r, columnIndex: 3, durationMs: 1400),
                SpriteFrameSpec(rowIndex: r, columnIndex: 4, durationMs: 150), // Cute blink!
                SpriteFrameSpec(rowIndex: r, columnIndex: 5, durationMs: 1600),
            ]
        case .runningRight, .runningLeft:
            return (0..<4).map { SpriteFrameSpec(rowIndex: r, columnIndex: $0, durationMs: 95) }
        case .waving:
            return (0..<6).map { SpriteFrameSpec(rowIndex: r, columnIndex: $0, durationMs: 120) }
        case .jumping:
            return (0..<6).map { SpriteFrameSpec(rowIndex: r, columnIndex: $0, durationMs: 90) }
        case .failed:
            return (0..<4).map { SpriteFrameSpec(rowIndex: r, columnIndex: $0, durationMs: 220) }
        case .waiting:
            return (0..<6).map { SpriteFrameSpec(rowIndex: r, columnIndex: $0, durationMs: 200) }
        case .running:
            return (0..<6).map { SpriteFrameSpec(rowIndex: r, columnIndex: $0, durationMs: 130) }
        case .review:
            return (0..<6).map { SpriteFrameSpec(rowIndex: r, columnIndex: $0, durationMs: 145) }
        }
    }

    static func directionalFrames(headingDegrees: Int, version: PetSpriteVersion) -> [SpriteFrameSpec] {
        let row: Int
        if !version.supportsEightDirectionRun {
            row = (headingDegrees >= 180) ? 2 : 1
        } else {
            switch headingDegrees {
            case 0: row = 11
            case 45: row = 12
            case 90: row = 1
            case 135: row = 13
            case 180: row = 14
            case 225: row = 15
            case 270: row = 2
            default: row = 16
            }
        }
        return (0..<4).map { SpriteFrameSpec(rowIndex: row, columnIndex: $0, durationMs: 85) }
    }

    static func gazeCell(mascotCenter: CGPoint, targetPoint: CGPoint, version: PetSpriteVersion) -> (row: Int, col: Int)? {
        guard version.supportsGaze,
              mascotCenter.x.isFinite, mascotCenter.y.isFinite,
              targetPoint.x.isFinite, targetPoint.y.isFinite else { return nil }
        let dx = targetPoint.x - mascotCenter.x
        let dy = targetPoint.y - mascotCenter.y // AppKit Y-up
        let dist = hypot(dx, dy)
        guard dist.isFinite else { return nil }
        if dist < 24 {
            return version == .v3 ? (0, 6) : nil
        }
        if dist > 620 {
            return nil
        }
        // Clockwise from Up (0° = +Y, 90° = +X, 180° = -Y, 270° = -X)
        let angleRad = atan2(dx, dy)
        let deg = (angleRad * 180.0 / .pi + 360.0).truncatingRemainder(dividingBy: 360.0)
        guard deg.isFinite else { return nil }
        let idx = ((Int(floor((deg + 11.25) / 22.5)) % 16) + 16) % 16
        return (row: 9 + (idx / 8), col: idx % 8)
    }
}
