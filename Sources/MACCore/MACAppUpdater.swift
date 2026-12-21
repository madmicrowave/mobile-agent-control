import AppKit
import Foundation
import SwiftUI

public struct MACGitHubReleaseInfo: Equatable {
    public let version: String
    public let tagName: String
    public let downloadURL: URL
    public let releaseURL: URL?
    public let notes: String

    public init(
        version: String,
        tagName: String,
        downloadURL: URL,
        releaseURL: URL? = nil,
        notes: String = ""
    ) {
        self.version = version
        self.tagName = tagName
        self.downloadURL = downloadURL
        self.releaseURL = releaseURL
        self.notes = notes
    }
}

public enum MACAppUpdateState: Equatable {
    case idle
    case checking
    case upToDate(version: String, checkedAt: Date, fromCache: Bool)
    case downloading(version: String, progress: Double)
    case installing(version: String)
    case error(String)
}

@MainActor
public final class MACAppUpdater: NSObject, ObservableObject {
    public static let latestReleaseAPIURL = URL(
        string: "https://api.github.com/repos/madmicrowave/mobile-agent-control/releases/latest"
    )!
    public static let checkIntervalSeconds: TimeInterval = 3600
    public static let defaultManualPreCheckDelaySeconds: TimeInterval = 3.0
    public static let lastCheckDefaultsKey = "MACLastUpdateCheckTimestamp"
    public static let manualBurstWindowSeconds: TimeInterval = 60
    public static let manualMaxClicksPerMinute: Int = 4
    public static let manualBlockDurationSeconds: TimeInterval = 3600
    public static let manualClickTimestampsKey = "MACManualUpdateClickTimestamps"
    public static let manualBlockedUntilKey = "MACManualUpdateBlockedUntilTimestamp"
    public static let lastKnownVersionKey = "MACLastKnownAppVersion"

    @Published public private(set) var state: MACAppUpdateState = .idle {
        didSet { onStateChanged?(state) }
    }
    @Published public private(set) var lastCheckedAt: Date?

    public let currentVersion: String
    private let userDefaults: UserDefaults
    private let session: URLSession
    private let releaseAPIURL: URL
    private let nowProvider: () -> Date
    private let bundleURLProvider: () -> URL
    private let isHeadlessTestMode: Bool
    private let manualPreCheckDelaySeconds: TimeInterval

    public var onShowUpdateWindow: (() -> Void)?
    public var onBeforeRelaunchTerminate: (() -> Void)?
    public var onStateChanged: ((MACAppUpdateState) -> Void)?

    private var activeTask: Task<Void, Never>?

    public init(
        currentVersion: String = (Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String) ?? "3.3.0",
        userDefaults: UserDefaults = .standard,
        session: URLSession = .shared,
        releaseAPIURL: URL = MACAppUpdater.latestReleaseAPIURL,
        nowProvider: @escaping () -> Date = Date.init,
        bundleURLProvider: @escaping () -> URL = { Bundle.main.bundleURL },
        isHeadlessTestMode: Bool = ProcessInfo.processInfo.environment["MAC_HEADLESS_TEST"] == "1",
        manualPreCheckDelaySeconds: TimeInterval = 3.0
    ) {
        self.currentVersion = Self.normalizeVersion(currentVersion)
        self.userDefaults = userDefaults
        self.session = session
        self.releaseAPIURL = releaseAPIURL
        self.nowProvider = nowProvider
        self.bundleURLProvider = bundleURLProvider
        self.isHeadlessTestMode = isHeadlessTestMode
        self.manualPreCheckDelaySeconds = max(0, manualPreCheckDelaySeconds)

        let savedTs = userDefaults.double(forKey: Self.lastCheckDefaultsKey)
        if savedTs > 0 {
            self.lastCheckedAt = Date(timeIntervalSince1970: savedTs)
        } else {
            self.lastCheckedAt = nil
        }
        super.init()

        let previousVersion = userDefaults.string(forKey: Self.lastKnownVersionKey)
        if previousVersion != self.currentVersion {
            resetManualCheckThrottle()
            self.lastCheckedAt = nil
            userDefaults.removeObject(forKey: Self.lastCheckDefaultsKey)
            userDefaults.set(self.currentVersion, forKey: Self.lastKnownVersionKey)
        }
    }

