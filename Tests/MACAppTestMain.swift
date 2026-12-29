import AppKit
import Foundation
import ServiceManagement
import SwiftUI

private func expect(_ condition: @autoclosure () -> Bool, _ message: String, file: StaticString = #file, line: UInt = #line) {
    if !condition() {
        fputs("❌ Test failure (\(file):\(line)): \(message)\n", stderr)
        exit(1)
    }
}

private func testJobParsingAndRepoDiscovery() throws {
    let parsed = MACPathUtils.parseJobList(
        "'HS-1/crypto-fusion/merchant', 'HS-1/crypto-fusion/client',\n\"https://jenkins.example.com/job/PROD/job/crypto-fusion/job/core/\""
    )
    expect(parsed == [
        "HS-1/crypto-fusion/merchant",
        "HS-1/crypto-fusion/client",
        "PROD/crypto-fusion/core"
    ], "Expected parseJobList to strip quotes and normalize Jenkins URLs, got: \(parsed)")

    let tempRoot = FileManager.default.temporaryDirectory.appendingPathComponent("mac-ws-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: tempRoot) }

    let merchantRepo = tempRoot.appendingPathComponent("dashboard-merchant", isDirectory: true)
    let clientRepo = tempRoot.appendingPathComponent("client", isDirectory: true)
    try FileManager.default.createDirectory(at: merchantRepo.appendingPathComponent(".git"), withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: clientRepo.appendingPathComponent(".git"), withIntermediateDirectories: true)

    let repos = MACPathUtils.discoverGitRepos(
        at: tempRoot.path,
        stagingJobs: ["HS-1/crypto-fusion/merchant", "HS-1/crypto-fusion/client"],
        prodJobs: ["PROD/crypto-fusion/merchant", "PROD/crypto-fusion/client"]
    )
    expect(repos.count == 2, "Expected 2 discovered Git repos, got \(repos.count)")
    let client = repos.first(where: { $0.name == "client" })
    let merchant = repos.first(where: { $0.name == "dashboard-merchant" })
    expect(client?.jenkinsJob == "HS-1/crypto-fusion/client", "Expected client staging job match")
    expect(client?.prodJenkinsJob == "PROD/crypto-fusion/client", "Expected client prod job match")
    expect(merchant?.jenkinsJob == "HS-1/crypto-fusion/merchant", "Expected dashboard-merchant staging job match")

    // Test discovery of git repos in extraDirs
    let tempExtra = FileManager.default.temporaryDirectory.appendingPathComponent("mac-extra-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: tempExtra) }
    let extraJenkinsRepo = tempExtra.appendingPathComponent("jenkins", isDirectory: true)
    try FileManager.default.createDirectory(at: extraJenkinsRepo.appendingPathComponent(".git"), withIntermediateDirectories: true)

    let reposWithExtra = MACPathUtils.discoverGitRepos(
        at: tempRoot.path,
        extraDirs: [extraJenkinsRepo.path],
        stagingJobs: ["HS-1/crypto-fusion/merchant", "HS-1/crypto-fusion/client", "HS-1/crypto-fusion/jenkins"],
        prodJobs: ["PROD/crypto-fusion/merchant", "PROD/crypto-fusion/client", "PROD/crypto-fusion/jenkins"]
    )
    expect(reposWithExtra.count == 3, "Expected 3 discovered Git repos including extraDirs, got \(reposWithExtra.count)")
    let jenkins = reposWithExtra.first(where: { $0.name == "jenkins" })
    expect(jenkins != nil, "Expected extraDirs repo 'jenkins' to be discovered")
    expect(jenkins?.path == (extraJenkinsRepo.path as NSString).standardizingPath, "Expected matching path for extraDirs repo")
    expect(jenkins?.jenkinsJob == "HS-1/crypto-fusion/jenkins", "Expected matched staging job for extraDirs repo")

    // Verify hasGitRepository detects level-1 subdirectory repos without requiring .git at workspace root
    expect(MACPathUtils.hasGitRepository(at: tempRoot.path, maxSubdirectoryLevels: 2) == true, "Expected level-1 subdirectory repos to pass hasGitRepository")

    // Verify 2-level subdirectory discovery & validation when .git is not at root or level 1
    let tempTwoLevel = FileManager.default.temporaryDirectory.appendingPathComponent("mac-ws-2lvl-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: tempTwoLevel) }
    let nestedWebRepo = tempTwoLevel.appendingPathComponent("packages/web-portal", isDirectory: true)
    let nestedApiRepo = tempTwoLevel.appendingPathComponent("services/api-core", isDirectory: true)
    try FileManager.default.createDirectory(at: nestedWebRepo.appendingPathComponent(".git"), withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: nestedApiRepo.appendingPathComponent(".git"), withIntermediateDirectories: true)

    expect(MACPathUtils.hasGitRepository(at: tempTwoLevel.path, maxSubdirectoryLevels: 1) == false, "No .git at root or level 1")
    expect(MACPathUtils.hasGitRepository(at: tempTwoLevel.path, maxSubdirectoryLevels: 2) == true, "Must detect .git at 2nd subdirectory level")

    let twoLevelRepos = MACPathUtils.discoverGitRepos(at: tempTwoLevel.path)
    expect(twoLevelRepos.count == 2, "Expected 2 repos discovered at 2nd subdirectory level, got \(twoLevelRepos.count)")
    expect(twoLevelRepos.contains(where: { $0.name == "web-portal" }), "Expected level-2 repo 'web-portal'")
    expect(twoLevelRepos.contains(where: { $0.name == "api-core" }), "Expected level-2 repo 'api-core'")

    // Empty folder with no .git up to 2 levels returns false
    let emptyFolder = FileManager.default.temporaryDirectory.appendingPathComponent("mac-empty-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: emptyFolder) }
    try FileManager.default.createDirectory(at: emptyFolder.appendingPathComponent("sub1/sub2"), withIntermediateDirectories: true)
    expect(MACPathUtils.hasGitRepository(at: emptyFolder.path, maxSubdirectoryLevels: 2) == false, "Empty folder without .git must return false")

    print("✓ Job list parsing & Git repository auto-discovery (1-level, 2-level & extraDirs) passed")
}

private func testConfigStoreRoundTrip() throws {
    let tempDataDir = FileManager.default.temporaryDirectory.appendingPathComponent("mac-cfg-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: tempDataDir) }

    let store = MACConfigFileStore(dataDir: tempDataDir)
    var cfg = MACConfig(
        agyBin: "/Users/test/.local/bin/agy",
        defaultModel: "gemini-3.8-flash-high",
        defaultModelLevel: "high",
        jenkins: MACJenkinsConfig(baseUrl: "https://jenkins.local", username: "username", apiToken: "secret-tok"),
        workspaces: [
            MACWorkspace(
                id: "payment-book",
                label: "PAYMENT BOOK",
                path: "/Users/test/code/payment_book",
                extraDirs: ["/Users/test/code/shared"],
                liveUrl: "https://staging.payment-book.com",
                prodLiveUrl: "https://payment-book.com",
                model: "gemini-3.8-flash-medium",
                modelLevel: "medium",
                environmentMode: "multi",
                jenkinsJobs: ["HS-1/pb/gate"],
                prodJenkinsJobs: ["PROD/pb/gate"],
                repos: [
                    MACRepo(name: "gate", path: "/Users/test/code/payment_book/gate", jenkinsJob: "HS-1/pb/gate", prodJenkinsJob: "PROD/pb/gate", deployEnabled: true)
                ]
            )
        ],
        telegramBotToken: "123456:TEST_TOKEN",
        allowedUserIds: ["104928374"],
        suspendedUsers: [
            MACSuspendedUser(
                userId: "998877",
                username: "badguy",
                firstName: "Bad Guy",
                suspendedAt: "2026-11-18T00:00:00Z",
                failedAttempts: 5,
                reason: "Exceeded 5 failed password attempts"
            )
        ],
        defaultHistoryCount: 20
    )
    try store.save(cfg)

    let perms = (try FileManager.default.attributesOfItem(atPath: store.configFileURL.path)[.posixPermissions] as? NSNumber)?.intValue ?? 0
    expect((perms & 0o777) == 0o600, "Expected 0600 permissions on config.json, got \(String(perms, radix: 8))")

    let reloaded = store.load()
    expect(reloaded.telegramBotToken == "123456:TEST_TOKEN", "Bot token round-trip")
    expect(reloaded.jenkins.baseUrl == "https://jenkins.local", "Jenkins URL round-trip")
    expect(reloaded.suspendedUsers.count == 1 && reloaded.suspendedUsers[0].userId == "998877", "Suspended users round-trip")
    expect(reloaded.workspaces.count == 1, "Workspace count round-trip")
    expect(reloaded.workspaces[0].environmentMode == "multi", "Multi environment mode preserved")
    expect(reloaded.workspaces[0].prodJenkinsJobs == ["PROD/pb/gate"], "Prod Jenkins jobs preserved")
    expect(reloaded.workspaces[0].prodLiveUrl == "https://payment-book.com", "Prod Live URL preserved")
    expect(reloaded.workspaces[0].extraDirs == ["/Users/test/code/shared"], "Extra paths preserved")

    // Switching to single mode keeps environmentMode == "single" while preserving production links & jobs for switching back to multi
    cfg.workspaces[0].repos[0].prodLiveUrl = "https://gate.payment-book.com"
    cfg.workspaces[0].environmentMode = "single"
    try store.save(cfg)
    var singleReloaded = store.load()
    expect(singleReloaded.workspaces[0].environmentMode == "single", "Explicit single environment mode must remain single even when repo prod fields exist")
    expect(singleReloaded.workspaces[0].prodJenkinsJobs == ["PROD/pb/gate"], "Single mode must preserve prodJenkinsJobs")
    expect(singleReloaded.workspaces[0].prodLiveUrl == "https://payment-book.com", "Single mode must preserve workspace prodLiveUrl")
    expect(singleReloaded.workspaces[0].repos[0].prodLiveUrl == "https://gate.payment-book.com", "Single mode must preserve repo prodLiveUrl")
    expect(singleReloaded.workspaces[0].repos[0].prodJenkinsJob == "PROD/pb/gate", "Single mode must preserve repo prodJenkinsJob")

    singleReloaded.workspaces[0].environmentMode = "multi"
    try store.save(singleReloaded)
    let multiRestored = store.load()
    expect(multiRestored.workspaces[0].environmentMode == "multi", "Switching back to multi preserves environmentMode")
    expect(multiRestored.workspaces[0].prodJenkinsJobs == ["PROD/pb/gate"], "Prod Jenkins jobs remain intact after switching back to multi")
    expect(multiRestored.workspaces[0].prodLiveUrl == "https://payment-book.com", "Workspace prodLiveUrl remains intact after switching back to multi")
    expect(multiRestored.workspaces[0].repos[0].prodLiveUrl == "https://gate.payment-book.com", "Repo prodLiveUrl remains intact after switching back to multi")
    expect(
        MACPathUtils.defaultBrainDir().hasSuffix(".gemini/antigravity-cli/brain"),
        "Expected defaultBrainDir to point to .gemini/antigravity-cli/brain, got \(MACPathUtils.defaultBrainDir())"
    )
    expect(
        singleReloaded.antigravityBrainDir == MACPathUtils.defaultBrainDir(),
        "Expected saved config to use CLI brain dir"
    )

    // Legacy Desktop IDE brain dir (.gemini/antigravity/brain) auto-migrates to CLI brain dir on load
    var legacyJsonCfg = singleReloaded
    legacyJsonCfg.antigravityBrainDir = MACPathUtils.legacyDesktopBrainDir()
    try store.save(legacyJsonCfg)
    let migratedReloaded = store.load()
    expect(
        migratedReloaded.antigravityBrainDir == MACPathUtils.defaultBrainDir(),
        "Expected legacy Desktop IDE brain dir to auto-migrate to .gemini/antigravity-cli/brain, got \(migratedReloaded.antigravityBrainDir)"
    )

    // Directory paths (like /opt/homebrew/bin or /usr/local/bin) must NOT be considered executable binaries
    expect(
        MACPathUtils.isExecutableAvailable("/opt/homebrew/bin") == false,
        "Directory path /opt/homebrew/bin must not be treated as executable binary"
    )
    expect(
        MACPathUtils.isExecutableAvailable("/usr/local/bin") == false,
        "Directory path /usr/local/bin must not be treated as executable binary"
    )

    // Uninstalled / non-resolvable default CLI paths must return empty string
    if !MACPathUtils.isExecutableAvailable("codex") {
        expect(MACPathUtils.defaultCodexBin() == "", "Uninstalled codex must return empty string")
    }
    if !MACPathUtils.isExecutableAvailable("cloud-code") {
        expect(MACPathUtils.defaultCloudCodeBin() == "", "Uninstalled cloud-code must return empty string")
    }

    // Corrupted or invalid directory paths in config.json must be cleaned up to empty string on load
    var dirInCfg = singleReloaded
    dirInCfg.aiderBin = "/opt/homebrew/bin"
    dirInCfg.codexBin = "codex"
    dirInCfg.cloudCodeBin = "cloud-code"
    try store.save(dirInCfg)
    let cleanedReloaded = store.load()
    expect(cleanedReloaded.aiderBin == "", "Invalid directory aiderBin must reset to empty string")
    if !MACPathUtils.isExecutableAvailable("codex") {
        expect(cleanedReloaded.codexBin == "", "Uninstalled codex must reset to empty string")
    }
    if !MACPathUtils.isExecutableAvailable("cloud-code") {
        expect(cleanedReloaded.cloudCodeBin == "", "Uninstalled cloud-code must reset to empty string")
    }
    print("✓ MACConfigFileStore atomic 0600 save/load round-trip & CLI brain dir migration passed")
}

private func testEngineModelFilteringAndEngineConfiguration() throws {
    let agyModels = MACModelOption.options(forEngine: "agy").map(\.id)
    expect(!agyModels.contains("gemini-3.8-flash"), "AGY must not list deprecated gemini-3.8-flash")
    expect(!agyModels.contains("gemini-4-argon"), "AGY must not list deprecated gemini-4-argon")
    expect(agyModels.contains("gemini-4-neon"), "AGY supports gemini-4-neon")
    expect(agyModels.contains("gemini-4-carbon"), "AGY supports gemini-4-carbon")
    expect(agyModels.contains("gemini-4-hydrogen"), "AGY supports gemini-4-hydrogen")
    expect(agyModels.contains("claude-opus-5-5"), "AGY supports claude-opus-5-5")
    expect(agyModels.contains("claude-sonnet-5-5"), "AGY supports claude-sonnet-5-5")
    expect(!agyModels.contains("openai-codex"), "AGY must not list openai-codex")
    expect(!agyModels.contains("gpt-oss-120b-medium"), "AGY must not list gpt-oss-120b-medium")

    let (neonFam, neonLvl, _, _) = MACModelOption.normalizeFamilyAndLevel(rawModel: "gemini-4-neon", rawLevel: "extra high")
    expect(neonFam == "gemini-4-neon" && neonLvl == "xhigh", "extra high maps to xhigh for neon")

    let (normFam, normLvl, _, _) = MACModelOption.normalizeFamilyAndLevel(rawModel: "gemini-4-hydrogen-xhigh", rawLevel: "")
    expect(normFam == "gemini-4-hydrogen" && normLvl == "xhigh", "hydrogen-xhigh suffix resolves to xhigh")

    let neonLevels = MACModelOption.supportedLevels(forModel: "gemini-4-neon")
    expect(neonLevels == ["low", "medium", "high", "xhigh"], "gemini-4-neon supports extra high (xhigh)")

    let carbonLevels = MACModelOption.supportedLevels(forModel: "gemini-4-carbon")
    expect(carbonLevels == ["low", "medium", "high"], "gemini-4-carbon must NOT have xhigh")

    let (carbonFam, carbonLvl, _, _) = MACModelOption.normalizeFamilyAndLevel(rawModel: "gemini-4-carbon", rawLevel: "extra high")
    expect(carbonFam == "gemini-4-carbon" && carbonLvl == "high", "extra high automatically falls back to high for models without xhigh")

    let codexModels = MACModelOption.options(forEngine: "codex").map(\.id)
    expect(codexModels.contains("openai-codex"), "Codex supports openai-codex")
    expect(codexModels.contains("o3-mini"), "Codex supports o3-mini")
    expect(!codexModels.contains("gemini-4-hydrogen"), "Codex must not list gemini-4-hydrogen")

    let aiderModels = MACModelOption.options(forEngine: "aider").map(\.id)
    expect(aiderModels.contains("claude-3-7-sonnet"), "Aider supports claude-3-7-sonnet")
    expect(aiderModels.contains("deepseek-reasoner"), "Aider supports deepseek-reasoner")
    expect(!aiderModels.contains("gemini-4-hydrogen"), "Aider must not list gemini-4-hydrogen")

    let directApiModels = MACModelOption.options(forEngine: "direct-api").map(\.id)
    expect(directApiModels.contains("deepseek-chat"), "Direct API supports deepseek-chat")
    expect(directApiModels.contains("gpt-oss-120b-medium"), "Direct API supports gpt-oss-120b-medium")
    expect(!directApiModels.contains("gemini-4-hydrogen"), "Direct API must not list gemini-4-hydrogen")

    // Verify App default model is Orchestrator with medium effort
    var cfg = MACConfig()
    expect(cfg.defaultModel == "gemini-pro-orchestrator", "App default model must be gemini-pro-orchestrator")
    expect(cfg.defaultModelLevel == "medium", "App default effort must be medium")
    let (emptyDefFam, emptyDefLvl, emptyDefId, emptyDefLabel) = MACModelOption.normalizeFamilyAndLevel(rawModel: "", rawLevel: "")
    expect(
        emptyDefFam == "gemini-pro-orchestrator" && emptyDefLvl == "medium" && emptyDefId == "gemini-pro-orchestrator" && emptyDefLabel == "Orchestrator (medium)",
        "Empty model/level fallback resolves to Orchestrator (medium)"
    )

    // Verify configStore persists agyModels catalog cleanly across save/load
    cfg.agyModels = [
        MACModelOption(id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", tiered: true, tieredLevels: ["low", "medium", "high", "xhigh"]),
        MACModelOption(id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", tiered: true, tieredLevels: ["low", "medium", "high"])
    ]
    let tempCatalogDir = FileManager.default.temporaryDirectory.appendingPathComponent("mac-agy-catalog-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: tempCatalogDir) }
    let catalogStore = MACConfigFileStore(dataDir: tempCatalogDir)
    try catalogStore.save(cfg)
    let loadedCatalogCfg = catalogStore.load()
    expect(loadedCatalogCfg.agyModels == cfg.agyModels, "configStore must persist agyModels catalog & effort tiers")

    cfg.deepseekApiKey = "sk-test"
    expect(cfg.isDirectApiConfigured, "isDirectApiConfigured true when deepseekApiKey is set")
    expect(cfg.isEngineConfigured("direct-api"), "isEngineConfigured true for direct-api")

    cfg.deepseekApiKey = ""
    expect(!cfg.isDirectApiConfigured, "isDirectApiConfigured false when no keys are set")
    expect(!cfg.isEngineConfigured("direct-api"), "isEngineConfigured false for direct-api")

    print("✓ Execution Engine model filtering and engine configuration checks passed")
}

private func testSleepPreventerAndLaunchAgent() throws {
    let preventer = SleepPreventer()
    expect(!preventer.isPreventingSleep, "Initially not preventing sleep")
    let acquired = preventer.acquire(reason: "MAC Unit Test Awake Check")
    expect(acquired && preventer.isPreventingSleep, "Expected SleepPreventer.acquire() to prevent Mac sleep")
    preventer.release()
    // Give caffeinate child a moment to exit after terminate()
    Thread.sleep(forTimeInterval: 0.1)
    expect(!preventer.isPreventingSleep, "Expected SleepPreventer.release() to allow Mac sleep again")

    let tempLaunchDir = FileManager.default.temporaryDirectory.appendingPathComponent("mac-la-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: tempLaunchDir) }

    let manager = LaunchAtLoginManager(
        launchAgentsDirectory: tempLaunchDir,
        executablePathProvider: { "/Applications/MAC.app/Contents/MacOS/MAC" }
    )
    expect(!manager.isEnabled, "Launch agent initially absent")
    try manager.setEnabled(true)
    expect(manager.isEnabled, "Launch agent enabled")
    let plistData = try Data(contentsOf: manager.plistURL)
    let plist = try PropertyListSerialization.propertyList(from: plistData, format: nil) as? [String: Any]
    expect(plist?["Label"] as? String == "com.domonk.mac", "LaunchAgent Label check")
    expect(plist?["RunAtLoad"] as? Bool == true, "LaunchAgent RunAtLoad check")
    let keepAlive = plist?["KeepAlive"] as? [String: Any]
    expect(keepAlive?["SuccessfulExit"] as? Bool == false, "LaunchAgent KeepAlive SuccessfulExit=false check")
    let associatedBundles = plist?["AssociatedBundleIdentifiers"] as? [String]
    expect(associatedBundles?.isEmpty == false, "LaunchAgent AssociatedBundleIdentifiers check")
    try manager.setEnabled(false)
    expect(!manager.isEnabled, "Launch agent removed when disabled")

    final class MockMainAppLoginItemController: MainAppLoginItemControlling {
        var status: SMAppService.Status = .notRegistered
        var registerCalls = 0
        var unregisterCalls = 0

        func register() throws {
            registerCalls += 1
            status = .enabled
        }

        func unregister() throws {
            unregisterCalls += 1
            status = .notRegistered
        }
    }

    let mockController = MockMainAppLoginItemController()
    var bootedOutLabels: [String] = []
    let mainAppManager = LaunchAtLoginManager(
        launchAgentsDirectory: tempLaunchDir,
        executablePathProvider: { "/Applications/mac.app/Contents/MacOS/MAC" },
        mainAppController: mockController,
        usesMainAppService: true,
        bootoutHandler: { label in bootedOutLabels.append(label) }
    )

    // Pre-create a legacy LaunchAgent plist to verify migration boots it out and removes it.
    try FileManager.default.createDirectory(at: tempLaunchDir, withIntermediateDirectories: true)
    try Data("legacy-plist".utf8).write(to: mainAppManager.plistURL)
    expect(FileManager.default.fileExists(atPath: mainAppManager.plistURL.path), "Legacy plist seeded")

    let suiteName = "com.domonk.mac.test.\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: suiteName)!
    defaults.removePersistentDomain(forName: suiteName)
    defer { defaults.removePersistentDomain(forName: suiteName) }

    mainAppManager.ensureDefaultEnabledOnFirstLaunch(defaults: defaults, ignoreDisableEnvironment: true)
    expect(mockController.registerCalls == 1, "MainApp login item registered on first launch")
    expect(mainAppManager.isEnabled, "MainApp login item reports enabled")
    expect(!FileManager.default.fileExists(atPath: mainAppManager.plistURL.path), "Legacy LaunchAgent plist removed after migration")
    expect(bootedOutLabels == ["gui/\(getuid())/\(LaunchAtLoginManager.agentLabel)"], "Legacy LaunchAgent booted out on migration")
    expect(defaults.bool(forKey: LaunchAtLoginManager.migratedMainAppDefaultsKey), "Migration defaults flag persisted")

    try mainAppManager.setEnabled(false)
    expect(mockController.unregisterCalls == 1, "MainApp login item unregistered when disabled")
    expect(!mainAppManager.isEnabled, "MainApp login item reports disabled after unregister")
    print("✓ SleepPreventer & LaunchAtLoginManager passed")
}

@MainActor
private func testMenuBarControllerAndBotLifecycle() throws {
    let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("mac-app-test-\(UUID().uuidString)", isDirectory: true)
    let runtimeDir = tempDir.appendingPathComponent("runtime", isDirectory: true)
    let srcDir = runtimeDir.appendingPathComponent("src", isDirectory: true)
    let dataDir = tempDir.appendingPathComponent("data", isDirectory: true)
    let launchDir = tempDir.appendingPathComponent("LaunchAgents", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    try FileManager.default.createDirectory(at: srcDir, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: dataDir, withIntermediateDirectories: true)

    // Write a lightweight mock bot.mjs that reads the session password from stdin,
    // emits the startup banner with @mac_unit_bot, and stays alive until SIGTERM.
    let mockBotScript = """
    import readline from 'node:readline';
    const rl = readline.createInterface({ input: process.stdin });
    rl.once('line', (pw) => {
      if (!pw || !pw.trim()) process.exit(2);
      console.log('  Telegram Bot    : @mac_unit_bot (https://t.me/mac_unit_bot)');
      console.log('  Long-polling active. Open your bot in Telegram and send /start');
      setInterval(() => {}, 1000);
    });
    process.on('SIGTERM', () => process.exit(0));
    """
    try mockBotScript.write(to: srcDir.appendingPathComponent("bot.mjs"), atomically: true, encoding: .utf8)

    let store = MACConfigFileStore(dataDir: dataDir)
    try store.save(MACConfig(telegramBotToken: "999999:MOCK_TOKEN"))

    let launchMgr = LaunchAtLoginManager(
        launchAgentsDirectory: launchDir,
        executablePathProvider: { "/Applications/MAC.app/Contents/MacOS/MAC" }
    )
    let appState = MACAppState(
        dataDir: dataDir,
        runtimeRootURL: runtimeDir,
        sleepPreventer: SleepPreventer(),
        launchAtLoginManager: launchMgr
    )

    var promptedPasswords: [(Bool, String)] = []
    let controller = MACStatusBarController(
        appState: appState,
        isHeadlessTestMode: true,
        passwordProvider: { isRestart in
            let pw = isRestart ? "restart-pass-456" : "start-pass-123"
            promptedPasswords.append((isRestart, pw))
            return pw
        }
    )
    defer {
        controller.removeStatusItem()
    }

    expect(MACSettingsTab.allCases.map(\.rawValue) == [
        "Settings",
        "Workspaces",
        "Tutorial",
        "Logbook"
    ], "Expected 4 tabs in exact order: Settings, Workspaces, Tutorial, Logbook")
    expect(appState.selectedTab == .general, "Expected Settings as default first tab")
    expect(controller.openAppMenuItem.title == "Open App", "Menu has Open App")
    expect(controller.startMenuItem.title == "Start...", "Menu has Start...")
    expect(controller.restartMenuItem.title == "Restart...", "Menu has Restart...")
    expect(controller.stopMenuItem.title == "Stop", "Menu has Stop")
    expect(controller.aboutMenuItem.title == "About", "Menu has About")

    // Verify Restart... is placed in its own separate menu block after Start... / Stop
    let menuLayout = controller.menu.items.map { $0.isSeparatorItem ? "---" : $0.title }
    if let startIdx = menuLayout.firstIndex(of: "Start..."),
       let stopIdx = menuLayout.firstIndex(of: "Stop"),
       let restartIdx = menuLayout.firstIndex(of: "Restart..."),
       let launchIdx = menuLayout.firstIndex(of: "Launch at Startup") {
        expect(stopIdx == startIdx + 1, "Start... and Stop must be grouped together, got \(menuLayout)")
        expect(menuLayout[stopIdx + 1] == "---", "Separator must immediately follow Start.../Stop block, got \(menuLayout)")
        expect(restartIdx == stopIdx + 2, "Restart... must follow the separator after Start.../Stop, got \(menuLayout)")
        expect(menuLayout[restartIdx + 1] == "Check for Updates..." && menuLayout[restartIdx + 2] == "---" && launchIdx == restartIdx + 3, "Check for Updates... must immediately follow Restart... before the separator and Launch at Startup, got \(menuLayout)")
    } else {
        expect(false, "Expected Start..., Stop, Restart..., and Launch at Startup in status menu: \(menuLayout)")
    }

    // Verify Restart AI MAC dialog places Cancel on left and Restart AI MAC on right on the exact same horizontal line
    let restartDialog = PasswordPromptPanel.makeDialogController(isRestart: true, initialPassword: "prefilled-secret")
    restartDialog.panel.contentView?.layoutSubtreeIfNeeded()
    let cancelFrame = restartDialog.cancelButton.convert(restartDialog.cancelButton.bounds, to: nil)
    let confirmFrame = restartDialog.confirmButton.convert(restartDialog.confirmButton.bounds, to: nil)
    expect(restartDialog.cancelButton.title == "Cancel", "Dialog left button is Cancel")
    expect(restartDialog.confirmButton.title == "Restart AI MAC", "Dialog right button is Restart AI MAC")
    expect(abs(cancelFrame.midY - confirmFrame.midY) < 1.0, "Cancel and Restart AI MAC must be on the same horizontal line (midY \(cancelFrame.midY) vs \(confirmFrame.midY))")
    expect(cancelFrame.maxX <= confirmFrame.minX, "Cancel (\(cancelFrame.minX)..<\(cancelFrame.maxX)) must be to the left of Restart AI MAC (\(confirmFrame.minX)..<\(confirmFrame.maxX))")
    expect(restartDialog.secureField.stringValue == "prefilled-secret", "Restart dialog pre-fills existing session password")
    expect(controller.startMenuItem.isEnabled && !controller.stopMenuItem.isEnabled, "Initial menu enabled state")
    expect(controller.effectiveActivationPolicy == .accessory, "Expected initial effectiveActivationPolicy == .accessory (no Dock icon)")
    expect(NSApp.activationPolicy() == .accessory, "Expected test runner NSApp.activationPolicy() == .accessory")

    // Verify initial stopped status icon in menu bar
    let initialStoppedImg = controller.statusBarIconImage(for: .stopped)
    expect(initialStoppedImg != nil, "Expected stopped menu bar image present")
    expect(initialStoppedImg?.size.width == 42.0, "Expected stopped icon width 42 pt (pill badge)")
    expect(initialStoppedImg?.isTemplate == true, "Expected stopped icon to be monochrome template")

    // Verify Settings tracks .regular for mac.app while NEVER promoting the bare MACAppTests binary into the macOS Dock!
    controller.handleOpenAppClicked()
    expect(controller.settingsWindow != nil, "Main app window created")
    expect(controller.settingsWindow?.isVisible == true, "Main app window visible")
    expect(controller.effectiveActivationPolicy == .regular, "Expected effectiveActivationPolicy == .regular when Settings is active")
    expect(NSApp.activationPolicy() == .accessory, "Bare MACAppTests binary must NEVER appear in the macOS Dock")
    expect(controller.settingsWindow?.level == .normal, "Expected window level == .normal so it behaves as a regular application and goes under when other apps are focused")
    expect(controller.settingsWindow?.hidesOnDeactivate == false, "Expected window hidesOnDeactivate == false")

    if let win = controller.settingsWindow {
        let shouldClose = controller.windowShouldClose(win)
        expect(shouldClose == false, "windowShouldClose intercepts close to keep menu bar alive")
    }
    expect(controller.settingsWindow?.isVisible == false, "Main app window hidden after clicking 'x'")
    expect(controller.effectiveActivationPolicy == .accessory, "Expected effectiveActivationPolicy == .accessory (no Dock icon) after clicking 'x'")
    expect(controller.statusItem.isVisible, "Expected menu bar icon next to clock to remain visible after clicking 'x'")

    // Verify About opens DOMONK Factory window with https://domonk.com link
    controller.handleAboutClicked()
    expect(controller.aboutWindow != nil && controller.aboutWindow?.isVisible == true, "Expected About window to open")
    expect(controller.aboutWindow?.title.contains("DOMONK Factory") == true, "Expected About window title to include DOMONK Factory")
    expect(MACStatusBarController.domonkFactoryURL.absoluteString == "https://domonk.com", "Expected DOMONK Factory link https://domonk.com")
    if let aboutWin = controller.aboutWindow {
        _ = controller.windowShouldClose(aboutWin)
    }

    // Trigger Start...
    controller.handleStartClicked()
    let startDeadline = Date().addingTimeInterval(4.0)
    while Date() < startDeadline {
        RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.05))
        if case .running(let username) = appState.status, username == "mac_unit_bot" {
            break
        }
    }

    expect(appState.status == .running(botUsername: "mac_unit_bot"), "Expected bot to reach .running(@mac_unit_bot), got \(appState.status)")
    expect(appState.isSleepPrevented, "Expected Mac sleep prevention active while running")
    expect(!controller.startMenuItem.isEnabled && controller.restartMenuItem.isEnabled && controller.stopMenuItem.isEnabled, "Running menu item states")
    expect(promptedPasswords.count == 1 && promptedPasswords[0].0 == false, "Start prompted for password")

    // Verify menu bar button has green dot when running (started)
    let runningImg = controller.statusBarIconImage(for: appState.status)
    expect(runningImg != nil, "Expected running status image present")
    expect(runningImg?.size.width == 53.0, "Expected running icon width 53 pt with green dot in front")
    expect(runningImg?.isTemplate == false, "Expected running icon to NOT be template so green color is preserved")
    expect(controller.statusItem.button?.image?.size.width == 53.0, "Status bar button image updated to 53 pt with green dot")

    // Verify opening and closing ('x') the app window while running keeps the bot turned on in menu bar with no Dock icon
    controller.openApp(tab: .liveActivity)
    expect(controller.effectiveActivationPolicy == .regular, "Dock icon policy active while window open")
    expect(NSApp.activationPolicy() == .accessory, "Bare MACAppTests binary stays hidden from macOS Dock")
    controller.closeAppWindowToMenuBar()
    expect(controller.effectiveActivationPolicy == .accessory, "Dock icon policy removed when window closed")
    expect(appState.status == .running(botUsername: "mac_unit_bot"), "Bot stays turned on in menu bar after window close")
    expect(appState.isSleepPrevented, "Sleep prevention stays active after window close")

    // Trigger Restart...
    controller.handleRestartClicked()
    let restartDeadline = Date().addingTimeInterval(4.0)
    while Date() < restartDeadline {
        RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.05))
        if case .running(let username) = appState.status, username == "mac_unit_bot" {
            break
        }
    }
    expect(appState.status == .running(botUsername: "mac_unit_bot"), "Expected bot running after Restart...")
    expect(promptedPasswords.count == 2 && promptedPasswords[1].0 == true, "Restart prompted for new password")

    // Verify that log lines containing "Fatal startup error:" inside code or diffs do not erroneously flip .running to .error
    appState.processLogChunkForTesting("let reason = rawLine.components(separatedBy: \"Fatal startup error:\").last?.trimmingCharacters(in: .whitespaces) ?? \"Startup failed\"\n")
    expect(appState.status == .running(botUsername: "mac_unit_bot"), "Code diff containing 'Fatal startup error:' must not change status to error while running")

    // Verify accidental echo while running is ignored
    appState.processLogChunkForTesting("[bot] Fatal startup error: something bad\n")
    expect(appState.status == .running(botUsername: "mac_unit_bot"), "Echoed fatal startup error line must not change status to error when bot is already running")

    // Trigger Stop
    controller.handleStopClicked()
    expect(appState.status == .stopped, "Expected status == .stopped after Stop")
    expect(!appState.isSleepPrevented, "Expected sleep prevention released after Stop")
    expect(controller.startMenuItem.isEnabled && !controller.stopMenuItem.isEnabled, "Stopped menu item states")

    // When stopped/starting, non-prefixed lines must not trigger error
    appState.processLogChunkForTesting("+ let err = \"Fatal startup error: not a real error\"\n")
    expect(appState.status == .stopped, "Non-prefixed diff line must not trigger error during startup/stopped")

    // Genuine startup error with prefix triggers .error
    appState.processLogChunkForTesting("[bot] Fatal startup error: Invalid Telegram bot token\n")
    if case .error(let reason) = appState.status {
        expect(reason == "Invalid Telegram bot token", "Expected extracted error reason, got \(reason)")
    } else {
        expect(false, "Expected .error status after genuine startup error, got \(appState.status)")
    }
    appState.status = .stopped

    // Multi-monitor display confinement & safe menu update verification
    let confinement = controller.confinementRect(for: controller.menu, on: NSScreen.main)
    expect(confinement != .zero, "Expected non-zero confinementRect for status menu on multi-display setup")

    // Test top boundary near clock on every available screen (including edge coordinates)
    for screen in NSScreen.screens {
        let topClockEdge = NSPoint(x: screen.frame.maxX - 10, y: screen.frame.maxY)
        let resolvedScreen = controller.targetScreenForMenu(at: topClockEdge)
        expect(resolvedScreen == screen, "Expected top-edge menu click on screen \(screen.frame) to resolve to itself")

        let overshootPoint = NSPoint(x: screen.frame.maxX - 10, y: screen.frame.maxY + 2)
        let resolvedOvershoot = controller.targetScreenForMenu(at: overshootPoint)
        expect(resolvedOvershoot != nil, "Expected tolerance-handled click above screen top boundary to resolve to a display")
    }

    // Verify log revision tracking, buffer limits, batch logs, and clearLogs behavior
    let initialCount = appState.logLines.count
    let initialRev = appState.logRevision
    appState.appendLog("Sample log line 1")
    expect(appState.logRevision == initialRev + 1, "appendLog increments logRevision")
    expect(appState.logLines.count == initialCount + 1, "logLines holds appended line")

    // Test buffer limit enforcement and trimming
    let origLimit = appState.maxLogLines
    appState.maxLogLines = 5
    for i in 1...10 {
        appState.appendLog("Overflow test line \(i)")
    }
    expect(appState.logLines.count == 5, "Expected logLines capped at maxLogLines (5), got \(appState.logLines.count)")
    expect(appState.logLines.last == "Overflow test line 10", "Latest line is preserved")
    expect(appState.logLines.first == "Overflow test line 6", "Oldest excess lines trimmed")
    expect(appState.logStartSequence > 0, "logStartSequence tracks trimmed offset")

    // Test batch appendLogs
    let revBeforeBatch = appState.logRevision
    appState.appendLogs(["Batch line 1", "Batch line 2", "Batch line 3"])
    expect(appState.logRevision == revBeforeBatch + 1, "appendLogs increments logRevision once for batch")
    expect(appState.logLines.count == 5, "Buffer remains capped at 5 after batch append")
    expect(appState.logLines.last == "Batch line 3", "Latest batch item preserved")

    appState.clearLogs()
    expect(appState.logRevision == revBeforeBatch + 2, "clearLogs increments logRevision")
    expect(appState.logLines.isEmpty, "clearLogs clears all logLines")
    expect(appState.logStartSequence == 0, "clearLogs resets sequence offset")

    // Restore original buffer limit
    appState.maxLogLines = origLimit
    expect(!appState.status.isRunningOrStarting, "Stopped bot state reflects isRunningOrStarting == false")

    controller.menuNeedsUpdate(controller.menu)
    controller.menuWillOpen(controller.menu)
    expect(controller.startMenuItem.isEnabled, "Menu update reflects current stopped state")
    print("✓ MACStatusBarController Start / Restart / Stop + Password Prompt + Sleep Prevention passed")
}

@MainActor
func testResourceMonitorAndMetrics() throws {
    let metricsMB = MACProcessMetrics(cpuPercent: 12.34, memoryMB: 48.5)
    expect(metricsMB.formattedCPU == "12.3%", "formattedCPU formats 1 decimal place")
    expect(metricsMB.formattedMemory == "48.5 MB", "formattedMemory formats in MB")

    let metricsGB = MACProcessMetrics(cpuPercent: -2.0, memoryMB: 1536.0)
    expect(metricsGB.formattedCPU == "0.0%", "formattedCPU clamps negative values to 0.0%")
    expect(metricsGB.formattedMemory == "1.50 GB", "formattedMemory formats in GB when >= 1024 MB")

    let monitor = MACResourceMonitor()
    monitor.sample(botPid: nil)
    expect(monitor.appMetrics.memoryMB > 0.0, "App host process resident memory should be > 0 MB")
    expect(monitor.botMetrics.memoryMB == 0.0, "Bot memory is 0 when stopped")
    expect(monitor.agentMetrics.memoryMB == 0.0, "Agent memory is 0 when no bot process running")
    expect(monitor.activeAgentProcessCount == 0, "No active agent subprocesses when bot is nil")

    // Start & Stop cycle
    monitor.start { nil }
    monitor.stop()

    // Test child process discovery under a parent process
    let childProc = Process()
    childProc.executableURL = URL(fileURLWithPath: "/bin/sleep")
    childProc.arguments = ["2"]
    try childProc.run()
    monitor.sample(botPid: getpid())
    expect(monitor.activeAgentProcessCount >= 1, "Child process correctly discovered without byte-division truncation")
    expect(monitor.agentMetrics.memoryMB > 0.0, "Child process resident memory reported")
    childProc.terminate()

    print("✓ MACResourceMonitor process sampling and metrics formatting passed")
}

@MainActor
private func testConfigExportImportAndCrypto() throws {
    let plainData = "{\"telegramBotToken\":\"12345:TOKEN\",\"agentEngine\":\"agy\"}".data(using: .utf8)!
    let password = "superSecretPassword123"

    let encryptedPayload = try MACConfigCrypto.encrypt(data: plainData, password: password)
    expect(encryptedPayload.count > 44, "Encrypted payload must contain salt, nonce, ciphertext, and tag")

    let decryptedData = try MACConfigCrypto.decrypt(data: encryptedPayload, password: password)
    expect(decryptedData == plainData, "Decrypted data must match original plaintext")

    // Wrong password must throw
    var wrongPasswordThrew = false
    do {
        _ = try MACConfigCrypto.decrypt(data: encryptedPayload, password: "wrongPassword")
    } catch {
        wrongPasswordThrew = true
    }
    expect(wrongPasswordThrew, "Decryption with wrong password must fail")

    // Verify message history payload structure in export
    let sampleExportDict: [String: Any] = [
        "format": "ai-mac-config",
        "version": 1,
        "exportedAt": "2026-11-27T04:40:00Z",
        "config": ["defaultModel": "gemini-3.8-flash"],
        "messageHistory": [
            "workspaces": [
                "pb": [
                    "history": [["id": "turn-1", "prompt": "Hello world"]]
                ]
            ]
        ]
    ]
    let jsonExportData = try JSONSerialization.data(withJSONObject: sampleExportDict)
    let encExport = try MACConfigCrypto.encrypt(data: jsonExportData, password: "pw")
    let decExport = try MACConfigCrypto.decrypt(data: encExport, password: "pw")
    let parsedDec = try JSONSerialization.jsonObject(with: decExport) as? [String: Any]
    expect(parsedDec?["format"] as? String == "ai-mac-config", "Export format must be ai-mac-config")
    let histObj = parsedDec?["messageHistory"] as? [String: Any]
    expect(histObj != nil, "messageHistory must be present when included")

    // Verify MACExportAccessoryView rendering, flipped coords, intrinsic sizes, and toggle states
    let accessory = MACExportAccessoryView()
    expect(accessory.isFlipped == true, "Accessory view must be flipped for proper top-to-bottom layout")
    expect(accessory.wantsLayer == true, "Accessory view must be layer-backed")
    expect(!accessory.historyCheckbox.isHidden && accessory.historyCheckbox.state == .off, "History checkbox visible and initially unchecked")
    expect(!accessory.encryptCheckbox.isHidden && accessory.encryptCheckbox.state == .off, "Encrypt checkbox visible and initially unchecked")
    expect(accessory.passwordField.isHidden && accessory.confirmField.isHidden, "Password fields initially hidden")
    expect(accessory.intrinsicContentSize.height == 60, "Initial unencrypted accessory height is 60 pt")

    accessory.encryptCheckbox.state = .on
    accessory.handleCheckboxChanged()
    expect(!accessory.passwordField.isHidden && !accessory.confirmField.isHidden, "Password fields visible when encrypt checked")
    expect(accessory.intrinsicContentSize.height == 122, "Encrypted accessory height is 122 pt")

    accessory.encryptCheckbox.state = .off
    accessory.handleCheckboxChanged()
    expect(accessory.passwordField.isHidden && accessory.confirmField.isHidden, "Password fields hidden when encrypt unchecked")
    expect(accessory.intrinsicContentSize.height == 60, "Accessory height returns to 60 pt when unencrypted")

    accessory.layout()
    expect(accessory.historyCheckbox.frame.width > 0 && accessory.historyCheckbox.frame.height > 0, "History checkbox frame non-zero after layout")
    expect(accessory.encryptCheckbox.frame.width > 0 && accessory.encryptCheckbox.frame.height > 0, "Encrypt checkbox frame non-zero after layout")

    print("✓ MACConfigCrypto AES-GCM encryption & MACExportAccessoryView Auto Layout passed")
}

private func testWorkspaceDetailTabsAndTimelineHistory() throws {
    // 1. Verify 5 tabs exist with General as default and Work History as latest tab
    expect(
        WorkspaceDetailTab.allCases.map(\.rawValue) == ["General", "AI Engine & Model", "CI/CD", "Repositories", "Work History"],
        "Expected 5 tabs: General, AI Engine & Model, CI/CD, Repositories, Work History"
    )
    expect(WorkspaceDetailTab.general.rawValue == "General", "General tab title")
    expect(WorkspaceDetailTab.aiEngineModel.rawValue == "AI Engine & Model", "AI Engine & Model tab title")
    expect(WorkspaceDetailTab.cicd.rawValue == "CI/CD", "CI/CD tab title")
    expect(WorkspaceDetailTab.repositories.rawValue == "Repositories", "Repositories tab title")
    expect(WorkspaceDetailTab.history.rawValue == "Work History", "Work History tab title")
    expect(WorkspaceDetailTab.general.showsDeleteWorkspaceButton == true, "Delete button visible in General tab")
    expect(WorkspaceDetailTab.aiEngineModel.showsDeleteWorkspaceButton == false, "Delete button hidden in AI Engine & Model tab")
    expect(WorkspaceDetailTab.cicd.showsDeleteWorkspaceButton == false, "Delete button hidden in CI/CD tab")
    expect(WorkspaceDetailTab.repositories.showsDeleteWorkspaceButton == false, "Delete button hidden in Repositories tab")
    expect(WorkspaceDetailTab.history.showsDeleteWorkspaceButton == false, "Delete button hidden in Work History tab")

    // 2. Test Timeline loader from sample state.json
    let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("mac-timeline-test-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)

    let sampleStateJSON = """
    {
      "workspaces": {
        "payment-book": {
          "activeTurn": {
            "id": "turn-active-123",
            "createdAt": "2026-11-26T22:00:00.000Z",
            "prompt": "Fix payment expiration redirect bug",
            "user": "@maksimsge",
            "commits": [
              {
                "repoName": "backend",
                "branch": "master",
                "shortSha": "abc1234",
                "commitMessage": "fix: redirect to payment page",
                "changedFiles": ["src/routes/payment.ts", "src/services/pay.ts"]
              }
            ]
          },
          "messageQueue": [
            {
              "id": "q-1",
              "queueNumber": 1,
              "text": "Update footer copyright year to 2026",
              "user": "@maksimsge",
              "queuedAt": "2026-11-26T22:05:00.000Z",
              "photos": [
                {
                  "path": "/tmp/payment-book/uploads/queued-shot.jpg",
                  "fileName": "queued-shot.jpg",
                  "originalName": "footer-spec.jpg"
                }
              ]
            },
            {
              "id": "q-2",
              "queueNumber": 2,
              "text": "Second later queued request",
              "user": "@maksimsge",
              "queuedAt": "2026-11-26T22:10:00.000Z",
              "photos": []
            }
          ],
          "history": [
            {
              "id": "turn-hist-1",
              "createdAt": "2026-11-26T21:00:00.000Z",
              "finishedAt": "2026-11-26T21:02:30.000Z",
              "prompt": "Add dark mode toggle to navigation bar",
              "user": "@maksimsge",
              "outcome": "CONFIRMED",
              "attachments": [
                {
                  "path": "/tmp/payment-book/uploads/nav-mockup.png",
                  "fileName": "nav-mockup.png",
                  "originalName": "nav-mockup.png"
                }
              ],
              "commits": [
                {
                  "repoName": "frontend",
                  "branch": "master",
                  "shortSha": "def5678",
                  "commitMessage": "feat: dark mode toggle",
                  "changedFiles": ["src/components/Nav.tsx", "src/styles/theme.css"]
                }
              ]
            },
            {
              "id": "turn-hist-2",
              "createdAt": "2026-11-26T20:00:00.000Z",
              "finishedAt": "2026-11-26T20:01:00.000Z",
              "prompt": "Revert bad commit",
              "user": "User",
              "outcome": "REVERTED"
            }
          ]
        }
      }
    }
    """
    let stateFile = tempDir.appendingPathComponent("state.json")
    try sampleStateJSON.write(to: stateFile, atomically: true, encoding: .utf8)

    let ws = MACWorkspace(id: "payment-book", label: "PAYMENT BOOK", path: "/tmp/payment-book")
    let items = MACWorkspaceTimelineReader.loadTimeline(workspace: ws, dataDir: tempDir)

    expect(items.count == 5, "Expected 5 timeline items (2 queued + 1 working + 2 history), got \(items.count)")
    // Queued messages must be before working messages as they will execute later
    expect(items[0].status == .queued(2), "First item is latest queued message (#2, will execute later)")
    expect(items[0].message == "Second later queued request", "Queued #2 prompt matches")

    expect(items[1].status == .queued(1), "Second item is earlier queued message (#1)")
    expect(items[1].message == "Update footer copyright year to 2026", "Queued #1 prompt matches")
    expect(items[1].attachments.count == 1, "Queued #1 parsed dictionary photo attachment")
    expect(items[1].attachments[0].displayName == "footer-spec.jpg", "Queued #1 attachment displayName matches")

    expect(items[2].status == .working, "Third item is active working turn (executing now)")
    expect(items[2].user == "@maksimsge", "User is @maksimsge")
    expect(items[2].message == "Fix payment expiration redirect bug", "Prompt matches")
    expect(items[2].files.contains("src/routes/payment.ts"), "Files extracted from commits")
    expect(items[2].resultLabel == "Working...", "Result label is Working...")

    expect(items[3].status == .success, "Fourth item is success history")
    expect(items[3].resultLabel == "Success", "Fourth item result is Success")
    expect(items[3].elapsedTime == "2m 30s", "Elapsed time calculated accurately as 2m 30s, got \(items[3].elapsedTime)")
    expect(items[3].files.count == 2, "Files count is 2")
    expect(items[3].attachments.count == 1, "History item parsed attached file")
    expect(items[3].totalFileCount == 3, "Total file count combines 1 attachment + 2 modified files")

    expect(items[4].status == .failed, "Fifth item is failed/reverted")
    expect(items[4].resultLabel == "Reverted", "Fifth item result is Reverted")
    expect(items[4].user == "@maksimsge", "Generic 'User' must be resolved to real username '@maksimsge'")

    // Test limit parameter on history
    let limitedItems = MACWorkspaceTimelineReader.loadTimeline(workspace: ws, dataDir: tempDir, limit: 1)
    expect(limitedItems.count == 4, "Expected 4 items with limit 1 (1 working + 2 queued + 1 history), got \(limitedItems.count)")

    // Test working-agent status detection (green dot vs gray dot in Workspaces sidebar)
    let workingStateJSON = """
    {
      "workspaces": {
        "pb": {
          "phase": "RUNNING_AGENT",
          "activeTurn": { "id": "t-1", "prompt": "Working now" }
        },
        "ai-portfolio": {
          "phase": "AWAITING_COMMIT_CHOICE",
          "activeTurn": { "id": "t-2", "prompt": "Finished waiting commit" }
        },
        "queued-ws": {
          "phase": "IDLE",
          "messageQueue": [{ "id": "q-pending-1", "text": "Pending queued request" }]
        },
        "dai": {
          "phase": "IDLE"
        }
      }
    }
    """
    let workingDir = tempDir.appendingPathComponent("working-dot-check", isDirectory: true)
    try FileManager.default.createDirectory(at: workingDir, withIntermediateDirectories: true)
    try workingStateJSON.write(to: workingDir.appendingPathComponent("state.json"), atomically: true, encoding: .utf8)

    let wsWorking = MACWorkspace(id: "payment-book", label: "PAYMENT BOOK", path: "/Users/test/code/domonk/pb")
    let wsAwaitingCommit = MACWorkspace(id: "ai-portfolio", label: "AI Portfolio", path: "/Users/test/code/domonk/madmicrowave")
    let wsQueuedOnly = MACWorkspace(id: "queued-ws", label: "Queued WS", path: "/Users/test/code/domonk/queued-ws")
    let wsIdle = MACWorkspace(id: "dai", label: "DAI", path: "/Users/test/code/domonk/factory")

    let activeIds = MACWorkspaceTimelineReader.workingWorkspaceIds(
        workspaces: [wsWorking, wsAwaitingCommit, wsQueuedOnly, wsIdle],
        dataDir: workingDir
    )
    expect(
        activeIds == Set(["payment-book", "ai-portfolio", "queued-ws"]),
        "RUNNING_AGENT, AWAITING_COMMIT_CHOICE, and queued workspaces must show green active dot, got \(activeIds)"
    )
    expect(MACWorkspaceTimelineReader.isAgentWorking(workspace: wsWorking, dataDir: workingDir) == true, "RUNNING_AGENT workspace shows green dot")
    expect(MACWorkspaceTimelineReader.isAgentWorking(workspace: wsAwaitingCommit, dataDir: workingDir) == true, "AWAITING_COMMIT_CHOICE pending workspace shows green dot")
    expect(MACWorkspaceTimelineReader.isAgentWorking(workspace: wsQueuedOnly, dataDir: workingDir) == true, "Queued pending message workspace shows green dot")
    expect(MACWorkspaceTimelineReader.isAgentWorking(workspace: wsIdle, dataDir: workingDir) == false, "IDLE workspace with no pending messages shows gray dot")
    expect(MACWorkspaceTimelineReader.isAgentActivelyExecuting(["phase": "RUNNING_AGENT"]) == true, "isAgentActivelyExecuting true for RUNNING_AGENT")
    expect(MACWorkspaceTimelineReader.isAgentActivelyExecuting(["phase": "AWAITING_COMMIT_CHOICE"]) == false, "isAgentActivelyExecuting false when awaiting commit")

    // 3. Test WorkspaceTimelineVM auto-refresh countdown, tick, and reset behavior, plus historyLimit buffer options
    let timelineVM = WorkspaceTimelineVM()
    expect(timelineVM.autoRefreshSecondsRemaining == 60, "Initial countdown is 60s")
    expect(timelineVM.historyLimit == 100, "Default history limit is 100")
    expect(WorkspaceTimelineVM.allowedLimits == [100, 500, 1000, 3000], "Allowed history buffer limits are 100, 500, 1000, 3000")

    timelineVM.setHistoryLimit(500)
    expect(timelineVM.historyLimit == 500, "History limit updated to 500")
    expect(UserDefaults.standard.integer(forKey: "MACWorkHistoryLimit") == 500, "Persisted 500 to UserDefaults")

    timelineVM.setHistoryLimit(3000)
    expect(timelineVM.historyLimit == 3000, "History limit updated to 3000")

    timelineVM.setHistoryLimit(9999)
    expect(timelineVM.historyLimit == 100, "Disallowed limit falls back to default 100")

    timelineVM.setHistoryLimit(100)
    expect(timelineVM.historyLimit == 100, "History limit reset to 100")

    var refreshTriggered = false
    timelineVM.tick { refreshTriggered = true }
    expect(timelineVM.autoRefreshSecondsRemaining == 59, "First tick decrements to 59s")
    expect(!refreshTriggered, "Refresh not triggered yet at 59s")

    timelineVM.resetCountdown()
    expect(timelineVM.autoRefreshSecondsRemaining == 60, "resetCountdown resets back to 60s")
    expect(timelineVM.formattedAutoRefreshCountdown == "60", "60s formatted as 60")

    timelineVM.autoRefreshSecondsRemaining = 9
    expect(timelineVM.formattedAutoRefreshCountdown == "09", "9s zero-padded as 09")
    timelineVM.autoRefreshSecondsRemaining = 3
    expect(timelineVM.formattedAutoRefreshCountdown == "03", "3s zero-padded as 03")
    timelineVM.autoRefreshSecondsRemaining = 2
    expect(timelineVM.formattedAutoRefreshCountdown == "02", "2s zero-padded as 02")
    timelineVM.autoRefreshSecondsRemaining = 1
    expect(timelineVM.formattedAutoRefreshCountdown == "01", "1s zero-padded as 01")
    timelineVM.tick { refreshTriggered = true }
    expect(timelineVM.autoRefreshSecondsRemaining == 60, "Tick from 1 resets countdown to 60s")
    expect(timelineVM.formattedAutoRefreshCountdown == "60", "Reset countdown formatted as 60")
    expect(refreshTriggered, "Automatic refresh triggered when counter reaches 0")

    timelineVM.startAutoRefresh {}
    timelineVM.stopAutoRefresh()

    // 4. Test File resolution and FilePreviewItem
    let testRepoDir = tempDir.appendingPathComponent("backend", isDirectory: true)
    let testFileDir = testRepoDir.appendingPathComponent("src/routes", isDirectory: true)
    try FileManager.default.createDirectory(at: testFileDir, withIntermediateDirectories: true)
    let testFile = testFileDir.appendingPathComponent("payment.ts")
    try "export const payment = () => 'ok';\n".write(to: testFile, atomically: true, encoding: .utf8)

    let testRepo = MACRepo(name: "backend", path: testRepoDir.path)
    let wsWithRepo = MACWorkspace(id: "payment-book", label: "PAYMENT BOOK", path: tempDir.path, repos: [testRepo])

    let resolved = MACWorkspaceTimelineReader.resolveFilePath(file: "src/routes/payment.ts", workspace: wsWithRepo)
    expect(resolved == testFile.path, "Expected resolveFilePath to locate file inside repo directory")

    let previewItem = FilePreviewItem(relativePath: "src/routes/payment.ts", workspace: wsWithRepo)
    expect(previewItem.fileExists == true, "previewItem fileExists is true")
    expect(previewItem.content?.contains("export const payment") == true, "previewItem read content matches")
    expect(previewItem.fileName == "payment.ts", "previewItem fileName matches")
    expect(previewItem.isImage == false, "payment.ts is not image")

    print("✓ Workspace 2-tab layout (Settings & Work History) & Timeline 60s auto-refresh passed")
}

private func testGitRemoteWebURLAndMultiJobMapping() throws {
    // 1. Test Git remote URL conversions
    let githubSSH = "git@github.com:madmicrowave/mobile-agent-control.git"
    let githubHTTPS = "https://github.com/madmicrowave/mobile-agent-control.git"
    let gitlabSSH = "git@gitlab.com:org/subgroup/repo.git"
    let bitbucketSSH = "git@bitbucket.org:org/repo.git"
    let plainWeb = "https://github.com/madmicrowave/mobile-agent-control"

    expect(MACPathUtils.convertGitRemoteToWebURL(githubSSH)?.absoluteString == "https://github.com/madmicrowave/mobile-agent-control", "GitHub SSH conversion failed")
    expect(MACPathUtils.convertGitRemoteToWebURL(githubHTTPS)?.absoluteString == "https://github.com/madmicrowave/mobile-agent-control", "GitHub HTTPS conversion failed")
    expect(MACPathUtils.convertGitRemoteToWebURL(gitlabSSH)?.absoluteString == "https://gitlab.com/org/subgroup/repo", "GitLab SSH conversion failed")
    expect(MACPathUtils.convertGitRemoteToWebURL(bitbucketSSH)?.absoluteString == "https://bitbucket.org/org/repo", "Bitbucket SSH conversion failed")
    expect(MACPathUtils.convertGitRemoteToWebURL(plainWeb)?.absoluteString == "https://github.com/madmicrowave/mobile-agent-control", "Plain web URL conversion failed")

    // 2. Test Multi-Job mapping, CLI commands, and noOrigin on MACRepo
    let defaultRepo = MACRepo(name: "default-repo", path: "/test")
    expect(defaultRepo.noOrigin == false, "noOrigin default is false")

    let repo = MACRepo(
        name: "test-repo",
        path: "/Users/test/code/test-repo",
        jenkinsJobs: ["Job/Staging/api", "Job/Staging/worker"],
        prodJenkinsJobs: ["Job/Prod/api", "Job/Prod/worker"],
        stagingCommand: "bash build_staging.sh --arg=ooo",
        prodCommand: "bash deploy_prod.sh --arg=prod",
        noOrigin: true
    )
    expect(repo.jenkinsJobs.count == 2, "Expected 2 staging jobs")
    expect(repo.prodJenkinsJobs.count == 2, "Expected 2 prod jobs")
    expect(repo.jenkinsJob.contains("Job/Staging/api"), "jenkinsJob legacy string contains first job")
    expect(repo.deployEnabled == true, "Deploy enabled automatically when jobs present")
    expect(repo.stagingCommand == "bash build_staging.sh --arg=ooo", "Staging command set")
    expect(repo.prodCommand == "bash deploy_prod.sh --arg=prod", "Prod command set")
    expect(repo.noOrigin == true, "noOrigin flag set to true")

    let cliOnlyRepo = MACRepo(
        name: "jenkins",
        path: "/Users/test/code/jenkins-config",
        stagingCommand: "bash sync_staging.sh",
        prodCommand: "bash sync_prod.sh",
        noOrigin: true
    )
    expect(cliOnlyRepo.jenkinsJobs.isEmpty, "CLI-only repo has no Jenkins jobs")
    expect(cliOnlyRepo.deployEnabled == true, "CLI-only noOrigin repo auto-enables deployEnabled when CLI commands are present")

    // Test JSON roundtrip
    let encoder = JSONEncoder()
    let data = try encoder.encode(repo)
    let decoder = JSONDecoder()
    let decoded = try decoder.decode(MACRepo.self, from: data)
    expect(decoded.jenkinsJobs == ["Job/Staging/api", "Job/Staging/worker"], "Decoded jenkinsJobs match")
    expect(decoded.prodJenkinsJobs == ["Job/Prod/api", "Job/Prod/worker"], "Decoded prodJenkinsJobs match")
    expect(decoded.stagingCommand == "bash build_staging.sh --arg=ooo", "Decoded staging command matches")
    expect(decoded.prodCommand == "bash deploy_prod.sh --arg=prod", "Decoded prod command matches")
    expect(decoded.noOrigin == true, "Decoded noOrigin matches")

    // Test sanitizeJobList
    let rawDirtyJobs = ["Job/Staging/api, Job/Staging/worker", "Job/Staging/extra", "Job/Staging/api"]
    let sanitized = MACPathUtils.sanitizeJobList(rawDirtyJobs)
    expect(sanitized == ["Job/Staging/api", "Job/Staging/worker", "Job/Staging/extra"], "sanitizeJobList flattens comma separated entries and removes duplicates")

    // Test workspace decoding sanitization
    let wsJson = """
    {
        "id": "test-ws",
        "path": "/Users/test/code/test-ws",
        "jenkinsJobs": ["Job/A, Job/B", "Job/C"],
        "prodJenkinsJobs": ["Job/ProdA, Job/ProdB"]
    }
    """.data(using: .utf8)!
    let decodedWs = try decoder.decode(MACWorkspace.self, from: wsJson)
    expect(decodedWs.jenkinsJobs == ["Job/A", "Job/B", "Job/C"], "Workspace jenkinsJobs properly sanitized on decode")
    expect(decodedWs.prodJenkinsJobs == ["Job/ProdA", "Job/ProdB"], "Workspace prodJenkinsJobs properly sanitized on decode")

    print("✓ Git remote web URL conversion & multi-job repo mapping passed")
}

@MainActor
private func testAutoStartPersistenceAndBotWatchdogRecovery() throws {
    let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("mac-watchdog-test-\(UUID().uuidString)", isDirectory: true)
    let runtimeDir = tempDir.appendingPathComponent("runtime", isDirectory: true)
    let srcDir = runtimeDir.appendingPathComponent("src", isDirectory: true)
    let dataDir = tempDir.appendingPathComponent("data", isDirectory: true)
    let launchDir = tempDir.appendingPathComponent("LaunchAgents", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    try FileManager.default.createDirectory(at: srcDir, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: dataDir, withIntermediateDirectories: true)

    let crashMarkerPath = dataDir.appendingPathComponent("crash-once.flag").path
    let argsRecordPath = dataDir.appendingPathComponent("last-args.txt").path

    let mockWatchdogScript = """
    import fs from 'node:fs';
    import readline from 'node:readline';
    const rl = readline.createInterface({ input: process.stdin });
    rl.once('line', (pw) => {
      if (!pw || !pw.trim()) process.exit(2);
      fs.writeFileSync(\( String(reflecting: argsRecordPath) ), process.argv.slice(2).join(' '), 'utf8');
      console.log('  Telegram Bot    : @mac_watchdog_bot (https://t.me/mac_watchdog_bot)');
      console.log('  Long-polling active. Open your bot in Telegram and send /start');
      if (fs.existsSync(\( String(reflecting: crashMarkerPath) ))) {
        fs.unlinkSync(\( String(reflecting: crashMarkerPath) ));
        setTimeout(() => process.exit(1), 120);
        return;
      }
      setInterval(() => {}, 1000);
    });
    process.on('SIGTERM', () => process.exit(0));
    """
    try mockWatchdogScript.write(to: srcDir.appendingPathComponent("bot.mjs"), atomically: true, encoding: .utf8)
    try "1".write(toFile: crashMarkerPath, atomically: true, encoding: .utf8)

    let store = MACConfigFileStore(dataDir: dataDir)
    try store.save(MACConfig(telegramBotToken: "888888:WATCHDOG_TOKEN"))

    let launchMgr = LaunchAtLoginManager(
        launchAgentsDirectory: launchDir,
        executablePathProvider: { "/Applications/MAC.app/Contents/MacOS/MAC" }
    )
    let appState = MACAppState(
        dataDir: dataDir,
        runtimeRootURL: runtimeDir,
        sleepPreventer: SleepPreventer(),
        launchAtLoginManager: launchMgr
    )
    appState.watchdogBaseDelaySeconds = 0.12

    // 1. Start bot -> runs, then crashes once after 120ms -> watchdog auto-restarts it with --preserve-sessions!
    appState.startBot(sessionPassword: "auto-secret-xyz")
    expect(appState.hasSavedAutoStartSession == true, "Encrypted auto-start session saved on startBot")

    let encBytes = try Data(contentsOf: MACBotAutoStartStore.fileURL(dataDir: dataDir))
    let encRawStr = String(data: encBytes, encoding: .utf8) ?? ""
    expect(!encRawStr.contains("auto-secret-xyz"), "Session password must be encrypted, never plaintext on disk")

    // Wait for crash marker to be consumed AND watchdog to bring bot back to .running
    let recoveryDeadline = Date().addingTimeInterval(5.0)
    var sawWatchdogLog = false
    while Date() < recoveryDeadline {
        RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.05))
        if appState.logLines.contains(where: { $0.contains("auto-restarting") }) {
            sawWatchdogLog = true
        }
        if sawWatchdogLog,
           !FileManager.default.fileExists(atPath: crashMarkerPath),
           appState.status == .running(botUsername: "mac_watchdog_bot") {
            break
        }
    }
    expect(sawWatchdogLog, "Expected watchdog auto-restart log after unexpected exit")
    expect(appState.status == .running(botUsername: "mac_watchdog_bot"), "Expected bot back in .running after watchdog recovery, got \(appState.status)")
    let recordedArgs = (try? String(contentsOfFile: argsRecordPath, encoding: .utf8)) ?? ""
    expect(recordedArgs.contains("--preserve-sessions"), "Watchdog restart should pass --preserve-sessions")

    // 2. Simulate app termination (relaunch / update / reboot) -> preserves auto-start state
    appState.stopBotForAppTermination()
    expect(appState.status == .stopped, "Bot process stopped for app termination")
    expect(appState.hasSavedAutoStartSession == true, "Auto-start session preserved across app termination")

    // 3. New MACAppState on relaunch auto-starts immediately without manual prompt
    let relaunchedState = MACAppState(
        dataDir: dataDir,
        runtimeRootURL: runtimeDir,
        sleepPreventer: SleepPreventer(),
        launchAtLoginManager: launchMgr
    )
    let didAutoStart = relaunchedState.autoStartIfPreviouslyRunning()
    expect(didAutoStart == true, "Expected autoStartIfPreviouslyRunning() to start bot on app relaunch")

    let relaunchDeadline = Date().addingTimeInterval(4.0)
    while Date() < relaunchDeadline {
        RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.05))
        if relaunchedState.status == .running(botUsername: "mac_watchdog_bot") {
            break
        }
    }
    expect(relaunchedState.status == .running(botUsername: "mac_watchdog_bot"), "Relaunched appState must reach .running")

    // 4. Explicit Stop clears auto-start session so subsequent launch stays stopped
    relaunchedState.stopBot()
    expect(relaunchedState.hasSavedAutoStartSession == false, "Explicit Stop must clear auto-start session")

    let stoppedState = MACAppState(
        dataDir: dataDir,
        runtimeRootURL: runtimeDir,
        sleepPreventer: SleepPreventer(),
        launchAtLoginManager: launchMgr
    )
    expect(stoppedState.autoStartIfPreviouslyRunning() == false, "Should NOT auto-start after explicit user Stop")
    print("✓ Auto-start persistence & watchdog crash recovery passed")
}

@MainActor
private func testFilterPlaceholderStabilityAndClickOutsideUnfocus() throws {
    let win = NSWindow(
        contentRect: NSRect(x: 0, y: 0, width: 500, height: 300),
        styleMask: [.titled, .closable],
        backing: .buffered,
        defer: false
    )
    let root = NSView(frame: NSRect(x: 0, y: 0, width: 500, height: 300))
    win.contentView = root

    let filterView = MACSearchFilterContainerView(placeholder: "Search messages, files, users...")
    filterView.translatesAutoresizingMaskIntoConstraints = true
    filterView.frame = NSRect(x: 20, y: 240, width: 215, height: 26)
    root.addSubview(filterView)

    let normalInput = NSTextField(frame: NSRect(x: 20, y: 180, width: 200, height: 24))
    normalInput.isEditable = true
    root.addSubview(normalInput)

    root.layoutSubtreeIfNeeded()
    let placeholderFrameBeforeFocus = filterView.placeholderLabel.frame
    expect(!filterView.placeholderLabel.isHidden, "Placeholder visible when empty")
    expect(filterView.clearButton.isHidden, "Clear button hidden when empty")

    // Focus filter input -> placeholder must NOT move by even 0.01pt
    _ = win.makeFirstResponder(filterView.inputField)
    root.layoutSubtreeIfNeeded()
    let placeholderFrameDuringFocus = filterView.placeholderLabel.frame
    expect(
        placeholderFrameBeforeFocus == placeholderFrameDuringFocus,
        "Filter placeholder frame must remain identical on focus (before: \(placeholderFrameBeforeFocus), after: \(placeholderFrameDuringFocus))"
    )
    expect(!filterView.placeholderLabel.isHidden, "Placeholder stays visible while focused and empty")

    // Typing hides placeholder cleanly and shows clear button without shifting input frame
    let inputFrameBeforeType = filterView.inputField.frame
    filterView.updateText("deploy")
    root.layoutSubtreeIfNeeded()
    expect(filterView.placeholderLabel.isHidden, "Placeholder hidden when filter text is non-empty")
    expect(!filterView.clearButton.isHidden, "Clear button visible when filter text is non-empty")
    expect(filterView.inputField.frame == inputFrameBeforeType, "Input frame stays fixed when clear button appears")

    // Clicking inside focused filter field or normal editable text field must NOT unfocus
    expect(
        !MACOutsideClickUnfocusMonitor.shouldUnfocusFirstResponder(
            in: win,
            clickLocationInWindow: NSPoint(x: 80, y: 252)
        ),
        "Clicking inside focused filter must keep focus"
    )
    expect(
        !MACOutsideClickUnfocusMonitor.shouldUnfocusFirstResponder(
            in: win,
            clickLocationInWindow: NSPoint(x: 80, y: 192)
        ),
        "Clicking into another editable text field must allow direct focus transition"
    )

    // Clicking outside on empty background must unfocus the focused field
    expect(
        MACOutsideClickUnfocusMonitor.shouldUnfocusFirstResponder(
            in: win,
            clickLocationInWindow: NSPoint(x: 400, y: 50)
        ),
        "Clicking outside inputs must unfocus focused field"
    )
    win.makeFirstResponder(nil)
    expect(filterView.inputField.currentEditor() == nil, "Filter input unfocused after outside click")

    // Also test focusing normalInput and clicking outside
    _ = win.makeFirstResponder(normalInput)
    expect(normalInput.currentEditor() != nil, "normalInput focused")
    expect(
        MACOutsideClickUnfocusMonitor.shouldUnfocusFirstResponder(
            in: win,
            clickLocationInWindow: NSPoint(x: 420, y: 60)
        ),
        "Clicking outside normalInput must unfocus it"
    )
    win.makeFirstResponder(nil)
    expect(normalInput.currentEditor() == nil, "normalInput unfocused after outside click")

    print("✓ Refresh 2-digit counter, zero-jump Filter placeholder & click-outside unfocus passed")
}

@MainActor
private func testLogbookMultiRowSelectionAndSmartAutoScroll() throws {
    let win = NSWindow(
        contentRect: NSRect(x: 0, y: 0, width: 700, height: 140),
        styleMask: [.titled],
        backing: .buffered,
        defer: false
    )
    let console = MACLogbookConsoleContainerView(frame: NSRect(x: 0, y: 0, width: 700, height: 140))
    win.contentView = console
    console.layoutSubtreeIfNeeded()

    var entries: [MACLogbookConsoleEntry] = (1...30).map { i in
        MACLogbookConsoleEntry(
            id: UInt64(i),
            badgeLabel: "AGENT",
            badgeColor: .systemPurple,
            lineNumber: String(format: "%03d", i),
            workspaceName: "MAC OS",
            messageText: "Log row number \(i) — detailed telemetry output line",
            messageColor: .white
        )
    }

    var observedAutoScroll: Bool = true
    console.onAutoScrollChanged = { val in
        observedAutoScroll = val
    }

    console.updateContent(entries: entries, emptyMessage: "Empty", scrollTrigger: 0)
    console.layoutSubtreeIfNeeded()

    expect(console.textView.isSelectable && !console.textView.isEditable, "Logbook textView must be selectable and read-only")
    expect(console.isAutoScrollEnabled && observedAutoScroll, "Auto-scroll initially enabled at bottom")
    expect(console.isScrolledToBottom(), "Console initially scrolled to latest log at bottom")

    // Verify column order: 1) log type badge -> 2) workspace -> 3) log number -> 4) message text
    let fullStr = console.textView.string as NSString
    let firstLine = fullStr.components(separatedBy: "\n").first ?? ""
    if let badgeRange = firstLine.range(of: "AGENT"),
       let wsRange = firstLine.range(of: "MAC OS"),
       let numRange = firstLine.range(of: "001"),
       let msgRange = firstLine.range(of: "Log row number 1") {
        expect(badgeRange.lowerBound < wsRange.lowerBound, "Column 1 (log type badge) must precede Column 2 (workspace)")
        expect(wsRange.lowerBound < numRange.lowerBound, "Column 2 (workspace) must precede Column 3 (log number)")
        expect(numRange.lowerBound < msgRange.lowerBound, "Column 3 (log number) must precede Column 4 (message)")
    } else {
        expect(false, "Expected first Logbook row to contain badge, workspace, log number, and message: \(firstLine)")
    }

    // Multi-row selection across multiple log rows
    let row1Range = fullStr.range(of: "Log row number 1")
    let row4Range = fullStr.range(of: "Log row number 4")
    expect(row1Range.location != NSNotFound && row4Range.location != NSNotFound, "Expected multiple rows rendered in single NSTextView")
    let multiRowSelection = NSRange(
        location: row1Range.location,
        length: (row4Range.location + row4Range.length) - row1Range.location
    )
    console.textView.setSelectedRange(multiRowSelection)
    let selectedSubstring = fullStr.substring(with: console.textView.selectedRange())
    expect(selectedSubstring.contains("Log row number 1") && selectedSubstring.contains("Log row number 4"), "Multi-row selection spans rows 1 through 4")

    // Simulate user scrolling UP -> autoScroll must disable immediately
    console.scrollView.contentView.scroll(to: NSPoint(x: 0, y: 0))
    console.scrollView.reflectScrolledClipView(console.scrollView.contentView)
    console.handleUserScroll(scrollingDeltaY: 24.0)

    expect(!console.isAutoScrollEnabled && !observedAutoScroll, "Scrolling up must disable autoScroll")
    expect(!console.isScrolledToBottom(), "Console is no longer at bottom after scrolling up")

    // Append new logs while scrolled up -> must NOT auto-scroll to end, and must preserve multi-row selection
    entries.append(MACLogbookConsoleEntry(
        id: 31,
        badgeLabel: "TG",
        badgeColor: .systemCyan,
        lineNumber: "031",
        workspaceName: "MAC OS",
        messageText: "Newly arrived log line 31 while user is scrolled up",
        messageColor: .white
    ))
    console.updateContent(entries: entries, emptyMessage: "Empty", scrollTrigger: 0)
    expect(!console.isScrolledToBottom(), "Appending logs while scrolled up must NOT jump to bottom")
    expect(console.scrollView.contentView.bounds.origin.y == 0, "Scroll offset stays locked at top while scrolled up")
    expect(console.textView.selectedRange() == multiRowSelection, "Active multi-row selection preserved when new logs arrive")

    // Clicking "Latest" (incrementing scrollTrigger) -> enables autoScroll and scrolls to latest log
    console.updateContent(entries: entries, emptyMessage: "Empty", scrollTrigger: 1)
    expect(console.isAutoScrollEnabled && observedAutoScroll, "Clicking Latest re-enables autoScroll")
    expect(console.isScrolledToBottom(), "Clicking Latest scrolls console to latest log at bottom")

    // Verify vertical column alignment across mixed workspace lengths and nil-workspace rows
    let mixedEntries: [MACLogbookConsoleEntry] = [
        MACLogbookConsoleEntry(id: 1, badgeLabel: "MAC", badgeColor: .systemGray, lineNumber: "001", workspaceName: nil, messageText: "Alpha", messageColor: .white),
        MACLogbookConsoleEntry(id: 2, badgeLabel: "TG", badgeColor: .systemCyan, lineNumber: "002", workspaceName: "SAI", messageText: "Beta", messageColor: .white),
        MACLogbookConsoleEntry(id: 3, badgeLabel: "AGENT", badgeColor: .systemPurple, lineNumber: "003", workspaceName: "MAC OS", messageText: "Gamma", messageColor: .white)
    ]
    console.updateContent(entries: mixedEntries, emptyMessage: "Empty", scrollTrigger: 2)
    let mixedLines = console.textView.string.components(separatedBy: "\n")
    expect(mixedLines.count == 3, "Expected 3 mixed Logbook rows")
    if mixedLines.count == 3 {
        let numOffsets = [
            mixedLines[0].distance(from: mixedLines[0].startIndex, to: mixedLines[0].range(of: "001")!.lowerBound),
            mixedLines[1].distance(from: mixedLines[1].startIndex, to: mixedLines[1].range(of: "002")!.lowerBound),
            mixedLines[2].distance(from: mixedLines[2].startIndex, to: mixedLines[2].range(of: "003")!.lowerBound)
        ]
        expect(Set(numOffsets).count == 1, "Log number column must align across nil and varying-length workspaces: \(numOffsets)")
        let msgOffsets = [
            mixedLines[0].distance(from: mixedLines[0].startIndex, to: mixedLines[0].range(of: "Alpha")!.lowerBound),
            mixedLines[1].distance(from: mixedLines[1].startIndex, to: mixedLines[1].range(of: "Beta")!.lowerBound),
            mixedLines[2].distance(from: mixedLines[2].startIndex, to: mixedLines[2].range(of: "Gamma")!.lowerBound)
        ]
        expect(Set(msgOffsets).count == 1, "Message text column must align across nil and varying-length workspaces: \(msgOffsets)")
    }

    // Verify last log row badges have identical full vertical height as preceding rows (never cut off at bottom)
    if let lm = console.textView.layoutManager, let tc = console.textView.textContainer {
        lm.ensureLayout(for: tc)
        let nsStr = console.textView.string as NSString
        let firstBadgeRange = nsStr.range(of: "MAC")
        let secondWsRange = nsStr.range(of: "SAI")
        let lastBadgeRange = nsStr.range(of: "AGENT", options: .backwards)
        let lastWsRange = nsStr.range(of: "MAC OS", options: .backwards)
        let unselected = NSRange(location: NSNotFound, length: 0)
        var rc = 0
        if let r1 = lm.rectArray(forCharacterRange: firstBadgeRange, withinSelectedCharacterRange: unselected, in: tc, rectCount: &rc), rc > 0 {
            let h1 = r1[0].height
            if let rLast = lm.rectArray(forCharacterRange: lastBadgeRange, withinSelectedCharacterRange: unselected, in: tc, rectCount: &rc), rc > 0 {
                let hLast = rLast[0].height
                expect(
                    abs(hLast - h1) < 0.01 && hLast >= 15.0,
                    "Last row first-column badge height (\(hLast)) must equal preceding row badge height (\(h1)) without bottom cutoff"
                )
            } else {
                expect(false, "Expected rect for last row AGENT badge")
            }
        }
        if let ws2 = lm.rectArray(forCharacterRange: secondWsRange, withinSelectedCharacterRange: unselected, in: tc, rectCount: &rc), rc > 0 {
            let hWs2 = ws2[0].height
            if let wsLast = lm.rectArray(forCharacterRange: lastWsRange, withinSelectedCharacterRange: unselected, in: tc, rectCount: &rc), rc > 0 {
                let hWsLast = wsLast[0].height
                expect(
                    abs(hWsLast - hWs2) < 0.01 && hWsLast >= 15.0,
                    "Last row workspace badge height (\(hWsLast)) must equal preceding row workspace badge height (\(hWs2)) without bottom cutoff"
                )
            } else {
                expect(false, "Expected rect for last row MAC OS workspace badge")
            }
        }
    }

    print("✓ Logbook column order, alignment, multi-row selection & smart auto-scroll behavior passed")
}

@MainActor
private func testWorkHistoryQueuedMessageEditAndDelete() throws {
    let tempDir = FileManager.default.temporaryDirectory
        .appendingPathComponent("mac-queue-edit-delete-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let ws = MACWorkspace(
        id: "mac-os",
        label: "MAC OS",
        path: "/tmp/mac-os",
        repos: []
    )

    // Write current test PID to bot.pid so MACWorkspaceTimelineQueueManager also verifies live queue-actions IPC files
    let pidPayload: [String: Any] = [
        "pid": Int(getpid()),
        "mode": "background",
        "startedAt": "2026-11-28T12:00:00Z"
    ]
    let pidData = try JSONSerialization.data(withJSONObject: pidPayload, options: [.prettyPrinted])
    try pidData.write(to: tempDir.appendingPathComponent("bot.pid"))

    let initialState: [String: Any] = [
        "workspaces": [
            "mac-os": [
                "phase": "RUNNING_AGENT",
                "isAgentRunning": true,
                "activeTurn": [
                    "id": "turn-active-1",
                    "prompt": "Currently running turn",
                    "user": "@tester",
                    "createdAt": "2026-11-28T12:00:00Z"
                ],
                "messageQueue": [
                    [
                        "id": "q_1",
                        "queueNumber": 1,
                        "text": "Queued task one original",
                        "user": "@tester",
                        "chatId": 12345,
                        "queueMessageId": 501,
                        "userMessageId": 500,
                        "queuedAt": "2026-11-28T12:01:00Z"
                    ],
                    [
                        "id": "q_2",
                        "queueNumber": 2,
                        "text": "Queued task two original",
                        "user": "@tester",
                        "chatId": 12345,
                        "queueMessageId": 503,
                        "userMessageId": 502,
                        "queuedAt": "2026-11-28T12:02:00Z"
                    ]
                ],
                "history": [
                    [
                        "id": "hist-1",
                        "prompt": "Completed historical task",
                        "user": "@tester",
                        "outcome": "CONFIRMED",
                        "createdAt": "2026-11-28T11:50:00Z",
                        "finishedAt": "2026-11-28T11:55:00Z"
                    ]
                ]
            ]
        ]
    ]
    let stateData = try JSONSerialization.data(withJSONObject: initialState, options: [.prettyPrinted])
    try stateData.write(to: tempDir.appendingPathComponent("state.json"))

    let vm = WorkspaceTimelineVM()
    vm.items = MACWorkspaceTimelineReader.loadTimeline(workspace: ws, dataDir: tempDir)
    expect(vm.items.count == 4, "Expected 2 queued + 1 working + 1 history item")

    // Verify ONLY queued items have isQueued == true (working & history items must NOT allow edit/delete)
    let workingItem = vm.items.first(where: { $0.id == "turn-active-1" })!
    let historyItem = vm.items.first(where: { $0.id == "hist-1" })!
    let q1Item = vm.items.first(where: { $0.id == "q_1" })!
    let q2Item = vm.items.first(where: { $0.id == "q_2" })!

    expect(q1Item.isQueued && q2Item.isQueued, "Queued items must report isQueued == true")
    expect(!workingItem.isQueued && !historyItem.isQueued, "Working and completed items must report isQueued == false")

    // Non-queued items must ignore edit/delete requests
    vm.beginEditingQueuedItem(workingItem)
    expect(vm.editingItemId == nil, "Must not enter edit mode for working item")
    expect(
        !vm.deleteQueuedItem(historyItem, workspace: ws, dataDir: tempDir, syncTelegramWhenBotStopped: false),
        "Must not delete completed history item"
    )

    // Edit queued message q_2 via VM
    vm.beginEditingQueuedItem(q2Item)
    expect(vm.editingItemId == "q_2", "Entered edit mode for q_2")
    expect(vm.editingDraftText == "Queued task two original", "Pre-populated draft text from q_2")
    vm.editingDraftText = "Queued task two UPDATED from Work History"
    let savedEdit = vm.saveEditedQueuedItem(workspace: ws, dataDir: tempDir, syncTelegramWhenBotStopped: false)
    expect(savedEdit, "Editing queued item q_2 must succeed")
    expect(vm.editingItemId == nil, "Edit mode exits cleanly after save")

    let updatedQ2 = vm.items.first(where: { $0.id == "q_2" })!
    expect(updatedQ2.message == "Queued task two UPDATED from Work History", "Updated message persisted in timeline")
    expect(updatedQ2.isEdited, "Edited queued item marks isEdited == true")

    // Delete queued message q_1 via VM -> q_2 must renumber from #2 to #1
    let deletedQ1 = vm.deleteQueuedItem(q1Item, workspace: ws, dataDir: tempDir, syncTelegramWhenBotStopped: false)
    expect(deletedQ1, "Deleting queued item q_1 must succeed")
    expect(!vm.items.contains(where: { $0.id == "q_1" }), "Deleted queued item q_1 removed from timeline")

    let renumberedQ2 = vm.items.first(where: { $0.id == "q_2" })!
    expect(renumberedQ2.status == .queued(1), "Remaining queued item q_2 renumbered to Queued (#1)")
    expect(renumberedQ2.resultLabel == "Queued (#1)", "Remaining queued item label updated to Queued (#1)")

    // Verify 2 IPC action files (edit + delete) were written to queue-actions/ for live bot sync
    let actionsDir = tempDir.appendingPathComponent("queue-actions", isDirectory: true)
    let actionFiles = (try? FileManager.default.contentsOfDirectory(atPath: actionsDir.path))?.filter { $0.hasSuffix(".json") } ?? []
    expect(actionFiles.count == 2, "Expected 2 queue-actions JSON files written for live bot sync")

    print("✓ Work History queued-only edit & delete with Telegram queue-actions sync passed")
}

@MainActor
private func testAutoSaveStatusPillAndAutoApproveCommitsPersistence() throws {
    let tempDir = FileManager.default.temporaryDirectory
        .appendingPathComponent("mac-autosave-autoapprove-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    // 1. Verify MACWorkspace.autoApproveCommits defaults to false and persists round-trip in config.json
    let defaultWs = MACWorkspace(id: "ws-default", label: "Default WS", path: "/tmp/ws-default")
    expect(defaultWs.autoApproveCommits == false, "autoApproveCommits must default to false")

    var autoWs = MACWorkspace(
        id: "ws-auto",
        label: "Auto WS",
        path: "/tmp/ws-auto",
        ciProvider: "jenkins",
        autoApproveCommits: true
    )
    expect(autoWs.autoApproveCommits == true, "autoApproveCommits initialized to true")

    let store = MACConfigFileStore(dataDir: tempDir)
    var cfg = store.load()
    cfg.workspaces = [defaultWs, autoWs]
    try store.save(cfg)

    let reloaded = store.load()
    expect(reloaded.workspaces.count == 2, "Expected 2 persisted workspaces")
    expect(reloaded.workspaces[0].autoApproveCommits == false, "First workspace autoApproveCommits == false")
    expect(reloaded.workspaces[1].autoApproveCommits == true, "Second workspace autoApproveCommits == true")

    autoWs.autoApproveCommits = false
    cfg.workspaces = [defaultWs, autoWs]
    try store.save(cfg)
    expect(store.load().workspaces[1].autoApproveCommits == false, "Toggling autoApproveCommits back to false persists")

    // 2. Verify MACAutoSaveIconView maintains constant 16x16 size across .idle (gray), .saving (loader), and .saved (green)
    let idleHost = NSHostingView(rootView: MACAutoSaveIconView(state: .idle))
    let savingHost = NSHostingView(rootView: MACAutoSaveIconView(state: .saving))
    let savedHost = NSHostingView(rootView: MACAutoSaveIconView(state: .saved))
    expect(
        abs(idleHost.fittingSize.width - savingHost.fittingSize.width) < 0.5
            && abs(savingHost.fittingSize.width - savedHost.fittingSize.width) < 0.5,
        "MACAutoSaveIconView width must stay constant across .idle, .saving, and .saved"
    )

    // 3. Verify MACAutoSaveStateMachine lifecycle: default .idle (gray) -> .saving (loader) -> .saved (green) -> .idle (gray)
    let machine = MACAutoSaveStateMachine<String>()
    expect(machine.state(for: "general") == .idle, "Default box auto-save state must be .idle (gray checkmark)")
    expect(machine.state(for: "aiEngines") == .idle, "Sibling box auto-save state must be .idle")

    machine.pulseSave(for: "general", savingDuration: 0.04, savedHighlightDuration: 0.06)
    expect(machine.state(for: "general") == .saving, "Box enters .saving (loader) immediately on change")
    expect(machine.state(for: "aiEngines") == .idle, "Sibling box remains untouched at .idle")

    let waitSaved = Date().addingTimeInterval(0.6)
    while Date() < waitSaved && machine.state(for: "general") == .saving {
        RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.01))
    }
    expect(machine.state(for: "general") == .saved, "Box transitions from .saving (loader) to .saved (green checkmark)")

    let waitIdle = Date().addingTimeInterval(0.6)
    while Date() < waitIdle && machine.state(for: "general") == .saved {
        RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.01))
    }
    expect(machine.state(for: "general") == .idle, "Box returns from .saved (green checkmark) back to .idle (gray checkmark)")

    print("✓ Per-box auto-save icon lifecycle (gray -> loader -> green -> gray) & autoApproveCommits persistence passed")
}

private func runGitInTest(_ repoDir: URL, _ args: [String]) throws -> String {
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/bin/git")
    proc.arguments = ["-C", repoDir.path] + args
    let pipe = Pipe()
    proc.standardOutput = pipe
    proc.standardError = pipe
    try proc.run()
    let data = pipe.fileHandleForReading.readDataToEndOfFile()
    proc.waitUntilExit()
    return String(data: data, encoding: .utf8) ?? ""
}

@MainActor
private func testFileDiffLoadingAndSyntaxHighlighting() throws {
    let tempDir = FileManager.default.temporaryDirectory
        .appendingPathComponent("mac-diff-viewer-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let repoDir = tempDir.appendingPathComponent("app-repo", isDirectory: true)
    try FileManager.default.createDirectory(at: repoDir, withIntermediateDirectories: true)

    _ = try runGitInTest(repoDir, ["init"])
    _ = try runGitInTest(repoDir, ["config", "user.email", "test@example.com"])
    _ = try runGitInTest(repoDir, ["config", "user.name", "Tester"])

    let targetFile = repoDir.appendingPathComponent("server.ts")
    try "const port = 3000;\nconsole.log(port);\n".write(to: targetFile, atomically: true, encoding: .utf8)
    _ = try runGitInTest(repoDir, ["add", "server.ts"])
    _ = try runGitInTest(repoDir, ["commit", "-m", "initial commit"])

    try "const port = 8080;\nconsole.log('listening', port);\n".write(to: targetFile, atomically: true, encoding: .utf8)
    _ = try runGitInTest(repoDir, ["add", "server.ts"])
    _ = try runGitInTest(repoDir, ["commit", "-m", "update port to 8080"])
    let shortSha = try runGitInTest(repoDir, ["rev-parse", "--short", "HEAD"]).trimmingCharacters(in: .whitespacesAndNewlines)

    let ws = MACWorkspace(
        id: "demo",
        label: "Demo",
        path: tempDir.path,
        repos: [MACRepo(name: "app-repo", path: repoDir.path)]
    )

    // 1. Committed diff via SHA
    let commitRec = MACTimelineCommit(
        repoName: "app-repo",
        branch: "master",
        shortSha: shortSha,
        commitMessage: "update port to 8080",
        changedFiles: ["server.ts"]
    )
    let committedPreview = FilePreviewItem(
        relativePath: "app-repo/server.ts",
        workspace: ws,
        commits: [commitRec]
    )
    expect(committedPreview.commitDiff?.contains("-const port = 3000;") == true, "Expected removed line in commit diff")
    expect(committedPreview.commitDiff?.contains("+const port = 8080;") == true, "Expected added line in commit diff")

    let stats = MACDiffFormatter.diffLineStats(committedPreview.commitDiff ?? "")
    expect(stats.added == 2 && stats.removed == 2, "Expected +2 / -2 diff stats, got +\(stats.added) / -\(stats.removed)")

    let attr = MACDiffFormatter.attributedDiff(committedPreview.commitDiff ?? "", isDiff: true)
    expect(attr.length > 20, "Attributed diff must be non-empty")

    // 2. Uncommitted working-tree diff when commits array is empty
    try "const port = 9090;\nconsole.log('listening', port);\n".write(to: targetFile, atomically: true, encoding: .utf8)
    let workingPreview = FilePreviewItem(
        relativePath: "app-repo/server.ts",
        workspace: ws,
        commits: []
    )
    expect(workingPreview.commitDiff?.contains("+const port = 9090;") == true, "Expected working-tree diff when commits is empty")

    print("✓ File diff loading (committed + working tree) & syntax highlighting passed")
}

@MainActor
private func testWorkHistoryStatPillsAndHoverTooltips() throws {
    let tempDir = FileManager.default.temporaryDirectory
        .appendingPathComponent("mac-stat-pills-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let ws = MACWorkspace(id: "mac-os", label: "MAC OS", path: tempDir.path)
    let timelineView = WorkspaceWorkHistoryTimelineView(workspace: ws, dataDir: tempDir)
    let hosting = NSHostingView(rootView: timelineView)
    let win = NSWindow(
        contentRect: NSRect(x: 0, y: 0, width: 820, height: 480),
        styleMask: [.titled],
        backing: .buffered,
        defer: false
    )
    win.contentView = hosting
    hosting.layoutSubtreeIfNeeded()

    func collectToolTipViews(_ root: NSView) -> [MACToolTipNSView] {
        var found: [MACToolTipNSView] = []
        if let tt = root as? MACToolTipNSView {
            found.append(tt)
        }
        for sub in root.subviews {
            found.append(contentsOf: collectToolTipViews(sub))
        }
        return found
    }

    let tooltipViews = collectToolTipViews(hosting).sorted {
        $0.convert($0.bounds, to: nil).minX < $1.convert($1.bounds, to: nil).minX
    }
    expect(tooltipViews.count == 4, "Expected all 4 stat pills (T, S, E, A) rendered even when counts are 0, got \(tooltipViews.count)")
    let tooltips = tooltipViews.compactMap(\.toolTip)
    expect(
        tooltips == ["Total", "Success", "Error/Failed", "Active/Queued"],
        "Expected exact tooltips [Total, Success, Error/Failed, Active/Queued], got \(tooltips)"
    )
    for tv in tooltipViews {
        expect(tv.bounds.width > 0 && tv.bounds.height >= 24, "Stat pill tooltip view must cover non-zero bounds: \(tv.bounds)")
    }

    // Verify Refresh button is removed and right edge of search field stays strictly aligned within 14pt margin even at 500pt pane width
    win.setContentSize(NSSize(width: 500, height: 480))
    hosting.layoutSubtreeIfNeeded()

    func findSearchField(_ root: NSView) -> MACSearchFilterContainerView? {
        if let sf = root as? MACSearchFilterContainerView { return sf }
        for sub in root.subviews {
            if let found = findSearchField(sub) { return found }
        }
        return nil
    }
    if let searchContainer = findSearchField(hosting) {
        let frameInWindow = searchContainer.convert(searchContainer.bounds, to: hosting)
        expect(
            abs(frameInWindow.maxX - (hosting.bounds.width - 14.0)) <= 1.5,
            "Search field right edge (\(frameInWindow.maxX)) must align flush with 14pt container margin (\(hosting.bounds.width - 14.0))"
        )
    } else {
        expect(false, "Expected MACSearchFilterContainerView in Work History headerBar")
    }

    print("✓ Work History stat pills (T / S / E / A), hover tooltips & right-edge alignment passed")
}

@MainActor
private func testTopTabStateSectionAndScrollPreservation() throws {
    let tempDir = FileManager.default.temporaryDirectory
        .appendingPathComponent("mac-tab-preserve-\(UUID().uuidString)", isDirectory: true)
    let dataDir = tempDir.appendingPathComponent("data", isDirectory: true)
    let runtimeDir = tempDir.appendingPathComponent("runtime", isDirectory: true)
    let launchDir = tempDir.appendingPathComponent("LaunchAgents", isDirectory: true)
    try FileManager.default.createDirectory(at: dataDir, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: runtimeDir.appendingPathComponent("src"), withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: launchDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    let ws1 = MACWorkspace(id: "ws-alpha", label: "Alpha", path: tempDir.path)
    let ws2 = MACWorkspace(id: "ws-beta", label: "Beta", path: tempDir.path)
    let store = MACConfigFileStore(dataDir: dataDir)
    try store.save(MACConfig(workspaces: [ws1, ws2], telegramBotToken: "111:TEST"))

    let launchMgr = LaunchAtLoginManager(
        launchAgentsDirectory: launchDir,
        executablePathProvider: { "/Applications/MAC.app/Contents/MacOS/MAC" }
    )
    let appState = MACAppState(
        dataDir: dataDir,
        runtimeRootURL: runtimeDir,
        sleepPreventer: SleepPreventer(),
        launchAtLoginManager: launchMgr
    )
    appState.logLines = ["General telemetry line without category tag"] + (1...45).map { "[agent] Log entry \($0) for scroll preservation [ws:Alpha]" }
    appState.logRevision &+= 1

    let rootView = MACSettingsRootView(
        appState: appState,
        onStartRequested: {},
        onRestartRequested: {},
        onStopRequested: {}
    )
    let hosting = NSHostingView(rootView: rootView)
    let win = NSWindow(
        contentRect: NSRect(x: 0, y: 0, width: 960, height: 420),
        styleMask: [.titled, .resizable],
        backing: .buffered,
        defer: false
    )
    win.contentView = hosting

    func pumpLayout() {
        RunLoop.main.run(until: Date().addingTimeInterval(0.04))
        hosting.layoutSubtreeIfNeeded()
    }

    func findFirst<T: NSView>(_ type: T.Type, in root: NSView) -> T? {
        if let match = root as? T { return match }
        for sub in root.subviews {
            if let found = findFirst(type, in: sub) { return found }
        }
        return nil
    }

    pumpLayout()
    expect(
        MACSettingsRootView.headerActionButtonTitles(for: .stopped) == ["Start..."],
        "Window header must show only Start... when stopped (no Restart...)"
    )
    expect(
        MACSettingsRootView.headerActionButtonTitles(for: .running(botUsername: "macbook_agy_bot")) == ["Stop"],
        "Window header must show only Stop when running (no Restart...)"
    )
    expect(
        MACSettingsRootView.headerActionButtonTitles(for: .starting) == ["Stop"],
        "Window header must show only Stop when starting (no Restart...)"
    )

    guard let rootPanes = findFirst(MACPersistentPanesNSView.self, in: hosting) else {
        expect(false, "Expected MACPersistentPanesNSView in MACSettingsRootView")
        return
    }

    // 1. Settings (.general): scroll down and record offset
    guard let generalPane = rootPanes.paneView(for: MACSettingsTab.general),
          let generalScroll = findFirst(NSScrollView.self, in: generalPane) else {
        expect(false, "Expected GeneralTabView pane and NSScrollView")
        return
    }
    expect(!generalPane.isHidden, "Settings pane initially visible")
    generalScroll.contentView.scroll(to: NSPoint(x: 0, y: 140))
    generalScroll.reflectScrolledClipView(generalScroll.contentView)
    let savedGeneralY = generalScroll.contentView.bounds.origin.y
    expect(savedGeneralY > 50, "Settings scroll view scrolled down (\(savedGeneralY))")

    // 2. Switch to Tutorial (.tutorial): scroll down and record offset
    appState.selectedTab = .tutorial
    pumpLayout()
    expect(generalPane.isHidden, "Settings pane hidden while on Tutorial")
    guard let tutorialPane = rootPanes.paneView(for: MACSettingsTab.tutorial),
          let tutorialScroll = findFirst(NSScrollView.self, in: tutorialPane) else {
        expect(false, "Expected TutorialTabView pane and NSScrollView")
        return
    }
    expect(!tutorialPane.isHidden, "Tutorial pane visible")
    tutorialScroll.contentView.scroll(to: NSPoint(x: 0, y: 120))
    tutorialScroll.reflectScrolledClipView(tutorialScroll.contentView)
    let savedTutorialY = tutorialScroll.contentView.bounds.origin.y
    expect(savedTutorialY > 50, "Tutorial scroll view scrolled down (\(savedTutorialY))")

    // 3. Switch to Logbook (.liveActivity): scroll up and disable autoScroll
    appState.selectedTab = .liveActivity
    pumpLayout()
    expect(tutorialPane.isHidden, "Tutorial pane hidden while on Logbook")
    guard let logbookPane = rootPanes.paneView(for: MACSettingsTab.liveActivity),
          let logbookConsole = findFirst(MACLogbookConsoleContainerView.self, in: logbookPane) else {
        expect(false, "Expected LiveActivityTabView pane and MACLogbookConsoleContainerView")
        return
    }
    expect(!logbookPane.isHidden, "Logbook pane visible")
    win.appearance = NSAppearance(named: .darkAqua)
    pumpLayout()
    if let storage = logbookConsole.textView.textStorage,
       let logBadgeRange = storage.string.range(of: "LOG") {
        let nsRange = NSRange(logBadgeRange, in: storage.string)
        let bg = storage.attribute(.backgroundColor, at: nsRange.location, effectiveRange: nil) as? NSColor
        let srgb = bg?.usingColorSpace(.sRGB)
        expect(srgb != nil, "Expected sRGB background color on LOG badge")
        if let srgb {
            expect(
                srgb.redComponent < 0.32 && srgb.greenComponent < 0.35 && srgb.blueComponent < 0.42,
                "LOG badge background must stay dark gray for high contrast with white text in Dark Mode, got (\(srgb.redComponent), \(srgb.greenComponent), \(srgb.blueComponent))"
            )
        }
    } else {
        expect(false, "Expected LOG badge in first Logbook row")
    }
    logbookConsole.scrollView.contentView.scroll(to: NSPoint(x: 0, y: 18))
    logbookConsole.scrollView.reflectScrolledClipView(logbookConsole.scrollView.contentView)
    logbookConsole.handleUserScroll(scrollingDeltaY: 20)
    expect(!logbookConsole.isAutoScrollEnabled, "Logbook autoScroll disabled after scrolling up")

    // 4. Switch to Workspaces (.workspaces)
    appState.selectedTab = .workspaces
    pumpLayout()
    expect(logbookPane.isHidden, "Logbook pane hidden while on Workspaces")
    guard let workspacesPane = rootPanes.paneView(for: MACSettingsTab.workspaces) else {
        expect(false, "Expected WorkspacesTabView pane")
        return
    }
    expect(!workspacesPane.isHidden, "Workspaces pane visible")
    expect(rootPanes.hostedPaneCount == 4, "All 4 visited top tabs remain mounted in memory")

    // 5. Switch back to Settings, Tutorial, and Logbook -> verify exact scroll & state preserved
    appState.selectedTab = .general
    pumpLayout()
    expect(!generalPane.isHidden && workspacesPane.isHidden, "Settings pane restored")
    expect(
        abs(generalScroll.contentView.bounds.origin.y - savedGeneralY) < 1.0,
        "Settings scroll position preserved (\(generalScroll.contentView.bounds.origin.y) vs \(savedGeneralY))"
    )

    appState.selectedTab = .tutorial
    pumpLayout()
    expect(!tutorialPane.isHidden && generalPane.isHidden, "Tutorial pane restored")
    expect(
        abs(tutorialScroll.contentView.bounds.origin.y - savedTutorialY) < 1.0,
        "Tutorial scroll position preserved (\(tutorialScroll.contentView.bounds.origin.y) vs \(savedTutorialY))"
    )

    appState.selectedTab = .liveActivity
    pumpLayout()
    expect(!logbookPane.isHidden && tutorialPane.isHidden, "Logbook pane restored")
    expect(
        abs(logbookConsole.scrollView.contentView.bounds.origin.y - 18.0) < 1.0,
        "Logbook scroll position preserved (\(logbookConsole.scrollView.contentView.bounds.origin.y))"
    )
    expect(!logbookConsole.isAutoScrollEnabled, "Logbook paused autoScroll state preserved across tab switches")

    print("✓ Top tabs & workspace sections state, section & scroll preservation passed")
}

private func testLogbookWorkspaceBadgeExtractionWithEmbeddedCodeTags() throws {
    let workspaces = [
        MACWorkspace(id: "mac-os", label: "MAC OS", path: "/tmp/mac"),
        MACWorkspace(id: "sticky-ai", label: "Sticky AI", path: "/tmp/sai")
    ]
    let canonical = MACLogbookWorkspaceParser.buildCanonicalMap(from: workspaces)

    // Exact 6 lines from user screenshot where embedded `[ws:...` in grep/code output previously corrupted badge names
    let r1 = MACLogbookWorkspaceParser.extract(
        from: #"[agent] $ cd /Users/microwave/code/domonk/macos/mobile-agent-control && grep -rn "\[ws:" src/ Sources/ [ws:MAC OS]"#,
        canonicalMap: canonical
    )
    expect(r1.workspaceName == "MAC OS", "Row 427 badge must be MAC OS, got \(String(describing: r1.workspaceName))")
    expect(r1.cleanMessage == #"$ cd /Users/microwave/code/domonk/macos/mobile-agent-control && grep -rn "\[ws:" src/ Sources/"#, "Row 427 grep command preserved intact: \(r1.cleanMessage)")

    let r2 = MACLogbookWorkspaceParser.extract(
        from: "[agent] src/bot-controller.mjs:280:      const wsTag = workspace ? ` [ws:${workspace}]` : ''; [ws:MAC OS]",
        canonicalMap: canonical
    )
    expect(r2.workspaceName == "MAC OS", "Row 433 badge must be MAC OS (not ${workspace}), got \(String(describing: r2.workspaceName))")
    expect(r2.cleanMessage == "src/bot-controller.mjs:280:      const wsTag = workspace ? ` [ws:${workspace}]` : '';", "Row 433 code preserved intact: \(r2.cleanMessage)")

    let r3 = MACLogbookWorkspaceParser.extract(
        from: "[agent] Sources/MACCore/SettingsView.swift:4654:        // Extract [ws:NAME] tag if present [ws:MAC OS]",
        canonicalMap: canonical
    )
    expect(r3.workspaceName == "MAC OS", "Row 434 badge must be MAC OS (not NAME), got \(String(describing: r3.workspaceName))")
    expect(r3.cleanMessage == "Sources/MACCore/SettingsView.swift:4654:        // Extract [ws:NAME] tag if present", "Row 434 comment preserved intact: \(r3.cleanMessage)")

    let r4 = MACLogbookWorkspaceParser.extract(
        from: ##"[agent] Sources/MACCore/SettingsView.swift:4655:        if let wsRange = cleanMsg.range(of: #"\s*\[ws:([^\]]+)\]"#, options: .regularExpression) { [ws:MAC OS]"##,
        canonicalMap: canonical
    )
    expect(r4.workspaceName == "MAC OS", "Row 435 badge must be MAC OS (not ([^\\), got \(String(describing: r4.workspaceName))")
    expect(r4.cleanMessage == ##"Sources/MACCore/SettingsView.swift:4655:        if let wsRange = cleanMsg.range(of: #"\s*\[ws:([^\]]+)\]"#, options: .regularExpression) {"##, "Row 435 regex preserved intact: \(r4.cleanMessage)")

    let r5 = MACLogbookWorkspaceParser.extract(
        from: #"[agent] Sources/MACCore/SettingsView.swift:4657:            if let innerStart = matched.range(of: "[ws:")?.upperBound, [ws:MAC OS]"#,
        canonicalMap: canonical
    )
    expect(r5.workspaceName == "MAC OS", "Row 436 badge must be MAC OS (not \")?.upperBound), got \(String(describing: r5.workspaceName))")
    expect(r5.cleanMessage == #"Sources/MACCore/SettingsView.swift:4657:            if let innerStart = matched.range(of: "[ws:")?.upperBound,"#, "Row 436 Swift code preserved intact: \(r5.cleanMessage)")

    let r6 = MACLogbookWorkspaceParser.extract(
        from: "[agent] Sources/MACCore/SettingsView.swift:4667:        // Fallback extraction if no [ws:NAME] tag [ws:MAC OS]",
        canonicalMap: canonical
    )
    expect(r6.workspaceName == "MAC OS", "Row 437 badge must be MAC OS (not NAME), got \(String(describing: r6.workspaceName))")
    expect(r6.cleanMessage == "Sources/MACCore/SettingsView.swift:4667:        // Fallback extraction if no [ws:NAME] tag", "Row 437 comment preserved intact: \(r6.cleanMessage)")

    // Canonical workspace ID -> Label resolution & untagged code protection
    let slugResolved = MACLogbookWorkspaceParser.extract(
        from: "[git] Created commit abc1234 [ws:mac-os]",
        canonicalMap: canonical
    )
    expect(slugResolved.workspaceName == "MAC OS", "Slug mac-os resolves to canonical label MAC OS")

    let untaggedCode = MACLogbookWorkspaceParser.extract(
        from: "[agent] const msg = `workspace \"fake-ws\"` [ws:${workspace}]",
        canonicalMap: canonical
    )
    expect(untaggedCode.workspaceName == nil, "Template expression [ws:${workspace}] rejected when untagged")

    let genuineStage = MACLogbookWorkspaceParser.extract(
        from: "[stage] AI Agent Executing: Sticky AI",
        canonicalMap: canonical
    )
    expect(genuineStage.workspaceName == "Sticky AI", "Genuine [stage] AI Agent Executing extracts Sticky AI")

    print("✓ Logbook workspace badge extraction & embedded [ws:...] code immunity passed")
}

private func testWorkHistoryLiveQueuedAndWorkingTimers() throws {
    let baseDate = Date(timeIntervalSince1970: 1_700_000_000)

    let queuedItem = MACTimelineItem(
        id: "q-live",
        status: .queued(4),
        user: "@maksimsge",
        message: "Queued prompt",
        date: baseDate,
        formattedDate: "Today",
        resultLabel: "Queued (#4)",
        isSuccess: true,
        elapsedTime: "waiting 0s"
    )
    let workingItem = MACTimelineItem(
        id: "w-live",
        status: .working,
        user: "@maksimsge",
        message: "Running prompt",
        date: baseDate,
        formattedDate: "Today",
        resultLabel: "Working...",
        isSuccess: true,
        elapsedTime: "0s (running)"
    )
    let completedItem = MACTimelineItem(
        id: "h-done",
        status: .success,
        user: "@maksimsge",
        message: "Finished prompt",
        date: baseDate,
        formattedDate: "Today",
        resultLabel: "Success",
        isSuccess: true,
        elapsedTime: "2m 30s"
    )

    expect(queuedItem.isLiveTimerActive && workingItem.isLiveTimerActive && !completedItem.isLiveTimerActive, "Only queued and working items use live clock")
    expect(queuedItem.liveElapsedTime(now: baseDate.addingTimeInterval(14 * 60 + 44)) == "waiting 14m 44s", "Queued live timer at 14m 44s")
    expect(queuedItem.liveElapsedTime(now: baseDate.addingTimeInterval(14 * 60 + 45)) == "waiting 14m 45s", "Queued live timer ticks to 14m 45s")
    expect(queuedItem.liveElapsedTime(now: baseDate.addingTimeInterval(15 * 60)) == "waiting 15m 00s", "Queued live timer keeps 2-digit 00s without width jump")
    expect(queuedItem.liveElapsedTime(now: baseDate.addingTimeInterval(3725)) == "waiting 1h 02m 05s", "Queued live timer keeps ticking seconds past 1h")

    expect(workingItem.liveElapsedTime(now: baseDate.addingTimeInterval(4 * 60 + 21)) == "4m 21s (running)", "Working live timer at 4m 21s")
    expect(workingItem.liveElapsedTime(now: baseDate.addingTimeInterval(4 * 60 + 22)) == "4m 22s (running)", "Working live timer ticks to 4m 22s")
    expect(completedItem.liveElapsedTime(now: baseDate.addingTimeInterval(9999)) == "2m 30s", "Completed history item stays static at 2m 30s")

    let vm = WorkspaceTimelineVM()
    var refreshed = false
    let tickTime = baseDate.addingTimeInterval(262)
    vm.tick(now: tickTime, onRefresh: { refreshed = true })
    expect(!refreshed && vm.autoRefreshSecondsRemaining == 59, "1-second tick decrements countdown without waiting 60s")
    expect(vm.liveClock.now == tickTime, "1-second tick updates liveClock.now immediately")
    expect(workingItem.liveElapsedTime(now: vm.liveClock.now) == "4m 22s (running)", "Live clock drives working timer update immediately")

    print("✓ Work History live ticking queued & working timers passed")
}

private func testWorkHistoryStrictChronologicalOrderingAndConcurrency() throws {
    let tempDir = FileManager.default.temporaryDirectory
        .appendingPathComponent("mac-history-order-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    // Deliberately include shuffled timestamps, equal finishedAt tie-breaking, duplicate turn ID (older NO_CHANGES vs newer CONFIRMED),
    // missing finishedAt fallback, queued messages, and active working message
    let stateJSON = """
    {
      "workspaces": {
        "mac-os": {
          "phase": "RUNNING_AGENT",
          "activeTurn": {
            "id": "turn-1795956000000-active",
            "createdAt": "2026-11-29T14:40:00.000Z",
            "prompt": "Active running message",
            "user": "@maksimsge"
          },
          "messageQueue": [
            {
              "id": "q-1",
              "queueNumber": 1,
              "text": "Queued first",
              "user": "@maksimsge",
              "queuedAt": "2026-11-29T14:41:00.000Z"
            },
            {
              "id": "q-2",
              "queueNumber": 2,
              "text": "Queued second",
              "user": "@maksimsge",
              "queuedAt": "2026-11-29T14:42:00.000Z"
            }
          ],
          "history": [
            {
              "id": "turn-1795900000000-oldest",
              "createdAt": "2026-11-28T08:00:00.000Z",
              "finishedAt": "2026-11-28T08:05:00.000Z",
              "prompt": "Oldest success",
              "user": "@maksimsge",
              "outcome": "CONFIRMED"
            },
            {
              "id": "turn-1795940000000-newest",
              "createdAt": "2026-11-29T13:50:00.000Z",
              "finishedAt": "2026-11-29T13:55:00.000Z",
              "prompt": "Last processed success",
              "user": "@maksimsge",
              "outcome": "CONFIRMED"
            },
            {
              "id": "turn-1795920000000-dup",
              "createdAt": "2026-11-29T10:00:00.000Z",
              "finishedAt": "2026-11-29T10:02:00.000Z",
              "prompt": "Duplicate turn stale",
              "user": "@maksimsge",
              "outcome": "NO_CHANGES"
            },
            {
              "id": "turn-1795920000000-dup",
              "createdAt": "2026-11-29T10:00:00.000Z",
              "finishedAt": "2026-11-29T10:15:00.000Z",
              "prompt": "Duplicate turn finalized",
              "user": "@maksimsge",
              "outcome": "CONFIRMED"
            },
            {
              "id": "turn-1795930000000-tie-earlier",
              "createdAt": "2026-11-29T12:00:00.000Z",
              "finishedAt": "2026-11-29T12:10:00.000Z",
              "prompt": "Same-second earlier success",
              "user": "@maksimsge",
              "outcome": "CONFIRMED"
            },
            {
              "id": "turn-1795930000001-tie-later",
              "createdAt": "2026-11-29T12:01:00.000Z",
              "finishedAt": "2026-11-29T12:10:00.000Z",
              "prompt": "Same-second later success",
              "user": "@maksimsge",
              "outcome": "CONFIRMED"
            }
          ]
        }
      }
    }
    """
    try stateJSON.write(to: tempDir.appendingPathComponent("state.json"), atomically: true, encoding: .utf8)
    let ws = MACWorkspace(id: "mac-os", label: "MAC OS", path: tempDir.path)

    let expectedPrompts = [
        "Queued second",
        "Queued first",
        "Active running message",
        "Last processed success",
        "Same-second later success",
        "Same-second earlier success",
        "Duplicate turn finalized",
        "Oldest success"
    ]

    let singleLoaded = MACWorkspaceTimelineReader.loadTimeline(workspace: ws, dataDir: tempDir)
    expect(
        singleLoaded.map(\.message) == expectedPrompts,
        "Expected strict [queued -> active -> last processed -> oldest] order, got \(singleLoaded.map(\.message))"
    )
    expect(singleLoaded[6].resultLabel == "Success", "Latest finalized duplicate turn must win over older NO_CHANGES")

    // Hammer loadTimeline concurrently across 16 background threads to prove thread-safe date parsing & deterministic sort
    let group = DispatchGroup()
    let resultsLock = NSLock()
    var mismatches = 0
    for _ in 0..<24 {
        group.enter()
        DispatchQueue.global(qos: .userInitiated).async {
            let concurrentItems = MACWorkspaceTimelineReader.loadTimeline(workspace: ws, dataDir: tempDir)
            if concurrentItems.map(\.message) != expectedPrompts {
                resultsLock.lock()
                mismatches += 1
                resultsLock.unlock()
            }
            group.leave()
        }
    }
    group.wait()
    expect(mismatches == 0, "Expected 0 concurrent date-parsing/sorting mismatches across 24 parallel loads, got \(mismatches)")

    print("✓ Work History strict [queued -> active -> last processed -> oldest] ordering & thread safety passed")
}

func testActiveTurnContextualButtonsAndSubFixPrompt() throws {
    let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("mac-active-actions-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)

    let multiWs = MACWorkspace(
        id: "ai-portfolio",
        label: "AI Portfolio",
        path: "/Users/test/code/domonk/madmicrowave",
        environmentMode: "multi",
        jenkinsJobs: ["portfolio-web-stg", "portfolio-api-stg"],
        prodJenkinsJobs: ["portfolio-web-prod"]
    )

    // 1. AWAITING_COMMIT_CHOICE + sub-fix prompt parsing
    let commitStateJSON = """
    {
      "workspaces": {
        "ai-portfolio": {
          "phase": "AWAITING_COMMIT_CHOICE",
          "activeTurn": {
            "id": "turn-1795957000000-abc",
            "createdAt": "2026-11-29T13:00:00.000Z",
            "prompt": "header menu must go over cookie consest\\n[Fix]: bump z-index to 9999\\n[Fix]: keep mobile drawer backdrop behind header",
            "user": "@maksimsge",
            "files": ["src/components/Header.tsx"]
          }
        }
      }
    }
    """
    try commitStateJSON.write(to: tempDir.appendingPathComponent("state.json"), atomically: true, encoding: .utf8)

    let commitItems = MACWorkspaceTimelineReader.loadTimeline(workspace: multiWs, dataDir: tempDir)
    expect(commitItems.count == 1, "Expected 1 active turn item")
    expect(commitItems[0].resultLabel == "Awaiting Commit", "Expected Awaiting Commit label, got \(commitItems[0].resultLabel)")
    expect(commitItems[0].message == "header menu must go over cookie consest", "Main prompt extracted cleanly")
    expect(
        commitItems[0].subMessages == ["bump z-index to 9999", "keep mobile drawer backdrop behind header"],
        "Sub-fix messages extracted cleanly: \(commitItems[0].subMessages)"
    )
    expect(
        commitItems[0].availableActions.map(\.kind) == [.commitYes, .addFix, .commitNo],
        "AWAITING_COMMIT_CHOICE actions must be Commit, Fix, Cancel; got \(commitItems[0].availableActions.map(\.kind))"
    )

    // 2. Test VM inline Fix sub-message workflow & queue-actions emission
    let vm = WorkspaceTimelineVM()
    vm.items = commitItems
    let fixBtn = commitItems[0].availableActions[1]
    expect(vm.performTurnAction(fixBtn, item: commitItems[0], workspace: multiWs, dataDir: tempDir) == true, "Clicking Fix opens inline fix input")
    expect(vm.fixingItemId == commitItems[0].id, "fixingItemId matches active turn")
    vm.fixDraftText = "  ensure sticky header works on Safari  "
    expect(vm.submitAddFix(workspace: multiWs, dataDir: tempDir) == true, "Submitting fix writes queue-action file")
    expect(vm.fixingItemId == nil && vm.fixDraftText.isEmpty, "Fix editor closes and clears draft after submit")

    let actionsDir = tempDir.appendingPathComponent("queue-actions", isDirectory: true)
    let files = (try? FileManager.default.contentsOfDirectory(at: actionsDir, includingPropertiesForKeys: nil)) ?? []
    expect(files.count == 1, "Expected 1 emitted turn_action JSON file, got \(files.count)")
    let actionData = try Data(contentsOf: files[0])
    let actionObj = (try JSONSerialization.jsonObject(with: actionData)) as? [String: Any]
    expect(actionObj?["action"] as? String == "turn_action", "Payload action is turn_action")
    expect(actionObj?["workspaceId"] as? String == "ai-portfolio", "Payload workspaceId matches")
    expect(actionObj?["subAction"] as? String == "add_fix", "Payload subAction is add_fix")
    expect(actionObj?["text"] as? String == "ensure sticky header works on Safari", "Payload text trimmed cleanly")

    // 3. AWAITING_JENKINS_CHOICE (multi-job workspace)
    let jenkinsStateJSON = """
    {
      "workspaces": {
        "ai-portfolio": {
          "phase": "AWAITING_JENKINS_CHOICE",
          "activeTurn": {
            "id": "turn-1795957000000-abc",
            "createdAt": "2026-11-29T13:00:00.000Z",
            "prompt": "header menu must go over cookie consest"
          }
        }
      }
    }
    """
    try jenkinsStateJSON.write(to: tempDir.appendingPathComponent("state.json"), atomically: true, encoding: .utf8)
    let jnkItems = MACWorkspaceTimelineReader.loadTimeline(workspace: multiWs, dataDir: tempDir)
    expect(jnkItems[0].resultLabel == "Awaiting Jenkins", "Expected Awaiting Jenkins label")
    expect(
        jnkItems[0].availableActions.map(\.kind) == [.jenkinsYes, .jenkinsAll, .jenkinsNo],
        "Multi-job Jenkins choice actions must be Run Jenkins, Run All, Cancel"
    )

    // 4. AWAITING_OK_OR_REVERT (staging succeeded, prod available vs build failed)
    let okStateJSON = """
    {
      "workspaces": {
        "ai-portfolio": {
          "phase": "AWAITING_OK_OR_REVERT",
          "activeTurn": {
            "id": "turn-1795957000000-abc",
            "createdAt": "2026-11-29T13:00:00.000Z",
            "prompt": "header menu must go over cookie consest"
          }
        }
      }
    }
    """
    try okStateJSON.write(to: tempDir.appendingPathComponent("state.json"), atomically: true, encoding: .utf8)
    let okItems = MACWorkspaceTimelineReader.loadTimeline(workspace: multiWs, dataDir: tempDir)
    expect(okItems[0].resultLabel == "Confirm?", "Expected Confirm? label")
    expect(
        okItems[0].availableActions.map(\.kind) == [.okProd, .okYes, .addFix, .okRevert],
        "Multi-env confirmation actions must be Deploy Prod, Confirm, Fix, Revert"
    )

    let failedBuildStateJSON = """
    {
      "workspaces": {
        "ai-portfolio": {
          "phase": "AWAITING_OK_OR_REVERT",
          "lastError": "TS2322: Type string is not assignable to number",
          "activeTurn": {
            "id": "turn-1795957000000-abc",
            "createdAt": "2026-11-29T13:00:00.000Z",
            "prompt": "header menu must go over cookie consest"
          }
        }
      }
    }
    """
    try failedBuildStateJSON.write(to: tempDir.appendingPathComponent("state.json"), atomically: true, encoding: .utf8)
    let failItems = MACWorkspaceTimelineReader.loadTimeline(workspace: multiWs, dataDir: tempDir)
    expect(failItems[0].resultLabel == "Build Failed", "Expected Build Failed label")
    expect(
        failItems[0].availableActions.map(\.kind) == [.fixError, .addFix, .okRevert],
        "Build failure actions must be Fix Error, Fix, Revert"
    )

    print("✓ Active turn contextual buttons & sub-fix prompt passed")
}

@MainActor
private func testFullApplicationRebootOnRestart() throws {
    let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("mac-reboot-test-\(UUID().uuidString)", isDirectory: true)
    let runtimeDir = tempDir.appendingPathComponent("runtime", isDirectory: true)
    let srcDir = runtimeDir.appendingPathComponent("src", isDirectory: true)
    let dataDir = tempDir.appendingPathComponent("data", isDirectory: true)
    let launchDir = tempDir.appendingPathComponent("LaunchAgents", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    try FileManager.default.createDirectory(at: srcDir, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: dataDir, withIntermediateDirectories: true)

    // 1. Verify bundle path resolution walks Contents/MacOS/MAC up to mac.app
    let resolvedAppURL = MACAppRelaunchManager.resolveAppBundleOrExecutableURL(
        bundleURL: URL(fileURLWithPath: "/tmp/bin"),
        executableURL: URL(fileURLWithPath: "/Applications/mac.app/Contents/MacOS/MAC")
    )
    expect(resolvedAppURL.path == "/Applications/mac.app", "Expected executable inside .app bundle to resolve to mac.app")

    // 2. Verify detached shell relauncher waits for old PID to exit, then launches target executable
    let markerPath = tempDir.appendingPathComponent("relaunch-fired.txt").path
    let mockTargetURL = tempDir.appendingPathComponent("mock-mac-relaunch.sh")
    let mockTargetScript = """
    #!/bin/sh
    printf "REBOOTED_OK" > "\(markerPath)"
    """
    try mockTargetScript.write(to: mockTargetURL, atomically: true, encoding: .utf8)
    try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: mockTargetURL.path)

    let dummyOldApp = Process()
    dummyOldApp.executableURL = URL(fileURLWithPath: "/bin/sleep")
    dummyOldApp.arguments = ["0.25"]
    try dummyOldApp.run()

    try MACAppRelaunchManager.spawnDetachedRelauncher(waitingForPid: dummyOldApp.processIdentifier, targetURL: mockTargetURL)
    expect(!FileManager.default.fileExists(atPath: markerPath), "Relauncher must wait while old PID is still running")

    let relaunchWaitDeadline = Date().addingTimeInterval(3.0)
    while Date() < relaunchWaitDeadline && !FileManager.default.fileExists(atPath: markerPath) {
        RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.05))
    }
    let markerText = (try? String(contentsOfFile: markerPath, encoding: .utf8)) ?? ""
    expect(markerText == "REBOOTED_OK", "Detached relauncher must launch target after old PID exits")

    // 3. Verify clicking Restart... triggers full application reboot (not just bot restart),
    //    preserving open window/tab/workspace and restarting Telegram polling in the fresh app instance
    let argsFilePath = dataDir.appendingPathComponent("reboot-bot-args.txt").path
    let mockBot = """
    import fs from 'node:fs';
    import readline from 'node:readline';
    const rl = readline.createInterface({ input: process.stdin });
    rl.once('line', (pw) => {
      if (!pw || !pw.trim()) process.exit(2);
      fs.writeFileSync(\( String(reflecting: argsFilePath) ), process.argv.slice(2).join(' '), 'utf8');
      console.log('  Telegram Bot    : @mac_reboot_bot (https://t.me/mac_reboot_bot)');
      console.log('  Long-polling active');
      setInterval(() => {}, 1000);
    });
    process.on('SIGTERM', () => process.exit(0));
    """
    try mockBot.write(to: srcDir.appendingPathComponent("bot.mjs"), atomically: true, encoding: .utf8)

    let wsAlpha = MACWorkspace(id: "alpha", label: "Alpha", path: tempDir.path)
    let wsBeta = MACWorkspace(id: "beta", label: "Beta", path: tempDir.path)
    let store = MACConfigFileStore(dataDir: dataDir)
    try store.save(MACConfig(workspaces: [wsAlpha, wsBeta], telegramBotToken: "999999:REBOOT_TOKEN"))

    let launchMgr = LaunchAtLoginManager(
        launchAgentsDirectory: launchDir,
        executablePathProvider: { "/Applications/mac.app/Contents/MacOS/MAC" }
    )
    let oldAppState = MACAppState(
        dataDir: dataDir,
        runtimeRootURL: runtimeDir,
        sleepPreventer: SleepPreventer(),
        launchAtLoginManager: launchMgr
    )

    let nextPassword = "same-password-123"
    var capturedRelaunchStates: [MACAppRelaunchState] = []
    let oldController = MACStatusBarController(
        appState: oldAppState,
        isHeadlessTestMode: true,
        passwordProvider: { _ in nextPassword },
        appRelaunchHandler: { state in
            capturedRelaunchStates.append(state)
        }
    )
    defer { oldController.removeStatusItem() }

    // Start bot in old app instance
    oldController.handleStartClicked()
    let startWait = Date().addingTimeInterval(4.0)
    while Date() < startWait && oldAppState.status != .running(botUsername: "mac_reboot_bot") {
        RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.05))
    }
    expect(oldAppState.status == .running(botUsername: "mac_reboot_bot"), "Old app instance bot running")

    oldAppState.selectedTab = .workspaces
    oldAppState.selectedWorkspaceId = "beta"

    // Click Restart... keeping same password -> must stop old bot & invoke full app relaunch with preserveUnlockedSessions=true
    oldController.handleRestartClicked()
    expect(oldAppState.status == .stopped, "Old app bot stopped cleanly prior to process termination")
    expect(capturedRelaunchStates.count == 1, "Expected 1 full application relaunch invocation")
    expect(capturedRelaunchStates[0].shouldStartBot == true, "Relaunch state marks shouldStartBot == true")
    expect(capturedRelaunchStates[0].preserveUnlockedSessions == true, "Keeping same password preserves unlocked Telegram sessions")
    expect(capturedRelaunchStates[0].selectedTab == MACSettingsTab.workspaces.rawValue, "Relaunch state preserves selected tab")
    expect(capturedRelaunchStates[0].selectedWorkspaceId == "beta", "Relaunch state preserves selected workspace")

    // Simulate freshly launched mac.app process booting up
    let newAppState = MACAppState(
        dataDir: dataDir,
        runtimeRootURL: runtimeDir,
        sleepPreventer: SleepPreventer(),
        launchAtLoginManager: launchMgr
    )
    let newController = MACStatusBarController(
        appState: newAppState,
        isHeadlessTestMode: true,
        passwordProvider: { _ in "rotated-password-456" },
        appRelaunchHandler: { state in
            capturedRelaunchStates.append(state)
        }
    )
    defer { newController.removeStatusItem() }

    let restoredStart = newController.restoreRelaunchStateOrAutoStart()
    expect(restoredStart == true, "Rebooted app instance automatically starts Telegram bot")
    expect(newAppState.selectedTab == .workspaces, "Rebooted app instance restores selected tab")
    expect(newAppState.selectedWorkspaceId == "beta", "Rebooted app instance restores selected workspace")
    expect(
        !FileManager.default.fileExists(atPath: MACAppRelaunchManager.stateFileURL(dataDir: dataDir).path),
        "One-shot app-relaunch-state.json consumed and deleted on startup"
    )

    let newBootWait = Date().addingTimeInterval(4.0)
    while Date() < newBootWait && newAppState.status != .running(botUsername: "mac_reboot_bot") {
        RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.05))
    }
    expect(newAppState.status == .running(botUsername: "mac_reboot_bot"), "Rebooted app instance reaches .running")
    let samePwArgs = (try? String(contentsOfFile: argsFilePath, encoding: .utf8)) ?? ""
    expect(samePwArgs.contains("--preserve-sessions"), "Keeping same password passes --preserve-sessions on app reboot")

    // Click Restart... with a rotated password -> preserveUnlockedSessions must be false
    newController.handleRestartClicked()
    expect(capturedRelaunchStates.count == 2, "Second Restart... triggers full app reboot")
    expect(capturedRelaunchStates[1].preserveUnlockedSessions == false, "Rotated password resets unlocked Telegram sessions")
    _ = MACAppRelaunchManager.consumePendingRelaunchState(dataDir: dataDir)
    newAppState.stopBot()

    // Click Restart... while Stopped -> reboots app without prompting for password and stays stopped
    expect(newController.restartMenuItem.isEnabled, "Restart... menu item remains enabled even when bot is stopped")
    newController.handleRestartClicked()
    expect(capturedRelaunchStates.count == 3 && capturedRelaunchStates[2].shouldStartBot == false, "Restart while stopped reboots app in stopped state")
    _ = MACAppRelaunchManager.consumePendingRelaunchState(dataDir: dataDir)

    print("✓ Full application & Telegram bot reboot on Restart... passed")
}

private func testRepoUrlsAndStrictCiCdJobRescan() throws {
    let daiRoot = FileManager.default.temporaryDirectory.appendingPathComponent("mac-dai-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: daiRoot) }

    let chatApiRepo = daiRoot.appendingPathComponent("ai-chat-api", isDirectory: true)
    let copiedMastRepo = daiRoot.appendingPathComponent("mast", isDirectory: true)
    try FileManager.default.createDirectory(at: chatApiRepo.appendingPathComponent(".git"), withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: copiedMastRepo.appendingPathComponent(".git"), withIntermediateDirectories: true)

    // Both repos have Jenkinsfiles defining `def name = ...`, but ONLY domonkai-api is configured in DAI's CI/CD jobs!
    try "def name = 'domonkai-api'\n".write(
        to: chatApiRepo.appendingPathComponent("Jenkinsfile"),
        atomically: true,
        encoding: .utf8
    )
    try "def name = 'mast'\n".write(
        to: copiedMastRepo.appendingPathComponent("Jenkinsfile"),
        atomically: true,
        encoding: .utf8
    )

    let configuredStagingJobs = ["HS-1/DomonkAI/domonkai-api"]
    let configuredProdJobs = ["PROD/DomonkAI/domonkai-api"]

    let scanned = MACPathUtils.discoverGitRepos(
        at: daiRoot.path,
        stagingJobs: configuredStagingJobs,
        prodJobs: configuredProdJobs
    )
    expect(scanned.count == 2, "Expected both ai-chat-api and mast repos to be discovered, got \(scanned.count)")

    let apiEntry = scanned.first(where: { $0.name == "ai-chat-api" })
    let mastEntry = scanned.first(where: { $0.name == "mast" })

    expect(apiEntry?.jenkinsJobs == ["HS-1/DomonkAI/domonkai-api"], "Expected Jenkinsfile hint to match configured staging job")
    expect(apiEntry?.prodJenkinsJobs == ["PROD/DomonkAI/domonkai-api"], "Expected Jenkinsfile hint to match configured prod job")
    expect(apiEntry?.deployEnabled == true, "Expected matched CI/CD repo to have deployEnabled == true")

    expect(mastEntry != nil, "Expected copied 'mast' folder to appear as a new repository")
    expect(mastEntry?.jenkinsJob == "", "Copied 'mast' repo must NOT inherit unconfigured Jenkinsfile job 'mast', got '\(mastEntry?.jenkinsJob ?? "nil")'")
    expect(mastEntry?.jenkinsJobs.isEmpty == true, "Copied 'mast' repo must have empty staging jenkinsJobs")
    expect(mastEntry?.prodJenkinsJobs.isEmpty == true, "Copied 'mast' repo must have empty prodJenkinsJobs")
    expect(mastEntry?.deployEnabled == false, "Copied 'mast' repo without configured CI/CD job must have deployEnabled == false")

    // Verify re-scanning an existing repo that had a stale/unconfigured 'mast' job strips 'mast' while preserving URLs
    let staleExisting = [
        MACRepo(
            name: "mast",
            path: copiedMastRepo.path,
            jenkinsJob: "mast",
            prodJenkinsJob: "mast-prod",
            deployEnabled: true,
            jenkinsJobs: ["mast"],
            prodJenkinsJobs: ["mast-prod"],
            liveUrl: "https://staging-mast.example.com",
            prodLiveUrl: "https://mast.example.com"
        )
    ]
    let rescanned = MACPathUtils.discoverGitRepos(
        at: daiRoot.path,
        existingRepos: staleExisting,
        stagingJobs: configuredStagingJobs,
        prodJobs: configuredProdJobs
    )
    let cleanedMast = rescanned.first(where: { $0.name == "mast" })
    expect(cleanedMast?.jenkinsJob == "" && cleanedMast?.jenkinsJobs.isEmpty == true, "Re-scan must prune unconfigured 'mast' staging job")
    expect(cleanedMast?.prodJenkinsJob == "" && cleanedMast?.prodJenkinsJobs.isEmpty == true, "Re-scan must prune unconfigured 'mast-prod' prod job")
    expect(cleanedMast?.deployEnabled == false, "Re-scan must disable deploy when no valid CI/CD jobs remain")
    expect(cleanedMast?.liveUrl == "https://staging-mast.example.com", "Re-scan must preserve per-repo Staging URL")
    expect(cleanedMast?.prodLiveUrl == "https://mast.example.com", "Re-scan must preserve per-repo Production URL")

    // Verify per-repo liveUrl & prodLiveUrl JSON round-trip and alias decoding
    let aliasJson = """
    {
      "name": "web",
      "path": "/tmp/web",
      "stagingUrl": "https://stg.web.example.com",
      "productionUrl": "https://web.example.com"
    }
    """.data(using: .utf8)!
    let decodedAliasRepo = try JSONDecoder().decode(MACRepo.self, from: aliasJson)
    expect(decodedAliasRepo.liveUrl == "https://stg.web.example.com", "Expected stagingUrl alias to decode into MACRepo.liveUrl")
    expect(decodedAliasRepo.prodLiveUrl == "https://web.example.com", "Expected productionUrl alias to decode into MACRepo.prodLiveUrl")

    let encodedRepoData = try JSONEncoder().encode(decodedAliasRepo)
    let roundTrippedRepo = try JSONDecoder().decode(MACRepo.self, from: encodedRepoData)
    expect(roundTrippedRepo.liveUrl == "https://stg.web.example.com" && roundTrippedRepo.prodLiveUrl == "https://web.example.com", "Expected MACRepo URLs to round-trip cleanly")

    print("✓ Per-repository Staging/Production URLs & strict CI/CD job re-scan passed")
}

private func testAgentTimeoutSettingsAndMigration() throws {
    expect(MACPathUtils.defaultAgentTimeoutMinutes == 45, "Default agent timeout must be 45 minutes")
    expect(MACPathUtils.minAgentTimeoutMinutes == 5, "Minimum non-zero agent timeout must be 5 minutes")

    expect(MACPathUtils.normalizeAgentTimeoutMinutes(45) == 45, "45 minutes preserved")
    expect(MACPathUtils.normalizeAgentTimeoutMinutes(90) == 90, "90 minutes preserved without 30m cap")
    expect(MACPathUtils.normalizeAgentTimeoutMinutes(5) == 5, "5 minutes preserved")
    expect(MACPathUtils.normalizeAgentTimeoutMinutes(3) == 5, "1..4 minutes clamped to min 5")
    expect(MACPathUtils.normalizeAgentTimeoutMinutes(1) == 5, "1 minute clamped to min 5")
    expect(MACPathUtils.normalizeAgentTimeoutMinutes(0) == 0, "0 means unlimited")
    expect(MACPathUtils.normalizeAgentTimeoutMinutes(-10) == 0, "Negative clamps to 0 unlimited")

    expect(MACPathUtils.agentTimeoutString(fromMinutes: 45) == "45m0s", "45 min -> 45m0s")
    expect(MACPathUtils.agentTimeoutString(fromMinutes: 5) == "5m0s", "5 min -> 5m0s")
    expect(MACPathUtils.agentTimeoutString(fromMinutes: 0) == "0s", "0 min -> 0s unlimited")

    // Legacy config with only `"agentTimeout": "30m0s"` and no `agentTimeoutMinutes` migrates to 45m0s
    let legacyJson = """
    {
      "telegramBotToken": "123:ABC",
      "agentTimeout": "30m0s"
    }
    """.data(using: .utf8)!
    let migratedCfg = try JSONDecoder().decode(MACConfig.self, from: legacyJson)
    expect(migratedCfg.agentTimeoutMinutes == 45 && migratedCfg.agentTimeout == "45m0s", "Legacy implicit 30m0s must migrate to 45m0s")

    // Explicit `agentTimeoutMinutes: 0` (Unlimited) and `agentTimeoutMinutes: 30` round-trip accurately
    let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("mac-timeout-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }
    let store = MACConfigFileStore(dataDir: tempDir)

    try store.save(MACConfig(agentTimeoutMinutes: 0))
    let unlimitedLoaded = store.load()
    expect(unlimitedLoaded.agentTimeoutMinutes == 0 && unlimitedLoaded.agentTimeout == "0s", "Unlimited timeout (0 -> 0s) must persist")

    try store.save(MACConfig(agentTimeoutMinutes: 3))
    let clampedLoaded = store.load()
    expect(clampedLoaded.agentTimeoutMinutes == 5 && clampedLoaded.agentTimeout == "5m0s", "Sub-minimum timeout (3 -> 5m0s) must clamp and persist")

    try store.save(MACConfig(agentTimeoutMinutes: 60))
    let sixtyLoaded = store.load()
    expect(sixtyLoaded.agentTimeoutMinutes == 60 && sixtyLoaded.agentTimeout == "60m0s", "60-minute timeout must persist without cap")

    print("✓ Agent Timeout settings (default 45 min, min 5 min, 0 = unlimited) & migration passed")
}

private func testAgyModelAutodetectionAndOrchestratorLevels() throws {
    let rawAgyStdout = [
        "\r⠋ Fetching available models...\r⠙ Fetching available models...\rgemini-4-neon-high\tGemini 4 Neon (High)",
        "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
        "gemini-4-neon-medium\tGemini 4 Neon (Medium)",
        "gemini-4-neon-low\tGemini 4 Neon (Low)",
        "gemini-4-carbon-medium\tGemini 4 Carbon (Medium)",
        "gemini-4-carbon-high\tGemini 4 Carbon (High)",
        "gemini-4-carbon-low\tGemini 4 Carbon (Low)",
        "gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)",
        "gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)",
        "gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)",
        "gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)",
        "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
        "gemini-pro-orchestrator\tOrchestrator (Carbon)",
        "gemini-pro-orchestrator-argon\tOrchestrator (Argon)",
        "claude-opus-5-5-low\tClaude Opus 5.5 (Low)",
        "claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)",
        "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
        "claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)",
        "claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)",
        "claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)",
        "gemini-5-krypton-low\tGemini 5 Krypton (Low)",
        "gemini-5-krypton-high\tGemini 5 Krypton (High)"
    ].joined(separator: "\n")

    let parsed = MACModelOption.parseAgyModelsOutput(rawAgyStdout)
    let parsedIds = parsed.map(\.id)
    let parsedLabels = parsed.map(\.label)

    // Must produce exactly 7 unique families (zero -Low/-Medium/-High/-Xhigh or Orchestrator Neon/Argon duplicates, zero tab artifacts)
    expect(parsed.count == 7, "Expected 7 unique model families from agy models output, got \(parsed.count): \(parsedIds)")
    expect(Set(parsedIds).count == parsed.count, "Parsed model IDs must be strictly unique")
    expect(parsedLabels.allSatisfy { !$0.contains("\t") && !$0.contains("Xhigh") && !$0.contains("5 5") }, "Labels must be clean without tab or suffix artifacts: \(parsedLabels)")

    let orchOpt = parsed.first(where: { $0.id == "gemini-pro-orchestrator" })
    expect(orchOpt?.label == "Orchestrator", "Orchestrator submodels must collapse into single 'Orchestrator' label, got '\(orchOpt?.label ?? "nil")'")
    expect(orchOpt?.tieredLevels == ["low", "medium", "high"], "Orchestrator must support low/medium/high levels")
    expect(!parsedIds.contains("gemini-pro-orchestrator-neon") && !parsedIds.contains("gemini-pro-orchestrator-argon"), "Orchestrator submodels must not appear separately")

    let neonOpt = parsed.first(where: { $0.id == "gemini-4-neon" })
    expect(neonOpt?.label == "Gemini 4 Neon" && neonOpt?.tieredLevels == ["low", "medium", "high", "xhigh"], "Neon levels preserved")

    let opusOpt = parsed.first(where: { $0.id == "claude-opus-5-5" })
    expect(opusOpt?.label == "Claude Opus 5.5" && opusOpt?.tieredLevels == ["low", "medium", "high"], "Claude Opus 5.5 label and levels preserved")

    let kryptonOpt = parsed.first(where: { $0.id == "gemini-5-krypton" })
    expect(kryptonOpt?.label == "Gemini 5 Krypton" && kryptonOpt?.tieredLevels == ["low", "high"], "Future tiered models strip (Low)/(High) from label cleanly")

    // Merging autodetected models into engine options produces zero duplicates
    let mergedAgy = MACModelOption.options(forEngine: "agy", autodetectedAgyModels: parsed)
    expect(Set(mergedAgy.map(\.id)).count == mergedAgy.count, "Merged AGY options must have zero duplicate IDs")
    expect(mergedAgy.contains(where: { $0.id == "gemini-pro-orchestrator" && $0.label == "Orchestrator" }), "Merged AGY options include single Orchestrator")
    expect(mergedAgy.contains(where: { $0.id == "gemini-5-krypton" && $0.label == "Gemini 5 Krypton" }), "Merged AGY options include newly autodetected family")

    // Verify Orchestrator overall level -> CLI modelId resolution (low -> argon, medium -> base/carbon, high -> neon)
    let orchLow = MACModelOption.normalizeFamilyAndLevel(rawModel: "gemini-pro-orchestrator", rawLevel: "low")
    expect(orchLow.family == "gemini-pro-orchestrator" && orchLow.level == "low" && orchLow.modelId == "gemini-pro-orchestrator-argon" && orchLow.displayLabel == "Orchestrator (low)", "Orchestrator low -> argon")

    let orchMed = MACModelOption.normalizeFamilyAndLevel(rawModel: "gemini-pro-orchestrator", rawLevel: "medium")
    expect(orchMed.family == "gemini-pro-orchestrator" && orchMed.level == "medium" && orchMed.modelId == "gemini-pro-orchestrator" && orchMed.displayLabel == "Orchestrator (medium)", "Orchestrator medium -> carbon/base")

    let orchHigh = MACModelOption.normalizeFamilyAndLevel(rawModel: "gemini-pro-orchestrator", rawLevel: "high")
    expect(orchHigh.family == "gemini-pro-orchestrator" && orchHigh.level == "high" && orchHigh.modelId == "gemini-pro-orchestrator-neon" && orchHigh.displayLabel == "Orchestrator (high)", "Orchestrator high -> neon")

    let orchClamp = MACModelOption.normalizeFamilyAndLevel(rawModel: "gemini-pro-orchestrator", rawLevel: "xhigh")
    expect(orchClamp.level == "high" && orchClamp.modelId == "gemini-pro-orchestrator-neon", "Orchestrator clamps xhigh to high -> neon")

    let orchReloadArgon = MACModelOption.normalizeFamilyAndLevel(rawModel: "gemini-pro-orchestrator-argon", rawLevel: "")
    expect(orchReloadArgon.family == "gemini-pro-orchestrator" && orchReloadArgon.level == "low", "Saved argon submodel resolves back to Orchestrator (low)")

    print("✓ AGY model autodetection (tab/spinner parsing, effort deduplication) & single Orchestrator level mapping passed")
}

@MainActor
private func testSectionNoticesAndGlobalFatalBannerPolicy() throws {
    let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("mac-banners-\(UUID().uuidString)", isDirectory: true)
    let launchDir = tempDir.appendingPathComponent("LaunchAgents", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }
    try FileManager.default.createDirectory(at: launchDir, withIntermediateDirectories: true)

    let launchMgr = LaunchAtLoginManager(
        launchAgentsDirectory: launchDir,
        executablePathProvider: { "/Applications/mac.app/Contents/MacOS/MAC" }
    )
    let appState = MACAppState(
        dataDir: tempDir,
        runtimeRootURL: tempDir,
        sleepPreventer: SleepPreventer(),
        launchAtLoginManager: launchMgr
    )

    // 1. Local section actions (saving config, toggling autostart) must NOT show in the top global banner
    expect(appState.saveConfigToDisk(banner: "Saved settings") == true, "Config save succeeds")
    expect(appState.statusBannerMessage == nil, "Routine config save must NOT populate top global banner")

    appState.toggleLaunchAtLogin(true)
    expect(appState.statusBannerMessage == nil, "Toggling Autostart must NOT populate top global banner")
    expect(appState.generalSectionNotice?.severity == .success, "Toggling Autostart sets General block section notice")

    // 2. Ordinary tool command/code output mentioning 'quota exceeded' must NOT trigger global banner
    appState.processLogChunkForTesting("[agent] [ws:DAI] $ grep -rn \"quota exceeded\" src/\n")
    expect(appState.statusBannerMessage == nil, "Grep/tool output must not falsely trigger global quota banner")

    // 3. Global model quota/limits exhausted DO appear in top global banner with .warning severity
    appState.processLogChunkForTesting("[agent] [ws:DAI] Agent stopped/failed in workspace \"DAI\": RESOURCE_EXHAUSTED: quota exceeded for model\n")
    expect(appState.statusBannerMessage?.contains("Model limits exhausted") == true, "Model quota exhaustion must populate top global banner")
    expect(appState.globalBannerSeverity == .warning, "Model quota exhaustion uses warning severity")

    appState.clearGlobalAlert()
    expect(appState.statusBannerMessage == nil, "clearGlobalAlert clears top banner")

    // 4. Explicit Global Notice from bot quota monitor populates top global banner
    appState.processLogChunkForTesting("[bot] ⚠️ Global Notice: Model limits exhausted — Gemini 5h quota exhausted (0% remaining, resets in 2H).\n")
    expect(appState.statusBannerMessage?.contains("5h quota exhausted") == true, "Explicit Global Notice populates top global banner")
    expect(appState.globalBannerSeverity == .warning, "Explicit Global Notice uses warning severity")

    // 5. Fatal startup errors populate top global banner with .error severity
    appState.processLogChunkForTesting("[bot] Fatal startup error: Invalid Telegram Bot Token (401 Unauthorized)\n")
    expect(appState.statusBannerMessage?.contains("Fatal startup error") == true, "Fatal startup error populates top global banner")
    expect(appState.globalBannerSeverity == .error, "Fatal startup error uses error severity")

    print("✓ Section-scoped block notices & global fatal/quota top banner policy passed")
}

@main
struct MACAppTests {
    static func main() {
        setenv("MAC_DISABLE_AUTO_LAUNCH_AGENT", "1", 1)
        setenv("MAC_HEADLESS_TEST", "1", 1)
        let _ = NSApplication.shared
        NSApplication.shared.setActivationPolicy(.accessory)

        do {
            try testJobParsingAndRepoDiscovery()
            try testGitRemoteWebURLAndMultiJobMapping()
            try testConfigStoreRoundTrip()
            try testEngineModelFilteringAndEngineConfiguration()
            try testWorkspaceDetailTabsAndTimelineHistory()
            try testSleepPreventerAndLaunchAgent()
            try testLogbookWorkspaceBadgeExtractionWithEmbeddedCodeTags()
            try testWorkHistoryLiveQueuedAndWorkingTimers()
            try testWorkHistoryStrictChronologicalOrderingAndConcurrency()
            try testActiveTurnContextualButtonsAndSubFixPrompt()
            try testRepoUrlsAndStrictCiCdJobRescan()
            try testAgentTimeoutSettingsAndMigration()
            try testAgyModelAutodetectionAndOrchestratorLevels()
            try MainActor.assumeIsolated {
                try testSectionNoticesAndGlobalFatalBannerPolicy()
                try testConfigExportImportAndCrypto()
                try testMenuBarControllerAndBotLifecycle()
                try testAutoStartPersistenceAndBotWatchdogRecovery()
                try testResourceMonitorAndMetrics()
                try testFilterPlaceholderStabilityAndClickOutsideUnfocus()
                try testLogbookMultiRowSelectionAndSmartAutoScroll()
                try testWorkHistoryQueuedMessageEditAndDelete()
                try testAutoSaveStatusPillAndAutoApproveCommitsPersistence()
                try testFileDiffLoadingAndSyntaxHighlighting()
                try testWorkHistoryStatPillsAndHoverTooltips()
                try testTopTabStateSectionAndScrollPreservation()
                try testFullApplicationRebootOnRestart()
                try testAutoUpdateThrottleMenuAndConfigPersistence()
                try testSingleInstanceGuardAndTransientStartupRecovery()
            }
            print("✅ All MAC macOS native app tests passed!")
        } catch {
            fputs("❌ Unexpected error in tests: \(error)\n", stderr)
            exit(1)
        }
    }
}

private final class MockUpdateURLProtocol: URLProtocol {
    static let lock = NSLock()
    nonisolated(unsafe) static var requestCount: Int = 0
    nonisolated(unsafe) static var responseData: Data = Data()

    static func reset(responseJSON: String) {
        lock.lock()
        defer { lock.unlock() }
        requestCount = 0
        responseData = responseJSON.data(using: .utf8) ?? Data()
    }

    static func currentRequestCount() -> Int {
        lock.lock()
        defer { lock.unlock() }
        return requestCount
    }

    override class func canInit(with request: URLRequest) -> Bool {
        true
    }

    override class func canonicalRequest(for request: URLRequest) -> URLRequest {
        request
    }

    override func startLoading() {
        let data: Data
        Self.lock.lock()
        Self.requestCount += 1
        data = Self.responseData
        Self.lock.unlock()

        let url = request.url ?? URL(string: "https://api.github.com/repos/madmicrowave/mobile-agent-control/releases/latest")!
        let response = HTTPURLResponse(url: url, statusCode: 200, httpVersion: "HTTP/1.1", headerFields: ["Content-Type": "application/json"])!
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: data)
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

@MainActor
private func testAutoUpdateThrottleMenuAndConfigPersistence() throws {
    // 1. Version comparison & GitHub release JSON parsing
    expect(MACAppUpdater.compareVersions("3.3.1", "3.3.0") == .orderedDescending, "3.3.1 > 3.3.0")
    expect(MACAppUpdater.compareVersions("v3.3.0", "3.3.0") == .orderedSame, "v3.3.0 == 3.3.0")
    expect(MACAppUpdater.compareVersions("3.2.9", "3.3.0") == .orderedAscending, "3.2.9 < 3.3.0")

    let sampleJSON = """
    {
      "tag_name": "v3.4.0",
      "html_url": "https://github.com/madmicrowave/mobile-agent-control/releases/tag/v3.4.0",
      "body": "Auto-update release notes",
      "assets": [
        {
          "name": "mac-macOS.zip",
          "browser_download_url": "https://github.com/madmicrowave/mobile-agent-control/releases/download/v3.4.0/mac-macOS.zip"
        }
      ]
    }
    """.data(using: .utf8)!
    let parsed = MACAppUpdater.parseLatestRelease(from: sampleJSON)
    expect(parsed?.version == "3.4.0", "Parsed tag_name into normalized version 3.4.0")
    expect(parsed?.downloadURL.lastPathComponent == "mac-macOS.zip", "Selected mac-macOS.zip release asset")

    // 2. 1-hour throttle logic
    let suiteName = "com.domonk.mac.test.\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: suiteName)!
    defer { defaults.removePersistentDomain(forName: suiteName) }

    var fakeNow = Date(timeIntervalSince1970: 1_700_000_000)
    let updater = MACAppUpdater(
        currentVersion: "3.3.0",
        userDefaults: defaults,
        nowProvider: { fakeNow },
        isHeadlessTestMode: false
    )
    expect(updater.shouldPerformAutomaticCheck() == true, "First launch check is allowed")

    defaults.set(fakeNow.timeIntervalSince1970, forKey: MACAppUpdater.lastCheckDefaultsKey)
    let updaterReopened = MACAppUpdater(
        currentVersion: "3.3.0",
        userDefaults: defaults,
        nowProvider: { fakeNow },
        isHeadlessTestMode: false
    )
    fakeNow = fakeNow.addingTimeInterval(1800) // 30 minutes later (< 1 hour)
    expect(updaterReopened.shouldPerformAutomaticCheck() == false, "Must skip auto-check within 1 hour")
    updaterReopened.checkForUpdatesOnLaunchIfNeeded(autoUpdateEnabled: true)
    if case let .upToDate(ver, _, fromCache) = updaterReopened.state {
        expect(ver == "3.3.0" && fromCache, "Reopen within 1 hour sets cached upToDate state")
    } else {
        expect(false, "Expected cached .upToDate state when reopened within 1 hour")
    }

    fakeNow = fakeNow.addingTimeInterval(1801) // > 1 hour total
    expect(updaterReopened.shouldPerformAutomaticCheck() == true, "Allows check after 1 hour has elapsed")

    // 2b. Manual click burst throttle (> 4 clicks in 1 minute -> block for 1 hour)
    var burstNow = Date(timeIntervalSince1970: 1_700_010_000)
    let burstUpdater = MACAppUpdater(
        currentVersion: "3.3.1",
        userDefaults: defaults,
        nowProvider: { burstNow },
        isHeadlessTestMode: false,
        manualPreCheckDelaySeconds: 0
    )
    expect(burstUpdater.recordManualCheckAttempt() == true, "Manual click 1/4 allowed")
    burstNow = burstNow.addingTimeInterval(5)
    expect(burstUpdater.recordManualCheckAttempt() == true, "Manual click 2/4 allowed")
    burstNow = burstNow.addingTimeInterval(5)
    expect(burstUpdater.recordManualCheckAttempt() == true, "Manual click 3/4 allowed")
    burstNow = burstNow.addingTimeInterval(5)
    expect(burstUpdater.recordManualCheckAttempt() == true, "Manual click 4/4 allowed")
    burstNow = burstNow.addingTimeInterval(5)
    expect(burstUpdater.recordManualCheckAttempt() == false, "Manual click 5 in 1 minute triggers 1-hour block")
    burstUpdater.checkForUpdatesInline()
    if case let .upToDate(ver, _, fromCache) = burstUpdater.state {
        expect(ver == "3.3.1" && fromCache, "Blocked manual check shows up to date")
    } else {
        expect(false, "Expected .upToDate when manual update check is blocked")
    }
    burstNow = burstNow.addingTimeInterval(1800) // 30 minutes later: still blocked
    expect(burstUpdater.recordManualCheckAttempt() == false, "Manual check remains blocked during 1-hour window")
    burstNow = burstNow.addingTimeInterval(1801) // > 1 hour later: unblocked
    expect(burstUpdater.recordManualCheckAttempt() == true, "Manual check unblocks after 1 hour")

    // 2c. Updating to a new version resets manual throttle counters & block immediately
    expect(burstUpdater.recordManualCheckAttempt() == true, "Click 2 before block")
    expect(burstUpdater.recordManualCheckAttempt() == true, "Click 3 before block")
    expect(burstUpdater.recordManualCheckAttempt() == true, "Click 4 before block")
    expect(burstUpdater.recordManualCheckAttempt() == false, "Click 5 triggers 1-hour block again")
    let updatedAppUpdater = MACAppUpdater(
        currentVersion: "3.3.5",
        userDefaults: defaults,
        nowProvider: { burstNow },
        isHeadlessTestMode: false
    )
    expect(updatedAppUpdater.recordManualCheckAttempt() == true, "New app version resets manual throttle counters immediately")

    // 2d. Manual check pre-API loader delay (default 3.0s) in both inline app settings & separate update window
    expect(MACAppUpdater.defaultManualPreCheckDelaySeconds == 3.0, "Default manual pre-check await animation must be 3.0 seconds")
    let upToDateJSON = """
    {
      "tag_name": "v3.3.5",
      "html_url": "https://github.com/madmicrowave/mobile-agent-control/releases/tag/v3.3.5",
      "body": "Latest release",
      "assets": [
        {
          "name": "mac-macOS.zip",
          "browser_download_url": "https://github.com/madmicrowave/mobile-agent-control/releases/download/v3.3.5/mac-macOS.zip"
        }
      ]
    }
    """
    MockUpdateURLProtocol.reset(responseJSON: upToDateJSON)
    let mockSessionConfig = URLSessionConfiguration.ephemeral
    mockSessionConfig.protocolClasses = [MockUpdateURLProtocol.self]
    let mockSession = URLSession(configuration: mockSessionConfig)
    defer { mockSession.invalidateAndCancel() }

    let delaySuite = "com.domonk.mac.delay.test.\(UUID().uuidString)"
    let delayDefaults = UserDefaults(suiteName: delaySuite)!
    defer { delayDefaults.removePersistentDomain(forName: delaySuite) }

    var windowOpenedCount = 0
    let delayedUpdater = MACAppUpdater(
        currentVersion: "3.3.5",
        userDefaults: delayDefaults,
        session: mockSession,
        nowProvider: { Date(timeIntervalSince1970: 1_700_020_000) },
        isHeadlessTestMode: false,
        manualPreCheckDelaySeconds: 0.35
    )
    delayedUpdater.onShowUpdateWindow = {
        windowOpenedCount += 1
    }

    // Inline app check: shows .checking immediately and waits before hitting API
    delayedUpdater.checkForUpdatesInline()
    expect(delayedUpdater.state == .checking, "In-app check immediately enters .checking loader state")
    expect(windowOpenedCount == 0, "In-app check stays inline while checking")
    RunLoop.main.run(until: Date().addingTimeInterval(0.12))
    expect(MockUpdateURLProtocol.currentRequestCount() == 0, "API request must NOT start during in-app pre-check loader delay")
    expect(delayedUpdater.state == .checking, "In-app check remains in .checking during await animation")

    let inlineDeadline = Date().addingTimeInterval(2.0)
    while Date() < inlineDeadline {
        if case .upToDate = delayedUpdater.state { break }
        RunLoop.main.run(until: Date().addingTimeInterval(0.02))
    }
    expect(MockUpdateURLProtocol.currentRequestCount() == 1, "API request executes once after in-app loader delay")
    if case let .upToDate(ver, _, fromCache) = delayedUpdater.state {
        expect(ver == "3.3.5" && !fromCache, "In-app check resolves from API after loader delay")
    } else {
        expect(false, "Expected .upToDate after delayed in-app check, got \(delayedUpdater.state)")
    }

    // Separate update window check: opens window, shows .checking, waits before API, then updates UI
    delayedUpdater.checkForUpdatesFromMenu(force: true)
    expect(windowOpenedCount == 1, "Menu/window check opens separate update window")
    expect(delayedUpdater.state == .checking, "Separate window check immediately enters .checking loader state")
    RunLoop.main.run(until: Date().addingTimeInterval(0.12))
    expect(MockUpdateURLProtocol.currentRequestCount() == 1, "API request must NOT start during separate-window pre-check loader delay")
    expect(delayedUpdater.state == .checking, "Separate window remains in .checking during await animation")

    let windowDeadline = Date().addingTimeInterval(2.0)
    while Date() < windowDeadline {
        if case .upToDate = delayedUpdater.state { break }
        RunLoop.main.run(until: Date().addingTimeInterval(0.02))
    }
    expect(MockUpdateURLProtocol.currentRequestCount() == 2, "API request executes once after separate-window loader delay")
    if case let .upToDate(ver, _, fromCache) = delayedUpdater.state {
        expect(ver == "3.3.5" && !fromCache, "Separate-window check resolves from API after loader delay")
    } else {
        expect(false, "Expected .upToDate after delayed separate-window check, got \(delayedUpdater.state)")
    }

    // Throttled 5th click still animates .checking for delay and skips API call
    expect(delayedUpdater.recordManualCheckAttempt() == true, "3rd click allowed")
    expect(delayedUpdater.recordManualCheckAttempt() == true, "4th click allowed")
    expect(delayedUpdater.recordManualCheckAttempt() == false, "5th click triggers manual burst block")
    delayedUpdater.checkForUpdatesInline()
    expect(delayedUpdater.state == .checking, "Blocked manual check still displays loader animation first")
    let blockedDeadline = Date().addingTimeInterval(2.0)
    while Date() < blockedDeadline {
        if case .upToDate = delayedUpdater.state { break }
        RunLoop.main.run(until: Date().addingTimeInterval(0.02))
    }
    expect(MockUpdateURLProtocol.currentRequestCount() == 2, "Blocked manual check does not perform extra API call")
    if case let .upToDate(ver, _, fromCache) = delayedUpdater.state {
        expect(ver == "3.3.5" && fromCache, "Blocked manual check resolves cleanly to cached upToDate after loader")
    } else {
        expect(false, "Expected cached .upToDate after blocked manual check loader")
    }

    // 3. MACConfig.autoUpdateEnabled and preventSleepWhileRunning default to true and round-trip false
    let defaultCfg = MACConfig()
    expect(defaultCfg.autoUpdateEnabled == true, "autoUpdateEnabled defaults to true")
    expect(defaultCfg.preventSleepWhileRunning == true, "preventSleepWhileRunning defaults to true")

    let tmpDir = FileManager.default.temporaryDirectory.appendingPathComponent("mac-autoupdate-\(UUID().uuidString)")
    defer { try? FileManager.default.removeItem(at: tmpDir) }
    let store = MACConfigFileStore(dataDir: tmpDir)
    var customCfg = MACConfig()
    customCfg.autoUpdateEnabled = false
    customCfg.preventSleepWhileRunning = false
    customCfg.workspaces = [
        MACWorkspace(
            id: "pkg-ws",
            label: "Package WS",
            path: tmpDir.path,
            buildRules: "pkg-core is a package: tag vX.Y.Z on change and require in app-web.",
            branch: "feature/payments",
            historyCount: 12
        )
    ]
    try store.save(customCfg)
    let reloadedCfg = store.load()
    expect(reloadedCfg.autoUpdateEnabled == false, "autoUpdateEnabled=false persists across save/load")
    expect(reloadedCfg.preventSleepWhileRunning == false, "preventSleepWhileRunning=false persists across save/load")
    expect(
        reloadedCfg.workspaces.first?.buildRules == "pkg-core is a package: tag vX.Y.Z on change and require in app-web.",
        "workspace buildRules persists across save/load"
    )
    expect(reloadedCfg.workspaces.first?.branch == "feature/payments", "workspace branch persists across save/load")
    expect(reloadedCfg.defaultHistoryCount == 20, "defaultHistoryCount is fixed at 20 everywhere")
    expect(reloadedCfg.workspaces.first?.historyCount == nil, "workspace historyCount override is cleared (always 20)")

    // 4. Menu bar has Check for Updates... right after Restart... and About has Terms & Policy
    let appState = MACAppState(dataDir: tmpDir)
    let bar = MACStatusBarController(appState: appState, isHeadlessTestMode: true)
    let restartIdx = bar.menu.index(of: bar.restartMenuItem)
    let updateIdx = bar.menu.index(of: bar.checkForUpdatesMenuItem)
    expect(restartIdx >= 0 && updateIdx == restartIdx + 1, "Check for Updates... is placed right after Restart...")
    bar.openUpdateWindow()
    expect(bar.updateWindow != nil, "openUpdateWindow creates updateWindow")
    bar.openAbout()
    expect(bar.aboutWindow != nil, "openAbout creates aboutWindow")
    bar.removeStatusItem()

    // 5. Remote restart_app & update_app control lines from Telegram bot
    var remoteRestarted = false
    var capturedRelaunchState: MACAppRelaunchState?
    let remoteBar = MACStatusBarController(
        appState: appState,
        isHeadlessTestMode: true,
        appRelaunchHandler: { state in
            remoteRestarted = true
            capturedRelaunchState = state
        }
    )
    var remoteUpdateChatId: String?
    appState.onRemoteUpdateAppRequested = { chatId in
        remoteUpdateChatId = chatId
    }
    expect(
        appState.processRemoteControlLine(#"__MAC_CONTROL__:{"action":"restart_app","chatId":"999"}"#) == true,
        "processRemoteControlLine handles restart_app"
    )
    expect(remoteRestarted && capturedRelaunchState?.preserveUnlockedSessions == true, "Remote restart preserves unlocked Telegram sessions")
    expect(
        appState.processRemoteControlLine(#"__MAC_CONTROL__:{"action":"update_app","chatId":"777"}"#) == true,
        "processRemoteControlLine handles update_app"
    )
    expect(remoteUpdateChatId == "777", "Remote update passes chatId")
    expect(
        appState.processRemoteControlLine("normal log line") == false,
        "Normal log lines are not treated as control commands"
    )
    remoteBar.removeStatusItem()

    print("✓ Auto-update (1h throttle, version parsing, menu item, update window & config) passed")
}

@MainActor
private func testSingleInstanceGuardAndTransientStartupRecovery() throws {
    let tempDir = FileManager.default.temporaryDirectory.appendingPathComponent("mac-single-inst-\(UUID().uuidString)", isDirectory: true)
    let dataDir = tempDir.appendingPathComponent("data", isDirectory: true)
    let runtimeDir = tempDir.appendingPathComponent("runtime", isDirectory: true)
    let launchDir = tempDir.appendingPathComponent("LaunchAgents", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    try FileManager.default.createDirectory(at: dataDir, withIntermediateDirectories: true)
    try FileManager.default.createDirectory(at: runtimeDir.appendingPathComponent("src", isDirectory: true), withIntermediateDirectories: true)

    // 1. Atomic flock single-instance lock rejects a concurrent duplicate instance immediately
    let primaryGuard = MACSingleInstanceGuard(dataDir: dataDir)
    let duplicateGuard = MACSingleInstanceGuard(dataDir: dataDir)
    expect(primaryGuard.acquire(retryTimeout: 0) == true, "First MACSingleInstanceGuard must acquire flock lock")
    expect(primaryGuard.isLocked == true, "First guard marks isLocked == true")
    expect(duplicateGuard.acquire(retryTimeout: 0.15) == false, "Duplicate MACSingleInstanceGuard must fail while primary holds lock")
    expect(duplicateGuard.isLocked == false, "Duplicate guard must not report locked")

    // Releasing primary lock allows relaunched process to acquire immediately
    primaryGuard.release()
    expect(primaryGuard.isLocked == false, "Released guard clears isLocked")
    expect(duplicateGuard.acquire(retryTimeout: 0.2) == true, "Relaunched guard acquires lock after primary releases")
    duplicateGuard.release()

    // 2. Transient "Fatal startup error:" banner clears automatically once bot reaches .running
    let appState = MACAppState(
        dataDir: dataDir,
        runtimeRootURL: runtimeDir,
        sleepPreventer: SleepPreventer(),
        launchAtLoginManager: LaunchAtLoginManager(
            launchAgentsDirectory: launchDir,
            executablePathProvider: { "/Applications/MAC.app/Contents/MacOS/MAC" }
        )
    )
    appState.processLogChunkForTesting("[bot] Fatal startup error: Telegram API request timed out")
    expect(appState.statusBannerMessage == "Fatal startup error: Telegram API request timed out", "Transient startup error displays initially")
    appState.processLogChunkForTesting("  Telegram Bot    : @mac_recovered_bot")
    expect(appState.status == .running(botUsername: "mac_recovered_bot"), "Bot transitions to .running when recovered")
    expect(appState.statusBannerMessage == nil, "Transient startup error banner clears automatically once running")

    // 3. Stale PID belonging to unrelated current process is never treated as bot.mjs
    expect(MACAppState.isBotProcessIdentifier(getpid()) == false, "Non-bot PID must never be killed as orphan bot.mjs")

    // 4. build-app.sh Info.plist enables LSMultipleInstancesProhibited
    let projectRoot = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
    let buildScriptPath = projectRoot.appendingPathComponent("scripts/build-app.sh").path
    let buildScript = try String(contentsOfFile: buildScriptPath, encoding: .utf8)
    expect(buildScript.contains("<key>LSMultipleInstancesProhibited</key>"), "Info.plist template must include LSMultipleInstancesProhibited")

    print("✓ Single-instance flock guard, LSMultipleInstancesProhibited, and transient startup recovery passed")
}
