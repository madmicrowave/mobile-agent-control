import SwiftUI
import AppKit

public final class WorkspaceLiveClock: ObservableObject {
    @Published public var now: Date = Date()

    public init(now: Date = Date()) {
        self.now = now
    }
}

public final class WorkspaceTimelineVM: ObservableObject {
    public static let defaultHistoryLimit: Int = 100
    public static let allowedLimits: [Int] = [100, 500, 1000, 3000]

    @Published public var items: [MACTimelineItem] = []
    @Published public var searchText: String = ""
    @Published public var filterStatus: String = "all"
    @Published public var isReloading: Bool = false
    @Published public var expandedItemIds: Set<String> = []
    @Published public var expandedFileItemIds: Set<String> = []
    @Published public var previewingFile: FilePreviewItem?
    @Published public var historyLimit: Int
    @Published public var editingItemId: String?
    @Published public var editingDraftText: String = ""
    @Published public var fixingItemId: String?
    @Published public var fixDraftText: String = ""
    @Published public var pendingActionItemIds: Set<String> = []
    public let liveClock = WorkspaceLiveClock()
    public var lastStateModDate: Date?
    public var reloadGeneration: UInt64 = 0

    public init() {
        let stored = UserDefaults.standard.integer(forKey: "MACWorkHistoryLimit")
        self.historyLimit = Self.allowedLimits.contains(stored) ? stored : Self.defaultHistoryLimit
    }

    public func beginEditingQueuedItem(_ item: MACTimelineItem) {
        guard item.isQueued else { return }
        editingItemId = item.id
        editingDraftText = item.message
    }

    public func cancelEditingQueuedItem() {
        editingItemId = nil
        editingDraftText = ""
    }

    @discardableResult
    public func saveEditedQueuedItem(
        workspace: MACWorkspace,
        dataDir: URL,
        syncTelegramWhenBotStopped: Bool = true
    ) -> Bool {
        guard let itemId = editingItemId else { return false }
        let updated = MACWorkspaceTimelineQueueManager.editQueuedMessage(
            workspace: workspace,
            dataDir: dataDir,
            itemId: itemId,
            newText: editingDraftText,
            syncTelegramWhenBotStopped: syncTelegramWhenBotStopped
        )
        editingItemId = nil
        editingDraftText = ""
        items = MACWorkspaceTimelineReader.loadTimeline(workspace: workspace, dataDir: dataDir, limit: historyLimit)
        return updated
    }

    @discardableResult
    public func deleteQueuedItem(
        _ item: MACTimelineItem,
        workspace: MACWorkspace,
        dataDir: URL,
        syncTelegramWhenBotStopped: Bool = true
    ) -> Bool {
        guard item.isQueued else { return false }
        if editingItemId == item.id {
            editingItemId = nil
            editingDraftText = ""
        }
        let deleted = MACWorkspaceTimelineQueueManager.deleteQueuedMessage(
            workspace: workspace,
            dataDir: dataDir,
            itemId: item.id,
            syncTelegramWhenBotStopped: syncTelegramWhenBotStopped
        )
        items = MACWorkspaceTimelineReader.loadTimeline(workspace: workspace, dataDir: dataDir, limit: historyLimit)
        return deleted
    }

    public func beginAddingFix(_ item: MACTimelineItem) {
        guard item.status == .working else { return }
        fixingItemId = item.id
        fixDraftText = ""
    }

    public func cancelAddingFix() {
        fixingItemId = nil
        fixDraftText = ""
    }

    @discardableResult
    public func submitAddFix(
        workspace: MACWorkspace,
        dataDir: URL
    ) -> Bool {
        guard let itemId = fixingItemId else { return false }
        let trimmed = fixDraftText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }

        fixingItemId = nil
        fixDraftText = ""
        pendingActionItemIds.insert(itemId)

        let url = MACWorkspaceTimelineQueueManager.enqueueTurnAction(
            workspace: workspace,
            dataDir: dataDir,
            itemId: itemId,
            kind: .addFix,
            text: trimmed
        )
        schedulePendingActionCleanup(itemId: itemId, workspace: workspace, dataDir: dataDir)
        return url != nil
    }

    @discardableResult
    public func performTurnAction(
        _ action: MACTimelineTurnAction,
        item: MACTimelineItem,
        workspace: MACWorkspace,
        dataDir: URL
    ) -> Bool {
        guard item.status == .working else { return false }
        if action.kind == .addFix {
            beginAddingFix(item)
            return true
        }
        if fixingItemId == item.id {
            cancelAddingFix()
        }
        pendingActionItemIds.insert(item.id)
        let url = MACWorkspaceTimelineQueueManager.enqueueTurnAction(
            workspace: workspace,
            dataDir: dataDir,
            itemId: item.id,
            kind: action.kind
        )
        schedulePendingActionCleanup(itemId: item.id, workspace: workspace, dataDir: dataDir)
        return url != nil
    }

    private func schedulePendingActionCleanup(
        itemId: String,
        workspace: MACWorkspace,
        dataDir: URL
    ) {
        let limit = historyLimit
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.65) { [weak self] in
            guard let self else { return }
            self.items = MACWorkspaceTimelineReader.loadTimeline(workspace: workspace, dataDir: dataDir, limit: limit)
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.2) { [weak self] in
            guard let self else { return }
            self.pendingActionItemIds.remove(itemId)
            self.items = MACWorkspaceTimelineReader.loadTimeline(workspace: workspace, dataDir: dataDir, limit: limit)
        }
    }

    public func setHistoryLimit(_ newLimit: Int) {
        let val = Self.allowedLimits.contains(newLimit) ? newLimit : Self.defaultHistoryLimit
        self.historyLimit = val
        UserDefaults.standard.set(val, forKey: "MACWorkHistoryLimit")
    }

    public func openFilePreview(file: String, workspace: MACWorkspace) {
        self.previewingFile = FilePreviewItem(relativePath: file, workspace: workspace)
    }

    public func openMessageFilesPreview(item: MACTimelineItem, workspace: MACWorkspace, initialPath: String? = nil) {
        var entries: [FilePreviewSourceEntry] = []
        for att in item.attachments {
            entries.append(FilePreviewSourceEntry(
                id: "att:\(att.path)",
                path: att.path,
                label: att.displayName,
                isAttachment: true
            ))
        }
        for f in item.files {
            entries.append(FilePreviewSourceEntry(
                id: "mod:\(f)",
                path: f,
                label: f,
                isAttachment: false
            ))
        }
        guard !entries.isEmpty else { return }
        let selected = entries.first(where: { $0.path == initialPath }) ?? entries[0]
        self.previewingFile = FilePreviewItem(
            relativePath: selected.path,
            workspace: workspace,
            commits: item.commits,
            entries: entries,
            selectedEntryId: selected.id,
            messagePrompt: item.message
        )
    }

    public func toggleMessageExpand(_ id: String) {
        if expandedItemIds.contains(id) {
            expandedItemIds.remove(id)
        } else {
            expandedItemIds.insert(id)
        }
    }

    public func toggleFilesExpand(_ id: String) {
        if expandedFileItemIds.contains(id) {
            expandedFileItemIds.remove(id)
        } else {
            expandedFileItemIds.insert(id)
        }
    }

    @Published public var autoRefreshSecondsRemaining: Int = 60
    private var timer: Timer?

    public var formattedAutoRefreshCountdown: String {
        String(format: "%02d", max(0, autoRefreshSecondsRemaining))
    }

    public func resetCountdown() {
        autoRefreshSecondsRemaining = 60
    }

    public func tick(
        now: Date = Date(),
        onStateCheck: (() -> Void)? = nil,
        onRefresh: () -> Void
    ) {
        liveClock.now = now
        if autoRefreshSecondsRemaining > 1 {
            autoRefreshSecondsRemaining -= 1
            onStateCheck?()
        } else {
            autoRefreshSecondsRemaining = 60
            onRefresh()
        }
    }

    public func startAutoRefresh(
        onStateCheck: (() -> Void)? = nil,
        onRefresh: @escaping () -> Void
    ) {
        stopAutoRefresh()
        autoRefreshSecondsRemaining = 60
        liveClock.now = Date()
        let scheduled = Timer(timeInterval: 1.0, repeats: true) { [weak self] _ in
            DispatchQueue.main.async {
                self?.tick(now: Date(), onStateCheck: onStateCheck, onRefresh: onRefresh)
            }
        }
        RunLoop.main.add(scheduled, forMode: .common)
        timer = scheduled
    }

    public func stopAutoRefresh() {
        timer?.invalidate()
        timer = nil
    }

    deinit {
        timer?.invalidate()
    }
}

