import SwiftUI
import AppKit
import UniformTypeIdentifiers

// MARK: - Non-actor NSItemProvider loader (prevents Swift 6 MainActor crash on XPC drop queues)

private enum FileDropLoader {
    static func loadFileURLs(from providers: [NSItemProvider], completion: @escaping @Sendable ([URL]) -> Void) {
        let matching = providers.filter { $0.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) }
        guard !matching.isEmpty else {
            completion([])
            return
        }
        final class Collector: @unchecked Sendable {
            private let lock = NSLock()
            private var urls: [URL] = []
            func append(_ url: URL) {
                lock.lock(); defer { lock.unlock() }
                urls.append(url)
            }
            func snapshot() -> [URL] {
                lock.lock(); defer { lock.unlock() }
                return urls
            }
        }
        let collector = Collector()
        let group = DispatchGroup()
        for provider in matching {
            group.enter()
            provider.loadItem(forTypeIdentifier: UTType.fileURL.identifier, options: nil) { item, _ in
                defer { group.leave() }
                let rawURL: URL? = {
                    if let data = item as? Data {
                        return URL(dataRepresentation: data, relativeTo: nil)
                    }
                    if let url = item as? URL { return url }
                    if let str = item as? String { return URL(string: str) ?? URL(fileURLWithPath: str) }
                    if let nsStr = item as? NSString {
                        let s = nsStr as String
                        return URL(string: s) ?? URL(fileURLWithPath: s)
                    }
                    return nil
                }()
                guard let rawURL, rawURL.isFileURL else { return }
                let normalized = ((rawURL as NSURL).filePathURL ?? rawURL).standardizedFileURL
                if FileManager.default.fileExists(atPath: normalized.path) {
                    collector.append(normalized)
                }
            }
        }
        group.notify(queue: .main) {
            completion(collector.snapshot())
        }
    }
}

private struct InteractiveRectKey: PreferenceKey {
    static let defaultValue: [String: CGRect] = [:]
    static func reduce(value: inout [String: CGRect], nextValue: () -> [String: CGRect]) {
        value.merge(nextValue(), uniquingKeysWith: { _, new in new })
    }
}

private extension View {
    func trackInteractiveRect(_ id: String) -> some View {
        background(
            GeometryReader { geo in
                Color.clear.preference(
                    key: InteractiveRectKey.self,
                    value: [id: geo.frame(in: .named("overlayCanvas"))]
                )
            }
        )
    }
}

// MARK: - Translucent Liquid Glass Surface

struct GlassSurface: NSViewRepresentable {
    var material: NSVisualEffectView.Material = .underWindowBackground
    var cornerRadius: CGFloat = 20
    var alpha: CGFloat = 0.86

    func makeNSView(context: Context) -> NSVisualEffectView {
        let v = NSVisualEffectView()
        v.material = material
        v.blendingMode = .behindWindow
        v.state = .active
        v.alphaValue = alpha
        v.wantsLayer = true
        v.layer?.cornerRadius = cornerRadius
        v.layer?.masksToBounds = true
        return v
    }

    func updateNSView(_ nsView: NSVisualEffectView, context: Context) {
        if nsView.material != material { nsView.material = material }
        if abs(nsView.alphaValue - alpha) > 0.005 { nsView.alphaValue = alpha }
        if nsView.layer?.cornerRadius != cornerRadius { nsView.layer?.cornerRadius = cornerRadius }
    }
}

private struct LiquidGlassCardBackground: View {
    @Environment(\.colorScheme) private var colorScheme
    var cornerRadius: CGFloat = 18
    var tintOpacity: Double = 0.24
    var borderTint: Color = .white
    var useLiveBlur: Bool = true
    var shadowRadius: CGFloat = 14
    var shadowY: CGFloat = 6

    private var topBorderOpacity: Double {
        if borderTint == .white {
            return colorScheme == .dark ? 0.24 : 0.68
        }
        return colorScheme == .dark ? 0.55 : 0.72
    }

    private var bottomBorderOpacity: Double {
        if borderTint == .white {
            return colorScheme == .dark ? 0.08 : 0.22
        }
        return 0.24
    }

    var body: some View {
        ZStack {
            RoundedRectangle(cornerRadius: cornerRadius)
                .fill(Color(nsColor: .windowBackgroundColor).opacity(useLiveBlur ? 0.005 : min(0.88, tintOpacity + 0.50)))
                .shadow(color: .black.opacity(colorScheme == .dark ? 0.34 : 0.13), radius: shadowRadius, x: 0, y: shadowY)
            if useLiveBlur {
                GlassSurface(
                    material: .hudWindow,
                    cornerRadius: cornerRadius,
                    alpha: CGFloat(min(0.95, max(0.55, 0.58 + tintOpacity * 0.65)))
                )
                RoundedRectangle(cornerRadius: cornerRadius)
                    .fill(Color(nsColor: .windowBackgroundColor).opacity(tintOpacity))
            }
        }
        .overlay(
            RoundedRectangle(cornerRadius: cornerRadius)
                .stroke(
                    LinearGradient(
                        colors: [borderTint.opacity(topBorderOpacity), borderTint.opacity(bottomBorderOpacity)],
                        startPoint: .topLeading,
                        endPoint: .bottomTrailing
                    ),
                    lineWidth: 1
                )
        )
    }
}

// MARK: - Native AppKit Modal Drag Overlay (Zero-Lag, Never Loses Grip)

