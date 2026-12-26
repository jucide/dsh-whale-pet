import AppKit
import SwiftUI
import Darwin

// MARK: - Race-Free POSIX Single-Instance File Lock

private final class SingleInstanceLock {
    private var fd: Int32 = -1

    init?(lockFileName: String) {
        let dir = PetSettings.settingsDirectory
        let fm = FileManager.default
        try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
        _ = chmod(dir.path, 0o700)
        let lockPath = dir.appendingPathComponent(lockFileName).path
        let opened = Darwin.open(lockPath, O_CREAT | O_RDWR | O_NOFOLLOW, 0o600)
        guard opened >= 0 else { return nil }
        _ = fcntl(opened, F_SETFD, FD_CLOEXEC)
        guard flock(opened, LOCK_EX | LOCK_NB) == 0 else {
            Darwin.close(opened)
            return nil
        }
        self.fd = opened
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
    private var statusItem: NSStatusItem?
    private var catalog: SpriteCatalog!
    private var bridge: DshBridge!
    private var controller: PetOverlayController!
    private var parentExitSource: DispatchSourceProcess?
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
        if let idx = args.firstIndex(of: flag), idx + 1 < args.count, let v = UInt16(args[idx + 1]) {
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
        // Race-free atomic lock deduplication (prevents two launches from killing each other)
        guard let lock = SingleInstanceLock(lockFileName: "whale.lock") else {
            NSApp.terminate(nil)
            return
        }
        self.instanceLock = lock

        let bridgePort = parseUInt16Arg("--bridge-port", default: 47829)
        let pushPort = parseUInt16Arg("--push-port", default: 47830)
        watchedParentPid = parsePidArg("--parent-pid")

        catalog = SpriteCatalog()
        bridge = DshBridge(bridgePort: bridgePort, pushPort: pushPort)
        controller = PetOverlayController(catalog: catalog, bridge: bridge)

        startParentHostWatchdogIfNeeded()
        setupMenuBar()
        controller.start()
    }

    func applicationWillTerminate(_ notification: Notification) {
        parentExitSource?.cancel()
        parentExitSource = nil
        controller?.shutdown()
        bridge?.shutdown()
        instanceLock?.release()
    }

    /// Exit automatically if the parent DeepSeek Harness host process exits using kernel kqueue
    /// (ZERO polling timers / 0 wakeups/hour vs previous 3s Timer!)
    private func startParentHostWatchdogIfNeeded() {
        guard watchedParentPid > 1 else { return }
        let pid = watchedParentPid
        if kill(pid, 0) != 0 && errno == ESRCH {
            controller.hideOverlay()
            NSApp.terminate(nil)
            return
        }
        let source = DispatchSource.makeProcessSource(identifier: pid, eventMask: .exit, queue: .main)
        source.setEventHandler { [weak self] in
            Task { @MainActor in
                self?.parentExitSource?.cancel()
                self?.parentExitSource = nil
                self?.controller.hideOverlay()
                NSApp.terminate(nil)
            }
        }
        source.resume()
        parentExitSource = source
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
            pItem.state = (!controller.settings.pureMiniMode && controller.settings.selectedPetId == pet.id) ? .on : .off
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

    @objc private func menuToggleMini() { controller.toggleOverlayVisibility() }
    @objc private func menuQuickChat() { controller.showOverlay(wave: false); controller.openQuickChat() }
    @objc private func menuUnstash() { controller.unstashFromEdge() }
    @objc private func menuOpenDSH() { bridge.openDeepSeekHarness(conversationId: nil) }
    @objc private func menuOpenSettings() { controller.openSettingsWindow() }
    @objc private func menuQuit() { NSApp.terminate(nil) }

    @objc private func menuSelectPet(_ sender: NSMenuItem) {
        guard let id = sender.representedObject as? String else { return }
        controller.settings.pureMiniMode = false
        controller.settings.selectedPetId = id
        controller.showOverlay(wave: true)
        controller.refreshAnimationLoop(force: true)
    }

    @objc private func menuTogglePureMini() {
        controller.settings.pureMiniMode.toggle()
        controller.showOverlay(wave: false)
    }
}