public struct WorkspaceWorkHistoryTimelineView: View {
    public let workspace: MACWorkspace
    public let dataDir: URL
    public let isActive: Bool

    @StateObject private var vm = WorkspaceTimelineVM()

    public init(workspace: MACWorkspace, dataDir: URL, isActive: Bool = true) {
        self.workspace = workspace
        self.dataDir = dataDir
        self.isActive = isActive
    }

    private var filteredItems: [MACTimelineItem] {
        vm.items.filter { item in
            if !vm.searchText.isEmpty {
                let q = vm.searchText.lowercased()
                let matchesPrompt = item.message.lowercased().contains(q)
                    || item.subMessages.contains(where: { $0.lowercased().contains(q) })
                let matchesUser = item.user.lowercased().contains(q)
                let matchesFiles = item.files.contains(where: { $0.lowercased().contains(q) })
                let matchesAttachments = item.attachments.contains(where: {
                    $0.displayName.lowercased().contains(q) || $0.fileName.lowercased().contains(q)
                })
                let matchesResult = item.resultLabel.lowercased().contains(q)
                if !matchesPrompt && !matchesUser && !matchesFiles && !matchesAttachments && !matchesResult {
                    return false
                }
            }
            if vm.filterStatus == "success" {
                return item.isSuccess && item.status == .success
            } else if vm.filterStatus == "failed" {
                return !item.isSuccess || item.status == .failed || item.status == .discarded
            } else if vm.filterStatus == "active" {
                return item.status == .working || (item.status != .success && item.status != .failed && item.status != .discarded)
            }
            return true
        }
    }

    private var successCount: Int {
        vm.items.filter { $0.status == .success }.count
    }

    private var failedCount: Int {
        vm.items.filter { $0.status == .failed || $0.status == .discarded }.count
    }

    private var activeCount: Int {
        vm.items.filter {
            if case .working = $0.status { return true }
            if case .queued = $0.status { return true }
            return false
        }.count
    }

    public var body: some View {
        VStack(spacing: 12) {
            // Header stats & filter bar
            headerBar

            Divider()
                .padding(.horizontal, 14)

            // Main timeline list or empty state
            if vm.items.isEmpty {
                emptyStateView
            } else if filteredItems.isEmpty {
                VStack(spacing: 8) {
                    Image(systemName: "line.3.horizontal.decrease.circle")
                        .font(.system(size: 32))
                        .foregroundColor(.secondary)
                    Text("No Matching History Items")
                        .font(.headline)
                    Text("Try clearing your search query or filter selection.")
                        .font(.caption)
                        .foregroundColor(.secondary)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .padding(.vertical, 40)
            } else {
                ScrollView {
                    let rows = filteredItems
                    if rows.count <= 200 {
                        VStack(alignment: .leading, spacing: 0) {
                            ForEach(Array(rows.enumerated()), id: \.element.renderIdentity) { index, item in
                                timelineRowView(item: item, index: index, totalCount: rows.count)
                            }
                        }
                        .padding(.horizontal, 14)
                        .padding(.bottom, 24)
                    } else {
                        LazyVStack(alignment: .leading, spacing: 0) {
                            ForEach(Array(rows.enumerated()), id: \.element.renderIdentity) { index, item in
                                timelineRowView(item: item, index: index, totalCount: rows.count)
                            }
                        }
                        .padding(.horizontal, 14)
                        .padding(.bottom, 24)
                    }
                }
            }
        }
        .sheet(item: $vm.previewingFile) { preview in
            MACFilePreviewSheet(preview: preview, workspace: workspace)
        }
        .onAppear {
            reloadTimeline()
            if isActive {
                vm.startAutoRefresh(
                    onStateCheck: { checkStateFileAndReloadIfChanged() },
                    onRefresh: { reloadTimeline() }
                )
            }
        }
        .onChange(of: isActive) { _, active in
            if active {
                reloadTimeline()
                vm.startAutoRefresh(
                    onStateCheck: { checkStateFileAndReloadIfChanged() },
                    onRefresh: { reloadTimeline() }
                )
            } else {
                vm.stopAutoRefresh()
            }
        }
        .onDisappear {
            vm.stopAutoRefresh()
        }
        .onChange(of: workspace.id) { _, _ in
            vm.cancelEditingQueuedItem()
            vm.resetCountdown()
            reloadTimeline()
        }
    }

    private var headerBar: some View {
        HStack(spacing: 8) {
            // Stats pills (compact T / S / E / A with hover tooltips)
            HStack(spacing: 6) {
                statPill(short: "T", full: "Total", count: vm.items.count, color: .secondary)
                statPill(short: "S", full: "Success", count: successCount, color: .green)
                statPill(short: "E", full: "Error/Failed", count: failedCount, color: .red)
                statPill(short: "A", full: "Active/Queued", count: activeCount, color: .blue)
            }
            .lineLimit(1)
            .fixedSize()

            // Buffer limit menu aligned left directly beside stats pills
            bufferLimitMenu

            Spacer(minLength: 8)

            // Search filter field aligned flush to the right container edge
            MACSearchFilterField("Search messages, files, users...", text: $vm.searchText)
                .frame(minWidth: 150, idealWidth: 220, maxWidth: 240)
                .frame(height: 26)
                .background(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .fill(Color.primary.opacity(0.06))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .stroke(Color.primary.opacity(0.12), lineWidth: 1)
                )
        }
        .padding(.horizontal, 14)
        .padding(.top, 4)
    }

    private func statPill(short: String, full: String, count: Int, color: Color) -> some View {
        HStack(spacing: 4) {
            Text(short)
                .font(.system(size: 11, weight: .semibold))
                .foregroundColor(.secondary)
                .lineLimit(1)
            Text("\(count)")
                .font(.system(size: 11, weight: .bold, design: .monospaced))
                .foregroundColor(color)
                .lineLimit(1)
        }
        .padding(.horizontal, 7)
        .frame(height: 26)
        .background(color.opacity(0.08))
        .cornerRadius(6)
        .overlay(MACToolTipOverlay(full))
        .fixedSize()
        .help(full)
    }

    private var formattedHistoryLimit: String {
        let formatter = NumberFormatter()
        formatter.numberStyle = .decimal
        formatter.usesGroupingSeparator = true
        formatter.groupingSeparator = ","
        return formatter.string(from: NSNumber(value: vm.historyLimit)) ?? "\(vm.historyLimit)"
    }

    private var bufferLimitMenu: some View {
        Menu {
            let currentLimit = vm.historyLimit
            Button(currentLimit == 100 ? "✓ 100 messages (default)" : "100 messages (default)") {
                vm.setHistoryLimit(100)
                reloadTimeline()
            }
            Button(currentLimit == 500 ? "✓ 500 messages" : "500 messages") {
                vm.setHistoryLimit(500)
                reloadTimeline()
            }
            Button(currentLimit == 1000 ? "✓ 1,000 messages" : "1,000 messages") {
                vm.setHistoryLimit(1000)
                reloadTimeline()
            }
            Button(currentLimit == 3000 ? "✓ 3,000 messages" : "3,000 messages") {
                vm.setHistoryLimit(3000)
                reloadTimeline()
            }
        } label: {
            HStack(spacing: 5) {
                Text("Buffer: \(vm.items.count) / \(formattedHistoryLimit)")
                    .font(.system(size: 11, weight: .semibold, design: .monospaced))
                    .lineLimit(1)
                if vm.items.count >= vm.historyLimit && !vm.items.isEmpty {
                    Text("(Full)")
                        .font(.system(size: 9.5, weight: .bold, design: .monospaced))
                        .foregroundColor(.orange)
                        .lineLimit(1)
                }
                Image(systemName: "chevron.down")
                    .font(.system(size: 8))
            }
            .foregroundColor(.secondary)
            .padding(.horizontal, 8)
            .frame(height: 26)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(Color.primary.opacity(0.06))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .stroke(Color.primary.opacity(0.12), lineWidth: 1)
            )
        }
        .menuStyle(.borderlessButton)
        .menuIndicator(.hidden)
        .fixedSize()
        .help("Work history buffer limit (persisted across sessions)")
    }