struct PetInteractionOverlay: NSViewRepresentable {
    var enableDrag: Bool = true
    var enableDoubleClick: Bool = true
    var toolTipText: String? = nil
    var onBeginDrag: (CGPoint) -> Void
    var onUpdateDrag: (CGPoint) -> Void
    var onEndDrag: (CGPoint, CGPoint, CGSize) -> Void
    var onCancelDrag: (() -> Void)? = nil
    var onRightClick: () -> Void
    var onDoubleClick: () -> Void

    func makeNSView(context: Context) -> InteractionNSView {
        let v = InteractionNSView()
        updateNSView(v, context: context)
        return v
    }

    func updateNSView(_ nsView: InteractionNSView, context: Context) {
        nsView.enableDrag = enableDrag
        nsView.enableDoubleClick = enableDoubleClick
        if nsView.toolTip != toolTipText { nsView.toolTip = toolTipText }
        nsView.onBeginDrag = onBeginDrag
        nsView.onUpdateDrag = onUpdateDrag
        nsView.onEndDrag = onEndDrag
        nsView.onCancelDrag = onCancelDrag
        nsView.onRightClick = onRightClick
        nsView.onDoubleClick = onDoubleClick
    }

    final class InteractionNSView: NSView {
        var enableDrag: Bool = true
        var enableDoubleClick: Bool = true
        var onBeginDrag: ((CGPoint) -> Void)?
        var onUpdateDrag: ((CGPoint) -> Void)?
        var onEndDrag: ((CGPoint, CGPoint, CGSize) -> Void)?
        var onCancelDrag: (() -> Void)?
        var onRightClick: (() -> Void)?
        var onDoubleClick: (() -> Void)?

        override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }

        override func hitTest(_ point: NSPoint) -> NSView? {
            guard enableDrag else { return nil }
            return super.hitTest(point)
        }

        override func rightMouseDown(with event: NSEvent) {
            onRightClick?()
        }

        override func mouseDown(with event: NSEvent) {
            if enableDoubleClick && event.clickCount == 2 {
                onDoubleClick?()
                return
            }
            guard enableDrag, let win = self.window else {
                super.mouseDown(with: event)
                return
            }
            let localStart = convert(event.locationInWindow, from: nil)
            let boundsSize = self.bounds.size
            let endHandler = self.onEndDrag
            let cancelHandler = self.onCancelDrag
            var didFinish = false
            defer {
                if !didFinish {
                    endHandler?(NSEvent.mouseLocation, localStart, boundsSize)
                }
            }

            onBeginDrag?(NSEvent.mouseLocation)

            var keepTracking = true
            while keepTracking {
                if !win.isVisible || (NSEvent.pressedMouseButtons & 1) == 0 {
                    didFinish = true
                    endHandler?(NSEvent.mouseLocation, localStart, boundsSize)
                    break
                }
                var endedThisSlice = false
                win.trackEvents(
                    matching: [.leftMouseDragged, .leftMouseUp, .keyDown, .rightMouseDown, .applicationDefined],
                    timeout: 0.20,
                    mode: .eventTracking
                ) { [weak self] nextEvent, stop in
                    guard let nextEvent else {
                        stop.pointee = true
                        return
                    }
                    let pt = NSEvent.mouseLocation
                    switch nextEvent.type {
                    case .leftMouseDragged:
                        self?.onUpdateDrag?(pt)
                    case .leftMouseUp:
                        didFinish = true
                        endedThisSlice = true
                        keepTracking = false
                        endHandler?(pt, localStart, boundsSize)
                        stop.pointee = true
                    case .keyDown where nextEvent.keyCode == 53, .rightMouseDown, .applicationDefined:
                        didFinish = true
                        endedThisSlice = true
                        keepTracking = false
                        if let cancelHandler {
                            cancelHandler()
                        } else {
                            endHandler?(pt, localStart, boundsSize)
                        }
                        stop.pointee = true
                    default:
                        break
                    }
                }
                if endedThisSlice { break }
            }
        }
    }
}

// MARK: - Zero-CPU CoreAnimation Pixel Sprite Layer (Direct CALayer Presenter, 0 SwiftUI rebuilds!)

private struct SpriteMascotLayerView: NSViewRepresentable {
    let presenter: SpriteFramePresenter

    func makeNSView(context: Context) -> MascotCanvasNSView {
        let view = MascotCanvasNSView()
        presenter.attach(layer: view.spriteLayer)
        return view
    }

    func updateNSView(_ nsView: MascotCanvasNSView, context: Context) {
        presenter.attach(layer: nsView.spriteLayer)
    }

    final class MascotCanvasNSView: NSView {
        let spriteLayer = CALayer()

        override init(frame frameRect: NSRect) {
            super.init(frame: frameRect)
            wantsLayer = true
            layer?.masksToBounds = false
            spriteLayer.contentsGravity = .resizeAspect
            spriteLayer.magnificationFilter = .nearest
            spriteLayer.minificationFilter = .nearest
            spriteLayer.shadowColor = NSColor.black.cgColor
            spriteLayer.shadowOpacity = 0.16
            spriteLayer.shadowRadius = 6
            spriteLayer.shadowOffset = CGSize(width: 0, height: -4)
            layer?.addSublayer(spriteLayer)
        }

        required init?(coder: NSCoder) { fatalError() }

        override func layout() {
            super.layout()
            CATransaction.begin()
            CATransaction.setDisableActions(true)
            spriteLayer.frame = bounds
            // Explicit oval shadowPath eliminates offscreen alpha-channel Gaussian blur pass!
            let shadowRect = CGRect(
                x: bounds.width * 0.22,
                y: 2,
                width: bounds.width * 0.56,
                height: max(8, bounds.height * 0.10)
            )
            spriteLayer.shadowPath = CGPath(ellipseIn: shadowRect, transform: nil)
            CATransaction.commit()
        }
    }
}