    // MARK: - Version & Release Parsing

    public static func normalizeVersion(_ raw: String) -> String {
        var cleaned = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if cleaned.lowercased().hasPrefix("v") {
            cleaned.removeFirst()
        }
        if let dashIdx = cleaned.firstIndex(of: "-") {
            cleaned = String(cleaned[..<dashIdx])
        }
        return cleaned.isEmpty ? "0.0.0" : cleaned
    }

    public static func compareVersions(_ lhs: String, _ rhs: String) -> ComparisonResult {
        let leftParts = normalizeVersion(lhs).split(separator: ".").map { Int($0) ?? 0 }
        let rightParts = normalizeVersion(rhs).split(separator: ".").map { Int($0) ?? 0 }
        let count = max(leftParts.count, rightParts.count)
        for idx in 0..<count {
            let l = idx < leftParts.count ? leftParts[idx] : 0
            let r = idx < rightParts.count ? rightParts[idx] : 0
            if l < r { return .orderedAscending }
            if l > r { return .orderedDescending }
        }
        return .orderedSame
    }

    public static func parseLatestRelease(from data: Data) -> MACGitHubReleaseInfo? {
        guard
            let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            let tagName = json["tag_name"] as? String
        else {
            return nil
        }
        let version = normalizeVersion(tagName)
        let htmlURL = (json["html_url"] as? String).flatMap { URL(string: $0) }
        let notes = (json["body"] as? String) ?? ""
        let assets = (json["assets"] as? [[String: Any]]) ?? []

        let preferredAsset =
            assets.first(where: {
                let name = ($0["name"] as? String ?? "").lowercased()
                return name == "mac-macos.zip"
            }) ??
            assets.first(where: {
                let name = ($0["name"] as? String ?? "").lowercased()
                return name.hasSuffix(".zip")
            })

        guard
            let assetURLStr = preferredAsset?["browser_download_url"] as? String,
            let downloadURL = URL(string: assetURLStr)
        else {
            return nil
        }

        return MACGitHubReleaseInfo(
            version: version,
            tagName: tagName,
            downloadURL: downloadURL,
            releaseURL: htmlURL,
            notes: notes
        )
    }

    // MARK: - Throttle & Check Entrypoints

    public func shouldPerformAutomaticCheck(now: Date? = nil) -> Bool {
        let currentNow = now ?? nowProvider()
        guard let last = lastCheckedAt else { return true }
        return currentNow.timeIntervalSince(last) >= Self.checkIntervalSeconds
    }

    private func recordCheckTime(_ date: Date) {
        lastCheckedAt = date
        userDefaults.set(date.timeIntervalSince1970, forKey: Self.lastCheckDefaultsKey)
    }

    public func checkForUpdatesOnLaunchIfNeeded(autoUpdateEnabled: Bool) {
        guard autoUpdateEnabled else { return }
        if isHeadlessTestMode { return }
        let now = nowProvider()
        if !shouldPerformAutomaticCheck(now: now), let last = lastCheckedAt {
            state = .upToDate(version: currentVersion, checkedAt: last, fromCache: true)
            return
        }
        startUpdateCheck(isBackgroundLaunch: true, force: false)
    }

    public func resetManualCheckThrottle() {
        userDefaults.removeObject(forKey: Self.manualClickTimestampsKey)
        userDefaults.removeObject(forKey: Self.manualBlockedUntilKey)
    }

