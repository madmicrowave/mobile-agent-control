import Foundation
import Combine
import IOKit

public enum MACBotAutoStartStore {
    public static let fileName = "bot-autostart.enc"

    private static func machineKey() -> String {
        let service = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching("IOPlatformExpertDevice"))
        if service != 0 {
            defer { IOObjectRelease(service) }
            if let uuidCF = IORegistryEntryCreateCFProperty(service, "IOPlatformUUID" as CFString, kCFAllocatorDefault, 0)?.takeRetainedValue() as? String,
               !uuidCF.isEmpty {
                return "com.domonk.mac.autostart::\(uuidCF)"
            }
        }
        return "com.domonk.mac.autostart::\(FileManager.default.homeDirectoryForCurrentUser.path)"
    }

    public static func fileURL(dataDir: URL) -> URL {
        dataDir.appendingPathComponent(fileName)
    }

    public static func savePassword(_ password: String, dataDir: URL) {
        let cleaned = password.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleaned.isEmpty else { return }
        let fm = FileManager.default
        try? fm.createDirectory(at: dataDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let payload: [String: Any] = [
            "enabled": true,
            "sessionPassword": cleaned,
            "updatedAt": ISO8601DateFormatter().string(from: Date())
        ]
        guard let raw = try? JSONSerialization.data(withJSONObject: payload),
              let encrypted = try? MACConfigCrypto.encrypt(data: raw, password: machineKey()) else {
            return
        }
        let url = fileURL(dataDir: dataDir)
        try? encrypted.write(to: url, options: .atomic)
        try? fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
    }

    public static func loadPassword(dataDir: URL) -> String? {
        let url = fileURL(dataDir: dataDir)
        guard let encrypted = try? Data(contentsOf: url),
              let decrypted = try? MACConfigCrypto.decrypt(data: encrypted, password: machineKey()),
              let json = (try? JSONSerialization.jsonObject(with: decrypted)) as? [String: Any],
              (json["enabled"] as? Bool ?? true) == true,
              let pw = (json["sessionPassword"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !pw.isEmpty else {
            return nil
        }
        return pw
    }

    public static func clear(dataDir: URL) {
        let url = fileURL(dataDir: dataDir)
        if FileManager.default.fileExists(atPath: url.path) {
            try? FileManager.default.removeItem(at: url)
        }
    }
}

public struct MACAppRelaunchState: Codable, Equatable {
    public var relaunchAt: String
    public var wasWindowVisible: Bool
    public var selectedTab: String
    public var selectedWorkspaceId: String?
    public var shouldStartBot: Bool
    public var preserveUnlockedSessions: Bool

    public init(
        relaunchAt: String = ISO8601DateFormatter().string(from: Date()),
        wasWindowVisible: Bool,
        selectedTab: String,
        selectedWorkspaceId: String?,
        shouldStartBot: Bool,
        preserveUnlockedSessions: Bool
    ) {
        self.relaunchAt = relaunchAt
        self.wasWindowVisible = wasWindowVisible
        self.selectedTab = selectedTab
        self.selectedWorkspaceId = selectedWorkspaceId
        self.shouldStartBot = shouldStartBot
        self.preserveUnlockedSessions = preserveUnlockedSessions
    }
}

public enum MACAppRelaunchManager {
    public static let stateFileName = "app-relaunch-state.json"

    public static func stateFileURL(dataDir: URL) -> URL {
        dataDir.appendingPathComponent(stateFileName)
    }

    @discardableResult
    public static func savePendingRelaunchState(_ state: MACAppRelaunchState, dataDir: URL) -> Bool {
        let fm = FileManager.default
        try? fm.createDirectory(at: dataDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let url = stateFileURL(dataDir: dataDir)
        guard let encoded = try? JSONEncoder().encode(state) else {
            return false
        }
        do {
            try encoded.write(to: url, options: .atomic)
            try? fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
            return true
        } catch {
            return false
        }
    }

    public static func consumePendingRelaunchState(dataDir: URL) -> MACAppRelaunchState? {
        let url = stateFileURL(dataDir: dataDir)
        guard FileManager.default.fileExists(atPath: url.path) else {
            return nil
        }
        defer {
            try? FileManager.default.removeItem(at: url)
        }
        guard let raw = try? Data(contentsOf: url),
              let state = try? JSONDecoder().decode(MACAppRelaunchState.self, from: raw) else {
            return nil
        }
        return state
    }

    public static func resolveAppBundleOrExecutableURL(
        bundleURL: URL = Bundle.main.bundleURL,
        executableURL: URL? = Bundle.main.executableURL
    ) -> URL {
        if bundleURL.pathExtension.lowercased() == "app" {
            return bundleURL
        }
        if let execURL = executableURL {
            var current = execURL.deletingLastPathComponent()
            for _ in 0..<4 {
                if current.pathExtension.lowercased() == "app" {
                    return current
                }
                let parent = current.deletingLastPathComponent()
                if parent.path == current.path { break }
                current = parent
            }
            return execURL
        }
        return bundleURL
    }

    @discardableResult
    public static func spawnDetachedRelauncher(waitingForPid pid: pid_t, targetURL: URL) throws -> Process {
        let script = """
        (
          pid="$1"
          target="$2"
          i=0
          while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 60 ]; do
            /bin/sleep 0.1
            i=$((i + 1))
          done
          if [ -d "$target" ]; then
            /usr/bin/open "$target"
          elif [ -x "$target" ]; then
            "$target" >/dev/null 2>&1 &
          fi
        ) >/dev/null 2>&1 &
        """
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/bin/sh")
        proc.arguments = ["-c", script, "--", "\(pid)", targetURL.path]
        proc.standardInput = FileHandle.nullDevice
        proc.standardOutput = FileHandle.nullDevice
        proc.standardError = FileHandle.nullDevice
        try proc.run()
        proc.waitUntilExit()
        return proc
    }
}

/// Enforces a single live AI MAC desktop controller instance per data directory using an
/// atomic OS-level non-blocking advisory lock (`flock`). Stops concurrent LaunchAgent +
/// macOS Resume / Finder / `open` dual launches before they create duplicate menu bar
/// icons or fight over `bot.mjs`.
public final class MACSingleInstanceGuard {
    public static let lockFileName = "mac-app.lock"

    public let lockFileURL: URL
    private var lockFd: Int32 = -1
    private let stateLock = NSLock()

    public init(dataDir: URL) {
        self.lockFileURL = dataDir.appendingPathComponent(Self.lockFileName)
    }

    deinit {
        release()
    }

    public var isLocked: Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return lockFd >= 0
    }

    @discardableResult
    public func acquire(retryTimeout: TimeInterval = 0) -> Bool {
        stateLock.lock()
        if lockFd >= 0 {
            stateLock.unlock()
            return true
        }
        stateLock.unlock()

        let fm = FileManager.default
        let dir = lockFileURL.deletingLastPathComponent()
        try? fm.createDirectory(at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])

        let deadline = Date().addingTimeInterval(max(0, retryTimeout))
        while true {
            let fd = Darwin.open(lockFileURL.path, O_CREAT | O_RDWR | O_EXLOCK | O_NONBLOCK, 0o600)
            if fd >= 0 {
                stateLock.lock()
                lockFd = fd
                let pidText = "\(getpid())\n"
                if let pidData = pidText.data(using: .utf8) {
                    _ = Darwin.ftruncate(fd, 0)
                    _ = Darwin.lseek(fd, 0, SEEK_SET)
                    pidData.withUnsafeBytes { ptr in
                        if let base = ptr.baseAddress {
                            _ = Darwin.write(fd, base, ptr.count)
                        }
                    }
                }
                stateLock.unlock()
                return true
            }

            let openErr = Darwin.errno
            if (openErr != EWOULDBLOCK && openErr != EAGAIN) || Date() >= deadline {
                return false
            }
            Thread.sleep(forTimeInterval: 0.05)
        }
    }

    public func release() {
        stateLock.lock()
        defer { stateLock.unlock() }
        guard lockFd >= 0 else { return }
        Darwin.close(lockFd)
        lockFd = -1
    }
}

public enum MACBotRunStatus: Equatable {
    case stopped
    case starting
    case running(botUsername: String?)
    case error(String)

    public var isRunningOrStarting: Bool {
        switch self {
        case .starting, .running:
            return true
        case .stopped, .error:
            return false
        }
    }

    public var statusMenuTitle: String {
        switch self {
        case .stopped:
            return "⚪ AI MAC — Stopped"
        case .starting:
            return "🟡 AI MAC — Starting..."
        case .running(let username):
            if let u = username, !u.isEmpty {
                return "🟢 AI MAC — Running (@\(u)) · Awake"
            }
            return "🟢 AI MAC — Running · Awake"
        case .error(let msg):
            let short = msg.count > 44 ? String(msg.prefix(44)) + "…" : msg
            return "🔴 AI MAC — Error: \(short)"
        }
    }
}

public enum MACSectionNoticeSeverity: Equatable {
    case info
    case success
    case warning
    case error
}

public struct MACSectionNotice: Equatable {
    public let message: String
    public let severity: MACSectionNoticeSeverity

    public init(message: String, severity: MACSectionNoticeSeverity = .info) {
        self.message = message
        self.severity = severity
    }
}

public enum MACSettingsTab: String, CaseIterable, Identifiable {
    case general = "Settings"
    case workspaces = "Workspaces"
    case tutorial = "Tutorial"
    case liveActivity = "Logbook"

    public var id: String { rawValue }
}

@MainActor
public final class MACAppState: ObservableObject {
    @Published public var config: MACConfig
    @Published public var status: MACBotRunStatus = .stopped {
        didSet { onStateChanged?() }
    }
    @Published public var isSleepPrevented: Bool = false {
        didSet { onStateChanged?() }
    }
    @Published public var launchAtLogin: Bool = false {
        didSet { onStateChanged?() }
    }
    @Published public var selectedTab: MACSettingsTab = .general
    @Published public var selectedWorkspaceId: String?
    @Published public var autodetectedAgyModels: [MACModelOption] = []
    @Published public var logLines: [String] = []
    @Published public var logRevision: Int = 0
    @Published public var logStartSequence: UInt64 = 0
    @Published public var appUpdateState: MACAppUpdateState = .idle
    public var onCheckForUpdatesRequested: (@MainActor () -> Void)?

    public static let defaultMaxLogLines: Int = 3000
    public static let maxLogLinesStorageKey = "MAC_maxLogLines"

    @Published public var maxLogLines: Int = {
        let stored = UserDefaults.standard.integer(forKey: "MAC_maxLogLines")
        return stored > 0 ? stored : 3000
    }() {
        didSet {
            UserDefaults.standard.set(maxLogLines, forKey: Self.maxLogLinesStorageKey)
            if trimLogsToMax() {
                logRevision &+= 1
            }
            onStateChanged?()
        }
    }
    @Published public var statusBannerMessage: String?
    @Published public var globalBannerSeverity: MACSectionNoticeSeverity = .error
    @Published public var generalSectionNotice: MACSectionNotice?
    @Published public var activeStage: String = "Idle"
    @Published public var activeStageDetail: String = "Ready for Telegram requests"
    @Published public var isTaskRunning: Bool = false
    @Published public var activeWorkspaceName: String?
    @Published public var activeModelName: String?

    public let configStore: MACConfigFileStore
    public let runtimeRootURL: URL
    public let botScriptURL: URL
    public let sleepPreventer: SleepPreventer
    public let launchAtLoginManager: LaunchAtLoginManager

    public var onStateChanged: (() -> Void)?
    public var onRequestOpenSettings: ((MACSettingsTab) -> Void)?
    public var onRemoteRestartAppRequested: (() -> Void)?
    public var onRemoteUpdateAppRequested: ((String?) -> Void)?

    public var botProcessIdentifier: pid_t? {
        botProcess?.isRunning == true ? botProcess?.processIdentifier : nil
    }

    private var botProcess: Process?
    private var stdoutPipe: Pipe?
    private var stderrPipe: Pipe?
    private var currentProcessToken = UUID()
    private var activeSessionPassword: String?
    private var autoRestartBotEnabled: Bool = false
    private var hasFatalConfigStartupError: Bool = false
    private var consecutiveCrashCount: Int = 0
    private var pendingWatchdogWorkItem: DispatchWorkItem?
    public var watchdogBaseDelaySeconds: TimeInterval = 2.0

    public var hasSavedAutoStartSession: Bool {
        MACBotAutoStartStore.loadPassword(dataDir: configStore.dataDir) != nil
    }

    public init(
        dataDir: URL? = nil,
        runtimeRootURL: URL? = nil,
        sleepPreventer: SleepPreventer = SleepPreventer(),
        launchAtLoginManager: LaunchAtLoginManager = LaunchAtLoginManager()
    ) {
        ProcessInfo.processInfo.disableAutomaticTermination("AI MAC Menu Bar Controller")
        let resolved = Self.resolveRuntimeAndDataDirs(explicitDataDir: dataDir, explicitRuntimeRoot: runtimeRootURL)
        self.runtimeRootURL = resolved.runtimeRoot
        self.botScriptURL = resolved.botScript
        self.configStore = MACConfigFileStore(dataDir: resolved.dataDir)
        self.sleepPreventer = sleepPreventer
        self.launchAtLoginManager = launchAtLoginManager

        let loaded = self.configStore.load()
        self.config = loaded
        self.autodetectedAgyModels = loaded.agyModels
        self.selectedWorkspaceId = loaded.workspaces.first?.id

        self.launchAtLoginManager.ensureDefaultEnabledOnFirstLaunch()
        self.launchAtLogin = self.launchAtLoginManager.isEnabled
    }

    nonisolated public static func resolveRuntimeAndDataDirs(
        explicitDataDir: URL? = nil,
        explicitRuntimeRoot: URL? = nil
    ) -> (runtimeRoot: URL, botScript: URL, dataDir: URL) {
        let env = ProcessInfo.processInfo.environment
        let fm = FileManager.default

        var resolvedRuntime: URL? = explicitRuntimeRoot
        if resolvedRuntime == nil, let envRoot = env["MAC_RUNTIME_ROOT"], !envRoot.isEmpty {
            resolvedRuntime = URL(fileURLWithPath: envRoot, isDirectory: true)
        }

        // 1) Check if MAC.app sits directly inside the repo directory (<repo>/MAC.app)
        if resolvedRuntime == nil {
            let bundleParent = Bundle.main.bundleURL.deletingLastPathComponent()
            if fm.fileExists(atPath: bundleParent.appendingPathComponent("src/bot.mjs").path) {
                resolvedRuntime = bundleParent
            }
        }

        // 2) Check embedded runtime inside MAC.app/Contents/Resources/runtime/src/bot.mjs
        let embeddedRuntime = Bundle.main.resourceURL?.appendingPathComponent("runtime", isDirectory: true)
        let infoPlistProjectRoot = (Bundle.main.object(forInfoDictionaryKey: "MACDefaultProjectRoot") as? String)
            .map { URL(fileURLWithPath: $0, isDirectory: true) }

        if resolvedRuntime == nil {
            if let proj = infoPlistProjectRoot,
               fm.fileExists(atPath: proj.appendingPathComponent("src/bot.mjs").path) {
                resolvedRuntime = proj
            } else if let emb = embeddedRuntime,
                      fm.fileExists(atPath: emb.appendingPathComponent("src/bot.mjs").path) {
                resolvedRuntime = emb
            }
        }

        let finalRuntime = resolvedRuntime ?? URL(fileURLWithPath: fm.currentDirectoryPath, isDirectory: true)
        let finalBotScript = finalRuntime.appendingPathComponent("src/bot.mjs")

        var resolvedData: URL? = explicitDataDir
        if resolvedData == nil, let envData = env["MAC_DATA_DIR"], !envData.isEmpty {
            resolvedData = URL(fileURLWithPath: envData, isDirectory: true)
        }
        if resolvedData == nil {
            let bundleParentData = Bundle.main.bundleURL.deletingLastPathComponent().appendingPathComponent("data", isDirectory: true)
            if fm.fileExists(atPath: bundleParentData.appendingPathComponent("config.json").path) {
                resolvedData = bundleParentData
            } else if let proj = infoPlistProjectRoot,
                      fm.fileExists(atPath: proj.appendingPathComponent("data/config.json").path) {
                resolvedData = proj.appendingPathComponent("data", isDirectory: true)
            } else {
                resolvedData = fm.homeDirectoryForCurrentUser
                    .appendingPathComponent("Library/Application Support/MAC/data", isDirectory: true)
            }
        }

        return (finalRuntime, finalBotScript, resolvedData!)
    }

    public static func resolveNodeExecutable() -> String? {
        let env = ProcessInfo.processInfo.environment
        let fm = FileManager.default
        if let custom = env["MAC_NODE_BIN"], fm.isExecutableFile(atPath: custom) {
            return custom
        }

        var candidates = [
            "/opt/homebrew/bin/node",
            "/usr/local/bin/node",
            "/opt/local/bin/node",
            "/usr/bin/node"
        ]

        // Check ~/.nvm/versions/node/*/bin/node
        let nvmDir = fm.homeDirectoryForCurrentUser.appendingPathComponent(".nvm/versions/node")
        if let versions = try? fm.contentsOfDirectory(atPath: nvmDir.path).sorted().reversed() {
            for v in versions {
                candidates.insert(nvmDir.appendingPathComponent("\(v)/bin/node").path, at: 0)
            }
        }

        for path in candidates where fm.isExecutableFile(atPath: path) {
            return path
        }
        return nil
    }

    public func reloadConfigFromDisk() {
        let fresh = configStore.load()
        self.config = fresh
        if !fresh.agyModels.isEmpty {
            self.autodetectedAgyModels = fresh.agyModels
        }
        if let sel = selectedWorkspaceId, !fresh.workspaces.contains(where: { $0.id == sel }) {
            selectedWorkspaceId = fresh.workspaces.first?.id
        } else if selectedWorkspaceId == nil {
            selectedWorkspaceId = fresh.workspaces.first?.id
        }
    }

    @discardableResult
    public func saveConfigToDisk(
        _ updated: MACConfig? = nil,
        banner: String? = nil,
        allowRemovingSuspendedUsers: Bool = false
    ) -> Bool {
        if let updated = updated {
            self.config = updated
        }
        // Always preserve background suspensions written to disk by the bot runner unless explicitly unblocking
        let onDisk = configStore.load()
        if !onDisk.suspendedUsers.isEmpty {
            var merged = self.config.suspendedUsers
            let isUnblock = allowRemovingSuspendedUsers
                || banner?.contains("Unblocked") == true
                || banner?.contains("Unbanned") == true
            for u in onDisk.suspendedUsers {
                if !merged.contains(where: { $0.userId == u.userId }) && !isUnblock {
                    merged.append(u)
                }
            }
            self.config.suspendedUsers = merged
        }
        do {
            try configStore.save(self.config)
            return true
        } catch {
            setGlobalAlert("Failed to save configuration to disk: \(error.localizedDescription)", severity: .error)
            return false
        }
    }

    public func setGlobalAlert(_ message: String, severity: MACSectionNoticeSeverity = .error) {
        let trimmed = message.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        self.globalBannerSeverity = severity
        self.statusBannerMessage = trimmed
    }

    public func clearGlobalAlert() {
        self.statusBannerMessage = nil
    }

    public func autodetectAgyModels() async -> [MACModelOption] {
        let agyBin = config.agyBin.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "agy" : config.agyBin
        let discovered: [MACModelOption] = await Task.detached(priority: .userInitiated) {
            let proc = Process()
            let pipe = Pipe()
            proc.executableURL = URL(fileURLWithPath: "/usr/bin/env")
            proc.arguments = [agyBin, "models"]
            proc.standardOutput = pipe
            proc.standardError = Pipe()

            var env = ProcessInfo.processInfo.environment
            let extraPaths = [
                FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".local/bin").path,
                FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".gemini/bin").path,
                "/opt/homebrew/bin",
                "/usr/local/bin"
            ]
            let currentPath = env["PATH"] ?? "/usr/bin:/bin"
            env["PATH"] = (extraPaths + [currentPath]).joined(separator: ":")
            proc.environment = env

            do {
                try proc.run()
                proc.waitUntilExit()
                let data = pipe.fileHandleForReading.readDataToEndOfFile()
                guard let text = String(data: data, encoding: .utf8) else { return [] }
                return MACModelOption.parseAgyModelsOutput(text)
            } catch {
                return []
            }
        }.value

        if !discovered.isEmpty {
            self.autodetectedAgyModels = discovered
            if self.config.agyModels != discovered {
                self.config.agyModels = discovered
                saveConfigToDisk()
                appendLog("[MAC] 🔄 Updated config list with \(discovered.count) AGY models & effort tiers.")
            }
        }
        return discovered
    }

    public func toggleLaunchAtLogin(_ enabled: Bool) {
        do {
            try launchAtLoginManager.setEnabled(enabled)
            launchAtLogin = launchAtLoginManager.isEnabled
            if enabled && launchAtLoginManager.requiresSystemApproval {
                generalSectionNotice = MACSectionNotice(
                    message: "Allow mac.app under System Settings → General → Login Items to enable automatic launch.",
                    severity: .info
                )
            } else {
                generalSectionNotice = MACSectionNotice(
                    message: enabled
                        ? "mac.app will start automatically when you log in to macOS."
                        : "Disabled automatic launch at login.",
                    severity: enabled ? .success : .info
                )
            }
        } catch {
            generalSectionNotice = MACSectionNotice(
                message: "Could not update Login Item: \(error.localizedDescription)",
                severity: .error
            )
            launchAtLogin = launchAtLoginManager.isEnabled
        }
    }

    @discardableResult
    public func autoStartIfPreviouslyRunning(
        preserveUnlockedSessions: Bool = true,
        customLogMessage: String? = nil
    ) -> Bool {
        guard !status.isRunningOrStarting else { return true }
        guard let restoredPassword = MACBotAutoStartStore.loadPassword(dataDir: configStore.dataDir) else {
            return false
        }
        reloadConfigFromDisk()
        guard !config.telegramBotToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return false
        }
        appendLog(customLogMessage ?? "[MAC] 🔄 Auto-starting Telegram Bot from previous active session...")
        startBot(sessionPassword: restoredPassword, preserveUnlockedSessions: preserveUnlockedSessions)
        return status.isRunningOrStarting
    }

    public func startBot(
        sessionPassword: String,
        preserveUnlockedSessions: Bool = false,
        isWatchdogRestart: Bool = false
    ) {
        pendingWatchdogWorkItem?.cancel()
        pendingWatchdogWorkItem = nil

        let cleanPassword = sessionPassword.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanPassword.isEmpty else {
            status = .error("Session password cannot be empty.")
            return
        }

        reloadConfigFromDisk()
        if config.telegramBotToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            status = .error("Telegram Bot Token is not configured.")
            setGlobalAlert("Fatal startup error: Telegram Bot Token is not configured.", severity: .error)
            appendLog("[MAC] ⚠️ Set your Telegram Bot Token in General → Telegram before starting.")
            onRequestOpenSettings?(.general)
            return
        }

        guard let nodeBin = Self.resolveNodeExecutable() else {
            status = .error("Node.js 20+ not found on this Mac.")
            setGlobalAlert("Fatal application error: Node.js 20+ binary not found on this Mac.", severity: .error)
            appendLog("[MAC] ❌ Node.js binary not found (/opt/homebrew/bin/node or /usr/local/bin/node).")
            return
        }

        guard FileManager.default.fileExists(atPath: botScriptURL.path) else {
            status = .error("Bot runtime script missing.")
            setGlobalAlert("Fatal application error: Bot runtime script is missing (\(botScriptURL.lastPathComponent)).", severity: .error)
            appendLog("[MAC] ❌ Missing runtime script at \(botScriptURL.path)")
            return
        }

        if !isWatchdogRestart {
            clearGlobalAlert()
        }

        activeSessionPassword = cleanPassword
        autoRestartBotEnabled = true
        hasFatalConfigStartupError = false
        if !isWatchdogRestart {
            consecutiveCrashCount = 0
        }
        MACBotAutoStartStore.savePassword(cleanPassword, dataDir: configStore.dataDir)

        terminateRunningProcessSync()
        stopExternalOrphanBotProcesses()

        let token = UUID()
        currentProcessToken = token
        status = .starting
        appendLog("[MAC] 🚀 Starting Telegram Bot controller (Mac sleep prevention active)...")

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: nodeBin)
        var args = [botScriptURL.path, "--data-dir", configStore.dataDir.path]
        if preserveUnlockedSessions {
            args.append("--preserve-sessions")
        }
        proc.arguments = args
        proc.currentDirectoryURL = runtimeRootURL

        var childEnv = ProcessInfo.processInfo.environment
        let homePath = FileManager.default.homeDirectoryForCurrentUser.path
        let extraPaths = [
            "\(homePath)/.local/bin",
            "\(homePath)/.gemini/bin",
            (nodeBin as NSString).deletingLastPathComponent,
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/usr/bin",
            "/bin",
            "/usr/sbin",
            "/sbin"
        ]
        let existingPath = childEnv["PATH"] ?? ""
        let mergedPath = (extraPaths + existingPath.split(separator: ":").map(String.init))
            .reduce(into: [String]()) { acc, item in
                if !item.isEmpty && !acc.contains(item) { acc.append(item) }
            }
            .joined(separator: ":")

        childEnv["HOME"] = homePath
        childEnv["PATH"] = mergedPath
        childEnv["MAC_DATA_DIR"] = configStore.dataDir.path
        childEnv["MAC_MANAGED_BY_APP"] = "1"
        childEnv["GIT_TERMINAL_PROMPT"] = "0"
        if childEnv["SSH_AUTH_SOCK"] == nil, let sock = Self.queryLaunchctlEnv("SSH_AUTH_SOCK") {
            childEnv["SSH_AUTH_SOCK"] = sock
        }
        proc.environment = childEnv

        let inPipe = Pipe()
        let outPipe = Pipe()
        let errPipe = Pipe()
        proc.standardInput = inPipe
        proc.standardOutput = outPipe
        proc.standardError = errPipe

        outPipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            guard !data.isEmpty, let str = String(data: data, encoding: .utf8) else { return }
            Task { @MainActor [weak self] in
                self?.handleBotOutput(str, token: token)
            }
        }

        errPipe.fileHandleForReading.readabilityHandler = { [weak self] handle in
            let data = handle.availableData
            guard !data.isEmpty, let str = String(data: data, encoding: .utf8) else { return }
            Task { @MainActor [weak self] in
                self?.handleBotOutput(str, token: token)
            }
        }

        proc.terminationHandler = { [weak self] finishedProc in
            Task { @MainActor [weak self] in
                guard let self = self, self.currentProcessToken == token else { return }
                self.cleanupPipes()
                self.botProcess = nil
                self.sleepPreventer.release()
                self.isSleepPrevented = false
                let code = finishedProc.terminationStatus
                if case .stopped = self.status {
                    return
                }
                if self.autoRestartBotEnabled,
                   !self.hasFatalConfigStartupError,
                   code != 2,
                   let pw = self.activeSessionPassword,
                   !pw.isEmpty {
                    self.consecutiveCrashCount += 1
                    let base = max(0.05, self.watchdogBaseDelaySeconds)
                    let delay = min(15.0, base * Double(max(1, self.consecutiveCrashCount)))
                    self.status = .starting
                    let delayLabel = delay < 1.0 ? String(format: "%.2fs", delay) : "\(Int(delay.rounded()))s"
                    self.appendLog("[MAC] ⚠️ Bot process exited (code \(code)) — auto-restarting in \(delayLabel)...")
                    let work = DispatchWorkItem { [weak self] in
                        guard let self = self, self.autoRestartBotEnabled else { return }
                        self.startBot(sessionPassword: pw, preserveUnlockedSessions: true, isWatchdogRestart: true)
                    }
                    self.pendingWatchdogWorkItem = work
                    DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
                    return
                }
                if code == 0 || code == 15 || code == 2 {
                    self.status = .stopped
                    self.appendLog("[MAC] ⚪ Bot stopped.")
                } else {
                    self.status = .error("Exited with code \(code)")
                    self.setGlobalAlert("Fatal bot process crash (exited unexpectedly with code \(code)).", severity: .error)
                    self.appendLog("[MAC] ❌ Bot exited unexpectedly (code \(code)).")
                }
            }
        }

        do {
            try proc.run()
            self.botProcess = proc
            self.stdoutPipe = outPipe
            self.stderrPipe = errPipe

            if let pwData = "\(cleanPassword)\n".data(using: .utf8) {
                try? inPipe.fileHandleForWriting.write(contentsOf: pwData)
            }
            try? inPipe.fileHandleForWriting.close()

            if config.preventSleepWhileRunning {
                self.isSleepPrevented = self.sleepPreventer.acquire(forPid: proc.processIdentifier)
            } else {
                self.sleepPreventer.release()
                self.isSleepPrevented = false
            }
        } catch {
            cleanupPipes()
            sleepPreventer.release()
            isSleepPrevented = false
            status = .error(error.localizedDescription)
            setGlobalAlert("Fatal application error starting bot: \(error.localizedDescription)", severity: .error)
            appendLog("[MAC] ❌ Failed to start bot: \(error.localizedDescription)")
        }
    }

    public func applySleepPreventionPolicy() {
        if config.preventSleepWhileRunning,
           case .running = status,
           let pid = botProcess?.processIdentifier
        {
            if !isSleepPrevented {
                isSleepPrevented = sleepPreventer.acquire(forPid: pid)
            }
        } else {
            sleepPreventer.release()
            isSleepPrevented = false
        }
    }

    public func restartBot(sessionPassword: String) {
        appendLog("[MAC] 🔄 Restarting bot with new session password...")
        stopBot(silent: true, preserveAutoStart: false)
        startBot(sessionPassword: sessionPassword)
    }

    public func stopBotForAppTermination() {
        stopBot(silent: true, preserveAutoStart: true)
    }

    public func stopBot(silent: Bool = false, preserveAutoStart: Bool = false) {
        pendingWatchdogWorkItem?.cancel()
        pendingWatchdogWorkItem = nil
        autoRestartBotEnabled = false
        if !preserveAutoStart {
            activeSessionPassword = nil
            consecutiveCrashCount = 0
            MACBotAutoStartStore.clear(dataDir: configStore.dataDir)
        }
        currentProcessToken = UUID()
        terminateRunningProcessSync()
        stopExternalOrphanBotProcesses()
        sleepPreventer.release()
        isSleepPrevented = false
        status = .stopped
        isTaskRunning = false
        activeStage = "Stopped"
        activeStageDetail = "Bot stopped"
        if !silent {
            appendLog("[MAC] ⏹ Bot stopped. Mac sleep allowed again.")
        }
    }

    private func terminateRunningProcessSync() {
        cleanupPipes()
        guard let proc = botProcess else { return }
        botProcess = nil
        if proc.isRunning {
            proc.terminate()
            let deadline = Date().addingTimeInterval(0.8)
            while proc.isRunning && Date() < deadline {
                RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.05))
            }
            if proc.isRunning {
                kill(proc.processIdentifier, SIGKILL)
            }
        }
    }

    private func stopExternalOrphanBotProcesses() {
        // Check pidFile in dataDir first; verify the PID actually belongs to a node/bot.mjs
        // process so a stale pre-reboot PID recycled by macOS is never terminated by mistake.
        let pidFile = configStore.dataDir.appendingPathComponent("bot.pid")
        if let raw = try? Data(contentsOf: pidFile),
           let obj = (try? JSONSerialization.jsonObject(with: raw)) as? [String: Any],
           let oldPid = obj["pid"] as? Int32,
           oldPid > 0,
           oldPid != getpid(),
           Self.isBotProcessIdentifier(oldPid) {
            kill(oldPid, SIGTERM)
            let deadline = Date().addingTimeInterval(0.6)
            while Date() < deadline && kill(oldPid, 0) == 0 {
                RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.05))
            }
        }
    }

    public static func isBotProcessIdentifier(_ pid: Int32) -> Bool {
        guard pid > 0, kill(pid, 0) == 0 else { return false }
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/bin/ps")
        proc.arguments = ["-p", "\(pid)", "-o", "command="]
        let out = Pipe()
        proc.standardOutput = out
        proc.standardError = FileHandle.nullDevice
        do {
            try proc.run()
            let deadline = Date().addingTimeInterval(1.5)
            while proc.isRunning && Date() < deadline {
                Thread.sleep(forTimeInterval: 0.02)
            }
            if proc.isRunning {
                proc.terminate()
                return false
            }
            let data = out.fileHandleForReading.readDataToEndOfFile()
            let cmd = String(data: data, encoding: .utf8) ?? ""
            return cmd.contains("bot.mjs")
        } catch {
            return false
        }
    }

    private func cleanupPipes() {
        stdoutPipe?.fileHandleForReading.readabilityHandler = nil
        stderrPipe?.fileHandleForReading.readabilityHandler = nil
        stdoutPipe = nil
        stderrPipe = nil
    }

    private func handleBotOutput(_ chunk: String, token: UUID) {
        guard token == currentProcessToken else { return }
        let lines = chunk.components(separatedBy: .newlines)
        var batch: [String] = []
        batch.reserveCapacity(lines.count)

        for rawLine in lines {
            let trimmed = rawLine.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty { continue }
            if processRemoteControlLine(trimmed) { continue }
            // Strip raw password stars prompt noise
            if trimmed.contains("Enter session password for this bot run:") { continue }
            batch.append(rawLine)
            updateStageFromLogLine(rawLine)

            if let range = rawLine.range(of: #"Telegram Bot\s*:\s*@([A-Za-z0-9_]+)"#, options: .regularExpression) {
                let sub = String(rawLine[range])
                let username = sub.components(separatedBy: "@").last?.trimmingCharacters(in: .whitespaces)
                consecutiveCrashCount = 0
                hasFatalConfigStartupError = false
                if statusBannerMessage?.hasPrefix("Fatal startup error:") == true {
                    clearGlobalAlert()
                }
                status = .running(botUsername: username)
            } else if rawLine.contains("Long-polling active") {
                consecutiveCrashCount = 0
                hasFatalConfigStartupError = false
                if statusBannerMessage?.hasPrefix("Fatal startup error:") == true {
                    clearGlobalAlert()
                }
                if case .running = status {
                    // keep username
                } else {
                    status = .running(botUsername: nil)
                }
            } else if trimmed.hasPrefix("[bot] Fatal startup error:") || trimmed.hasPrefix("Fatal startup error:") {
                if case .running = status {
                    // Already running; ignore accidental diffs, echoes, or source code printouts
                } else {
                    let marker = trimmed.hasPrefix("[bot] Fatal startup error:") ? "[bot] Fatal startup error:" : "Fatal startup error:"
                    let reason = trimmed.components(separatedBy: marker).last?.trimmingCharacters(in: .whitespaces) ?? "Startup failed"
                    let lowerReason = reason.lowercased()
                    if lowerReason.contains("unauthorized") ||
                        lowerReason.contains("401") ||
                        lowerReason.contains("invalid telegram bot token") ||
                        lowerReason.contains("not configured") ||
                        lowerReason.contains("session password") {
                        hasFatalConfigStartupError = true
                    }
                    let cleanReason = reason.isEmpty ? "Startup failed" : reason
                    status = .error(cleanReason)
                    setGlobalAlert("Fatal startup error: \(cleanReason)", severity: .error)
                }
            } else if let globalNotice = Self.detectGlobalWorkImpactingNotice(from: trimmed) {
                setGlobalAlert(globalNotice.message, severity: globalNotice.severity)
            }
        }

        if !batch.isEmpty {
            appendLogs(batch)
        }
    }

    @discardableResult
    public func processRemoteControlLine(_ trimmedLine: String) -> Bool {
        let prefix = "__MAC_CONTROL__:"
        guard trimmedLine.hasPrefix(prefix) else { return false }
        let jsonPart = String(trimmedLine.dropFirst(prefix.count))
        guard let data = jsonPart.data(using: .utf8),
              let dict = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let action = dict["action"] as? String
        else { return false }

        let chatId = dict["chatId"] as? String
        switch action {
        case "restart_app":
            appendLog("[MAC] 🔄 Restart requested from Telegram.")
            onRemoteRestartAppRequested?()
            return true
        case "update_app":
            appendLog("[MAC] ⬆️ Update check requested from Telegram.")
            onRemoteUpdateAppRequested?(chatId)
            return true
        default:
            return false
        }
    }

    /// Detects global notifications impacting work across the app (model quota / rate limits exhausted,
    /// global CLI/API authentication expiration, or explicit `[bot] ⚠️ Global Notice:` alerts) while ignoring
    /// ordinary tool command/code output lines.
    public static func detectGlobalWorkImpactingNotice(from trimmedLine: String) -> MACSectionNotice? {
        if let range = trimmedLine.range(of: #"Global Notice:\s*(.+)$"#, options: .regularExpression) {
            let extracted = String(trimmedLine[range])
                .replacingOccurrences(of: #"^Global Notice:\s*"#, with: "", options: .regularExpression)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !extracted.isEmpty {
                return MACSectionNotice(message: extracted, severity: .warning)
            }
        }

        let isFailureLogLine = trimmedLine.contains("Agent stopped/failed")
            || trimmedLine.hasPrefix("[error]")
            || trimmedLine.hasPrefix("[bot]")
            || trimmedLine.contains("AGY_ERROR:")
        guard isFailureLogLine else { return nil }

        let lower = trimmedLine.lowercased()
        let isQuotaExhausted = lower.contains("resource_exhausted")
            || lower.contains("quota exceeded")
            || lower.contains("quota exhausted")
            || lower.contains("limits exhausted")
            || lower.contains("rate limit exceeded")
            || lower.contains("insufficient_quota")
            || lower.contains("credit balance is too low")
            || lower.contains("daily limit")
            || lower.contains("usage limit")
        if isQuotaExhausted {
            return MACSectionNotice(
                message: "Model limits exhausted — AI quota or rate limit reached. Switch model/engine or wait for reset.",
                severity: .warning
            )
        }

        let isAuthExpired = lower.contains("unauthenticated")
            || lower.contains("you are not logged in")
            || lower.contains("invalid api key")
            || lower.contains("authentication failed")
        if isAuthExpired {
            return MACSectionNotice(
                message: "AI authentication failed — verify CLI login or API key in Settings → AI Engines & Models.",
                severity: .error
            )
        }

        return nil
    }

    public func appendLog(_ line: String) {
        logLines.append(line)
        trimLogsToMax()
        logRevision &+= 1
    }

    public func appendLogs(_ newLines: [String]) {
        guard !newLines.isEmpty else { return }
        logLines.append(contentsOf: newLines)
        trimLogsToMax()
        logRevision &+= 1
    }

    @discardableResult
    public func trimLogsToMax() -> Bool {
        if logLines.count > maxLogLines {
            let excess = logLines.count - maxLogLines
            logStartSequence &+= UInt64(excess)
            logLines.removeFirst(excess)
            return true
        }
        return false
    }

    public func clearLogs() {
        logLines.removeAll()
        logStartSequence = 0
        logRevision &+= 1
    }

    public func processLogChunkForTesting(_ chunk: String) {
        handleBotOutput(chunk, token: currentProcessToken)
    }

    private func updateStageFromLogLine(_ line: String) {
        if line.hasPrefix("[stage] ") {
            let stageText = String(line.dropFirst(8)).trimmingCharacters(in: .whitespacesAndNewlines)
            activeStage = stageText
            isTaskRunning = !(stageText.contains("Ready for Telegram requests") || stageText.contains("Succeeded") || stageText.contains("Failed"))
        } else if line.hasPrefix("[agent] ") && (line.contains("Executing ") || line.contains("Starting ") || line.contains("Running ")) {
            activeStage = "AI Agent Executing"
            isTaskRunning = true
            activeStageDetail = line.replacingOccurrences(of: #".*\[agent\]\s*"#, with: "", options: .regularExpression)
        } else if line.contains("[agent]") && line.contains("Tool execution:") {
            activeStage = "Executing AI Tools"
            isTaskRunning = true
            activeStageDetail = line.replacingOccurrences(of: #".*Tool execution:\s*"#, with: "", options: .regularExpression)
        } else if line.contains("[agent]") && (line.contains("completed") || line.contains("finished")) {
            activeStage = "Agent Turn Complete"
            isTaskRunning = false
            activeStageDetail = "Turn changes applied"
        } else if line.contains("[git]") && (line.contains("Staging") || line.contains("Created commit")) {
            activeStage = "Git Commit"
            isTaskRunning = true
            activeStageDetail = line.replacingOccurrences(of: #".*\[git\]\s*"#, with: "", options: .regularExpression)
        } else if line.contains("[git]") && line.contains("Pushing") {
            activeStage = "Git Push"
            isTaskRunning = true
            activeStageDetail = "Pushing changes to remote branch"
        } else if line.contains("[jenkins]") && (line.contains("Build triggered") || line.contains("in progress")) {
            activeStage = "Jenkins CI Deploying"
            isTaskRunning = true
            activeStageDetail = line.replacingOccurrences(of: #".*\[jenkins\]\s*"#, with: "", options: .regularExpression)
        } else if line.contains("[jenkins]") && (line.contains("SUCCESSFUL") || line.contains("SUCCESS")) {
            activeStage = "CI/CD Build Succeeded"
            isTaskRunning = false
            activeStageDetail = "Deployment complete"
        } else if line.contains("[jenkins]") && (line.contains("FAILED") || line.contains("FAILURE")) {
            activeStage = "CI/CD Build Failed"
            isTaskRunning = false
            activeStageDetail = "Build failed"
        } else if line.contains("Long-polling active") || line.contains("Telegram connection restored") {
            activeStage = "Ready & Polling Telegram"
            isTaskRunning = false
            activeStageDetail = "Listening for remote commands"
        } else if line.contains("[telegram] 📩 Received") {
            activeStage = "Processing Telegram Request"
            isTaskRunning = true
            activeStageDetail = line.replacingOccurrences(of: #".*\[telegram\]\s*"#, with: "", options: .regularExpression)
        } else if line.contains("[workspace] 📁 Workspace selected:") {
            let ws = line.replacingOccurrences(of: #".*Workspace selected:\s*"#, with: "", options: .regularExpression)
            activeWorkspaceName = ws
        }
    }

    private static func queryLaunchctlEnv(_ name: String) -> String? {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        proc.arguments = ["getenv", name]
        let out = Pipe()
        proc.standardOutput = out
        proc.standardError = FileHandle.nullDevice
        do {
            try proc.run()
            let deadline = Date().addingTimeInterval(2.0)
            while proc.isRunning && Date() < deadline {
                Thread.sleep(forTimeInterval: 0.02)
            }
            if proc.isRunning {
                proc.terminate()
                return nil
            }
            let data = out.fileHandleForReading.readDataToEndOfFile()
            let val = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return val.isEmpty ? nil : val
        } catch {
            return nil
        }
    }
}