struct OverlayRootView: View {
    @ObservedObject var controller: PetOverlayController
    @ObservedObject var bridge: DshBridge
    @State private var isMascotDropTargeted = false
    @State private var isPillDropTargeted = false

    init(controller: PetOverlayController) {
        self.controller = controller
        self.bridge = controller.bridge
    }

    private var maxAuxiliaryHeight: CGFloat {
        let mascotAndPillHeight: CGFloat = controller.settings.pureMiniMode
            ? 40
            : (CGFloat(controller.settings.mascotHeightPx) + 46)
        return max(140, PetOverlayController.canvasHeight - mascotAndPillHeight - 48)
    }

    var body: some View {
        ZStack(alignment: controller.expandsUpward ? .bottom : .top) {
            Color.clear
            VStack(spacing: 8) {
                if controller.expandsUpward {
                    Spacer(minLength: 0)
                        .layoutPriority(-1)
                    auxiliarySurfaces
                    petAndPillStack
                        .zIndex(controller.isContextMenuOpen ? 10 : 0)
                } else {
                    petAndPillStack
                        .zIndex(controller.isContextMenuOpen ? 10 : 0)
                    auxiliarySurfaces
                    Spacer(minLength: 0)
                        .layoutPriority(-1)
                }
            }
            .padding(.vertical, 16)
            .padding(.horizontal, 14)
        }
        .frame(width: PetOverlayController.canvasWidth, height: PetOverlayController.canvasHeight)
        .coordinateSpace(name: "overlayCanvas")
        .onPreferenceChange(InteractiveRectKey.self) { rects in
            controller.interactiveRects = rects
            controller.refreshMouseHitTestNow()
        }
        .onChange(of: bridge.sessions) { _, _ in
            controller.refreshAnimationLoop(force: false)
        }
        .onChange(of: bridge.pendingApprovals) { _, _ in
            controller.refreshAnimationLoop(force: false)
        }
        .onChange(of: isMascotDropTargeted) { _, _ in
            let combined = isMascotDropTargeted || isPillDropTargeted
            if controller.isFileDropTargeted != combined {
                controller.isFileDropTargeted = combined
            }
        }
        .onChange(of: isPillDropTargeted) { _, _ in
            let combined = isMascotDropTargeted || isPillDropTargeted
            if controller.isFileDropTargeted != combined {
                controller.isFileDropTargeted = combined
            }
        }
        .onChange(of: controller.isFileDropTargeted) { _, targeted in
            if !targeted {
                if isMascotDropTargeted { isMascotDropTargeted = false }
                if isPillDropTargeted { isPillDropTargeted = false }
            }
        }
    }

    @ViewBuilder
    private var auxiliarySurfaces: some View {
        let auxBudget = maxAuxiliaryHeight
        let approvalBudget: CGFloat = controller.isQuickChatOpen ? max(110, auxBudget - 128) : auxBudget

        VStack(spacing: 8) {
            if !bridge.pendingApprovals.isEmpty && !controller.isActivityStackOpen {
                let approvalCards = VStack(spacing: 6) {
                    ForEach(bridge.pendingApprovals) { req in
                        ApprovalReviewCard(request: req, controller: controller)
                    }
                }
                .padding(8)

                Group {
                    ViewThatFits(in: .vertical) {
                        approvalCards.fixedSize(horizontal: false, vertical: true)
                        ScrollView { approvalCards }
                    }
                    .frame(maxHeight: approvalBudget)
                }
                .frame(width: 344)
                .background(
                    LiquidGlassCardBackground(
                        cornerRadius: 18,
                        tintOpacity: controller.settings.glassTintOpacity,
                        borderTint: .orange,
                        useLiveBlur: !controller.isLowPowerMode,
                        shadowRadius: 14,
                        shadowY: 5
                    )
                )
                .trackInteractiveRect("approval-banner")
                .transition(.opacity.combined(with: .scale(scale: 0.94, anchor: controller.expandsUpward ? .bottom : .top)))
            }

            if controller.isActivityStackOpen {
                ActivityStackView(controller: controller, maxHeight: auxBudget)
                    .trackInteractiveRect("activity-stack")
                    .transition(.asymmetric(
                        insertion: .opacity.combined(with: .scale(scale: 0.94, anchor: controller.expandsUpward ? .bottom : .top)),
                        removal: .opacity.combined(with: .scale(scale: 0.96))
                    ))
            }

            if controller.isQuickChatOpen {
                QuickChatBarView(controller: controller)
                    .trackInteractiveRect("quick-chat")
                    .transition(.opacity.combined(with: .scale(scale: 0.95, anchor: controller.expandsUpward ? .bottom : .top)))
            }
        }
        .animation(.spring(response: 0.26, dampingFraction: 0.84), value: bridge.pendingApprovals.isEmpty)
        .animation(.spring(response: 0.26, dampingFraction: 0.84), value: controller.isActivityStackOpen)
        .animation(.spring(response: 0.26, dampingFraction: 0.84), value: controller.isQuickChatOpen)
    }

