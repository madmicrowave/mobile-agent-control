import AppKit
import Combine
import SwiftUI

// MARK: - Reusable Layout & Control Primitives (Zero AppKit Picker/GroupBox Glitches)

private struct MACSectionNoticeRow: View {
    let notice: MACSectionNotice
    let onDismiss: (() -> Void)?

    private var tintColor: Color {
        switch notice.severity {
        case .success:
            return .green
        case .warning:
            return .orange
        case .error:
            return .red
        case .info:
            return .accentColor
        }
    }

    private var iconName: String {
        switch notice.severity {
        case .success:
            return "checkmark.circle.fill"
        case .warning:
            return "exclamationmark.triangle.fill"
        case .error:
            return "xmark.octagon.fill"
        case .info:
            return "info.circle.fill"
        }
    }

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: iconName)
                .font(.system(size: 12, weight: .semibold))
                .foregroundColor(tintColor)
            Text(notice.message)
                .font(.system(size: 12, weight: .medium))
                .lineLimit(2)
            Spacer(minLength: 8)
            if let onDismiss = onDismiss {
                Button("Dismiss") {
                    onDismiss()
                }
                .buttonStyle(.borderless)
                .font(.system(size: 11, weight: .semibold))
                .fixedSize()
            }
        }
        .padding(.horizontal, 10)
        .padding(.vertical, 7)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(tintColor.opacity(0.11))
        .cornerRadius(6)
    }
}

private struct MACSectionCard<Trailing: View, Content: View>: View {
    let title: String
    let systemImage: String
    let autoSaveState: MACAutoSaveIconState?
    let notice: MACSectionNotice?
    let onDismissNotice: (() -> Void)?
    let trailing: Trailing
    let content: Content

    init(
        title: String,
        systemImage: String,
        autoSaveState: MACAutoSaveIconState? = nil,
        notice: MACSectionNotice? = nil,
        onDismissNotice: (() -> Void)? = nil,
        @ViewBuilder trailing: () -> Trailing,
        @ViewBuilder content: () -> Content
    ) {
        self.title = title
        self.systemImage = systemImage
        self.autoSaveState = autoSaveState
        self.notice = notice
        self.onDismissNotice = onDismissNotice
        self.trailing = trailing()
        self.content = content()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            HStack(spacing: 10) {
                HStack(spacing: 8) {
                    Image(systemName: systemImage)
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundColor(.accentColor)
                    Text(title)
                        .font(.system(size: 13.5, weight: .bold))
                }
                Spacer(minLength: 8)
                trailing
                if let autoSaveState = autoSaveState {
                    MACAutoSaveIconView(state: autoSaveState)
                }
            }

            Divider()

            if let notice = notice {
                MACSectionNoticeRow(notice: notice, onDismiss: onDismissNotice)
            }

            VStack(alignment: .leading, spacing: 12) {
                content
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(Color.primary.opacity(0.045))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .stroke(Color.primary.opacity(0.10), lineWidth: 1)
        )
    }
}

extension MACSectionCard where Trailing == EmptyView {
    init(
        title: String,
        systemImage: String,
        autoSaveState: MACAutoSaveIconState? = nil,
        notice: MACSectionNotice? = nil,
        onDismissNotice: (() -> Void)? = nil,
        @ViewBuilder content: () -> Content
    ) {
        self.init(
            title: title,
            systemImage: systemImage,
            autoSaveState: autoSaveState,
            notice: notice,
            onDismissNotice: onDismissNotice,
            trailing: { EmptyView() },
            content: content
        )
    }
}

public enum MACAutoSaveIconState: Equatable {
    case idle
    case saving
    case saved
}

public struct MACAutoSaveIconView: View {
    public let state: MACAutoSaveIconState

    public init(state: MACAutoSaveIconState) {
        self.state = state
    }

    private var helpText: String {
        switch state {
        case .idle:
            return "Auto-save ready"
        case .saving:
            return "Saving…"
        case .saved:
            return "Saved"
        }
    }

    public var body: some View {
        ZStack {
            switch state {
            case .idle:
                Image(systemName: "checkmark.circle.fill")
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundColor(Color.secondary.opacity(0.55))
            case .saving:
                ProgressView()
                    .controlSize(.small)
                    .scaleEffect(0.75)
            case .saved:
                Image(systemName: "checkmark.circle.fill")
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundColor(.green)
            }
        }
        .frame(width: 16, height: 16)
        .fixedSize()
        .help(helpText)
        .animation(.easeInOut(duration: 0.16), value: state)
    }
}

@MainActor
public final class MACAutoSaveStateMachine<Key: Hashable> {
    public private(set) var states: [Key: MACAutoSaveIconState] = [:]
    private var savingKeys = Set<Key>()
    private var finishSaveWorkItems: [Key: DispatchWorkItem] = [:]
    private var returnIdleWorkItems: [Key: DispatchWorkItem] = [:]
    public var onChange: (([Key: MACAutoSaveIconState]) -> Void)?

    public init(onChange: (([Key: MACAutoSaveIconState]) -> Void)? = nil) {
        self.onChange = onChange
    }

    public func state(for key: Key) -> MACAutoSaveIconState {
        states[key] ?? .idle
    }

    /// Marks `key` as `.saving` immediately (used when debounced editing starts).
    public func beginSaving(for key: Key) {
        finishSaveWorkItems[key]?.cancel()
        finishSaveWorkItems.removeValue(forKey: key)
        returnIdleWorkItems[key]?.cancel()
        returnIdleWorkItems.removeValue(forKey: key)
        savingKeys.insert(key)
        if states[key] != .saving {
            states[key] = .saving
            onChange?(states)
        }
    }

    /// Transitions all keys currently in `.saving` to `.saved` (green checkmark), then back to `.idle` (gray checkmark).
    public func completePendingSaves(savedHighlightDuration: TimeInterval = 1.2) {
        let keysToComplete = Array(savingKeys)
        savingKeys.removeAll()
        for key in keysToComplete {
            transitionToSavedThenIdle(for: key, savedHighlightDuration: savedHighlightDuration)
        }
    }

    /// Runs a full `.saving` (loader) -> `.saved` (green checkmark) -> `.idle` (gray checkmark) cycle for immediate saves.
    public func pulseSave(
        for key: Key,
        savingDuration: TimeInterval = 0.30,
        savedHighlightDuration: TimeInterval = 1.2
    ) {
        beginSaving(for: key)
        savingKeys.remove(key)
        let finishWork = DispatchWorkItem { [weak self] in
            guard let self = self else { return }
            self.finishSaveWorkItems.removeValue(forKey: key)
            self.transitionToSavedThenIdle(for: key, savedHighlightDuration: savedHighlightDuration)
        }
        finishSaveWorkItems[key] = finishWork
        if savingDuration > 0 {
            DispatchQueue.main.asyncAfter(deadline: .now() + savingDuration, execute: finishWork)
        } else {
            finishWork.perform()
        }
    }

    private func transitionToSavedThenIdle(for key: Key, savedHighlightDuration: TimeInterval) {
        finishSaveWorkItems[key]?.cancel()
        finishSaveWorkItems.removeValue(forKey: key)
        returnIdleWorkItems[key]?.cancel()

        states[key] = .saved
        onChange?(states)

        let idleWork = DispatchWorkItem { [weak self] in
            guard let self = self else { return }
            self.returnIdleWorkItems.removeValue(forKey: key)
            if self.states[key] == .saved {
                self.states[key] = .idle
                self.onChange?(self.states)
            }
        }
        returnIdleWorkItems[key] = idleWork
        if savedHighlightDuration > 0 {
            DispatchQueue.main.asyncAfter(deadline: .now() + savedHighlightDuration, execute: idleWork)
        } else {
            idleWork.perform()
        }
    }
}

private struct MACSegmentedOption<Value: Equatable>: Identifiable {
    let id: String
    let title: String
    let value: Value
    var isEnabled: Bool = true
    var disabledReason: String? = nil

    init(id: String, title: String, value: Value, isEnabled: Bool = true, disabledReason: String? = nil) {
        self.id = id
        self.title = title
        self.value = value
        self.isEnabled = isEnabled
        self.disabledReason = disabledReason
    }
}

private struct MACSegmentedPicker<Value: Equatable>: View {
    let options: [MACSegmentedOption<Value>]
    @Binding var selection: Value

    var body: some View {
        HStack(spacing: 3) {
            ForEach(options) { option in
                let isSelected = (selection == option.value)
                let enabled = option.isEnabled
                Button {
                    if enabled {
                        selection = option.value
                    }
                } label: {
                    HStack(spacing: 4) {
                        if !enabled {
                            Image(systemName: "lock.fill")
                                .font(.system(size: 8.5))
                        }
                        Text(option.title)
                            .font(.system(size: 12, weight: isSelected ? .semibold : .medium))
                            .lineLimit(1)
                    }
                    .foregroundColor(isSelected ? (enabled ? .white : Color.white.opacity(0.75)) : (enabled ? .primary : Color.secondary.opacity(0.40)))
                    .padding(.horizontal, 8)
                    .padding(.vertical, 5)
                    .frame(maxWidth: .infinity)
                    .background(
                        RoundedRectangle(cornerRadius: 6, style: .continuous)
                            .fill(isSelected ? (enabled ? Color.accentColor : Color.secondary.opacity(0.35)) : Color.clear)
                    )
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .help(enabled ? "" : (option.disabledReason ?? "Cannot select until configured in General → AI Engines & Models"))
            }
        }
        .padding(3)
        .background(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .fill(Color.primary.opacity(0.07))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 8, style: .continuous)
                .stroke(Color.primary.opacity(0.12), lineWidth: 1)
        )
    }
}

private struct MACEngineTabButton: View {
    let title: String
    let systemImage: String
    let isSelected: Bool
    let isConfigured: Bool
    let onSelect: () -> Void

    var body: some View {
        Button(action: onSelect) {
            HStack(spacing: 6) {
                Image(systemName: systemImage)
                    .font(.system(size: 12, weight: .semibold))
                    .foregroundColor(isSelected ? .white : .secondary)

                Text(title)
                    .font(.system(size: 12.5, weight: isSelected ? .bold : .medium))

                if isConfigured {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.system(size: 11.5, weight: .bold))
                        .foregroundColor(isSelected ? .white : .green)
                }
            }
            .foregroundColor(isSelected ? .white : .primary)
            .padding(.horizontal, 12)
            .padding(.vertical, 7)
            .frame(maxWidth: .infinity)
            .background(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill(isSelected ? Color.accentColor : Color.primary.opacity(0.045))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .stroke(isSelected ? Color.accentColor : Color.primary.opacity(0.10), lineWidth: 1)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

private struct MACSubtabButton: View {
    let title: String
    let isSelected: Bool
    let isConfigured: Bool
    let onSelect: () -> Void

    var body: some View {
        Button(action: onSelect) {
            HStack(spacing: 5) {
                Text(title)
                    .font(.system(size: 11.5, weight: isSelected ? .bold : .medium))

                if isConfigured {
                    Image(systemName: "checkmark.circle.fill")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundColor(isSelected ? .white : .green)
                }
            }
            .foregroundColor(isSelected ? .white : .primary)
            .padding(.horizontal, 10)
            .padding(.vertical, 5)
            .background(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .fill(isSelected ? Color.accentColor : Color.primary.opacity(0.04))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 6, style: .continuous)
                    .stroke(isSelected ? Color.accentColor : Color.primary.opacity(0.09), lineWidth: 1)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }
}

// MARK: - Live Inline Validation Primitives (Errors & Warnings Only)

private enum MACValidationSeverity: Equatable {
    case warning
    case error
}

private struct MACValidationStatus: Equatable {
    let message: String
    let severity: MACValidationSeverity
}

private struct MACValidationMessage: View {
    let status: MACValidationStatus

    var iconName: String {
        switch status.severity {
        case .warning: return "exclamationmark.triangle.fill"
        case .error: return "xmark.circle.fill"
        }
    }

    var tintColor: Color {
        switch status.severity {
        case .warning: return .orange
        case .error: return .red
        }
    }

    var body: some View {
        HStack(spacing: 5) {
            Image(systemName: iconName)
                .font(.system(size: 11, weight: .semibold))
            Text(status.message)
                .font(.system(size: 11))
        }
        .foregroundColor(tintColor)
        .padding(.top, 2)
    }
}

private enum MACValidationUtils {
    static func validateUrl(_ urlString: String, label: String = "URL") -> MACValidationStatus? {
        let trimmed = urlString.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty { return nil }
        guard let url = URL(string: trimmed),
              let scheme = url.scheme?.lowercased(),
              ["http", "https"].contains(scheme),
              let host = url.host, !host.isEmpty else {
            return MACValidationStatus(message: "\(label) must start with http:// or https://", severity: .error)
        }
        return nil
    }

    static func validateTelegramToken(_ token: String) -> MACValidationStatus? {
        let trimmed = token.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            return MACValidationStatus(message: "Telegram bot token is required to start the bot", severity: .warning)
        }
        let parts = trimmed.split(separator: ":", maxSplits: 1)
        if parts.count != 2 || Int64(parts[0]) == nil || parts[1].count < 20 {
            return MACValidationStatus(message: "Invalid format (expected <bot_id>:<token>, e.g. 123456789:AAHxId...)", severity: .error)
        }
        return nil
    }

    static func validateExecutablePath(_ path: String, binaryName: String) -> MACValidationStatus? {
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            return nil
        }
        let expanded = MACPathUtils.expandPath(trimmed)
        var isDir: ObjCBool = false
        if !FileManager.default.fileExists(atPath: expanded, isDirectory: &isDir) {
            if !trimmed.contains("/") && MACPathUtils.findExecutableInPath(trimmed) != nil {
                return nil
            }
            return MACValidationStatus(message: "File not found on disk at '\(expanded)'", severity: .error)
        }
        if isDir.boolValue {
            return MACValidationStatus(message: "Path is a directory, not an executable binary file (e.g. \(expanded)/\(binaryName))", severity: .error)
        }
        if !FileManager.default.isExecutableFile(atPath: expanded) {
            return MACValidationStatus(message: "File exists but lacks executable permission (chmod +x required)", severity: .error)
        }
        return nil
    }

    static func validateWorkspaceLabel(_ label: String) -> MACValidationStatus? {
        let trimmed = label.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            return MACValidationStatus(message: "Workspace label is required (shown in Telegram)", severity: .error)
        }
        return nil
    }

    static func validateFolderPath(_ path: String) -> MACValidationStatus? {
        let trimmed = path.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            return MACValidationStatus(message: "Workspace root folder path is required", severity: .error)
        }
        let expanded = MACPathUtils.expandPath(trimmed)
        var isDir: ObjCBool = false
        guard FileManager.default.fileExists(atPath: expanded, isDirectory: &isDir) else {
            return MACValidationStatus(message: "Folder does not exist on disk: \(expanded)", severity: .error)
        }
        guard isDir.boolValue else {
            return MACValidationStatus(message: "Path points to a file, not a directory", severity: .error)
        }
        if MACPathUtils.hasGitRepository(at: expanded, maxSubdirectoryLevels: 2) {
            return nil
        } else {
            return MACValidationStatus(message: "Folder exists, but no .git repository detected", severity: .warning)
        }
    }
}

// MARK: - Root App Window View (4 Tabs: Settings, Workspaces, Tutorial, Logbook)

public struct MACSettingsRootView: View {
    @ObservedObject public var appState: MACAppState
    public var onStartRequested: () -> Void
    public var onRestartRequested: () -> Void
    public var onStopRequested: () -> Void

    public init(
        appState: MACAppState,
        onStartRequested: @escaping () -> Void,
        onRestartRequested: @escaping () -> Void,
        onStopRequested: @escaping () -> Void
    ) {
        self.appState = appState
        self.onStartRequested = onStartRequested
        self.onRestartRequested = onRestartRequested
        self.onStopRequested = onStopRequested
    }

    public var body: some View {
        VStack(spacing: 0) {
            headerBar
            Divider()

            if let banner = appState.statusBannerMessage {
                let isWarning = (appState.globalBannerSeverity == .warning)
                let bannerColor: Color = isWarning ? .orange : .red
                HStack(spacing: 10) {
                    Image(systemName: isWarning ? "exclamationmark.triangle.fill" : "exclamationmark.octagon.fill")
                        .font(.system(size: 13, weight: .semibold))
                        .foregroundColor(bannerColor)
                    Text(banner)
                        .font(.system(size: 12.5, weight: .medium))
                        .lineLimit(2)
                    Spacer()
                    Button("Dismiss") {
                        appState.clearGlobalAlert()
                    }
                    .buttonStyle(.borderless)
                    .font(.system(size: 11.5, weight: .semibold))
                    .fixedSize()
                }
                .padding(.horizontal, 16)
                .padding(.vertical, 8)
                .background(bannerColor.opacity(0.14))
                Divider()
            }

            tabNavigationBar
            Divider()

            MACPersistentPanesHost(
                keys: MACSettingsTab.allCases,
                selectedKey: appState.selectedTab
            ) { tab in
                switch tab {
                case .general:
                    GeneralTabView(appState: appState)
                case .workspaces:
                    WorkspacesTabView(appState: appState)
                case .tutorial:
                    TutorialTabView(appState: appState)
                case .liveActivity:
                    LiveActivityTabView(appState: appState)
                }
            }
            .padding(16)
            .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        }
        .frame(minWidth: 800, minHeight: 640)
        .onAppear {
            MACOutsideClickUnfocusMonitor.installIfNeeded()
        }
    }

