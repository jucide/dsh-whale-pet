import AppKit
import SwiftUI
import Darwin

// MARK: - Race-Free POSIX Single-Instance File Lock (with Reload Handoff)

private final class SingleInstanceLock {
    private var fd: Int32 = -1

    init?(lockFileName: String, authoritative: Bool, shouldTakeOver: () -> Bool = { true }) {
        let dir = PetSettings.settingsDirectory
        let fm = FileManager.default
        try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        _ = chmod(dir.path, 0o700)
        let lockPath = dir.appendingPathComponent(lockFileName).path
        let opened = Darwin.open(lockPath, O_CREAT | O_RDWR | O_NOFOLLOW, 0o600)
        guard opened >= 0 else { return nil }
        _ = fcntl(opened, F_SETFD, FD_CLOEXEC)

        var acquired = (flock(opened, LOCK_EX | LOCK_NB) == 0)
        if !acquired {
            // Ride out an in-flight plugin reload teardown (up to ~1s)
            for _ in 0..<20 {
                usleep(50_000)
                if flock(opened, LOCK_EX | LOCK_NB) == 0 {
                    acquired = true
                    break
                }
            }
        }

        if !acquired && authoritative {
            // Authoritative host launch replaces stale/orphaned WhalePet holding old token/ports
            if let holderPid = Self.readPid(from: opened),
               holderPid > 1,
               holderPid != getpid(),
               Self.isWhalePetProcess(pid: holderPid) {
                guard shouldTakeOver() else {
                    Darwin.close(opened)
                    return nil
                }
                _ = Darwin.kill(holderPid, SIGTERM)
                for _ in 0..<20 {
                    usleep(50_000)
                    if flock(opened, LOCK_EX | LOCK_NB) == 0 {
                        acquired = true
                        break
                    }
                }
            }
        }

        guard acquired else {
            Darwin.close(opened)
            return nil
        }

        Self.writeCurrentPid(to: opened)
        self.fd = opened
    }

    private static func readPid(from fd: Int32) -> pid_t? {
        guard lseek(fd, 0, SEEK_SET) == 0 else { return nil }
        var buf = [UInt8](repeating: 0, count: 64)
        let n = Darwin.read(fd, &buf, buf.count)
        guard n > 0 else { return nil }
        let str = String(decoding: buf.prefix(n), as: UTF8.self)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        guard let v = Int32(str), v > 1 else { return nil }
        return pid_t(v)
    }

    private static func writeCurrentPid(to fd: Int32) {
        _ = ftruncate(fd, 0)
        _ = lseek(fd, 0, SEEK_SET)
        let payload = "\(getpid())\n"
        payload.withCString { cstr in
            _ = Darwin.write(fd, cstr, strlen(cstr))
        }
    }

    private static func isWhalePetProcess(pid: pid_t) -> Bool {
        if let app = NSRunningApplication(processIdentifier: pid),
           app.bundleIdentifier == "com.deepseek.dsh.whalepet" {
            return true
        }
        var pathBuf = [UInt8](repeating: 0, count: Int(MAXPATHLEN) * 4)
        let ret = proc_pidpath(pid, &pathBuf, UInt32(pathBuf.count))
        guard ret > 0 else { return false }
        let path = String(decoding: pathBuf.prefix(Int(ret)), as: UTF8.self)
        return path.hasSuffix("/WhalePet") || path.contains("WhalePet.app/Contents/MacOS/WhalePet")
    }

    func release() {
        if fd >= 0 {
            _ = flock(fd, LOCK_UN)
            Darwin.close(fd)
            fd = -1
        }
    }

    deinit {
        release()
    }
}

@main
@MainActor
final class WhalePetApp: NSObject, NSApplicationDelegate {
    private let initialParentPid: pid_t = getppid()
    private var statusItem: NSStatusItem?
    private var catalog: SpriteCatalog?
    private var bridge: DshBridge?
    private var controller: PetOverlayController?
    private var parentExitSource: DispatchSourceProcess?
    private var sigtermSource: DispatchSourceSignal?
    private var watchedParentPid: pid_t = 0
    private var instanceLock: SingleInstanceLock?

    static func main() {
        let app = NSApplication.shared
        let delegate = WhalePetApp()
        app.delegate = delegate
        app.setActivationPolicy(.accessory) // Menu bar + floating Whale-Girl, zero Dock clutter
        withExtendedLifetime(delegate) {
            app.run()
        }
    }

    private func parseUInt16Arg(_ flag: String, default fallback: UInt16) -> UInt16 {
        let args = CommandLine.arguments
        if let idx = args.firstIndex(of: flag), idx + 1 < args.count, let v = UInt16(args[idx + 1]), v > 0 {
            return v
        }
        return fallback
    }