    private var petAndPillStack: some View {
        let isStashed = controller.settings.stashedEdge != nil
        let pillOpacity: Double = {
            if isStashed { return 0.0 }
            if !controller.settings.autoHidePillWhenFar { return 1.0 }
            if controller.isPointerNearPet || controller.isQuickChatOpen || controller.isActivityStackOpen || controller.settings.pureMiniMode {
                return 1.0
            }
            return 0.12
        }()

        return VStack(spacing: 6) {
            if !controller.settings.pureMiniMode {
                petMascotView
                    .trackInteractiveRect("pet-mascot")
                    .overlay(alignment: .bottomLeading) {
                        if controller.isContextMenuOpen && !isStashed {
                            // trackInteractiveRect BEFORE .offset so tracked rect matches true visual coords!
                            FloatingContextMenu(controller: controller)
                                .trackInteractiveRect("context-menu")
                                .offset(x: -74, y: -4)
                                .transition(.opacity.combined(with: .scale(scale: 0.92, anchor: .bottomTrailing)))
                        }
                    }
                    .animation(.spring(response: 0.2, dampingFraction: 0.82), value: controller.isContextMenuOpen)
            }

            if !isStashed {
                MiniControlPillView(controller: controller, bridge: bridge, useLiveBlur: pillOpacity > 0.15 && !controller.isLowPowerMode)
                    .opacity(pillOpacity)
                    .animation(.easeInOut(duration: 0.18), value: pillOpacity)
                    .trackInteractiveRect("mini-pill")
                    .overlay {
                        if controller.settings.pureMiniMode {
                            PetInteractionOverlay(
                                enableDrag: true,
                                enableDoubleClick: false,
                                toolTipText: "左键快捷对话 / 活动列表 · 拖拽移动 · 右键设置",
                                onBeginDrag: { pt in controller.beginDrag(at: pt) },
                                onUpdateDrag: { pt in controller.updateDrag(at: pt) },
                                onEndDrag: { pt, localPt, viewSize in
                                    controller.endDrag(at: pt) {
                                        if localPt.x < viewSize.width * 0.5 {
                                            controller.toggleQuickChat()
                                        } else {
                                            controller.toggleActivityStack()
                                        }
                                    }
                                },
                                onCancelDrag: { controller.cancelDragFromInteraction() },
                                onRightClick: {
                                    withAnimation(.spring(response: 0.2, dampingFraction: 0.82)) {
                                        controller.isContextMenuOpen.toggle()
                                    }
                                },
                                onDoubleClick: {}
                            )
                        }
                    }
                    .onDrop(of: [UTType.fileURL], isTargeted: $isPillDropTargeted) { providers in
                        guard !controller.quickChatSending else { return false }
                        let hasFile = providers.contains { $0.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) }
                        guard hasFile else { return false }
                        FileDropLoader.loadFileURLs(from: providers) { urls in
                            guard !urls.isEmpty else { return }
                            Task { @MainActor in
                                guard !controller.quickChatSending else { return }
                                controller.attachDroppedFileURLs(urls)
                            }
                        }
                        return true
                    }
                    .overlay {
                        if isPillDropTargeted && !controller.quickChatSending {
                            Capsule()
                                .strokeBorder(style: StrokeStyle(lineWidth: 2, dash: [5, 4]))
                                .foregroundStyle(Color.accentColor)
                                .background(Capsule().fill(Color.accentColor.opacity(0.14)))
                        }
                    }
                    .onDisappear {
                        if isPillDropTargeted { isPillDropTargeted = false }
                    }
                    .overlay(alignment: .topLeading) {
                        if controller.settings.pureMiniMode && controller.isContextMenuOpen {
                            // trackInteractiveRect BEFORE .offset and rendered inside .overlay so pill never jumps!
                            FloatingContextMenu(controller: controller)
                                .trackInteractiveRect("context-menu")
                                .offset(x: -36, y: controller.expandsUpward ? -96 : 48)
                                .transition(.opacity.combined(with: .scale(scale: 0.92, anchor: controller.expandsUpward ? .bottom : .top)))
                        }
                    }
                    .animation(.spring(response: 0.2, dampingFraction: 0.82), value: controller.isContextMenuOpen)
            } else if !controller.settings.pureMiniMode {
                // Keep exact 40pt pill placeholder while stashed so mascot stays at y=62 (0pt vertical jump!)
                Color.clear
                    .frame(width: 1, height: 40)
                    .allowsHitTesting(false)
            }
        }
    }

    private var petMascotView: some View {
        ZStack(alignment: .topTrailing) {
            SpriteMascotLayerView(presenter: controller.spritePresenter)
                .frame(width: CGFloat(controller.settings.mascotWidthPx), height: CGFloat(controller.settings.mascotHeightPx))
                .contentShape(Rectangle())
                .overlay(
                    PetInteractionOverlay(
                        enableDrag: true,
                        enableDoubleClick: true,
                        toolTipText: "点击展开活动 · 拖拽移动 · 双击唤起 DeepSeek Harness · 右键设置",
                        onBeginDrag: { pt in controller.beginDrag(at: pt) },
                        onUpdateDrag: { pt in controller.updateDrag(at: pt) },
                        onEndDrag: { pt, _, _ in controller.endDrag(at: pt) },
                        onCancelDrag: { controller.cancelDragFromInteraction() },
                        onRightClick: {
                            guard controller.settings.stashedEdge == nil else { return }
                            withAnimation(.spring(response: 0.2, dampingFraction: 0.82)) {
                                controller.isContextMenuOpen.toggle()
                            }
                        },
                        onDoubleClick: { controller.handlePetDoubleClick() }
                    )
                )
                .onHover { hovering in
                    controller.isHoveringPet = hovering
                    controller.refreshAnimationLoop(force: false)
                }
                .onDrop(of: [UTType.fileURL], isTargeted: $isMascotDropTargeted) { providers in
                    guard !controller.quickChatSending else { return false }
                    let hasFile = providers.contains { $0.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) }
                    guard hasFile else { return false }
                    FileDropLoader.loadFileURLs(from: providers) { urls in
                        guard !urls.isEmpty else { return }
                        Task { @MainActor in
                            guard !controller.quickChatSending else { return }
                            controller.attachDroppedFileURLs(urls)
                        }
                    }
                    return true
                }
                .overlay {
                    if isMascotDropTargeted && !controller.settings.pureMiniMode && !controller.quickChatSending {
                        RoundedRectangle(cornerRadius: 18)
                            .strokeBorder(style: StrokeStyle(lineWidth: 2, dash: [5, 4]))
                            .foregroundStyle(Color.accentColor)
                            .background(RoundedRectangle(cornerRadius: 18).fill(Color.accentColor.opacity(0.12)))
                            .overlay(
                                Text("松手附带文件")
                                    .font(.system(size: 11, weight: .semibold))
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 4)
                                    .background(Capsule().fill(.ultraThinMaterial))
                            )
                    }
                }
                .onDisappear {
                    if isMascotDropTargeted { isMascotDropTargeted = false }
                }

            if bridge.aggregatePetState != .idle && !controller.isDragging {
                let status: SessionStatus = {
                    switch bridge.aggregatePetState {
                    case .failed: return .failed
                    case .waiting: return .waiting
                    case .running: return .running
                    case .review: return .review
                    default: return .idle
                    }
                }()
                if status != .idle {
                    Circle()
                        .fill(status.color)
                        .frame(width: 11, height: 11)
                        .overlay(Circle().stroke(.white, lineWidth: 2))
                        .shadow(color: status.color.opacity(0.45), radius: 4)
                        .offset(x: -8, y: 12)
                }
            }
        }
    }
}

