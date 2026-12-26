import Foundation
import AppKit
import SwiftUI
import Carbon

// MARK: - Non-Activating Floating Overlay Panel (Above Dock, Free Top/Bottom Drag)

final class FloatingPetPanel: NSPanel {
    var allowKeyFocus: Bool = false
    var onEscapeKey: (() -> Void)?

    override var canBecomeKey: Bool { allowKeyFocus }
    override var canBecomeMain: Bool { false }

    override func constrainFrameRect(_ frameRect: NSRect, to screen: NSScreen?) -> NSRect {
        return frameRect
    }

    override func cancelOperation(_ sender: Any?) {
        onEscapeKey?()
    }

    override func keyDown(with event: NSEvent) {
        if event.keyCode == 53 {
            onEscapeKey?()
            return
        }
        super.keyDown(with: event)
    }

    init(contentRect: NSRect) {
        super.init(
            contentRect: contentRect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        isFloatingPanel = true
        // Above normal windows & macOS Dock (level 20), below macOS Menu Bar (level 24)
        level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.dockWindow)) + 1)
        collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        isOpaque = false
        backgroundColor = .clear
        hasShadow = false
        hidesOnDeactivate = false
        isMovableByWindowBackground = false
        acceptsMouseMovedEvents = false
        ignoresMouseEvents = false
    }
}

// MARK: - Global Option+Shift+Space Hotkey Manager (zero conflict with common ⌥ Space launchers)

@MainActor
final class GlobalHotkeyManager {
    private static let hotkeySignature: OSType = 0x44534857 // 'DSHW'
    private static let hotkeyId: UInt32 = 1

    nonisolated(unsafe) private var hotKeyRef: EventHotKeyRef?
    nonisolated(unsafe) private var eventHandlerRef: EventHandlerRef?
    private var callback: (() -> Void)?

    deinit {
        if let hotKeyRef {
            UnregisterEventHotKey(hotKeyRef)
        }
        if let eventHandlerRef {
            RemoveEventHandler(eventHandlerRef)
        }
    }

    func registerOptionShiftSpace(handler: @escaping () -> Void) {
        unregister()
        self.callback = handler

        var eventSpec = EventTypeSpec(
            eventClass: OSType(kEventClassKeyboard),
            eventKind: UInt32(kEventHotKeyPressed)
        )

        let selfPtr = Unmanaged.passUnretained(self).toOpaque()
        let installStatus = InstallEventHandler(
            GetApplicationEventTarget(),
            { _, event, userData -> OSStatus in
                guard let userData, let event else { return OSStatus(eventNotHandledErr) }
                var incomingID = EventHotKeyID()
                let paramStatus = GetEventParameter(
                    event,
                    EventParamName(kEventParamDirectObject),
                    EventParamType(typeEventHotKeyID),
                    nil,
                    MemoryLayout<EventHotKeyID>.size,
                    nil,
                    &incomingID
                )
                guard paramStatus == noErr,
                      incomingID.signature == GlobalHotkeyManager.hotkeySignature,
                      incomingID.id == GlobalHotkeyManager.hotkeyId else {
                    return OSStatus(eventNotHandledErr)
                }
                let mgr = Unmanaged<GlobalHotkeyManager>.fromOpaque(userData).takeUnretainedValue()
                Task { @MainActor in
                    mgr.callback?()
                }
                return noErr
            },
            1,
            &eventSpec,
            selfPtr,
            &eventHandlerRef
        )
        guard installStatus == noErr else {
            unregister()
            return
        }

        let hotKeyID = EventHotKeyID(signature: Self.hotkeySignature, id: Self.hotkeyId)
        let regStatus = RegisterEventHotKey(
            UInt32(kVK_Space),
            UInt32(optionKey | shiftKey),
            hotKeyID,
            GetApplicationEventTarget(),
            0,
            &hotKeyRef
        )
        if regStatus != noErr {
            unregister()
        }
    }

    func unregister() {
        if let hotKeyRef {
            UnregisterEventHotKey(hotKeyRef)
            self.hotKeyRef = nil
        }
        if let eventHandlerRef {
            RemoveEventHandler(eventHandlerRef)
            self.eventHandlerRef = nil
        }
        callback = nil
    }
}

// MARK: - Zero-SwiftUI-Rebuild Direct CALayer Sprite Presenter

@MainActor
final class SpriteFramePresenter {
    private(set) var currentImage: CGImage?
    private(set) var isFloating: Bool = false
    private weak var targetLayer: CALayer?

    func attach(layer: CALayer) {
        let changed = (targetLayer !== layer)
        targetLayer = layer
        if changed || layer.contents == nil {
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            layer.contents = currentImage
            CATransaction.commit()
        }
        applyFloatAnimation(to: layer, active: isFloating)
    }

    func update(image: CGImage?) {
        if currentImage === image { return }
        currentImage = image
        guard let layer = targetLayer else { return }
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        layer.contents = image
        CATransaction.commit()
    }

    func setFloating(_ active: Bool) {
        guard isFloating != active else { return }
        isFloating = active
        guard let layer = targetLayer else { return }
        applyFloatAnimation(to: layer, active: active)
    }

    private func applyFloatAnimation(to layer: CALayer, active: Bool) {
        let hasAnim = (layer.animation(forKey: "gentleFloat") != nil)
        if active && !hasAnim {
            let anim = CABasicAnimation(keyPath: "transform.translation.y")
            anim.fromValue = -3.0
            anim.toValue = 3.0
            anim.duration = 2.1
            anim.autoreverses = true
            anim.repeatCount = .infinity
            anim.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            // 6pt over 2.1s is ~5.7 Retina px/s; 10fps is 1px-smooth and cuts WindowServer GPU wakes in half vs 20fps!
            anim.preferredFrameRateRange = CAFrameRateRange(minimum: 8, maximum: 12, preferred: 10)
            anim.isRemovedOnCompletion = false
            layer.add(anim, forKey: "gentleFloat")
        } else if !active && hasAnim {
            layer.removeAnimation(forKey: "gentleFloat")
        }
    }
}

// MARK: - Main Overlay State & Window Controller

@MainActor
final class PetOverlayController: ObservableObject {
    let catalog: SpriteCatalog
    let bridge: DshBridge
    let spritePresenter = SpriteFramePresenter()

    @Published var settings: PetSettings {
        didSet {
            if !suppressSettingsSave {
                scheduleDebouncedSettingsSave()
            }
            if settings.pureMiniMode && settings.stashedEdge != nil {
                settings.stashedEdge = nil
            }
            if (oldValue.mascotWidthPx != settings.mascotWidthPx || oldValue.pureMiniMode != settings.pureMiniMode) && settings.stashedEdge == nil {
                clampPanelToVisibleScreen()
            }
            if !settings.autoHidePillWhenFar && isPointerNearPet {
                isPointerNearPet = false
            }
            if (!settings.gazeTrackingEnabled || settings.stashedEdge != nil) && currentGazeCell != nil {
                currentGazeCell = nil
            }
            if oldValue.visibilityMode != settings.visibilityMode || oldValue.pureMiniMode != settings.pureMiniMode {
                reconcileVisibility()
            } else if oldValue.selectedPetId != settings.selectedPetId
                || oldValue.gentleFloatEnabled != settings.gentleFloatEnabled
                || oldValue.stashedEdge != settings.stashedEdge
                || oldValue.gazeTrackingEnabled != settings.gazeTrackingEnabled
                || oldValue.hoverJumpEnabled != settings.hoverJumpEnabled {
                refreshAnimationLoop(force: false)
            }
        }
    }