    private var tabNavigationBar: some View {
        HStack(spacing: 6) {
            tabItemButton(.general, title: "Settings", icon: "gearshape.2.fill")
            tabItemButton(.workspaces, title: "Workspaces", icon: "folder.badge.gearshape")
            tabItemButton(.tutorial, title: "Tutorial", icon: "book.fill")
            tabItemButton(.liveActivity, title: "Logbook", icon: "terminal.fill")
            Spacer(minLength: 0)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(Color.primary.opacity(0.025))
    }

    private func tabItemButton(_ tab: MACSettingsTab, title: String, icon: String) -> some View {
        let isSelected = (appState.selectedTab == tab)
        return Button {
            appState.selectedTab = tab
        } label: {
            HStack(spacing: 6) {
                Image(systemName: icon)
                    .font(.system(size: 12, weight: .semibold))
                Text(title)
                    .font(.system(size: 12.5, weight: isSelected ? .semibold : .medium))
                    .lineLimit(1)
            }
            .foregroundColor(isSelected ? .white : .primary)
            .padding(.horizontal, 12)
            .padding(.vertical, 6)
            .background(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .fill(isSelected ? Color.accentColor : Color.primary.opacity(0.05))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 7, style: .continuous)
                    .stroke(isSelected ? Color.accentColor : Color.primary.opacity(0.10), lineWidth: 1)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .fixedSize()
    }

    public static func headerActionButtonTitles(for status: MACBotRunStatus) -> [String] {
        status.isRunningOrStarting ? ["Stop"] : ["Start..."]
    }

    private var headerBar: some View {
        HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
                HStack(spacing: 8) {
                    HStack(alignment: .center, spacing: 8) {
                        Text("AI")
                            .font(.system(size: 12.5, weight: .black))
                            .foregroundColor(.accentColor)
                        Text("MAC")
                            .font(.system(size: 15.5, weight: .black))
                        Text("— Mobile Agent Control")
                            .font(.system(size: 15, weight: .bold))
                    }
                    .fixedSize()
                    Text(appState.status.statusMenuTitle)
                        .font(.system(size: 12, weight: .semibold))
                        .lineLimit(1)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(statusBadgeColor.opacity(0.16))
                        .cornerRadius(6)
                }
                Text("Data directory: \((appState.configStore.dataDir.path as NSString).abbreviatingWithTildeInPath)")
                    .font(.system(size: 11))
                    .foregroundColor(.secondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }

            Spacer()

            HStack(spacing: 8) {
                ForEach(Self.headerActionButtonTitles(for: appState.status), id: \.self) { title in
                    if title == "Stop" {
                        Button("Stop") {
                            onStopRequested()
                        }
                        .tint(.red)
                        .fixedSize()
                    } else if title == "Start..." {
                        Button("Start...") {
                            onStartRequested()
                        }
                        .buttonStyle(.borderedProminent)
                        .fixedSize()
                    }
                }
            }
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
    }

    private var statusBadgeColor: Color {
        switch appState.status {
        case .running: return .green
        case .starting: return .orange
        case .stopped: return .secondary
        case .error: return .red
        }
    }
}

// MARK: - Tab 1: General (3 Sections: Jenkins / Telegram / AGY)

private enum GeneralSettingsBox: Hashable {
    case general
    case aiEngines
    case telegram
    case cicd
}

@MainActor
private final class GeneralTabVM: ObservableObject {
    private var isSyncing: Bool = false
    private var cancellables = Set<AnyCancellable>()
    private let autoSaveSubject = PassthroughSubject<Void, Never>()
    @Published var boxSaveStates: [GeneralSettingsBox: MACAutoSaveIconState] = [:]
    private lazy var saveStateMachine = MACAutoSaveStateMachine<GeneralSettingsBox> { [weak self] updated in
        self?.boxSaveStates = updated
    }
    var didInitialLoad: Bool = false
    var onAutoSave: (() -> Void)?

    func saveState(for box: GeneralSettingsBox) -> MACAutoSaveIconState {
        boxSaveStates[box] ?? .idle
    }

    func pulseBoxSave(_ box: GeneralSettingsBox) {
        guard !isSyncing else { return }
        saveStateMachine.pulseSave(for: box)
    }

    private func bindAutoSaveField<Value>(_ publisher: Published<Value>.Publisher, box: GeneralSettingsBox) {
        publisher
            .dropFirst()
            .sink { [weak self] (_: Value) in
                guard let self = self, !self.isSyncing else { return }
                self.saveStateMachine.beginSaving(for: box)
                self.autoSaveSubject.send(())
            }
            .store(in: &cancellables)
    }

    init() {
        bindAutoSaveField($jenkinsDraft, box: .cicd)
        bindAutoSaveField($timeoutMinutes, box: .cicd)
        bindAutoSaveField($agentTimeoutMinutes, box: .aiEngines)
        bindAutoSaveField($autoUpdateEnabled, box: .general)
        bindAutoSaveField($preventSleepWhileRunning, box: .general)
        bindAutoSaveField($githubDraft, box: .cicd)
        bindAutoSaveField($googleCloudDraft, box: .cicd)
        bindAutoSaveField($botToken, box: .telegram)
        bindAutoSaveField($telegramApiBaseUrl, box: .telegram)
        bindAutoSaveField($allowedUsersText, box: .telegram)
        bindAutoSaveField($historyCount, box: .telegram)
        bindAutoSaveField($agyBinPath, box: .aiEngines)
        bindAutoSaveField($aiderBinPath, box: .aiEngines)
        bindAutoSaveField($codexBinPath, box: .aiEngines)
        bindAutoSaveField($cloudCodeBinPath, box: .aiEngines)
        bindAutoSaveField($agentEngine, box: .aiEngines)
        bindAutoSaveField($defaultModelFamily, box: .aiEngines)
        bindAutoSaveField($defaultModelLevel, box: .aiEngines)
        bindAutoSaveField($deepseekApiKey, box: .aiEngines)
        bindAutoSaveField($openaiApiKey, box: .aiEngines)
        bindAutoSaveField($anthropicApiKey, box: .aiEngines)
        bindAutoSaveField($qwenApiKey, box: .aiEngines)
        bindAutoSaveField($customApiBaseUrl, box: .aiEngines)
        bindAutoSaveField($customApiKey, box: .aiEngines)

        autoSaveSubject
            .debounce(for: RunLoop.SchedulerTimeType.Stride.milliseconds(300), scheduler: RunLoop.main)
            .sink { [weak self] (_: Void) in
                guard let self = self, !self.isSyncing else { return }
                self.onAutoSave?()
                self.saveStateMachine.completePendingSaves()
            }
            .store(in: &cancellables)
    }

    func performSync(_ block: () -> Void) {
        isSyncing = true
        block()
        DispatchQueue.main.async { [weak self] in
            self?.isSyncing = false
        }
    }

    // 1. CI/CD (Tabs: Jenkins, GitHub, Google Cloud)
    @Published var selectedCiTab: String = "jenkins" // "jenkins", "github", "google"

    // Jenkins
    @Published var jenkinsDraft: MACJenkinsConfig = MACJenkinsConfig()
    @Published var showJenkinsToken: Bool = false
    @Published var timeoutMinutes: Int = 25
    @Published var agentTimeoutMinutes: Int = MACPathUtils.defaultAgentTimeoutMinutes
    @Published var agentTimeoutText: String = "\(MACPathUtils.defaultAgentTimeoutMinutes)"
    @Published var autoUpdateEnabled: Bool = true
    @Published var preventSleepWhileRunning: Bool = true
    @Published var isTestingJenkins: Bool = false

    func handleAgentTimeoutTextChanged(_ rawText: String) {
        let digits = String(rawText.filter { $0.isNumber }.prefix(4))
        if digits != rawText {
            agentTimeoutText = digits
        }
        if let val = Int(digits) {
            let norm = MACPathUtils.normalizeAgentTimeoutMinutes(val)
            if agentTimeoutMinutes != norm {
                agentTimeoutMinutes = norm
            }
        }
    }

    func commitAgentTimeoutText() {
        let digits = agentTimeoutText.filter { $0.isNumber }
        let norm: Int
        if digits.isEmpty {
            norm = MACPathUtils.defaultAgentTimeoutMinutes
        } else {
            norm = MACPathUtils.normalizeAgentTimeoutMinutes(Int(digits) ?? MACPathUtils.defaultAgentTimeoutMinutes)
        }
        if agentTimeoutMinutes != norm {
            agentTimeoutMinutes = norm
        }
        let formatted = "\(norm)"
        if agentTimeoutText != formatted {
            agentTimeoutText = formatted
        }
    }

    func stepAgentTimeoutUp() {
        let next = agentTimeoutMinutes == 0 ? MACPathUtils.minAgentTimeoutMinutes : min(1440, agentTimeoutMinutes + 5)
        agentTimeoutMinutes = next
        agentTimeoutText = "\(next)"
    }

    func stepAgentTimeoutDown() {
        let next = agentTimeoutMinutes <= MACPathUtils.minAgentTimeoutMinutes ? 0 : agentTimeoutMinutes - 5
        agentTimeoutMinutes = next
        agentTimeoutText = "\(next)"
    }
    @Published var jenkinsTestMessage: String?
    @Published var jenkinsTestSucceeded: Bool = false

    // GitHub
    @Published var githubDraft: MACGitHubConfig = MACGitHubConfig()
    @Published var showGitHubToken: Bool = false
    @Published var isTestingGitHub: Bool = false
    @Published var githubTestMessage: String?
    @Published var githubTestSucceeded: Bool = false

    // Google Cloud
    @Published var googleCloudDraft: MACGoogleCloudConfig = MACGoogleCloudConfig()
    @Published var showGcpKey: Bool = false
    @Published var isTestingGoogleCloud: Bool = false
    @Published var googleCloudTestMessage: String?
    @Published var googleCloudTestSucceeded: Bool = false

    var isJenkinsConfigured: Bool {
        !jenkinsDraft.baseUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var isGitHubConfigured: Bool {
        !githubDraft.token.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var isGoogleCloudConfigured: Bool {
        !googleCloudDraft.projectId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    // 2. Telegram
    @Published var botToken: String = ""
    @Published var showBotToken: Bool = false
    @Published var telegramApiBaseUrl: String = "https://api.telegram.org"
    @Published var allowedUsersText: String = ""
    @Published var historyCount: Int = 20
    @Published var isVerifyingToken: Bool = false
    @Published var tokenCheckMessage: String?
    @Published var tokenCheckSucceeded: Bool = false
    @Published var telegramActionNotice: MACSectionNotice?
    @Published var isSuspendedUsersExpanded: Bool = false

    // 3. AI Agent Runners & Models (Tabs: AGY CLI, Aider CLI, Codex CLI, Cloud Code, Direct API)
    @Published var aiEnginesNotice: MACSectionNotice?

    var activeCiSectionNotice: MACSectionNotice? {
        switch selectedCiTab {
        case "jenkins":
            guard let msg = jenkinsTestMessage else { return nil }
            return MACSectionNotice(message: msg, severity: jenkinsTestSucceeded ? .success : .error)
        case "github":
            guard let msg = githubTestMessage else { return nil }
            return MACSectionNotice(message: msg, severity: githubTestSucceeded ? .success : .error)
        default:
            guard let msg = googleCloudTestMessage else { return nil }
            return MACSectionNotice(message: msg, severity: googleCloudTestSucceeded ? .success : .error)
        }
    }

    func clearActiveCiSectionNotice() {
        switch selectedCiTab {
        case "jenkins":
            jenkinsTestMessage = nil
        case "github":
            githubTestMessage = nil
        default:
            googleCloudTestMessage = nil
        }
    }

    var activeTelegramSectionNotice: MACSectionNotice? {
        if let msg = tokenCheckMessage {
            return MACSectionNotice(message: msg, severity: tokenCheckSucceeded ? .success : .error)
        }
        return telegramActionNotice
    }

    func clearTelegramSectionNotice() {
        tokenCheckMessage = nil
        telegramActionNotice = nil
    }
    @Published var agyBinPath: String = ""
    @Published var aiderBinPath: String = ""
    @Published var codexBinPath: String = ""
    @Published var cloudCodeBinPath: String = ""
    @Published var agentEngine: String = "agy"
    @Published var selectedEngineTab: String = "agy" { // "agy", "aider", "codex", "cloudcode", "direct-api"
        didSet {
            let available = availableModelOptions
            if !available.contains(where: { $0.id == defaultModelFamily }) {
                defaultModelFamily = available.first?.id ?? MACModelOption.defaultAgyModelFamily
            }
        }
    }
    @Published var selectedDirectApiSubtab: String = "deepseek" // "deepseek", "openai", "anthropic", "qwen", "custom"
    @Published var defaultModelFamily: String = MACModelOption.defaultAgyModelFamily {
        didSet {
            let supported = MACModelOption.supportedLevels(forModel: defaultModelFamily, customOptions: autodetectedAgyModels)
            if !supported.contains(defaultModelLevel) {
                defaultModelLevel = supported.contains("high") ? "high" : (supported.last ?? "high")
            }
        }
    }
    @Published var defaultModelLevel: String = MACModelOption.defaultAgyModelLevel
    @Published var autodetectedAgyModels: [MACModelOption] = []
    @Published var isAutodetectingModels: Bool = false

    // Direct API Keys & Endpoints
    @Published var deepseekApiKey: String = ""
    @Published var showDeepseekKey: Bool = false
    @Published var openaiApiKey: String = ""
    @Published var showOpenaiKey: Bool = false
    @Published var anthropicApiKey: String = ""
    @Published var showAnthropicKey: Bool = false
    @Published var qwenApiKey: String = ""
    @Published var showQwenKey: Bool = false
    @Published var customApiBaseUrl: String = ""
    @Published var customApiKey: String = ""
    @Published var showCustomKey: Bool = false

    var isAgyConfigured: Bool {
        MACPathUtils.isExecutableAvailable(agyBinPath)
    }

    var isAiderConfigured: Bool {
        MACPathUtils.isExecutableAvailable(aiderBinPath)
    }

    var isCodexConfigured: Bool {
        MACPathUtils.isExecutableAvailable(codexBinPath)
    }

    var isCloudCodeConfigured: Bool {
        MACPathUtils.isExecutableAvailable(cloudCodeBinPath)
    }

    var isDirectApiConfigured: Bool {
        isDeepSeekConfigured || isOpenAIConfigured || isAnthropicConfigured || isQwenConfigured || isCustomConfigured
    }

    var isDeepSeekConfigured: Bool {
        !deepseekApiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var isOpenAIConfigured: Bool {
        !openaiApiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var isAnthropicConfigured: Bool {
        !anthropicApiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var isQwenConfigured: Bool {
        !qwenApiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var isCustomConfigured: Bool {
        !customApiBaseUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !customApiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var effectiveDefaultModelId: String {
        MACModelOption.normalizeFamilyAndLevel(
            rawModel: defaultModelFamily,
            rawLevel: defaultModelLevel,
            customOptions: autodetectedAgyModels
        ).modelId
    }

    var availableModelOptions: [MACModelOption] {
        MACModelOption.options(
            forEngine: selectedEngineTab,
            autodetectedAgyModels: autodetectedAgyModels
        )
    }

    var selectedDefaultModelLabel: String {
        availableModelOptions.first(where: { $0.id == defaultModelFamily })?.label
            ?? MACModelOption.allOptions.first(where: { $0.id == defaultModelFamily })?.label
            ?? defaultModelFamily
    }
}

private struct GeneralTabView: View {
    @ObservedObject var appState: MACAppState
    @StateObject private var vm = GeneralTabVM()

    private var levelOptions: [MACSegmentedOption<String>] {
        let supported = MACModelOption.supportedLevels(forModel: vm.defaultModelFamily, customOptions: vm.autodetectedAgyModels)
        return supported.map {
            MACSegmentedOption(id: $0, title: $0 == "xhigh" ? "extra high" : $0, value: $0)
        }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                // Section 1: General (Autostart, Sleep Prevention & Backup & Restore)
                settingsSectionCard

                // Section 2: AI Engines & Models
                aiEnginesSectionCard

                // Section 3: Telegram
                telegramSectionCard

                // Section 4: CI/CD Deployment (Jenkins, GitHub, Google Cloud)
                ciCdSectionCard
            }
            .padding(.trailing, 8)
            .padding(.bottom, 12)
        }
        .onAppear {
            vm.onAutoSave = {
                saveAllGeneralSettings(silent: true)
            }
            if !vm.didInitialLoad {
                vm.didInitialLoad = true
                loadFromAppState(preserveSubtabs: false)
            } else {
                loadFromAppState(preserveSubtabs: true)
            }
        }
        .onChange(of: appState.selectedTab) { oldTab, newTab in
            if oldTab == .general && newTab != .general {
                saveAllGeneralSettings(silent: true)
            } else if newTab == .general && vm.didInitialLoad {
                loadFromAppState(preserveSubtabs: true)
            }
        }
        .onDisappear {
            saveAllGeneralSettings(silent: true)
        }
    }

    private var ciCdSectionCard: some View {
        MACSectionCard(
            title: "CI/CD Deployment",
            systemImage: "shippingbox.fill",
            autoSaveState: vm.saveState(for: .cicd),
            notice: vm.activeCiSectionNotice,
            onDismissNotice: { vm.clearActiveCiSectionNotice() }
        ) {
            if vm.selectedCiTab == "jenkins" {
                Button {
                    runJenkinsConnectionTest()
                } label: {
                    HStack(spacing: 5) {
                        if vm.isTestingJenkins {
                            ProgressView().controlSize(.small)
                            Text("Testing...")
                        } else {
                            Image(systemName: "network")
                            Text("Test Jenkins")
                        }
                    }
                }
                .controlSize(.small)
                .disabled(vm.isTestingJenkins || vm.jenkinsDraft.baseUrl.trimmingCharacters(in: .whitespaces).isEmpty)
                .fixedSize()
            } else if vm.selectedCiTab == "github" {
                Button {
                    runGitHubConnectionTest()
                } label: {
                    HStack(spacing: 5) {
                        if vm.isTestingGitHub {
                            ProgressView().controlSize(.small)
                            Text("Testing...")
                        } else {
                            Image(systemName: "network")
                            Text("Test Github")
                        }
                    }
                }
                .controlSize(.small)
                .disabled(vm.isTestingGitHub || vm.githubDraft.token.trimmingCharacters(in: .whitespaces).isEmpty)
                .fixedSize()
            } else {
                Button {
                    runGoogleCloudConnectionTest()
                } label: {
                    HStack(spacing: 5) {
                        if vm.isTestingGoogleCloud {
                            ProgressView().controlSize(.small)
                            Text("Testing...")
                        } else {
                            Image(systemName: "network")
                            Text("Test Google Cloud")
                        }
                    }
                }
                .controlSize(.small)
                .disabled(vm.isTestingGoogleCloud || vm.googleCloudDraft.projectId.trimmingCharacters(in: .whitespaces).isEmpty)
                .fixedSize()
            }
        } content: {
            VStack(alignment: .leading, spacing: 8) {
                Text("CI/CD Provider Tabs")
                    .font(.caption)
                    .foregroundColor(.secondary)

                HStack(spacing: 6) {
                    MACEngineTabButton(
                        title: "Jenkins",
                        systemImage: "server.rack",
                        isSelected: vm.selectedCiTab == "jenkins",
                        isConfigured: vm.isJenkinsConfigured
                    ) {
                        vm.selectedCiTab = "jenkins"
                    }

                    MACEngineTabButton(
                        title: "GitHub",
                        systemImage: "arrow.triangle.pull",
                        isSelected: vm.selectedCiTab == "github",
                        isConfigured: vm.isGitHubConfigured
                    ) {
                        vm.selectedCiTab = "github"
                    }

                    MACEngineTabButton(
                        title: "Google Cloud",
                        systemImage: "cloud.fill",
                        isSelected: vm.selectedCiTab == "google",
                        isConfigured: vm.isGoogleCloudConfigured
                    ) {
                        vm.selectedCiTab = "google"
                    }
                }
            }

            switch vm.selectedCiTab {
            case "jenkins":
                jenkinsTabContent
            case "github":
                githubTabContent
            default:
                googleCloudTabContent
            }
        }
    }

    private var jenkinsTabContent: some View {
        VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 4) {
                Text("Jenkins Base URL")
                    .font(.caption)
                    .foregroundColor(.secondary)
                TextField(text: $vm.jenkinsDraft.baseUrl, prompt: Text(verbatim: "https://jenkins.example.com")) {}
                    .textFieldStyle(.roundedBorder)
                if let status = MACValidationUtils.validateUrl(vm.jenkinsDraft.baseUrl, label: "Jenkins Base URL") {
                    MACValidationMessage(status: status)
                }
            }

            HStack(alignment: .top, spacing: 14) {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Jenkins Username")
                        .font(.caption)
                        .foregroundColor(.secondary)
                    TextField("username", text: $vm.jenkinsDraft.username)
                        .textFieldStyle(.roundedBorder)
                }
                .frame(width: 240, alignment: .leading)

                VStack(alignment: .leading, spacing: 4) {
                    Text("Jenkins API Token")
                        .font(.caption)
                        .foregroundColor(.secondary)
                    HStack(spacing: 8) {
                        if vm.showJenkinsToken {
                            TextField("API Token", text: $vm.jenkinsDraft.apiToken)
                                .textFieldStyle(.roundedBorder)
                        } else {
                            SecureField("API Token", text: $vm.jenkinsDraft.apiToken)
                                .textFieldStyle(.roundedBorder)
                        }
                        Button(vm.showJenkinsToken ? "Hide" : "Show") {
                            vm.showJenkinsToken.toggle()
                        }
                        .fixedSize()
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }

            HStack(alignment: .top, spacing: 16) {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Default Job Folder Prefix (optional)")
                        .font(.caption)
                        .foregroundColor(.secondary)
                    TextField("Leave blank if jobs include full folder path", text: $vm.jenkinsDraft.jobPrefix)
                        .textFieldStyle(.roundedBorder)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                VStack(alignment: .leading, spacing: 4) {
                    Text("Build Timeout")
                        .font(.caption)
                        .foregroundColor(.secondary)
                    HStack(spacing: 8) {
                        Text("\(vm.timeoutMinutes) minutes")
                            .font(.system(size: 12.5, weight: .semibold, design: .monospaced))
                            .frame(width: 92, alignment: .leading)
                        Stepper("", value: $vm.timeoutMinutes, in: 5...120, step: 5)
                            .labelsHidden()
                            .fixedSize()
                    }
                    .padding(.vertical, 2)
                }
                .frame(width: 170, alignment: .leading)
            }

            Toggle("Allow self-signed / insecure TLS certificates", isOn: $vm.jenkinsDraft.insecureTls)
        }
    }

    private var githubTabContent: some View {
        VStack(alignment: .leading, spacing: 10) {
            VStack(alignment: .leading, spacing: 4) {
                Text("GitHub Personal Access Token (PAT)")
                    .font(.caption)
                    .foregroundColor(.secondary)
                HStack(spacing: 8) {
                    if vm.showGitHubToken {
                        TextField("ghp_... or github_pat_...", text: $vm.githubDraft.token)
                            .textFieldStyle(.roundedBorder)
                    } else {
                        SecureField("ghp_... or github_pat_...", text: $vm.githubDraft.token)
                            .textFieldStyle(.roundedBorder)
                    }
                    Button(vm.showGitHubToken ? "Hide" : "Show") {
                        vm.showGitHubToken.toggle()
                    }
                    .fixedSize()
                }
                Text("Requires 'repo' or 'workflow' scope to trigger workflow_dispatch events.")
                    .font(.system(size: 10.5))
                    .foregroundColor(.secondary)
            }

            VStack(alignment: .leading, spacing: 4) {
                Text("Default GitHub Owner / Organization (optional)")
                    .font(.caption)
                    .foregroundColor(.secondary)
                TextField("e.g. your-org or github-username", text: $vm.githubDraft.owner)
                    .textFieldStyle(.roundedBorder)
                Text("Default owner prefix when repository name is specified without owner.")
                    .font(.system(size: 10.5))
                    .foregroundColor(.secondary)
            }
        }
    }

    private var googleCloudTabContent: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .top, spacing: 14) {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Google Cloud Project ID")
                        .font(.caption)
                        .foregroundColor(.secondary)
                    TextField("my-gcp-project-12345", text: $vm.googleCloudDraft.projectId)
                        .textFieldStyle(.roundedBorder)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                VStack(alignment: .leading, spacing: 4) {
                    Text("GCP Region")
                        .font(.caption)
                        .foregroundColor(.secondary)
                    TextField("us-central1", text: $vm.googleCloudDraft.region)
                        .textFieldStyle(.roundedBorder)
                }
                .frame(width: 180, alignment: .leading)
            }

            VStack(alignment: .leading, spacing: 4) {
                Text("Service Account Key / Access Token")
                    .font(.caption)
                    .foregroundColor(.secondary)
                HStack(spacing: 8) {
                    if vm.showGcpKey {
                        TextField("Service Account Key JSON or OAuth Token", text: $vm.googleCloudDraft.serviceAccountKey)
                            .textFieldStyle(.roundedBorder)
                    } else {
                        SecureField("Service Account Key JSON or OAuth Token", text: $vm.googleCloudDraft.serviceAccountKey)
                            .textFieldStyle(.roundedBorder)
                    }
                    Button(vm.showGcpKey ? "Hide" : "Show") {
                        vm.showGcpKey.toggle()
                    }
                    .fixedSize()
                }
                Text("Optional if gcloud CLI is already authenticated locally.")
                    .font(.system(size: 10.5))
                    .foregroundColor(.secondary)
            }
        }
    }

    private var telegramSectionCard: some View {
        MACSectionCard(
            title: "Telegram",
            systemImage: "paperplane.fill",
            autoSaveState: vm.saveState(for: .telegram),
            notice: vm.activeTelegramSectionNotice,
            onDismissNotice: { vm.clearTelegramSectionNotice() }
        ) {
            Button("How to get Token & User ID? Open Tutorial →") {
                appState.selectedTab = .tutorial
            }
            .buttonStyle(.link)
            .font(.system(size: 12, weight: .semibold))
            .fixedSize()
        } content: {
            VStack(alignment: .leading, spacing: 4) {
                Text("Telegram Bot Token (@BotFather)")
                    .font(.caption)
                    .foregroundColor(.secondary)
                HStack(spacing: 8) {
                    if vm.showBotToken {
                        TextField("123456:ABC-DEF...", text: $vm.botToken)
                            .textFieldStyle(.roundedBorder)
                    } else {
                        SecureField("123456:ABC-DEF...", text: $vm.botToken)
                            .textFieldStyle(.roundedBorder)
                    }
                    Button(vm.showBotToken ? "Hide" : "Show") {
                        vm.showBotToken.toggle()
                    }
                    .fixedSize()

                    Button {
                        verifyBotToken()
                    } label: {
                        HStack(spacing: 5) {
                            if vm.isVerifyingToken {
                                ProgressView().controlSize(.small)
                                Text("Verifying...")
                            } else {
                                Image(systemName: "checkmark.shield")
                                Text("Verify Token")
                            }
                        }
                    }
                    .disabled(vm.isVerifyingToken || vm.botToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    .fixedSize()
                }
                if let status = MACValidationUtils.validateTelegramToken(vm.botToken) {
                    MACValidationMessage(status: status)
                }
            }

            HStack(alignment: .top, spacing: 16) {
                VStack(alignment: .leading, spacing: 4) {
                    Text("Allowed Telegram User IDs (comma-separated numeric IDs, blank = anyone with session password)")
                        .font(.caption)
                        .foregroundColor(.secondary)
                    TextField("e.g. 104928374", text: $vm.allowedUsersText)
                        .textFieldStyle(.roundedBorder)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                VStack(alignment: .leading, spacing: 4) {
                    Text("Latest Messages (X)")
                        .font(.caption)
                        .foregroundColor(.secondary)
                    HStack(spacing: 8) {
                        Text("\(vm.historyCount) msgs")
                            .font(.system(size: 12.5, weight: .semibold, design: .monospaced))
                            .frame(width: 64, alignment: .leading)
                        Stepper("", value: $vm.historyCount, in: 1...50)
                            .labelsHidden()
                            .fixedSize()
                    }
                    .padding(.vertical, 2)
                }
                .frame(width: 145, alignment: .leading)
            }

            VStack(alignment: .leading, spacing: 4) {
                Text("Telegram API Base URL")
                    .font(.caption)
                    .foregroundColor(.secondary)
                TextField(text: $vm.telegramApiBaseUrl, prompt: Text(verbatim: "https://api.telegram.org")) {}
                    .textFieldStyle(.roundedBorder)
                if let status = MACValidationUtils.validateUrl(vm.telegramApiBaseUrl, label: "Telegram API URL") {
                    MACValidationMessage(status: status)
                }
            }

            Divider().padding(.vertical, 4)

            VStack(alignment: .leading, spacing: 6) {
                Button {
                    withAnimation(.easeInOut(duration: 0.18)) {
                        vm.isSuspendedUsersExpanded.toggle()
                        if vm.isSuspendedUsersExpanded {
                            appState.reloadConfigFromDisk()
                        }
                    }
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: vm.isSuspendedUsersExpanded ? "chevron.down" : "chevron.right")
                            .font(.system(size: 11, weight: .bold))
                            .foregroundColor(.secondary)
                        Image(systemName: "person.crop.circle.badge.xmark")
                            .foregroundColor(appState.config.suspendedUsers.isEmpty ? .secondary : .orange)
                        Text("Suspended Users (\(appState.config.suspendedUsers.count))")
                            .font(.system(size: 13, weight: .semibold))
                        Spacer()
                        if !appState.config.suspendedUsers.isEmpty {
                            Text("\(appState.config.suspendedUsers.count) blocked")
                                .font(.system(size: 11, weight: .medium))
                                .foregroundColor(.orange)
                                .padding(.horizontal, 6)
                                .padding(.vertical, 2)
                                .background(Color.orange.opacity(0.12))
                                .cornerRadius(4)
                        }
                    }
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                if vm.isSuspendedUsersExpanded {
                    VStack(alignment: .leading, spacing: 8) {
                        if appState.config.suspendedUsers.isEmpty {
                            Text("No suspended users.")
                                .font(.system(size: 12))
                                .foregroundColor(.secondary)
                                .padding(.vertical, 4)
                        } else {
                            ForEach(appState.config.suspendedUsers) { user in
                                HStack(spacing: 12) {
                                    VStack(alignment: .leading, spacing: 2) {
                                        HStack(spacing: 6) {
                                            Text(user.displayName)
                                                .font(.system(size: 13, weight: .semibold))
                                            Text("(\(user.userId))")
                                                .font(.system(size: 11, design: .monospaced))
                                                .foregroundColor(.secondary)
                                        }
                                        HStack(spacing: 8) {
                                            if !user.suspendedAt.isEmpty {
                                                Text("Suspended: \(formatTimestamp(user.suspendedAt))")
                                                    .font(.system(size: 11))
                                                    .foregroundColor(.secondary)
                                            }
                                            Text("\(user.failedAttempts) failed attempts")
                                                .font(.system(size: 11, weight: .semibold))
                                                .foregroundColor(.red)
                                        }
                                    }
                                    Spacer()
                                    Button {
                                        unblockUser(user.userId)
                                    } label: {
                                        HStack(spacing: 4) {
                                            Image(systemName: "lock.open.fill")
                                            Text("Unblock")
                                        }
                                    }
                                    .buttonStyle(.bordered)
                                    .tint(.green)
                                    .controlSize(.small)
                                }
                                .padding(8)
                                .background(Color.red.opacity(0.08))
                                .cornerRadius(6)
                            }
                        }
                    }
                    .padding(.leading, 18)
                    .padding(.top, 4)
                }
            }
        }
    }

    private var settingsSectionCard: some View {
        MACSectionCard(
            title: "General",
            systemImage: "gearshape.fill",
            autoSaveState: vm.saveState(for: .general),
            notice: appState.generalSectionNotice,
            onDismissNotice: { appState.generalSectionNotice = nil }
        ) {
            VStack(alignment: .leading, spacing: 14) {
                Toggle(
                    "Start application automatically at macOS startup (Autostart)",
                    isOn: Binding(
                        get: { appState.launchAtLogin },
                        set: {
                            appState.toggleLaunchAtLogin($0)
                            vm.pulseBoxSave(.general)
                        }
                    )
                )

                Divider()

                VStack(alignment: .leading, spacing: 4) {
                    Toggle(
                        "Prevent macOS from sleep",
                        isOn: $vm.preventSleepWhileRunning
                    )
                    Text("When unchecked, macOS can sleep according to your Mac Energy settings when no workers are running.")
                        .font(.system(size: 11.5))
                        .foregroundColor(.secondary)
                }

                Divider()

                VStack(alignment: .leading, spacing: 10) {
                    HStack(spacing: 6) {
                        Image(systemName: "arrow.triangle.2.circlepath.circle.fill")
                            .foregroundColor(.secondary)
                            .font(.system(size: 13))
                        Text("Backup & Restore")
                            .font(.system(size: 12.5, weight: .semibold))
                    }

                    Text("Export or import all application settings and Workspace configurations as a JSON file. Encrypted exports protect your tokens, passwords, and API keys with a password.")
                        .font(.system(size: 11.5))
                        .foregroundColor(.secondary)

                    HStack(spacing: 12) {
                        Button {
                            DispatchQueue.main.async {
                                MACConfigExportImportManager.exportConfig(appState: appState)
                            }
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: "square.and.arrow.up")
                                    .font(.system(size: 12, weight: .semibold))
                                Text("Export...")
                                    .font(.system(size: 12, weight: .medium))
                            }
                        }
                        .controlSize(.regular)

                        Button {
                            DispatchQueue.main.async {
                                MACConfigExportImportManager.importConfig(appState: appState)
                                loadFromAppState(preserveSubtabs: true)
                                vm.pulseBoxSave(.general)
                            }
                        } label: {
                            HStack(spacing: 6) {
                                Image(systemName: "square.and.arrow.down")
                                    .font(.system(size: 12, weight: .semibold))
                                Text("Import...")
                                    .font(.system(size: 12, weight: .medium))
                            }
                        }
                        .controlSize(.regular)
                    }
                }

                Divider()

                VStack(alignment: .leading, spacing: 6) {
                    HStack(alignment: .center, spacing: 16) {
                        VStack(alignment: .leading, spacing: 4) {
                            Toggle(
                                "Auto-Update",
                                isOn: $vm.autoUpdateEnabled
                            )
                            Text("Automatically checks for updates on launch and installs new versions when available.")
                                .font(.system(size: 11.5))
                                .foregroundColor(.secondary)
                        }
                        .frame(maxWidth: .infinity, alignment: .leading)

                        Button {
                            appState.onCheckForUpdatesRequested?()
                        } label: {
                            HStack(spacing: 6) {
                                if case .checking = appState.appUpdateState {
                                    ProgressView()
                                        .controlSize(.small)
                                        .scaleEffect(0.75)
                                        .frame(width: 12, height: 12)
                                } else {
                                    Image(systemName: "arrow.triangle.2.circlepath")
                                        .font(.system(size: 12, weight: .semibold))
                                }
                                Text("Check for Update")
                                    .font(.system(size: 12, weight: .medium))
                            }
                        }
                        .controlSize(.regular)
                        .fixedSize()
                        .disabled({
                            switch appState.appUpdateState {
                            case .checking, .downloading, .installing:
                                return true
                            default:
                                return false
                            }
                        }())
                    }

                    switch appState.appUpdateState {
                    case .checking:
                        HStack(spacing: 5) {
                            ProgressView()
                                .controlSize(.small)
                                .scaleEffect(0.75)
                                .frame(width: 12, height: 12)
                            Text("Checking for updates…")
                                .font(.system(size: 11.5))
                                .foregroundColor(.secondary)
                        }
                    case let .upToDate(version, _, _):
                        HStack(spacing: 5) {
                            Image(systemName: "checkmark.circle.fill")
                                .foregroundColor(.green)
                                .font(.system(size: 12))
                            Text("You are up to date (v\(version)).")
                                .font(.system(size: 11.5, weight: .medium))
                                .foregroundColor(.secondary)
                        }
                    case let .error(message):
                        HStack(spacing: 5) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .foregroundColor(.orange)
                                .font(.system(size: 12))
                            Text(message)
                                .font(.system(size: 11.5))
                                .foregroundColor(.orange)
                                .lineLimit(2)
                        }
                    default:
                        EmptyView()
                    }
                }
            }
        }
    }

    private var agentTimeoutSection: some View {
        HStack(alignment: .center, spacing: 16) {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Image(systemName: "timer")
                        .foregroundColor(.secondary)
                        .font(.system(size: 13))
                    Text("Timeout")
                        .font(.system(size: 12.5, weight: .semibold))
                }
                Text("Maximum execution time per AI agent turn in minutes (default 45 minutes, minimum 5 minutes, 0 = unlimited).")
                    .font(.system(size: 11.5))
                    .foregroundColor(.secondary)
            }
            .frame(maxWidth: .infinity, alignment: .leading)

            HStack(spacing: 8) {
                if vm.agentTimeoutMinutes == 0 {
                    Text("Unlimited")
                        .font(.system(size: 11, weight: .semibold))
                        .foregroundColor(.green)
                        .padding(.horizontal, 7)
                        .padding(.vertical, 2)
                        .background(Color.green.opacity(0.12))
                        .cornerRadius(4)
                        .fixedSize()
                }

                TextField(
                    "45",
                    text: $vm.agentTimeoutText,
                    onEditingChanged: { editing in
                        if !editing {
                            vm.commitAgentTimeoutText()
                        }
                    }
                )
                .textFieldStyle(.roundedBorder)
                .font(.system(size: 12.5, weight: .semibold, design: .monospaced))
                .multilineTextAlignment(.trailing)
                .frame(width: 58)
                .onSubmit {
                    vm.commitAgentTimeoutText()
                }
                .onChange(of: vm.agentTimeoutText) { _, newValue in
                    vm.handleAgentTimeoutTextChanged(newValue)
                }

                Text("minutes")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundColor(.secondary)
                    .fixedSize()

                Stepper(
                    "",
                    onIncrement: { vm.stepAgentTimeoutUp() },
                    onDecrement: { vm.stepAgentTimeoutDown() }
                )
                .labelsHidden()
                .fixedSize()
            }
            .fixedSize()
        }
    }

