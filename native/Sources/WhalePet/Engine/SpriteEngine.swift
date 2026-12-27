import Foundation
import CoreGraphics
import ImageIO
import AppKit
import Darwin

// MARK: - Sprite Catalog (4 Built-In Moe Whale-Girls + Custom V1/V2/V3 Importer)

@MainActor
final class SpriteCatalog: ObservableObject {
    @Published private(set) var pets: [PetDescriptor] = []

    nonisolated private static let maxImageBytes: off_t = 32 * 1024 * 1024
    nonisolated private static let maxImportDirBytes: Int64 = 50 * 1024 * 1024
    nonisolated private static let allowedImageTypes: Set<String> = ["public.png", "org.webmproject.webp"]

    init() {
        reload()
    }

    func reload() {
        var list: [PetDescriptor] = []
        var seenIds: Set<String> = []

        let builtIns: [(id: String, name: String, desc: String, file: String)] = [
            ("whale-chan", "深海小鲸娘", "DeepSeek 经典深海蓝鲸卫衣 + 银白萌发与水花呆毛", "whale-chan-spritesheet-v3.png"),
            ("sakura-whale", "樱花小鲸娘", "甜美樱花粉鲸卫衣 + 奶油浅金发与水蓝蝴蝶结", "sakura-whale-spritesheet-v3.png"),
            ("starlight-whale", "星海小鲸娘", "幻夜星紫鲸卫衣 + 浅紫星光发与金星水花", "starlight-whale-spritesheet-v3.png"),
            ("snow-beluga", "白鲸小团子", "软萌雪白白鲸卫衣 + 晴空蓝短发与粉红领结", "snow-beluga-spritesheet-v3.png"),
        ]

        for item in builtIns {
            if let path = locateBuiltInSprite(filename: item.file) {
                seenIds.insert(item.id)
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
                var st = stat()
                guard lstat(url.path, &st) == 0,
                      (st.st_mode & S_IFMT) != S_IFLNK else {
                    continue
                }
                if var custom = loadCustomPet(at: url) {
                    if seenIds.contains(custom.id) {
                        let baseSlug = "custom-\(Self.sanitizedFolderSlug(custom.folderName ?? url.lastPathComponent))"
                        var candidate = seenIds.contains(baseSlug) ? "\(baseSlug)-2" : baseSlug
                        var suffix = 2
                        while seenIds.contains(candidate) {
                            suffix += 1
                            candidate = "\(baseSlug)-\(suffix)"
                        }
                        custom = PetDescriptor(
                            id: candidate,
                            displayName: custom.displayName,
                            description: custom.description,
                            spriteVersionNumber: custom.spriteVersionNumber,
                            spritesheetFilePath: custom.spritesheetFilePath,
                            isBuiltIn: false,
                            folderName: custom.folderName
                        )
                    }
                    seenIds.insert(custom.id)
                    list.append(custom)
                }
            }
        }

        self.pets = list
        SpriteSheetCache.shared.updatePreviewCacheLimit(catalogCount: list.count)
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
        let execURL = Bundle.main.executableURL ?? URL(fileURLWithPath: CommandLine.arguments[0])
        let execDir = execURL.deletingLastPathComponent()
        let cwdURL = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
        let candidates = [
            execDir.appendingPathComponent("../Resources/Sprites/\(filename)").standardizedFileURL,
            cwdURL.appendingPathComponent("native/Resources/Sprites/\(filename)"),
            cwdURL.appendingPathComponent("Resources/Sprites/\(filename)"),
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

    /// Fail-closed recursive directory safety audit: rejects ANY symlink (including dangling),
    /// any special file (FIFO/device/socket), >500 entries, or >50 MB cumulative regular file bytes.
    private static func containsUnsafeDirectoryEntry(in folder: URL) -> Bool {
        let canonicalFolder = folder.standardizedFileURL.resolvingSymlinksInPath()
        let folderPrefix = canonicalFolder.path.hasSuffix("/") ? canonicalFolder.path : canonicalFolder.path + "/"
        guard let enumerator = FileManager.default.enumerator(
            at: canonicalFolder,
            includingPropertiesForKeys: nil,
            options: []
        ) else {
            return true // Fail closed if directory cannot be enumerated
        }
        var count = 0
        var totalBytes: Int64 = 0
        for case let itemURL as URL in enumerator {
            count += 1
            if count > 500 { return true }
            var st = stat()
            guard lstat(itemURL.path, &st) == 0 else { return true }
            let kind = st.st_mode & S_IFMT
            // Reject ALL symlinks (including dangling ones) and all special files
            guard kind == S_IFREG || kind == S_IFDIR else { return true }
            let resolved = itemURL.standardizedFileURL.resolvingSymlinksInPath()
            if !resolved.path.hasPrefix(folderPrefix) {
                return true
            }
            if kind == S_IFREG {
                totalBytes += Int64(max(0, st.st_size))
                if totalBytes > maxImportDirBytes { return true }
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

    /// Single-open ImageIO validator & optional decoder: enforces lstat regular file, <= 32 MB, PNG/WebP UTI,
    /// configurable ImageIO caching (`shouldCache`), and exact V1/V2/V3 dimensions.
    nonisolated static func inspectAndDecodeImage(at url: URL, decode: Bool, shouldCache: Bool = false) -> (version: PetSpriteVersion, uti: String, image: CGImage?)? {
        var st = stat()
        guard lstat(url.path, &st) == 0,
              (st.st_mode & S_IFMT) == S_IFREG,
              st.st_size > 0, st.st_size <= maxImageBytes else {
            return nil
        }
        guard let src = CGImageSourceCreateWithURL(url as CFURL, nil),
              let uti = CGImageSourceGetType(src) as String?,
              allowedImageTypes.contains(uti),
              let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any],
              let w = (props[kCGImagePropertyPixelWidth] as? NSNumber)?.intValue,
              let h = (props[kCGImagePropertyPixelHeight] as? NSNumber)?.intValue,
              let headerVersion = PetSpriteVersion.detect(width: w, height: h) else {
            return nil
        }
        guard decode else {
            return (headerVersion, uti, nil)
        }
        let decodeOpts: CFDictionary = [kCGImageSourceShouldCache: shouldCache] as CFDictionary
        guard let cg = CGImageSourceCreateImageAtIndex(src, 0, decodeOpts),
              let decodedVersion = PetSpriteVersion.detect(width: cg.width, height: cg.height),
              decodedVersion == headerVersion else {
            return nil
        }
        return (decodedVersion, uti, cg)
    }

    nonisolated static func inspectImageVersion(at url: URL) -> PetSpriteVersion? {
        inspectAndDecodeImage(at: url, decode: false)?.version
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
            let sheetMatch: (URL, PetSpriteVersion)? = {
                if let rel = manifest?.spritesheetPath {
                    let candidate = url.appendingPathComponent(rel).standardizedFileURL.resolvingSymlinksInPath()
                    var sst = stat()
                    if candidate.path.hasPrefix(folderPrefix),
                       lstat(candidate.path, &sst) == 0,
                       (sst.st_mode & S_IFMT) == S_IFREG,
                       let version = Self.inspectImageVersion(at: candidate) {
                        return (candidate, version)
                    }
                }
                let exts = ["png", "webp"]
                if let files = try? fm.contentsOfDirectory(at: url, includingPropertiesForKeys: nil) {
                    for f in files.sorted(by: { $0.lastPathComponent < $1.lastPathComponent }) where exts.contains(f.pathExtension.lowercased()) {
                        let resolved = f.standardizedFileURL.resolvingSymlinksInPath()
                        var sst = stat()
                        if resolved.path.hasPrefix(folderPrefix),
                           lstat(resolved.path, &sst) == 0,
                           (sst.st_mode & S_IFMT) == S_IFREG,
                           let version = Self.inspectImageVersion(at: resolved) {
                            return (resolved, version)
                        }
                    }
                }
                return nil
            }()
            guard let (sheetURL, version) = sheetMatch else { return nil }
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
                spritesheetFilePath: url.standardizedFileURL.resolvingSymlinksInPath().path,
                isBuiltIn: false,
                folderName: url.lastPathComponent
            )
        }
    }

    private static func atomicInstallStagedItem(_ stageURL: URL, to destURL: URL) throws {
        let fm = FileManager.default
        var dstSt = stat()
        if lstat(destURL.path, &dstSt) == 0 {
            if (dstSt.st_mode & S_IFMT) == S_IFLNK {
                _ = Darwin.unlink(destURL.path)
                try fm.moveItem(at: stageURL, to: destURL)
            } else {
                _ = try fm.replaceItemAt(destURL, withItemAt: stageURL, backupItemName: nil, options: [])
            }
        } else {
            try fm.moveItem(at: stageURL, to: destURL)
        }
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
            guard !Self.containsUnsafeDirectoryEntry(in: srcCanonical) else {
                throw NSError(domain: "WhalePet", code: 6, userInfo: [NSLocalizedDescriptionKey: "检测到符号链接、非常规文件或过大目录，已拒绝导入"])
            }
            guard let srcDesc = loadCustomPet(at: srcCanonical),
                  SpriteSheetCache.decodeExactCGImage(at: URL(fileURLWithPath: srcDesc.spritesheetFilePath)) != nil else {
                throw NSError(
                    domain: "WhalePet",
                    code: 2,
                    userInfo: [NSLocalizedDescriptionKey: "精灵图格式或尺寸不符合 PNG/WebP V1 (1536×1872) / V2 (1536×2288) / V3 (1536×3536) 规范"]
                )
            }

            let safeName = Self.sanitizedFolderSlug(srcCanonical.lastPathComponent)
            let destURL = destRootCanonical.appendingPathComponent(safeName, isDirectory: true)
            guard destURL.deletingLastPathComponent() == destRootCanonical else {
                throw NSError(domain: "WhalePet", code: 7, userInfo: [NSLocalizedDescriptionKey: "目标目录名称非法"])
            }
            if srcCanonical != destURL.standardizedFileURL.resolvingSymlinksInPath() {
                let stageFolder = destRootCanonical.appendingPathComponent(".import-stage-\(UUID().uuidString.prefix(8))", isDirectory: true)
                defer { try? fm.removeItem(at: stageFolder) }
                try fm.copyItem(at: srcCanonical, to: stageFolder)
                // Re-verify staged copy after copyItem (closes TOCTOU window)
                guard !Self.containsUnsafeDirectoryEntry(in: stageFolder),
                      let stagedDesc = loadCustomPet(at: stageFolder),
                      SpriteSheetCache.decodeExactCGImage(at: URL(fileURLWithPath: stagedDesc.spritesheetFilePath)) != nil else {
                    throw NSError(domain: "WhalePet", code: 2, userInfo: [NSLocalizedDescriptionKey: "复制后的图集安全或解码校验失败"])
                }
                try Self.atomicInstallStagedItem(stageFolder, to: destURL)
            }
            let installedURL = destURL.standardizedFileURL.resolvingSymlinksInPath()
            SpriteSheetCache.shared.invalidate(pathPrefix: destURL.path)
            if installedURL.path != destURL.path {
                SpriteSheetCache.shared.invalidate(pathPrefix: installedURL.path)
            }
            reload()
            guard let desc = pets.first(where: { !$0.isBuiltIn && $0.folderName == installedURL.lastPathComponent }) ?? loadCustomPet(at: installedURL) else {
                throw NSError(domain: "WhalePet", code: 2, userInfo: [NSLocalizedDescriptionKey: "导入后读取图集失败"])
            }
            return desc
        } else {
            // Single-open regular-file, <=32MB, PNG/WebP UTI, dimension & full decode verification
            guard let validated = Self.inspectAndDecodeImage(at: srcCanonical, decode: true) else {
                throw NSError(
                    domain: "WhalePet",
                    code: 2,
                    userInfo: [NSLocalizedDescriptionKey: "精灵图格式或尺寸不符合 PNG/WebP V1 (1536×1872) / V2 (1536×2288) / V3 (1536×3536) 规范"]
                )
            }
            let rawStem = sourceURL.deletingPathExtension().lastPathComponent
            let slug = Self.sanitizedFolderSlug(rawStem)
            let safeExt = validated.uti == "org.webmproject.webp" ? "webp" : "png"
            let destFileName = "\(slug).\(safeExt)"
            let destURL = destRootCanonical.appendingPathComponent(destFileName)
            guard destURL.deletingLastPathComponent() == destRootCanonical else {
                throw NSError(domain: "WhalePet", code: 7, userInfo: [NSLocalizedDescriptionKey: "目标文件名称非法"])
            }
            if srcCanonical != destURL.standardizedFileURL.resolvingSymlinksInPath() {
                let stageFile = destRootCanonical.appendingPathComponent(".import-stage-\(UUID().uuidString.prefix(8)).\(safeExt)")
                defer { try? fm.removeItem(at: stageFile) }
                try fm.copyItem(at: srcCanonical, to: stageFile)
                guard Self.inspectAndDecodeImage(at: stageFile, decode: true) != nil else {
                    throw NSError(domain: "WhalePet", code: 2, userInfo: [NSLocalizedDescriptionKey: "复制后的图集校验失败"])
                }
                try Self.atomicInstallStagedItem(stageFile, to: destURL)
            }
            let installedURL = destURL.standardizedFileURL.resolvingSymlinksInPath()
            SpriteSheetCache.shared.invalidate(pathPrefix: destURL.path)
            if installedURL.path != destURL.path {
                SpriteSheetCache.shared.invalidate(pathPrefix: installedURL.path)
            }
            reload()
            guard let desc = pets.first(where: { !$0.isBuiltIn && $0.folderName == installedURL.lastPathComponent }) ?? loadCustomPet(at: installedURL) else {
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
        SpriteSheetCache.shared.invalidate(pathPrefix: canonical.path)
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
    private var previewCacheOrder: [String] = []
    private var previewCacheLimit: Int = 64
    private var activePetPathForCells: String?
    private var evictTask: Task<Void, Never>?

    nonisolated static func decodeExactCGImage(at url: URL) -> CGImage? {
        SpriteCatalog.inspectAndDecodeImage(at: url, decode: true, shouldCache: true)?.image
    }

    func updatePreviewCacheLimit(catalogCount: Int) {
        previewCacheLimit = max(64, catalogCount * 5)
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
        let initialRow = max(0, min(pet.version.rows - 1, row))
        let initialCol = max(0, min(PetSpriteVersion.columns - 1, col))
        let initialKey = "\(pet.spritesheetFilePath)#\(initialRow):\(initialCol)"
        if let cached = cellCache[initialKey] { return cached }

        guard let full = sheetImage(at: pet.spritesheetFilePath) else { return nil }
        let actualMaxRow = min(pet.version.rows, full.height / PetSpriteVersion.cellHeight) - 1
        let actualMaxCol = min(PetSpriteVersion.columns, full.width / PetSpriteVersion.cellWidth) - 1
        guard actualMaxRow >= 0, actualMaxCol >= 0 else { return nil }

        let clampedRow = max(0, min(actualMaxRow, row))
        let clampedCol = max(0, min(actualMaxCol, col))
        let key = "\(pet.spritesheetFilePath)#\(clampedRow):\(clampedCol)"
        if let cached = cellCache[key] { return cached }

        let rect = CGRect(
            x: clampedCol * PetSpriteVersion.cellWidth,
            y: clampedRow * PetSpriteVersion.cellHeight,
            width: PetSpriteVersion.cellWidth,
            height: PetSpriteVersion.cellHeight
        )
        guard let cropped = full.cropping(to: rect) else { return nil }
        // Never return or cache uncopied sub-image (would pin the entire 21MB full sheet in RAM!)
        guard let standalone = Self.makeStandaloneCopy(of: cropped) else { return nil }
        let activePrefix = "\(pet.spritesheetFilePath)#"
        if activePetPathForCells != pet.spritesheetFilePath {
            cellCache = cellCache.filter { $0.key.hasPrefix(activePrefix) }
            activePetPathForCells = pet.spritesheetFilePath
        } else if cellCache.count > 128 {
            cellCache.removeAll(keepingCapacity: true)
        }
        cellCache[key] = standalone

        // Batch-slice sibling cells in this row while the 21MB sheet is already decoded in memory!
        let maxSibCols = min(actualMaxCol + 1, (clampedRow == 9 || clampedRow == 10) ? PetSpriteVersion.columns : 6)
        for sibCol in 0..<maxSibCols where sibCol != clampedCol {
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

    private func storePreviewCell(_ image: CGImage, forKey key: String) {
        if previewCellCache[key] == nil {
            previewCacheOrder.append(key)
        }
        previewCellCache[key] = image
        while previewCellCache.count > previewCacheLimit, !previewCacheOrder.isEmpty {
            let oldest = previewCacheOrder.removeFirst()
            if oldest != key {
                previewCellCache.removeValue(forKey: oldest)
            }
        }
    }

    /// Separate small gallery preview cache so SettingsView never evicts the active desktop pet's cells!
    func previewCellImage(for pet: PetDescriptor, row: Int, col: Int) -> CGImage? {
        let initialRow = max(0, min(pet.version.rows - 1, row))
        let initialCol = max(0, min(PetSpriteVersion.columns - 1, col))
        let initialKey = "\(pet.spritesheetFilePath)#\(initialRow):\(initialCol)"
        if let cached = previewCellCache[initialKey] { return cached }
        if let activeCached = cellCache[initialKey] {
            storePreviewCell(activeCached, forKey: initialKey)
            return activeCached
        }
        guard let full = sheetImage(at: pet.spritesheetFilePath) else { return nil }
        let actualMaxRow = min(pet.version.rows, full.height / PetSpriteVersion.cellHeight) - 1
        let actualMaxCol = min(PetSpriteVersion.columns, full.width / PetSpriteVersion.cellWidth) - 1
        guard actualMaxRow >= 0, actualMaxCol >= 0 else { return nil }

        let clampedRow = max(0, min(actualMaxRow, row))
        let clampedCol = max(0, min(actualMaxCol, col))
        let key = "\(pet.spritesheetFilePath)#\(clampedRow):\(clampedCol)"
        if let cached = previewCellCache[key] { return cached }

        let rect = CGRect(
            x: clampedCol * PetSpriteVersion.cellWidth,
            y: clampedRow * PetSpriteVersion.cellHeight,
            width: PetSpriteVersion.cellWidth,
            height: PetSpriteVersion.cellHeight
        )
        guard let cropped = full.cropping(to: rect),
              let standalone = Self.makeStandaloneCopy(of: cropped) else { return nil }
        storePreviewCell(standalone, forKey: key)
        return standalone
    }

    func clearPreviewCache() {
        previewCellCache.removeAll(keepingCapacity: false)
        previewCacheOrder.removeAll(keepingCapacity: false)
        evictFullSheetsNow()
    }

    func evictFullSheetsNow() {
        evictTask?.cancel()
        evictTask = nil
        activeSheetPath = nil
        activeSheetImage = nil
    }

    func invalidate(path: String) {
        invalidate(pathPrefix: path)
    }

    func invalidate(pathPrefix: String) {
        let dirPrefix = pathPrefix.hasSuffix("/") ? pathPrefix : pathPrefix + "/"
        if let active = activeSheetPath, active == pathPrefix || active.hasPrefix(dirPrefix) {
            evictFullSheetsNow()
        }
        if let activeCells = activePetPathForCells, activeCells == pathPrefix || activeCells.hasPrefix(dirPrefix) {
            activePetPathForCells = nil
        }
        cellCache = cellCache.filter { !$0.key.hasPrefix(pathPrefix + "#") && !$0.key.hasPrefix(dirPrefix) }
        previewCellCache = previewCellCache.filter { !$0.key.hasPrefix(pathPrefix + "#") && !$0.key.hasPrefix(dirPrefix) }
        previewCacheOrder.removeAll { $0.hasPrefix(pathPrefix + "#") || $0.hasPrefix(dirPrefix) }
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
