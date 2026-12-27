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

    // Non-@Published backing store for window placement so dragging/throwing never triggers SwiftUI rebuilds!
    private var livePositionsByDisplay: [String: DisplayPosition] = [:]
    private var liveLastDisplayKey: String? = nil

    @Published var settings: PetSettings {
        didSet {
            guard oldValue != settings else { return }
            if !suppressSettingsSave {
                scheduleDebouncedSettingsSave()
            }
            var clearedStashForPureMini = false
            if settings.pureMiniMode && settings.stashedEdge != nil {
                settings.stashedEdge = nil
                clearedStashForPureMini = true
            }
            if !settings.edgeStashEnabled && settings.stashedEdge != nil {
                unstashFromEdge()
            }
            if oldValue.mascotWidthPx != settings.mascotWidthPx
                || oldValue.pureMiniMode != settings.pureMiniMode
                || clearedStashForPureMini {
                if let edge = settings.stashedEdge {
                    snapStashedEdgeToCurrentScreen(edge)
                } else {
                    clampPanelToVisibleScreen()
                    persistCurrentPosition()
                }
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
    var isHoveringPet: Bool = false {
        didSet {
            guard oldValue != isHoveringPet else { return }
            if isHoveringPet {
                hoverJumpExpired = false
                scheduleHoverJumpLimitTimerIfNeeded()
            } else {
                hoverJumpLimitTimer?.invalidate()
                hoverJumpLimitTimer = nil
                hoverJumpExpired = false
            }
        }
    }
    @Published var isDragging: Bool = false
    @Published var isPointerNearPet: Bool = false
    @Published var isFileDropTargeted: Bool = false

    private var directionalDragHeading: Int? = nil
    private var lastHeadingSwitchTime: TimeInterval = 0
    private var lastTrackedMouseScreen: CGPoint = CGPoint(x: -1, y: -1)
    private var lastMouseMovedTime: TimeInterval = 0
    private var mouseBurstTimer: Timer?
    private var celebrationLimitTimer: Timer?
    private var hoverJumpLimitTimer: Timer?
    private var hoverJumpExpired: Bool = false
    private var celebrationExpired: Bool = false
    private var lastCelebrationState: PetAnimationState? = nil
    private var quickChatNoticeWorkItem: DispatchWorkItem?

    @Published var isContextMenuOpen: Bool = false {
        didSet {
            if oldValue != isContextMenuOpen {
                syncOutsideClickMonitors()
                refreshAnimationLoop(force: false)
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
    @Published var quickChatNotice: String? = nil
    @Published var quickChatFocusToken: Int = 0
    @Published var isOverlayVisible: Bool = true
    @Published private(set) var isLowPowerMode: Bool = ProcessInfo.processInfo.isLowPowerModeEnabled
    @Published private(set) var isPowerPaused: Bool = false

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

    // Separate sleep/lock/session/occlusion flags so Dark Wake never resumes while display is asleep!
    private var isDisplayAsleep: Bool = false
    private var isSystemAsleep: Bool = false
    private var isSessionInactive: Bool = false
    private var isScreenLocked: Bool = false
    private var isPanelOccluded: Bool = false

    private var isDeviceInactiveOrLocked: Bool {
        isDisplayAsleep || isSystemAsleep || isSessionInactive || isScreenLocked
    }

    private var shouldPowerPause: Bool {
        isDeviceInactiveOrLocked || isPanelOccluded
    }

    private var frameSequence: [SpriteFrameSpec] = []
    private var frameIndex: Int = 0
    private var currentLoopKey: String = ""
    private var currentGazeCell: (row: Int, col: Int)? = nil

    private var isTrackingPointer: Bool = false
    private var dismissedContextMenuOnMouseDown: Bool = false
    private var dragStartMouseScreen: CGPoint = .zero
    private var dragStartPanelOrigin: CGPoint = .zero
    private var dragSamples: [(t: TimeInterval, pt: CGPoint)] = []
    private var momentumOrigin: CGPoint = .zero
    private var momentumVX: CGFloat = 0
    private var momentumVY: CGFloat = 0
    private var momentumStartTime: TimeInterval = 0
    private var lastMomentumTickTime: TimeInterval = 0
    private var didMoveDuringDrag: Bool = false
    private var suppressSettingsSave: Bool = false
    private var isReconcilingVisibility: Bool = false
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
        let loaded = PetSettings.load()
        self.livePositionsByDisplay = loaded.positionsByDisplay
        self.liveLastDisplayKey = loaded.lastDisplayKey
        self.settings = loaded
        wireCallbacks()
    }

    private func settingsSnapshotForPersistence() -> PetSettings {
        var copy = settings
        copy.positionsByDisplay = livePositionsByDisplay
        copy.lastDisplayKey = liveLastDisplayKey
        copy.sanitize()
        return copy
    }

    private func wireCallbacks() {
        bridge.onStatusEscalation = { [weak self] status, _ in
            guard let self else { return }
            guard self.settings.visibilityMode != .hidden, !self.isDeviceInactiveOrLocked else { return }
            if self.settings.stashedEdge != nil && (status == .waiting || status == .failed) {
                self.unstashFromEdge()
            }
            if self.settings.visibilityMode == .onDemand && !self.isOverlayVisible {
                self.showOverlay(wave: false)
            }
            guard self.isOverlayVisible else { return }
            self.playSound(for: status)
            if status == .review || status == .failed {
                self.resetCelebrationWindow(for: status == .review ? .review : .failed)
            }
            if (status == .review || status == .waiting) && !self.isQuickChatOpen {
                if !self.isActivityStackOpen {
                    self.isActivityStackOpen = true
                }
            }
            self.refreshAnimationLoop(force: false)
        }

        bridge.onPendingApprovalArrived = { [weak self] _ in
            guard let self else { return }
            guard self.settings.visibilityMode != .hidden, !self.isDeviceInactiveOrLocked else { return }
            if self.settings.stashedEdge != nil {
                self.unstashFromEdge()
            }
            if self.settings.visibilityMode == .onDemand && !self.isOverlayVisible {
                self.showOverlay(wave: false)
            }
            guard self.isOverlayVisible else { return }
            self.playSound(for: .waiting)
            if !self.isQuickChatOpen && !self.isActivityStackOpen {
                withAnimation(.spring(response: 0.28, dampingFraction: 0.82)) {
                    self.isActivityStackOpen = true
                }
            }
            self.refreshAnimationLoop(force: true)
        }

        bridge.onNewSessionWave = { [weak self] in
            self?.triggerTransientAnimation(.waving, duration: 1.6)
        }
    }

    func start() {
        let shouldShowWelcome = settings.showWelcomeOnFirstRun && !settings.hasSeenWelcome && settings.visibilityMode != .hidden
        let initialVisible = (settings.visibilityMode == .always) || shouldShowWelcome
        isOverlayVisible = initialVisible

        createOverlayPanel(showInitially: initialVisible)
        hotkeyManager.registerOptionShiftSpace { [weak self] in
            self?.handleGlobalHotkey()
        }
        observeScreenChanges()
        observeDisplaySleep()

        if shouldShowWelcome {
            let name = currentPet?.displayName ?? "深海小鲸娘"
            bridge.injectWelcomeCard(petName: name)
            settings.hasSeenWelcome = true
            isActivityStackOpen = true
            if initialVisible {
                triggerTransientAnimation(.waving, duration: 2.0)
            }
        } else if initialVisible {
            triggerTransientAnimation(.waving, duration: 1.4)
        }

        applyPowerPauseState()
        refreshAnimationLoop(force: true)
    }

    private func preferredStartupScreen() -> NSScreen? {
        if let savedKey = liveLastDisplayKey,
           let matched = NSScreen.screens.first(where: { displayKey(for: $0) == savedKey }) {
            return matched
        }
        return NSScreen.main ?? NSScreen.screens.first
    }

    private func createOverlayPanel(showInitially: Bool) {
        let screen = preferredStartupScreen()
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

        if showInitially {
            panel.orderFrontRegardless()
        } else {
            panel.ignoresMouseEvents = true
            panel.orderOut(nil)
        }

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
        quickChatNoticeWorkItem?.cancel(); quickChatNoticeWorkItem = nil
        frameTimer?.invalidate(); frameTimer = nil
        momentumTimer?.invalidate(); momentumTimer = nil
        overrideResetTimer?.invalidate(); overrideResetTimer = nil
        celebrationLimitTimer?.invalidate(); celebrationLimitTimer = nil
        hoverJumpLimitTimer?.invalidate(); hoverJumpLimitTimer = nil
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

        bridge.onStatusEscalation = nil
        bridge.onPendingApprovalArrived = nil
        bridge.onNewSessionWave = nil

        settingsWindow?.contentViewController = nil
        settingsWindow?.orderOut(nil)
        settingsWindow = nil

        panel?.onEscapeKey = nil
        panel?.contentView = nil
        panel?.orderOut(nil)
        panel = nil
    }

    private func scheduleDebouncedSettingsSave() {
        settingsSaveWorkItem?.cancel()
        let item = DispatchWorkItem { [weak self] in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.settingsSaveWorkItem = nil
                self.settingsSnapshotForPersistence().saveAsync()
            }
        }
        settingsSaveWorkItem = item
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.25, execute: item)
    }

    func flushPendingSettingsSave() {
        if let item = settingsSaveWorkItem {
            item.cancel()
            settingsSaveWorkItem = nil
        }
        settingsSnapshotForPersistence().save()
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
        sleepObservers.append(nc.addObserver(forName: NSWorkspace.screensDidSleepNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                self.isDisplayAsleep = true
                self.applyPowerPauseState()
            }
        })
        sleepObservers.append(nc.addObserver(forName: NSWorkspace.screensDidWakeNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                self.isDisplayAsleep = false
                self.applyPowerPauseState()
            }
        })
        sleepObservers.append(nc.addObserver(forName: NSWorkspace.willSleepNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                self.isSystemAsleep = true
                self.applyPowerPauseState()
            }
        })
        sleepObservers.append(nc.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                self.isSystemAsleep = false
                // Do not wake UI during Dark Wake / Power Nap while display remains asleep!
                self.isDisplayAsleep = (CGDisplayIsAsleep(CGMainDisplayID()) != 0)
                self.applyPowerPauseState()
            }
        })
        sleepObservers.append(nc.addObserver(forName: NSWorkspace.sessionDidResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                self.isSessionInactive = true
                self.applyPowerPauseState()
            }
        })
        sleepObservers.append(nc.addObserver(forName: NSWorkspace.sessionDidBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
            Task { @MainActor in
                guard let self else { return }
                self.isSessionInactive = false
                self.applyPowerPauseState()
            }
        })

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
                let nextLPM = ProcessInfo.processInfo.isLowPowerModeEnabled
                if self.isLowPowerMode != nextLPM {
                    self.isLowPowerMode = nextLPM
                }
                self.applyPowerPauseState()
            }
        }
        bridge.setPowerState(paused: isDeviceInactiveOrLocked || (settings.visibilityMode == .hidden), lowPowerMode: isLowPowerMode)
    }

    private func cancelActiveDragIfNeeded() {
        let wasTracking = isTrackingPointer || isDragging
        isTrackingPointer = false
        if isDragging { isDragging = false }
        didMoveDuringDrag = false
        dismissedContextMenuOnMouseDown = false
        directionalDragHeading = nil
        dragSamples.removeAll()
        if wasTracking {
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
        let bridgePaused = isDeviceInactiveOrLocked || (settings.visibilityMode == .hidden)
        bridge.setPowerState(paused: bridgePaused, lowPowerMode: isLowPowerMode)

        let uiPaused = shouldPowerPause || !isOverlayVisible
        if isPowerPaused != uiPaused {
            isPowerPaused = uiPaused
        }
        if uiPaused {
            cancelActiveDragIfNeeded()
            isHoveringPet = false
            if isFileDropTargeted { isFileDropTargeted = false }
            frameTimer?.invalidate(); frameTimer = nil
            momentumTimer?.invalidate(); momentumTimer = nil
            overrideResetTimer?.invalidate(); overrideResetTimer = nil
            activeOverrideState = nil
            celebrationLimitTimer?.invalidate(); celebrationLimitTimer = nil
            hoverJumpLimitTimer?.invalidate(); hoverJumpLimitTimer = nil
            spritePresenter.setFloating(false)
            panel?.ignoresMouseEvents = true
            detachMouseMonitors()
        } else {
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
        let wasReconciling = isReconcilingVisibility
        isReconcilingVisibility = true
        defer { isReconcilingVisibility = wasReconciling }

        if !isOverlayVisible { isOverlayVisible = true }
        if settings.visibilityMode == .hidden {
            settings.visibilityMode = .always
        }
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
        let wasReconciling = isReconcilingVisibility
        isReconcilingVisibility = true
        defer { isReconcilingVisibility = wasReconciling }

        if isOverlayVisible { isOverlayVisible = false }
        if !isPowerPaused { isPowerPaused = true }
        if persistHiddenMode && settings.visibilityMode == .always {
            settings.visibilityMode = .hidden
        }
        cancelActiveDragIfNeeded()
        isHoveringPet = false
        if isFileDropTargeted { isFileDropTargeted = false }
        if isContextMenuOpen { isContextMenuOpen = false }
        if isQuickChatOpen { isQuickChatOpen = false }
        if isActivityStackOpen { isActivityStackOpen = false }
        quickChatNoticeWorkItem?.cancel(); quickChatNoticeWorkItem = nil
        if quickChatNotice != nil { quickChatNotice = nil }
        frameTimer?.invalidate(); frameTimer = nil
        momentumTimer?.invalidate(); momentumTimer = nil
        overrideResetTimer?.invalidate(); overrideResetTimer = nil
        celebrationLimitTimer?.invalidate(); celebrationLimitTimer = nil
        hoverJumpLimitTimer?.invalidate(); hoverJumpLimitTimer = nil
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
        guard !isReconcilingVisibility else { return }
        isReconcilingVisibility = true
        defer { isReconcilingVisibility = false }

        switch settings.visibilityMode {
        case .hidden:
            if isOverlayVisible { hideOverlay() }
            else { applyPowerPauseState() }
        case .always:
            if !isOverlayVisible {
                isOverlayVisible = true
                isPanelOccluded = false
                panel?.orderFrontRegardless()
            }
            applyPowerPauseState()
        case .onDemand:
            let hasActiveUI = isQuickChatOpen || isActivityStackOpen || !bridge.pendingApprovals.isEmpty
            if isOverlayVisible && !hasActiveUI {
                hideOverlay()
            } else {
                applyPowerPauseState()
            }
        }
        refreshAnimationLoop(force: false)
    }

    // MARK: - Quick Chat, Activity Stack, Settings Window

    func toggleQuickChat() {
        if isQuickChatOpen { closeQuickChat() } else { openQuickChat() }
    }

    func openQuickChat() {
        guard isOverlayVisible else { return }
        if isContextMenuOpen { isContextMenuOpen = false }
        if isActivityStackOpen { isActivityStackOpen = false }
        if settings.stashedEdge != nil { unstashFromEdge() }
        if !isQuickChatOpen { isQuickChatOpen = true }
        quickChatFocusToken &+= 1
        panel?.allowKeyFocus = true
        NSApp.activate(ignoringOtherApps: true)
        panel?.makeKeyAndOrderFront(nil)
        refreshMouseHitTestNow()
    }

    func closeQuickChat() {
        quickChatNoticeWorkItem?.cancel(); quickChatNoticeWorkItem = nil
        if isQuickChatOpen { isQuickChatOpen = false }
        if quickChatError != nil { quickChatError = nil }
        if quickChatNotice != nil { quickChatNotice = nil }
        panel?.allowKeyFocus = false
        panel?.resignKey()
        refreshMouseHitTestNow()
    }

    func toggleActivityStack() {
        if isContextMenuOpen { isContextMenuOpen = false }
        if settings.stashedEdge != nil { unstashFromEdge() }
        let willOpen = !isActivityStackOpen
        if willOpen && isQuickChatOpen {
            closeQuickChat()
        }
        withAnimation(.spring(response: 0.28, dampingFraction: 0.82)) {
            isActivityStackOpen = willOpen
        }
    }

    func attachDroppedFileURLs(_ urls: [URL]) {
        guard !urls.isEmpty, isOverlayVisible else { return }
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
        guard !quickChatSending else { return }
        let text = quickChatDraft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty || !quickChatAttachments.isEmpty else { return }
        let attachments = quickChatAttachments
        quickChatSending = true
        quickChatError = nil
        quickChatNotice = nil
        quickChatNoticeWorkItem?.cancel(); quickChatNoticeWorkItem = nil

        Task { @MainActor [weak self] in
            guard let self else { return }
            let result = await self.bridge.createQuickChat(prompt: text, attachments: attachments)
            self.quickChatSending = false
            switch result {
            case .success(let sid):
                self.quickChatDraft = ""
                self.quickChatAttachments = []
                if sid == "clipboard-fallback" {
                    self.quickChatNotice = self.bridge.latestBridgeNotice ?? "已复制内容并唤起 DeepSeek Harness"
                    let item = DispatchWorkItem { [weak self] in
                        MainActor.assumeIsolated {
                            self?.quickChatNoticeWorkItem = nil
                            self?.closeQuickChat()
                        }
                    }
                    self.quickChatNoticeWorkItem = item
                    DispatchQueue.main.asyncAfter(deadline: .now() + 1.2, execute: item)
                } else {
                    self.closeQuickChat()
                    if self.isOverlayVisible {
                        self.isActivityStackOpen = true
                        self.triggerTransientAnimation(.jumping, duration: 0.9)
                    }
                }
            case .failure(let err):
                self.quickChatError = err.localizedDescription
            }
        }
    }

    func captureAppshotForQuickChat() {
        guard !isCapturingAppshot else { return }
        isCapturingAppshot = true
        quickChatError = nil
        Task { @MainActor [weak self] in
            guard let self else { return }
            defer { self.isCapturingAppshot = false }
            if let shot = await self.bridge.captureAppshot() {
                if !self.quickChatAttachments.contains(where: { $0.fileURL == shot.fileURL }) {
                    self.quickChatAttachments.append(shot)
                }
                if self.isOverlayVisible {
                    self.openQuickChat()
                }
            } else if self.isOverlayVisible && self.isQuickChatOpen {
                // Restore Quick Chat focus cleanly when user presses Esc to cancel screencapture
                self.openQuickChat()
            }
        }
    }

    func pickAttachmentFilesForQuickChat() {
        guard !isPickingAttachmentFile else { return }
        isPickingAttachmentFile = true
        mouseBurstTimer?.invalidate(); mouseBurstTimer = nil
        detachIdleMouseWakeTriggers()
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
                } else if self.isOverlayVisible && self.isQuickChatOpen {
                    self.openQuickChat()
                }
                if self.isOverlayVisible && !self.isPowerPaused {
                    self.armIdleMouseWakeTriggers()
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
        if isContextMenuOpen { isContextMenuOpen = false }
        if let existing = settingsWindow {
            NSApp.activate(ignoringOtherApps: true)
            existing.makeKeyAndOrderFront(nil)
            return
        }
        let hosting = NSHostingController(rootView: SettingsView(controller: self))
        let win = NSWindow(contentViewController: hosting)
        win.title = "DeepSeek 小鲸娘 · 设置"
        win.styleMask = [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView]
        win.setContentSize(NSSize(width: 580, height: 640))
        win.center()
        win.isReleasedWhenClosed = false
        if localMoveMonitor != nil {
            win.acceptsMouseMovedEvents = true
        }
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
            refreshAnimationLoop(force: false)
            return
        }
        if settings.stashedEdge != nil {
            unstashFromEdge()
            if isQuickChatOpen { closeQuickChat() }
            withAnimation(.spring(response: 0.28, dampingFraction: 0.82)) {
                isActivityStackOpen = true
            }
            return
        }
        let willOpen = !isActivityStackOpen
        if willOpen && isQuickChatOpen { closeQuickChat() }
        withAnimation(.spring(response: 0.28, dampingFraction: 0.82)) {
            isActivityStackOpen = willOpen
        }
        triggerTransientAnimation(.jumping, duration: 0.95)
        playPopSound()
    }

    func handlePetDoubleClick() {
        isTrackingPointer = false
        if isDragging { isDragging = false }
        didMoveDuringDrag = false
        if settings.stashedEdge != nil {
            unstashFromEdge()
            return
        }
        let targetSessionId = bridge.sessions.first(where: { !$0.isWelcomeCard })?.id
        bridge.openDeepSeekHarness(conversationId: targetSessionId)
    }

    func beginDrag(at mouseScreen: CGPoint) {
        guard let panel else { return }
        momentumTimer?.invalidate(); momentumTimer = nil
        mouseBurstTimer?.invalidate(); mouseBurstTimer = nil
        detachIdleMouseWakeTriggers()

        dismissedContextMenuOnMouseDown = isContextMenuOpen
        if isContextMenuOpen { isContextMenuOpen = false }
        isHoveringPet = false
        panel.ignoresMouseEvents = false
        isTrackingPointer = true
        didMoveDuringDrag = false
        dragStartMouseScreen = mouseScreen
        dragStartPanelOrigin = panel.frame.origin
        dragSamples = [(CACurrentMediaTime(), mouseScreen)]
        lastHeadingSwitchTime = 0
    }

    func updateDrag(at mouseScreen: CGPoint) {
        guard isTrackingPointer, let panel else { return }
        let now = CACurrentMediaTime()
        let dxTotal = mouseScreen.x - dragStartMouseScreen.x
        let dyTotal = mouseScreen.y - dragStartMouseScreen.y

        if !didMoveDuringDrag && hypot(dxTotal, dyTotal) > 3.5 {
            didMoveDuringDrag = true
            if !isDragging { isDragging = true }
            spritePresenter.setFloating(false)
            currentGazeCell = nil
            if isActivityStackOpen { isActivityStackOpen = false }
            if isQuickChatOpen { closeQuickChat() }
            if settings.stashedEdge != nil {
                suppressSettingsSave = true
                settings.stashedEdge = nil
                suppressSettingsSave = false
            }
        }

        guard didMoveDuringDrag else { return }

        panel.setFrameOrigin(NSPoint(
            x: round(dragStartPanelOrigin.x + dxTotal),
            y: round(dragStartPanelOrigin.y + dyTotal)
        ))

        dragSamples.append((now, mouseScreen))
        while dragSamples.count > 8 || (dragSamples.count > 2 && now - dragSamples[0].t > 0.09) {
            dragSamples.removeFirst()
        }

        if (now - lastHeadingSwitchTime) >= 0.055 {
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

    func cancelDragFromInteraction() {
        guard isTrackingPointer else { return }
        let moved = didMoveDuringDrag
        isTrackingPointer = false
        if isDragging { isDragging = false }
        didMoveDuringDrag = false
        dismissedContextMenuOnMouseDown = false
        directionalDragHeading = nil
        dragSamples.removeAll()
        if moved, let panel {
            panel.setFrameOrigin(dragStartPanelOrigin)
            clampPanelToVisibleScreen()
        }
        refreshAnimationLoop(force: false)
        if isOverlayVisible && !isPowerPaused {
            armIdleMouseWakeTriggers()
            refreshMouseHitTestNow()
        }
    }

    func endDrag(at mouseScreen: CGPoint, onTap: (() -> Void)? = nil) {
        guard isTrackingPointer else { return }
        isTrackingPointer = false
        if isDragging { isDragging = false }
        isHoveringPet = false
        let wasContextMenuTap = dismissedContextMenuOnMouseDown
        dismissedContextMenuOnMouseDown = false

        guard didMoveDuringDrag else {
            directionalDragHeading = nil
            dragSamples.removeAll()
            if wasContextMenuTap {
                refreshAnimationLoop(force: false)
            } else if let onTap {
                onTap()
                refreshAnimationLoop(force: false)
            } else {
                handlePetClick()
            }
            if isOverlayVisible && !isPowerPaused {
                armIdleMouseWakeTriggers()
                refreshMouseHitTestNow()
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
            scheduleDebouncedSettingsSave()
            refreshAnimationLoop(force: true)
            if isOverlayVisible && !isPowerPaused {
                armIdleMouseWakeTriggers()
                refreshMouseHitTestNow()
            }
            return
        }

        if settings.throwPhysicsEnabled && hypot(releaseVel.dx, releaseVel.dy) > 220 {
            startThrowMomentum(initialVelocity: releaseVel)
        } else {
            directionalDragHeading = nil
            clampPanelToVisibleScreen()
            persistCurrentPosition()
            refreshAnimationLoop(force: true)
            if isOverlayVisible && !isPowerPaused {
                armIdleMouseWakeTriggers()
                refreshMouseHitTestNow()
            }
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
        guard let panel else { return }
        let vx = initialVelocity.dx.isFinite ? initialVelocity.dx : 0
        let vy = initialVelocity.dy.isFinite ? initialVelocity.dy : 0
        momentumOrigin = panel.frame.origin
        momentumVX = max(-2000, min(2000, vx))
        momentumVY = max(-2000, min(2000, vy))
        let now = CACurrentMediaTime()
        momentumStartTime = now
        lastMomentumTickTime = now
        spritePresenter.setFloating(false)
        mouseBurstTimer?.invalidate(); mouseBurstTimer = nil
        detachIdleMouseWakeTriggers()

        momentumTimer?.invalidate()
        let stepInterval = 1.0 / 60.0 // Cap WindowServer frame IPC at 60Hz (zero visual loss for 12fps sprite)
        let timer = Timer(timeInterval: stepInterval, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.stepThrowMomentum() }
        }
        timer.tolerance = 0.002
        RunLoop.main.add(timer, forMode: .common)
        momentumTimer = timer
    }

    private func finishThrowMomentum() {
        momentumTimer?.invalidate()
        momentumTimer = nil
        directionalDragHeading = nil
        clampPanelToVisibleScreen()
        persistCurrentPosition()
        refreshAnimationLoop(force: true)
        if isOverlayVisible && !isPowerPaused {
            armIdleMouseWakeTriggers()
            refreshMouseHitTestNow()
        }
    }

    private func stepThrowMomentum() {
        guard let panel else {
            momentumTimer?.invalidate()
            momentumTimer = nil
            return
        }
        let now = CACurrentMediaTime()
        if !momentumVX.isFinite || !momentumVY.isFinite || (now - momentumStartTime) > 3.5 {
            finishThrowMomentum()
            return
        }
        let dt = CGFloat(min(0.033, max(0.004, now - lastMomentumTickTime)))
        lastMomentumTickTime = now

        momentumOrigin.x += momentumVX * dt
        momentumOrigin.y += momentumVY * dt

        var bounced = false
        if let screen = nearestScreen(for: mascotCenterInScreen()) ?? panel.screen ?? NSScreen.main {
            let bounds = panelBounds(for: screen)
            if momentumOrigin.x < bounds.minX {
                momentumOrigin.x = bounds.minX
                if momentumVX < 0 { momentumVX = -momentumVX * 0.42; bounced = true }
            } else if momentumOrigin.x > bounds.maxX {
                momentumOrigin.x = bounds.maxX
                if momentumVX > 0 { momentumVX = -momentumVX * 0.42; bounced = true }
            }
            if momentumOrigin.y < bounds.minY {
                momentumOrigin.y = bounds.minY
                if momentumVY < 0 { momentumVY = -momentumVY * 0.42; bounced = true }
            } else if momentumOrigin.y > bounds.maxY {
                momentumOrigin.y = bounds.maxY
                if momentumVY > 0 { momentumVY = -momentumVY * 0.42; bounced = true }
            }
        }

        let targetOrigin = NSPoint(x: round(momentumOrigin.x), y: round(momentumOrigin.y))
        if targetOrigin != panel.frame.origin {
            panel.setFrameOrigin(targetOrigin)
        }

        if bounced && hypot(momentumVX, momentumVY) > 55 {
            let deg = (atan2(momentumVX, momentumVY) * 180.0 / .pi + 360.0).truncatingRemainder(dividingBy: 360.0)
            let snapped = Int(round(deg / 45.0)) * 45 % 360
            if directionalDragHeading != snapped {
                directionalDragHeading = snapped
                refreshAnimationLoop(force: false)
            }
        }

        let decay = pow(0.0022, dt)
        momentumVX *= decay
        momentumVY *= decay

        if hypot(momentumVX, momentumVY) < 30 {
            finishThrowMomentum()
        }
    }

    private func snapStashedEdgeToCurrentScreen(_ edge: StashedEdge) {
        guard let panel else { return }
        updateQuadrantLayout()
        guard let screen = nearestScreen(for: mascotCenterInScreen()) ?? panel.screen ?? NSScreen.main ?? NSScreen.screens.first else {
            return
        }
        let full = screen.frame
        let bounds = panelBounds(for: screen)
        let mascotRect = mascotFrameInPanel()
        let clampedY = max(bounds.minY, min(bounds.maxY, panel.frame.origin.y))
        if hasAdjacentScreen(on: edge, of: screen, atY: clampedY + mascotRect.midY) {
            settings.stashedEdge = nil
            clampPanelToVisibleScreen()
            persistCurrentPosition()
            return
        }
        let targetX: CGFloat = (edge == .left)
            ? (full.minX - mascotRect.minX - mascotRect.width * 0.48)
            : (full.maxX - mascotRect.maxX + mascotRect.width * 0.48)
        panel.setFrameOrigin(CGPoint(x: targetX, y: clampedY))
    }

    private func hasAdjacentScreen(on edge: StashedEdge, of screen: NSScreen, atY y: CGFloat) -> Bool {
        let probeX: CGFloat = (edge == .left) ? (screen.frame.minX - 10) : (screen.frame.maxX + 10)
        let probe = CGPoint(x: probeX, y: y)
        return NSScreen.screens.contains { other in
            other != screen && other.frame.contains(probe)
        }
    }

    private func checkAndApplyEdgeStash() -> Bool {
        guard !settings.pureMiniMode,
              let panel,
              let screen = nearestScreen(for: mascotCenterInScreen()) ?? panel.screen ?? NSScreen.main else { return false }
        let full = screen.frame
        let bounds = panelBounds(for: screen)
        let clampedY = max(bounds.minY, min(bounds.maxY, panel.frame.origin.y))
        let mascotCenter = mascotCenterInScreen()
        let mascotRect = mascotFrameInPanel()

        if mascotCenter.x < full.minX + 26 && !hasAdjacentScreen(on: .left, of: screen, atY: mascotCenter.y) {
            if settings.stashedEdge != .left { settings.stashedEdge = .left }
            if isActivityStackOpen { isActivityStackOpen = false }
            if isQuickChatOpen { closeQuickChat() }
            let targetX = full.minX - mascotRect.minX - mascotRect.width * 0.48
            panel.setFrameOrigin(CGPoint(x: targetX, y: clampedY))
            persistCurrentPosition()
            return true
        } else if mascotCenter.x > full.maxX - 26 && !hasAdjacentScreen(on: .right, of: screen, atY: mascotCenter.y) {
            if settings.stashedEdge != .right { settings.stashedEdge = .right }
            if isActivityStackOpen { isActivityStackOpen = false }
            if isQuickChatOpen { closeQuickChat() }
            let targetX = full.maxX - mascotRect.maxX + mascotRect.width * 0.48
            panel.setFrameOrigin(CGPoint(x: targetX, y: clampedY))
            persistCurrentPosition()
            return true
        }
        if settings.stashedEdge != nil {
            settings.stashedEdge = nil
        }
        return false
    }

    func unstashFromEdge() {
        guard let panel, let edge = settings.stashedEdge else { return }
        updateQuadrantLayout()
        let screen = nearestScreen(for: mascotCenterInScreen()) ?? panel.screen ?? NSScreen.main ?? NSScreen.screens.first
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
        livePositionsByDisplay[key] = DisplayPosition(centerX: finalCenter.x, centerY: finalCenter.y)
        liveLastDisplayKey = key
        scheduleDebouncedSettingsSave()
        triggerTransientAnimation(.waving, duration: 1.1)
    }

    private func nearestScreen(for pt: CGPoint) -> NSScreen? {
        let screens = NSScreen.screens
        if let exact = screens.first(where: { $0.frame.contains(pt) }) {
            return exact
        }
        guard !screens.isEmpty, pt.x.isFinite, pt.y.isFinite else { return screens.first }
        var best: NSScreen? = nil
        var bestDistSq: CGFloat = .infinity
        for s in screens {
            let f = s.frame
            let cx = max(f.minX, min(f.maxX, pt.x))
            let cy = max(f.minY, min(f.maxY, pt.y))
            let dx = pt.x - cx
            let dy = pt.y - cy
            let dSq = dx * dx + dy * dy
            if dSq < bestDistSq {
                bestDistSq = dSq
                best = s
            }
        }
        return best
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
        guard let screen = nearestScreen(for: mascotCenterInScreen()) ?? panel.screen ?? NSScreen.main else { return }
        let bounds = panelBounds(for: screen)
        var origin = panel.frame.origin
        origin.x = max(bounds.minX, min(bounds.maxX, origin.x))
        origin.y = max(bounds.minY, min(bounds.maxY, origin.y))
        if origin != panel.frame.origin {
            panel.setFrameOrigin(origin)
        }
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
        let screen = nearestScreen(for: mascotCenterInScreen()) ?? panel.screen ?? NSScreen.main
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
            if isTrackingPointer { dragStartPanelOrigin.y += deltaY }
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
        if let saved = livePositionsByDisplay[key] {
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
        let key = displayKey(for: nearestScreen(for: center) ?? panel.screen ?? NSScreen.main)
        let nextPos = DisplayPosition(centerX: center.x, centerY: center.y)
        if livePositionsByDisplay[key] != nextPos || liveLastDisplayKey != key {
            livePositionsByDisplay[key] = nextPos
            liveLastDisplayKey = key
            scheduleDebouncedSettingsSave()
        }
    }

    // MARK: - Animation Loop, 16-Direction Gaze & Event-Driven Mouse Passthrough

    func triggerTransientAnimation(_ state: PetAnimationState, duration: TimeInterval) {
        guard isOverlayVisible, !isPowerPaused, !settings.pureMiniMode else { return }
        activeOverrideState = state
        overrideResetTimer?.invalidate()
        let timer = Timer(timeInterval: duration, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.overrideResetTimer = nil
                self.activeOverrideState = nil
                self.refreshAnimationLoop(force: true)
            }
        }
        timer.tolerance = min(0.2, duration * 0.1)
        RunLoop.main.add(timer, forMode: .common)
        overrideResetTimer = timer
        refreshAnimationLoop(force: true)
    }

    private func scheduleHoverJumpLimitTimerIfNeeded() {
        hoverJumpLimitTimer?.invalidate()
        hoverJumpLimitTimer = nil
        guard isOverlayVisible, !isPowerPaused, settings.hoverJumpEnabled, settings.stashedEdge == nil else { return }
        let timer = Timer(timeInterval: 8.0, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.hoverJumpLimitTimer = nil
                self.hoverJumpExpired = true
                self.refreshAnimationLoop(force: true)
            }
        }
        timer.tolerance = 0.8
        RunLoop.main.add(timer, forMode: .common)
        hoverJumpLimitTimer = timer
    }

    private func resetCelebrationWindow(for state: PetAnimationState) {
        guard isOverlayVisible, !isPowerPaused, !settings.pureMiniMode else { return }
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

    private func syncCelebrationStateIfNeeded() {
        let agg = bridge.aggregatePetState
        if agg == .review || agg == .failed {
            if lastCelebrationState != agg || (!celebrationExpired && celebrationLimitTimer == nil) {
                resetCelebrationWindow(for: agg)
            }
        } else if lastCelebrationState != nil {
            lastCelebrationState = nil
            celebrationExpired = false
            celebrationLimitTimer?.invalidate()
            celebrationLimitTimer = nil
        }
    }

    var effectiveAnimationState: PetAnimationState {
        if let override = activeOverrideState { return override }
        if isHoveringPet && !hoverJumpExpired && settings.hoverJumpEnabled && settings.stashedEdge == nil && !isDragging && !isContextMenuOpen {
            return .jumping
        }
        let agg = bridge.aggregatePetState
        if (agg == .review || agg == .failed) && lastCelebrationState == agg && celebrationExpired {
            return .idle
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
            && !isTrackingPointer
            && momentumTimer == nil
            && effectiveAnimationState == .idle
    }

    private func detachIdleMouseWakeTriggers() {
        if let m = globalMoveMonitor { NSEvent.removeMonitor(m); globalMoveMonitor = nil }
        if let m = localMoveMonitor { NSEvent.removeMonitor(m); localMoveMonitor = nil }
        panel?.acceptsMouseMovedEvents = false
        settingsWindow?.acceptsMouseMovedEvents = false
    }

    private func armIdleMouseWakeTriggers() {
        guard !isPowerPaused, isOverlayVisible, !isTrackingPointer, !isDragging, momentumTimer == nil, !isPickingAttachmentFile else { return }
        panel?.acceptsMouseMovedEvents = true
        settingsWindow?.acceptsMouseMovedEvents = true
        if globalMoveMonitor == nil {
            globalMoveMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.mouseMoved, .leftMouseDragged]) { [weak self] _ in
                MainActor.assumeIsolated { self?.onMouseActivityDetected() }
            }
        }
        if localMoveMonitor == nil {
            localMoveMonitor = NSEvent.addLocalMonitorForEvents(matching: [.mouseMoved, .leftMouseDragged]) { [weak self] event in
                MainActor.assumeIsolated { self?.onMouseActivityDetected() }
                return event
            }
        }
    }

    private func detachMouseMonitors() {
        mouseBurstTimer?.invalidate()
        mouseBurstTimer = nil
        detachIdleMouseWakeTriggers()
        if let m = globalClickMonitor { NSEvent.removeMonitor(m); globalClickMonitor = nil }
        if let m = localClickMonitor { NSEvent.removeMonitor(m); localClickMonitor = nil }
    }

    /// Hybrid Burst-Detach mouse monitoring (0 idle wakeups/hr, works across our own Settings/QuickChat windows too!)
    private func startMouseTrackingAndGlobalMonitors() {
        guard !isPowerPaused, isOverlayVisible else { return }
        if mouseBurstTimer == nil {
            armIdleMouseWakeTriggers()
        }
        syncOutsideClickMonitors()
        tickMouseTrackingAndPassthrough()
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
        guard isOverlayVisible, !isPowerPaused, !isTrackingPointer, !isDragging, momentumTimer == nil, !isPickingAttachmentFile else {
            detachIdleMouseWakeTriggers()
            return
        }
        detachIdleMouseWakeTriggers()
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

    private func distanceToRect(_ pt: CGPoint, _ rect: CGRect) -> CGFloat {
        let cx = max(rect.minX, min(rect.maxX, pt.x))
        let cy = max(rect.minY, min(rect.maxY, pt.y))
        return hypot(pt.x - cx, pt.y - cy)
    }

    private func scheduleNextMouseBurstPoll() {
        mouseBurstTimer?.invalidate()
        mouseBurstTimer = nil
        guard isOverlayVisible, !isPowerPaused, !isTrackingPointer, !isDragging, momentumTimer == nil, !isPickingAttachmentFile else {
            return
        }
        let mouseScreen = NSEvent.mouseLocation
        let nearActive = isCursorNearActiveRegions(mouseScreen) || isFileDropTargeted
        let distToPanel = panel.map { distanceToRect(mouseScreen, $0.frame) } ?? .infinity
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
        } else if distToPanel <= 220 {
            interval = isLowPowerMode ? 0.12 : 0.08
        } else if needsFarGaze || needsFarProximity {
            interval = 0.15
        } else {
            interval = isLowPowerMode ? 0.60 : 0.40
        }

        let timer = Timer(timeInterval: interval, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                self.mouseBurstTimer = nil
                guard self.isOverlayVisible, !self.isPowerPaused, !self.isTrackingPointer, !self.isDragging, self.momentumTimer == nil, !self.isPickingAttachmentFile else {
                    return
                }
                let now = CACurrentMediaTime()
                let cur = NSEvent.mouseLocation
                if cur != self.lastTrackedMouseScreen {
                    self.lastMouseMovedTime = now
                    self.tickMouseTrackingAndPassthrough()
                }
                if now - self.lastMouseMovedTime >= 0.55 && !self.isFileDropTargeted {
                    self.armIdleMouseWakeTriggers()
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
        guard let panel, !isCapturingAppshot, !isPickingAttachmentFile else { return }
        if event.window !== panel {
            if !(event.window is NSOpenPanel) && isContextMenuOpen {
                isContextMenuOpen = false
            }
            return
        }
        let localPt = CGPoint(x: event.locationInWindow.x, y: panel.frame.height - event.locationInWindow.y)
        if isContextMenuOpen {
            let inMenu = interactiveRects["context-menu"]?.insetBy(dx: -4, dy: -4).contains(localPt) ?? false
            let inMascot = interactiveRects["pet-mascot"]?.contains(localPt) ?? false
            let inPureMiniPill = settings.pureMiniMode && (interactiveRects["mini-pill"]?.contains(localPt) ?? false)
            if !inMenu && !(inMascot || inPureMiniPill) {
                isContextMenuOpen = false
            }
        }
        if isQuickChatOpen {
            let inQuickChat = interactiveRects["quick-chat"]?.insetBy(dx: -4, dy: -4).contains(localPt) ?? false
            let inPill = interactiveRects["mini-pill"]?.insetBy(dx: -4, dy: -4).contains(localPt) ?? false
            let inApproval = interactiveRects["approval-banner"]?.insetBy(dx: -4, dy: -4).contains(localPt) ?? false
            if !inQuickChat && !inPill && !inApproval {
                closeQuickChat()
            }
        }
    }

    private func tickMouseTrackingAndPassthrough() {
        guard let panel, isOverlayVisible, !isPowerPaused else { return }
        if isPickingAttachmentFile {
            if !panel.ignoresMouseEvents { panel.ignoresMouseEvents = true }
            return
        }
        if isTrackingPointer || isDragging || momentumTimer != nil {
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
        let shouldAccept = isTrackingPointer || isDragging || isFileDropTargeted || insideAny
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
        syncCelebrationStateIfNeeded()
        if isLowPowerMode || !settings.gazeTrackingEnabled {
            currentGazeCell = nil
        }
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

        currentGazeCell = nil

        if !force && key == currentLoopKey && frameTimer != nil { return }
        currentLoopKey = key
        frameSequence = frames
        frameIndex = 0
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
        guard frameSequence.count > 1 else { return }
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
        guard settings.soundEffectsEnabled, settings.visibilityMode != .hidden, !isDeviceInactiveOrLocked else { return }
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
        guard settings.soundEffectsEnabled, settings.visibilityMode != .hidden, !isDeviceInactiveOrLocked else { return }
        NSSound(named: NSSound.Name("Pop"))?.play()
    }
}