    private var aiEnginesSectionCard: some View {
        MACSectionCard(
            title: "AI Engines & Models",
            systemImage: "cpu.fill",
            autoSaveState: vm.saveState(for: .aiEngines),
            notice: vm.aiEnginesNotice,
            onDismissNotice: { vm.aiEnginesNotice = nil }
        ) {
            agentTimeoutSection

            Divider()

            // 1. Engine selection (labeled "Engine")
            VStack(alignment: .leading, spacing: 8) {
                Text("Engine")
                    .font(.caption)
                    .foregroundColor(.secondary)

                HStack(spacing: 6) {
                    MACEngineTabButton(
                        title: "AGY CLI",
                        systemImage: "terminal.fill",
                        isSelected: vm.selectedEngineTab == "agy",
                        isConfigured: vm.isAgyConfigured
                    ) {
                        vm.selectedEngineTab = "agy"
                        vm.agentEngine = "agy"
                    }

                    MACEngineTabButton(
                        title: "Cloud Code",
                        systemImage: "cloud.fill",
                        isSelected: vm.selectedEngineTab == "cloudcode",
                        isConfigured: vm.isCloudCodeConfigured
                    ) {
                        vm.selectedEngineTab = "cloudcode"
                        vm.agentEngine = "cloudcode"
                    }

                    MACEngineTabButton(
                        title: "Codex CLI",
                        systemImage: "curlybraces",
                        isSelected: vm.selectedEngineTab == "codex",
                        isConfigured: vm.isCodexConfigured
                    ) {
                        vm.selectedEngineTab = "codex"
                        vm.agentEngine = "codex"
                    }

                    MACEngineTabButton(
                        title: "Direct API",
                        systemImage: "key.fill",
                        isSelected: vm.selectedEngineTab == "direct-api",
                        isConfigured: vm.isDirectApiConfigured
                    ) {
                        vm.selectedEngineTab = "direct-api"
                        vm.agentEngine = "direct-api"
                    }

                    MACEngineTabButton(
                        title: "Aider CLI",
                        systemImage: "chevron.left.forwardslash.chevron.right",
                        isSelected: vm.selectedEngineTab == "aider",
                        isConfigured: vm.isAiderConfigured
                    ) {
                        vm.selectedEngineTab = "aider"
                        vm.agentEngine = "aider"
                    }
                }
            }

            // 2. Default Model and Effort
            HStack(alignment: .top, spacing: 16) {
                VStack(alignment: .leading, spacing: 6) {
                    HStack {
                        Text("Default Model")
                            .font(.caption)
                            .foregroundColor(.secondary)

                        Spacer()

                        Button {
                            runModelAutodetection()
                        } label: {
                            HStack(spacing: 3) {
                                if vm.isAutodetectingModels {
                                    ProgressView().controlSize(.mini)
                                } else {
                                    Image(systemName: "arrow.triangle.2.circlepath")
                                        .font(.system(size: 9))
                                }
                                Text(vm.isAutodetectingModels ? "Detecting..." : "Autodetect")
                                    .font(.system(size: 10, weight: .medium))
                            }
                            .foregroundColor(.accentColor)
                        }
                        .buttonStyle(.plain)
                        .disabled(vm.isAutodetectingModels)
                    }

                    Menu {
                        ForEach(vm.availableModelOptions) { opt in
                            Button {
                                vm.defaultModelFamily = opt.id
                            } label: {
                                if vm.defaultModelFamily == opt.id {
                                    Label(opt.label, systemImage: "checkmark")
                                } else {
                                    Text(opt.label)
                                }
                            }
                        }
                    } label: {
                        HStack {
                            Text(vm.selectedDefaultModelLabel)
                                .font(.system(size: 12.5, weight: .medium))
                                .foregroundColor(.primary)
                                .lineLimit(1)
                            Spacer()
                            Image(systemName: "chevron.up.chevron.down")
                                .font(.system(size: 10, weight: .semibold))
                                .foregroundColor(.secondary)
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 6)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .background(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .fill(Color.primary.opacity(0.07))
                        )
                        .overlay(
                            RoundedRectangle(cornerRadius: 7, style: .continuous)
                                .stroke(Color.primary.opacity(0.14), lineWidth: 1)
                        )
                    }
                    .buttonStyle(.plain)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                VStack(alignment: .leading, spacing: 6) {
                    Text("Effort")
                        .font(.caption)
                        .foregroundColor(.secondary)
                    MACSegmentedPicker(options: levelOptions, selection: $vm.defaultModelLevel)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }

            Divider()

            switch vm.selectedEngineTab {
            case "agy":
                agyTabContent
            case "cloudcode":
                cloudCodeTabContent
            case "codex":
                codexTabContent
            case "direct-api":
                directApiTabContent
            case "aider":
                aiderTabContent
            default:
                agyTabContent
            }
        }
    }

    private func runModelAutodetection() {
        vm.isAutodetectingModels = true
        vm.aiEnginesNotice = nil
        Task {
            if vm.selectedEngineTab == "agy" {
                let models = await appState.autodetectAgyModels()
                await MainActor.run {
                    vm.isAutodetectingModels = false
                    if !models.isEmpty {
                        vm.autodetectedAgyModels = models
                        if !vm.availableModelOptions.contains(where: { $0.id == vm.defaultModelFamily }) {
                            vm.defaultModelFamily = vm.availableModelOptions.first?.id ?? MACModelOption.defaultAgyModelFamily
                        }
                        let supported = MACModelOption.supportedLevels(
                            forModel: vm.defaultModelFamily,
                            customOptions: models
                        )
                        if !supported.contains(vm.defaultModelLevel) {
                            vm.defaultModelLevel = supported.contains("high") ? "high" : (supported.last ?? "high")
                        }
                        vm.aiEnginesNotice = MACSectionNotice(
                            message: "Updated \(models.count) models & effort tiers in config from agy CLI.",
                            severity: .success
                        )
                    } else {
                        vm.aiEnginesNotice = MACSectionNotice(
                            message: "No additional models detected from agy CLI.",
                            severity: .info
                        )
                    }
                }
            } else {
                await MainActor.run {
                    vm.isAutodetectingModels = false
                    vm.aiEnginesNotice = MACSectionNotice(
                        message: "Using standard verified models for \(vm.selectedEngineTab).",
                        severity: .info
                    )
                }
            }
        }
    }

    private var agyTabContent: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("Google Antigravity CLI (agy)")
                    .font(.system(size: 13, weight: .bold))
                Spacer()
                Text(vm.isAgyConfigured ? "Configured ✓" : "Path Required")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundColor(vm.isAgyConfigured ? .green : .orange)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background((vm.isAgyConfigured ? Color.green : Color.orange).opacity(0.12))
                    .cornerRadius(5)
            }

            Text("Executes coding tasks using the local Google Antigravity (agy) CLI. Native support for Gemini 3.8 Flash, Gemini 4 Argon, Gemini 4 Carbon, and Claude Opus / Sonnet 5.5.")
                .font(.caption)
                .foregroundColor(.secondary)

            VStack(alignment: .leading, spacing: 4) {
                Text("Antigravity Binary Path (agy)")
                    .font(.caption)
                    .foregroundColor(.secondary)
                HStack(spacing: 8) {
                    TextField("e.g. ~/.local/bin/agy (leave empty if not installed)", text: $vm.agyBinPath)
                        .textFieldStyle(.roundedBorder)
                    Button("Browse...") {
                        if let chosen = chooseExecutableFile(initialPath: vm.agyBinPath, prompt: "Select agy Binary") {
                            vm.agyBinPath = chosen
                        }
                    }
                    .fixedSize()
                }
                if let status = MACValidationUtils.validateExecutablePath(vm.agyBinPath, binaryName: "agy") {
                    MACValidationMessage(status: status)
                }
            }
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 8).fill(Color.primary.opacity(0.035)))
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(Color.primary.opacity(0.08), lineWidth: 1))
    }

    private var aiderTabContent: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("Aider CLI (Terminal Coding Assistant)")
                    .font(.system(size: 13, weight: .bold))
                Spacer()
                Text(vm.isAiderConfigured ? "Configured ✓" : "Not Installed")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundColor(vm.isAiderConfigured ? .green : .secondary)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background((vm.isAiderConfigured ? Color.green : Color.primary).opacity(0.12))
                    .cornerRadius(5)
            }

            Text("Runs non-interactive headless agent turns via the Aider CLI in your terminal. If installed, specify its path below or install via: pip install aider-chat")
                .font(.caption)
                .foregroundColor(.secondary)

            VStack(alignment: .leading, spacing: 4) {
                Text("Aider Binary Path")
                    .font(.caption)
                    .foregroundColor(.secondary)
                HStack(spacing: 8) {
                    TextField("e.g. /usr/local/bin/aider (leave empty if not installed)", text: $vm.aiderBinPath)
                        .textFieldStyle(.roundedBorder)
                    Button("Browse...") {
                        if let chosen = chooseExecutableFile(initialPath: vm.aiderBinPath, prompt: "Select aider Binary") {
                            vm.aiderBinPath = chosen
                        }
                    }
                    .fixedSize()
                }
                if let status = MACValidationUtils.validateExecutablePath(vm.aiderBinPath, binaryName: "aider") {
                    MACValidationMessage(status: status)
                }
            }
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 8).fill(Color.primary.opacity(0.035)))
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(Color.primary.opacity(0.08), lineWidth: 1))
    }

    private var codexTabContent: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("OpenAI Codex CLI")
                    .font(.system(size: 13, weight: .bold))
                Spacer()
                Text(vm.isCodexConfigured ? "Configured ✓" : "Not Installed")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundColor(vm.isCodexConfigured ? .green : .secondary)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background((vm.isCodexConfigured ? Color.green : Color.primary).opacity(0.12))
                    .cornerRadius(5)
            }

            Text("Executes non-interactive headless agent turns via OpenAI Codex CLI in your terminal. Edits local workspace code, executes shell commands, runs tests, and prepares commits.")
                .font(.caption)
                .foregroundColor(.secondary)

            VStack(alignment: .leading, spacing: 4) {
                Text("Codex Binary Path")
                    .font(.caption)
                    .foregroundColor(.secondary)
                HStack(spacing: 8) {
                    TextField("e.g. /usr/local/bin/codex (leave empty if not installed)", text: $vm.codexBinPath)
                        .textFieldStyle(.roundedBorder)
                    Button("Browse...") {
                        if let chosen = chooseExecutableFile(initialPath: vm.codexBinPath, prompt: "Select codex Binary") {
                            vm.codexBinPath = chosen
                        }
                    }
                    .fixedSize()
                }
                if let status = MACValidationUtils.validateExecutablePath(vm.codexBinPath, binaryName: "codex") {
                    MACValidationMessage(status: status)
                }
            }
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 8).fill(Color.primary.opacity(0.035)))
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(Color.primary.opacity(0.08), lineWidth: 1))
    }

    private var cloudCodeTabContent: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("Google Cloud Code / Gemini Code Assist")
                    .font(.system(size: 13, weight: .bold))
                Spacer()
                Text(vm.isCloudCodeConfigured ? "Configured ✓" : "Not Installed")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundColor(vm.isCloudCodeConfigured ? .green : .secondary)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background((vm.isCloudCodeConfigured ? Color.green : Color.primary).opacity(0.12))
                    .cornerRadius(5)
            }

            Text("Executes non-interactive agent coding turns using Google Cloud Code and Gemini Code Assist. Modifies repository files, validates changes, and enables automated deployment.")
                .font(.caption)
                .foregroundColor(.secondary)

            VStack(alignment: .leading, spacing: 4) {
                Text("Cloud Code Binary Path")
                    .font(.caption)
                    .foregroundColor(.secondary)
                HStack(spacing: 8) {
                    TextField("e.g. /usr/local/bin/cloud-code (leave empty if not installed)", text: $vm.cloudCodeBinPath)
                        .textFieldStyle(.roundedBorder)
                    Button("Browse...") {
                        if let chosen = chooseExecutableFile(initialPath: vm.cloudCodeBinPath, prompt: "Select cloud-code Binary") {
                            vm.cloudCodeBinPath = chosen
                        }
                    }
                    .fixedSize()
                }
                if let status = MACValidationUtils.validateExecutablePath(vm.cloudCodeBinPath, binaryName: "cloud-code") {
                    MACValidationMessage(status: status)
                }
            }
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 8).fill(Color.primary.opacity(0.035)))
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(Color.primary.opacity(0.08), lineWidth: 1))
    }

    private var directApiTabContent: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("Direct API Integration (Zero Local CLI Dependencies)")
                    .font(.system(size: 13, weight: .bold))
                Spacer()
                Text(vm.isDirectApiConfigured ? "API Ready ✓" : "No Keys Configured")
                    .font(.system(size: 11, weight: .semibold))
                    .foregroundColor(vm.isDirectApiConfigured ? .green : .secondary)
                    .padding(.horizontal, 7)
                    .padding(.vertical, 2)
                    .background((vm.isDirectApiConfigured ? Color.green : Color.primary).opacity(0.12))
                    .cornerRadius(5)
            }

            Text("Connects directly to LLM providers via HTTP API. Includes autonomous tool execution (read/edit/write files and run shell commands in the workspace).")
                .font(.caption)
                .foregroundColor(.secondary)

            // Subtabs: DeepSeek, OpenAI, Anthropic, Qwen, Custom / Local
            HStack(spacing: 6) {
                MACSubtabButton(
                    title: "DeepSeek",
                    isSelected: vm.selectedDirectApiSubtab == "deepseek",
                    isConfigured: vm.isDeepSeekConfigured
                ) {
                    vm.selectedDirectApiSubtab = "deepseek"
                }

                MACSubtabButton(
                    title: "OpenAI",
                    isSelected: vm.selectedDirectApiSubtab == "openai",
                    isConfigured: vm.isOpenAIConfigured
                ) {
                    vm.selectedDirectApiSubtab = "openai"
                }

                MACSubtabButton(
                    title: "Anthropic",
                    isSelected: vm.selectedDirectApiSubtab == "anthropic",
                    isConfigured: vm.isAnthropicConfigured
                ) {
                    vm.selectedDirectApiSubtab = "anthropic"
                }

                MACSubtabButton(
                    title: "Qwen",
                    isSelected: vm.selectedDirectApiSubtab == "qwen",
                    isConfigured: vm.isQwenConfigured
                ) {
                    vm.selectedDirectApiSubtab = "qwen"
                }

                MACSubtabButton(
                    title: "Custom / Local",
                    isSelected: vm.selectedDirectApiSubtab == "custom",
                    isConfigured: vm.isCustomConfigured
                ) {
                    vm.selectedDirectApiSubtab = "custom"
                }
            }

            // Subtab Content
            Group {
                switch vm.selectedDirectApiSubtab {
                case "deepseek":
                    VStack(alignment: .leading, spacing: 6) {
                        HStack {
                            Text("DeepSeek API (DeepSeek-V3 & DeepSeek-R1)")
                                .font(.system(size: 12, weight: .semibold))
                            Spacer()
                            Text(vm.isDeepSeekConfigured ? "Configured ✓" : "Key Required")
                                .font(.caption2)
                                .foregroundColor(vm.isDeepSeekConfigured ? .green : .secondary)
                        }
                        HStack(spacing: 6) {
                            if vm.showDeepseekKey {
                                TextField("sk-...", text: $vm.deepseekApiKey)
                                    .textFieldStyle(.roundedBorder)
                            } else {
                                SecureField("sk-...", text: $vm.deepseekApiKey)
                                    .textFieldStyle(.roundedBorder)
                            }
                            Button(vm.showDeepseekKey ? "Hide" : "Show") {
                                vm.showDeepseekKey.toggle()
                            }
                            .fixedSize()
                        }
                        Text("Default endpoint: https://api.deepseek.com/chat/completions")
                            .font(.system(size: 10.5))
                            .foregroundColor(.secondary)
                    }

                case "openai":
                    VStack(alignment: .leading, spacing: 6) {
                        HStack {
                            Text("OpenAI API (GPT-4o, o3-mini, o1)")
                                .font(.system(size: 12, weight: .semibold))
                            Spacer()
                            Text(vm.isOpenAIConfigured ? "Configured ✓" : "Key Required")
                                .font(.caption2)
                                .foregroundColor(vm.isOpenAIConfigured ? .green : .secondary)
                        }
                        HStack(spacing: 6) {
                            if vm.showOpenaiKey {
                                TextField("sk-proj-...", text: $vm.openaiApiKey)
                                    .textFieldStyle(.roundedBorder)
                            } else {
                                SecureField("sk-proj-...", text: $vm.openaiApiKey)
                                    .textFieldStyle(.roundedBorder)
                            }
                            Button(vm.showOpenaiKey ? "Hide" : "Show") {
                                vm.showOpenaiKey.toggle()
                            }
                            .fixedSize()
                        }
                        Text("Default endpoint: https://api.openai.com/v1/chat/completions")
                            .font(.system(size: 10.5))
                            .foregroundColor(.secondary)
                    }

                case "anthropic":
                    VStack(alignment: .leading, spacing: 6) {
                        HStack {
                            Text("Anthropic Claude API (Claude 3.7 Sonnet & 3.5 Sonnet)")
                                .font(.system(size: 12, weight: .semibold))
                            Spacer()
                            Text(vm.isAnthropicConfigured ? "Configured ✓" : "Key Required")
                                .font(.caption2)
                                .foregroundColor(vm.isAnthropicConfigured ? .green : .secondary)
                        }
                        HStack(spacing: 6) {
                            if vm.showAnthropicKey {
                                TextField("sk-ant-...", text: $vm.anthropicApiKey)
                                    .textFieldStyle(.roundedBorder)
                            } else {
                                SecureField("sk-ant-...", text: $vm.anthropicApiKey)
                                    .textFieldStyle(.roundedBorder)
                            }
                            Button(vm.showAnthropicKey ? "Hide" : "Show") {
                                vm.showAnthropicKey.toggle()
                            }
                            .fixedSize()
                        }
                        Text("Default endpoint: https://api.anthropic.com/v1/messages")
                            .font(.system(size: 10.5))
                            .foregroundColor(.secondary)
                    }

                case "qwen":
                    VStack(alignment: .leading, spacing: 6) {
                        HStack {
                            Text("Qwen API (Qwen 2.5 Coder 32B & Qwen 2.5 72B)")
                                .font(.system(size: 12, weight: .semibold))
                            Spacer()
                            Text(vm.isQwenConfigured ? "Configured ✓" : "Key Required")
                                .font(.caption2)
                                .foregroundColor(vm.isQwenConfigured ? .green : .secondary)
                        }
                        HStack(spacing: 6) {
                            if vm.showQwenKey {
                                TextField("sk-...", text: $vm.qwenApiKey)
                                    .textFieldStyle(.roundedBorder)
                            } else {
                                SecureField("sk-...", text: $vm.qwenApiKey)
                                    .textFieldStyle(.roundedBorder)
                            }
                            Button(vm.showQwenKey ? "Hide" : "Show") {
                                vm.showQwenKey.toggle()
                            }
                            .fixedSize()
                        }
                        Text("Compatible with DashScope / OpenRouter API endpoints")
                            .font(.system(size: 10.5))
                            .foregroundColor(.secondary)
                    }

                default:
                    VStack(alignment: .leading, spacing: 6) {
                        HStack {
                            Text("Custom / Local Endpoint (Ollama, LM Studio, vLLM, OpenRouter)")
                                .font(.system(size: 12, weight: .semibold))
                            Spacer()
                            Text(vm.isCustomConfigured ? "Configured ✓" : "Optional")
                                .font(.caption2)
                                .foregroundColor(vm.isCustomConfigured ? .green : .secondary)
                        }
                        TextField("http://localhost:11434/v1 or https://openrouter.ai/api/v1", text: $vm.customApiBaseUrl)
                            .textFieldStyle(.roundedBorder)
                        if let status = MACValidationUtils.validateUrl(vm.customApiBaseUrl, label: "Custom API URL") {
                            MACValidationMessage(status: status)
                        }
                        HStack(spacing: 6) {
                            if vm.showCustomKey {
                                TextField("API Key (optional, blank for local models)", text: $vm.customApiKey)
                                    .textFieldStyle(.roundedBorder)
                            } else {
                                SecureField("API Key (optional, blank for local models)", text: $vm.customApiKey)
                                    .textFieldStyle(.roundedBorder)
                            }
                            Button(vm.showCustomKey ? "Hide" : "Show") {
                                vm.showCustomKey.toggle()
                            }
                            .fixedSize()
                        }
                        Text("Connect 100% private local models (Ollama, LM Studio, vLLM, Jan) via http://localhost:11434/v1 with zero API key required.")
                            .font(.system(size: 10.5))
                            .foregroundColor(.secondary)
                    }
                }
            }
            .padding(10)
            .background(RoundedRectangle(cornerRadius: 6).fill(Color.primary.opacity(0.025)))
        }
        .padding(12)
        .background(RoundedRectangle(cornerRadius: 8).fill(Color.primary.opacity(0.035)))
        .overlay(RoundedRectangle(cornerRadius: 8).stroke(Color.primary.opacity(0.08), lineWidth: 1))
    }

    private func loadFromAppState(preserveSubtabs: Bool = false) {
        appState.reloadConfigFromDisk()
        vm.performSync {
            vm.jenkinsDraft = appState.config.jenkins
            vm.timeoutMinutes = max(5, vm.jenkinsDraft.buildTimeoutMs / 60_000)
            let loadedAgentMins = MACPathUtils.normalizeAgentTimeoutMinutes(appState.config.agentTimeoutMinutes)
            vm.agentTimeoutMinutes = loadedAgentMins
            vm.agentTimeoutText = "\(loadedAgentMins)"
            vm.autoUpdateEnabled = appState.config.autoUpdateEnabled
            vm.preventSleepWhileRunning = appState.config.preventSleepWhileRunning
            vm.githubDraft = appState.config.github
            vm.googleCloudDraft = appState.config.googleCloud

            vm.botToken = appState.config.telegramBotToken
            vm.telegramApiBaseUrl = appState.config.telegramApiBaseUrl
            vm.allowedUsersText = appState.config.allowedUserIds.joined(separator: ", ")
            vm.historyCount = appState.config.defaultHistoryCount

            vm.agyBinPath = appState.config.agyBin
            vm.aiderBinPath = appState.config.aiderBin
            vm.codexBinPath = appState.config.codexBin
            vm.cloudCodeBinPath = appState.config.cloudCodeBin
            let loadedEngine = (appState.config.agentEngine == "auto" || appState.config.agentEngine.isEmpty) ? "agy" : appState.config.agentEngine
            vm.agentEngine = loadedEngine
            if !preserveSubtabs {
                vm.selectedEngineTab = ["agy", "cloudcode", "codex", "direct-api", "aider"].contains(loadedEngine) ? loadedEngine : "agy"
            }
            vm.deepseekApiKey = appState.config.deepseekApiKey
            vm.openaiApiKey = appState.config.openaiApiKey
            vm.anthropicApiKey = appState.config.anthropicApiKey
            vm.qwenApiKey = appState.config.qwenApiKey
            vm.customApiBaseUrl = appState.config.customApiBaseUrl
            vm.customApiKey = appState.config.customApiKey

            if !appState.autodetectedAgyModels.isEmpty {
                vm.autodetectedAgyModels = appState.autodetectedAgyModels
            } else if !appState.config.agyModels.isEmpty {
                vm.autodetectedAgyModels = appState.config.agyModels
            } else if !preserveSubtabs && appState.config.isAgyConfigured {
                Task {
                    let detected = await appState.autodetectAgyModels()
                    await MainActor.run {
                        if !detected.isEmpty {
                            vm.autodetectedAgyModels = detected
                        }
                    }
                }
            }
            let norm = MACModelOption.normalizeFamilyAndLevel(
                rawModel: appState.config.defaultModel,
                rawLevel: appState.config.defaultModelLevel,
                customOptions: vm.autodetectedAgyModels
            )
            vm.defaultModelFamily = vm.availableModelOptions.contains(where: { $0.id == norm.family })
                || MACModelOption.allOptions.contains(where: { $0.id == norm.family })
                ? norm.family
                : (vm.availableModelOptions.first?.id ?? MACModelOption.defaultAgyModelFamily)
            vm.defaultModelLevel = norm.level
        }
    }

    private func saveAllGeneralSettings(silent: Bool = false) {
        var updatedJenkins = vm.jenkinsDraft
        updatedJenkins.baseUrl = updatedJenkins.baseUrl
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        updatedJenkins.username = updatedJenkins.username.trimmingCharacters(in: .whitespacesAndNewlines)
        updatedJenkins.apiToken = updatedJenkins.apiToken.trimmingCharacters(in: .whitespacesAndNewlines)
        updatedJenkins.buildTimeoutMs = vm.timeoutMinutes * 60 * 1000
        appState.config.jenkins = updatedJenkins

        let normAgentTimeoutMins = MACPathUtils.normalizeAgentTimeoutMinutes(vm.agentTimeoutMinutes)
        appState.config.agentTimeoutMinutes = normAgentTimeoutMins
        appState.config.agentTimeout = MACPathUtils.agentTimeoutString(fromMinutes: normAgentTimeoutMins)
        appState.config.autoUpdateEnabled = vm.autoUpdateEnabled
        appState.config.preventSleepWhileRunning = vm.preventSleepWhileRunning
        appState.applySleepPreventionPolicy()

        var updatedGithub = vm.githubDraft
        updatedGithub.token = updatedGithub.token.trimmingCharacters(in: .whitespacesAndNewlines)
        updatedGithub.owner = updatedGithub.owner.trimmingCharacters(in: .whitespacesAndNewlines)
        appState.config.github = updatedGithub

        var updatedGcp = vm.googleCloudDraft
        updatedGcp.projectId = updatedGcp.projectId.trimmingCharacters(in: .whitespacesAndNewlines)
        updatedGcp.serviceAccountKey = updatedGcp.serviceAccountKey.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanRegion = updatedGcp.region.trimmingCharacters(in: .whitespacesAndNewlines)
        updatedGcp.region = cleanRegion.isEmpty ? "us-central1" : cleanRegion
        appState.config.googleCloud = updatedGcp

        appState.config.telegramBotToken = vm.botToken.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanBaseUrl = vm.telegramApiBaseUrl
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        appState.config.telegramApiBaseUrl = cleanBaseUrl.isEmpty ? "https://api.telegram.org" : cleanBaseUrl
        appState.config.allowedUserIds = vm.allowedUsersText
            .components(separatedBy: CharacterSet(charactersIn: ", \n\t"))
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        appState.config.defaultHistoryCount = vm.historyCount

        let cleanAgy = MACPathUtils.expandPath(vm.agyBinPath)
        appState.config.agyBin = cleanAgy
        if vm.agyBinPath != cleanAgy { vm.performSync { vm.agyBinPath = cleanAgy } }

        let cleanAider = MACPathUtils.expandPath(vm.aiderBinPath)
        appState.config.aiderBin = cleanAider
        if vm.aiderBinPath != cleanAider { vm.performSync { vm.aiderBinPath = cleanAider } }

        let cleanCodex = MACPathUtils.expandPath(vm.codexBinPath)
        appState.config.codexBin = cleanCodex
        if vm.codexBinPath != cleanCodex { vm.performSync { vm.codexBinPath = cleanCodex } }

        let cleanCloudCode = MACPathUtils.expandPath(vm.cloudCodeBinPath)
        appState.config.cloudCodeBin = cleanCloudCode
        if vm.cloudCodeBinPath != cleanCloudCode { vm.performSync { vm.cloudCodeBinPath = cleanCloudCode } }
        appState.config.agentEngine = vm.agentEngine
        appState.config.deepseekApiKey = vm.deepseekApiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        appState.config.openaiApiKey = vm.openaiApiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        appState.config.anthropicApiKey = vm.anthropicApiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        appState.config.qwenApiKey = vm.qwenApiKey.trimmingCharacters(in: .whitespacesAndNewlines)
        appState.config.customApiBaseUrl = vm.customApiBaseUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        appState.config.customApiKey = vm.customApiKey.trimmingCharacters(in: .whitespacesAndNewlines)

        let normModel = MACModelOption.normalizeFamilyAndLevel(
            rawModel: vm.defaultModelFamily,
            rawLevel: vm.defaultModelLevel,
            customOptions: vm.autodetectedAgyModels
        )
        appState.config.defaultModel = normModel.modelId
        appState.config.defaultModelLevel = normModel.level

        appState.saveConfigToDisk(banner: silent ? nil : "Saved General settings (CI/CD Deploy, Telegram, AI Engines & Models).")
    }

    private func unblockUser(_ userId: String) {
        appState.config.suspendedUsers.removeAll(where: { $0.userId == userId })
        appState.saveConfigToDisk(allowRemovingSuspendedUsers: true)
        vm.pulseBoxSave(.telegram)
        vm.tokenCheckMessage = nil
        vm.telegramActionNotice = MACSectionNotice(
            message: "Unblocked Telegram user \(userId). Allowed 5 fresh attempts.",
            severity: .success
        )
    }

    private func formatTimestamp(_ isoString: String) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        var date = formatter.date(from: isoString)
        if date == nil {
            formatter.formatOptions = [.withInternetDateTime]
            date = formatter.date(from: isoString)
        }
        guard let parsed = date else { return isoString }
        let out = DateFormatter()
        out.dateStyle = .short
        out.timeStyle = .short
        return out.string(from: parsed)
    }

    private func runJenkinsConnectionTest() {
        vm.isTestingJenkins = true
        vm.jenkinsTestMessage = nil
        let snapshot = vm.jenkinsDraft
        let viewModel = vm
        Task {
            let res = await JenkinsConnectionTester.testConnection(config: snapshot)
            await MainActor.run {
                viewModel.isTestingJenkins = false
                switch res {
                case .success(let info):
                    viewModel.jenkinsTestSucceeded = true
                    viewModel.jenkinsTestMessage = info
                case .failure(let err):
                    viewModel.jenkinsTestSucceeded = false
                    viewModel.jenkinsTestMessage = err.localizedDescription
                }
            }
        }
    }

    private func runGitHubConnectionTest() {
        vm.isTestingGitHub = true
        vm.githubTestMessage = nil
        let snapshot = vm.githubDraft
        let viewModel = vm
        Task {
            let res = await GitHubConnectionTester.testConnection(config: snapshot)
            await MainActor.run {
                viewModel.isTestingGitHub = false
                switch res {
                case .success(let info):
                    viewModel.githubTestSucceeded = true
                    viewModel.githubTestMessage = info
                case .failure(let err):
                    viewModel.githubTestSucceeded = false
                    viewModel.githubTestMessage = err.localizedDescription
                }
            }
        }
    }

    private func runGoogleCloudConnectionTest() {
        vm.isTestingGoogleCloud = true
        vm.googleCloudTestMessage = nil
        let snapshot = vm.googleCloudDraft
        let viewModel = vm
        Task {
            let res = await GoogleCloudConnectionTester.testConnection(config: snapshot)
            await MainActor.run {
                viewModel.isTestingGoogleCloud = false
                switch res {
                case .success(let info):
                    viewModel.googleCloudTestSucceeded = true
                    viewModel.googleCloudTestMessage = info
                case .failure(let err):
                    viewModel.googleCloudTestSucceeded = false
                    viewModel.googleCloudTestMessage = err.localizedDescription
                }
            }
        }
    }

    private func verifyBotToken() {
        vm.isVerifyingToken = true
        vm.tokenCheckMessage = nil
        let tokenSnapshot = vm.botToken
        let baseUrlSnapshot = vm.telegramApiBaseUrl
        let viewModel = vm
        Task {
            let res = await TelegramTokenTester.verifyToken(token: tokenSnapshot, apiBaseUrl: baseUrlSnapshot)
            await MainActor.run {
                viewModel.isVerifyingToken = false
                switch res {
                case .success(let msg):
                    viewModel.tokenCheckSucceeded = true
                    viewModel.tokenCheckMessage = msg
                case .failure(let err):
                    viewModel.tokenCheckSucceeded = false
                    viewModel.tokenCheckMessage = err.localizedDescription
                }
            }
        }
    }

    private func chooseExecutableFile(initialPath: String, prompt: String = "Select Binary") -> String? {
        let panel = NSOpenPanel()
        panel.level = .modalPanel
        panel.canChooseDirectories = false
        panel.canChooseFiles = true
        panel.allowsMultipleSelection = false
        panel.prompt = prompt
        let expanded = MACPathUtils.expandPath(initialPath)
        if !expanded.isEmpty {
            var isDir: ObjCBool = false
            if FileManager.default.fileExists(atPath: expanded, isDirectory: &isDir) {
                if isDir.boolValue {
                    panel.directoryURL = URL(fileURLWithPath: expanded)
                } else {
                    panel.directoryURL = URL(fileURLWithPath: expanded).deletingLastPathComponent()
                }
            }
        }
        guard panel.runModal() == .OK, let chosen = panel.url?.path else { return nil }
        var isDir: ObjCBool = false
        if FileManager.default.fileExists(atPath: chosen, isDirectory: &isDir), !isDir.boolValue {
            return chosen
        }
        return nil
    }
}