    public func recordManualCheckAttempt(now: Date? = nil) -> Bool {
        let currentNow = now ?? nowProvider()
        let nowTs = currentNow.timeIntervalSince1970

        let blockedUntil = userDefaults.double(forKey: Self.manualBlockedUntilKey)
        if blockedUntil > nowTs {
            return false
        }

        let cutoff = nowTs - Self.manualBurstWindowSeconds
        let saved = (userDefaults.array(forKey: Self.manualClickTimestampsKey) as? [Double]) ?? []
        var recent = saved.filter { $0 >= cutoff && $0 <= nowTs }

        if recent.count >= Self.manualMaxClicksPerMinute {
            userDefaults.set(nowTs + Self.manualBlockDurationSeconds, forKey: Self.manualBlockedUntilKey)
            userDefaults.set([Double](), forKey: Self.manualClickTimestampsKey)
            return false
        }

        recent.append(nowTs)
        userDefaults.set(recent, forKey: Self.manualClickTimestampsKey)
        return true
    }

    public func checkForUpdatesFromMenu(force: Bool = false) {
        performManualCheck(openWindow: true, force: force)
    }

    /// Runs an inline update check (used inside Settings -> General) without opening the modal
    /// update window unless a newer version is found and needs to be downloaded/installed.
    public func checkForUpdatesInline() {
        performManualCheck(openWindow: false, force: true)
    }

    private func performManualCheck(openWindow: Bool, force: Bool) {
        if openWindow {
            onShowUpdateWindow?()
        }
        if case .downloading = state { return }
        if case .installing = state { return }
        if case .checking = state { return }

        let now = nowProvider()
        let allowedByThrottle = recordManualCheckAttempt(now: now)
        let blockedOrCached = !allowedByThrottle || (!force && !shouldPerformAutomaticCheck(now: now))
        if blockedOrCached {
            let cachedTime = lastCheckedAt ?? now
            if manualPreCheckDelaySeconds > 0 {
                startCachedManualCheck(cachedTime: cachedTime)
            } else {
                state = .upToDate(version: currentVersion, checkedAt: cachedTime, fromCache: true)
            }
            return
        }
        startUpdateCheck(isBackgroundLaunch: false, force: force)
    }

    private func sleepManualPreCheckDelayIfNeeded() async throws {
        guard manualPreCheckDelaySeconds > 0 else { return }
        let nanos = UInt64(manualPreCheckDelaySeconds * 1_000_000_000)
        try await Task.sleep(nanoseconds: nanos)
    }

