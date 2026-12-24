import Foundation
import ServiceManagement

public protocol MainAppLoginItemControlling {
    var status: SMAppService.Status { get }
    func register() throws
    func unregister() throws
}

public struct SystemMainAppLoginItemController: MainAppLoginItemControlling {
    public init() {}

    public var status: SMAppService.Status {
        SMAppService.mainApp.status
    }

    public func register() throws {
        try SMAppService.mainApp.register()
    }

    public func unregister() throws {
        try SMAppService.mainApp.unregister()
    }
}

public final class LaunchAtLoginManager {
    public static let agentLabel = "com.domonk.mac"
    public static let defaultConfiguredDefaultsKey = "com.domonk.mac.didConfigureDefaultLaunchAtLogin"
    public static let migratedMainAppDefaultsKey = "com.domonk.mac.didMigrateToMainAppLoginItem"

    public let launchAgentsDirectory: URL
    public let executablePathProvider: () -> String
    public let mainAppController: MainAppLoginItemControlling
    public let usesMainAppService: Bool
    private let bootoutHandler: (String) -> Void

    public var plistURL: URL {
        launchAgentsDirectory.appendingPathComponent("\(Self.agentLabel).plist")
    }

    public init(
        launchAgentsDirectory: URL? = nil,
        executablePathProvider: @escaping () -> String = LaunchAtLoginManager.defaultExecutablePath,
        mainAppController: MainAppLoginItemControlling = SystemMainAppLoginItemController(),
        usesMainAppService: Bool? = nil,
        bootoutHandler: @escaping (String) -> Void = LaunchAtLoginManager.defaultBootout
    ) {
        self.launchAgentsDirectory = launchAgentsDirectory ?? FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/LaunchAgents", isDirectory: true)
        self.executablePathProvider = executablePathProvider
        self.mainAppController = mainAppController
        if let explicitMode = usesMainAppService {
            self.usesMainAppService = explicitMode
        } else {
            // Isolated custom LaunchAgents directory (unit tests) uses plist file mode;
            // real .app bundle launches register mac.app itself via SMAppService.mainApp so
            // System Settings -> Login Items shows only a single mac.app entry (never a duplicate MAC exec agent).
            let isBundledApp = Bundle.main.bundleURL.pathExtension == "app"
            self.usesMainAppService = (launchAgentsDirectory == nil) && isBundledApp
        }
        self.bootoutHandler = bootoutHandler
    }

    public static func defaultBootout(serviceTarget: String) {
        if ProcessInfo.processInfo.environment["XPC_SERVICE_NAME"] == agentLabel {
            return
        }
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/bin/launchctl")
        proc.arguments = ["bootout", serviceTarget]
        proc.standardOutput = Pipe()
        proc.standardError = Pipe()
        try? proc.run()
        proc.waitUntilExit()
    }

    public static func defaultExecutablePath() -> String {
        if Bundle.main.bundleURL.pathExtension == "app",
           let bundleExec = Bundle.main.executableURL?.path,
           FileManager.default.isExecutableFile(atPath: bundleExec) {
            return bundleExec
        }
        let candidates = [
            "/Applications/mac.app/Contents/MacOS/MAC",
            "/Applications/MAC.app/Contents/MacOS/MAC"
        ]
        for path in candidates where FileManager.default.isExecutableFile(atPath: path) {
            return path
        }
        if let bundleExec = Bundle.main.executableURL?.path,
           FileManager.default.isExecutableFile(atPath: bundleExec) {
            return bundleExec
        }
        return "/Applications/mac.app/Contents/MacOS/MAC"
    }

    public var isEnabled: Bool {
        if usesMainAppService {
            return mainAppController.status == .enabled
        }
        return FileManager.default.fileExists(atPath: plistURL.path)
    }

    public var requiresSystemApproval: Bool {
        usesMainAppService && mainAppController.status == .requiresApproval
    }

    public func removeLegacyLaunchAgentIfPresent() {
        let fm = FileManager.default
        guard fm.fileExists(atPath: plistURL.path) else {
            return
        }
        bootoutHandler("gui/\(getuid())/\(Self.agentLabel)")
        try? fm.removeItem(at: plistURL)
    }

    @discardableResult
    public func setEnabled(_ enabled: Bool) throws -> Bool {
        let fm = FileManager.default
        if usesMainAppService {
            removeLegacyLaunchAgentIfPresent()
            if enabled {
                do {
                    try mainAppController.register()
                } catch let err as NSError where err.code == kSMErrorAlreadyRegistered {
                    // Already registered as mac.app Login Item
                }
                return isEnabled
            } else {
                do {
                    try mainAppController.unregister()
                } catch let err as NSError where err.code == kSMErrorJobNotFound {
                    // Already unregistered from Login Items
                }
                return false
            }
        }

        if enabled {
            try fm.createDirectory(at: launchAgentsDirectory, withIntermediateDirectories: true)
            let execPath = executablePathProvider()
            let plistDict: [String: Any] = [
                "Label": Self.agentLabel,
                "ProgramArguments": [execPath],
                "AssociatedBundleIdentifiers": [Bundle.main.bundleIdentifier ?? Self.agentLabel],
                "RunAtLoad": true,
                "KeepAlive": ["SuccessfulExit": false],
                "ProcessType": "Interactive"
            ]
            let data = try PropertyListSerialization.data(fromPropertyList: plistDict, format: .xml, options: 0)
            try data.write(to: plistURL, options: .atomic)
            return true
        } else {
            if fm.fileExists(atPath: plistURL.path) {
                try fm.removeItem(at: plistURL)
            }
            return false
        }
    }

    public func ensureDefaultEnabledOnFirstLaunch(
        defaults: UserDefaults = .standard,
        ignoreDisableEnvironment: Bool = false
    ) {
        if !ignoreDisableEnvironment && ProcessInfo.processInfo.environment["MAC_DISABLE_AUTO_LAUNCH_AGENT"] == "1" {
            return
        }

        if usesMainAppService {
            let hadLegacyPlist = FileManager.default.fileExists(atPath: plistURL.path)
            removeLegacyLaunchAgentIfPresent()

            let configured = defaults.bool(forKey: Self.defaultConfiguredDefaultsKey)
            let migrated = defaults.bool(forKey: Self.migratedMainAppDefaultsKey)

            if !configured || (hadLegacyPlist && !migrated) {
                _ = try? setEnabled(true)
                defaults.set(true, forKey: Self.defaultConfiguredDefaultsKey)
            }
            if !migrated {
                defaults.set(true, forKey: Self.migratedMainAppDefaultsKey)
            }
            return
        }

        if !defaults.bool(forKey: Self.defaultConfiguredDefaultsKey) {
            _ = try? setEnabled(true)
            defaults.set(true, forKey: Self.defaultConfiguredDefaultsKey)
        } else if isEnabled {
            // Refresh executable path in case MAC.app moved to /Applications
            _ = try? setEnabled(true)
        }
    }
}