// MARK: - Tab 2: Workspaces (Combined Manage + Inline '+' Empty Record Creation)

private struct WorkspaceSidebarEntry: Identifiable, Equatable {
    let uid: UUID
    var isNewUnsaved: Bool
    var originalSavedId: String?
    var draft: MACWorkspace

    var id: UUID { uid }
}

public enum WorkspaceDetailTab: String, CaseIterable, Identifiable {
    case general = "General"
    case aiEngineModel = "AI Engine & Model"
    case cicd = "CI/CD"
    case repositories = "Repositories"
    case history = "Work History"

    public var id: String { rawValue }
    public var title: String { rawValue }
    public var showsDeleteWorkspaceButton: Bool { self == .general }
    public var systemImage: String {
        switch self {
        case .general: return "slider.horizontal.3"
        case .aiEngineModel: return "cpu.fill"
        case .cicd: return "shippingbox.fill"
        case .repositories: return "point.3.connected.trianglepath.dotted"
        case .history: return "clock.arrow.circlepath"
        }
    }
}

private final class WorkspacesTabVM: ObservableObject {
    @Published var entries: [WorkspaceSidebarEntry] = []
    @Published var selectedUID: UUID?
    @Published var selectedDetailTab: WorkspaceDetailTab = .general
    @Published var detailTabByUID: [UUID: WorkspaceDetailTab] = [:]
    @Published var lastEditorTabByUID: [UUID: WorkspaceDetailTab] = [:]
    @Published var workingWorkspaceIds: Set<String> = []
    private var didBootstrap: Bool = false
    private var activityPollTimer: Timer?

    func activeDetailTab(for uid: UUID) -> WorkspaceDetailTab {
        detailTabByUID[uid] ?? (selectedUID == uid ? selectedDetailTab : .general)
    }

    func activeEditorTab(for uid: UUID) -> WorkspaceDetailTab {
        let current = activeDetailTab(for: uid)
        if current != .history {
            return current
        }
        return lastEditorTabByUID[uid] ?? .general
    }

    func setDetailTab(_ tab: WorkspaceDetailTab, for uid: UUID) {
        detailTabByUID[uid] = tab
        if tab != .history {
            lastEditorTabByUID[uid] = tab
        }
        if selectedUID == uid {
            selectedDetailTab = tab
        }
    }

    deinit {
        activityPollTimer?.invalidate()
    }

    func refreshWorkingWorkspaces(dataDir: URL) {
        let currentWorkspaces = entries.filter { !$0.isNewUnsaved }.map(\.draft)
        DispatchQueue.global(qos: .utility).async { [weak self] in
            let activeIds = MACWorkspaceTimelineReader.workingWorkspaceIds(
                workspaces: currentWorkspaces,
                dataDir: dataDir
            )
            DispatchQueue.main.async {
                guard let self else { return }
                if self.workingWorkspaceIds != activeIds {
                    self.workingWorkspaceIds = activeIds
                }
            }
        }
    }

    func startActivityPolling(dataDir: URL) {
        stopActivityPolling()
        refreshWorkingWorkspaces(dataDir: dataDir)
        let scheduled = Timer(timeInterval: 1.0, repeats: true) { [weak self] _ in
            DispatchQueue.main.async {
                self?.refreshWorkingWorkspaces(dataDir: dataDir)
            }
        }
        RunLoop.main.add(scheduled, forMode: .common)
        activityPollTimer = scheduled
    }

    func stopActivityPolling() {
        activityPollTimer?.invalidate()
        activityPollTimer = nil
    }

    func syncFromConfig(_ config: MACConfig, preferredWorkspaceId: String?) {
        let unsavedEntries = entries.filter { $0.isNewUnsaved }
        var rebuilt: [WorkspaceSidebarEntry] = config.workspaces.map { ws in
            var sanitizedWs = ws
            sanitizedWs.jenkinsJobs = MACPathUtils.sanitizeJobList(sanitizedWs.jenkinsJobs)
            sanitizedWs.prodJenkinsJobs = MACPathUtils.sanitizeJobList(sanitizedWs.prodJenkinsJobs)
            if let existing = entries.first(where: { !$0.isNewUnsaved && $0.originalSavedId == ws.id }) {
                var d = didBootstrap ? existing.draft : sanitizedWs
                d.jenkinsJobs = MACPathUtils.sanitizeJobList(d.jenkinsJobs)
                d.prodJenkinsJobs = MACPathUtils.sanitizeJobList(d.prodJenkinsJobs)
                return WorkspaceSidebarEntry(
                    uid: existing.uid,
                    isNewUnsaved: false,
                    originalSavedId: ws.id,
                    draft: d
                )
            }
            return WorkspaceSidebarEntry(uid: UUID(), isNewUnsaved: false, originalSavedId: ws.id, draft: sanitizedWs)
        }
        rebuilt.append(contentsOf: unsavedEntries)
        entries = rebuilt
        didBootstrap = true

        if let sel = selectedUID, entries.contains(where: { $0.uid == sel }) {
            return
        }
        if let prefId = preferredWorkspaceId,
           let match = entries.first(where: { !$0.isNewUnsaved && $0.originalSavedId == prefId }) {
            selectedUID = match.uid
        } else {
            selectedUID = entries.first?.uid
        }
    }

    @discardableResult
    func addBlankWorkspaceEntry(defaultModel: String, defaultLevel: String) -> UUID {
        let norm = MACModelOption.normalizeFamilyAndLevel(rawModel: defaultModel, rawLevel: defaultLevel)
        let blank = MACWorkspace(
            id: "",
            label: "",
            path: "",
            extraDirs: [],
            liveUrl: "",
            prodLiveUrl: "",
            model: norm.modelId,
            modelLevel: norm.level,
            environmentMode: "single",
            jenkinsJobs: [],
            prodJenkinsJobs: [],
            repos: []
        )
        let newEntry = WorkspaceSidebarEntry(
            uid: UUID(),
            isNewUnsaved: true,
            originalSavedId: nil,
            draft: blank
        )
        entries.append(newEntry)
        selectedUID = newEntry.uid
        return newEntry.uid
    }
}

private struct WorkspacesTabView: View {
    @ObservedObject var appState: MACAppState
    @StateObject private var vm = WorkspacesTabVM()

    private var selectedIndex: Int? {
        guard let sel = vm.selectedUID else { return nil }
        return vm.entries.firstIndex(where: { $0.uid == sel })
    }