    var activeOverrideState: PetAnimationState? = nil
    var isHoveringPet: Bool = false
    @Published var isDragging: Bool = false
    @Published var isPointerNearPet: Bool = false
    @Published var isFileDropTargeted: Bool = false

    private var directionalDragHeading: Int? = nil
    private var lastHeadingSwitchTime: TimeInterval = 0
    private var lastTrackedMouseScreen: CGPoint = CGPoint(x: -1, y: -1)
    private var lastMouseMovedTime: TimeInterval = 0
    private var mouseBurstTimer: Timer?
    private var celebrationLimitTimer: Timer?
    private var celebrationExpired: Bool = false
    private var lastCelebrationState: PetAnimationState? = nil

    @Published var isContextMenuOpen: Bool = false {
        didSet {
            if oldValue != isContextMenuOpen {
                syncOutsideClickMonitors()
            }
        }
    }
    @Published var isQuickChatOpen: Bool = false {
        didSet {
            if oldValue != isQuickChatOpen {
                syncOutsideClickMonitors()
            }
        }
    }
    @Published var isActivityStackOpen: Bool = false
    @Published var expandsUpward: Bool = true
    @Published var quickChatDraft: String = ""
    @Published var quickChatAttachments: [QuickChatAttachment] = []
    @Published var quickChatSending: Bool = false
    @Published var quickChatError: String? = nil
    @Published var isOverlayVisible: Bool = true
    @Published private(set) var isLowPowerMode: Bool = ProcessInfo.processInfo.isLowPowerModeEnabled

    var interactiveRects: [String: CGRect] = [:]

    private var panel: FloatingPetPanel?
    private var settingsWindow: NSWindow?
    private var settingsCloseObserver: NSObjectProtocol?
    private let hotkeyManager = GlobalHotkeyManager()

    private var frameTimer: Timer?
    private var momentumTimer: Timer?
    private var overrideResetTimer: Timer?
    private var settingsSaveWorkItem: DispatchWorkItem?
    private var globalClickMonitor: Any?
    private var globalMoveMonitor: Any?
    private var localMoveMonitor: Any?
    private var localClickMonitor: Any?
    private var screenChangeObserver: NSObjectProtocol?
    private var occlusionObserver: NSObjectProtocol?
    private var powerStateObserver: NSObjectProtocol?
    private var sleepObservers: [NSObjectProtocol] = []
    private var lockObservers: [NSObjectProtocol] = []
    private var isScreenAsleep: Bool = false
    private var isScreenLocked: Bool = false
    private var isPanelOccluded: Bool = false

    private var isPowerPaused: Bool {
        isScreenAsleep || isScreenLocked || isPanelOccluded
    }

    private var frameSequence: [SpriteFrameSpec] = []
    private var frameIndex: Int = 0
    private var currentLoopKey: String = ""
    private var currentGazeCell: (row: Int, col: Int)? = nil

    private var dragStartMouseScreen: CGPoint = .zero
    private var dragStartPanelOrigin: CGPoint = .zero
    private var dragSamples: [(t: TimeInterval, pt: CGPoint)] = []
    private var momentumVX: CGFloat = 0
    private var momentumVY: CGFloat = 0
    private var momentumStartTime: TimeInterval = 0
    private var lastMomentumTickTime: TimeInterval = 0
    private var didMoveDuringDrag: Bool = false
    private var suppressSettingsSave: Bool = false
    private var isCapturingAppshot: Bool = false
    private var isPickingAttachmentFile: Bool = false

    static let canvasWidth: CGFloat = 400
    static let canvasHeight: CGFloat = 580

    var currentPet: PetDescriptor? {
        catalog.descriptor(for: settings.selectedPetId)
    }

    init(catalog: SpriteCatalog, bridge: DshBridge) {
        self.catalog = catalog
        self.bridge = bridge
        self.settings = PetSettings.load()
        wireCallbacks()
    }

    private func wireCallbacks() {
        bridge.onStatusEscalation = { [weak self] status, _ in
            guard let self else { return }
            if self.settings.stashedEdge != nil && (status == .waiting || status == .failed) {
                self.unstashFromEdge()
            }
            if self.settings.visibilityMode == .onDemand && !self.isOverlayVisible {
                self.showOverlay(wave: false)
            }
            self.playSound(for: status)
            if status == .review || status == .failed {
                self.resetCelebrationWindow(for: status == .review ? .review : .failed)
            }
            if status == .review || status == .waiting {
                self.isActivityStackOpen = true
            }
            self.refreshAnimationLoop(force: false)
        }

        bridge.onPendingApprovalArrived = { [weak self] _ in
            guard let self else { return }
            if self.settings.stashedEdge != nil {
                self.unstashFromEdge()
            }
            if !self.isOverlayVisible {
                self.showOverlay(wave: false)
            }
            self.playSound(for: .waiting)
            withAnimation(.spring(response: 0.28, dampingFraction: 0.82)) {
                self.isActivityStackOpen = true
            }
            self.refreshAnimationLoop(force: true)
        }

        bridge.onNewSessionWave = { [weak self] in
            self?.triggerTransientAnimation(.waving, duration: 1.6)
        }
    }

    func start() {
        createOverlayPanel()
        hotkeyManager.registerOptionShiftSpace { [weak self] in
            self?.handleGlobalHotkey()
        }
        startMouseTrackingAndGlobalMonitors()
        observeScreenChanges()
        observeDisplaySleep()

        if settings.showWelcomeOnFirstRun && !settings.hasSeenWelcome {
            let name = currentPet?.displayName ?? "深海小鲸娘"
            bridge.injectWelcomeCard(petName: name)
            settings.hasSeenWelcome = true
            isActivityStackOpen = true
            triggerTransientAnimation(.waving, duration: 2.0)
        } else {
            triggerTransientAnimation(.waving, duration: 1.4)
        }

        reconcileVisibility()
        refreshAnimationLoop(force: true)
    }