// MARK: - Context Menu

private struct FloatingContextMenu: View {
    @ObservedObject var controller: PetOverlayController

    var body: some View {
        VStack(alignment: .leading, spacing: 2) {
            ContextMenuButton(icon: "gearshape", title: "设置") {
                controller.openSettingsWindow()
            }
            ContextMenuButton(icon: "eye.slash", title: "隐藏迷你界面") {
                controller.hideOverlay(persistHiddenMode: true)
            }
        }
        .padding(.vertical, 8)
        .padding(.horizontal, 8)
        .frame(width: 172)
        .background(LiquidGlassCardBackground(cornerRadius: 18, tintOpacity: controller.settings.glassTintOpacity, useLiveBlur: !controller.isLowPowerMode))
    }
}

private struct ContextMenuButton: View {
    let icon: String
    let title: String
    let action: () -> Void
    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            HStack(spacing: 10) {
                Image(systemName: icon).font(.system(size: 14)).frame(width: 18)
                Text(title).font(.system(size: 14))
                Spacer()
            }
            .foregroundStyle(.primary)
            .padding(.horizontal, 10)
            .padding(.vertical, 8)
            .background(RoundedRectangle(cornerRadius: 10).fill(isHovered ? Color.primary.opacity(0.08) : Color.clear))
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { isHovered = $0 }
    }
}

// MARK: - Glassmorphic 2-Button Mini Pill ([ Quick Chat | Activity ])

private struct MiniControlPillView: View {
    @Environment(\.colorScheme) private var colorScheme
    @ObservedObject var controller: PetOverlayController
    @ObservedObject var bridge: DshBridge
    var useLiveBlur: Bool = true
    @State private var isActivityHovered = false

    var body: some View {
        HStack(spacing: 0) {
            PillIconButton(
                icon: "square.and.pencil",
                isActive: controller.isQuickChatOpen,
                activeTint: Color(red: 0.26, green: 0.48, blue: 1.0),
                helpText: "快捷对话 (⌥⇧Space)"
            ) {
                controller.toggleQuickChat()
            }

            Divider().frame(height: 18).opacity(0.35)

            Button {
                controller.toggleActivityStack()
            } label: {
                ZStack {
                    if !controller.isActivityStackOpen && bridge.unreadOrActiveCount > 0 {
                        Text("\(bridge.unreadOrActiveCount)")
                            .font(.system(size: 11, weight: .bold, design: .rounded))
                            .foregroundStyle(.white)
                            .frame(width: 20, height: 20)
                            .background(Circle().fill(badgeColor))
                    } else {
                        Image(systemName: chevronIconName)
                            .font(.system(size: 13, weight: .semibold))
                            .foregroundStyle(controller.isActivityStackOpen ? Color.accentColor : .primary)
                    }
                }
                .frame(width: 44, height: 36)
                .background(
                    Capsule()
                        .fill(controller.isActivityStackOpen ? Color.accentColor.opacity(0.14) : (isActivityHovered ? Color.primary.opacity(0.06) : Color.clear))
                        .padding(3)
                )
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help(controller.isActivityStackOpen ? "收起活动通知" : "展开活动通知")
            .onHover { isActivityHovered = $0 }
        }
        .padding(.horizontal, 6)
        .frame(height: 40)
        .background(
            ZStack {
                Capsule()
                    .fill(Color(nsColor: .windowBackgroundColor).opacity(useLiveBlur ? 0.005 : min(0.85, controller.settings.glassTintOpacity + 0.45)))
                    .shadow(color: .black.opacity(colorScheme == .dark ? 0.32 : 0.11), radius: 12, x: 0, y: 5)
                if useLiveBlur {
                    GlassSurface(
                        material: .hudWindow,
                        cornerRadius: 20,
                        alpha: CGFloat(min(0.95, max(0.58, 0.62 + controller.settings.glassTintOpacity * 0.6)))
                    )
                    Capsule().fill(Color(nsColor: .windowBackgroundColor).opacity(controller.settings.glassTintOpacity))
                }
            }
        )
        .overlay(
            Capsule().stroke(
                LinearGradient(
                    colors: [.white.opacity(colorScheme == .dark ? 0.24 : 0.72), .white.opacity(colorScheme == .dark ? 0.08 : 0.24)],
                    startPoint: .topLeading,
                    endPoint: .bottomTrailing
                ),
                lineWidth: 1
            )
        )
    }

    private var chevronIconName: String {
        if controller.expandsUpward {
            return controller.isActivityStackOpen ? "chevron.down" : "chevron.up"
        }
        return controller.isActivityStackOpen ? "chevron.up" : "chevron.down"
    }

    private var badgeColor: Color {
        switch bridge.aggregatePetState {
        case .failed: return SessionStatus.failed.color
        case .waiting: return SessionStatus.waiting.color
        case .running: return SessionStatus.running.color
        default: return SessionStatus.review.color
        }
    }
}

private struct PillIconButton: View {
    let icon: String
    let isActive: Bool
    let activeTint: Color
    let helpText: String
    let action: () -> Void
    @State private var isHovered = false