    private func parsePidArg(_ flag: String) -> pid_t {
        let args = CommandLine.arguments
        if let idx = args.firstIndex(of: flag), idx + 1 < args.count, let v = Int32(args[idx + 1]), v > 1 {
            return pid_t(v)
        }
        return 0
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        // Read & immediately scrub bridge secret before spawning any child process (e.g. screencapture)
        let rawAuthToken = ProcessInfo.processInfo.environment["DSH_WHALE_PET_TOKEN"] ?? ""
        _ = unsetenv("DSH_WHALE_PET_TOKEN")

        let bridgePort = parseUInt16Arg("--bridge-port", default: 47829)
        let pushPort = parseUInt16Arg("--push-port", default: 47830)
        watchedParentPid = parsePidArg("--parent-pid")

        // Arm parent watchdog BEFORE acquiring instance lock so a dead-on-arrival launch never kills a live WhalePet
        guard startParentHostWatchdogIfNeeded() else {
            NSApp.terminate(nil)
            return
        }

        let authoritative = !rawAuthToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || watchedParentPid > 1
        let parentPid = watchedParentPid
        let initialPPid = initialParentPid

        // Race-free atomic lock deduplication with clean plugin-reload handoff
        guard let lock = SingleInstanceLock(
            lockFileName: "whale.lock",
            authoritative: authoritative,
            shouldTakeOver: { WhalePetApp.isParentAlive(pid: parentPid, initialParentPid: initialPPid) }
        ) else {
            NSApp.terminate(nil)
            return
        }
        self.instanceLock = lock

        installSigtermHandler()
        setupMainMenu()

        let catalog = SpriteCatalog()
        let bridge = DshBridge(bridgePort: bridgePort, pushPort: pushPort, authToken: rawAuthToken)
        bridge.onShutdownRequested = {
            NSApp.terminate(nil)
        }
        let controller = PetOverlayController(catalog: catalog, bridge: bridge)

        self.catalog = catalog
        self.bridge = bridge
        self.controller = controller

        setupMenuBar()
        controller.start()
    }

    func applicationWillTerminate(_ notification: Notification) {
        sigtermSource?.cancel()
        sigtermSource = nil
        parentExitSource?.cancel()
        parentExitSource = nil
        controller?.shutdown()
        bridge?.shutdown()
        instanceLock?.release()
    }

    /// Handle SIGTERM cleanly so Cordis host teardown runs applicationWillTerminate & flushes settings/cache.
    private func installSigtermHandler() {
        signal(SIGTERM, SIG_IGN)
        let source = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
        source.setEventHandler {
            NSApp.terminate(nil)
        }
        source.resume()
        sigtermSource = source
    }

    /// Standard Edit & Window key equivalents (Cmd+C/V/X/A/Z in Quick Chat, Cmd+W in Settings)
    /// without showing a menu bar under `.accessory` activation policy.
    private func setupMainMenu() {
        let mainMenu = NSMenu()

        let appMenuItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(withTitle: "退出小鲸娘", action: #selector(menuQuit), keyEquivalent: "q")
        appMenuItem.submenu = appMenu
        mainMenu.addItem(appMenuItem)

        let editMenuItem = NSMenuItem()
        let editMenu = NSMenu(title: "编辑")
        editMenu.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        let redoItem = NSMenuItem(title: "重做", action: Selector(("redo:")), keyEquivalent: "Z")
        redoItem.keyEquivalentModifierMask = [.command, .shift]
        editMenu.addItem(redoItem)
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenuItem.submenu = editMenu
        mainMenu.addItem(editMenuItem)

        let windowMenuItem = NSMenuItem()
        let windowMenu = NSMenu(title: "窗口")
        windowMenu.addItem(withTitle: "关闭窗口", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        windowMenuItem.submenu = windowMenu
        mainMenu.addItem(windowMenuItem)

        NSApp.mainMenu = mainMenu
    }

    private nonisolated static func isParentAlive(pid: pid_t, initialParentPid: pid_t) -> Bool {
        guard pid > 1 else { return true }
        if Darwin.kill(pid, 0) != 0 {
            // Both ESRCH (gone) and EPERM (PID recycled by another UID) mean our parent is dead
            return false
        }
        if initialParentPid == pid && getppid() != pid {
            return false
        }
        var info = proc_bsdinfo()
        let sz = Int32(MemoryLayout<proc_bsdinfo>.stride)
        let ret = proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, sz)
        if ret == sz {
            if info.pbi_status == UInt32(SZOMB) {
                return false
            }
        } else if ret <= 0 && errno == ESRCH {
            return false
        }
        return true
    }

    private func isWatchedParentAlive() -> Bool {
        Self.isParentAlive(pid: watchedParentPid, initialParentPid: initialParentPid)
    }

    /// Exit automatically if the parent DeepSeek Harness host process exits using kernel kqueue
    /// (ZERO polling timers / 0 wakeups/hour, race-free arm-before-verify against TOCTOU/zombies/PID-reuse).
    private func startParentHostWatchdogIfNeeded() -> Bool {
        guard watchedParentPid > 1 else { return true }
        let pid = watchedParentPid

        // 1. Arm kqueue NOTE_EXIT BEFORE checking liveness so an exit in between cannot be missed
        let source = DispatchSource.makeProcessSource(identifier: pid, eventMask: .exit, queue: .main)
        source.setEventHandler { [weak self] in
            Task { @MainActor in
                self?.parentExitSource?.cancel()
                self?.parentExitSource = nil
                self?.controller?.hideOverlay()
                NSApp.terminate(nil)
            }
        }
        source.resume()
        parentExitSource = source

        // 2. Verify parent is still alive, accessible, non-zombie, and not reparented away from us
        if !isWatchedParentAlive() {
            parentExitSource?.cancel()
            parentExitSource = nil
            return false
        }
        return true
    }

    private func setupMenuBar() {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if let button = item.button {
            let img = NSImage(systemSymbolName: "drop.fill", accessibilityDescription: "DeepSeek 小鲸娘")
            img?.isTemplate = true
            button.image = img
            button.toolTip = "DeepSeek 小鲸娘 (dsh-whale-pet)"
        }
        let menu = NSMenu()
        menu.delegate = self
        item.menu = menu
        self.statusItem = item
    }
}

extension WhalePetApp: NSMenuDelegate {
    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        guard let controller, let catalog else { return }