    var body: some View {
        HStack(alignment: .top, spacing: 0) {
            // Left Sidebar: Saved Workspaces + Any Newly Added (+) Empty Record(s)
            VStack(alignment: .leading, spacing: 8) {
                HStack(spacing: 8) {
                    Text("Workspaces (\(vm.entries.count))")
                        .font(.system(size: 12.5, weight: .bold))
                        .foregroundColor(.secondary)
                    Spacer()
                    Button {
                        _ = vm.addBlankWorkspaceEntry(
                            defaultModel: appState.config.defaultModel,
                            defaultLevel: appState.config.defaultModelLevel
                        )
                    } label: {
                        Image(systemName: "plus")
                            .font(.system(size: 12.5, weight: .bold))
                            .frame(width: 26, height: 22)
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .help("Add new Workspace")
                    .fixedSize()
                }
                .padding(.horizontal, 6)
                .padding(.top, 2)

                ScrollViewReader { proxy in
                    ScrollView {
                        LazyVStack(alignment: .leading, spacing: 6) {
                            ForEach(vm.entries) { entry in
                                sidebarCard(for: entry)
                                    .id(entry.uid)
                            }
                        }
                        .padding(.horizontal, 4)
                        .padding(.bottom, 8)
                    }
                    .onChange(of: vm.entries.count) { _, _ in
                        if let sel = vm.selectedUID {
                            withAnimation(.easeOut(duration: 0.15)) {
                                proxy.scrollTo(sel, anchor: .bottom)
                            }
                        }
                    }
                }
            }
            .frame(width: 255)
            .frame(maxHeight: .infinity)
            .padding(.trailing, 10)

            Divider()

            // Right Detail Editor (Preserves State, Selected Section & Scroll Offsets Per Workspace)
            Group {
                if let selUID = vm.selectedUID, vm.entries.contains(where: { $0.uid == selUID }) {
                    MACPersistentPanesHost(
                        keys: vm.entries.map(\.uid),
                        selectedKey: selUID
                    ) { uid in
                        if let entry = vm.entries.first(where: { $0.uid == uid }) {
                            let currentDetailTab = vm.activeDetailTab(for: uid)
                            let currentEditorTab = vm.activeEditorTab(for: uid)
                            VStack(alignment: .leading, spacing: 0) {
                                HStack(spacing: 8) {
                                    ForEach(WorkspaceDetailTab.allCases) { tab in
                                        Button {
                                            vm.setDetailTab(tab, for: uid)
                                        } label: {
                                            HStack(spacing: 6) {
                                                Image(systemName: tab.systemImage)
                                                    .font(.system(size: 11, weight: .semibold))
                                                Text(tab.title)
                                                    .font(.system(size: 12.5, weight: .semibold))
                                            }
                                            .padding(.horizontal, 14)
                                            .padding(.vertical, 6)
                                            .background(
                                                RoundedRectangle(cornerRadius: 7, style: .continuous)
                                                    .fill(currentDetailTab == tab ? Color.accentColor : Color.primary.opacity(0.06))
                                            )
                                            .foregroundColor(currentDetailTab == tab ? .white : .primary)
                                        }
                                        .buttonStyle(.plain)
                                    }

                                    Spacer()
                                }
                                .padding(.horizontal, 14)
                                .padding(.top, 2)
                                .padding(.bottom, 10)

                                Divider()
                                    .padding(.horizontal, 14)
                                    .padding(.bottom, 10)

                                MACPersistentPanesHost(
                                    keys: ["editor", "history"],
                                    selectedKey: currentDetailTab == .history ? "history" : "editor"
                                ) { mode in
                                    if mode == "history" {
                                        WorkspaceWorkHistoryTimelineView(
                                            workspace: entry.draft,
                                            dataDir: appState.configStore.dataDir,
                                            isActive: appState.selectedTab == .workspaces
                                                && vm.selectedUID == uid
                                                && currentDetailTab == .history
                                        )
                                    } else {
                                        WorkspaceEditorFormView(
                                            draft: Binding<MACWorkspace>(
                                                get: {
                                                    guard let i = vm.entries.firstIndex(where: { $0.uid == uid }) else {
                                                        return entry.draft
                                                    }
                                                    return vm.entries[i].draft
                                                },
                                                set: { newVal in
                                                    guard let i = vm.entries.firstIndex(where: { $0.uid == uid }) else { return }
                                                    vm.entries[i].draft = newVal
                                                }
                                            ),
                                            isNewWorkspace: entry.isNewUnsaved,
                                            selectedTab: currentEditorTab,
                                            config: appState.config,
                                            autodetectedAgyModels: appState.autodetectedAgyModels.isEmpty ? appState.config.agyModels : appState.autodetectedAgyModels,
                                            onAutoSave: {
                                                guard let i = vm.entries.firstIndex(where: { $0.uid == uid }) else { return }
                                                saveWorkspaceEntry(at: i, silent: true)
                                            },
                                            onDelete: {
                                                deleteWorkspaceEntry(uid: uid)
                                            }
                                        )
                                        .padding(.leading, 14)
                                    }
                                }
                                .frame(maxWidth: .infinity, maxHeight: .infinity)
                            }
                        } else {
                            EmptyView()
                        }
                    }
                } else {
                    VStack(spacing: 12) {
                        Image(systemName: "folder.badge.plus")
                            .font(.system(size: 36))
                            .foregroundColor(.secondary)
                        Text("No Workspaces Configured Yet")
                            .font(.headline)
                        Text("Click '+' to add a new Workspace record and configure its folder path, AI model, and Jenkins jobs.")
                            .font(.caption)
                            .foregroundColor(.secondary)
                            .multilineTextAlignment(.center)
                            .frame(maxWidth: 360)
                        Button {
                            _ = vm.addBlankWorkspaceEntry(
                                defaultModel: appState.config.defaultModel,
                                defaultLevel: appState.config.defaultModelLevel
                            )
                        } label: {
                            Label("Add Workspace", systemImage: "plus")
                        }
                        .buttonStyle(.borderedProminent)
                        .fixedSize()
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        }
        .onAppear {
            vm.syncFromConfig(appState.config, preferredWorkspaceId: appState.selectedWorkspaceId)
            if appState.selectedTab == .workspaces {
                vm.startActivityPolling(dataDir: appState.configStore.dataDir)
            }
        }
        .onChange(of: appState.selectedTab) { oldTab, newTab in
            if newTab == .workspaces {
                vm.syncFromConfig(appState.config, preferredWorkspaceId: appState.selectedWorkspaceId)
                vm.startActivityPolling(dataDir: appState.configStore.dataDir)
            } else if oldTab == .workspaces {
                vm.stopActivityPolling()
                if let idx = selectedIndex, vm.entries.indices.contains(idx) {
                    saveWorkspaceEntry(at: idx, silent: true)
                }
            }
        }
        .onDisappear {
            vm.stopActivityPolling()
            if let idx = selectedIndex, vm.entries.indices.contains(idx) {
                saveWorkspaceEntry(at: idx, silent: true)
            }
        }
        .onChange(of: appState.isTaskRunning) { _, _ in
            vm.refreshWorkingWorkspaces(dataDir: appState.configStore.dataDir)
        }
        .onChange(of: appState.activeStage) { _, _ in
            vm.refreshWorkingWorkspaces(dataDir: appState.configStore.dataDir)
        }
    }

    private func sidebarCard(for entry: WorkspaceSidebarEntry) -> some View {
        let isSelected = (vm.selectedUID == entry.uid)
        let trimmedLabel = entry.draft.label.trimmingCharacters(in: .whitespacesAndNewlines)
        let trimmedPath = entry.draft.path.trimmingCharacters(in: .whitespacesAndNewlines)
        let isLabelEmpty = trimmedLabel.isEmpty
        let isPathEmpty = trimmedPath.isEmpty

        let badgeText: String = {
            if entry.isNewUnsaved && isLabelEmpty && isPathEmpty {
                return "New"
            }
            return entry.draft.environmentMode == "multi" ? "Multi" : "Single"
        }()

        let badgeTint: Color = {
            if entry.isNewUnsaved && isLabelEmpty && isPathEmpty {
                return .orange
            }
            return entry.draft.environmentMode == "multi" ? .purple : .blue
        }()

        let engineTag: String = {
            let e = entry.draft.engine.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if e == "aider" { return "AIDER" }
            if e == "direct-api" { return "API" }
            return "AGY"
        }()

        let isWorkingAgent = !entry.isNewUnsaved
            && vm.workingWorkspaceIds.contains(entry.draft.id)

        let dotFillColor: Color = isWorkingAgent
            ? Color(red: 0.16, green: 0.85, blue: 0.44)
            : (isSelected ? Color(white: 0.76) : Color.gray.opacity(0.65))
        let dotStrokeColor: Color = isSelected
            ? Color.white.opacity(isWorkingAgent ? 0.7 : 0.35)
            : Color.black.opacity(0.12)
        let titleColor: Color = isSelected
            ? (isLabelEmpty ? Color.white.opacity(0.85) : .white)
            : (isLabelEmpty ? .secondary : .primary)
        let pathColor: Color = isSelected
            ? Color.white.opacity(0.75)
            : Color.secondary.opacity(isPathEmpty ? 0.75 : 1.0)
        let cardBorderColor: Color = isSelected
            ? Color.accentColor
            : (entry.isNewUnsaved ? Color.orange.opacity(0.45) : Color.primary.opacity(0.09))

        return Button {
            if let currIdx = selectedIndex, vm.entries.indices.contains(currIdx) {
                saveWorkspaceEntry(at: currIdx, silent: true)
            }
            vm.selectedUID = entry.uid
            vm.selectedDetailTab = vm.activeDetailTab(for: entry.uid)
            if let savedId = entry.originalSavedId {
                appState.selectedWorkspaceId = savedId
            }
        } label: {
            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    Circle()
                        .fill(dotFillColor)
                        .frame(width: 8, height: 8)
                        .overlay(
                            Circle()
                                .stroke(dotStrokeColor, lineWidth: 0.75)
                        )
                        .shadow(
                            color: isWorkingAgent ? Color.green.opacity(0.55) : .clear,
                            radius: 2.5,
                            x: 0,
                            y: 0
                        )
                        .help(isWorkingAgent ? "Active or pending message in workspace" : "No active or pending message in workspace")

                    Text(isLabelEmpty ? "New Workspace (empty)" : trimmedLabel)
                        .font(.system(size: 13, weight: isLabelEmpty ? .medium : .bold))
                        .italic(isLabelEmpty)
                        .foregroundColor(titleColor)
                        .lineLimit(1)

                    Spacer(minLength: 4)

                    HStack(spacing: 4) {
                        Text(engineTag)
                            .font(.system(size: 9.5, weight: .bold, design: .monospaced))
                            .foregroundColor(isSelected ? .white : .secondary)
                            .padding(.horizontal, 4.5)
                            .padding(.vertical, 1.5)
                            .background(
                                RoundedRectangle(cornerRadius: 3.5, style: .continuous)
                                    .fill(isSelected ? Color.white.opacity(0.18) : Color.primary.opacity(0.07))
                            )

                        Text(badgeText)
                            .font(.system(size: 10, weight: .bold))
                            .foregroundColor(isSelected ? .white : badgeTint)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(
                                RoundedRectangle(cornerRadius: 4, style: .continuous)
                                    .fill(isSelected ? Color.white.opacity(0.22) : badgeTint.opacity(0.16))
                            )
                            .fixedSize()
                    }
                }

                Text(entry.draft.displayModelSummary)
                    .font(.system(size: 11, weight: .medium))
                    .foregroundColor(isSelected ? Color.white.opacity(0.88) : .secondary)
                    .lineLimit(1)

                Text(isPathEmpty ? "No folder path entered yet" : trimmedPath)
                    .font(.system(size: 10, design: .monospaced))
                    .foregroundColor(pathColor)
                    .lineLimit(1)
                    .truncationMode(.middle)
            }
            .padding(9)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .fill(isSelected ? Color.accentColor : Color.primary.opacity(0.045))
            )
            .overlay(
                RoundedRectangle(cornerRadius: 8, style: .continuous)
                    .stroke(cardBorderColor, lineWidth: 1)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func saveWorkspaceEntry(at idx: Int, silent: Bool = true) {
        guard vm.entries.indices.contains(idx) else { return }
        var normalized = vm.entries[idx].draft
        let wasNewUnsaved = vm.entries[idx].isNewUnsaved
        let originalId = vm.entries[idx].originalSavedId

        normalized.label = normalized.label.trimmingCharacters(in: .whitespacesAndNewlines)
        normalized.path = MACPathUtils.expandPath(normalized.path)
        guard !normalized.label.isEmpty && !normalized.path.isEmpty else { return }
        let eng = normalized.engine.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        normalized.engine = (eng.isEmpty || eng == "auto") ? "agy" : eng

        let slugSource = !normalized.label.isEmpty
            ? normalized.label
            : (!normalized.id.isEmpty ? normalized.id : (normalized.path.isEmpty ? "workspace" : URL(fileURLWithPath: normalized.path).lastPathComponent))
        let rawSlug = MACPathUtils.slugifyWorkspaceId(slugSource)
        var uniqueId = rawSlug
        var counter = 2
        while appState.config.workspaces.contains(where: { $0.id == uniqueId && $0.id != originalId }) {
            uniqueId = "\(rawSlug)-\(counter)"
            counter += 1
        }
        normalized.id = uniqueId

        if normalized.repos.isEmpty {
            normalized.repos = MACPathUtils.discoverGitRepos(
                at: normalized.path,
                extraDirs: normalized.extraDirs,
                existingRepos: [],
                stagingJobs: normalized.jenkinsJobs,
                prodJobs: normalized.prodJenkinsJobs
            )
        }
        if normalized.ciProvider.isEmpty {
            if !normalized.jenkinsJobs.isEmpty || normalized.repos.contains(where: { !$0.jenkinsJob.isEmpty }) {
                normalized.ciProvider = "jenkins"
            } else if !normalized.githubRepo.isEmpty || !normalized.githubWorkflow.isEmpty || normalized.repos.contains(where: { !$0.githubWorkflow.isEmpty }) {
                normalized.ciProvider = "github"
            } else if !normalized.gcpTrigger.isEmpty || normalized.repos.contains(where: { !$0.gcpTrigger.isEmpty }) {
                normalized.ciProvider = "google"
            } else {
                normalized.ciProvider = "none"
            }
        }
        // Repositories must strictly use defined workspace jobs; never auto-add repo jobs to workspace job list.
        normalized.jenkinsJobs = MACPathUtils.sanitizeJobList(normalized.jenkinsJobs)
        normalized.prodJenkinsJobs = MACPathUtils.sanitizeJobList(normalized.prodJenkinsJobs)

        for repo in normalized.repos where repo.deployEnabled {
            if normalized.ciProvider == "github" {
                if normalized.githubWorkflow.isEmpty && !repo.githubWorkflow.isEmpty {
                    normalized.githubWorkflow = repo.githubWorkflow
                }
                if normalized.prodGithubWorkflow.isEmpty && !repo.prodGithubWorkflow.isEmpty {
                    normalized.prodGithubWorkflow = repo.prodGithubWorkflow
                }
            } else if normalized.ciProvider == "google" {
                if normalized.gcpTrigger.isEmpty && !repo.gcpTrigger.isEmpty {
                    normalized.gcpTrigger = repo.gcpTrigger
                }
                if normalized.prodGcpTrigger.isEmpty && !repo.prodGcpTrigger.isEmpty {
                    normalized.prodGcpTrigger = repo.prodGcpTrigger
                }
            }
        }

        if wasNewUnsaved {
            appState.config.workspaces.append(normalized)
        } else if let origId = originalId,
                  let configIdx = appState.config.workspaces.firstIndex(where: { $0.id == origId }) {
            appState.config.workspaces[configIdx] = normalized
        } else {
            appState.config.workspaces.append(normalized)
        }

        vm.entries[idx].draft = normalized
        vm.entries[idx].isNewUnsaved = false
        vm.entries[idx].originalSavedId = normalized.id
        appState.selectedWorkspaceId = normalized.id

        let bannerMsg = wasNewUnsaved
            ? "Added workspace '\(normalized.label)' — ready in Telegram!"
            : "Saved workspace '\(normalized.label)' (immediately active in Telegram)."
        appState.saveConfigToDisk(banner: silent ? nil : bannerMsg)
    }

    private func deleteWorkspaceEntry(uid: UUID) {
        guard let idx = vm.entries.firstIndex(where: { $0.uid == uid }) else { return }
        let target = vm.entries[idx]

        let nextUID: UUID? = {
            if vm.entries.count <= 1 {
                return nil
            } else if idx < vm.entries.count - 1 {
                return vm.entries[idx + 1].uid
            } else if idx > 0 {
                return vm.entries[idx - 1].uid
            } else {
                return nil
            }
        }()
        vm.detailTabByUID.removeValue(forKey: uid)
        vm.lastEditorTabByUID.removeValue(forKey: uid)
        vm.selectedUID = nextUID
        if let nextUID = nextUID {
            vm.selectedDetailTab = vm.activeDetailTab(for: nextUID)
        } else {
            vm.selectedDetailTab = .general
        }

        vm.entries.remove(at: idx)

        if !target.isNewUnsaved, let origId = target.originalSavedId {
            let removedLabel = target.draft.label.isEmpty ? origId : target.draft.label
            appState.config.workspaces.removeAll { $0.id == origId }
            appState.selectedWorkspaceId = appState.config.workspaces.first?.id
            appState.saveConfigToDisk(banner: "Removed workspace '\(removedLabel)'.")
        } else if let nextUID = nextUID,
                  let selEntry = vm.entries.first(where: { $0.uid == nextUID }),
                  let savedId = selEntry.originalSavedId {
            appState.selectedWorkspaceId = savedId
        } else if vm.selectedUID == nil {
            appState.selectedWorkspaceId = appState.config.workspaces.first?.id
        }

        if let sel = vm.selectedUID,
           let selEntry = vm.entries.first(where: { $0.uid == sel }),
           let savedId = selEntry.originalSavedId {
            appState.selectedWorkspaceId = savedId
        }
    }
}

// MARK: - Shared Workspace Editor Form

@MainActor
private final class WorkspaceEditorFormVM: ObservableObject {
    @Published var selectedModelFamily: String = MACModelOption.defaultAgyModelFamily
    @Published var selectedModelLevel: String = MACModelOption.defaultAgyModelLevel
    @Published var stagingJobInput: String = ""
    @Published var prodJobInput: String = ""
    @Published var extraDirInput: String = ""
    @Published var showDeleteConfirm: Bool = false
    @Published var lastSelectedCiProvider: String = "jenkins"
    @Published var isDeleting: Bool = false
    @Published var boxSaveStates: [WorkspaceDetailTab: MACAutoSaveIconState] = [:]
    private lazy var saveStateMachine = MACAutoSaveStateMachine<WorkspaceDetailTab> { [weak self] updated in
        self?.boxSaveStates = updated
    }
    @Published var transientExpandedRepoCommands: Set<String> = []
    var isBootstrappingDraft: Bool = false

    func saveState(for tab: WorkspaceDetailTab) -> MACAutoSaveIconState {
        boxSaveStates[tab] ?? .idle
    }

    func markSavingPulse(for tab: WorkspaceDetailTab, canPersist: Bool) {
        guard !isBootstrappingDraft && !isDeleting && canPersist else { return }
        saveStateMachine.pulseSave(for: tab)
    }
}

private struct WorkspaceEditorFormView: View {
    @Binding var draft: MACWorkspace
    let isNewWorkspace: Bool
    var selectedTab: WorkspaceDetailTab = .general
    let config: MACConfig
    var autodetectedAgyModels: [MACModelOption] = []
    let onAutoSave: () -> Void
    let onDelete: (() -> Void)?

    @StateObject private var vm = WorkspaceEditorFormVM()

    private var availableModelOptions: [MACModelOption] {
        MACModelOption.options(
            forEngine: draft.engine,
            autodetectedAgyModels: autodetectedAgyModels
        )
    }

    private var selectedModelDisplayTitle: String {
        availableModelOptions.first(where: { $0.id == vm.selectedModelFamily })?.label
            ?? MACModelOption.allOptions.first(where: { $0.id == vm.selectedModelFamily })?.label
            ?? vm.selectedModelFamily
    }

    private var levelOptions: [MACSegmentedOption<String>] {
        let supported = MACModelOption.supportedLevels(
            forModel: vm.selectedModelFamily,
            customOptions: autodetectedAgyModels
        )
        return supported.map {
            MACSegmentedOption(id: $0, title: $0 == "xhigh" ? "extra high" : $0, value: $0)
        }
    }

    private var workspaceEngineOptions: [MACSegmentedOption<String>] {
        [
            MACSegmentedOption(
                id: "agy",
                title: "AGY CLI",
                value: "agy",
                isEnabled: config.isAgyConfigured,
                disabledReason: "Cannot select until AGY CLI is configured in Settings → AI Engines & Models"
            ),
            MACSegmentedOption(
                id: "cloudcode",
                title: "Cloud Code",
                value: "cloudcode",
                isEnabled: config.isCloudCodeConfigured,
                disabledReason: "Cannot select until Cloud Code is configured in Settings → AI Engines & Models"
            ),
            MACSegmentedOption(
                id: "codex",
                title: "Codex CLI",
                value: "codex",
                isEnabled: config.isCodexConfigured,
                disabledReason: "Cannot select until Codex CLI is configured in Settings → AI Engines & Models"
            ),
            MACSegmentedOption(
                id: "direct-api",
                title: "Direct API",
                value: "direct-api",
                isEnabled: config.isDirectApiConfigured,
                disabledReason: "Cannot select until Direct API keys are configured in Settings → AI Engines & Models"
            ),
            MACSegmentedOption(
                id: "aider",
                title: "Aider CLI",
                value: "aider",
                isEnabled: config.isAiderConfigured,
                disabledReason: "Cannot select until Aider CLI is configured in Settings → AI Engines & Models"
            )
        ]
    }

    private var envModeOptions: [MACSegmentedOption<String>] {
        [
            MACSegmentedOption(id: "single", title: "Single (Staging / Default)", value: "single"),
            MACSegmentedOption(id: "multi", title: "Multi (Staging → Production)", value: "multi")
        ]
    }

    private var ciProviderOptions: [MACSegmentedOption<String>] {
        [
            MACSegmentedOption(id: "jenkins", title: "Jenkins", value: "jenkins"),
            MACSegmentedOption(id: "github", title: "GitHub", value: "github"),
            MACSegmentedOption(id: "google", title: "Google Cloud", value: "google")
        ]
    }

    private var isGitOnlyBinding: Binding<Bool> {
        Binding<Bool>(
            get: {
                draft.ciProvider == "none"
            },
            set: { isGitOnly in
                if isGitOnly {
                    if draft.ciProvider != "none" {
                        vm.lastSelectedCiProvider = draft.ciProvider
                    }
                    draft.ciProvider = "none"
                } else {
                    let restore = (vm.lastSelectedCiProvider.isEmpty || vm.lastSelectedCiProvider == "none") ? "jenkins" : vm.lastSelectedCiProvider
                    draft.ciProvider = restore
                }
            }
        )
    }

    private var isCompletelyEmptyUnsaved: Bool {
        isNewWorkspace
            && draft.label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && draft.path.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    var body: some View {
        MACPersistentPanesHost(
            keys: [
                WorkspaceDetailTab.general,
                WorkspaceDetailTab.aiEngineModel,
                WorkspaceDetailTab.cicd,
                WorkspaceDetailTab.repositories
            ],
            selectedKey: selectedTab == .history ? .general : selectedTab
        ) { sectionTab in
            ScrollView {
                VStack(alignment: .leading, spacing: 14) {
                    switch sectionTab {
                    case .general:
                        workspaceNameAndPathsSection
                        deleteWorkspaceActionRow
                    case .aiEngineModel:
                        aiEngineAndModelSection
                    case .cicd:
                        environmentsAndCicdSection
                    case .repositories:
                        repositoriesSection
                    case .history:
                        EmptyView()
                    }
                }
                .padding(.trailing, 14)
            }
        }
        .onAppear {
            loadFromDraft()
        }
        .onChange(of: selectedTab) { _, _ in
            guard !vm.isDeleting else { return }
            commitPendingJobInputs()
            syncModelFields()
            onAutoSave()
        }
        .onChange(of: draft) { _, _ in
            guard !vm.isDeleting else { return }
            syncModelFields()
            vm.markSavingPulse(for: selectedTab, canPersist: canPersistWorkspaceDraft)
            onAutoSave()
        }
        .onChange(of: draft.engine) { _, newEngine in
            guard !vm.isDeleting else { return }
            let available = MACModelOption.options(forEngine: newEngine)
            if !available.contains(where: { $0.id == vm.selectedModelFamily }) {
                if let first = available.first {
                    vm.selectedModelFamily = first.id
                    syncModelFields()
                }
            }
        }
        .onChange(of: vm.selectedModelFamily) { _, _ in
            guard !vm.isDeleting else { return }
            syncModelFields()
            vm.markSavingPulse(for: .aiEngineModel, canPersist: canPersistWorkspaceDraft)
            onAutoSave()
        }
        .onChange(of: vm.selectedModelLevel) { _, _ in
            guard !vm.isDeleting else { return }
            syncModelFields()
            vm.markSavingPulse(for: .aiEngineModel, canPersist: canPersistWorkspaceDraft)
            onAutoSave()
        }
        .onDisappear {
            guard !vm.isDeleting else { return }
            commitPendingJobInputs()
            syncModelFields()
            onAutoSave()
        }
    }

    private var canPersistWorkspaceDraft: Bool {
        !draft.label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            && !draft.path.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    // 1. Identity & Paths
    @ViewBuilder
    private var workspaceNameAndPathsSection: some View {
        MACSectionCard(
            title: "Workspace Name & Paths",
            systemImage: "folder.fill",
            autoSaveState: vm.saveState(for: .general)
        ) {
                    VStack(alignment: .leading, spacing: 4) {
                        Text("Workspace Label (shown in Telegram)")
                            .font(.caption)
                            .foregroundColor(.secondary)
                        TextField("e.g. CRYPTO FUSION", text: $draft.label)
                            .textFieldStyle(.roundedBorder)
                            .onChange(of: draft.label) { _, newVal in
                                let trimmed = newVal.trimmingCharacters(in: .whitespacesAndNewlines)
                                if isNewWorkspace || draft.id.isEmpty {
                                    draft.id = trimmed.isEmpty ? "" : MACPathUtils.slugifyWorkspaceId(trimmed)
                                }
                            }
                        if let status = MACValidationUtils.validateWorkspaceLabel(draft.label) {
                            MACValidationMessage(status: status)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)

                    VStack(alignment: .leading, spacing: 4) {
                        Text("Workspace Root Folder Path")
                            .font(.caption)
                            .foregroundColor(.secondary)
                        HStack(spacing: 8) {
                            TextField("/Users/you/code/my-workspace", text: $draft.path)
                                .textFieldStyle(.roundedBorder)
                            Button("Browse...") {
                                if let chosen = chooseDirectory(initialPath: draft.path) {
                                    draft.path = chosen
                                    if draft.label.trimmingCharacters(in: .whitespaces).isEmpty {
                                        let base = URL(fileURLWithPath: chosen).lastPathComponent
                                        draft.label = base.uppercased()
                                        if isNewWorkspace || draft.id.isEmpty {
                                            draft.id = MACPathUtils.slugifyWorkspaceId(base)
                                        }
                                    }
                                    rescanRepos()
                                }
                            }
                            .fixedSize()

                            Button("Scan Git Repos") {
                                rescanRepos()
                            }
                            .fixedSize()
                        }
                        if let status = MACValidationUtils.validateFolderPath(draft.path) {
                            MACValidationMessage(status: status)
                        }
                    }

                    VStack(alignment: .leading, spacing: 6) {
                        Text("Extra Allowed Paths (--add-dir, optional)")
                            .font(.caption)
                            .foregroundColor(.secondary)
                        if !draft.extraDirs.isEmpty {
                            VStack(alignment: .leading, spacing: 4) {
                                ForEach(Array(draft.extraDirs.enumerated()), id: \.offset) { idx, dirPath in
                                    HStack(spacing: 8) {
                                        Image(systemName: "folder")
                                            .font(.system(size: 11))
                                            .foregroundColor(.secondary)
                                        Text(dirPath)
                                            .font(.system(size: 12, design: .monospaced))
                                            .lineLimit(1)
                                            .truncationMode(.middle)
                                        Spacer()
                                        Button(role: .destructive) {
                                            let removedPath = draft.extraDirs.remove(at: idx)
                                            let removedNorm = (MACPathUtils.expandPath(removedPath) as NSString).standardizingPath
                                            let rootNorm = (MACPathUtils.expandPath(draft.path) as NSString).standardizingPath
                                            draft.repos.removeAll { repo in
                                                let repoNorm = (MACPathUtils.expandPath(repo.path) as NSString).standardizingPath
                                                let isInsideRemoved = repoNorm == removedNorm || repoNorm.hasPrefix(removedNorm + "/")
                                                let isInsideRoot = !rootNorm.isEmpty && (repoNorm == rootNorm || repoNorm.hasPrefix(rootNorm + "/"))
                                                return isInsideRemoved && !isInsideRoot
                                            }
                                        } label: {
                                            Image(systemName: "minus.circle.fill")
                                        }
                                        .buttonStyle(.borderless)
                                    }
                                    .padding(.horizontal, 8)
                                    .padding(.vertical, 4)
                                    .background(Color.primary.opacity(0.04))
                                    .cornerRadius(6)
                                }
                            }
                        }
                        HStack(spacing: 8) {
                            TextField("Optional extra folder path...", text: $vm.extraDirInput)
                                .textFieldStyle(.roundedBorder)
                            Button("Add Path") {
                                let p = MACPathUtils.expandPath(vm.extraDirInput)
                                if !p.isEmpty && !draft.extraDirs.contains(p) {
                                    draft.extraDirs.append(p)
                                    rescanRepos()
                                }
                                vm.extraDirInput = ""
                            }
                            .disabled(vm.extraDirInput.trimmingCharacters(in: .whitespaces).isEmpty)
                            .fixedSize()

                            Button("Browse Extra...") {
                                if let chosen = chooseDirectory(initialPath: draft.path) {
                                    if !draft.extraDirs.contains(chosen) {
                                        draft.extraDirs.append(chosen)
                                        rescanRepos()
                                    }
                                }
                            }
                            .fixedSize()
                        }
                    }

                    VStack(alignment: .leading, spacing: 6) {
                        Text("Build, Tag & Merge Rules (optional)")
                            .font(.caption)
                            .foregroundColor(.secondary)
                        ZStack(alignment: .topLeading) {
                            TextEditor(text: $draft.buildRules)
                                .font(.system(size: 12))
                                .scrollContentBackground(.hidden)
                                .padding(6)
                                .frame(minHeight: 88, maxHeight: 150)
                                .background(Color(nsColor: .textBackgroundColor))
                                .cornerRadius(6)
                                .overlay(
                                    RoundedRectangle(cornerRadius: 6)
                                        .stroke(Color.primary.opacity(0.15), lineWidth: 1)
                                )
                            if draft.buildRules.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                                Text("e.g. repo-x is a non-deployable package. When repo-x changes, tag it (vX.Y.Z), update repo-y to require that version, and merge/deploy repo-y.")
                                    .font(.system(size: 12))
                                    .foregroundColor(.secondary.opacity(0.65))
                                    .padding(.horizontal, 11)
                                    .padding(.vertical, 8)
                                    .allowsHitTesting(false)
                            }
                        }
                        Text("Free-text rules passed to the AI agent for every prompt in this workspace (package dependencies, tagging, merging, and deploy instructions).")
                            .font(.caption2)
                            .foregroundColor(.secondary)
                    }
                }
            }

    // 2. AI Execution Engine & Model
    @ViewBuilder
    private var aiEngineAndModelSection: some View {
        MACSectionCard(
            title: "AI Engine & Model",
            systemImage: "cpu.fill",
            autoSaveState: vm.saveState(for: .aiEngineModel)
        ) {
            VStack(alignment: .leading, spacing: 12) {
                        VStack(alignment: .leading, spacing: 6) {
                            HStack {
                                Text("Execution Engine for this Workspace")
                                    .font(.caption)
                                    .foregroundColor(.secondary)
                                Spacer()
                                Text(draft.engine == "aider" ? "Aider CLI" : (draft.engine == "codex" ? "Codex CLI" : (draft.engine == "cloudcode" ? "Cloud Code" : (draft.engine == "direct-api" ? "Direct API" : "Antigravity CLI (agy)"))))
                                    .font(.caption2)
                                    .foregroundColor(.secondary)
                            }

                            MACSegmentedPicker(
                                options: workspaceEngineOptions,
                                selection: Binding(
                                    get: {
                                        let eng = draft.engine.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
                                        return (eng.isEmpty || eng == "auto") ? "agy" : eng
                                    },
                                    set: { newEngine in
                                        draft.engine = newEngine
                                        let available = MACModelOption.options(forEngine: newEngine)
                                        if !available.contains(where: { $0.id == vm.selectedModelFamily }) {
                                            if let first = available.first {
                                                vm.selectedModelFamily = first.id
                                                syncModelFields()
                                            }
                                        }
                                    }
                                )
                            )
                            .frame(maxWidth: 580, alignment: .leading)
                        }

                        Divider()

                        HStack(alignment: .top, spacing: 16) {
                            VStack(alignment: .leading, spacing: 6) {
                                Text("AI Model")
                                    .font(.caption)
                                    .foregroundColor(.secondary)

                                Menu {
                                    ForEach(availableModelOptions) { opt in
                                        Button {
                                            vm.selectedModelFamily = opt.id
                                            syncModelFields()
                                        } label: {
                                            if vm.selectedModelFamily == opt.id {
                                                Label(opt.label, systemImage: "checkmark")
                                            } else {
                                                Text(opt.label)
                                            }
                                        }
                                    }
                                } label: {
                                    HStack {
                                        Text(selectedModelDisplayTitle)
                                            .font(.system(size: 12.5, weight: .medium))
                                            .foregroundColor(.primary)
                                            .lineLimit(1)
                                        Spacer()
                                        Image(systemName: "chevron.up.chevron.down")
                                            .font(.system(size: 10, weight: .semibold))
                                            .foregroundColor(.secondary)
                                    }
                                    .padding(.horizontal, 10)
                                    .padding(.vertical, 6)
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                    .background(
                                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                                            .fill(Color.primary.opacity(0.07))
                                    )
                                    .overlay(
                                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                                            .stroke(Color.primary.opacity(0.14), lineWidth: 1)
                                    )
                                }
                                .buttonStyle(.plain)
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)

                            VStack(alignment: .leading, spacing: 6) {
                                Text("Effort")
                                    .font(.caption)
                                    .foregroundColor(.secondary)

                                MACSegmentedPicker(options: levelOptions, selection: $vm.selectedModelLevel)
                                    .onChange(of: vm.selectedModelLevel) { _, _ in
                                        syncModelFields()
                                    }
                            }
                            .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                }
            }

    // 3. Environments & CI/CD Deployment
    @ViewBuilder
    private var environmentsAndCicdSection: some View {
        MACSectionCard(
            title: "Environments & CI/CD Deployment",
            systemImage: "shippingbox.fill",
            autoSaveState: vm.saveState(for: .cicd)
        ) {
                    HStack(spacing: 14) {
                        Toggle("Auto-approve commits", isOn: $draft.autoApproveCommits)
                            .toggleStyle(.checkbox)
                            .font(.system(size: 12))
                            .help("Automatically commit & push changes, trigger the next queued message, or start CI/CD deployment automatically — stopping only on failure")

                        Toggle("Git-only", isOn: isGitOnlyBinding)
                            .toggleStyle(.checkbox)
                            .font(.system(size: 12))
                    }
                } content: {
                    if draft.ciProvider == "none" {
                        HStack(spacing: 8) {
                            Image(systemName: "checkmark.circle")
                                .foregroundColor(.accentColor)
                            Text("Git-only mode: changes are committed and pushed directly to Git remotes without external CI runner dispatches.")
                                .font(.system(size: 11.5))
                                .foregroundColor(.secondary)
                        }
                        .padding(.vertical, 4)
                    } else {
                        VStack(alignment: .leading, spacing: 6) {
                            Text("CI/CD Provider")
                                .font(.caption)
                                .foregroundColor(.secondary)

                            MACSegmentedPicker(options: ciProviderOptions, selection: $draft.ciProvider)
                                .frame(maxWidth: 420, alignment: .leading)
                        }

                        Divider()

                        VStack(alignment: .leading, spacing: 6) {
                            Text("Environment Mode")
                                .font(.caption)
                                .foregroundColor(.secondary)

                            MACSegmentedPicker(options: envModeOptions, selection: $draft.environmentMode)
                                .frame(maxWidth: 440, alignment: .leading)
                        }

                    if draft.ciProvider == "jenkins" {
                        Divider()

                        // Staging Jenkins Jobs
                        VStack(alignment: .leading, spacing: 6) {
                            Text(draft.environmentMode == "multi" ? "Staging Jenkins Jobs" : "Jenkins Jobs (Staging / Default)")
                                .font(.system(size: 12.5, weight: .semibold))

                            if !draft.jenkinsJobs.isEmpty {
                                VStack(alignment: .leading, spacing: 4) {
                                    ForEach(Array(draft.jenkinsJobs.enumerated()), id: \.offset) { idx, job in
                                        HStack(spacing: 8) {
                                            Image(systemName: "hammer.fill")
                                                .font(.system(size: 11))
                                                .foregroundColor(.accentColor)
                                            Text(job)
                                                .font(.system(size: 12, design: .monospaced))
                                                .lineLimit(1)
                                                .truncationMode(.middle)
                                            Spacer()
                                            Button(role: .destructive) {
                                                draft.jenkinsJobs.remove(at: idx)
                                                pruneRepoJobsAgainstWorkspaceCiCd()
                                            } label: {
                                                Image(systemName: "minus.circle.fill")
                                            }
                                            .buttonStyle(.borderless)
                                        }
                                        .padding(.horizontal, 8)
                                        .padding(.vertical, 4)
                                        .background(Color.primary.opacity(0.04))
                                        .cornerRadius(6)
                                    }
                                }
                            }

                            HStack(spacing: 8) {
                                TextField("Job path, URL, or comma list e.g. 'HS-1/app/api', 'HS-1/app/web'", text: $vm.stagingJobInput)
                                    .textFieldStyle(.roundedBorder)
                                    .onSubmit { addStagingJobsFromInput() }
                                Button {
                                    if let str = NSPasteboard.general.string(forType: .string)?.trimmingCharacters(in: .whitespacesAndNewlines), !str.isEmpty {
                                        vm.stagingJobInput = str
                                    }
                                } label: {
                                    Image(systemName: "doc.on.clipboard")
                                }
                                .buttonStyle(.bordered)
                                .controlSize(.small)
                                .help("Paste from clipboard")
                                Button("Add Job") {
                                    addStagingJobsFromInput()
                                }
                                .disabled(vm.stagingJobInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                                .fixedSize()
                            }
                        }

                        // Production Jenkins Jobs (Multi mode)
                        if draft.environmentMode == "multi" {
                            Divider()
                            VStack(alignment: .leading, spacing: 6) {
                                Text("Production Jenkins Jobs (triggered on '🚀 Yes, deploy on prod')")
                                    .font(.system(size: 12.5, weight: .semibold))

                                if !draft.prodJenkinsJobs.isEmpty {
                                    VStack(alignment: .leading, spacing: 4) {
                                        ForEach(Array(draft.prodJenkinsJobs.enumerated()), id: \.offset) { idx, job in
                                            HStack(spacing: 8) {
                                                Image(systemName: "bolt.horizontal.circle.fill")
                                                    .font(.system(size: 11))
                                                    .foregroundColor(.purple)
                                                Text(job)
                                                    .font(.system(size: 12, design: .monospaced))
                                                    .lineLimit(1)
                                                    .truncationMode(.middle)
                                                Spacer()
                                                Button(role: .destructive) {
                                                    draft.prodJenkinsJobs.remove(at: idx)
                                                    pruneRepoJobsAgainstWorkspaceCiCd()
                                                } label: {
                                                    Image(systemName: "minus.circle.fill")
                                                }
                                                .buttonStyle(.borderless)
                                            }
                                            .padding(.horizontal, 8)
                                            .padding(.vertical, 4)
                                            .background(Color.primary.opacity(0.04))
                                            .cornerRadius(6)
                                        }
                                    }
                                }

                                HStack(spacing: 8) {
                                    TextField("Prod job path, URL, or comma list e.g. 'PROD/app/api', 'PROD/app/web'", text: $vm.prodJobInput)
                                        .textFieldStyle(.roundedBorder)
                                        .onSubmit { addProdJobsFromInput() }
                                    Button {
                                        if let str = NSPasteboard.general.string(forType: .string)?.trimmingCharacters(in: .whitespacesAndNewlines), !str.isEmpty {
                                            vm.prodJobInput = str
                                        }
                                    } label: {
                                        Image(systemName: "doc.on.clipboard")
                                    }
                                    .buttonStyle(.bordered)
                                    .controlSize(.small)
                                    .help("Paste from clipboard")
                                    Button("Add Job") {
                                        addProdJobsFromInput()
                                    }
                                    .disabled(vm.prodJobInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                                    .fixedSize()
                                }
                            }
                        }
                    } else if draft.ciProvider == "github" {
                        Divider()
                        VStack(alignment: .leading, spacing: 8) {
                            Text(draft.environmentMode == "multi" ? "GitHub Workflows (Staging & Production)" : "GitHub Workflow")
                                .font(.system(size: 12.5, weight: .semibold))

                            VStack(alignment: .leading, spacing: 4) {
                                Text("GitHub Repository (owner/repo or slug, optional if remote configured)")
                                    .font(.caption)
                                    .foregroundColor(.secondary)
                                TextField("e.g. acme/service or leave blank to detect from git remote", text: $draft.githubRepo)
                                    .textFieldStyle(.roundedBorder)
                            }

                            HStack(spacing: 12) {
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(draft.environmentMode == "multi" ? "Staging Workflow File" : "Workflow File")
                                        .font(.caption)
                                        .foregroundColor(.secondary)
                                    TextField("deploy.yml or ci.yml", text: $draft.githubWorkflow)
                                        .textFieldStyle(.roundedBorder)
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)

                                if draft.environmentMode == "multi" {
                                    VStack(alignment: .leading, spacing: 4) {
                                        Text("Production Workflow File")
                                            .font(.caption)
                                            .foregroundColor(.secondary)
                                        TextField("deploy-prod.yml", text: $draft.prodGithubWorkflow)
                                            .textFieldStyle(.roundedBorder)
                                    }
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                }
                            }
                        }
                    } else if draft.ciProvider == "google" {
                        Divider()
                        VStack(alignment: .leading, spacing: 8) {
                            Text(draft.environmentMode == "multi" ? "Google Cloud Build Triggers (Staging & Production)" : "Google Cloud Build Trigger")
                                .font(.system(size: 12.5, weight: .semibold))

                            HStack(spacing: 12) {
                                VStack(alignment: .leading, spacing: 4) {
                                    Text(draft.environmentMode == "multi" ? "Staging Trigger ID / Name" : "Trigger ID / Name")
                                        .font(.caption)
                                        .foregroundColor(.secondary)
                                    TextField("staging-deploy-trigger", text: $draft.gcpTrigger)
                                        .textFieldStyle(.roundedBorder)
                                }
                                .frame(maxWidth: .infinity, alignment: .leading)

                                if draft.environmentMode == "multi" {
                                    VStack(alignment: .leading, spacing: 4) {
                                        Text("Production Trigger ID / Name")
                                            .font(.caption)
                                            .foregroundColor(.secondary)
                                        TextField("prod-deploy-trigger", text: $draft.prodGcpTrigger)
                                            .textFieldStyle(.roundedBorder)
                                    }
                                    .frame(maxWidth: .infinity, alignment: .leading)
                                }
                            }
                        }
                    }
                }
            }
        }

    // 4. Per-Repository Mapping
    @ViewBuilder
    private var repositoriesSection: some View {
        MACSectionCard(
            title: "Repositories",
            systemImage: "point.3.connected.trianglepath.dotted",
            autoSaveState: vm.saveState(for: .repositories)
        ) {
                    HStack(spacing: 8) {
                        Button("Re-Scan") {
                            rescanRepos()
                        }
                        .controlSize(.small)
                        .disabled(draft.path.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && draft.extraDirs.isEmpty)
                        .fixedSize()
                    }
                } content: {
                    if draft.repos.isEmpty {
                        HStack(spacing: 8) {
                            Image(systemName: "info.circle")
                                .foregroundColor(.secondary)
                            Text("No Git repositories scanned yet. Pick a Workspace Root Folder Path or Extra Allowed Path above and click 'Scan Git Repos'.")
                                .font(.system(size: 12))
                                .foregroundColor(.secondary)
                        }
                        .padding(.vertical, 4)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    } else {
                        VStack(alignment: .leading, spacing: 8) {
                            ForEach($draft.repos) { $repo in
                                VStack(alignment: .leading, spacing: 6) {
                                    HStack(spacing: 10) {
                                        Toggle("Deploy", isOn: $repo.deployEnabled)
                                            .toggleStyle(.checkbox)
                                            .fixedSize()

                                        Text(repo.name)
                                            .font(.system(size: 12.5, weight: .semibold))
                                            .lineLimit(1)

                                        Text(repo.path)
                                            .font(.system(size: 11, design: .monospaced))
                                            .foregroundColor(.secondary)
                                            .lineLimit(1)
                                            .truncationMode(.middle)

                                        Spacer(minLength: 8)

                                        Button(role: .destructive) {
                                            draft.repos.removeAll(where: { $0.id == repo.id })
                                        } label: {
                                            Image(systemName: "trash")
                                                .font(.system(size: 11))
                                                .foregroundColor(.secondary)
                                        }
                                        .buttonStyle(.plain)
                                        .help("Remove repository from workspace")
                                    }

                                    // Branch Row + No Origin Checkbox + Open Repository Button
                                    HStack(spacing: 12) {
                                        HStack(spacing: 6) {
                                            Text("Branch:")
                                                .font(.system(size: 11.5))
                                                .foregroundColor(.secondary)
                                                .lineLimit(1)
                                                .fixedSize(horizontal: true, vertical: false)
                                            TextField("master (default)", text: $repo.branch)
                                                .textFieldStyle(.roundedBorder)
                                                .frame(minWidth: 100, idealWidth: 140, maxWidth: 150)
                                        }
                                        .layoutPriority(1)

                                        Toggle("No origin", isOn: $repo.noOrigin)
                                            .toggleStyle(.checkbox)
                                            .font(.system(size: 11.5))
                                            .lineLimit(1)
                                            .fixedSize(horizontal: true, vertical: false)
                                            .help("If enabled, commits changes locally without pushing (no git remote origin).")

                                        if !repo.noOrigin {
                                            Button {
                                                if let url = MACPathUtils.getGitRemoteWebURL(repoPath: repo.path) {
                                                    NSWorkspace.shared.open(url)
                                                } else {
                                                    NSWorkspace.shared.selectFile(nil, inFileViewerRootedAtPath: repo.path)
                                                }
                                            } label: {
                                                HStack(spacing: 4) {
                                                    Image(systemName: "arrow.up.right.square")
                                                        .font(.system(size: 11))
                                                    Text("Open Repository")
                                                        .font(.system(size: 11.5, weight: .medium))
                                                        .lineLimit(1)
                                                }
                                                .fixedSize(horizontal: true, vertical: false)
                                            }
                                            .buttonStyle(.bordered)
                                            .controlSize(.small)
                                            .fixedSize(horizontal: true, vertical: false)
                                            .help("Open remote Git repository in browser (GitHub, GitLab, Bitbucket)")
                                        }

                                        Spacer(minLength: 0)
                                    }

                                    Divider()
                                        .padding(.vertical, 2)

                                    // Line under Branch: Job Dropdowns & Inline Live / Staging / Production URLs
                                    if draft.ciProvider == "jenkins" {
                                        let isMultiJenkins = draft.environmentMode == "multi" || !draft.prodJenkinsJobs.isEmpty || !repo.prodJenkinsJobs.isEmpty
                                        VStack(alignment: .leading, spacing: 10) {
                                            // Staging / Single-Level Jobs Column (Full Width)
                                            VStack(alignment: .leading, spacing: 4) {
                                                HStack(alignment: .top, spacing: 8) {
                                                    HStack(spacing: 4) {
                                                        Text(isMultiJenkins ? "Staging Jobs" : "Jenkins Jobs")
                                                            .font(.system(size: 11, weight: .medium))
                                                            .foregroundColor(.secondary)
                                                            .lineLimit(1)
                                                            .fixedSize(horizontal: true, vertical: false)
                                                        if !repo.jenkinsJobs.isEmpty {
                                                            Text("(\(repo.jenkinsJobs.count))")
                                                                .font(.system(size: 10.5, weight: .semibold))
                                                                .foregroundColor(.blue)
                                                                .lineLimit(1)
                                                                .fixedSize(horizontal: true, vertical: false)
                                                        }
                                                    }
                                                    .padding(.top, 4)
                                                    Spacer(minLength: 8)
                                                    repoInlineUrlField(
                                                        label: isMultiJenkins ? "Staging URL:" : "Live:",
                                                        placeholder: isMultiJenkins ? "https://staging.example.com" : "https://example.com",
                                                        text: $repo.liveUrl,
                                                        validationLabel: isMultiJenkins ? "Staging URL" : "Live URL"
                                                    )
                                                }

                                                Menu {
                                                    let allStaging = definedStagingJobs()
                                                    if allStaging.isEmpty {
                                                        Text("No staging jobs defined above")
                                                    } else {
                                                        ForEach(allStaging, id: \.self) { job in
                                                            Button {
                                                                toggleRepoStagingJob(repo: &repo, job: job)
                                                            } label: {
                                                                HStack {
                                                                    if repo.jenkinsJobs.contains(job) {
                                                                        Image(systemName: "checkmark")
                                                                    }
                                                                    Text(job)
                                                                }
                                                            }
                                                        }
                                                    }
                                                } label: {
                                                    HStack(spacing: 6) {
                                                        Image(systemName: "hammer")
                                                            .font(.system(size: 10.5))
                                                        Text(repo.jenkinsJobs.isEmpty ? "Select Job" : "\(repo.jenkinsJobs.count) Staging Job(s)")
                                                            .font(.system(size: 11.5))
                                                            .lineLimit(1)
                                                        Spacer()
                                                        Image(systemName: "chevron.up.chevron.down")
                                                            .font(.system(size: 9))
                                                    }
                                                    .padding(.horizontal, 8)
                                                    .padding(.vertical, 5)
                                                    .background(Color.primary.opacity(0.04))
                                                    .overlay(
                                                        RoundedRectangle(cornerRadius: 5)
                                                            .stroke(Color.primary.opacity(0.12), lineWidth: 1)
                                                    )
                                                    .cornerRadius(5)
                                                }
                                                .menuStyle(.borderlessButton)

                                                if !repo.jenkinsJobs.isEmpty {
                                                    VStack(alignment: .leading, spacing: 3) {
                                                        ForEach(repo.jenkinsJobs, id: \.self) { job in
                                                            HStack(spacing: 6) {
                                                                Image(systemName: "hammer.fill")
                                                                    .font(.system(size: 9))
                                                                    .foregroundColor(.blue)
                                                                Text(job)
                                                                    .font(.system(size: 11, design: .monospaced))
                                                                    .lineLimit(1)
                                                                    .truncationMode(.middle)
                                                                Spacer(minLength: 4)
                                                                Button {
                                                                    repo.jenkinsJobs.removeAll(where: { $0 == job })
                                                                    repo.jenkinsJob = repo.jenkinsJobs.joined(separator: ", ")
                                                                    if repo.jenkinsJobs.isEmpty && repo.prodJenkinsJobs.isEmpty && !repoHasNonJenkinsDeploy(repo) {
                                                                        repo.deployEnabled = false
                                                                    }
                                                                } label: {
                                                                    Image(systemName: "xmark.circle.fill")
                                                                        .font(.system(size: 11))
                                                                        .foregroundColor(.secondary)
                                                                }
                                                                .buttonStyle(.plain)
                                                            }
                                                            .padding(.horizontal, 6)
                                                            .padding(.vertical, 3)
                                                            .background(Color.blue.opacity(0.08))
                                                            .cornerRadius(4)
                                                        }
                                                    }
                                                }
                                            }
                                            .frame(maxWidth: .infinity, alignment: .leading)

                                            // Production Jobs Column
                                            if draft.environmentMode == "multi" || !draft.prodJenkinsJobs.isEmpty || !repo.prodJenkinsJobs.isEmpty {
                                                VStack(alignment: .leading, spacing: 4) {
                                                    HStack(alignment: .top, spacing: 8) {
                                                        HStack(spacing: 4) {
                                                            Text("Production Jobs")
                                                                .font(.system(size: 11, weight: .medium))
                                                                .foregroundColor(.secondary)
                                                                .lineLimit(1)
                                                                .fixedSize(horizontal: true, vertical: false)
                                                            if !repo.prodJenkinsJobs.isEmpty {
                                                                Text("(\(repo.prodJenkinsJobs.count))")
                                                                    .font(.system(size: 10.5, weight: .semibold))
                                                                    .foregroundColor(.purple)
                                                                    .lineLimit(1)
                                                                    .fixedSize(horizontal: true, vertical: false)
                                                            }
                                                        }
                                                        .padding(.top, 4)
                                                        Spacer(minLength: 8)
                                                        repoInlineUrlField(
                                                            label: "Production URL:",
                                                            placeholder: "https://example.com",
                                                            text: $repo.prodLiveUrl,
                                                            validationLabel: "Production URL"
                                                        )
                                                    }

                                                    Menu {
                                                        let allProd = definedProdJobs()
                                                        if allProd.isEmpty {
                                                            Text("No production jobs defined above")
                                                        } else {
                                                            ForEach(allProd, id: \.self) { job in
                                                                Button {
                                                                    toggleRepoProdJob(repo: &repo, job: job)
                                                                } label: {
                                                                    HStack {
                                                                        if repo.prodJenkinsJobs.contains(job) {
                                                                            Image(systemName: "checkmark")
                                                                        }
                                                                        Text(job)
                                                                    }
                                                                }
                                                            }
                                                        }
                                                    } label: {
                                                        HStack(spacing: 6) {
                                                            Image(systemName: "bolt.horizontal.circle")
                                                                .font(.system(size: 10.5))
                                                            Text(repo.prodJenkinsJobs.isEmpty ? "Select Job" : "\(repo.prodJenkinsJobs.count) Prod Job(s)")
                                                                .font(.system(size: 11.5))
                                                                .lineLimit(1)
                                                            Spacer()
                                                            Image(systemName: "chevron.up.chevron.down")
                                                                .font(.system(size: 9))
                                                        }
                                                        .padding(.horizontal, 8)
                                                        .padding(.vertical, 5)
                                                        .background(Color.primary.opacity(0.04))
                                                        .overlay(
                                                            RoundedRectangle(cornerRadius: 5)
                                                                .stroke(Color.primary.opacity(0.12), lineWidth: 1)
                                                        )
                                                        .cornerRadius(5)
                                                    }
                                                    .menuStyle(.borderlessButton)

                                                    if !repo.prodJenkinsJobs.isEmpty {
                                                        VStack(alignment: .leading, spacing: 3) {
                                                            ForEach(repo.prodJenkinsJobs, id: \.self) { job in
                                                                HStack(spacing: 6) {
                                                                    Image(systemName: "bolt.horizontal.circle.fill")
                                                                        .font(.system(size: 9))
                                                                        .foregroundColor(.purple)
                                                                    Text(job)
                                                                        .font(.system(size: 11, design: .monospaced))
                                                                        .lineLimit(1)
                                                                        .truncationMode(.middle)
                                                                    Spacer(minLength: 4)
                                                                    Button {
                                                                        repo.prodJenkinsJobs.removeAll(where: { $0 == job })
                                                                        repo.prodJenkinsJob = repo.prodJenkinsJobs.joined(separator: ", ")
                                                                        if repo.jenkinsJobs.isEmpty && repo.prodJenkinsJobs.isEmpty && !repoHasNonJenkinsDeploy(repo) {
                                                                            repo.deployEnabled = false
                                                                        }
                                                                    } label: {
                                                                        Image(systemName: "xmark.circle.fill")
                                                                            .font(.system(size: 11))
                                                                            .foregroundColor(.secondary)
                                                                    }
                                                                    .buttonStyle(.plain)
                                                                }
                                                                .padding(.horizontal, 6)
                                                                .padding(.vertical, 3)
                                                                .background(Color.purple.opacity(0.08))
                                                                .cornerRadius(4)
                                                            }
                                                        }
                                                    }
                                                }
                                                .frame(maxWidth: .infinity, alignment: .leading)
                                            }
                                        }
                                    } else if draft.ciProvider == "github" {
                                        let isMultiGithub = draft.environmentMode == "multi"
                                        VStack(alignment: .leading, spacing: 8) {
                                            VStack(alignment: .leading, spacing: 4) {
                                                HStack(alignment: .center, spacing: 8) {
                                                    Text(isMultiGithub ? "Staging Job" : "Deploy Job")
                                                        .font(.system(size: 11, weight: .medium))
                                                        .foregroundColor(.secondary)
                                                        .lineLimit(1)
                                                        .fixedSize(horizontal: true, vertical: false)
                                                    Spacer(minLength: 8)
                                                    repoInlineUrlField(
                                                        label: isMultiGithub ? "Staging URL:" : "Live:",
                                                        placeholder: isMultiGithub ? "https://staging.example.com" : "https://example.com",
                                                        text: $repo.liveUrl
                                                    )
                                                }
                                                TextField("Workflow (e.g. deploy.yml)", text: $repo.githubWorkflow)
                                                    .textFieldStyle(.roundedBorder)
                                                    .frame(maxWidth: .infinity)
                                                    .onChange(of: repo.githubWorkflow) { _, val in
                                                        if !val.trimmingCharacters(in: .whitespaces).isEmpty && !repo.deployEnabled {
                                                            repo.deployEnabled = true
                                                        }
                                                    }
                                            }

                                            if draft.environmentMode == "multi" {
                                                VStack(alignment: .leading, spacing: 4) {
                                                    HStack(alignment: .center, spacing: 8) {
                                                        Text("Production Job")
                                                            .font(.system(size: 11, weight: .medium))
                                                            .foregroundColor(.secondary)
                                                            .lineLimit(1)
                                                            .fixedSize(horizontal: true, vertical: false)
                                                        Spacer(minLength: 8)
                                                        repoInlineUrlField(
                                                            label: "Production URL:",
                                                            placeholder: "https://example.com",
                                                            text: $repo.prodLiveUrl
                                                        )
                                                    }
                                                    TextField("Prod Workflow", text: $repo.prodGithubWorkflow)
                                                        .textFieldStyle(.roundedBorder)
                                                        .frame(maxWidth: .infinity)
                                                }
                                            }
                                        }
                                    } else if draft.ciProvider == "google" {
                                        let isMultiGoogle = draft.environmentMode == "multi"
                                        VStack(alignment: .leading, spacing: 8) {
                                            VStack(alignment: .leading, spacing: 4) {
                                                HStack(alignment: .center, spacing: 8) {
                                                    Text(isMultiGoogle ? "Staging Job" : "Deploy Job")
                                                        .font(.system(size: 11, weight: .medium))
                                                        .foregroundColor(.secondary)
                                                        .lineLimit(1)
                                                        .fixedSize(horizontal: true, vertical: false)
                                                    Spacer(minLength: 8)
                                                    repoInlineUrlField(
                                                        label: isMultiGoogle ? "Staging URL:" : "Live:",
                                                        placeholder: isMultiGoogle ? "https://staging.example.com" : "https://example.com",
                                                        text: $repo.liveUrl
                                                    )
                                                }
                                                TextField("GCP Trigger ID", text: $repo.gcpTrigger)
                                                    .textFieldStyle(.roundedBorder)
                                                    .frame(maxWidth: .infinity)
                                                    .onChange(of: repo.gcpTrigger) { _, val in
                                                        if !val.trimmingCharacters(in: .whitespaces).isEmpty && !repo.deployEnabled {
                                                            repo.deployEnabled = true
                                                        }
                                                    }
                                            }

                                            if draft.environmentMode == "multi" {
                                                VStack(alignment: .leading, spacing: 4) {
                                                    HStack(alignment: .center, spacing: 8) {
                                                        Text("Production Job")
                                                            .font(.system(size: 11, weight: .medium))
                                                            .foregroundColor(.secondary)
                                                            .lineLimit(1)
                                                            .fixedSize(horizontal: true, vertical: false)
                                                        Spacer(minLength: 8)
                                                        repoInlineUrlField(
                                                            label: "Production URL:",
                                                            placeholder: "https://example.com",
                                                            text: $repo.prodLiveUrl
                                                        )
                                                    }
                                                    TextField("Prod Trigger ID", text: $repo.prodGcpTrigger)
                                                        .textFieldStyle(.roundedBorder)
                                                        .frame(maxWidth: .infinity)
                                                }
                                            }
                                        }
                                    } else {
                                        VStack(alignment: .leading, spacing: 6) {
                                            HStack(alignment: .top, spacing: 8) {
                                                Text("Links")
                                                    .font(.system(size: 11, weight: .medium))
                                                    .foregroundColor(.secondary)
                                                    .lineLimit(1)
                                                    .fixedSize(horizontal: true, vertical: false)
                                                    .padding(.top, 4)
                                                Spacer(minLength: 8)
                                                repoInlineUrlField(
                                                    label: "Live:",
                                                    placeholder: "https://example.com",
                                                    text: $repo.liveUrl,
                                                    validationLabel: "Live URL"
                                                )
                                            }
                                        }
                                    }

                                    Divider()
                                        .padding(.vertical, 2)

                                    // Collapsible CLI Execution Commands
                                    let hasCommands = !repo.stagingCommand.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                                                      !repo.prodCommand.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                                    let isExpanded = isRepoCommandExpanded(for: repo)

                                    VStack(alignment: .leading, spacing: 6) {
                                        Button {
                                            withAnimation(.easeInOut(duration: 0.18)) {
                                                toggleRepoCommandExpansion(for: repo)
                                            }
                                        } label: {
                                            HStack(spacing: 6) {
                                                Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                                                    .font(.system(size: 10, weight: .bold))
                                                    .foregroundColor(.secondary)
                                                Image(systemName: "terminal")
                                                    .font(.system(size: 11))
                                                    .foregroundColor(hasCommands ? .primary : .secondary)
                                                Text("Execute Commands (CLI)")
                                                    .font(.system(size: 11.5, weight: .medium))
                                                    .foregroundColor(.primary)

                                                if hasCommands {
                                                    Text("Configured")
                                                        .font(.system(size: 9.5, weight: .semibold))
                                                        .foregroundColor(.green)
                                                        .padding(.horizontal, 5)
                                                        .padding(.vertical, 1.5)
                                                        .background(Color.green.opacity(0.12))
                                                        .cornerRadius(4)
                                                }
                                                Spacer()
                                            }
                                            .contentShape(Rectangle())
                                        }
                                        .buttonStyle(.plain)

                                        if isExpanded {
                                            VStack(alignment: .leading, spacing: 8) {
                                                VStack(alignment: .leading, spacing: 3) {
                                                    HStack(spacing: 4) {
                                                        Text("Staging Command")
                                                            .font(.system(size: 11, weight: .medium))
                                                            .foregroundColor(.secondary)
                                                        if !repo.stagingCommand.isEmpty {
                                                            Circle()
                                                                .fill(Color.blue)
                                                                .frame(width: 5, height: 5)
                                                        }
                                                    }
                                                    TextField("bash some_script.sh --arg=ooo", text: $repo.stagingCommand)
                                                        .textFieldStyle(.roundedBorder)
                                                        .font(.system(size: 11, design: .monospaced))
                                                        .onChange(of: repo.stagingCommand) { _, val in
                                                            if !val.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
                                                                !repo.deployEnabled {
                                                                repo.deployEnabled = true
                                                            }
                                                            syncRepoCommandExpansionState(for: repo)
                                                        }
                                                }

                                                VStack(alignment: .leading, spacing: 3) {
                                                    HStack(spacing: 4) {
                                                        Text("Production Command")
                                                            .font(.system(size: 11, weight: .medium))
                                                            .foregroundColor(.secondary)
                                                        if !repo.prodCommand.isEmpty {
                                                            Circle()
                                                                .fill(Color.purple)
                                                                .frame(width: 5, height: 5)
                                                        }
                                                    }
                                                    TextField("bash deploy_prod.sh --arg=ooo", text: $repo.prodCommand)
                                                        .textFieldStyle(.roundedBorder)
                                                        .font(.system(size: 11, design: .monospaced))
                                                        .onChange(of: repo.prodCommand) { _, val in
                                                            if !val.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
                                                                !repo.deployEnabled {
                                                                repo.deployEnabled = true
                                                            }
                                                            syncRepoCommandExpansionState(for: repo)
                                                        }
                                                }

                                                Text("Executed inside repository folder before CI deploy, or directly when no CI job is mapped.")
                                                    .font(.system(size: 10))
                                                    .foregroundColor(.secondary)
                                            }
                                            .padding(.top, 2)
                                            .padding(.leading, 16)
                                        }
                                    }
                                }
                                .padding(10)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .background(Color.primary.opacity(0.04))
                                .cornerRadius(8)
                            }
                        }
                    }
                }
            }

    // 5. Delete Workspace Action Row (General tab only)
    @ViewBuilder
    private var deleteWorkspaceActionRow: some View {
        if let onDelete = onDelete {
            HStack {
                Button(role: .destructive) {
                    vm.showDeleteConfirm = true
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "trash.fill")
                            .font(.system(size: 11.5, weight: .semibold))
                        Text("Delete")
                            .font(.system(size: 12.5, weight: .semibold))
                    }
                    .foregroundColor(.white)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 6)
                    .background(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .fill(Color.red)
                    )
                    .overlay(
                        RoundedRectangle(cornerRadius: 7, style: .continuous)
                            .stroke(Color.white.opacity(0.18), lineWidth: 0.5)
                    )
                    .contentShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
                }
                .buttonStyle(.plain)
                .fixedSize()
                .help("Delete this workspace")
                .alert(
                    "Delete Workspace",
                    isPresented: $vm.showDeleteConfirm
                ) {
                    Button("Yes", role: .destructive) {
                        vm.isDeleting = true
                        onDelete()
                    }
                    Button("No", role: .cancel) {}
                } message: {
                    Text("Are you sure you want to delete '\(draft.label.isEmpty ? "New Workspace" : draft.label)'?")
                }

                Spacer()
            }
            .padding(.top, 2)
            .padding(.bottom, 10)
        }
    }

    private func loadFromDraft() {
        vm.isBootstrappingDraft = true
        defer {
            DispatchQueue.main.async { [weak vm] in
                vm?.isBootstrappingDraft = false
            }
        }
        draft.jenkinsJobs = MACPathUtils.sanitizeJobList(draft.jenkinsJobs)
        draft.prodJenkinsJobs = MACPathUtils.sanitizeJobList(draft.prodJenkinsJobs)
        let eng = draft.engine.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        var resolvedEngine = (eng.isEmpty || eng == "auto") ? "agy" : eng
        if draft.engine.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            if let firstConfigured = workspaceEngineOptions.first(where: { $0.isEnabled })?.value {
                resolvedEngine = firstConfigured
                draft.engine = firstConfigured
            }
        }
        let available = MACModelOption.options(
            forEngine: resolvedEngine,
            autodetectedAgyModels: autodetectedAgyModels
        )

        let norm = MACModelOption.normalizeFamilyAndLevel(
            rawModel: draft.model,
            rawLevel: draft.modelLevel,
            customOptions: autodetectedAgyModels
        )
        if available.contains(where: { $0.id == norm.family }) {
            vm.selectedModelFamily = norm.family
        } else {
            vm.selectedModelFamily = available.first?.id ?? MACModelOption.defaultAgyModelFamily
        }
        let supported = MACModelOption.supportedLevels(
            forModel: vm.selectedModelFamily,
            customOptions: autodetectedAgyModels
        )
        vm.selectedModelLevel = supported.contains(norm.level) ? norm.level : "high"
        syncModelFields()
        if draft.ciProvider != "none" && !draft.ciProvider.isEmpty {
            vm.lastSelectedCiProvider = draft.ciProvider
        }
        if !draft.extraDirs.isEmpty || !draft.path.isEmpty {
            let discovered = MACPathUtils.discoverGitRepos(
                at: draft.path,
                extraDirs: draft.extraDirs,
                existingRepos: draft.repos,
                stagingJobs: draft.jenkinsJobs,
                prodJobs: draft.prodJenkinsJobs
            )
            if !discovered.isEmpty || draft.repos.isEmpty {
                draft.repos = discovered
            }
        }
        pruneRepoJobsAgainstWorkspaceCiCd()
        migrateLegacyWorkspaceUrlsToReposIfNeeded()
    }

    private func repoInlineUrlField(
        label: String,
        placeholder: String,
        text: Binding<String>,
        validationLabel: String? = nil
    ) -> some View {
        HStack(alignment: .top, spacing: 6) {
            Text(label)
                .font(.system(size: 11, weight: .medium))
                .foregroundColor(.secondary)
                .lineLimit(1)
                .fixedSize(horizontal: true, vertical: false)
                .padding(.top, 4)
            VStack(alignment: .leading, spacing: 3) {
                TextField(text: text, prompt: Text(verbatim: placeholder)) {}
                    .textFieldStyle(.roundedBorder)
                    .font(.system(size: 11))
                    .controlSize(.small)
                    .frame(minWidth: 165, idealWidth: 225, maxWidth: 260)
                if let validationLabel,
                   let status = MACValidationUtils.validateUrl(text.wrappedValue, label: validationLabel) {
                    MACValidationMessage(status: status)
                }
            }
        }
    }

    private func pruneRepoJobsAgainstWorkspaceCiCd() {
        let validStaging = Set(definedStagingJobs())
        let validProd = Set(definedProdJobs())
        for idx in draft.repos.indices {
            let rawStaging = !draft.repos[idx].jenkinsJobs.isEmpty
                ? draft.repos[idx].jenkinsJobs
                : MACPathUtils.parseJobList(draft.repos[idx].jenkinsJob)
            draft.repos[idx].jenkinsJobs = MACPathUtils.sanitizeJobList(rawStaging).filter { validStaging.contains($0) }
            draft.repos[idx].jenkinsJob = draft.repos[idx].jenkinsJobs.joined(separator: ", ")

            let rawProd = !draft.repos[idx].prodJenkinsJobs.isEmpty
                ? draft.repos[idx].prodJenkinsJobs
                : MACPathUtils.parseJobList(draft.repos[idx].prodJenkinsJob)
            draft.repos[idx].prodJenkinsJobs = MACPathUtils.sanitizeJobList(rawProd).filter { validProd.contains($0) }
            draft.repos[idx].prodJenkinsJob = draft.repos[idx].prodJenkinsJobs.joined(separator: ", ")

            let hasOtherDeploy = !draft.repos[idx].githubWorkflow.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                || !draft.repos[idx].prodGithubWorkflow.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                || !draft.repos[idx].gcpTrigger.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                || !draft.repos[idx].prodGcpTrigger.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                || !draft.repos[idx].stagingCommand.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                || !draft.repos[idx].prodCommand.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            if draft.repos[idx].jenkinsJobs.isEmpty && draft.repos[idx].prodJenkinsJobs.isEmpty && !hasOtherDeploy {
                draft.repos[idx].deployEnabled = false
            }
        }
    }

    private func migrateLegacyWorkspaceUrlsToReposIfNeeded() {
        guard !draft.repos.isEmpty else { return }
        let legacyStaging = draft.liveUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        let legacyProd = draft.prodLiveUrl.trimmingCharacters(in: .whitespacesAndNewlines)

        if !legacyStaging.isEmpty && draft.repos.allSatisfy({ $0.liveUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) {
            let targetIdx = draft.repos.firstIndex(where: { !$0.jenkinsJobs.isEmpty || $0.deployEnabled }) ?? 0
            draft.repos[targetIdx].liveUrl = legacyStaging
            draft.liveUrl = ""
        }
        if !legacyProd.isEmpty && draft.repos.allSatisfy({ $0.prodLiveUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }) {
            let targetIdx = draft.repos.firstIndex(where: { !$0.prodJenkinsJobs.isEmpty || $0.deployEnabled }) ?? 0
            draft.repos[targetIdx].prodLiveUrl = legacyProd
            draft.prodLiveUrl = ""
        }
    }

    private func syncModelFields() {
        let supported = MACModelOption.supportedLevels(
            forModel: vm.selectedModelFamily,
            customOptions: autodetectedAgyModels
        )
        if !supported.contains(vm.selectedModelLevel) {
            vm.selectedModelLevel = supported.contains("high") ? "high" : (supported.last ?? "high")
        }
        let norm = MACModelOption.normalizeFamilyAndLevel(
            rawModel: vm.selectedModelFamily,
            rawLevel: vm.selectedModelLevel,
            customOptions: autodetectedAgyModels
        )
        draft.model = norm.modelId
        draft.modelLevel = norm.level
    }

    private func addStagingJobsFromInput() {
        let parsed = MACPathUtils.parseJobList(vm.stagingJobInput)
        for j in parsed where !draft.jenkinsJobs.contains(j) {
            draft.jenkinsJobs.append(j)
        }
        draft.jenkinsJobs = MACPathUtils.sanitizeJobList(draft.jenkinsJobs)
        vm.stagingJobInput = ""
        autoMatchJobsToRepos()
    }

    private func addProdJobsFromInput() {
        let parsed = MACPathUtils.parseJobList(vm.prodJobInput)
        for j in parsed where !draft.prodJenkinsJobs.contains(j) {
            draft.prodJenkinsJobs.append(j)
        }
        draft.prodJenkinsJobs = MACPathUtils.sanitizeJobList(draft.prodJenkinsJobs)
        vm.prodJobInput = ""
        autoMatchJobsToRepos()
    }

    private func commitPendingJobInputs() {
        if !vm.stagingJobInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            addStagingJobsFromInput()
        }
        if draft.environmentMode == "multi" && !vm.prodJobInput.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            addProdJobsFromInput()
        }
    }

    private func rescanRepos() {
        let cleanPath = MACPathUtils.expandPath(draft.path)
        draft.path = cleanPath
        guard !cleanPath.isEmpty || !draft.extraDirs.isEmpty else { return }
        draft.repos = MACPathUtils.discoverGitRepos(
            at: cleanPath,
            extraDirs: draft.extraDirs,
            existingRepos: draft.repos,
            stagingJobs: draft.jenkinsJobs,
            prodJobs: draft.prodJenkinsJobs
        )
        pruneRepoJobsAgainstWorkspaceCiCd()
        migrateLegacyWorkspaceUrlsToReposIfNeeded()
    }

    private func definedStagingJobs() -> [String] {
        return MACPathUtils.sanitizeJobList(draft.jenkinsJobs)
    }

    private func definedProdJobs() -> [String] {
        return MACPathUtils.sanitizeJobList(draft.prodJenkinsJobs)
    }

    private func repoHasNonJenkinsDeploy(_ repo: MACRepo) -> Bool {
        return !repo.githubWorkflow.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || !repo.prodGithubWorkflow.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || !repo.gcpTrigger.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || !repo.prodGcpTrigger.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || !repo.stagingCommand.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || !repo.prodCommand.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    private func toggleRepoStagingJob(repo: inout MACRepo, job: String) {
        if let idx = repo.jenkinsJobs.firstIndex(of: job) {
            repo.jenkinsJobs.remove(at: idx)
            if repo.jenkinsJobs.isEmpty && repo.prodJenkinsJobs.isEmpty && !repoHasNonJenkinsDeploy(repo) {
                repo.deployEnabled = false
            }
        } else {
            repo.jenkinsJobs.append(job)
            if !repo.deployEnabled {
                repo.deployEnabled = true
            }
        }
        repo.jenkinsJobs = MACPathUtils.sanitizeJobList(repo.jenkinsJobs)
        repo.jenkinsJob = repo.jenkinsJobs.joined(separator: ", ")
    }

    private func toggleRepoProdJob(repo: inout MACRepo, job: String) {
        if let idx = repo.prodJenkinsJobs.firstIndex(of: job) {
            repo.prodJenkinsJobs.remove(at: idx)
            if repo.jenkinsJobs.isEmpty && repo.prodJenkinsJobs.isEmpty && !repoHasNonJenkinsDeploy(repo) {
                repo.deployEnabled = false
            }
        } else {
            repo.prodJenkinsJobs.append(job)
            if !repo.deployEnabled {
                repo.deployEnabled = true
            }
        }
        repo.prodJenkinsJobs = MACPathUtils.sanitizeJobList(repo.prodJenkinsJobs)
        repo.prodJenkinsJob = repo.prodJenkinsJobs.joined(separator: ", ")
    }

    private func autoMatchJobsToRepos() {
        guard !draft.path.isEmpty else { return }
        if draft.repos.isEmpty {
            rescanRepos()
            return
        }
        for idx in draft.repos.indices {
            if draft.repos[idx].jenkinsJobs.isEmpty && draft.repos[idx].jenkinsJob.isEmpty,
               let matched = MACPathUtils.bestMatchingJob(forRepo: draft.repos[idx].name, workspacePath: draft.path, jobs: draft.jenkinsJobs) {
                draft.repos[idx].jenkinsJobs = [matched]
                draft.repos[idx].jenkinsJob = matched
                draft.repos[idx].deployEnabled = true
            } else if !draft.repos[idx].jenkinsJobs.isEmpty && draft.repos[idx].jenkinsJob.isEmpty {
                draft.repos[idx].jenkinsJob = draft.repos[idx].jenkinsJobs.joined(separator: ", ")
            }
            if draft.environmentMode == "multi",
               draft.repos[idx].prodJenkinsJobs.isEmpty && draft.repos[idx].prodJenkinsJob.isEmpty,
               let matchedProd = MACPathUtils.bestMatchingJob(forRepo: draft.repos[idx].name, workspacePath: draft.path, jobs: draft.prodJenkinsJobs) {
                draft.repos[idx].prodJenkinsJobs = [matchedProd]
                draft.repos[idx].prodJenkinsJob = matchedProd
            } else if !draft.repos[idx].prodJenkinsJobs.isEmpty && draft.repos[idx].prodJenkinsJob.isEmpty {
                draft.repos[idx].prodJenkinsJob = draft.repos[idx].prodJenkinsJobs.joined(separator: ", ")
            }
        }
    }

    private func chooseDirectory(initialPath: String) -> String? {
        let panel = NSOpenPanel()
        panel.level = .modalPanel
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.canCreateDirectories = false
        panel.prompt = "Select Folder"
        let expanded = MACPathUtils.expandPath(initialPath)
        if !expanded.isEmpty, FileManager.default.fileExists(atPath: expanded) {
            panel.directoryURL = URL(fileURLWithPath: expanded)
        }
        return panel.runModal() == .OK ? panel.url?.path : nil
    }

    private func isRepoCommandExpanded(for repo: MACRepo) -> Bool {
        let hasCommands = !repo.stagingCommand.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                          !repo.prodCommand.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        if !hasCommands {
            return vm.transientExpandedRepoCommands.contains(repo.id)
        }
        let remembered = UserDefaults.standard.dictionary(forKey: "MACRepoCommandsExpansionState") as? [String: Bool] ?? [:]
        if let saved = remembered[repo.id] {
            return saved
        }
        return !vm.transientExpandedRepoCommands.contains("collapsed::\(repo.id)")
    }

    private func toggleRepoCommandExpansion(for repo: MACRepo) {
        let hasCommands = !repo.stagingCommand.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                          !repo.prodCommand.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        let currentlyExpanded = isRepoCommandExpanded(for: repo)
        let nextExpanded = !currentlyExpanded

        if !hasCommands {
            if nextExpanded {
                vm.transientExpandedRepoCommands.insert(repo.id)
            } else {
                vm.transientExpandedRepoCommands.remove(repo.id)
            }
        } else {
            var remembered = UserDefaults.standard.dictionary(forKey: "MACRepoCommandsExpansionState") as? [String: Bool] ?? [:]
            remembered[repo.id] = nextExpanded
            UserDefaults.standard.set(remembered, forKey: "MACRepoCommandsExpansionState")
            if nextExpanded {
                vm.transientExpandedRepoCommands.insert(repo.id)
                vm.transientExpandedRepoCommands.remove("collapsed::\(repo.id)")
            } else {
                vm.transientExpandedRepoCommands.remove(repo.id)
                vm.transientExpandedRepoCommands.insert("collapsed::\(repo.id)")
            }
        }
    }

    private func syncRepoCommandExpansionState(for repo: MACRepo) {
        let hasCommands = !repo.stagingCommand.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
                          !repo.prodCommand.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        var remembered = UserDefaults.standard.dictionary(forKey: "MACRepoCommandsExpansionState") as? [String: Bool] ?? [:]
        if hasCommands {
            let isExpanded = isRepoCommandExpanded(for: repo)
            remembered[repo.id] = isExpanded
            UserDefaults.standard.set(remembered, forKey: "MACRepoCommandsExpansionState")
        } else {
            if remembered.removeValue(forKey: repo.id) != nil {
                UserDefaults.standard.set(remembered, forKey: "MACRepoCommandsExpansionState")
            }
        }
        onAutoSave()
    }
}

// MARK: - Tab 3: Step-by-Step Setup & Workflow Tutorial

private struct TutorialTabView: View {
    @ObservedObject var appState: MACAppState

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 14) {
                VStack(alignment: .leading, spacing: 3) {
                    Text("Quick Setup & Telegram Workspace Control Guide")
                        .font(.system(size: 15.5, weight: .bold))
                    Text("Follow these 5 steps to configure Settings, modular Workspaces, CI/CD pipelines, and Logbook monitoring for remote control from Telegram.")
                        .font(.system(size: 12.5))
                        .foregroundColor(.secondary)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                tutorialStepCard(
                    stepNumber: "1",
                    title: "Create Your Telegram Bot (@BotFather — 30 seconds)",
                    icon: "paperplane.circle.fill",
                    accent: .blue,
                    bullets: [
                        "Open @BotFather in Telegram and send /newbot to create your personal bot.",
                        "Pick a display name (e.g. My Mac Agent) and a username ending in 'bot' (e.g. my_mac_agent_bot).",
                        "Copy the HTTP API Token (123456789:ABC-DEF...), paste it into Settings → Telegram, and click 'Verify Token' (all changes auto-save).",
                        "Optional in Settings → General: enable macOS Autostart, set Agent Timeout (default 45 minutes, minimum 5 minutes, 0 = unlimited), and use Backup & Restore (Export... / Import...) for encrypted JSON config backups."
                    ],
                    actionTitle: "@BotFather",
                    actionURL: "https://t.me/BotFather",
                    secondaryTitle: "Settings",
                    secondaryIcon: "gearshape.2.fill",
                    secondaryAction: { appState.selectedTab = .general }
                )

                tutorialStepCard(
                    stepNumber: "2",
                    title: "Lock Down Allowed Telegram User IDs",
                    icon: "lock.shield.fill",
                    accent: .indigo,
                    bullets: [
                        "Open @userinfobot in Telegram and tap Start — it replies with your numeric Telegram User ID (e.g. 104928374).",
                        "Paste your numeric ID into 'Allowed Telegram User IDs' inside Settings → Telegram (comma-separate multiple IDs if needed).",
                        "Even if someone discovers your bot's @username, unauthorized User IDs are silently ignored."
                    ],
                    actionTitle: "@userinfobot",
                    actionURL: "https://t.me/userinfobot",
                    secondaryTitle: "Settings",
                    secondaryIcon: "gearshape.2.fill",
                    secondaryAction: { appState.selectedTab = .general }
                )

                tutorialStepCard(
                    stepNumber: "3",
                    title: "Configure AI Engines, CI/CD & Modular Workspaces",
                    icon: "folder.fill.badge.gearshape",
                    accent: .purple,
                    bullets: [
                        "In Settings → AI Engines & Models, configure AGY CLI, Cloud Code, Codex CLI, Direct API (DeepSeek, OpenAI, Anthropic, Qwen, or offline Custom / Local for Ollama, LM Studio & vLLM), or Aider CLI — each tab shows a live configured checkmark.",
                        "In Settings → CI/CD Deployment, connect Jenkins, GitHub, or Google Cloud credentials and verify with 1-click connection tests.",
                        "Open Workspaces (sidebar green/gray dots show live active agents in real time) and click '+' to create a Workspace.",
                        "Configure each Workspace across 5 tabs: General (Name, Paths & Delete), AI Engine & Model, CI/CD (Git-only or Single / Multi Staging → Production), Repositories (Re-Scan Git Repos, Branch, Staging/Production URLs, 'No origin' local-only commits, Deploy toggle & CLI commands), and Work History (saved attachments, modified files & in-app diff viewer)."
                    ],
                    actionTitle: nil,
                    actionURL: nil,
                    secondaryTitle: "Workspaces",
                    secondaryIcon: "folder.badge.gearshape",
                    secondaryAction: { appState.selectedTab = .workspaces }
                )

                tutorialStepCard(
                    stepNumber: "4",
                    title: "Start AI MAC & Monitor Live Telemetry in Logbook",
                    icon: "menubar.rectangle",
                    accent: .green,
                    bullets: [
                        "Click 'Start...' in the top-right header or from the 'AI MAC' menu bar icon ('Open App' opens this window in the Dock; closing ✕ returns cleanly to the menu bar).",
                        "Set a session password for the run — while active, mac.app prevents Mac sleep and automatically restores your running bot session if restarted.",
                        "Open Logbook to inspect colored category streams (Telegram, AI Agent, CI/CD, Git, MAC, Errors), filter logs, mouse-select & copy multi-row output, use smart scroll-aware 'Latest' following, and track live App / Bot / Agent in Work CPU & RAM."
                    ],
                    actionTitle: nil,
                    actionURL: nil,
                    secondaryTitle: "Logbook",
                    secondaryIcon: "terminal.fill",
                    secondaryAction: { appState.selectedTab = .liveActivity }
                )

                tutorialStepCard(
                    stepNumber: "5",
                    title: "Control Workspaces Remotely From Telegram",
                    icon: "iphone.radiowaves.left.and.right",
                    accent: .teal,
                    bullets: [
                        "Send /start to your bot in Telegram and enter your session password once (the password message is immediately auto-deleted from chat).",
                        "Select a Workspace ('Same Chat •' continues your active Desktop conversation; '🆕 New Chat' starts fresh) and adjust model or effort anytime from ⚙️ Settings.",
                        "Send prompts or attach up to 10 screenshots/files — queue follow-up tasks while agents or builds are running, or tap 🛠️ Add Fix to prioritize urgent fixes.",
                        "Review modified files, commit & push (or local commit with 'No origin' / 🌿 Custom Branch), promote Staging → Production deployments, or tap ↩️ Revert (Bad Commit)."
                    ],
                    actionTitle: nil,
                    actionURL: nil,
                    secondaryTitle: nil,
                    secondaryIcon: nil,
                    secondaryAction: nil
                )
            }
            .padding(.trailing, 8)
            .padding(.bottom, 10)
        }
    }

    private func tutorialStepCard(
        stepNumber: String,
        title: String,
        icon: String,
        accent: Color,
        bullets: [String],
        actionTitle: String?,
        actionURL: String?,
        secondaryTitle: String?,
        secondaryIcon: String?,
        secondaryAction: (() -> Void)?
    ) -> some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 10) {
                Text(stepNumber)
                    .font(.system(size: 13, weight: .black, design: .rounded))
                    .foregroundColor(.white)
                    .frame(width: 24, height: 24)
                    .background(accent)
                    .clipShape(Circle())

                Image(systemName: icon)
                    .foregroundColor(accent)
                    .font(.system(size: 15, weight: .semibold))

                Text(title)
                    .font(.system(size: 13.5, weight: .bold))

                Spacer(minLength: 8)

                if let actionTitle = actionTitle, let urlStr = actionURL, let url = URL(string: urlStr) {
                    Button {
                        NSWorkspace.shared.open(url)
                    } label: {
                        Label(actionTitle, systemImage: "link")
                    }
                    .controlSize(.small)
                    .fixedSize()
                }
                if let secondaryTitle = secondaryTitle, let secondaryAction = secondaryAction {
                    Button {
                        secondaryAction()
                    } label: {
                        HStack(spacing: 5) {
                            if let secondaryIcon = secondaryIcon {
                                Image(systemName: secondaryIcon)
                                    .font(.system(size: 11, weight: .semibold))
                            }
                            Text(secondaryTitle)
                                .font(.system(size: 12, weight: .medium))
                        }
                    }
                    .controlSize(.small)
                    .buttonStyle(.borderedProminent)
                    .fixedSize()
                }
            }

            Divider()

            VStack(alignment: .leading, spacing: 6) {
                ForEach(Array(bullets.enumerated()), id: \.offset) { _, line in
                    HStack(alignment: .top, spacing: 8) {
                        Text("•")
                            .font(.system(size: 12.5, weight: .bold))
                            .foregroundColor(accent)
                        Text(line)
                            .font(.system(size: 12.5))
                            .fixedSize(horizontal: false, vertical: true)
                    }
                }
            }
            .padding(.leading, 34)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .padding(14)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(Color.primary.opacity(0.045))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .stroke(Color.primary.opacity(0.10), lineWidth: 1)
        )
    }
}