    var body: some View {
        Button(action: action) {
            Image(systemName: icon)
                .font(.system(size: 14, weight: .medium))
                .foregroundStyle(isActive ? activeTint : .primary)
                .frame(width: 44, height: 36)
                .background(
                    Capsule()
                        .fill(isActive ? activeTint.opacity(0.14) : (isHovered ? Color.primary.opacity(0.06) : Color.clear))
                        .padding(3)
                )
                .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(helpText)
        .onHover { isHovered = $0 }
    }
}

// MARK: - Quick Chat Floating Bar

private struct QuickChatBarView: View {
    @ObservedObject var controller: PetOverlayController
    @FocusState private var isFocused: Bool
    @State private var isLocalDropTargeted = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !controller.quickChatAttachments.isEmpty {
                ScrollView(.horizontal, showsIndicators: false) {
                    HStack(spacing: 6) {
                        ForEach(controller.quickChatAttachments) { item in
                            HStack(spacing: 4) {
                                Image(systemName: item.isImage ? "photo" : "doc").font(.system(size: 10))
                                Text(item.displayName)
                                    .font(.system(size: 11))
                                    .lineLimit(1)
                                    .truncationMode(.middle)
                                    .frame(maxWidth: 180, alignment: .leading)
                                Button {
                                    controller.quickChatAttachments.removeAll(where: { $0.id == item.id })
                                    controller.quickChatError = nil
                                } label: {
                                    Image(systemName: "xmark.circle.fill").font(.system(size: 11)).foregroundStyle(.secondary)
                                }
                                .buttonStyle(.plain)
                                .disabled(controller.quickChatSending)
                                .help("移除附件")
                            }
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(Capsule().fill(Color.primary.opacity(0.08)))
                        }
                    }
                }
            }

            TextField("向 DeepSeek Harness 发送指令… (Enter 发送)", text: $controller.quickChatDraft, axis: .vertical)
                .textFieldStyle(.plain)
                .font(.system(size: 13))
                .lineLimit(1...4)
                .disabled(controller.quickChatSending)
                .focused($isFocused)
                .onSubmit {
                    if !controller.quickChatSending {
                        controller.submitQuickChat()
                    }
                }
                .onExitCommand { controller.closeQuickChat() }
                .onChange(of: controller.quickChatDraft) { _, _ in
                    if controller.quickChatError != nil { controller.quickChatError = nil }
                }

            if let notice = controller.quickChatNotice {
                Text(notice).font(.system(size: 11)).foregroundStyle(Color(red: 0.14, green: 0.68, blue: 0.38))
            }
            if let err = controller.quickChatError {
                Text(err).font(.system(size: 11)).foregroundStyle(.red)
            }