    private var emptyStateView: some View {
        VStack(spacing: 12) {
            Image(systemName: "clock.arrow.circlepath")
                .font(.system(size: 40))
                .foregroundColor(.secondary)

            Text("No Work History Yet")
                .font(.system(size: 15, weight: .bold))

            Text("Prompts, agent executions, modified files, and queued requests for \"\(workspace.label)\" will appear here in an interactive timeline as they run.")
                .font(.caption)
                .foregroundColor(.secondary)
                .multilineTextAlignment(.center)
                .frame(maxWidth: 380)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .padding(.horizontal, 14)
        .padding(.vertical, 48)
    }

    private func currentStateFileModDate() -> Date? {
        let stateURL = dataDir.appendingPathComponent("state.json")
        let attrs = try? FileManager.default.attributesOfItem(atPath: stateURL.path)
        return attrs?[.modificationDate] as? Date
    }

    private func checkStateFileAndReloadIfChanged() {
        let modDate = currentStateFileModDate()
        if modDate != vm.lastStateModDate {
            reloadTimeline(silent: true)
        }
    }

    private func timelineRowView(item: MACTimelineItem, index: Int, totalCount: Int) -> some View {
        TimelineItemRow(
            item: item,
            workspace: workspace,
            liveClock: vm.liveClock,
            isFirst: index == 0,
            isLast: index == totalCount - 1,
            isMessageExpanded: vm.expandedItemIds.contains(item.id),
            isEditing: item.isQueued && vm.editingItemId == item.id,
            editingText: $vm.editingDraftText,
            isFixing: item.status == .working && vm.fixingItemId == item.id,
            fixingText: $vm.fixDraftText,
            isActionPending: vm.pendingActionItemIds.contains(item.id),
            onToggleMessageExpand: {
                vm.toggleMessageExpand(item.id)
            },
            onViewFile: { file in
                vm.openMessageFilesPreview(item: item, workspace: workspace, initialPath: file)
            },
            onStartEditQueued: {
                vm.beginEditingQueuedItem(item)
            },
            onCancelEditQueued: {
                vm.cancelEditingQueuedItem()
            },
            onSaveEditQueued: {
                vm.saveEditedQueuedItem(workspace: workspace, dataDir: dataDir)
            },
            onDeleteQueued: {
                vm.deleteQueuedItem(item, workspace: workspace, dataDir: dataDir)
            },
            onPerformTurnAction: { action in
                _ = vm.performTurnAction(action, item: item, workspace: workspace, dataDir: dataDir)
            },
            onCancelFix: {
                vm.cancelAddingFix()
            },
            onSubmitFix: {
                _ = vm.submitAddFix(workspace: workspace, dataDir: dataDir)
            }
        )
    }

    private func reloadTimeline(silent: Bool = false) {
        if !silent {
            vm.isReloading = true
        }
        vm.reloadGeneration &+= 1
        let expectedGeneration = vm.reloadGeneration
        let limit = vm.historyLimit
        let capturedModDate = currentStateFileModDate()
        DispatchQueue.global(qos: .userInitiated).async {
            let loaded = MACWorkspaceTimelineReader.loadTimeline(workspace: workspace, dataDir: dataDir, limit: limit)
            DispatchQueue.main.async {
                guard self.vm.reloadGeneration == expectedGeneration else { return }
                if let activeEditId = self.vm.editingItemId,
                   !loaded.contains(where: { $0.id == activeEditId && $0.isQueued }) {
                    self.vm.cancelEditingQueuedItem()
                }
                if let activeFixId = self.vm.fixingItemId,
                   !loaded.contains(where: { $0.id == activeFixId && $0.status == .working }) {
                    self.vm.cancelAddingFix()
                }
                if self.vm.lastStateModDate != capturedModDate {
                    self.vm.pendingActionItemIds.removeAll()
                }
                self.vm.lastStateModDate = capturedModDate
                self.vm.items = loaded
                if !silent {
                    self.vm.isReloading = false
                }
            }
        }
    }
}

// MARK: - Live Ticking Elapsed Time Pill (Updates Every Second for Queued & Working Items)

private struct TimelineLiveElapsedLabel: View {
    let item: MACTimelineItem
    @ObservedObject var clock: WorkspaceLiveClock

    var body: some View {
        Text(item.liveElapsedTime(now: clock.now))
            .font(.system(size: 11, weight: .semibold, design: .monospaced))
            .monospacedDigit()
            .lineLimit(1)
    }
}

// MARK: - Single Timeline Row with Vertical Line & Node

private struct TimelineItemRow: View {
    let item: MACTimelineItem
    let workspace: MACWorkspace
    let liveClock: WorkspaceLiveClock
    let isFirst: Bool
    let isLast: Bool
    let isMessageExpanded: Bool
    let isEditing: Bool
    @Binding var editingText: String
    let isFixing: Bool
    @Binding var fixingText: String
    let isActionPending: Bool
    let onToggleMessageExpand: () -> Void
    let onViewFile: (String) -> Void
    let onStartEditQueued: () -> Void
    let onCancelEditQueued: () -> Void
    let onSaveEditQueued: () -> Void
    let onDeleteQueued: () -> Void
    let onPerformTurnAction: (MACTimelineTurnAction) -> Void
    let onCancelFix: () -> Void
    let onSubmitFix: () -> Void

    private var isAwaitingDecision: Bool {
        guard item.status == .working, let phase = item.activePhase else { return false }
        return phase.hasPrefix("AWAITING_")
    }

    private var nodeColor: Color {
        switch item.status {
        case .working:
            if item.resultLabel == "Build Failed" || item.resultLabel == "Push Failed" {
                return .red
            }
            if isAwaitingDecision {
                return .orange
            }
            return .blue
        case .queued: return .purple
        case .success: return .green
        case .failed: return .red
        case .discarded: return .orange
        }
    }

    private var nodeIcon: String {
        switch item.status {
        case .working:
            if item.resultLabel == "Build Failed" || item.resultLabel == "Push Failed" {
                return "exclamationmark.triangle.fill"
            }
            return isAwaitingDecision ? "bell.badge.fill" : "hourglass"
        case .queued: return "tray.and.arrow.down.fill"
        case .success: return "checkmark"
        case .failed: return "xmark"
        case .discarded: return "trash.fill"
        }
    }