// MARK: - Tab 4: Logbook (Real-Time Colored Telemetry, Process Loaders & Stages)

private enum MACLogCategory: String, CaseIterable, Identifiable {
    case all = "All"
    case telegram = "Telegram"
    case agent = "AI Agent"
    case cicd = "CI/CD"
    case git = "Git"
    case system = "MAC"
    case errors = "Errors"

    var id: String { rawValue }

    var icon: String {
        switch self {
        case .all: return "list.bullet"
        case .telegram: return "paperplane.fill"
        case .agent: return "cpu.fill"
        case .cicd: return "shippingbox.fill"
        case .git: return "point.3.connected.trianglepath.dotted"
        case .system: return "apple.logo"
        case .errors: return "exclamationmark.triangle.fill"
        }
    }

    var badgeColor: Color {
        switch self {
        case .all: return .accentColor
        case .telegram: return .cyan
        case .agent: return .purple
        case .cicd: return .blue
        case .git: return .mint
        case .system: return Color(red: 0.25, green: 0.29, blue: 0.36)
        case .errors: return .red
        }
    }
}

private struct MACParsedLogLine: Identifiable {
    let id: UInt64
    let rawText: String
    let source: MACLogCategory
    let badgeLabel: String
    let badgeColor: Color
    let icon: String
    let lineNumber: String
    let workspaceName: String?
    let messageText: String
    let messageColor: Color
    let isLoading: Bool