    private func startCachedManualCheck(cachedTime: Date) {
        activeTask?.cancel()
        state = .checking
        activeTask = Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                try await self.sleepManualPreCheckDelayIfNeeded()
                self.state = .upToDate(
                    version: self.currentVersion,
                    checkedAt: cachedTime,
                    fromCache: true
                )
            } catch is CancellationError {
                // Ignore cancelled task
            } catch {
                self.state = .upToDate(
                    version: self.currentVersion,
                    checkedAt: cachedTime,
                    fromCache: true
                )
            }
        }
    }

    private func startUpdateCheck(isBackgroundLaunch: Bool, force: Bool) {
        activeTask?.cancel()
        if !isBackgroundLaunch {
            state = .checking
        }

        activeTask = Task { @MainActor [weak self] in
            guard let self else { return }
            do {
                if !isBackgroundLaunch {
                    try await self.sleepManualPreCheckDelayIfNeeded()
                }
                let now = self.nowProvider()
                let release = try await self.fetchLatestRelease()
                self.recordCheckTime(now)

                if let release,
                   Self.compareVersions(release.version, self.currentVersion) == .orderedDescending
                {
                    self.resetManualCheckThrottle()
                    self.onShowUpdateWindow?()
                    try await self.downloadAndInstall(release: release)
                } else {
                    self.state = .upToDate(
                        version: self.currentVersion,
                        checkedAt: now,
                        fromCache: false
                    )
                }
            } catch is CancellationError {
                // Ignore cancelled task
            } catch {
                if isBackgroundLaunch && !force {
                    self.state = .idle
                } else {
                    self.state = .error(error.localizedDescription)
                }
            }
        }
    }

    private func fetchLatestRelease() async throws -> MACGitHubReleaseInfo? {
        var req = URLRequest(url: releaseAPIURL)
        req.timeoutInterval = 15
        req.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
        req.setValue("AI-MAC-Updater/\(currentVersion)", forHTTPHeaderField: "User-Agent")

        let (data, response) = try await session.data(for: req)
        if let http = response as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
            throw NSError(
                domain: "MACAppUpdater",
                code: http.statusCode,
                userInfo: [NSLocalizedDescriptionKey: "GitHub update check failed (HTTP \(http.statusCode))."]
            )
        }
        return Self.parseLatestRelease(from: data)
    }

    private func downloadAndInstall(release: MACGitHubReleaseInfo) async throws {
        state = .downloading(version: release.version, progress: 0.0)

        let fm = FileManager.default
        let stageDir = fm.temporaryDirectory.appendingPathComponent("mac-update-\(UUID().uuidString)")
        try fm.createDirectory(at: stageDir, withIntermediateDirectories: true)
        let zipURL = stageDir.appendingPathComponent("mac-macOS.zip")

        let delegate = DownloadProgressDelegate { [weak self] progress in
            Task { @MainActor in
                self?.state = .downloading(version: release.version, progress: progress)
            }
        }
        let dlSession = URLSession(configuration: .default, delegate: delegate, delegateQueue: nil)
        defer { dlSession.invalidateAndCancel() }

        var req = URLRequest(url: release.downloadURL)
        req.timeoutInterval = 180
        req.setValue("AI-MAC-Updater/\(currentVersion)", forHTTPHeaderField: "User-Agent")

        let (tempFileURL, response) = try await dlSession.download(for: req)
        if let http = response as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
            throw NSError(
                domain: "MACAppUpdater",
                code: http.statusCode,
                userInfo: [NSLocalizedDescriptionKey: "Failed to download update (HTTP \(http.statusCode))."]
            )
        }
        try? fm.removeItem(at: zipURL)
        try fm.moveItem(at: tempFileURL, to: zipURL)

        state = .installing(version: release.version)

        let extractDir = stageDir.appendingPathComponent("extracted")
        try fm.createDirectory(at: extractDir, withIntermediateDirectories: true)

        let dittoProc = Process()
        dittoProc.executableURL = URL(fileURLWithPath: "/usr/bin/ditto")
        dittoProc.arguments = ["-xk", zipURL.path, extractDir.path]
        try dittoProc.run()
        dittoProc.waitUntilExit()
        guard dittoProc.terminationStatus == 0 else {
            throw NSError(
                domain: "MACAppUpdater",
                code: Int(dittoProc.terminationStatus),
                userInfo: [NSLocalizedDescriptionKey: "Failed to extract mac-macOS.zip."]
            )
        }

        let newAppURL = extractDir.appendingPathComponent("mac.app")
        let newExecutable = newAppURL.appendingPathComponent("Contents/MacOS/MAC")
        guard fm.fileExists(atPath: newExecutable.path) else {
            throw NSError(
                domain: "MACAppUpdater",
                code: 2,
                userInfo: [NSLocalizedDescriptionKey: "Downloaded archive does not contain a valid mac.app bundle."]
            )
        }

        let xattrProc = Process()
        xattrProc.executableURL = URL(fileURLWithPath: "/usr/bin/xattr")
        xattrProc.arguments = ["-cr", newAppURL.path]
        try? xattrProc.run()
        xattrProc.waitUntilExit()

        let targetAppURL = bundleURLProvider()
        guard targetAppURL.pathExtension.lowercased() == "app" else {
            throw NSError(
                domain: "MACAppUpdater",
                code: 3,
                userInfo: [NSLocalizedDescriptionKey: "Cannot auto-replace non-.app bundle at \(targetAppURL.path)."]
            )
        }

        try scheduleReplaceAndRelaunch(
            newAppURL: newAppURL,
            targetAppURL: targetAppURL,
            stageDir: stageDir
        )

        onBeforeRelaunchTerminate?()
        NSApp.terminate(nil)
    }

    private func scheduleReplaceAndRelaunch(
        newAppURL: URL,
        targetAppURL: URL,
        stageDir: URL
    ) throws {
        let pid = ProcessInfo.processInfo.processIdentifier
        let scriptURL = stageDir.appendingPathComponent("apply_update.sh")
        let backupPath = targetAppURL.path + ".bak"
        let escapedTarget = shellQuote(targetAppURL.path)
        let escapedNew = shellQuote(newAppURL.path)
        let escapedBackup = shellQuote(backupPath)
        let escapedStage = shellQuote(stageDir.path)

        let script = """
        #!/bin/zsh
        set -e
        PID=\(pid)
        for i in {1..50}; do
          if ! kill -0 "$PID" 2>/dev/null; then
            break
          fi
          sleep 0.1
        done
        rm -rf \(escapedBackup)
        if [ -d \(escapedTarget) ]; then
          mv \(escapedTarget) \(escapedBackup)
        fi
        if mv \(escapedNew) \(escapedTarget); then
          rm -rf \(escapedBackup)
        else
          if [ -d \(escapedBackup) ]; then
            mv \(escapedBackup) \(escapedTarget)
          fi
          exit 1
        fi
        rm -rf \(escapedStage)
        /usr/bin/open \(escapedTarget)
        """
        try script.write(to: scriptURL, atomically: true, encoding: .utf8)

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/bin/zsh")
        proc.arguments = [scriptURL.path]
        proc.standardInput = FileHandle.nullDevice
        proc.standardOutput = FileHandle.nullDevice
        proc.standardError = FileHandle.nullDevice
        try proc.run()
    }

    private func shellQuote(_ value: String) -> String {
        "'" + value.replacingOccurrences(of: "'", with: "'\"'\"'") + "'"
    }
}