        let toggleItem = NSMenuItem(
            title: controller.isOverlayVisible ? "隐藏迷你界面" : "显示迷你界面",
            action: #selector(menuToggleMini),
            keyEquivalent: ""
        )
        toggleItem.target = self
        menu.addItem(toggleItem)

        let quickChatItem = NSMenuItem(title: "快捷对话 (⌥⇧Space)", action: #selector(menuQuickChat), keyEquivalent: "")
        quickChatItem.target = self
        menu.addItem(quickChatItem)

        if controller.settings.stashedEdge != nil {
            let unstashItem = NSMenuItem(title: "从边缘召回小鲸娘", action: #selector(menuUnstash), keyEquivalent: "")
            unstashItem.target = self
            menu.addItem(unstashItem)
        }

        menu.addItem(.separator())

        let switchMenu = NSMenu()
        for pet in catalog.pets {
            let pItem = NSMenuItem(title: pet.displayName, action: #selector(menuSelectPet(_:)), keyEquivalent: "")
            pItem.target = self
            pItem.representedObject = pet.id
            pItem.state = (!controller.settings.pureMiniMode && controller.currentPet?.id == pet.id) ? .on : .off
            switchMenu.addItem(pItem)
        }
        switchMenu.addItem(.separator())
        let miniOnlyItem = NSMenuItem(title: "纯迷你模式（隐藏宠物）", action: #selector(menuTogglePureMini), keyEquivalent: "")
        miniOnlyItem.target = self
        miniOnlyItem.state = controller.settings.pureMiniMode ? .on : .off
        switchMenu.addItem(miniOnlyItem)

        let switchRoot = NSMenuItem(title: "切换小鲸娘皮肤", action: nil, keyEquivalent: "")
        switchRoot.submenu = switchMenu
        menu.addItem(switchRoot)

        let openDSH = NSMenuItem(title: "打开 DeepSeek Harness", action: #selector(menuOpenDSH), keyEquivalent: "")
        openDSH.target = self
        menu.addItem(openDSH)

        menu.addItem(.separator())

        let settingsItem = NSMenuItem(title: "设置…", action: #selector(menuOpenSettings), keyEquivalent: ",")
        settingsItem.target = self
        menu.addItem(settingsItem)

        let quitItem = NSMenuItem(title: "退出小鲸娘", action: #selector(menuQuit), keyEquivalent: "q")
        quitItem.target = self
        menu.addItem(quitItem)
    }

    @objc private func menuToggleMini() { controller?.toggleOverlayVisibility() }
    @objc private func menuQuickChat() { controller?.showOverlay(wave: false); controller?.openQuickChat() }
    @objc private func menuUnstash() { controller?.unstashFromEdge() }
    @objc private func menuOpenDSH() { bridge?.openDeepSeekHarness(conversationId: nil) }
    @objc private func menuOpenSettings() { controller?.openSettingsWindow() }
    @objc private func menuQuit() { NSApp.terminate(nil) }

    @objc private func menuSelectPet(_ sender: NSMenuItem) {
        guard let controller, let id = sender.representedObject as? String else { return }
        controller.settings.pureMiniMode = false
        controller.settings.selectedPetId = id
        controller.showOverlay(wave: true)
        controller.refreshAnimationLoop(force: true)
    }

    @objc private func menuTogglePureMini() {
        guard let controller else { return }
        controller.settings.pureMiniMode.toggle()
        controller.showOverlay(wave: false)
    }
}