    func withWorkspaceName(_ ws: String?) -> MACParsedLogLine {
        MACParsedLogLine(
            id: id,
            rawText: rawText,
            source: source,
            badgeLabel: badgeLabel,
            badgeColor: badgeColor,
            icon: icon,
            lineNumber: lineNumber,
            workspaceName: ws,
            messageText: messageText,
            messageColor: messageColor,
            isLoading: isLoading
        )
    }
}

@MainActor
private final class LiveActivityTabVM: ObservableObject {
    @Published var selectedCategories: Set<MACLogCategory> = [.all]
    @Published var searchText: String = ""
    @Published var autoScroll: Bool = true
    @Published var scrollTrigger: Int = 0

    private(set) var lastRevision: Int = -1
    private(set) var lastWorkspacesSignature: String = ""
    private(set) var cachedParsedLines: [MACParsedLogLine] = []
    private(set) var categoryCounts: [MACLogCategory: Int] = [:]

    func updateLogsIfNeeded(appState: MACAppState) {
        let wsSignature = appState.config.workspaces.map { "\($0.id):\($0.label)" }.joined(separator: "|")
        guard appState.logRevision != lastRevision || wsSignature != lastWorkspacesSignature else { return }
        lastRevision = appState.logRevision
        lastWorkspacesSignature = wsSignature

        let canonicalWorkspaces = MACLogbookWorkspaceParser.buildCanonicalMap(from: appState.config.workspaces)
        var currentActiveWorkspace: String? = nil
        var lines: [MACParsedLogLine] = []
        lines.reserveCapacity(appState.logLines.count)
        var counts: [MACLogCategory: Int] = [:]

        let startSeq = appState.logStartSequence
        for (idx, line) in appState.logLines.enumerated() {
            let seqId = startSeq &+ UInt64(idx)
            var item = Self.parseLogLine(
                line,
                index: idx,
                sequenceId: seqId,
                canonicalWorkspaces: canonicalWorkspaces
            )
            if let explicitWs = item.workspaceName, !explicitWs.isEmpty {
                currentActiveWorkspace = explicitWs
            } else if item.source == .agent && item.workspaceName == nil {
                item = item.withWorkspaceName(currentActiveWorkspace)
            }

            if line.hasPrefix("[agent] Turn execution finished in workspace ") ||
               line.hasPrefix("[agent] Agent stopped/failed in workspace ") ||
               line.hasPrefix("[stage] Ready for Telegram requests") ||
               line.contains("⚪ Bot stopped") {
                currentActiveWorkspace = nil
            }

            lines.append(item)
            counts[item.source, default: 0] += 1
        }

        cachedParsedLines = lines
        categoryCounts = counts
    }

