import SwiftUI
import AppKit

struct SettingsView: View {
    @ObservedObject var controller: PetOverlayController
    @ObservedObject var catalog: SpriteCatalog
    @ObservedObject var bridge: DshBridge

    @State private var importMessage: String? = nil
    @State private var importError: String? = nil
    @State private var petPendingDelete: PetDescriptor? = nil

    init(controller: PetOverlayController) {
        self.controller = controller
        self.catalog = controller.catalog
        self.bridge = controller.bridge
    }

    var body: some View {
        let clientActive = bridge.isConnectedToPlugin && bridge.isClientBridgeConnected
        let isHiddenMode = controller.settings.visibilityMode == .hidden

        ScrollView {
            VStack(alignment: .leading, spacing: 20) {
                HStack(spacing: 12) {
                    if let pet = controller.currentPet,
                       let cg = SpriteSheetCache.shared.previewCellImage(for: pet, row: 3, col: 1) {
                        Image(decorative: cg, scale: 1.0)
                            .interpolation(.none)
                            .resizable()
                            .aspectRatio(contentMode: .fit)
                            .frame(width: 54, height: 58)
                    }
                    VStack(alignment: .leading, spacing: 3) {
                        Text("DeepSeek 小鲸娘 · dsh-whale-pet")
                            .font(.system(size: 18, weight: .bold))
                        Text("DeepSeek Harness 原生桌面宠物插件 · 快捷对话 ⌥⇧Space")
                            .font(.system(size: 12))
                            .foregroundStyle(.secondary)
                    }
                    Spacer()
                }

                GroupBox("萌化小鲸娘皮肤与自定义图集（兼容 V1 / V2 / V3）") {
                    VStack(alignment: .leading, spacing: 12) {
                        LazyVGrid(columns: [GridItem(.adaptive(minimum: 120), spacing: 10)], spacing: 10) {
                            ForEach(catalog.pets) { pet in
                                PetCardItem(
                                    pet: pet,
                                    isSelected: !controller.settings.pureMiniMode && controller.currentPet?.id == pet.id,
                                    onSelect: {
                                        controller.settings.pureMiniMode = false
                                        controller.settings.selectedPetId = pet.id
                                        controller.refreshAnimationLoop(force: true)
                                        controller.triggerTransientAnimation(.waving, duration: 1.4)
                                    },
                                    onDelete: pet.isBuiltIn ? nil : {
                                        petPendingDelete = pet
                                    }
                                )
                            }

                            Button { controller.settings.pureMiniMode = true } label: {
                                VStack(spacing: 8) {
                                    Image(systemName: "capsule.inset.filled")
                                        .font(.system(size: 26))
                                        .foregroundStyle(.secondary)
                                        .frame(height: 58)
                                    Text("纯迷你模式").font(.system(size: 12, weight: .semibold))
                                    Text("仅保留底部控制条").font(.system(size: 10)).foregroundStyle(.secondary)
                                }
                                .frame(maxWidth: .infinity)
                                .padding(10)
                                .background(RoundedRectangle(cornerRadius: 12).fill(controller.settings.pureMiniMode ? Color.accentColor.opacity(0.14) : Color.primary.opacity(0.04)))
                                .overlay(RoundedRectangle(cornerRadius: 12).stroke(controller.settings.pureMiniMode ? Color.accentColor : Color.clear, lineWidth: 2))
                            }
                            .buttonStyle(.plain)
                        }

                        HStack(spacing: 10) {
                            Button { importCustomPet() } label: {
                                Label("导入自定义图集（PNG / WebP / 文件夹）", systemImage: "square.and.arrow.down")
                            }
                            Button {
                                let dir = PetSettings.customPetsDirectory
                                try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
                                try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: PetSettings.settingsDirectory.path)
                                try? FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dir.path)
                                NSWorkspace.shared.open(dir)
                            } label: {
                                Label("打开图集目录", systemImage: "folder")
                            }
                            Button {
                                importMessage = nil
                                importError = nil
                                catalog.reload()
                            } label: {
                                Label("刷新列表", systemImage: "arrow.clockwise")
                            }
                        }
                        if let msg = importMessage { Text(msg).font(.caption).foregroundStyle(.green) }
                        if let err = importError { Text(err).font(.caption).foregroundStyle(.red) }
                    }
                    .padding(6)
                }

                GroupBox("外观与互动行为") {
                    VStack(alignment: .leading, spacing: 12) {
                        HStack {
                            Text("小鲸娘尺寸")
                            Spacer()
                            Text("\(Int(controller.settings.mascotWidthPx.rounded())) px").monospacedDigit().foregroundStyle(.secondary)
                        }
                        Slider(value: $controller.settings.mascotWidthPx, in: 80...224, step: 4)

                        HStack {
                            Text("液态毛玻璃不透明度（越小越通透）")
                            Spacer()
                            Text("\(Int((controller.settings.glassTintOpacity * 100).rounded()))%").monospacedDigit().foregroundStyle(.secondary)
                        }
                        Slider(value: $controller.settings.glassTintOpacity, in: 0.05...0.65, step: 0.01)

                        Picker("显示模式", selection: $controller.settings.visibilityMode) {
                            ForEach(PetVisibilityMode.allCases) { mode in
                                Text(mode.titleZH).tag(mode)
                            }
                        }
                        .pickerStyle(.segmented)

                        Divider()

                        Toggle("16 方向实时眼神追踪（注视鼠标光标）", isOn: $controller.settings.gazeTrackingEnabled)
                        Toggle("待机轻微漂浮动画（Gentle Float）", isOn: $controller.settings.gentleFloatEnabled)
                        Toggle("鼠标悬停时欢快跳跃", isOn: $controller.settings.hoverJumpEnabled)
                        Toggle("鼠标远离时淡化底部控制胶囊", isOn: $controller.settings.autoHidePillWhenFar)
                        Toggle("拖拽抛掷惯性物理与反弹", isOn: $controller.settings.throwPhysicsEnabled)
                        Toggle("拖至屏幕左右边缘自动吸附收起（Edge Stash）", isOn: $controller.settings.edgeStashEnabled)
                        Toggle("状态切换音效提醒（就绪 / 等待 / 报错）", isOn: $controller.settings.soundEffectsEnabled)
                    }
                    .padding(6)
                }

                GroupBox("DeepSeek Harness 插件桥接与动作预览") {
                    VStack(alignment: .leading, spacing: 12) {
                        HStack {
                            Label(
                                bridge.isConnectedToPlugin
                                    ? "DeepSeek Harness 插件直连正常（127.0.0.1:\(bridge.bridgePort)）"
                                    : "等待 DeepSeek Harness 插件宿主连接（端口 \(bridge.bridgePort)）",
                                systemImage: bridge.isConnectedToPlugin ? "bolt.horizontal.circle.fill" : "clock"
                            )
                            .font(.caption)
                            .foregroundStyle(bridge.isConnectedToPlugin ? .green : .orange)
                            Spacer()
                            Button("唤起 DeepSeek Harness") {
                                bridge.openDeepSeekHarness(conversationId: nil)
                            }
                            .controlSize(.small)
                        }

                        HStack {
                            Label(
                                clientActive
                                    ? "免授权原生会话跳转：已直连 DeepSeek Harness 前端（无需系统辅助功能权限）"
                                    : "免授权原生会话跳转：待前端页面就绪后自动直连（无需系统权限）",
                                systemImage: clientActive ? "checkmark.shield.fill" : "sparkles"
                            )
                            .font(.caption)
                            .foregroundStyle(clientActive ? .green : .secondary)
                            Spacer()
                        }

                        Divider()

                        Text(isHiddenMode ? "当前为「已隐藏」模式，切回常驻桌面或按需唤出后可预览动作：" : "一键预览小鲸娘全部动作与审核弹窗：")
                            .font(.caption)
                            .foregroundStyle(.secondary)

                        HStack(spacing: 6) {
                            StatePreviewChip("待机") {
                                bridge.clearDemoApprovals()
                                bridge.simulateState(.idle, title: "", subtitle: "")
                                controller.triggerTransientAnimation(.idle, duration: 0.1)
                            }
                            StatePreviewChip("打招呼") {
                                if !controller.isOverlayVisible {
                                    controller.showOverlay(wave: false)
                                }
                                if controller.settings.stashedEdge != nil {
                                    controller.unstashFromEdge()
                                }
                                controller.triggerTransientAnimation(.waving, duration: 2.0)
                            }
                            StatePreviewChip("执行中") {
                                bridge.clearDemoApprovals()
                                bridge.simulateState(.running, title: "正在分析代码仓库", subtitle: "正在阅读代码")
                            }
                            StatePreviewChip("模拟审核") {
                                bridge.simulateApprovalRequest()
                            }
                            StatePreviewChip("已完成") {
                                bridge.clearDemoApprovals()
                                bridge.simulateState(.review, title: "构建与测试已通过", subtitle: "任务已完成 · 点击查看")
                            }
                            StatePreviewChip("报错") {
                                bridge.clearDemoApprovals()
                                bridge.simulateState(.failed, title: "命令执行失败", subtitle: "执行出错: Exit code 1")
                            }
                        }
                        .disabled(isHiddenMode)
                    }
                    .padding(6)
                }
            }
            .padding(20)
        }
        .frame(minWidth: 550, minHeight: 580)
        .onAppear {
            catalog.reload()
        }
        .confirmationDialog(
            "确认删除自定义皮肤「\(petPendingDelete?.displayName ?? "")」？",
            isPresented: Binding(
                get: { petPendingDelete != nil },
                set: { if !$0 { petPendingDelete = nil } }
            ),
            titleVisibility: .visible,
            presenting: petPendingDelete
        ) { target in
            Button("永久删除", role: .destructive) {
                petPendingDelete = nil
                importMessage = nil
                importError = nil
                catalog.deleteCustomPet(target)
                if controller.settings.selectedPetId == target.id {
                    controller.settings.selectedPetId = "whale-chan"
                    controller.refreshAnimationLoop(force: true)
                }
            }
            Button("取消", role: .cancel) {
                petPendingDelete = nil
            }
        } message: { _ in
            Text("该皮肤文件将从本地图集目录中移除，无法恢复。")
        }
    }

    private func importCustomPet() {
        importMessage = nil
        importError = nil
        let panel = NSOpenPanel()
        panel.title = "选择 V1 / V2 / V3 精灵图集文件或文件夹"
        panel.canChooseFiles = true
        panel.canChooseDirectories = true
        panel.allowsMultipleSelection = false
        controller.presentOpenPanelAboveOverlay(panel) { response in
            guard response == .OK, let url = panel.url else { return }
            do {
                let imported = try catalog.importCustomPet(from: url)
                controller.settings.pureMiniMode = false
                controller.settings.selectedPetId = imported.id
                controller.refreshAnimationLoop(force: true)
                controller.triggerTransientAnimation(.waving, duration: 1.6)
                importMessage = "成功导入「\(imported.displayName)」(V\(imported.spriteVersionNumber)) 并已切换！"
            } catch {
                importError = error.localizedDescription
            }
        }
    }
}