private final class DownloadProgressDelegate: NSObject, URLSessionDownloadDelegate {
    private let onProgress: (Double) -> Void

    init(onProgress: @escaping (Double) -> Void) {
        self.onProgress = onProgress
    }

    func urlSession(
        _ session: URLSession,
        downloadTask: URLSessionDownloadTask,
        didWriteData bytesWritten: Int64,
        totalBytesWritten: Int64,
        totalBytesExpectedToWrite: Int64
    ) {
        guard totalBytesExpectedToWrite > 0 else { return }
        let ratio = min(1.0, max(0.0, Double(totalBytesWritten) / Double(totalBytesExpectedToWrite)))
        onProgress(ratio)
    }

    func urlSession(
        _ session: URLSession,
        downloadTask: URLSessionDownloadTask,
        didFinishDownloadingTo location: URL
    ) {
        onProgress(1.0)
    }
}

public struct MACUpdateView: View {
    @ObservedObject public var updater: MACAppUpdater
    public let appIcon: NSImage?
    public let onForceCheck: () -> Void
    public let onClose: () -> Void

    public init(
        updater: MACAppUpdater,
        appIcon: NSImage?,
        onForceCheck: @escaping () -> Void,
        onClose: @escaping () -> Void
    ) {
        self.updater = updater
        self.appIcon = appIcon
        self.onForceCheck = onForceCheck
        self.onClose = onClose
    }

