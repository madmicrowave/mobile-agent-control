import AppKit

@MainActor
final class MACAppDelegate: NSObject, NSApplicationDelegate {
    private var appState: MACAppState!
    private var statusBarController: MACStatusBarController!

    func applicationDidFinishLaunching(_ notification: Notification) {
        ProcessInfo.processInfo.disableAutomaticTermination("AI MAC Menu Bar Controller")
        ProcessInfo.processInfo.disableSuddenTermination()

        appState = MACAppState()
        statusBarController = MACStatusBarController(appState: appState)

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
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = MainActor.assumeIsolated { MACAppDelegate() }
app.delegate = delegate
app.run()
