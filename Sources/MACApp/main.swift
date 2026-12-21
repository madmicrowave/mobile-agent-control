import AppKit

@MainActor
final class MACAppDelegate: NSObject, NSApplicationDelegate {
    private let singleInstanceGuard: MACSingleInstanceGuard
    private var appState: MACAppState!
    private var statusBarController: MACStatusBarController!

    init(singleInstanceGuard: MACSingleInstanceGuard) {
        self.singleInstanceGuard = singleInstanceGuard
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        ProcessInfo.processInfo.disableAutomaticTermination("AI MAC Menu Bar Controller")
        ProcessInfo.processInfo.disableSuddenTermination()

        appState = MACAppState()
        statusBarController = MACStatusBarController(
            appState: appState,
            onBeforeProcessExit: { [weak self] in
                self?.singleInstanceGuard.release()
            }
        )

        // Restore full app & bot state after an application reboot (Restart...),
        // or open General on first run if token is missing, or auto-start if previously running.
        _ = statusBarController.restoreRelaunchStateOrAutoStart()
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        statusBarController?.openApp(tab: nil)
        return true
    }

    func applicationWillTerminate(_ notification: Notification) {
        appState?.stopBotForAppTermination()
        singleInstanceGuard.release()
    }
}

let singleInstanceGuard = MainActor.assumeIsolated {
    MACSingleInstanceGuard(
        dataDir: MACAppState.resolveRuntimeAndDataDirs().dataDir
    )
}
guard singleInstanceGuard.acquire(retryTimeout: 1.5) else {
    // Another live AI MAC instance already owns this data directory; exit cleanly with 0 so
    // macOS launchd (`SuccessfulExit: false`) will not respawn a duplicate and never touch bot.mjs.
    Darwin.exit(0)
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = MainActor.assumeIsolated { MACAppDelegate(singleInstanceGuard: singleInstanceGuard) }
app.delegate = delegate
app.run()