    public var body: some View {
        VStack(spacing: 14) {
            if let appIcon {
                Image(nsImage: appIcon)
                    .resizable()
                    .interpolation(.high)
                    .frame(width: 72, height: 72)
                    .cornerRadius(16)
            } else {
                Image(systemName: "arrow.down.circle.fill")
                    .font(.system(size: 46, weight: .bold))
                    .foregroundColor(.accentColor)
            }

            VStack(spacing: 4) {
                Text("AI MAC — Mobile Agent Control")
                    .font(.system(size: 16, weight: .bold))
                Text("Version \(updater.currentVersion)")
                    .font(.system(size: 12, weight: .medium, design: .monospaced))
                    .foregroundColor(.secondary)
            }

            Divider()

            statusBody
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .center)

            Divider()

            HStack {
                Spacer()
                footerButtons
                Spacer()
            }
        }
        .padding(22)
        .frame(width: 420, height: 350)
    }

    @ViewBuilder
    private var statusBody: some View {
        switch updater.state {
        case .idle, .checking:
            VStack(spacing: 10) {
                ProgressView()
                    .controlSize(.regular)
                Text("Checking for updates…")
                    .font(.system(size: 13, weight: .medium))
            }

        case let .upToDate(version, checkedAt, _):
            VStack(spacing: 10) {
                Image(systemName: "checkmark.seal.fill")
                    .font(.system(size: 30))
                    .foregroundColor(.green)
                Text("You are up to date (v\(version)).")
                    .font(.system(size: 13.5, weight: .semibold))
                Text(
                    "No update available · Last checked " +
                        Self.formatCheckedTime(checkedAt)
                )
                .font(.system(size: 11.5))
                .foregroundColor(.secondary)

                Button {
                    onForceCheck()
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "arrow.triangle.2.circlepath")
                            .font(.system(size: 11.5, weight: .semibold))
                        Text("Check for Update")
                    }
                    .font(.system(size: 12, weight: .medium))
                }
                .buttonStyle(.bordered)
                .controlSize(.regular)
                .focusEffectDisabled()
                .padding(.top, 2)
            }

        case let .downloading(version, progress):
            VStack(spacing: 10) {
                Text("Downloading AI MAC v\(version)…")
                    .font(.system(size: 13, weight: .semibold))
                ProgressView(value: progress, total: 1.0)
                    .progressViewStyle(.linear)
                    .frame(maxWidth: 340)
                Text("\(Int(progress * 100))%")
                    .font(.system(size: 11.5, design: .monospaced))
                    .foregroundColor(.secondary)
            }

        case let .installing(version):
            VStack(spacing: 10) {
                ProgressView()
                    .controlSize(.regular)
                Text("Installing AI MAC v\(version) & restarting…")
                    .font(.system(size: 13, weight: .semibold))
                Text("The app will reopen automatically in a moment.")
                    .font(.system(size: 11.5))
                    .foregroundColor(.secondary)
            }

        case let .error(message):
            VStack(spacing: 10) {
                Image(systemName: "exclamationmark.triangle.fill")
                    .font(.system(size: 28))
                    .foregroundColor(.orange)
                Text("Update Check Failed")
                    .font(.system(size: 13, weight: .semibold))
                Text(message)
                    .font(.system(size: 11.5))
                    .foregroundColor(.secondary)
                    .multilineTextAlignment(.center)
                    .lineLimit(3)

                Button {
                    onForceCheck()
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "arrow.triangle.2.circlepath")
                            .font(.system(size: 11.5, weight: .semibold))
                        Text("Check for Update")
                    }
                    .font(.system(size: 12, weight: .medium))
                }
                .buttonStyle(.bordered)
                .controlSize(.regular)
                .focusEffectDisabled()
                .padding(.top, 2)
            }
        }
    }

    @ViewBuilder
    private var footerButtons: some View {
        switch updater.state {
        case .downloading, .installing:
            EmptyView()
        case .upToDate, .idle, .checking, .error:
            Button("Close") {
                onClose()
            }
            .keyboardShortcut(.cancelAction)
        }
    }

    private static func formatCheckedTime(_ date: Date) -> String {
        if abs(date.timeIntervalSinceNow) < 5 {
            return "just now"
        }
        return relativeTimeFormatter.localizedString(for: date, relativeTo: Date())
    }

    private static let relativeTimeFormatter: RelativeDateTimeFormatter = {
        let f = RelativeDateTimeFormatter()
        f.unitsStyle = .full
        return f
    }()
}
