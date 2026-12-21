import AppKit
import SwiftUI

@MainActor
public final class MACStatusBarController: NSObject, NSMenuDelegate, NSWindowDelegate {
    public static let domonkFactoryURL = URL(string: "https://domonk.com")!
    public static let domonkFactoryName = "DOMONK Factory"
    public static let daiProjectURL = URL(string: "https://ai.domonk.com")!
    public static let apexCvProjectURL = URL(string: "https://apexcv.io")!
    public static let githubRepoURL = URL(
        string: "https://github.com/madmicrowave/mobile-agent-control"
    )!
    public static let termsPolicyURL = URL(
        string: "https://github.com/madmicrowave/mobile-agent-control#terms--privacy-policy"
    )!

    public let appState: MACAppState
    public let appUpdater: MACAppUpdater
    public let statusItem: NSStatusItem
    public let menu: NSMenu

    public private(set) var statusHeaderItem: NSMenuItem!
    public private(set) var openAppMenuItem: NSMenuItem!
    public private(set) var startMenuItem: NSMenuItem!
    public private(set) var restartMenuItem: NSMenuItem!
    public private(set) var stopMenuItem: NSMenuItem!
    public private(set) var launchAtLoginMenuItem: NSMenuItem!
    public private(set) var checkForUpdatesMenuItem: NSMenuItem!
    public private(set) var aboutMenuItem: NSMenuItem!
    public private(set) var quitMenuItem: NSMenuItem!
    public private(set) var settingsWindow: NSWindow?
    public private(set) var aboutWindow: NSWindow?
    public private(set) var updateWindow: NSWindow?
    public private(set) var effectiveActivationPolicy: NSApplication.ActivationPolicy = .accessory
    public let isHeadlessTestMode: Bool

    private let passwordProvider: @MainActor (Bool) -> String?
    private let appRelaunchHandler: (@MainActor (MACAppRelaunchState) -> Void)?
    private let onBeforeProcessExit: (@MainActor () -> Void)?
    private var pendingRemoteUpdateChatId: String?
    private var notifiedRemoteUpdateDownloadVersion: String?