private struct PetCardItem: View {
    let pet: PetDescriptor
    let isSelected: Bool
    let onSelect: () -> Void
    let onDelete: (() -> Void)?
    @State private var isHovered = false
    @State private var previewFrame = 0

    var body: some View {
        ZStack(alignment: .topTrailing) {
            Button(action: onSelect) {
                VStack(spacing: 6) {
                    let row = isHovered ? 3 : 0
                    let col = isHovered ? (previewFrame % 4) : 0
                    if let cg = SpriteSheetCache.shared.previewCellImage(for: pet, row: row, col: col) {
                        Image(decorative: cg, scale: 1.0)
                            .interpolation(.none)
                            .resizable()
                            .aspectRatio(contentMode: .fit)
                            .frame(height: 58)
                    } else {
                        Image(systemName: "photo.badge.exclamationmark")
                            .font(.system(size: 24))
                            .foregroundStyle(.secondary)
                            .frame(height: 58)
                    }
                    Text(pet.displayName).font(.system(size: 12, weight: .semibold)).lineLimit(1)
                    Text("V\(pet.spriteVersionNumber) · \(pet.isBuiltIn ? "内置" : "自定义")").font(.system(size: 10)).foregroundStyle(.secondary)
                }
                .frame(maxWidth: .infinity)
                .padding(10)
                .background(RoundedRectangle(cornerRadius: 12).fill(isSelected ? Color.accentColor.opacity(0.14) : Color.primary.opacity(0.04)))
                .overlay(RoundedRectangle(cornerRadius: 12).stroke(isSelected ? Color.accentColor : Color.clear, lineWidth: 2))
            }
            .buttonStyle(.plain)

            if let onDelete, isHovered {
                Button(action: onDelete) {
                    Image(systemName: "trash.circle.fill").font(.system(size: 15)).foregroundStyle(.red.opacity(0.85))
                }
                .buttonStyle(.plain)
                .padding(6)
                .help("删除此自定义宠物")
            }
        }
        .onHover { isHovered = $0 }
        .task(id: isHovered) {
            guard isHovered else { previewFrame = 0; return }
            while !Task.isCancelled {
                do {
                    try await Task.sleep(for: .milliseconds(180))
                } catch {
                    break
                }
                previewFrame = (previewFrame + 1) % 4
            }
        }
    }
}

private struct StatePreviewChip: View {
    let label: String
    let action: () -> Void
    init(_ label: String, action: @escaping () -> Void) {
        self.label = label
        self.action = action
    }
    var body: some View {
        Button(label, action: action).buttonStyle(.bordered).controlSize(.small)
    }
}