            HStack(spacing: 8) {
                Button { controller.captureAppshotForQuickChat() } label: {
                    Image(systemName: "camera.viewfinder").font(.system(size: 13)).foregroundStyle(.secondary).frame(width: 24, height: 24)
                }
                .buttonStyle(.plain)
                .disabled(controller.quickChatSending)
                .help("截取屏幕区域附带到对话 (Appshot)")

                Button { controller.pickAttachmentFilesForQuickChat() } label: {
                    Image(systemName: "paperclip").font(.system(size: 13)).foregroundStyle(.secondary).frame(width: 24, height: 24)
                }
                .buttonStyle(.plain)
                .disabled(controller.quickChatSending)
                .help("附加本地文件")

                Spacer()

                Button { controller.closeQuickChat() } label: {
                    Image(systemName: "xmark").font(.system(size: 11, weight: .semibold)).foregroundStyle(.secondary).frame(width: 22, height: 22)
                }
                .buttonStyle(.plain)
                .help("关闭")

                Button { controller.submitQuickChat() } label: {
                    if controller.quickChatSending {
                        ProgressView().controlSize(.small)
                    } else {
                        Image(systemName: "arrow.up.circle.fill")
                            .font(.system(size: 20))
                            .foregroundStyle(canSend ? Color(red: 0.26, green: 0.48, blue: 1.0) : Color.secondary.opacity(0.4))
                    }
                }
                .buttonStyle(.plain)
                .disabled(!canSend || controller.quickChatSending)
                .help("发送")
            }
        }
        .padding(12)
        .frame(width: 344)
        .background(LiquidGlassCardBackground(cornerRadius: 18, tintOpacity: controller.settings.glassTintOpacity, useLiveBlur: !controller.isLowPowerMode))
        .overlay {
            if isLocalDropTargeted && !controller.quickChatSending {
                RoundedRectangle(cornerRadius: 18)
                    .strokeBorder(style: StrokeStyle(lineWidth: 2, dash: [5, 4]))
                    .foregroundStyle(Color.accentColor)
            }
        }
        .onDrop(of: [UTType.fileURL], isTargeted: $isLocalDropTargeted) { providers in
            guard !controller.quickChatSending else { return false }
            let hasFile = providers.contains { $0.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) }
            guard hasFile else { return false }
            FileDropLoader.loadFileURLs(from: providers) { urls in
                guard !urls.isEmpty else { return }
                Task { @MainActor in
                    guard !controller.quickChatSending else { return }
                    controller.attachDroppedFileURLs(urls)
                }
            }
            return true
        }
        .onAppear {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { isFocused = true }
        }
        .onChange(of: controller.quickChatFocusToken) { _, _ in
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { isFocused = true }
        }
    }

    private var canSend: Bool {
        !controller.quickChatDraft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || !controller.quickChatAttachments.isEmpty
    }
}

// MARK: - Activity Stack (Real-Time Mirror of DeepSeek Harness Sessions)

private struct ActivityStackView: View {
    @ObservedObject var controller: PetOverlayController
    @ObservedObject var bridge: DshBridge
    let maxHeight: CGFloat
    @State private var timelineOrigin = Date()

    init(controller: PetOverlayController, maxHeight: CGFloat) {
        self.controller = controller
        self.bridge = controller.bridge
        self.maxHeight = maxHeight
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 4) {
                HStack(spacing: 6) {
                    Circle()
                        .fill(bridge.isConnectedToPlugin ? Color(red: 0.26, green: 0.48, blue: 1.0) : Color.orange)
                        .frame(width: 7, height: 7)
                    Text("DeepSeek Harness 活动")
                        .font(.system(size: 12, weight: .semibold))
                        .foregroundStyle(.primary)
                        .lineLimit(1)
                }
                Spacer()
                if bridge.isConnectedToPlugin {
                    Text("插件已直连")
                        .font(.system(size: 10, weight: .medium))
                        .foregroundStyle(Color(red: 0.22, green: 0.56, blue: 1.0))
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2)
                        .background(Capsule().fill(Color(red: 0.22, green: 0.56, blue: 1.0).opacity(0.12)))
                        .lineLimit(1)
                        .fixedSize(horizontal: true, vertical: false)
                }
                Button {
                    Task { await bridge.refreshStateFromPlugin() }
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .font(.system(size: 11))
                        .foregroundStyle(.secondary)
                        .frame(width: 22, height: 22)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("刷新会话")

                Button { controller.toggleActivityStack() } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundStyle(.secondary)
                        .frame(width: 22, height: 22)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("关闭")
            }
            .padding(.horizontal, 12)
            .padding(.top, 10)
            .padding(.bottom, 2)

            if bridge.sessions.isEmpty && bridge.pendingApprovals.isEmpty {
                VStack(spacing: 4) {
                    Text("暂无活跃任务")
                        .font(.system(size: 12, weight: .medium))
                        .foregroundStyle(.primary)
                    Text("点击快捷对话图标或按 ⌥⇧Space 随时发起新任务")
                        .font(.system(size: 11))
                        .foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 14)
            } else {
                let scrollMaxHeight = max(100, min(268, maxHeight - 40))
                if controller.isPowerPaused || !controller.isOverlayVisible {
                    activityListContent(referenceDate: Date(), scrollMaxHeight: scrollMaxHeight)
                } else {
                    TimelineView(.periodic(from: timelineOrigin, by: 30)) { timeline in
                        activityListContent(referenceDate: timeline.date, scrollMaxHeight: scrollMaxHeight)
                    }
                }
            }
        }
        .frame(width: 344)
        .background(LiquidGlassCardBackground(cornerRadius: 18, tintOpacity: controller.settings.glassTintOpacity, useLiveBlur: !controller.isLowPowerMode))
    }

    @ViewBuilder
    private func activityListContent(referenceDate: Date, scrollMaxHeight: CGFloat) -> some View {
        let listContent = VStack(spacing: 6) {
            ForEach(bridge.pendingApprovals) { req in
                ApprovalReviewCard(request: req, controller: controller)
            }
            ForEach(bridge.sessions) { item in
                ActivityCardRow(item: item, controller: controller, referenceDate: referenceDate)
            }
        }
        .padding(.horizontal, 8)
        .padding(.bottom, 8)

        ViewThatFits(in: .vertical) {
            listContent.fixedSize(horizontal: false, vertical: true)
            ScrollView { listContent }
        }
        .frame(maxHeight: scrollMaxHeight)
    }
}

private struct ActivityCardRow: View {
    @Environment(\.colorScheme) private var colorScheme
    let item: SessionActivity
    let controller: PetOverlayController
    let referenceDate: Date
    @State private var isHovered = false