    private func createOverlayPanel() {
        let screen = NSScreen.main ?? NSScreen.screens.first
        let workArea = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let origin = restoredPanelOrigin(for: screen, workArea: workArea)

        let rect = NSRect(x: origin.x, y: origin.y, width: Self.canvasWidth, height: Self.canvasHeight)
        let panel = FloatingPetPanel(contentRect: rect)
        panel.onEscapeKey = { [weak self] in
            Task { @MainActor in self?.handleEscapePressed() }
        }

        let hosting = NSHostingView(rootView: OverlayRootView(controller: self))
        hosting.frame = NSRect(origin: .zero, size: rect.size)
        hosting.autoresizingMask = [.width, .height]
        panel.contentView = hosting

        self.panel = panel
        if let edge = settings.stashedEdge, !settings.pureMiniMode {
            snapStashedEdgeToCurrentScreen(edge)
        } else {
            if settings.pureMiniMode && settings.stashedEdge != nil {
                settings.stashedEdge = nil
            }
            clampPanelToVisibleScreen()
        }
        panel.orderFrontRegardless()

        occlusionObserver = NotificationCenter.default.addObserver(
            forName: NSWindow.didChangeOcclusionStateNotification,
            object: panel,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                guard let self, let p = self.panel, self.isOverlayVisible else { return }
                let occluded = !p.occlusionState.contains(.visible)
                if self.isPanelOccluded != occluded {
                    self.isPanelOccluded = occluded
                    self.applyPowerPauseState()
                }
            }
        }
    }

    func shutdown() {
        cancelActiveDragIfNeeded()
        flushPendingSettingsSave()
        hotkeyManager.unregister()
        frameTimer?.invalidate(); frameTimer = nil
        momentumTimer?.invalidate(); momentumTimer = nil
        overrideResetTimer?.invalidate(); overrideResetTimer = nil
        celebrationLimitTimer?.invalidate(); celebrationLimitTimer = nil
        detachMouseMonitors()
        if let obs = screenChangeObserver { NotificationCenter.default.removeObserver(obs); screenChangeObserver = nil }
        if let obs = occlusionObserver { NotificationCenter.default.removeObserver(obs); occlusionObserver = nil }
        if let obs = powerStateObserver { NotificationCenter.default.removeObserver(obs); powerStateObserver = nil }
        if let obs = settingsCloseObserver { NotificationCenter.default.removeObserver(obs); settingsCloseObserver = nil }
        let wsnc = NSWorkspace.shared.notificationCenter
        for obs in sleepObservers { wsnc.removeObserver(obs) }
        sleepObservers.removeAll()
        let dnc = DistributedNotificationCenter.default()
        for obs in lockObservers { dnc.removeObserver(obs) }
        lockObservers.removeAll()
    }

    private func scheduleDebouncedSettingsSave() {
        settingsSaveWorkItem?.cancel()
        let item = DispatchWorkItem { [weak self] in
            MainActor.assumeIsolated {
                self?.settingsSaveWorkItem = nil
                self?.settings.save()
            }
        }
        settingsSaveWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25, execute: item)
    }

    func flushPendingSettingsSave() {
        if let item = settingsSaveWorkItem {
            item.cancel()
            settingsSaveWorkItem = nil
            settings.save()
        }
    }

    private func observeScreenChanges() {
        screenChangeObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didChangeScreenParametersNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                if let edge = self.settings.stashedEdge {
                    self.snapStashedEdgeToCurrentScreen(edge)
                } else {
                    self.clampPanelToVisibleScreen()
                }
            }
        }
    }

    private func observeDisplaySleep() {
        let nc = NSWorkspace.shared.notificationCenter
        let onSleep: @Sendable (Notification) -> Void = { [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                self.isScreenAsleep = true
                self.applyPowerPauseState()
            }
        }
        let onWake: @Sendable (Notification) -> Void = { [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                self.isScreenAsleep = false
                self.applyPowerPauseState()
            }
        }
        let onSessionResign: @Sendable (Notification) -> Void = { [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                self.isScreenLocked = true
                self.applyPowerPauseState()
            }
        }
        let onSessionActive: @Sendable (Notification) -> Void = { [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                self.isScreenLocked = false
                self.applyPowerPauseState()
            }
        }
        sleepObservers.append(nc.addObserver(forName: NSWorkspace.screensDidSleepNotification, object: nil, queue: .main, using: onSleep))
        sleepObservers.append(nc.addObserver(forName: NSWorkspace.willSleepNotification, object: nil, queue: .main, using: onSleep))
        sleepObservers.append(nc.addObserver(forName: NSWorkspace.screensDidWakeNotification, object: nil, queue: .main, using: onWake))
        sleepObservers.append(nc.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main, using: onWake))
        sleepObservers.append(nc.addObserver(forName: NSWorkspace.sessionDidResignActiveNotification, object: nil, queue: .main, using: onSessionResign))
        sleepObservers.append(nc.addObserver(forName: NSWorkspace.sessionDidBecomeActiveNotification, object: nil, queue: .main, using: onSessionActive))

        let dnc = DistributedNotificationCenter.default()
        lockObservers.append(dnc.addObserver(forName: Notification.Name("com.apple.screenIsLocked"), object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                self.isScreenLocked = true
                self.applyPowerPauseState()
            }
        })
        lockObservers.append(dnc.addObserver(forName: Notification.Name("com.apple.screenIsUnlocked"), object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                self.isScreenLocked = false
                self.applyPowerPauseState()
            }
        })

        powerStateObserver = NotificationCenter.default.addObserver(
            forName: Notification.Name.NSProcessInfoPowerStateDidChange,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                self.isLowPowerMode = ProcessInfo.processInfo.isLowPowerModeEnabled
                self.applyPowerPauseState()
            }
        }
        bridge.setPowerState(paused: isScreenAsleep || isScreenLocked, lowPowerMode: isLowPowerMode)
    }

    private func cancelActiveDragIfNeeded() {
        let wasDragging = isDragging
        isDragging = false
        didMoveDuringDrag = false
        directionalDragHeading = nil
        dragSamples.removeAll()
        if wasDragging {
            panel?.ignoresMouseEvents = true
            if let wake = NSEvent.otherEvent(
                with: .applicationDefined,
                location: .zero,
                modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: panel?.windowNumber ?? 0,
                context: nil,
                subtype: 0,
                data1: 0,
                data2: 0
            ) {
                NSApp.postEvent(wake, atStart: true)
            }
        }
    }

    private func applyPowerPauseState() {
        // Drive background DshBridge ONLY from sleep/lock or explicit hidden mode (enables App Nap when hidden!)
        let bridgePaused = isScreenAsleep || isScreenLocked || (settings.visibilityMode == .hidden)
        bridge.setPowerState(paused: bridgePaused, lowPowerMode: isLowPowerMode)

        let uiPaused = isPowerPaused
        if uiPaused {
            cancelActiveDragIfNeeded()
            isHoveringPet = false
            frameTimer?.invalidate()
            frameTimer = nil
            momentumTimer?.invalidate()
            momentumTimer = nil
            spritePresenter.setFloating(false)
            panel?.ignoresMouseEvents = true
            detachMouseMonitors()
        } else if isOverlayVisible {
            startMouseTrackingAndGlobalMonitors()
            refreshAnimationLoop(force: true)
            refreshMouseHitTestNow()
        }
    }

    func handleEscapePressed() {
        if isContextMenuOpen {
            isContextMenuOpen = false
        } else if isQuickChatOpen {
            closeQuickChat()
        } else if isActivityStackOpen {
            isActivityStackOpen = false
        }
    }

    func showOverlay(wave: Bool = true) {
        if settings.visibilityMode == .hidden {
            settings.visibilityMode = .always
        }
        isOverlayVisible = true
        isPanelOccluded = false
        panel?.orderFrontRegardless()
        applyPowerPauseState()
        if wave {
            triggerTransientAnimation(.waving, duration: 1.3)
        } else {
            refreshAnimationLoop(force: true)
        }
    }

    func hideOverlay(persistHiddenMode: Bool = false) {
        if persistHiddenMode && settings.visibilityMode == .always {
            settings.visibilityMode = .hidden
        }
        cancelActiveDragIfNeeded()
        isHoveringPet = false
        isContextMenuOpen = false
        isQuickChatOpen = false
        isActivityStackOpen = false
        isOverlayVisible = false
        frameTimer?.invalidate()
        frameTimer = nil
        momentumTimer?.invalidate()
        momentumTimer = nil
        overrideResetTimer?.invalidate()
        overrideResetTimer = nil
        celebrationLimitTimer?.invalidate()
        celebrationLimitTimer = nil
        activeOverrideState = nil
        spritePresenter.setFloating(false)
        detachMouseMonitors()
        panel?.allowKeyFocus = false
        panel?.ignoresMouseEvents = true
        panel?.orderOut(nil)
        applyPowerPauseState()
    }

    func toggleOverlayVisibility() {
        if isOverlayVisible { hideOverlay(persistHiddenMode: true) } else { showOverlay(wave: true) }
    }

    func handleGlobalHotkey() {
        if !isOverlayVisible {
            showOverlay(wave: true)
            openQuickChat()
            return
        }
        if settings.stashedEdge != nil {
            unstashFromEdge()
            openQuickChat()
            return
        }
        if isQuickChatOpen {
            closeQuickChat()
            if settings.visibilityMode == .onDemand { hideOverlay() }
        } else {
            openQuickChat()
        }
    }

    func reconcileVisibility() {
        if settings.visibilityMode == .hidden {
            if isOverlayVisible { hideOverlay() }
        } else if settings.visibilityMode == .always {
            if !isOverlayVisible {
                isOverlayVisible = true
                isPanelOccluded = false
                panel?.orderFrontRegardless()
                applyPowerPauseState()
            }
        } else {
            // Switching .hidden -> .onDemand should re-enable background bridge polling
            applyPowerPauseState()
        }
        refreshAnimationLoop(force: false)
    }

    // MARK: - Quick Chat, Activity Stack, Settings Window

    func toggleQuickChat() {
        if isQuickChatOpen { closeQuickChat() } else { openQuickChat() }
    }

    func openQuickChat() {
        isContextMenuOpen = false
        if settings.stashedEdge != nil { unstashFromEdge() }
        isQuickChatOpen = true
        panel?.allowKeyFocus = true
        NSApp.activate(ignoringOtherApps: true)
        panel?.makeKeyAndOrderFront(nil)
        refreshMouseHitTestNow()
    }

    func closeQuickChat() {
        isQuickChatOpen = false
        quickChatError = nil
        panel?.allowKeyFocus = false
        panel?.resignKey()
        refreshMouseHitTestNow()
    }

    func toggleActivityStack() {
        isContextMenuOpen = false
        if settings.stashedEdge != nil { unstashFromEdge() }
        withAnimation(.spring(response: 0.28, dampingFraction: 0.82)) {
            isActivityStackOpen.toggle()
        }
    }

    func attachDroppedFileURLs(_ urls: [URL]) {
        guard !urls.isEmpty else { return }
        for url in urls {
            let isImg = ["png", "jpg", "jpeg", "webp", "gif", "heic"].contains(url.pathExtension.lowercased())
            if !quickChatAttachments.contains(where: { $0.fileURL == url }) {
                quickChatAttachments.append(QuickChatAttachment(fileURL: url, displayName: url.lastPathComponent, isImage: isImg))
            }
        }
        openQuickChat()
        triggerTransientAnimation(.jumping, duration: 0.7)
    }

    func submitQuickChat() {
        let text = quickChatDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty || !quickChatAttachments.isEmpty else { return }
        let attachments = quickChatAttachments
        Task { @MainActor in
            quickChatSending = true
            quickChatError = nil
            let result = await bridge.createQuickChat(prompt: text, attachments: attachments)
            quickChatSending = false
            switch result {
            case .success:
                quickChatDraft = ""
                quickChatAttachments = []
                closeQuickChat()
                isActivityStackOpen = true
                triggerTransientAnimation(.jumping, duration: 0.9)
            case .failure(let err):
                quickChatError = err.localizedDescription
            }
        }
    }

    func captureAppshotForQuickChat() {
        guard !isCapturingAppshot else { return }
        isCapturingAppshot = true
        Task { @MainActor in
            defer { isCapturingAppshot = false }
            if let shot = await bridge.captureAppshot() {
                quickChatAttachments.append(shot)
                openQuickChat()
            }
        }
    }

    func pickAttachmentFilesForQuickChat() {
        guard !isPickingAttachmentFile else { return }
        isPickingAttachmentFile = true
        panel?.ignoresMouseEvents = true
        let openPanel = NSOpenPanel()
        openPanel.allowsMultipleSelection = true
        openPanel.canChooseFiles = true
        openPanel.canChooseDirectories = false
        if let overlayLevel = panel?.level.rawValue {
            openPanel.level = NSWindow.Level(rawValue: overlayLevel + 1)
        }
        NSApp.activate(ignoringOtherApps: true)
        openPanel.begin { [weak self] response in
            Task { @MainActor [weak self] in
                guard let self else { return }
                self.isPickingAttachmentFile = false
                if response == .OK, !openPanel.urls.isEmpty {
                    self.attachDroppedFileURLs(openPanel.urls)
                } else if self.isQuickChatOpen {
                    self.openQuickChat()
                } else {
                    self.refreshMouseHitTestNow()
                }
            }
        }
    }

    func presentOpenPanelAboveOverlay(_ openPanel: NSOpenPanel, completion: @escaping @MainActor (NSApplication.ModalResponse) -> Void) {
        if let win = settingsWindow {
            openPanel.beginSheetModal(for: win) { response in
                Task { @MainActor in
                    completion(response)
                }
            }
            return
        }
        if let overlayLevel = panel?.level.rawValue {
            openPanel.level = NSWindow.Level(rawValue: overlayLevel + 1)
        }
        NSApp.activate(ignoringOtherApps: true)
        openPanel.begin { response in
            Task { @MainActor in
                completion(response)
            }
        }
    }

    func openSettingsWindow() {
        isContextMenuOpen = false
        if let existing = settingsWindow {
            NSApp.activate(ignoringOtherApps: true)
            existing.makeKeyAndOrderFront(nil)
            return
        }
        let hosting = NSHostingController(rootView: SettingsView(controller: self))
        let win = NSWindow(contentViewController: hosting)
        win.title = "DeepSeek 小鲸娘 · 设置"
        win.styleMask = [.titled, .closable, .miniaturizable, .fullSizeContentView]
        win.setContentSize(NSSize(width: 580, height: 640))
        win.center()
        win.isReleasedWhenClosed = false
        self.settingsWindow = win

        if let oldObs = settingsCloseObserver {
            NotificationCenter.default.removeObserver(oldObs)
        }
        settingsCloseObserver = NotificationCenter.default.addObserver(
            forName: NSWindow.willCloseNotification,
            object: win,
            queue: .main
        ) { [weak self, weak win] _ in
            MainActor.assumeIsolated {
                guard let self, let closedWin = win, self.settingsWindow === closedWin else { return }
                if let obs = self.settingsCloseObserver {
                    NotificationCenter.default.removeObserver(obs)
                    self.settingsCloseObserver = nil
                }
                self.settingsWindow?.contentViewController = nil
                self.settingsWindow = nil
                SpriteSheetCache.shared.clearPreviewCache()
            }
        }
        NSApp.activate(ignoringOtherApps: true)
        win.makeKeyAndOrderFront(nil)
    }

    // MARK: - Drag, 8-Direction Running, Throw Momentum, Edge Stash

    func handlePetClick() {
        if isContextMenuOpen {
            isContextMenuOpen = false
            return
        }
        if settings.stashedEdge != nil {
            unstashFromEdge()
            withAnimation(.spring(response: 0.28, dampingFraction: 0.82)) {
                isActivityStackOpen = true
            }
            return
        }
        withAnimation(.spring(response: 0.28, dampingFraction: 0.82)) {
            isActivityStackOpen.toggle()
        }
        triggerTransientAnimation(.jumping, duration: 0.95)
        playPopSound()
    }

    func handlePetDoubleClick() {
        isDragging = false
        didMoveDuringDrag = false
        if settings.stashedEdge != nil {
            unstashFromEdge()
            return
        }
        bridge.openDeepSeekHarness(conversationId: bridge.sessions.first?.id)
    }

    func beginDrag(at mouseScreen: CGPoint) {
        guard let panel else { return }
        momentumTimer?.invalidate()
        momentumTimer = nil
        if isContextMenuOpen { isContextMenuOpen = false }
        isHoveringPet = false
        panel.ignoresMouseEvents = false
        isDragging = true
        spritePresenter.setFloating(false)
        didMoveDuringDrag = false
        dragStartMouseScreen = mouseScreen
        dragStartPanelOrigin = panel.frame.origin
        dragSamples = [(CACurrentMediaTime(), mouseScreen)]
        lastHeadingSwitchTime = 0
    }

    func updateDrag(at mouseScreen: CGPoint) {
        guard isDragging, let panel else { return }
        let now = CACurrentMediaTime()
        let dxTotal = mouseScreen.x - dragStartMouseScreen.x
        let dyTotal = mouseScreen.y - dragStartMouseScreen.y

        if !didMoveDuringDrag && hypot(dxTotal, dyTotal) > 3.5 {
            didMoveDuringDrag = true
            currentGazeCell = nil
            if isActivityStackOpen { isActivityStackOpen = false }
            if isQuickChatOpen { closeQuickChat() }
            if settings.stashedEdge != nil {
                suppressSettingsSave = true
                settings.stashedEdge = nil
                suppressSettingsSave = false
            }
        }

        panel.setFrameOrigin(NSPoint(
            x: round(dragStartPanelOrigin.x + dxTotal),
            y: round(dragStartPanelOrigin.y + dyTotal)
        ))

        dragSamples.append((now, mouseScreen))
        while dragSamples.count > 8 || (dragSamples.count > 2 && now - dragSamples[0].t > 0.09) {
            dragSamples.removeFirst()
        }

        if didMoveDuringDrag && (now - lastHeadingSwitchTime) >= 0.055 {
            let vel = computedDragVelocity(now: now)
            if hypot(vel.dx, vel.dy) > 55 {
                let deg = (atan2(vel.dx, vel.dy) * 180.0 / .pi + 360.0).truncatingRemainder(dividingBy: 360.0)
                let snapped = Int(round(deg / 45.0)) * 45 % 360
                if directionalDragHeading != snapped {
                    directionalDragHeading = snapped
                    lastHeadingSwitchTime = now
                    refreshAnimationLoop(force: false)
                }
            }
        }
    }

    func endDrag(at mouseScreen: CGPoint, onTap: (() -> Void)? = nil) {
        guard isDragging else { return }
        isDragging = false
        isHoveringPet = false
        guard didMoveDuringDrag else {
            directionalDragHeading = nil
            dragSamples.removeAll()
            if let onTap {
                onTap()
            } else {
                handlePetClick()
            }
            return
        }

        if let panel {
            let dxTotal = mouseScreen.x - dragStartMouseScreen.x
            let dyTotal = mouseScreen.y - dragStartMouseScreen.y
            panel.setFrameOrigin(NSPoint(
                x: round(dragStartPanelOrigin.x + dxTotal),
                y: round(dragStartPanelOrigin.y + dyTotal)
            ))
        }

        let releaseVel = computedDragVelocity(now: CACurrentMediaTime())
        dragSamples.removeAll()

        if settings.edgeStashEnabled, checkAndApplyEdgeStash() {
            directionalDragHeading = nil
            updateQuadrantLayout()
            settings.save()
            refreshAnimationLoop(force: true)
            refreshMouseHitTestNow()
            return
        }

        if settings.throwPhysicsEnabled && hypot(releaseVel.dx, releaseVel.dy) > 220 {
            startThrowMomentum(initialVelocity: releaseVel)
        } else {
            directionalDragHeading = nil
            clampPanelToVisibleScreen()
            persistCurrentPosition()
            refreshAnimationLoop(force: true)
            refreshMouseHitTestNow()
        }
    }

    private func computedDragVelocity(now: TimeInterval) -> CGVector {
        guard dragSamples.count >= 2 else { return .zero }
        let newest = dragSamples.last!
        if now - newest.t > 0.07 { return .zero }
        let oldest = dragSamples.first!
        let dt = newest.t - oldest.t
        guard dt > 0.004 else { return .zero }
        return CGVector(dx: (newest.pt.x - oldest.pt.x) / dt, dy: (newest.pt.y - oldest.pt.y) / dt)
    }

    private func startThrowMomentum(initialVelocity: CGVector) {
        let vx = initialVelocity.dx.isFinite ? initialVelocity.dx : 0
        let vy = initialVelocity.dy.isFinite ? initialVelocity.dy : 0
        momentumVX = max(-2000, min(2000, vx))
        momentumVY = max(-2000, min(2000, vy))
        let now = CACurrentMediaTime()
        momentumStartTime = now
        lastMomentumTickTime = now
        spritePresenter.setFloating(false)

        momentumTimer?.invalidate()
        let maxFPS = Double(max(60, min(120, panel?.screen?.maximumFramesPerSecond ?? 60)))
        let stepInterval = 1.0 / (isLowPowerMode ? min(60.0, maxFPS) : maxFPS)
        let timer = Timer(timeInterval: stepInterval, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.stepThrowMomentum() }
        }
        timer.tolerance = 0.002
        RunLoop.main.add(timer, forMode: .common)
        momentumTimer = timer
    }

    private func stepThrowMomentum() {
        guard let panel else {
            momentumTimer?.invalidate()
            momentumTimer = nil
            return
        }
        let now = CACurrentMediaTime()
        if !momentumVX.isFinite || !momentumVY.isFinite || (now - momentumStartTime) > 3.5 {
            momentumTimer?.invalidate()
            momentumTimer = nil
            directionalDragHeading = nil
            clampPanelToVisibleScreen()
            persistCurrentPosition()
            refreshAnimationLoop(force: true)
            return
        }
        let dt = CGFloat(min(0.033, max(0.004, now - lastMomentumTickTime)))
        lastMomentumTickTime = now

        var origin = panel.frame.origin
        origin.x += momentumVX * dt
        origin.y += momentumVY * dt

        if let screen = screenForPoint(mascotCenterInScreen()) ?? panel.screen ?? NSScreen.main {
            let bounds = panelBounds(for: screen)
            if origin.x < bounds.minX { origin.x = bounds.minX; momentumVX = -momentumVX * 0.42 }
            if origin.x > bounds.maxX { origin.x = bounds.maxX; momentumVX = -momentumVX * 0.42 }
            if origin.y < bounds.minY { origin.y = bounds.minY; momentumVY = -momentumVY * 0.42 }
            if origin.y > bounds.maxY { origin.y = bounds.maxY; momentumVY = -momentumVY * 0.42 }
        }

        panel.setFrameOrigin(NSPoint(x: round(origin.x), y: round(origin.y)))

        let decay = pow(0.0022, dt)
        momentumVX *= decay
        momentumVY *= decay

        if hypot(momentumVX, momentumVY) < 30 {
            momentumTimer?.invalidate()
            momentumTimer = nil
            directionalDragHeading = nil
            clampPanelToVisibleScreen()
            persistCurrentPosition()
            refreshAnimationLoop(force: true)
            refreshMouseHitTestNow()
        }
    }

    private func snapStashedEdgeToCurrentScreen(_ edge: StashedEdge) {
        guard let panel,
              let screen = screenForPoint(mascotCenterInScreen()) ?? panel.screen ?? NSScreen.main ?? NSScreen.screens.first else {
            return
        }
        let full = screen.frame
        let bounds = panelBounds(for: screen)
        let mascotRect = mascotFrameInPanel()
        let targetX: CGFloat = (edge == .left)
            ? (full.minX - mascotRect.minX - mascotRect.width * 0.48)
            : (full.maxX - mascotRect.maxX + mascotRect.width * 0.48)
        let clampedY = max(bounds.minY, min(bounds.maxY, panel.frame.origin.y))
        panel.setFrameOrigin(CGPoint(x: targetX, y: clampedY))
    }

    private func checkAndApplyEdgeStash() -> Bool {
        guard !settings.pureMiniMode,
              let panel,
              let screen = screenForPoint(mascotCenterInScreen()) ?? panel.screen ?? NSScreen.main else { return false }
        let full = screen.frame
        let bounds = panelBounds(for: screen)
        let clampedY = max(bounds.minY, min(bounds.maxY, panel.frame.origin.y))
        let mascotCenter = mascotCenterInScreen()
        let mascotRect = mascotFrameInPanel()

        if mascotCenter.x < full.minX + 26 {
            settings.stashedEdge = .left
            isActivityStackOpen = false
            isQuickChatOpen = false
            let targetX = full.minX - mascotRect.minX - mascotRect.width * 0.48
            panel.setFrameOrigin(CGPoint(x: targetX, y: clampedY))
            persistCurrentPosition()
            return true
        } else if mascotCenter.x > full.maxX - 26 {
            settings.stashedEdge = .right
            isActivityStackOpen = false
            isQuickChatOpen = false
            let targetX = full.maxX - mascotRect.maxX + mascotRect.width * 0.48
            panel.setFrameOrigin(CGPoint(x: targetX, y: clampedY))
            persistCurrentPosition()
            return true
        }
        settings.stashedEdge = nil
        return false
    }

    func unstashFromEdge() {
        guard let panel, let edge = settings.stashedEdge else { return }
        let screen = screenForPoint(mascotCenterInScreen()) ?? panel.screen ?? NSScreen.main ?? NSScreen.screens.first
        settings.stashedEdge = nil
        guard let screen else { return }
        let full = screen.frame
        let bounds = panelBounds(for: screen)
        let mascotRect = mascotFrameInPanel()
        let targetX: CGFloat = (edge == .left)
            ? (full.minX - mascotRect.minX + 24)
            : (full.maxX - mascotRect.maxX - 24)
        let targetY = max(bounds.minY, min(bounds.maxY, panel.frame.origin.y))
        let targetOrigin = CGPoint(x: targetX, y: targetY)
        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.22
            ctx.timingFunction = CAMediaTimingFunction(name: .easeOut)
            panel.animator().setFrameOrigin(targetOrigin)
        }, completionHandler: { [weak self] in
            Task { @MainActor in
                self?.refreshMouseHitTestNow()
            }
        })
        let finalCenter = CGPoint(x: targetOrigin.x + mascotRect.midX, y: targetOrigin.y + mascotRect.midY)
        let key = displayKey(for: screen)
        settings.positionsByDisplay[key] = DisplayPosition(centerX: finalCenter.x, centerY: finalCenter.y)
        triggerTransientAnimation(.waving, duration: 1.1)
    }

    private func screenForPoint(_ pt: CGPoint) -> NSScreen? {
        NSScreen.screens.first(where: { $0.frame.contains(pt) })
    }

    private func panelBounds(for screen: NSScreen) -> (minX: CGFloat, maxX: CGFloat, minY: CGFloat, maxY: CGFloat) {
        let full = screen.frame
        let work = screen.visibleFrame
        let anchorRect = mascotFrameInPanel()
        let minX = full.minX - anchorRect.minX + 8
        let maxX = full.maxX - anchorRect.maxX - 8
        let maxY = work.maxY - anchorRect.maxY - 6
        let pillBottomInPanel: CGFloat = settings.pureMiniMode
            ? anchorRect.minY
            : (expandsUpward ? 16 : max(16, anchorRect.minY - 46))
        let minY = full.minY - pillBottomInPanel + 2
        return (minX, maxX, minY, maxY)
    }

    private func clampPanelToVisibleScreen() {
        guard let panel else { return }
        updateQuadrantLayout()
        guard let screen = screenForPoint(mascotCenterInScreen()) ?? panel.screen ?? NSScreen.main else { return }
        let bounds = panelBounds(for: screen)
        var origin = panel.frame.origin
        origin.x = max(bounds.minX, min(bounds.maxX, origin.x))
        origin.y = max(bounds.minY, min(bounds.maxY, origin.y))
        panel.setFrameOrigin(origin)
    }

    private func mascotFrameInPanel() -> CGRect {
        if settings.pureMiniMode {
            let w: CGFloat = 104
            let h: CGFloat = 40
            let x = (Self.canvasWidth - w) / 2.0
            let y: CGFloat = expandsUpward ? 16 : (Self.canvasHeight - h - 16)
            return CGRect(x: x, y: y, width: w, height: h)
        }
        let w = CGFloat(settings.mascotWidthPx)
        let h = CGFloat(settings.mascotHeightPx)
        let x = (Self.canvasWidth - w) / 2.0
        let y: CGFloat = expandsUpward ? 62 : (Self.canvasHeight - h - 16)
        return CGRect(x: x, y: y, width: w, height: h)
    }

    private func mascotCenterInScreen() -> CGPoint {
        guard let panel else { return .zero }
        let local = mascotFrameInPanel()
        return CGPoint(x: panel.frame.origin.x + local.midX, y: panel.frame.origin.y + local.midY)
    }

    private func updateQuadrantLayout() {
        guard let panel else { return }
        let screen = screenForPoint(mascotCenterInScreen()) ?? panel.screen ?? NSScreen.main
        guard let work = screen?.visibleFrame else { return }
        let centerY = mascotCenterInScreen().y
        let threshold = expandsUpward ? (work.midY + 40) : (work.midY - 20)
        let shouldExpandUp = centerY < threshold
        if expandsUpward != shouldExpandUp {
            let oldY = mascotFrameInPanel().minY
            expandsUpward = shouldExpandUp
            let newY = mascotFrameInPanel().minY
            let deltaY = oldY - newY
            panel.setFrameOrigin(CGPoint(x: panel.frame.origin.x, y: panel.frame.origin.y + deltaY))
            if isDragging { dragStartPanelOrigin.y += deltaY }
        }
    }

    private func displayKey(for screen: NSScreen?) -> String {
        guard let screen else { return "default" }
        if let num = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber {
            return "display-\(num.intValue)"
        }
        return "\(Int(screen.frame.width))x\(Int(screen.frame.height))"
    }

    private func restoredPanelOrigin(for screen: NSScreen?, workArea: NSRect) -> CGPoint {
        let key = displayKey(for: screen)
        let localMascot = mascotFrameInPanel()
        if let saved = settings.positionsByDisplay[key] {
            return CGPoint(x: CGFloat(saved.centerX) - localMascot.midX, y: CGFloat(saved.centerY) - localMascot.midY)
        }
        // Default bottom-right-ish offset so it sits cleanly alongside other desktop overlays
        let mascotX = workArea.maxX - CGFloat(settings.mascotWidthPx) - 180
        let mascotY = workArea.minY + 36
        return CGPoint(x: mascotX - localMascot.minX, y: mascotY - localMascot.minY)
    }

    private func persistCurrentPosition() {
        guard let panel else { return }
        let center = mascotCenterInScreen()
        let key = displayKey(for: screenForPoint(center) ?? panel.screen ?? NSScreen.main)
        settings.positionsByDisplay[key] = DisplayPosition(centerX: center.x, centerY: center.y)
    }

    // MARK: - Animation Loop, 16-Direction Gaze & Event-Driven Mouse Passthrough

    func triggerTransientAnimation(_ state: PetAnimationState, duration: TimeInterval) {
        activeOverrideState = state
        overrideResetTimer?.invalidate()
        let timer = Timer.scheduledTimer(withTimeInterval: duration, repeats: false) { [weak self] _ in
            Task { @MainActor in
                self?.activeOverrideState = nil
                self?.refreshAnimationLoop(force: true)
            }
        }
        timer.tolerance = min(0.2, duration * 0.1)
        overrideResetTimer = timer
        refreshAnimationLoop(force: true)
    }

    private func resetCelebrationWindow(for state: PetAnimationState) {
        lastCelebrationState = state
        celebrationExpired = false
        celebrationLimitTimer?.invalidate()
        let limit: TimeInterval = isLowPowerMode ? 4.0 : 15.0
        let timer = Timer(timeInterval: limit, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.celebrationExpired = true
                self.celebrationLimitTimer = nil
                self.refreshAnimationLoop(force: true)
            }
        }
        timer.tolerance = min(1.5, limit * 0.15)
        RunLoop.main.add(timer, forMode: .common)
        celebrationLimitTimer = timer
    }

    var effectiveAnimationState: PetAnimationState {
        if let override = activeOverrideState { return override }
        if isHoveringPet && settings.hoverJumpEnabled && !isDragging && !isContextMenuOpen {
            return .jumping
        }
        let agg = bridge.aggregatePetState
        if agg == .review || agg == .failed {
            if lastCelebrationState != agg {
                resetCelebrationWindow(for: agg)
            }
            if celebrationExpired {
                return .idle
            }
        } else if lastCelebrationState != nil {
            lastCelebrationState = nil
            celebrationExpired = false
            celebrationLimitTimer?.invalidate()
            celebrationLimitTimer = nil
        }
        return agg
    }

    var shouldGentleFloat: Bool {
        isOverlayVisible
            && !isPowerPaused
            && !isLowPowerMode
            && !settings.pureMiniMode
            && settings.stashedEdge == nil
            && settings.gentleFloatEnabled
            && !isDragging
            && momentumTimer == nil
            && effectiveAnimationState == .idle
    }

    private func detachMouseMonitors() {
        mouseBurstTimer?.invalidate()
        mouseBurstTimer = nil
        if let m = globalMoveMonitor { NSEvent.removeMonitor(m); globalMoveMonitor = nil }
        if let m = localMoveMonitor { NSEvent.removeMonitor(m); localMoveMonitor = nil }
        if let m = globalClickMonitor { NSEvent.removeMonitor(m); globalClickMonitor = nil }
        if let m = localClickMonitor { NSEvent.removeMonitor(m); localClickMonitor = nil }
    }

    /// Hybrid Burst-Detach mouse monitoring (95-99% fewer Mach IPC wakeups while keeping full gaze/hover/drop!)
    private func startMouseTrackingAndGlobalMonitors() {
        guard !isPowerPaused, isOverlayVisible else { return }
        if localMoveMonitor == nil {
            localMoveMonitor = NSEvent.addLocalMonitorForEvents(matching: [.mouseMoved]) { [weak self] event in
                MainActor.assumeIsolated {
                    guard let self, event.window === self.panel else { return }
                    self.onMouseActivityDetected()
                }
                return event
            }
        }
        if globalMoveMonitor == nil && mouseBurstTimer == nil {
            armGlobalMouseWakeTrigger()
        }
        syncOutsideClickMonitors()
        tickMouseTrackingAndPassthrough()
    }

    private func armGlobalMouseWakeTrigger() {
        guard globalMoveMonitor == nil, !isPowerPaused, isOverlayVisible else { return }
        globalMoveMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.mouseMoved, .leftMouseDragged]) { [weak self] _ in
            MainActor.assumeIsolated { self?.onMouseActivityDetected() }
        }
    }

    private func syncOutsideClickMonitors() {
        let needed = (isContextMenuOpen || isQuickChatOpen) && isOverlayVisible && !isPowerPaused
        if needed {
            if globalClickMonitor == nil {
                globalClickMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] _ in
                    MainActor.assumeIsolated { self?.handleOutsideClickIfNeeded() }
                }
            }
            if localClickMonitor == nil {
                localClickMonitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] event in
                    MainActor.assumeIsolated { self?.handleLocalClickCheck(event: event) }
                    return event
                }
            }
        } else {
            if let m = globalClickMonitor { NSEvent.removeMonitor(m); globalClickMonitor = nil }
            if let m = localClickMonitor { NSEvent.removeMonitor(m); localClickMonitor = nil }
        }
    }

    private func onMouseActivityDetected() {
        guard isOverlayVisible, !isPowerPaused, !isDragging, momentumTimer == nil, !isPickingAttachmentFile else { return }
        if let m = globalMoveMonitor {
            NSEvent.removeMonitor(m)
            globalMoveMonitor = nil
        }
        lastMouseMovedTime = CACurrentMediaTime()
        tickMouseTrackingAndPassthrough()
        if mouseBurstTimer == nil {
            scheduleNextMouseBurstPoll()
        }
    }

    private func isCursorNearActiveRegions(_ mouseScreen: CGPoint) -> Bool {
        guard let panel else { return false }
        if interactiveRects.isEmpty {
            return panel.frame.insetBy(dx: -24, dy: -24).contains(mouseScreen)
        }
        let localPt = CGPoint(
            x: mouseScreen.x - panel.frame.origin.x,
            y: panel.frame.height - (mouseScreen.y - panel.frame.origin.y)
        )
        return interactiveRects.values.contains { $0.insetBy(dx: -32, dy: -32).contains(localPt) }
    }

    private func scheduleNextMouseBurstPoll() {
        mouseBurstTimer?.invalidate()
        mouseBurstTimer = nil
        guard isOverlayVisible, !isPowerPaused, !isDragging, momentumTimer == nil, !isPickingAttachmentFile else {
            armGlobalMouseWakeTrigger()
            return
        }
        let mouseScreen = NSEvent.mouseLocation
        let nearActive = isCursorNearActiveRegions(mouseScreen) || isFileDropTargeted
        let mascotCenter = mascotCenterInScreen()
        let inGazeRadius = hypot(mouseScreen.x - mascotCenter.x, mouseScreen.y - mascotCenter.y) <= 640
        let needsFarGaze = !isLowPowerMode
            && inGazeRadius
            && settings.gazeTrackingEnabled
            && !settings.pureMiniMode
            && settings.stashedEdge == nil
            && directionalDragHeading == nil
            && effectiveAnimationState == .idle
        let needsFarProximity = settings.autoHidePillWhenFar && isPointerNearPet

        let interval: TimeInterval
        if nearActive {
            interval = isLowPowerMode ? 0.08 : 0.04
        } else if needsFarGaze || needsFarProximity {
            interval = 0.15
        } else {
            interval = isLowPowerMode ? 0.35 : 0.25
        }

        let timer = Timer(timeInterval: interval, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.mouseBurstTimer = nil
                guard self.isOverlayVisible, !self.isPowerPaused, !self.isDragging, self.momentumTimer == nil, !self.isPickingAttachmentFile else {
                    self.armGlobalMouseWakeTrigger()
                    return
                }
                let now = CACurrentMediaTime()
                let cur = NSEvent.mouseLocation
                if cur != self.lastTrackedMouseScreen {
                    self.lastMouseMovedTime = now
                    self.tickMouseTrackingAndPassthrough()
                }
                if now - self.lastMouseMovedTime >= 0.55 && !self.isFileDropTargeted {
                    self.armGlobalMouseWakeTrigger()
                } else {
                    self.scheduleNextMouseBurstPoll()
                }
            }
        }
        timer.tolerance = interval * 0.22
        RunLoop.main.add(timer, forMode: .common)
        mouseBurstTimer = timer
    }

    func refreshMouseHitTestNow() {
        lastTrackedMouseScreen = CGPoint(x: -1, y: -1)
        tickMouseTrackingAndPassthrough()
    }

    private func handleOutsideClickIfNeeded() {
        guard isOverlayVisible, !isCapturingAppshot, !isPickingAttachmentFile else { return }
        if isContextMenuOpen { isContextMenuOpen = false }
        if isQuickChatOpen { closeQuickChat() }
    }

    private func handleLocalClickCheck(event: NSEvent) {
        guard let panel, event.window === panel else { return }
        let localPt = CGPoint(x: event.locationInWindow.x, y: panel.frame.height - event.locationInWindow.y)
        if isContextMenuOpen {
            let inMenu = interactiveRects["context-menu"]?.insetBy(dx: -4, dy: -4).contains(localPt) ?? false
            let inMascot = interactiveRects["pet-mascot"]?.contains(localPt) ?? false
            let inPureMiniPill = settings.pureMiniMode && (interactiveRects["mini-pill"]?.contains(localPt) ?? false)
            if !inMenu && !(event.type == .rightMouseDown && (inMascot || inPureMiniPill)) {
                isContextMenuOpen = false
            }
        }
    }

    private func tickMouseTrackingAndPassthrough() {
        guard let panel, isOverlayVisible, !isPowerPaused else { return }
        if isPickingAttachmentFile {
            if !panel.ignoresMouseEvents { panel.ignoresMouseEvents = true }
            return
        }
        if isDragging || momentumTimer != nil {
            if panel.ignoresMouseEvents { panel.ignoresMouseEvents = false }
            return
        }
        let mouseScreen = NSEvent.mouseLocation
        if mouseScreen == lastTrackedMouseScreen && !isFileDropTargeted { return }
        lastTrackedMouseScreen = mouseScreen

        let localPt = CGPoint(
            x: mouseScreen.x - panel.frame.origin.x,
            y: panel.frame.height - (mouseScreen.y - panel.frame.origin.y)
        )
        if isHoveringPet {
            let stillOverMascot = interactiveRects["pet-mascot"]?.insetBy(dx: -4, dy: -4).contains(localPt) ?? false
            if !stillOverMascot {
                isHoveringPet = false
                refreshAnimationLoop(force: false)
            }
        }
        let insideAny = interactiveRects.values.contains { $0.insetBy(dx: -6, dy: -6).contains(localPt) }
        let shouldAccept = isDragging || isFileDropTargeted || insideAny
        if panel.ignoresMouseEvents == shouldAccept {
            panel.ignoresMouseEvents = !shouldAccept
        }

        let mascotCenter = mascotCenterInScreen()
        if settings.autoHidePillWhenFar {
            let dist = hypot(mouseScreen.x - mascotCenter.x, mouseScreen.y - mascotCenter.y)
            let near = dist < CGFloat(settings.mascotWidthPx) * 1.65
            if isPointerNearPet != near { isPointerNearPet = near }
        } else if isPointerNearPet {
            isPointerNearPet = false
        }

        if !isLowPowerMode,
           settings.gazeTrackingEnabled,
           !settings.pureMiniMode,
           settings.stashedEdge == nil,
           let pet = currentPet,
           pet.version.supportsGaze,
           directionalDragHeading == nil,
           effectiveAnimationState == .idle,
           !isDragging {
            if let gaze = SpriteTiming.gazeCell(mascotCenter: mascotCenter, targetPoint: mouseScreen, version: pet.version) {
                if frameTimer != nil {
                    frameTimer?.invalidate()
                    frameTimer = nil
                }
                if currentGazeCell?.row != gaze.row || currentGazeCell?.col != gaze.col {
                    currentGazeCell = gaze
                    spritePresenter.update(image: SpriteSheetCache.shared.cellImage(for: pet, row: gaze.row, col: gaze.col))
                }
                return
            }
        }

        if currentGazeCell != nil {
            currentGazeCell = nil
            refreshAnimationLoop(force: true)
        }
    }

    func refreshAnimationLoop(force: Bool) {
        spritePresenter.setFloating(shouldGentleFloat)
        guard isOverlayVisible, !isPowerPaused, !settings.pureMiniMode else {
            frameTimer?.invalidate()
            frameTimer = nil
            return
        }
        guard let pet = currentPet else { return }

        let state = effectiveAnimationState
        if settings.stashedEdge != nil && directionalDragHeading == nil && state == .idle {
            frameTimer?.invalidate()
            frameTimer = nil
            currentGazeCell = nil
            spritePresenter.update(image: SpriteSheetCache.shared.cellImage(for: pet, row: 0, col: 0))
            return
        }

        let key: String
        let frames: [SpriteFrameSpec]
        if let heading = directionalDragHeading {
            currentGazeCell = nil
            key = "\(pet.id)|dir:\(heading)"
            frames = SpriteTiming.directionalFrames(headingDegrees: heading, version: pet.version)
        } else {
            if state != .idle { currentGazeCell = nil }
            key = "\(pet.id)|state:\(state.rawValue)"
            frames = SpriteTiming.frames(for: state, version: pet.version)
        }

        if state == .idle && directionalDragHeading == nil && !isLowPowerMode
            && settings.gazeTrackingEnabled && settings.stashedEdge == nil && pet.version.supportsGaze {
            if let gaze = SpriteTiming.gazeCell(mascotCenter: mascotCenterInScreen(), targetPoint: NSEvent.mouseLocation, version: pet.version) {
                currentGazeCell = gaze
                currentLoopKey = key
                frameSequence = frames
                frameIndex = 0
                spritePresenter.update(image: SpriteSheetCache.shared.cellImage(for: pet, row: gaze.row, col: gaze.col))
                frameTimer?.invalidate()
                frameTimer = nil
                return
            }
        }

        if !force && state == .idle && currentGazeCell != nil && key == currentLoopKey {
            frameTimer?.invalidate()
            frameTimer = nil
            return
        }
        if !force && key == currentLoopKey && frameTimer != nil { return }
        currentLoopKey = key
        frameSequence = frames
        frameIndex = 0
        if currentGazeCell != nil && state == .idle && directionalDragHeading == nil {
            if let g = currentGazeCell {
                spritePresenter.update(image: SpriteSheetCache.shared.cellImage(for: pet, row: g.row, col: g.col))
            }
            frameTimer?.invalidate()
            frameTimer = nil
            return
        }
        scheduleNextFrame()
    }

    private func scheduleNextFrame() {
        frameTimer?.invalidate()
        frameTimer = nil
        guard isOverlayVisible, !isPowerPaused, !settings.pureMiniMode, let pet = currentPet, !frameSequence.isEmpty else { return }
        let state = effectiveAnimationState
        if currentGazeCell != nil && state == .idle && directionalDragHeading == nil {
            return
        }
        if isLowPowerMode && state == .idle && directionalDragHeading == nil {
            spritePresenter.update(image: SpriteSheetCache.shared.cellImage(for: pet, row: 0, col: 0))
            return
        }
        let spec = frameSequence[frameIndex % frameSequence.count]
        spritePresenter.update(image: SpriteSheetCache.shared.cellImage(for: pet, row: spec.rowIndex, col: spec.columnIndex))
        let baseDelay = Double(spec.durationMs) / 1000.0
        let delay = (isLowPowerMode && directionalDragHeading == nil) ? (baseDelay * 1.8) : baseDelay
        let timer = Timer(timeInterval: delay, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, !self.frameSequence.isEmpty else { return }
                self.frameIndex = (self.frameIndex + 1) % self.frameSequence.count
                self.scheduleNextFrame()
            }
        }
        timer.tolerance = (state == .idle) ? min(0.45, delay * 0.25) : min(0.15, delay * 0.18)
        RunLoop.main.add(timer, forMode: .common)
        frameTimer = timer
    }

    private func playSound(for status: SessionStatus) {
        guard settings.soundEffectsEnabled else { return }
        let name: String
        switch status {
        case .review: name = "Glass"
        case .waiting: name = "Tink"
        case .failed: name = "Basso"
        default: return
        }
        NSSound(named: NSSound.Name(name))?.play()
    }

    private func playPopSound() {
        guard settings.soundEffectsEnabled else { return }
        NSSound(named: NSSound.Name("Pop"))?.play()
    }
}