    var body: some View {
        HStack(alignment: .top, spacing: 14) {
            // Left: Timeline vertical line & circular node
            VStack(spacing: 0) {
                // Top line segment
                Rectangle()
                    .fill(isFirst ? Color.clear : Color.primary.opacity(0.18))
                    .frame(width: 2, height: 14)

                // Circle node
                ZStack {
                    Circle()
                        .fill(nodeColor.opacity(0.15))
                        .frame(width: 26, height: 26)

                    Circle()
                        .strokeBorder(nodeColor, lineWidth: 1.5)
                        .frame(width: 26, height: 26)

                    if item.status == .working && !isAwaitingDecision {
                        ProgressView()
                            .controlSize(.mini)
                    } else {
                        Image(systemName: nodeIcon)
                            .font(.system(size: 11, weight: .bold))
                            .foregroundColor(nodeColor)
                    }
                }

                // Bottom line segment
                Rectangle()
                    .fill(isLast ? Color.clear : Color.primary.opacity(0.18))
                    .frame(width: 2)
                    .frame(maxHeight: .infinity)
            }
            .frame(width: 28)

            // Right: Content card
            VStack(alignment: .leading, spacing: 8) {
                // Top row: User, Date, Result, Elapsed Time
                HStack(alignment: .center, spacing: 8) {
                    // User badge
                    HStack(spacing: 4) {
                        Image(systemName: "person.crop.circle.fill")
                            .font(.system(size: 12))
                            .foregroundColor(.accentColor)
                        Text(item.user)
                            .font(.system(size: 12, weight: .bold))
                            .foregroundColor(.primary)
                            .lineLimit(1)
                    }

                    Text("•")
                        .foregroundColor(.secondary.opacity(0.5))

                    // Date
                    HStack(spacing: 4) {
                        Image(systemName: "calendar")
                            .font(.system(size: 10))
                        Text(item.formattedDate)
                            .font(.system(size: 11))
                            .lineLimit(1)
                    }
                    .foregroundColor(.secondary)

                    Spacer(minLength: 8)

                    // Result badge
                    resultBadge

                    // Elapsed Time pill (live 1s ticking for queued & working items; static for completed items)
                    HStack(spacing: 3) {
                        Image(systemName: "stopwatch")
                            .font(.system(size: 9))
                        if item.isLiveTimerActive {
                            TimelineLiveElapsedLabel(item: item, clock: liveClock)
                        } else {
                            Text(item.elapsedTime)
                                .font(.system(size: 11, weight: .semibold, design: .monospaced))
                                .monospacedDigit()
                                .lineLimit(1)
                        }
                    }
                    .lineLimit(1)
                    .fixedSize(horizontal: true, vertical: false)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 3)
                    .background(Color.primary.opacity(0.06))
                    .cornerRadius(5)
                    .foregroundColor(.secondary)
                }

                // Message Text + Attached Message Files
                VStack(alignment: .leading, spacing: 8) {
                    if isEditing && item.isQueued {
                        TextEditor(text: $editingText)
                            .font(.system(size: 12.5))
                            .scrollContentBackground(.hidden)
                            .padding(6)
                            .frame(minHeight: 58, maxHeight: 160)
                            .background(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .fill(Color(NSColor.textBackgroundColor))
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .stroke(Color.accentColor.opacity(0.55), lineWidth: 1)
                            )
                    } else {
                        VStack(alignment: .leading, spacing: 4) {
                            Text(item.message)
                                .font(.system(size: 12.5))
                                .lineLimit(isMessageExpanded ? nil : 4)
                                .textSelection(.enabled)
                                .foregroundColor(.primary)

                            if item.message.count > 180 {
                                Button {
                                    onToggleMessageExpand()
                                } label: {
                                    Text(isMessageExpanded ? "Show less" : "Show full message...")
                                        .font(.system(size: 11, weight: .medium))
                                        .lineLimit(1)
                                        .foregroundColor(.accentColor)
                                }
                                .buttonStyle(.plain)
                                .fixedSize(horizontal: true, vertical: false)
                            }

                            if !item.subMessages.isEmpty {
                                subMessagesView
                            }
                        }
                    }

                    // Attached files saved directly with this message (screenshots, photos, documents)
                    if !item.attachments.isEmpty {
                        Divider()
                            .opacity(0.5)

                        VStack(alignment: .leading, spacing: 5) {
                            HStack(spacing: 5) {
                                Image(systemName: "paperclip")
                                    .font(.system(size: 9.5, weight: .semibold))
                                    .foregroundColor(.secondary)
                                Text("Attached Files (\(item.attachments.count)):")
                                    .font(.system(size: 10.5, weight: .semibold))
                                    .foregroundColor(.secondary)
                                Spacer()
                            }

                            ScrollView(.horizontal, showsIndicators: false) {
                                HStack(spacing: 8) {
                                    ForEach(item.attachments) { att in
                                        Button {
                                            onViewFile(att.path)
                                        } label: {
                                            HStack(spacing: 7) {
                                                if isImageFile(att.path),
                                                   FileManager.default.fileExists(atPath: att.path),
                                                   let thumb = NSImage(contentsOfFile: att.path) {
                                                    Image(nsImage: thumb)
                                                        .resizable()
                                                        .scaledToFill()
                                                        .frame(width: 32, height: 32)
                                                        .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
                                                        .overlay(
                                                            RoundedRectangle(cornerRadius: 5, style: .continuous)
                                                                .stroke(Color.primary.opacity(0.12), lineWidth: 1)
                                                        )
                                                } else {
                                                    ZStack {
                                                        RoundedRectangle(cornerRadius: 5, style: .continuous)
                                                            .fill(Color.primary.opacity(0.06))
                                                            .frame(width: 32, height: 32)
                                                        Image(systemName: fileIcon(for: att.fileName))
                                                            .font(.system(size: 13))
                                                            .foregroundColor(.secondary)
                                                    }
                                                }

                                                VStack(alignment: .leading, spacing: 2) {
                                                    Text(att.displayName)
                                                        .font(.system(size: 11, weight: .medium, design: .monospaced))
                                                        .foregroundColor(.primary)
                                                        .lineLimit(1)
                                                        .frame(maxWidth: 170, alignment: .leading)

                                                    HStack(spacing: 3) {
                                                        Image(systemName: "eye")
                                                            .font(.system(size: 9))
                                                        Text("View")
                                                            .font(.system(size: 10, weight: .semibold))
                                                            .lineLimit(1)
                                                    }
                                                    .lineLimit(1)
                                                    .fixedSize(horizontal: true, vertical: false)
                                                    .foregroundColor(.accentColor)
                                                }
                                            }
                                            .padding(5)
                                            .background(
                                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                                    .fill(Color.primary.opacity(0.045))
                                            )
                                            .overlay(
                                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                                    .stroke(Color.primary.opacity(0.1), lineWidth: 1)
                                            )
                                            .contentShape(Rectangle())
                                        }
                                        .buttonStyle(.plain)
                                        .help("View attached file")
                                    }
                                }
                            }
                        }
                    }
                }
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
                .background(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .fill(Color.primary.opacity(0.035))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 8, style: .continuous)
                        .stroke(Color.primary.opacity(0.08), lineWidth: 1)
                )

                // Modified Workspace Files section
                if !item.files.isEmpty {
                    VStack(alignment: .leading, spacing: 5) {
                        HStack(spacing: 6) {
                            Image(systemName: "doc.on.doc.fill")
                                .font(.system(size: 10))
                                .foregroundColor(.secondary)
                            Text("Modified Files (\(item.files.count)):")
                                .font(.system(size: 11, weight: .semibold))
                                .foregroundColor(.secondary)

                            Spacer()
                        }

                        VStack(alignment: .leading, spacing: 3) {
                            ForEach(item.files, id: \.self) { file in
                                Button {
                                    onViewFile(file)
                                } label: {
                                    HStack(spacing: 6) {
                                        Image(systemName: fileIcon(for: file))
                                            .font(.system(size: 9.5))
                                            .foregroundColor(.secondary)

                                        Text(file)
                                            .font(.system(size: 11, design: .monospaced))
                                            .foregroundColor(.primary)
                                            .lineLimit(1)
                                            .truncationMode(.middle)
                                            .frame(maxWidth: .infinity, alignment: .leading)

                                        HStack(spacing: 3) {
                                            Image(systemName: "eye")
                                                .font(.system(size: 9))
                                            Text("View")
                                                .font(.system(size: 10, weight: .semibold))
                                                .lineLimit(1)
                                        }
                                        .lineLimit(1)
                                        .fixedSize(horizontal: true, vertical: false)
                                        .foregroundColor(.accentColor)
                                    }
                                    .padding(.horizontal, 6)
                                    .padding(.vertical, 3)
                                    .background(Color.primary.opacity(0.03))
                                    .cornerRadius(4)
                                    .contentShape(Rectangle())
                                }
                                .buttonStyle(.plain)
                                .help("View file diff")
                            }
                        }
                    }
                    .padding(.horizontal, 8)
                    .padding(.vertical, 6)
                    .background(Color.primary.opacity(0.02))
                    .cornerRadius(6)
                }

                // Commits section (if present)
                if !item.commits.isEmpty {
                    HStack(spacing: 6) {
                        Image(systemName: "arrow.triangle.branch")
                            .font(.system(size: 10))
                            .foregroundColor(.secondary)

                        ForEach(item.commits.prefix(2)) { c in
                            HStack(spacing: 4) {
                                Text(c.branch)
                                    .font(.system(size: 10.5, weight: .semibold))
                                Text("@\(c.shortSha)")
                                    .font(.system(size: 10.5, design: .monospaced))
                                    .foregroundColor(.secondary)
                            }
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(Color.primary.opacity(0.04))
                            .cornerRadius(4)
                        }

                        if item.commits.count > 2 {
                            Text("+\(item.commits.count - 2) more")
                                .font(.system(size: 10))
                                .foregroundColor(.secondary)
                        }
                    }
                }

                if isFixing && item.status == .working {
                    inlineFixPromptEditor
                }

                if item.isQueued {
                    HStack(spacing: 6) {
                        Spacer(minLength: 0)
                        queuedBottomRightButtons
                    }
                } else if item.status == .working && (!item.availableActions.isEmpty || isFixing || isActionPending) {
                    HStack(spacing: 6) {
                        Spacer(minLength: 0)
                        activeTurnBottomRightButtons
                    }
                }
            }
            .padding(12)
            .background(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .fill(Color.primary.opacity(0.02))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 10, style: .continuous)
                    .stroke(nodeColor.opacity(0.2), lineWidth: 1)
            )
            .padding(.bottom, 12)
        }
    }

    private var canSaveEditedQueuedText: Bool {
        let trimmed = editingText.trimmingCharacters(in: .whitespacesAndNewlines)
        return !trimmed.isEmpty || !item.attachments.isEmpty
    }

    private var canSubmitFixText: Bool {
        !fixingText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private var subMessagesView: some View {
        VStack(alignment: .leading, spacing: 5) {
            ForEach(Array(item.subMessages.enumerated()), id: \.offset) { idx, subMsg in
                subMessageRow(index: idx + 1, text: subMsg)
            }
        }
        .padding(.top, 4)
    }

    private func subMessageRow(index: Int, text: String) -> some View {
        HStack(alignment: .top, spacing: 6) {
            Image(systemName: "arrow.turn.down.right")
                .font(.system(size: 10, weight: .semibold))
                .foregroundColor(.accentColor)
                .padding(.top, 2)

            VStack(alignment: .leading, spacing: 2) {
                Text("Fix #\(index)")
                    .font(.system(size: 10, weight: .bold))
                    .foregroundColor(.accentColor)
                Text(text)
                    .font(.system(size: 12))
                    .textSelection(.enabled)
                    .foregroundColor(.primary)
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 6)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .fill(Color.accentColor.opacity(0.06))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .stroke(Color.accentColor.opacity(0.18), lineWidth: 1)
        )
    }

    private var inlineFixPromptEditor: some View {
        VStack(alignment: .leading, spacing: 5) {
            HStack(spacing: 5) {
                Image(systemName: "arrow.turn.down.right")
                    .font(.system(size: 10, weight: .bold))
                    .foregroundColor(.accentColor)
                Text("Add Fix Sub-Message:")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundColor(.accentColor)
                Text("(runs in this turn and syncs with Telegram)")
                    .font(.system(size: 10.5))
                    .foregroundColor(.secondary)
                Spacer(minLength: 0)
            }

            TextEditor(text: $fixingText)
                .font(.system(size: 12.5))
                .scrollContentBackground(.hidden)
                .padding(6)
                .frame(minHeight: 58, maxHeight: 140)
                .background(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .fill(Color(NSColor.textBackgroundColor))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .stroke(Color.accentColor.opacity(0.55), lineWidth: 1)
                )
        }
        .padding(8)
        .background(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(Color.accentColor.opacity(0.04))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .stroke(Color.accentColor.opacity(0.18), lineWidth: 1)
        )
    }

    private var activeTurnBottomRightButtons: some View {
        HStack(spacing: 6) {
            if isFixing {
                Button {
                    onCancelFix()
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "xmark")
                            .font(.system(size: 10, weight: .semibold))
                        Text("Cancel")
                            .font(.system(size: 11, weight: .semibold))
                            .lineLimit(1)
                    }
                    .fixedSize(horizontal: true, vertical: false)
                    .foregroundColor(.secondary)
                    .padding(.horizontal, 9)
                    .frame(height: 24)
                    .background(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(Color.primary.opacity(0.06))
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .stroke(Color.primary.opacity(0.14), lineWidth: 1)
                    )
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("Cancel adding fix")

                Button {
                    onSubmitFix()
                } label: {
                    HStack(spacing: 4) {
                        Image(systemName: "paperplane.fill")
                            .font(.system(size: 10, weight: .semibold))
                        Text("Send Fix")
                            .font(.system(size: 11, weight: .bold))
                            .lineLimit(1)
                    }
                    .fixedSize(horizontal: true, vertical: false)
                    .foregroundColor(.white)
                    .padding(.horizontal, 10)
                    .frame(height: 24)
                    .background(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(canSubmitFixText ? Color.accentColor : Color.secondary.opacity(0.35))
                    )
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(!canSubmitFixText)
                .help("Submit fix as a sub-message of this active turn")
            } else if isActionPending {
                HStack(spacing: 5) {
                    ProgressView()
                        .controlSize(.mini)
                    Text("Syncing...")
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundColor(.secondary)
                        .lineLimit(1)
                }
                .fixedSize(horizontal: true, vertical: false)
                .padding(.horizontal, 8)
                .frame(height: 24)
            } else {
                ForEach(item.availableActions) { action in
                    activeTurnActionButton(action)
                }
            }
        }
    }

    private func actionForegroundColor(_ style: MACTimelineTurnActionStyle) -> Color {
        switch style {
        case .success:
            return Color(red: 0.11, green: 0.63, blue: 0.31)
        case .primary:
            return .accentColor
        case .secondary:
            return Color.primary.opacity(0.84)
        case .destructive:
            return .red
        }
    }

    private func actionBackgroundColor(_ style: MACTimelineTurnActionStyle) -> Color {
        switch style {
        case .success:
            return Color.green.opacity(0.13)
        case .primary:
            return Color.accentColor.opacity(0.12)
        case .secondary:
            return Color.primary.opacity(0.06)
        case .destructive:
            return Color.red.opacity(0.10)
        }
    }

    private func actionBorderColor(_ style: MACTimelineTurnActionStyle) -> Color {
        switch style {
        case .success:
            return Color.green.opacity(0.34)
        case .primary:
            return Color.accentColor.opacity(0.32)
        case .secondary:
            return Color.primary.opacity(0.14)
        case .destructive:
            return Color.red.opacity(0.25)
        }
    }

    private func activeTurnActionButton(_ action: MACTimelineTurnAction) -> some View {
        let fg = actionForegroundColor(action.style)
        let bg = actionBackgroundColor(action.style)
        let border = actionBorderColor(action.style)

        return Button {
            onPerformTurnAction(action)
        } label: {
            HStack(spacing: 4) {
                Image(systemName: action.systemImage)
                    .font(.system(size: 10.5, weight: .semibold))
                Text(action.title)
                    .font(.system(size: 11, weight: .semibold))
                    .lineLimit(1)
            }
            .fixedSize(horizontal: true, vertical: false)
            .foregroundColor(fg)
            .padding(.horizontal, 9)
            .frame(height: 24)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(bg)
            )
            .overlay(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .stroke(border, lineWidth: 1)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help(action.helpText)
    }

    private var queuedBottomRightButtons: some View {
        HStack(spacing: 6) {
            if isEditing {
                Button {
                    onCancelEditQueued()
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundColor(.secondary)
                        .frame(width: 24, height: 24)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(Color.primary.opacity(0.06))
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .stroke(Color.primary.opacity(0.12), lineWidth: 1)
                        )
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("Cancel editing")

                Button {
                    onSaveEditQueued()
                } label: {
                    Image(systemName: "checkmark")
                        .font(.system(size: 11, weight: .bold))
                        .foregroundColor(.white)
                        .frame(width: 24, height: 24)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(canSaveEditedQueuedText ? Color.accentColor : Color.secondary.opacity(0.35))
                        )
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .disabled(!canSaveEditedQueuedText)
                .help("Save edited message and update in Telegram")
            } else {
                Button {
                    onStartEditQueued()
                } label: {
                    Image(systemName: "pencil")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundColor(.primary.opacity(0.82))
                        .frame(width: 24, height: 24)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(Color.primary.opacity(0.06))
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .stroke(Color.primary.opacity(0.12), lineWidth: 1)
                        )
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("Edit queued message")

                Button {
                    onDeleteQueued()
                } label: {
                    Image(systemName: "trash")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundColor(.red)
                        .frame(width: 24, height: 24)
                        .background(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .fill(Color.red.opacity(0.10))
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 6, style: .continuous)
                                .stroke(Color.red.opacity(0.24), lineWidth: 1)
                        )
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help("Delete queued message")
            }
        }
    }

    private var resultBadge: some View {
        let iconName = item.status == .working ? nodeIcon : item.status.systemImage
        return HStack(spacing: 4) {
            Image(systemName: iconName)
                .font(.system(size: 10, weight: .bold))
            Text(item.resultLabel)
                .font(.system(size: 11, weight: .bold))
                .lineLimit(1)
        }
        .lineLimit(1)
        .fixedSize(horizontal: true, vertical: false)
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .background(nodeColor.opacity(0.12))
        .foregroundColor(nodeColor)
        .cornerRadius(6)
    }

    private func isImageFile(_ path: String) -> Bool {
        let ext = URL(fileURLWithPath: path).pathExtension.lowercased()
        return ["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "icns", "tiff"].contains(ext)
    }

    private func fileIcon(for file: String) -> String {
        let ext = URL(fileURLWithPath: file).pathExtension.lowercased()
        switch ext {
        case "swift": return "swift"
        case "js", "mjs", "cjs", "jsx", "ts", "tsx": return "curlybraces"
        case "html", "htm": return "chevron.left.forwardslash.chevron.right"
        case "css", "scss", "sass", "less": return "paintpalette"
        case "json", "yaml", "yml", "xml", "plist": return "slider.horizontal.3"
        case "md", "txt", "rtf": return "doc.plaintext"
        case "png", "jpg", "jpeg", "gif", "webp", "svg", "ico": return "photo"
        case "sh", "bash", "zsh": return "terminal"
        default: return "doc.text"
        }
    }
}

// MARK: - File Preview Models & Multi-File Viewer Sheet

public struct FilePreviewSourceEntry: Identifiable, Equatable {
    public let id: String
    public let path: String
    public let label: String
    public let isAttachment: Bool

    public init(id: String, path: String, label: String, isAttachment: Bool) {
        self.id = id
        self.path = path
        self.label = label
        self.isAttachment = isAttachment
    }
}

public struct FilePreviewItem: Identifiable, Equatable {
    public let id: String
    public let fileName: String
    public let relativePath: String
    public let absolutePath: String?
    public let fileExists: Bool
    public let content: String?
    public let commitDiff: String?
    public let loadedFromGitCommit: Bool
    public let fileSizeFormatted: String
    public let lineCount: Int?
    public let isImage: Bool
    public let error: String?
    public let commits: [MACTimelineCommit]
    public let entries: [FilePreviewSourceEntry]
    public let selectedEntryId: String
    public let messagePrompt: String?

    public init(
        relativePath: String,
        workspace: MACWorkspace,
        commits: [MACTimelineCommit] = [],
        entries: [FilePreviewSourceEntry] = [],
        selectedEntryId: String? = nil,
        messagePrompt: String? = nil
    ) {
        self.id = "\(selectedEntryId ?? relativePath)::\(entries.count)"
        self.relativePath = relativePath
        self.fileName = URL(fileURLWithPath: relativePath).lastPathComponent
        self.commits = commits
        self.messagePrompt = messagePrompt

        let effectiveEntries = entries.isEmpty
            ? [FilePreviewSourceEntry(id: "single:\(relativePath)", path: relativePath, label: relativePath, isAttachment: false)]
            : entries
        self.entries = effectiveEntries
        self.selectedEntryId = selectedEntryId ?? effectiveEntries[0].id

        let isAtt = effectiveEntries.first(where: { $0.id == (selectedEntryId ?? effectiveEntries[0].id) })?.isAttachment ?? false
        let resolved = MACWorkspaceTimelineReader.resolveFilePath(file: relativePath, workspace: workspace)
        self.absolutePath = resolved

        let diffText = !isAtt
            ? MACWorkspaceTimelineReader.loadCommitDiff(file: relativePath, commits: commits, workspace: workspace)
            : nil
        self.commitDiff = diffText

        let fm = FileManager.default
        if let resolved, fm.fileExists(atPath: resolved) {
            self.fileExists = true
            self.loadedFromGitCommit = false
            let ext = URL(fileURLWithPath: resolved).pathExtension.lowercased()
            let imageExtensions: Set<String> = ["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "icns", "tiff"]
            self.isImage = imageExtensions.contains(ext)

            if let attrs = try? fm.attributesOfItem(atPath: resolved),
               let sizeNum = attrs[.size] as? NSNumber {
                let formatter = ByteCountFormatter()
                formatter.countStyle = .file
                self.fileSizeFormatted = formatter.string(fromByteCount: sizeNum.int64Value)
            } else {
                self.fileSizeFormatted = ""
            }

            if !self.isImage {
                if let data = try? Data(contentsOf: URL(fileURLWithPath: resolved)),
                   data.count <= 2 * 1024 * 1024,
                   let str = String(data: data, encoding: .utf8) ?? String(data: data, encoding: .ascii) ?? String(data: data, encoding: .isoLatin1) {
                    self.content = str
                    self.lineCount = str.components(separatedBy: "\n").count
                    self.error = nil
                } else if let data = try? Data(contentsOf: URL(fileURLWithPath: resolved)), data.count > 2 * 1024 * 1024 {
                    self.content = nil
                    self.lineCount = nil
                    self.error = "File is larger than 2 MB. Use 'Finder' to locate it."
                } else {
                    self.content = nil
                    self.lineCount = nil
                    self.error = "Binary file cannot be displayed as text."
                }
            } else {
                self.content = nil
                self.lineCount = nil
                self.error = nil
            }
        } else if !isAtt,
                  let gitContent = MACWorkspaceTimelineReader.loadCommittedFileContent(
                      file: relativePath,
                      commits: commits,
                      workspace: workspace
                  ) {
            self.fileExists = false
            self.loadedFromGitCommit = true
            self.isImage = false
            let formatter = ByteCountFormatter()
            formatter.countStyle = .file
            self.fileSizeFormatted = formatter.string(fromByteCount: Int64(gitContent.utf8.count))
            self.content = gitContent
            self.lineCount = gitContent.components(separatedBy: "\n").count
            self.error = nil
        } else {
            self.fileExists = false
            self.loadedFromGitCommit = false
            self.isImage = false
            self.fileSizeFormatted = ""
            self.content = nil
            self.lineCount = nil
            self.error = "File not found on disk at the resolved path."
        }
    }
}

final class FilePreviewSheetState: ObservableObject {
    @Published var activePreview: FilePreviewItem
    let workspace: MACWorkspace

    init(initialPreview: FilePreviewItem, workspace: MACWorkspace) {
        self.activePreview = initialPreview
        self.workspace = workspace
    }

    func selectEntry(_ entry: FilePreviewSourceEntry) {
        guard entry.id != activePreview.selectedEntryId else { return }
        let next = FilePreviewItem(
            relativePath: entry.path,
            workspace: workspace,
            commits: activePreview.commits,
            entries: activePreview.entries,
            selectedEntryId: entry.id,
            messagePrompt: activePreview.messagePrompt
        )
        self.activePreview = next
    }
}

public enum MACDiffFormatter {
    public static func diffLineStats(_ diff: String) -> (added: Int, removed: Int) {
        var added = 0
        var removed = 0
        for line in diff.components(separatedBy: "\n") {
            if line.hasPrefix("+") && !line.hasPrefix("+++") {
                added += 1
            } else if line.hasPrefix("-") && !line.hasPrefix("---") {
                removed += 1
            }
        }
        return (added, removed)
    }

    public static func attributedDiff(_ text: String, isDiff: Bool) -> NSAttributedString {
        let regularFont = NSFont.monospacedSystemFont(ofSize: 12, weight: .regular)
        let boldFont = NSFont.monospacedSystemFont(ofSize: 12, weight: .semibold)
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineSpacing = 2.0

        if !isDiff {
            return NSAttributedString(
                string: text,
                attributes: [
                    .font: regularFont,
                    .foregroundColor: NSColor(white: 0.90, alpha: 1.0),
                    .paragraphStyle: paragraph
                ]
            )
        }

        let result = NSMutableAttributedString()
        let lines = text.components(separatedBy: "\n")
        for (idx, line) in lines.enumerated() {
            var fgColor = NSColor(white: 0.86, alpha: 1.0)
            var bgColor: NSColor? = nil
            var font = regularFont

            if line.hasPrefix("commit ") {
                fgColor = NSColor.systemCyan
                font = boldFont
            } else if line.hasPrefix("diff --git ") || line.hasPrefix("new file") || line.hasPrefix("deleted file") || line.hasPrefix("index ") {
                fgColor = NSColor(white: 0.96, alpha: 1.0)
                font = boldFont
            } else if line.hasPrefix("--- ") || line.hasPrefix("+++ ") {
                fgColor = NSColor(white: 0.72, alpha: 1.0)
                font = boldFont
            } else if line.hasPrefix("@@") {
                fgColor = NSColor(red: 0.62, green: 0.78, blue: 1.0, alpha: 1.0)
                bgColor = NSColor(red: 0.20, green: 0.28, blue: 0.48, alpha: 0.28)
                font = boldFont
            } else if line.hasPrefix("+") {
                fgColor = NSColor(red: 0.36, green: 0.93, blue: 0.54, alpha: 1.0)
                bgColor = NSColor(red: 0.12, green: 0.42, blue: 0.22, alpha: 0.26)
            } else if line.hasPrefix("-") {
                fgColor = NSColor(red: 0.98, green: 0.46, blue: 0.46, alpha: 1.0)
                bgColor = NSColor(red: 0.46, green: 0.14, blue: 0.16, alpha: 0.26)
            }

            var attrs: [NSAttributedString.Key: Any] = [
                .font: font,
                .foregroundColor: fgColor,
                .paragraphStyle: paragraph
            ]
            if let bg = bgColor {
                attrs[.backgroundColor] = bg
            }

            let suffix = idx < lines.count - 1 ? "\n" : ""
            result.append(NSAttributedString(string: line + suffix, attributes: attrs))
        }
        return result
    }
}

private struct MACDiffConsoleView: NSViewRepresentable {
    let text: String
    let isDiff: Bool

    final class Coordinator {
        var lastText: String = ""
        var lastIsDiff: Bool = false
    }

    func makeCoordinator() -> Coordinator {
        Coordinator()
    }

    func makeNSView(context: Context) -> NSScrollView {
        let scrollView = NSScrollView()
        scrollView.hasVerticalScroller = true
        scrollView.hasHorizontalScroller = true
        scrollView.autohidesScrollers = true
        scrollView.borderType = .noBorder
        scrollView.drawsBackground = true
        scrollView.backgroundColor = NSColor(red: 0.08, green: 0.09, blue: 0.13, alpha: 1.0)

        let textView = NSTextView()
        textView.isEditable = false
        textView.isSelectable = true
        textView.isRichText = true
        textView.importsGraphics = false
        textView.drawsBackground = true
        textView.backgroundColor = NSColor(red: 0.08, green: 0.09, blue: 0.13, alpha: 1.0)
        textView.textContainerInset = NSSize(width: 12, height: 12)
        textView.isVerticallyResizable = true
        textView.isHorizontallyResizable = true
        textView.autoresizingMask = [.width]
        textView.textContainer?.widthTracksTextView = false
        textView.textContainer?.containerSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)

        scrollView.documentView = textView
        applyText(to: textView, coordinator: context.coordinator)
        return scrollView
    }

    func updateNSView(_ scrollView: NSScrollView, context: Context) {
        guard let textView = scrollView.documentView as? NSTextView else { return }
        if context.coordinator.lastText != text || context.coordinator.lastIsDiff != isDiff {
            applyText(to: textView, coordinator: context.coordinator)
        }
    }

    private func applyText(to textView: NSTextView, coordinator: Coordinator) {
        coordinator.lastText = text
        coordinator.lastIsDiff = isDiff
        let attr = MACDiffFormatter.attributedDiff(text, isDiff: isDiff)
        textView.textStorage?.setAttributedString(attr)
        textView.scrollToBeginningOfDocument(nil)
    }
}

public struct MACFilePreviewSheet: View {
    public let preview: FilePreviewItem
    public let workspace: MACWorkspace
    @Environment(\.dismiss) private var dismiss
    @StateObject private var sheetState: FilePreviewSheetState

    public init(preview: FilePreviewItem, workspace: MACWorkspace) {
        self.preview = preview
        self.workspace = workspace
        self._sheetState = StateObject(wrappedValue: FilePreviewSheetState(initialPreview: preview, workspace: workspace))
    }

    private var cur: FilePreviewItem {
        sheetState.activePreview
    }

    private var isSelectedEntryAttachment: Bool {
        cur.entries.first(where: { $0.id == cur.selectedEntryId })?.isAttachment ?? false
    }

    private var displayedDiffOrAttachmentText: (text: String, isDiff: Bool)? {
        if let diff = cur.commitDiff, !diff.isEmpty {
            return (diff, true)
        }
        if isSelectedEntryAttachment, let content = cur.content, !content.isEmpty {
            return (content, false)
        }
        return nil
    }

    private var attachmentEntries: [FilePreviewSourceEntry] {
        cur.entries.filter(\.isAttachment)
    }

    private var modifiedEntries: [FilePreviewSourceEntry] {
        cur.entries.filter { !$0.isAttachment }
    }

    public var body: some View {
        VStack(spacing: 0) {
            // Header
            HStack(spacing: 10) {
                Image(systemName: cur.isImage ? "photo.fill" : "arrow.left.arrow.right.square.fill")
                    .font(.system(size: 16))
                    .foregroundColor(.accentColor)

                VStack(alignment: .leading, spacing: 2) {
                    HStack(spacing: 6) {
                        Text(cur.fileName)
                            .font(.system(size: 14, weight: .bold))
                            .lineLimit(1)

                        if let diff = cur.commitDiff, !diff.isEmpty {
                            let stats = MACDiffFormatter.diffLineStats(diff)
                            HStack(spacing: 4) {
                                Text("+\(stats.added)")
                                    .font(.system(size: 10.5, weight: .bold, design: .monospaced))
                                    .foregroundColor(.green)
                                Text("-\(stats.removed)")
                                    .font(.system(size: 10.5, weight: .bold, design: .monospaced))
                                    .foregroundColor(.red)
                            }
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1.5)
                            .background(Color.primary.opacity(0.06))
                            .cornerRadius(4)
                        } else if !cur.fileSizeFormatted.isEmpty {
                            Text(cur.fileSizeFormatted)
                                .font(.system(size: 10, design: .monospaced))
                                .lineLimit(1)
                                .fixedSize(horizontal: true, vertical: false)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1.5)
                                .background(Color.primary.opacity(0.06))
                                .cornerRadius(4)
                                .foregroundColor(.secondary)
                        }
                    }

                    Text(cur.absolutePath ?? cur.relativePath)
                        .font(.system(size: 11, design: .monospaced))
                        .foregroundColor(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .textSelection(.enabled)
                }

                Spacer(minLength: 12)

                if cur.fileExists, let abs = cur.absolutePath {
                    Button {
                        NSWorkspace.shared.selectFile(abs, inFileViewerRootedAtPath: "")
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "folder")
                            Text("Finder")
                                .lineLimit(1)
                        }
                        .font(.system(size: 11.5, weight: .medium))
                        .lineLimit(1)
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.small)
                    .fixedSize(horizontal: true, vertical: false)
                    .help("Show file in Finder")
                }

                Button("Done") {
                    dismiss()
                }
                .keyboardShortcut(.cancelAction)
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .fixedSize(horizontal: true, vertical: false)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 12)
            .background(Color(NSColor.windowBackgroundColor))

            Divider()

            // Split layout: left file switcher (when > 1 file in message) + right viewer
            HStack(spacing: 0) {
                if cur.entries.count > 1 {
                    ScrollView {
                        VStack(alignment: .leading, spacing: 10) {
                            if !attachmentEntries.isEmpty {
                                VStack(alignment: .leading, spacing: 3) {
                                    Text("ATTACHED (\(attachmentEntries.count))")
                                        .font(.system(size: 9.5, weight: .bold))
                                        .foregroundColor(.secondary)
                                        .padding(.horizontal, 6)

                                    ForEach(attachmentEntries) { entry in
                                        sidebarRow(entry: entry, icon: "paperclip")
                                    }
                                }
                            }

                            if !modifiedEntries.isEmpty {
                                VStack(alignment: .leading, spacing: 3) {
                                    Text("MODIFIED (\(modifiedEntries.count))")
                                        .font(.system(size: 9.5, weight: .bold))
                                        .foregroundColor(.secondary)
                                        .padding(.horizontal, 6)

                                    ForEach(modifiedEntries) { entry in
                                        sidebarRow(entry: entry, icon: "doc.text")
                                    }
                                }
                            }
                        }
                        .padding(10)
                    }
                    .frame(width: 230)
                    .background(Color.primary.opacity(0.025))

                    Divider()
                }

                // Viewer Body
                Group {
                    if cur.isImage,
                       let abs = cur.absolutePath,
                       let nsImg = NSImage(contentsOfFile: abs) {
                        ScrollView([.horizontal, .vertical]) {
                            Image(nsImage: nsImg)
                                .resizable()
                                .scaledToFit()
                                .frame(maxWidth: .infinity, maxHeight: .infinity)
                                .padding(20)
                        }
                        .background(Color.primary.opacity(0.02))
                    } else if let payload = displayedDiffOrAttachmentText {
                        MACDiffConsoleView(text: payload.text, isDiff: payload.isDiff)
                    } else if let err = cur.error {
                        VStack(spacing: 12) {
                            Image(systemName: "exclamationmark.triangle")
                                .font(.system(size: 32))
                                .foregroundColor(.orange)
                            Text(err)
                                .font(.system(size: 13, weight: .medium))
                                .foregroundColor(.secondary)
                            if let abs = cur.absolutePath {
                                Text(abs)
                                    .font(.system(size: 11, design: .monospaced))
                                    .foregroundColor(.secondary)
                                    .textSelection(.enabled)
                            }
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                        .padding(24)
                    } else {
                        VStack(spacing: 8) {
                            Image(systemName: "arrow.left.arrow.right.square")
                                .font(.system(size: 28))
                                .foregroundColor(.secondary)
                            Text("No diff changes found for this file.")
                                .font(.system(size: 13, weight: .medium))
                                .foregroundColor(.secondary)
                        }
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                    }
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
            }
        }
        .frame(minWidth: 760, idealWidth: 940, minHeight: 500, idealHeight: 640)
    }

    private func sidebarRow(entry: FilePreviewSourceEntry, icon: String) -> some View {
        let isSelected = entry.id == cur.selectedEntryId
        let shortName = URL(fileURLWithPath: entry.label).lastPathComponent
        return Button {
            sheetState.selectEntry(entry)
        } label: {
            VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 5) {
                    Image(systemName: icon)
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundColor(isSelected ? .accentColor : .secondary)
                    Text(shortName)
                        .font(.system(size: 11.5, weight: isSelected ? .semibold : .regular))
                        .foregroundColor(isSelected ? .accentColor : .primary)
                        .lineLimit(1)
                }
                if entry.label != shortName {
                    Text(entry.label)
                        .font(.system(size: 9.5, design: .monospaced))
                        .foregroundColor(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 5)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(isSelected ? Color.accentColor.opacity(0.14) : Color.clear)
            )
        }
        .buttonStyle(.plain)
        .help(entry.label)
    }
}