    private var statusForeground: Color {
        if colorScheme == .light && item.status == .waiting {
            return Color(red: 0.78, green: 0.44, blue: 0.02)
        }
        if colorScheme == .light && item.status == .review {
            return Color(red: 0.08, green: 0.56, blue: 0.30)
        }
        return item.status.color
    }

    private var formattedRelativeTime: String {
        guard item.updatedAt != .distantPast, item.updatedAt.timeIntervalSince1970 > 0 else { return "刚刚" }
        let raw = referenceDate.timeIntervalSince(item.updatedAt)
        guard raw.isFinite else { return "刚刚" }
        let clamped = min(max(0.0, raw), Double(Int.max / 2))
        let delta = Int(clamped)
        if delta < 10 { return "刚刚" }
        if delta < 60 { return "\(delta)秒前" }
        if delta < 3600 { return "\(delta / 60)分钟前" }
        if delta < 86400 { return "\(delta / 3600)小时前" }
        return "\(delta / 86400)天前"
    }

    var body: some View {
        HStack(alignment: .center, spacing: 6) {
            Button {
                controller.isActivityStackOpen = false
                controller.bridge.openDeepSeekHarness(conversationId: item.id, title: item.title)
            } label: {
                VStack(alignment: .leading, spacing: 5) {
                    HStack(alignment: .center, spacing: 6) {
                        Circle().fill(item.status.color).frame(width: 8, height: 8)
                        Text(item.title).font(.system(size: 12.5, weight: .semibold)).foregroundStyle(.primary).lineLimit(1)
                        Spacer(minLength: 4)
                        Text(item.status.badgeTitleZH)
                            .font(.system(size: 10, weight: .semibold))
                            .foregroundStyle(statusForeground)
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(Capsule().fill(item.status.color.opacity(0.14)))
                    }
                    HStack(spacing: 4) {
                        Text(item.subtitle).font(.system(size: 11.5)).foregroundStyle(.secondary).lineLimit(1)
                        Spacer(minLength: 4)
                        Text(formattedRelativeTime)
                            .font(.system(size: 10))
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            Button {
                controller.bridge.toggleMuteSession(id: item.id)
            } label: {
                Image(systemName: item.isMuted ? "bell.slash" : "bell")
                    .font(.system(size: 10.5))
                    .foregroundStyle(item.isMuted ? .orange : .secondary)
                    .frame(width: 20, height: 20)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .opacity(item.isMuted || isHovered ? 1.0 : 0.0)
            .allowsHitTesting(item.isMuted || isHovered)
            .help(item.isMuted ? "取消静音" : "静音此会话")
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 8)
        .background(RoundedRectangle(cornerRadius: 12).fill(isHovered ? Color.primary.opacity(0.07) : Color.primary.opacity(0.035)))
        .onHover { isHovered = $0 }
    }
}

// MARK: - Approval Review Card (Direct Cordis approval/request Resolution!)

private struct ApprovalReviewCard: View {
    @Environment(\.colorScheme) private var colorScheme
    let request: PendingApprovalRequest
    let controller: PetOverlayController

    private var amberAccent: Color {
        colorScheme == .light ? Color(red: 0.78, green: 0.44, blue: 0.02) : .orange
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "exclamationmark.shield.fill")
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundStyle(amberAccent)
                Text(request.actionBadgeZH)
                    .font(.system(size: 11, weight: .bold))
                    .foregroundStyle(amberAccent)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .layoutPriority(1)
                Spacer(minLength: 4)
                Text(request.conversationTitle)
                    .font(.system(size: 10.5))
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
            }

            Text(request.detail)
                .font(.system(size: 11, design: .monospaced))
                .foregroundStyle(.primary)
                .lineLimit(3)
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.horizontal, 8)
                .padding(.vertical, 6)
                .background(RoundedRectangle(cornerRadius: 8).fill(Color.primary.opacity(0.06)))

            HStack(spacing: 6) {
                Button {
                    controller.bridge.resolveApproval(id: request.id, decision: "allow")
                    controller.triggerTransientAnimation(.jumping, duration: 0.7)
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "checkmark").font(.system(size: 10, weight: .bold))
                        Text(request.allowLabel).font(.system(size: 11.5, weight: .semibold))
                    }
                    .foregroundStyle(.white)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(Capsule().fill(Color(red: 0.14, green: 0.72, blue: 0.40)))
                }
                .buttonStyle(.plain)

                Button {
                    controller.bridge.resolveApproval(id: request.id, decision: "deny")
                } label: {
                    HStack(spacing: 3) {
                        Image(systemName: "xmark").font(.system(size: 10, weight: .bold))
                        Text(request.denyLabel).font(.system(size: 11.5, weight: .semibold))
                    }
                    .foregroundStyle(Color(red: 0.88, green: 0.24, blue: 0.24))
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(Capsule().fill(Color.red.opacity(0.12)))
                }
                .buttonStyle(.plain)

                Spacer(minLength: 2)

                Button {
                    controller.bridge.resolveApproval(id: request.id, decision: "open")
                } label: {
                    Image(systemName: "arrow.up.forward.app")
                        .font(.system(size: 12))
                        .foregroundStyle(.secondary)
                        .frame(width: 24, height: 24)
                        .background(Circle().fill(Color.primary.opacity(0.06)))
                }
                .buttonStyle(.plain)
                .help("在 DeepSeek Harness 主窗口查看")
            }
        }
        .padding(10)
        .background(RoundedRectangle(cornerRadius: 12).fill(Color.orange.opacity(0.09)))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(Color.orange.opacity(0.35), lineWidth: 1))
    }
}