    func toggleCategory(_ cat: MACLogCategory) {
        if cat == .all {
            selectedCategories = [.all]
            return
        }

        if selectedCategories.contains(.all) {
            selectedCategories = [cat]
        } else {
            if selectedCategories.contains(cat) {
                selectedCategories.remove(cat)
                if selectedCategories.isEmpty {
                    selectedCategories = [.all]
                }
            } else {
                selectedCategories.insert(cat)
            }
        }
    }

    func isCategorySelected(_ cat: MACLogCategory) -> Bool {
        if cat == .all {
            return selectedCategories.contains(.all)
        }
        return selectedCategories.contains(cat)
    }

    static func parseLogLine(
        _ line: String,
        index: Int,
        sequenceId: UInt64,
        canonicalWorkspaces: [String: String] = [:]
    ) -> MACParsedLogLine {
        let lower = line.lowercased()
        let isError = line.contains("❌") || line.contains("🔴") || lower.contains("error:") || lower.contains("failed") || lower.contains("fatal") || line.contains("⛔")
        let isSuccess = line.contains("✅") || lower.contains("success") || lower.contains("restored")
        let isWarning = line.contains("⚠️") || lower.contains("conflict") || lower.contains("retrying") || lower.contains("wait")
        let isLoading = lower.contains("...") || lower.contains("in progress") || lower.contains("running") || lower.contains("polling") || lower.contains("dispatching") || lower.contains("triggering")

        // Determine category
        let category: MACLogCategory
        let badgeLabel: String
        let badgeColor: Color
        let icon: String

        if isError {
            category = .errors
            badgeLabel = "ERR"
            badgeColor = .red
            icon = "exclamationmark.triangle.fill"
        } else if line.contains("[telegram]") || lower.contains("@botfather") || line.contains("Telegram Bot") || lower.contains("long-polling") {
            category = .telegram
            badgeLabel = "TG"
            badgeColor = .cyan
            icon = "paperplane.fill"
        } else if line.contains("[agent]") || line.contains("[stage]") || line.contains("[tool]") || lower.contains("agy") || lower.contains("gemini") || lower.contains("claude") || lower.contains("deepseek") || lower.contains("model:") || lower.contains("agent runner") {
            category = .agent
            badgeLabel = line.contains("[tool]") ? "TOOL" : "AGENT"
            badgeColor = line.contains("[tool]") ? Color(red: 0.88, green: 0.38, blue: 0.95) : .purple
            icon = line.contains("[tool]") ? "wrench.and.screwdriver.fill" : "cpu.fill"
        } else if line.contains("[jenkins]") || line.contains("[github]") || line.contains("[gcp]") || line.contains("[ci]") || line.contains("Jenkins") || lower.contains("build #") || lower.contains("ci/cd") {
            category = .cicd
            badgeLabel = line.contains("[github]") ? "GH" : (line.contains("[gcp]") ? "GCP" : "JENKINS")
            badgeColor = isSuccess ? .green : (isError ? .red : .blue)
            icon = "shippingbox.fill"
        } else if line.contains("[git]") || lower.contains("commit") || lower.contains("push") || lower.contains("branch") || lower.contains("git:") {
            category = .git
            badgeLabel = "GIT"
            badgeColor = .mint
            icon = "point.3.connected.trianglepath.dotted"
        } else if line.contains("[MAC]") || lower.contains("sleep") || lower.contains("session auth") || lower.contains("login item") {
            category = .system
            badgeLabel = "MAC"
            badgeColor = isSuccess ? .green : Color(red: 0.25, green: 0.29, blue: 0.36)
            icon = "apple.logo"
        } else {
            category = .system
            badgeLabel = "LOG"
            badgeColor = Color(red: 0.22, green: 0.25, blue: 0.31)
            icon = "terminal"
        }

        // Determine message color
        let msgColor: Color
        if isError {
            msgColor = Color(red: 1.0, green: 0.45, blue: 0.45)
        } else if isSuccess {
            msgColor = Color(red: 0.4, green: 0.9, blue: 0.5)
        } else if isWarning {
            msgColor = Color(red: 1.0, green: 0.78, blue: 0.3)
        } else if category == .telegram {
            msgColor = Color(red: 0.5, green: 0.85, blue: 1.0)
        } else if category == .agent {
            msgColor = Color(red: 0.85, green: 0.72, blue: 1.0)
        } else if category == .cicd {
            msgColor = Color(red: 0.65, green: 0.82, blue: 1.0)
        } else if category == .git {
            msgColor = Color(red: 0.55, green: 0.92, blue: 0.82)
        } else if line.contains("===") || line.contains("---") {
            msgColor = Color.secondary.opacity(0.65)
        } else {
            msgColor = Color.primary.opacity(0.88)
        }

        let extracted = MACLogbookWorkspaceParser.extract(
            from: line,
            canonicalMap: canonicalWorkspaces
        )
        let wsName = extracted.workspaceName
        let cleanMsg = extracted.cleanMessage

        let displayNum = sequenceId &+ 1
        let lineNumStr = displayNum < 1000 ? String(format: "%03llu", displayNum) : "\(displayNum)"

        return MACParsedLogLine(
            id: sequenceId,
            rawText: line,
            source: category,
            badgeLabel: badgeLabel,
            badgeColor: badgeColor,
            icon: icon,
            lineNumber: lineNumStr,
            workspaceName: wsName,
            messageText: cleanMsg,
            messageColor: msgColor,
            isLoading: isLoading
        )
    }
}

private struct LiveActivityTabView: View {
    @ObservedObject var appState: MACAppState
    @StateObject private var vm = LiveActivityTabVM()
    @StateObject private var resourceMonitor = MACResourceMonitor()

    private var parsedLines: [MACParsedLogLine] {
        vm.updateLogsIfNeeded(appState: appState)
        return vm.cachedParsedLines
    }

    private var filteredLines: [MACParsedLogLine] {
        let isAll = vm.selectedCategories.contains(.all) || vm.selectedCategories.isEmpty
        return parsedLines.filter { item in
            let matchesCategory: Bool
            if isAll {
                matchesCategory = true
            } else {
                matchesCategory = vm.selectedCategories.contains(item.source)
            }

            if !matchesCategory { return false }

            if !vm.searchText.isEmpty {
                if let ws = item.workspaceName, ws.localizedCaseInsensitiveContains(vm.searchText) {
                    return true
                }
                return item.rawText.localizedCaseInsensitiveContains(vm.searchText)
            }
            return true
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            headerBar
            filterAndControlsBar
            logConsoleBox
            resourceMetricsFooterBar
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .onAppear {
            if appState.selectedTab == .liveActivity {
                let state = appState
                resourceMonitor.start { [weak state] in
                    state?.botProcessIdentifier
                }
            }
        }
        .onChange(of: appState.selectedTab) { _, newTab in
            if newTab == .liveActivity {
                let state = appState
                resourceMonitor.start { [weak state] in
                    state?.botProcessIdentifier
                }
            } else {
                resourceMonitor.stop()
            }
        }
        .onDisappear {
            resourceMonitor.stop()
        }
    }

    private var formattedBufferLimit: String {
        let formatter = NumberFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.numberStyle = .decimal
        formatter.usesGroupingSeparator = true
        formatter.groupingSeparator = ","
        return formatter.string(from: NSNumber(value: appState.maxLogLines)) ?? "\(appState.maxLogLines)"
    }

    private var formattedLogCount: String {
        let formatter = NumberFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.numberStyle = .decimal
        formatter.usesGroupingSeparator = true
        formatter.groupingSeparator = ","
        return formatter.string(from: NSNumber(value: appState.logLines.count)) ?? "\(appState.logLines.count)"
    }

    private var headerBar: some View {
        HStack(spacing: 10) {
            Image(systemName: "terminal.fill")
                .font(.system(size: 14, weight: .semibold))
                .foregroundColor(.accentColor)

            Text("Logbook")
                .font(.system(size: 14.5, weight: .bold))

            Menu {
                let currentLimit = appState.maxLogLines
                Button(currentLimit == 1000 ? "✓ 1,000 lines" : "1,000 lines") {
                    appState.maxLogLines = 1000
                    appState.trimLogsToMax()
                }
                Button(currentLimit == 3000 ? "✓ 3,000 lines (default)" : "3,000 lines (default)") {
                    appState.maxLogLines = 3000
                    appState.trimLogsToMax()
                }
                Button(currentLimit == 5000 ? "✓ 5,000 lines" : "5,000 lines") {
                    appState.maxLogLines = 5000
                    appState.trimLogsToMax()
                }
                Button(currentLimit == 10000 ? "✓ 10,000 lines" : "10,000 lines") {
                    appState.maxLogLines = 10000
                    appState.trimLogsToMax()
                }
                Button(currentLimit == 20000 ? "✓ 20,000 lines" : "20,000 lines") {
                    appState.maxLogLines = 20000
                    appState.trimLogsToMax()
                }
                Divider()
                Button(role: .destructive) {
                    appState.clearLogs()
                } label: {
                    Label(appState.logLines.isEmpty ? "Clear Buffer" : "Clear Buffer (\(formattedLogCount) lines)", systemImage: "trash")
                }
                .disabled(appState.logLines.isEmpty)
            } label: {
                HStack(spacing: 5) {
                    Text("Buffer: \(formattedLogCount) / \(formattedBufferLimit)")
                        .font(.system(size: 11, weight: .semibold, design: .monospaced))
                    if appState.logLines.count >= appState.maxLogLines && !appState.logLines.isEmpty {
                        Text("(Full)")
                            .font(.system(size: 9.5, weight: .bold, design: .monospaced))
                            .foregroundColor(.orange)
                    }
                    Image(systemName: "chevron.down")
                        .font(.system(size: 8))
                }
                .foregroundColor(.secondary)
                .padding(.horizontal, 7)
                .padding(.vertical, 3)
                .background(Color.primary.opacity(0.06))
                .cornerRadius(5)
            }
            .menuStyle(.borderlessButton)
            .menuIndicator(.hidden)
            .fixedSize()

            Spacer()

            if appState.isTaskRunning {
                HStack(spacing: 6) {
                    ProgressView()
                        .controlSize(.small)
                    Text(appState.activeStage)
                        .font(.system(size: 11.5, weight: .semibold))
                        .foregroundColor(.accentColor)
                }
                .padding(.horizontal, 8)
                .padding(.vertical, 3)
                .background(Color.accentColor.opacity(0.12))
                .cornerRadius(6)
            }
        }
    }

    private var filterAndControlsBar: some View {
        HStack(spacing: 8) {
            ScrollView(.horizontal, showsIndicators: false) {
                HStack(spacing: 6) {
                    ForEach(MACLogCategory.allCases) { cat in
                        let isSelected = vm.isCategorySelected(cat)
                        Button {
                            vm.toggleCategory(cat)
                        } label: {
                            HStack(spacing: 5) {
                                Image(systemName: cat.icon)
                                    .font(.system(size: 10.5, weight: .semibold))
                                Text(cat.rawValue)
                                    .font(.system(size: 11.5, weight: isSelected ? .bold : .medium))
                                    .lineLimit(1)
                                Text("(\(countForCategory(cat)))")
                                    .font(.system(size: 10, design: .monospaced))
                                    .opacity(0.7)
                                    .lineLimit(1)
                            }
                            .lineLimit(1)
                            .fixedSize()
                            .foregroundColor(isSelected ? .white : .primary)
                            .padding(.horizontal, 8)
                            .padding(.vertical, 4)
                            .background(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .fill(isSelected ? cat.badgeColor : Color.primary.opacity(0.05))
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: 6, style: .continuous)
                                    .stroke(isSelected ? cat.badgeColor : Color.primary.opacity(0.08), lineWidth: 1)
                            )
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                        .fixedSize()
                    }
                }
                .padding(.vertical, 1)
            }

            Spacer(minLength: 6)

            Button {
                vm.autoScroll = true
                vm.scrollTrigger &+= 1
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "arrow.down.to.line")
                        .font(.system(size: 10.5, weight: .semibold))
                    Text("Latest")
                        .font(.system(size: 11.5, weight: .medium))
                        .lineLimit(1)
                }
                .foregroundColor(!vm.autoScroll && !filteredLines.isEmpty ? .accentColor : .primary)
                .padding(.horizontal, 9)
                .frame(height: 26)
                .background(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .fill(!vm.autoScroll && !filteredLines.isEmpty ? Color.accentColor.opacity(0.14) : Color.primary.opacity(0.06))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .stroke(!vm.autoScroll && !filteredLines.isEmpty ? Color.accentColor.opacity(0.45) : Color.primary.opacity(0.12), lineWidth: 1)
                )
            }
            .buttonStyle(.plain)
            .help("Scroll to latest log and resume auto-scroll")
            .disabled(filteredLines.isEmpty)
            .fixedSize()

            Button {
                appState.clearLogs()
            } label: {
                HStack(spacing: 4) {
                    Image(systemName: "trash")
                        .font(.system(size: 10.5, weight: .semibold))
                    Text(appState.logLines.isEmpty ? "Clear" : "Clear (\(formattedLogCount))")
                        .font(.system(size: 11.5, weight: .medium))
                        .lineLimit(1)
                        .monospacedDigit()
                }
                .padding(.horizontal, 9)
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
            .buttonStyle(.plain)
            .help(appState.logLines.isEmpty ? "Clear log buffer" : "Clear \(formattedLogCount) log lines from buffer")
            .disabled(appState.logLines.isEmpty)
            .fixedSize()

            // Filter logs input placed last on the right
            MACSearchFilterField("Filter logs...", text: $vm.searchText)
                .frame(width: 175, height: 26)
                .background(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .fill(Color.primary.opacity(0.06))
                )
                .overlay(
                    RoundedRectangle(cornerRadius: 6, style: .continuous)
                        .stroke(Color.primary.opacity(0.12), lineWidth: 1)
                )
        }
    }

    private var consoleEntries: [MACLogbookConsoleEntry] {
        filteredLines.map { item in
            MACLogbookConsoleEntry(
                id: item.id,
                badgeLabel: item.badgeLabel,
                badgeColor: NSColor(item.badgeColor),
                lineNumber: item.lineNumber,
                workspaceName: item.workspaceName,
                messageText: item.messageText,
                messageColor: NSColor(item.messageColor)
            )
        }
    }

    private var emptyConsoleMessage: String {
        if appState.logLines.isEmpty {
            if appState.status.isRunningOrStarting {
                return "No logs currently."
            }
            return "Bot is currently stopped. Click 'Start...' in the MAC menu bar icon (or top-right) and enter a session password to begin streaming live Telegram, AI turns & CI/CD logs."
        }
        let catLabel = vm.selectedCategories.contains(.all)
            ? "All"
            : vm.selectedCategories.map(\.rawValue).sorted().joined(separator: ", ")
        return "No logs matching '\(catLabel)' or search filter '\(vm.searchText)'."
    }

    private var logConsoleBox: some View {
        MACLogbookConsoleView(
            entries: consoleEntries,
            emptyMessage: emptyConsoleMessage,
            autoScroll: $vm.autoScroll,
            scrollTrigger: vm.scrollTrigger
        )
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .background(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .fill(Color(red: 0.05, green: 0.07, blue: 0.12))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10, style: .continuous)
                .stroke(Color.primary.opacity(0.12), lineWidth: 1)
        )
    }

    private var resourceMetricsFooterBar: some View {
        HStack(spacing: 8) {
            // App Usage (fixed width across CPU/RAM number changes)
            metricCard(
                icon: "macwindow",
                iconColor: .blue,
                title: "App",
                cpu: resourceMonitor.appMetrics.formattedCPU,
                ram: resourceMonitor.appMetrics.formattedMemory,
                statusText: nil,
                isActive: true
            )

            // Bot Runtime Usage (fixed width across CPU/RAM number changes)
            let isBotRunning = appState.status.isRunningOrStarting
            metricCard(
                icon: "paperplane.fill",
                iconColor: .cyan,
                title: "Bot",
                cpu: isBotRunning ? resourceMonitor.botMetrics.formattedCPU : nil,
                ram: isBotRunning ? resourceMonitor.botMetrics.formattedMemory : nil,
                statusText: isBotRunning ? nil : "Stopped",
                isActive: isBotRunning
            )

            Spacer(minLength: 8)

            // Agent in Work Usage aligned right, hugging content without stretching to fill width
            agentMetricCard
        }
        .padding(.vertical, 2)
    }

    private func fixedMetricValue(_ value: String, template: String, isMuted: Bool = false) -> some View {
        ZStack(alignment: .trailing) {
            Text(template)
                .font(.system(size: 10.5, weight: isMuted ? .regular : .semibold, design: .monospaced))
                .monospacedDigit()
                .opacity(0)
                .accessibilityHidden(true)

            Text(value)
                .font(.system(size: 10.5, weight: isMuted ? .regular : .semibold, design: .monospaced))
                .monospacedDigit()
                .foregroundColor(isMuted ? .secondary.opacity(0.8) : .primary)
        }
        .lineLimit(1)
        .fixedSize(horizontal: true, vertical: false)
    }

    private func metricCard(
        icon: String,
        iconColor: Color,
        title: String,
        cpu: String?,
        ram: String?,
        statusText: String?,
        isActive: Bool
    ) -> some View {
        HStack(spacing: 6) {
            Image(systemName: icon)
                .font(.system(size: 10.5, weight: .semibold))
                .foregroundColor(iconColor)
                .frame(width: 14, height: 14)

            Text(title)
                .font(.system(size: 11, weight: .bold))
                .foregroundColor(.primary)

            if let cpu = cpu, let ram = ram {
                HStack(spacing: 4) {
                    Text("CPU")
                        .font(.system(size: 9.5, weight: .medium))
                        .foregroundColor(.secondary)
                    fixedMetricValue(cpu, template: "000.0%")

                    Text("•")
                        .font(.system(size: 9))
                        .foregroundColor(.secondary.opacity(0.6))

                    Text("RAM")
                        .font(.system(size: 9.5, weight: .medium))
                        .foregroundColor(.secondary)
                    fixedMetricValue(ram, template: "0000.0 MB")
                }
            } else if let status = statusText {
                Text(status)
                    .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                    .foregroundColor(.secondary)
            }
        }
        .lineLimit(1)
        .padding(.horizontal, 9)
        .frame(height: 26)
        .fixedSize(horizontal: true, vertical: false)
        .background(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .fill(Color.primary.opacity(isActive ? 0.05 : 0.025))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .stroke(isActive ? iconColor.opacity(0.2) : Color.primary.opacity(0.06), lineWidth: 1)
        )
    }

    private var agentMetricCard: some View {
        let isRunning = appState.isTaskRunning
        let agentCPU = resourceMonitor.activeAgentProcessCount > 0 ? resourceMonitor.agentMetrics.formattedCPU : "0.0%"
        let agentRAM = resourceMonitor.activeAgentProcessCount > 0 ? resourceMonitor.agentMetrics.formattedMemory : "0.0 MB"
        let trimmedStage = appState.activeStage.trimmingCharacters(in: .whitespacesAndNewlines)
        let cappedStage = trimmedStage.count > 28 ? String(trimmedStage.prefix(27)) + "…" : trimmedStage

        return HStack(spacing: 6) {
            Image(systemName: "brain.head.profile")
                .font(.system(size: 10.5, weight: .semibold))
                .foregroundColor(isRunning ? .orange : .secondary)
                .frame(width: 14, height: 14)

            Text("Agent in Work")
                .font(.system(size: 11, weight: .bold))
                .foregroundColor(.primary)

            if isRunning {
                HStack(spacing: 4) {
                    ProgressView()
                        .controlSize(.mini)
                        .frame(width: 12, height: 12)

                    if !cappedStage.isEmpty && cappedStage != "Idle" {
                        Text(cappedStage)
                            .font(.system(size: 10.5, weight: .semibold))
                            .foregroundColor(.orange)
                            .lineLimit(1)
                    }

                    Text("•")
                        .font(.system(size: 9))
                        .foregroundColor(.secondary.opacity(0.6))

                    Text("CPU")
                        .font(.system(size: 9.5, weight: .medium))
                        .foregroundColor(.secondary)
                    fixedMetricValue(agentCPU, template: "000.0%")

                    Text("•")
                        .font(.system(size: 9))
                        .foregroundColor(.secondary.opacity(0.6))

                    Text("RAM")
                        .font(.system(size: 9.5, weight: .medium))
                        .foregroundColor(.secondary)
                    fixedMetricValue(agentRAM, template: "0000.0 MB")

                    if resourceMonitor.activeAgentProcessCount > 1 {
                        ZStack(alignment: .trailing) {
                            Text("(00 procs)")
                                .font(.system(size: 9.5, design: .monospaced))
                                .monospacedDigit()
                                .opacity(0)
                                .accessibilityHidden(true)

                            Text("(\(resourceMonitor.activeAgentProcessCount) procs)")
                                .font(.system(size: 9.5, design: .monospaced))
                                .monospacedDigit()
                                .foregroundColor(.secondary)
                        }
                        .fixedSize(horizontal: true, vertical: false)
                    }
                }
            } else {
                HStack(spacing: 4) {
                    Circle()
                        .fill(Color.secondary.opacity(0.5))
                        .frame(width: 6, height: 6)
                    Text("Idle")
                        .font(.system(size: 10.5, weight: .medium))
                        .foregroundColor(.secondary)
                    Text("•")
                        .font(.system(size: 9))
                        .foregroundColor(.secondary.opacity(0.6))
                    Text("CPU")
                        .font(.system(size: 9.5, weight: .medium))
                        .foregroundColor(.secondary)
                    fixedMetricValue("0.0%", template: "000.0%", isMuted: true)
                    Text("•")
                        .font(.system(size: 9))
                        .foregroundColor(.secondary.opacity(0.6))
                    Text("RAM")
                        .font(.system(size: 9.5, weight: .medium))
                        .foregroundColor(.secondary)
                    fixedMetricValue("0.0 MB", template: "0000.0 MB", isMuted: true)
                }
            }
        }
        .lineLimit(1)
        .padding(.horizontal, 9)
        .frame(height: 26)
        .fixedSize(horizontal: true, vertical: false)
        .background(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .fill(Color.primary.opacity(isRunning ? 0.08 : 0.025))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 6, style: .continuous)
                .stroke(isRunning ? Color.orange.opacity(0.3) : Color.primary.opacity(0.06), lineWidth: 1)
        )
    }

    private func countForCategory(_ cat: MACLogCategory) -> Int {
        if cat == .all { return appState.logLines.count }
        vm.updateLogsIfNeeded(appState: appState)
        return vm.categoryCounts[cat] ?? 0
    }
}