    public init(
        appState: MACAppState,
        appUpdater: MACAppUpdater? = nil,
        isHeadlessTestMode: Bool = ProcessInfo.processInfo.environment["MAC_HEADLESS_TEST"] == "1",
        passwordProvider: (@MainActor (Bool) -> String?)? = nil,
        appRelaunchHandler: (@MainActor (MACAppRelaunchState) -> Void)? = nil,
        onBeforeProcessExit: (@MainActor () -> Void)? = nil
    ) {
        self.appState = appState
        self.appUpdater = appUpdater ?? MACAppUpdater(isHeadlessTestMode: isHeadlessTestMode)
        self.isHeadlessTestMode = isHeadlessTestMode
        let defaultDataDir = appState.configStore.dataDir
        self.passwordProvider = passwordProvider ?? { isRestart in
            let existing = isRestart ? MACBotAutoStartStore.loadPassword(dataDir: defaultDataDir) : nil
            return PasswordPromptPanel.promptForSessionPassword(isRestart: isRestart, initialPassword: existing)
        }
        self.appRelaunchHandler = appRelaunchHandler
        self.onBeforeProcessExit = onBeforeProcessExit
        self.statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        self.menu = NSMenu(title: "MAC")
        super.init()

        self.menu.autoenablesItems = false
        self.menu.delegate = self

        applyApplicationDockIcon()
        installStandardApplicationMenu()
        configureStatusBarButton()
        buildMenuItems()
        refreshUI()

        self.appUpdater.onShowUpdateWindow = { [weak self] in
            self?.openUpdateWindow()
        }
        self.appUpdater.onStateChanged = { [weak self] newState in
            guard let self else { return }
            self.appState.appUpdateState = newState
            self.notifyRemoteUpdateProgressIfNeeded(newState)
        }
        self.appState.onCheckForUpdatesRequested = { [weak self] in
            self?.appUpdater.checkForUpdatesInline()
        }
        self.appState.onRemoteRestartAppRequested = { [weak self] in
            self?.handleRemoteRestartRequested()
        }
        self.appState.onRemoteUpdateAppRequested = { [weak self] chatId in
            self?.handleRemoteUpdateRequested(chatId: chatId)
        }
        self.appUpdater.onBeforeRelaunchTerminate = { [weak self] in
            guard let self else { return }
            let dataDir = self.appState.configStore.dataDir
            let shouldStart = self.appState.status.isRunningOrStarting || self.appState.hasSavedAutoStartSession
            let relaunchState = MACAppRelaunchState(
                wasWindowVisible: (self.settingsWindow?.isVisible == true),
                selectedTab: self.appState.selectedTab.rawValue,
                selectedWorkspaceId: self.appState.selectedWorkspaceId,
                shouldStartBot: shouldStart,
                preserveUnlockedSessions: true
            )
            _ = MACAppRelaunchManager.savePendingRelaunchState(relaunchState, dataDir: dataDir)
            self.appState.stopBotForAppTermination()
            self.settingsWindow?.orderOut(nil)
            self.aboutWindow?.orderOut(nil)
            self.updateWindow?.orderOut(nil)
            self.removeStatusItem()
            self.onBeforeProcessExit?()
        }

        // Ensure Cmd+V, Cmd+C, Cmd+A work reliably across all text fields and selectable log consoles
        NSEvent.addLocalMonitorForEvents(matching: .keyDown) { event in
            let cmdOnly = event.modifierFlags.intersection(.deviceIndependentFlagsMask) == .command
            if cmdOnly, let ch = event.charactersIgnoringModifiers?.lowercased() {
                if ch == "v", NSApp.sendAction(#selector(NSText.paste(_:)), to: nil, from: nil) {
                    return nil
                }
                if ch == "c", NSApp.sendAction(#selector(NSText.copy(_:)), to: nil, from: nil) {
                    return nil
                }
                if ch == "a", NSApp.sendAction(#selector(NSText.selectAll(_:)), to: nil, from: nil) {
                    return nil
                }
            }
            return event
        }

        // Unfocus any focused text input when clicking outside of inputs
        MACOutsideClickUnfocusMonitor.installIfNeeded()

        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleScreenParametersChanged),
            name: NSApplication.didChangeScreenParametersNotification,
            object: nil
        )

        self.appState.onStateChanged = { [weak self] in
            self?.refreshUI()
        }
        self.appState.onRequestOpenSettings = { [weak self] tab in
            self?.openApp(tab: tab)
        }
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
    }

    /// Only real `.app` bundles (`mac.app`) may promote `NSApp` to `.regular` in the macOS Dock.
    /// Bare CLI / test executables (`MACAppTests`) must never call `NSApp.setActivationPolicy(.regular)`,
    /// otherwise macOS Dock creates ghost `exec` tiles at the bottom of the screen.
    private var canPromoteToRegularDockIcon: Bool {
        !isHeadlessTestMode && Bundle.main.bundleURL.pathExtension.lowercased() == "app"
    }

    private func applyEffectiveActivationPolicy(_ policy: NSApplication.ActivationPolicy) {
        effectiveActivationPolicy = policy
        if policy == .regular {
            if canPromoteToRegularDockIcon {
                NSApp.setActivationPolicy(.regular)
            }
        } else {
            NSApp.setActivationPolicy(policy)
        }
    }

    private func applyApplicationDockIcon() {
        guard !isHeadlessTestMode else { return }
        if let appIcon = loadAppIconImage() {
            NSApp.applicationIconImage = appIcon
        }
    }

    public func loadAppIconImage() -> NSImage? {
        if let bundledURL = Bundle.main.url(forResource: "AppIcon", withExtension: "icns"),
           let img = NSImage(contentsOf: bundledURL) {
            return img
        }
        let repoIconPath = appState.runtimeRootURL.appendingPathComponent("Resources/AppIcon.icns").path
        if FileManager.default.fileExists(atPath: repoIconPath),
           let img = NSImage(contentsOfFile: repoIconPath) {
            return img
        }
        return NSApp.applicationIconImage
    }

    private func configureStatusBarButton() {
        refreshStatusButton()
    }

    /// Generates a status bar icon.
    /// When started (running), renders a vibrant green dot directly in front of the "AI MAC" pill badge.
    /// When starting, renders a yellow dot in front of the badge.
    /// When error, renders a red dot in front of the badge.
    /// When stopped, renders the clean template badge with no dot.
    public func statusBarIconImage(for status: MACBotRunStatus) -> NSImage? {
        let dotColor: NSColor?
        switch status {
        case .running:
            dotColor = NSColor(calibratedRed: 0.20, green: 0.82, blue: 0.38, alpha: 1.0)
        case .starting:
            dotColor = NSColor(calibratedRed: 1.00, green: 0.80, blue: 0.00, alpha: 1.0)
        case .error:
            dotColor = NSColor(calibratedRed: 1.00, green: 0.27, blue: 0.23, alpha: 1.0)
        case .stopped:
            dotColor = nil
        }

        let dotDiameter: CGFloat = 6.0
        let spacing: CGFloat = 5.0
        let pillWidth: CGFloat = 42.0
        let pillHeight: CGFloat = 16.0
        let hasDot = (dotColor != nil)
        let totalWidth: CGFloat = hasDot ? (dotDiameter + spacing + pillWidth) : pillWidth

        let img = NSImage(size: NSSize(width: totalWidth, height: pillHeight), flipped: false) { rect in
            let pillX: CGFloat
            if let dot = dotColor {
                let dotY = (pillHeight - dotDiameter) / 2.0
                let dotRect = NSRect(x: 0.5, y: dotY, width: dotDiameter, height: dotDiameter)
                let dotPath = NSBezierPath(ovalIn: dotRect)
                dot.setFill()
                dotPath.fill()
                pillX = dotDiameter + spacing
            } else {
                pillX = 0.0
            }

            let isDark: Bool
            if hasDot {
                if let match = NSAppearance.currentDrawing().bestMatch(from: [.darkAqua, .aqua]) {
                    isDark = (match == .darkAqua)
                } else {
                    isDark = (NSApp.effectiveAppearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua)
                }
            } else {
                isDark = false
            }

            let pillRect = NSRect(x: pillX + 0.75, y: 1.0, width: pillWidth - 1.5, height: pillHeight - 2.0)
            let pillPath = NSBezierPath(roundedRect: pillRect, xRadius: 4.2, yRadius: 4.2)

            let pillBgColor = (hasDot && isDark) ? NSColor(white: 0.90, alpha: 1.0) : (hasDot ? NSColor(white: 0.12, alpha: 1.0) : NSColor.black)
            let textColor = (hasDot && isDark) ? NSColor(white: 0.10, alpha: 1.0) : (hasDot ? NSColor.white : NSColor.clear)

            pillBgColor.setFill()
            pillPath.fill()

            let aiFont = NSFont.systemFont(ofSize: 5.8, weight: .black)
            let macFont = NSFont.systemFont(ofSize: 9.0, weight: .black)
            let aiVerticalOffset = (macFont.capHeight - aiFont.capHeight) / 2.0

            let aiAttrs: [NSAttributedString.Key: Any] = [
                .font: aiFont,
                .foregroundColor: textColor,
                .baselineOffset: aiVerticalOffset,
                .kern: 0.1
            ]
            let macAttrs: [NSAttributedString.Key: Any] = [
                .font: macFont,
                .foregroundColor: textColor,
                .kern: -0.3
            ]

            let attrStr = NSMutableAttributedString(string: "AI ", attributes: aiAttrs)
            attrStr.append(NSAttributedString(string: "MAC", attributes: macAttrs))
            let textSize = attrStr.size()

            let textRect = NSRect(
                x: pillX + (pillWidth - textSize.width) / 2.0,
                y: (pillHeight - textSize.height) / 2.0 + 0.2,
                width: textSize.width,
                height: textSize.height
            )

            if !hasDot {
                NSGraphicsContext.current?.compositingOperation = .clear
            }
            attrStr.draw(in: textRect)

            return true
        }

        img.isTemplate = !hasDot
        return img
    }

    private func loadMenuBarIcon() -> NSImage? {
        if let bundledURL = Bundle.main.url(forResource: "MenuBarIcon", withExtension: "png"),
           let img = NSImage(contentsOf: bundledURL) {
            return img
        }
        let repoIconPath = appState.runtimeRootURL.appendingPathComponent("Resources/MenuBarIcon.png").path
        if FileManager.default.fileExists(atPath: repoIconPath),
           let img = NSImage(contentsOfFile: repoIconPath) {
            return img
        }
        if let sf = NSImage(systemSymbolName: "iphone.gen3.radiowaves.left.and.right", accessibilityDescription: "MAC")
            ?? NSImage(systemSymbolName: "terminal.fill", accessibilityDescription: "MAC") {
            return sf
        }
        return nil
    }

    private func buildMenuItems() {
        statusHeaderItem = NSMenuItem(title: appState.status.statusMenuTitle, action: nil, keyEquivalent: "")
        statusHeaderItem.isEnabled = false
        menu.addItem(statusHeaderItem)

        menu.addItem(.separator())

        openAppMenuItem = NSMenuItem(title: "Open App", action: #selector(handleOpenAppClicked), keyEquivalent: "")
        openAppMenuItem.target = self
        menu.addItem(openAppMenuItem)

        menu.addItem(.separator())

        startMenuItem = NSMenuItem(title: "Start...", action: #selector(handleStartClicked), keyEquivalent: "")
        startMenuItem.target = self
        menu.addItem(startMenuItem)

        stopMenuItem = NSMenuItem(title: "Stop", action: #selector(handleStopClicked), keyEquivalent: "")
        stopMenuItem.target = self
        menu.addItem(stopMenuItem)

        menu.addItem(.separator())

        restartMenuItem = NSMenuItem(title: "Restart...", action: #selector(handleRestartClicked), keyEquivalent: "")
        restartMenuItem.target = self
        menu.addItem(restartMenuItem)

        checkForUpdatesMenuItem = NSMenuItem(
            title: "Check for Updates...",
            action: #selector(handleCheckForUpdatesClicked),
            keyEquivalent: ""
        )
        checkForUpdatesMenuItem.target = self
        menu.addItem(checkForUpdatesMenuItem)

        menu.addItem(.separator())

        launchAtLoginMenuItem = NSMenuItem(
            title: "Launch at Startup",
            action: #selector(handleToggleLaunchAtLogin),
            keyEquivalent: ""
        )
        launchAtLoginMenuItem.target = self
        menu.addItem(launchAtLoginMenuItem)

        aboutMenuItem = NSMenuItem(title: "About", action: #selector(handleAboutClicked), keyEquivalent: "")
        aboutMenuItem.target = self
        menu.addItem(aboutMenuItem)

        menu.addItem(.separator())

        quitMenuItem = NSMenuItem(title: "Quit AI MAC", action: #selector(handleQuitClicked), keyEquivalent: "q")
        quitMenuItem.target = self
        menu.addItem(quitMenuItem)

        statusItem.menu = menu
    }

    // MARK: - NSMenuDelegate

    public func menuNeedsUpdate(_ menu: NSMenu) {
        refreshMenuItems()
    }

    public func menuWillOpen(_ menu: NSMenu) {
        refreshMenuItems()
    }

    /// Multi-monitor target screen discovery: uses `NSMouseInRect` with edge-tolerance expansion
    /// to accurately resolve which display the user clicked next to the clock/menu bar.
    public func targetScreenForMenu(at mouseLocation: NSPoint = NSEvent.mouseLocation) -> NSScreen? {
        if let directMatch = NSScreen.screens.first(where: { NSMouseInRect(mouseLocation, $0.frame, false) }) {
            return directMatch
        }
        if let nearMatch = NSScreen.screens.first(where: { NSMouseInRect(mouseLocation, $0.frame.insetBy(dx: -4, dy: -4), false) }) {
            return nearMatch
        }
        if let buttonScreen = statusItem.button?.window?.screen {
            return buttonScreen
        }
        return NSScreen.main
    }

    /// Multi-monitor confinement: ensures the dropdown menu is strictly confined to the display
    /// where the user clicked the status bar icon, preventing macOS from accidentally spawning
    /// the menu on a different display or space in multi-screen setups.
    public func confinementRect(for menu: NSMenu, on screen: NSScreen?) -> NSRect {
        if let targetScreen = targetScreenForMenu() {
            return targetScreen.visibleFrame
        }
        if let screen = screen {
            return screen.visibleFrame
        }
        return .zero
    }

    @objc private func handleScreenParametersChanged() {
        refreshUI()
    }

    /// Updates only the menu item labels and enable/disable states.
    /// Does not mutate `statusItem.button` to avoid invalidating WindowServer clone coordinates.
    public func refreshMenuItems() {
        statusHeaderItem.title = appState.status.statusMenuTitle

        let active = appState.status.isRunningOrStarting
        startMenuItem.isEnabled = !active
        restartMenuItem.isEnabled = true
        stopMenuItem.isEnabled = active

        launchAtLoginMenuItem.state = appState.launchAtLogin ? .on : .off
    }

    /// Updates the status bar button icon, title, and tooltip.
    public func refreshStatusButton() {
        guard let button = statusItem.button else { return }
        if let icon = statusBarIconImage(for: appState.status) {
            button.image = icon
            button.imagePosition = .imageOnly
            button.title = ""
        } else {
            button.image = nil
            button.title = "AI MAC"
        }
        switch appState.status {
        case .running(let username):
            if let u = username, !u.isEmpty {
                button.toolTip = "AI MAC — Running (@\(u)) · Mac Sleep Prevented"
            } else {
                button.toolTip = "AI MAC — Running · Mac Sleep Prevented"
            }
        case .starting:
            button.toolTip = "AI MAC — Starting..."
        case .error(let msg):
            button.toolTip = "AI MAC — Error: \(msg)"
        case .stopped:
            button.toolTip = "AI MAC — Mobile Agent Control (Stopped)"
        }
    }

    public func refreshUI() {
        refreshMenuItems()
        refreshStatusButton()
    }

    @objc public func handleOpenAppClicked() {
        openApp(tab: nil)
    }

    @objc public func handleStartClicked() {
        guard let password = passwordProvider(false) else { return }
        appState.startBot(sessionPassword: password)
    }

    @objc public func handleRestartClicked() {
        let dataDir = appState.configStore.dataDir
        let wasWindowVisible = (settingsWindow?.isVisible == true)
        let relaunchState: MACAppRelaunchState

        if appState.status.isRunningOrStarting {
            let previousPassword = MACBotAutoStartStore.loadPassword(dataDir: dataDir)
            guard let rawPassword = passwordProvider(true) else { return }
            let cleanPassword = rawPassword.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !cleanPassword.isEmpty else { return }
            let preserveSessions = (previousPassword != nil && previousPassword == cleanPassword)
            MACBotAutoStartStore.savePassword(cleanPassword, dataDir: dataDir)
            relaunchState = MACAppRelaunchState(
                wasWindowVisible: wasWindowVisible,
                selectedTab: appState.selectedTab.rawValue,
                selectedWorkspaceId: appState.selectedWorkspaceId,
                shouldStartBot: true,
                preserveUnlockedSessions: preserveSessions
            )
        } else {
            MACBotAutoStartStore.clear(dataDir: dataDir)
            relaunchState = MACAppRelaunchState(
                wasWindowVisible: wasWindowVisible,
                selectedTab: appState.selectedTab.rawValue,
                selectedWorkspaceId: appState.selectedWorkspaceId,
                shouldStartBot: false,
                preserveUnlockedSessions: false
            )
        }

        _ = MACAppRelaunchManager.savePendingRelaunchState(relaunchState, dataDir: dataDir)

        if let customRelaunch = appRelaunchHandler {
            if relaunchState.shouldStartBot {
                appState.stopBotForAppTermination()
            } else {
                appState.stopBot(silent: true, preserveAutoStart: false)
            }
            customRelaunch(relaunchState)
            return
        }

        if isHeadlessTestMode {
            // In headless unit tests without a custom relaunch handler, perform a full state tear-down & reboot restore cycle in-process
            if relaunchState.shouldStartBot {
                appState.stopBotForAppTermination()
            } else {
                appState.stopBot(silent: true, preserveAutoStart: false)
            }
            _ = restoreRelaunchStateOrAutoStart()
            return
        }

        rebootApplicationNow(relaunchState: relaunchState)
    }

    private func rebootApplicationNow(relaunchState: MACAppRelaunchState) {
        appState.appendLog("[MAC] 🔄 Rebooting AI MAC application & Telegram bot...")
        if relaunchState.shouldStartBot {
            appState.stopBotForAppTermination()
        } else {
            appState.stopBot(silent: true, preserveAutoStart: false)
        }

        let targetURL = MACAppRelaunchManager.resolveAppBundleOrExecutableURL()
        _ = try? MACAppRelaunchManager.spawnDetachedRelauncher(waitingForPid: getpid(), targetURL: targetURL)

        settingsWindow?.orderOut(nil)
        aboutWindow?.orderOut(nil)
        removeStatusItem()
        onBeforeProcessExit?()
        NSApp.terminate(nil)
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) {
            Darwin.exit(0)
        }
    }

    @discardableResult
    public func restoreRelaunchStateOrAutoStart() -> Bool {
        defer {
            appUpdater.checkForUpdatesOnLaunchIfNeeded(autoUpdateEnabled: appState.config.autoUpdateEnabled)
        }
        if let relaunch = MACAppRelaunchManager.consumePendingRelaunchState(dataDir: appState.configStore.dataDir) {
            if let savedWsId = relaunch.selectedWorkspaceId,
               appState.config.workspaces.contains(where: { $0.id == savedWsId }) {
                appState.selectedWorkspaceId = savedWsId
            }
            let targetTab = MACSettingsTab(rawValue: relaunch.selectedTab) ?? .general
            appState.selectedTab = targetTab

            var didStart = false
            if relaunch.shouldStartBot {
                didStart = appState.autoStartIfPreviouslyRunning(
                    preserveUnlockedSessions: relaunch.preserveUnlockedSessions,
                    customLogMessage: "[MAC] 🔄 Rebooted AI MAC application — starting Telegram Bot..."
                )
            }
            if relaunch.wasWindowVisible {
                openApp(tab: targetTab)
            } else if appState.config.telegramBotToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                openApp(tab: .general)
            }
            refreshUI()
            return didStart
        }

        if appState.config.telegramBotToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            openApp(tab: .general)
            return false
        } else {
            return appState.autoStartIfPreviouslyRunning()
        }
    }

    @objc public func handleStopClicked() {
        appState.stopBot()
    }

    @objc public func handleToggleLaunchAtLogin() {
        appState.toggleLaunchAtLogin(!appState.launchAtLogin)
    }

    @objc public func handleCheckForUpdatesClicked() {
        appUpdater.checkForUpdatesFromMenu(force: true)
    }

    public func handleRemoteRestartRequested() {
        let dataDir = appState.configStore.dataDir
        let wasWindowVisible = (settingsWindow?.isVisible == true)
        let shouldStart = appState.status.isRunningOrStarting || appState.hasSavedAutoStartSession
        let relaunchState = MACAppRelaunchState(
            wasWindowVisible: wasWindowVisible,
            selectedTab: appState.selectedTab.rawValue,
            selectedWorkspaceId: appState.selectedWorkspaceId,
            shouldStartBot: shouldStart,
            preserveUnlockedSessions: true
        )
        _ = MACAppRelaunchManager.savePendingRelaunchState(relaunchState, dataDir: dataDir)

        if let customRelaunch = appRelaunchHandler {
            if relaunchState.shouldStartBot {
                appState.stopBotForAppTermination()
            } else {
                appState.stopBot(silent: true, preserveAutoStart: false)
            }
            customRelaunch(relaunchState)
            return
        }

        if isHeadlessTestMode {
            if relaunchState.shouldStartBot {
                appState.stopBotForAppTermination()
            } else {
                appState.stopBot(silent: true, preserveAutoStart: false)
            }
            _ = restoreRelaunchStateOrAutoStart()
            return
        }

        rebootApplicationNow(relaunchState: relaunchState)
    }

    public func handleRemoteUpdateRequested(chatId: String?) {
        let cleanChatId = chatId?.trimmingCharacters(in: .whitespacesAndNewlines)
        pendingRemoteUpdateChatId = (cleanChatId?.isEmpty == false) ? cleanChatId : nil
        notifiedRemoteUpdateDownloadVersion = nil
        appUpdater.checkForUpdatesFromMenu(force: true)
    }

    private func notifyRemoteUpdateProgressIfNeeded(_ state: MACAppUpdateState) {
        guard let chatId = pendingRemoteUpdateChatId else { return }
        switch state {
        case .upToDate(let version, _, _):
            pendingRemoteUpdateChatId = nil
            notifiedRemoteUpdateDownloadVersion = nil
            sendTelegramStatusMessage(
                chatId: chatId,
                text: "✅ AI MAC is already up to date (v\(version))."
            )
        case .downloading(let version, _):
            guard notifiedRemoteUpdateDownloadVersion != version else { return }
            notifiedRemoteUpdateDownloadVersion = version
            sendTelegramStatusMessage(
                chatId: chatId,
                text: "⬇️ Downloading AI MAC v\(version)... mac.app will install and restart automatically."
            )
        case .installing:
            pendingRemoteUpdateChatId = nil
            notifiedRemoteUpdateDownloadVersion = nil
        case .error(let message):
            pendingRemoteUpdateChatId = nil
            notifiedRemoteUpdateDownloadVersion = nil
            sendTelegramStatusMessage(
                chatId: chatId,
                text: "❌ AI MAC update failed: \(message)"
            )
        case .idle, .checking:
            break
        }
    }

    private func sendTelegramStatusMessage(chatId: String, text: String) {
        guard !isHeadlessTestMode else { return }
        let token = appState.config.telegramBotToken.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !token.isEmpty,
              let url = URL(string: "https://api.telegram.org/bot\(token)/sendMessage")
        else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 15
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let payload: [String: Any] = ["chat_id": chatId, "text": text]
        req.httpBody = try? JSONSerialization.data(withJSONObject: payload)
        URLSession.shared.dataTask(with: req).resume()
    }

    @objc public func handleAboutClicked() {
        openAbout()
    }

    @objc public func handleQuitClicked() {
        appState.stopBotForAppTermination()
        NSApp.terminate(nil)
    }

    public func openSettings(tab: MACSettingsTab? = nil) {
        openApp(tab: tab)
    }

    public func openApp(tab: MACSettingsTab? = nil) {
        if settingsWindow?.isVisible != true {
            appState.reloadConfigFromDisk()
        }
        if let tab = tab {
            appState.selectedTab = tab
        }

        // Show MAC in the bottom macOS Dock while the main app window is open
        applyApplicationDockIcon()
        applyEffectiveActivationPolicy(.regular)
        if !isHeadlessTestMode {
            installStandardApplicationMenu()
        }

        if settingsWindow == nil {
            let rootView = MACSettingsRootView(
                appState: appState,
                onStartRequested: { [weak self] in self?.handleStartClicked() },
                onRestartRequested: { [weak self] in self?.handleRestartClicked() },
                onStopRequested: { [weak self] in self?.handleStopClicked() }
            )
            let hostingController = NSHostingController(rootView: rootView)
            let window = NSWindow(contentViewController: hostingController)
            window.title = "AI MAC — Mobile Agent Control"
            window.styleMask = [.titled, .closable, .miniaturizable, .resizable]
            window.setContentSize(NSSize(width: 980, height: 700))
            window.minSize = NSSize(width: 800, height: 640)
            // Standard application window level (.normal) so it behaves as a regular app
            // and goes under other apps when they are focused
            window.level = .normal
            window.hidesOnDeactivate = false
            window.collectionBehavior = [.moveToActiveSpace]
            window.isReleasedWhenClosed = false
            window.delegate = self
            if isHeadlessTestMode {
                window.setFrameOrigin(NSPoint(x: -12000, y: -12000))
            } else {
                window.center()
            }
            self.settingsWindow = window
        }

        settingsWindow?.level = .normal
        settingsWindow?.hidesOnDeactivate = false
        if isHeadlessTestMode {
            settingsWindow?.orderBack(nil)
            return
        }

        NSApp.activate(ignoringOtherApps: true)
        settingsWindow?.makeKeyAndOrderFront(nil)
    }

    /// Closes the main app window when 'x' (or Cmd+W) is clicked while keeping MAC running
    /// in the top menu bar next to the clock with NO icon in the bottom Dock.
    public func closeAppWindowToMenuBar() {
        settingsWindow?.orderOut(nil)
        applyEffectiveActivationPolicy(.accessory)
    }

    public func openUpdateWindow() {
        if updateWindow == nil {
            let view = MACUpdateView(
                updater: appUpdater,
                appIcon: loadAppIconImage(),
                onForceCheck: { [weak self] in
                    self?.appUpdater.checkForUpdatesFromMenu(force: true)
                },
                onClose: { [weak self] in
                    self?.updateWindow?.orderOut(nil)
                }
            )
            let hosting = NSHostingController(rootView: view)
            let win = NSWindow(contentViewController: hosting)
            win.title = "AI MAC — Mobile Agent Control"
            win.styleMask = [.titled]
            win.standardWindowButton(.closeButton)?.isHidden = true
            win.standardWindowButton(.miniaturizeButton)?.isHidden = true
            win.standardWindowButton(.zoomButton)?.isHidden = true
            win.setContentSize(NSSize(width: 420, height: 350))
            win.level = .floating
            win.hidesOnDeactivate = false
            win.isReleasedWhenClosed = false
            win.delegate = self
            if isHeadlessTestMode {
                win.setFrameOrigin(NSPoint(x: -12000, y: -12000))
            } else {
                win.center()
            }
            self.updateWindow = win
        } else if !isHeadlessTestMode {
            updateWindow?.center()
        }

        if isHeadlessTestMode {
            updateWindow?.orderBack(nil)
            return
        }

        NSApp.activate(ignoringOtherApps: true)
        updateWindow?.orderFrontRegardless()
        updateWindow?.makeKeyAndOrderFront(nil)
        updateWindow?.makeFirstResponder(nil)
    }

    public func openAbout() {
        if aboutWindow == nil {
            let version = (Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String) ?? "3.3.0"
            let aboutView = MACAboutView(
                appIcon: loadAppIconImage(),
                version: version,
                onOpenWebsite: {
                    NSWorkspace.shared.open(Self.domonkFactoryURL)
                },
                onOpenDaiProject: {
                    NSWorkspace.shared.open(Self.daiProjectURL)
                },
                onOpenApexCvProject: {
                    NSWorkspace.shared.open(Self.apexCvProjectURL)
                },
                onOpenGitHub: {
                    NSWorkspace.shared.open(Self.githubRepoURL)
                },
                onOpenTermsPolicy: {
                    NSWorkspace.shared.open(Self.termsPolicyURL)
                },
                onClose: { [weak self] in
                    self?.aboutWindow?.orderOut(nil)
                }
            )
            let hosting = NSHostingController(rootView: aboutView)
            let win = NSWindow(contentViewController: hosting)
            win.title = "About AI MAC — \(Self.domonkFactoryName)"
            win.styleMask = [.titled]
            win.standardWindowButton(.closeButton)?.isHidden = true
            win.standardWindowButton(.miniaturizeButton)?.isHidden = true
            win.standardWindowButton(.zoomButton)?.isHidden = true
            win.setContentSize(NSSize(width: 460, height: 595))
            win.level = .normal
            win.hidesOnDeactivate = false
            win.isReleasedWhenClosed = false
            win.delegate = self
            if isHeadlessTestMode {
                win.setFrameOrigin(NSPoint(x: -12000, y: -12000))
            } else {
                win.center()
            }
            self.aboutWindow = win
        } else if !isHeadlessTestMode {
            aboutWindow?.center()
        }

        if isHeadlessTestMode {
            aboutWindow?.orderBack(nil)
            return
        }

        NSApp.activate(ignoringOtherApps: true)
        aboutWindow?.orderFrontRegardless()
        aboutWindow?.makeKeyAndOrderFront(nil)
        aboutWindow?.makeFirstResponder(nil)
    }

    public func removeStatusItem() {
        NSStatusBar.system.removeStatusItem(statusItem)
    }

    // MARK: - NSWindowDelegate

    public func windowShouldClose(_ sender: NSWindow) -> Bool {
        if sender === settingsWindow {
            closeAppWindowToMenuBar()
            return false
        }
        if sender === aboutWindow {
            aboutWindow?.orderOut(nil)
            return false
        }
        if sender === updateWindow {
            updateWindow?.orderOut(nil)
            return false
        }
        return true
    }

    public func windowWillClose(_ notification: Notification) {
        if (notification.object as? NSWindow) === settingsWindow {
            applyEffectiveActivationPolicy(.accessory)
        }
    }

    @objc private func handleExportConfigClicked() {
        MACConfigExportImportManager.exportConfig(appState: appState)
    }

    @objc private func handleImportConfigClicked() {
        MACConfigExportImportManager.importConfig(appState: appState)
    }

    private func installStandardApplicationMenu() {
        let mainMenu = NSMenu()

        // 1. App Menu (AI MAC)
        let appMenuItem = NSMenuItem()
        mainMenu.addItem(appMenuItem)
        let appMenu = NSMenu(title: "AI MAC")

        let attrTitle = NSMutableAttributedString(
            string: "AI ",
            attributes: [
                .foregroundColor: NSColor.systemBlue,
                .font: NSFont.boldSystemFont(ofSize: 11)
            ]
        )
        attrTitle.append(NSAttributedString(
            string: "MAC",
            attributes: [
                .foregroundColor: NSColor.labelColor,
                .font: NSFont.boldSystemFont(ofSize: 13.5)
            ]
        ))
        appMenuItem.attributedTitle = attrTitle
        appMenuItem.title = "AI MAC"

        let aboutItem = NSMenuItem(title: "About AI MAC", action: #selector(handleAboutClicked), keyEquivalent: "")
        aboutItem.target = self
        appMenu.addItem(aboutItem)
        appMenu.addItem(.separator())

        let exportItem = NSMenuItem(title: "Export...", action: #selector(handleExportConfigClicked), keyEquivalent: "e")
        exportItem.target = self
        appMenu.addItem(exportItem)

        let importItem = NSMenuItem(title: "Import...", action: #selector(handleImportConfigClicked), keyEquivalent: "i")
        importItem.target = self
        appMenu.addItem(importItem)

        appMenu.addItem(.separator())
        let quitItem = NSMenuItem(title: "Quit AI MAC", action: #selector(handleQuitClicked), keyEquivalent: "q")
        quitItem.target = self
        appMenu.addItem(quitItem)
        appMenuItem.submenu = appMenu

        // 2. Hidden standard Edit menu for system-wide shortcuts (Cmd+C, Cmd+V, Cmd+X, Cmd+A, Cmd+Z)
        // Kept hidden so "Edit" does not appear in the top menu bar, but AppKit routes paste/copy/cut/select-all.
        let editMenuItem = NSMenuItem()
        editMenuItem.title = "Edit"
        editMenuItem.isHidden = true
        let editMenu = NSMenu(title: "Edit")

        let undoItem = NSMenuItem(title: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        let redoItem = NSMenuItem(title: "Redo", action: Selector(("redo:")), keyEquivalent: "Z")
        let cutItem = NSMenuItem(title: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        let copyItem = NSMenuItem(title: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        let pasteItem = NSMenuItem(title: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        let selectAllItem = NSMenuItem(title: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")

        editMenu.addItem(undoItem)
        editMenu.addItem(redoItem)
        editMenu.addItem(.separator())
        editMenu.addItem(cutItem)
        editMenu.addItem(copyItem)
        editMenu.addItem(pasteItem)
        editMenu.addItem(selectAllItem)

        editMenuItem.submenu = editMenu
        mainMenu.addItem(editMenuItem)

        NSApp.mainMenu = mainMenu
    }
}

private struct MACAboutView: View {
    let appIcon: NSImage?
    let version: String
    let onOpenWebsite: () -> Void
    let onOpenDaiProject: () -> Void
    let onOpenApexCvProject: () -> Void
    let onOpenGitHub: () -> Void
    let onOpenTermsPolicy: () -> Void
    let onClose: () -> Void

    var body: some View {
        VStack(spacing: 14) {
            if let appIcon {
                Image(nsImage: appIcon)
                    .resizable()
                    .interpolation(.high)
                    .frame(width: 72, height: 72)
                    .cornerRadius(16)
            } else {
                Image(systemName: "iphone.radiowaves.left.and.right")
                    .font(.system(size: 46, weight: .bold))
                    .foregroundColor(.accentColor)
            }

            VStack(spacing: 4) {
                Text("AI MAC — Mobile Agent Control")
                    .font(.system(size: 16, weight: .bold))
                Text("Version \(version)")
                    .font(.system(size: 12, weight: .medium, design: .monospaced))
                    .foregroundColor(.secondary)
            }

            Divider()

            VStack(spacing: 10) {
                Text("Control local AI coding Workspaces, Git & Jenkins CI/CD via Telegram")
                    .font(.system(size: 11.5))
                    .foregroundColor(.secondary)
                    .multilineTextAlignment(.center)

                HStack(spacing: 10) {
                    Button {
                        onOpenGitHub()
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "chevron.left.forwardslash.chevron.right")
                            Text("GitHub")
                            Image(systemName: "arrow.up.right")
                                .font(.system(size: 10, weight: .bold))
                        }
                        .font(.system(size: 12, weight: .medium))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.regular)
                    .fixedSize()
                    .focusEffectDisabled()

                    Button {
                        onOpenTermsPolicy()
                    } label: {
                        HStack(spacing: 5) {
                            Image(systemName: "doc.text")
                            Text("Terms & Policy")
                            Image(systemName: "arrow.up.right")
                                .font(.system(size: 10, weight: .bold))
                        }
                        .font(.system(size: 12, weight: .medium))
                    }
                    .buttonStyle(.bordered)
                    .controlSize(.regular)
                    .fixedSize()
                    .focusEffectDisabled()
                }
            }

            Divider()

            VStack(spacing: 12) {
                Text("DOMONK Factory")
                    .font(.system(size: 14, weight: .bold))

                Text("IT & software engineering studio offering custom solutions, AI automation, and IT consulting. Need help with a project?")
                    .font(.system(size: 11.5))
                    .foregroundColor(.secondary)
                    .multilineTextAlignment(.center)

                Button {
                    onOpenWebsite()
                } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "globe")
                        Text(verbatim: "https://domonk.com")
                        Image(systemName: "arrow.up.right")
                            .font(.system(size: 10, weight: .bold))
                    }
                    .font(.system(size: 12.5, weight: .semibold))
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.regular)
                .fixedSize()
                .focusEffectDisabled()
            }

            Divider()

            VStack(spacing: 10) {
                Text("Support us by checking out other projects")
                    .font(.system(size: 13.5, weight: .bold))
                    .foregroundColor(.primary)

                VStack(spacing: 8) {
                    HStack(spacing: 10) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("DAI")
                                .font(.system(size: 12, weight: .semibold))
                            Text("Plug & Play AI Chatbot. Automate your customer support.")
                                .font(.system(size: 10.5))
                                .foregroundColor(.secondary)
                        }
                        Spacer()
                        Button {
                            onOpenDaiProject()
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "sparkles")
                                Text(verbatim: "ai.domonk.com")
                                Image(systemName: "arrow.up.right")
                                    .font(.system(size: 9, weight: .bold))
                            }
                            .font(.system(size: 11, weight: .medium))
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .fixedSize()
                        .focusEffectDisabled()
                    }

                    HStack(spacing: 10) {
                        VStack(alignment: .leading, spacing: 2) {
                            Text("ApexCV")
                                .font(.system(size: 12, weight: .semibold))
                            Text("Build Your Career-Winning AI Portfolio & Curriculum Vitae")
                                .font(.system(size: 10.5))
                                .foregroundColor(.secondary)
                        }
                        Spacer()
                        Button {
                            onOpenApexCvProject()
                        } label: {
                            HStack(spacing: 4) {
                                Image(systemName: "doc.richtext")
                                Text(verbatim: "apexcv.io")
                                Image(systemName: "arrow.up.right")
                                    .font(.system(size: 9, weight: .bold))
                            }
                            .font(.system(size: 11, weight: .medium))
                        }
                        .buttonStyle(.bordered)
                        .controlSize(.small)
                        .fixedSize()
                        .focusEffectDisabled()
                    }
                }
                .padding(.horizontal, 8)
            }

            Divider()

            Text(verbatim: "© 2027 DOMONK Factory. All rights reserved.")
                .font(.system(size: 10.5))
                .foregroundColor(.secondary)

            HStack {
                Spacer()
                Button("Close") {
                    onClose()
                }
                .keyboardShortcut(.cancelAction)
                Spacer()
            }
        }
        .padding(22)
        .frame(width: 460, height: 595)
    }
}
