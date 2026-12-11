import Foundation

public enum MACTimelineStatus: Equatable, Hashable {
    case working
    case queued(Int)
    case success
    case failed
    case discarded

    public var title: String {
        switch self {
        case .working: return "Working..."
        case .queued(let pos): return "Queued (#\(pos))"
        case .success: return "Success"
        case .failed: return "Failed"
        case .discarded: return "Discarded"
        }
    }

    public var systemImage: String {
        switch self {
        case .working: return "hourglass"
        case .queued: return "tray.and.arrow.down.fill"
        case .success: return "checkmark.circle.fill"
        case .failed: return "xmark.circle.fill"
        case .discarded: return "trash.fill"
        }
    }
}

public struct MACTimelineCommit: Identifiable, Equatable, Hashable {
    public let id: String
    public let repoName: String
    public let branch: String
    public let shortSha: String
    public let commitMessage: String
    public let changedFiles: [String]

    public init(
        id: String = UUID().uuidString,
        repoName: String,
        branch: String,
        shortSha: String,
        commitMessage: String,
        changedFiles: [String] = []
    ) {
        self.id = id
        self.repoName = repoName
        self.branch = branch
        self.shortSha = shortSha
        self.commitMessage = commitMessage
        self.changedFiles = changedFiles
    }
}

public struct MACTimelineAttachment: Identifiable, Equatable, Hashable {
    public let id: String
    public let path: String
    public let fileName: String
    public let displayName: String

    public init(path: String, fileName: String? = nil, displayName: String? = nil) {
        self.path = path
        let base = fileName?.trimmingCharacters(in: .whitespacesAndNewlines)
        let resolvedFileName = (base?.isEmpty == false) ? base! : URL(fileURLWithPath: path).lastPathComponent
        self.fileName = resolvedFileName
        let disp = displayName?.trimmingCharacters(in: .whitespacesAndNewlines)
        self.displayName = (disp?.isEmpty == false) ? disp! : resolvedFileName
        self.id = path
    }
}

public enum MACTimelineTurnActionStyle: String, Equatable, Hashable {
    case success
    case primary
    case secondary
    case destructive
}

public enum MACTimelineTurnActionKind: String, Equatable, Hashable {
    case stopAgent = "stop_agent"
    case commitYes = "commit_yes"
    case commitNo = "commit_no"
    case addFix = "add_fix"
    case retryPush = "retry_push"
    case jenkinsYes = "jenkins_yes"
    case jenkinsAll = "jenkins_all"
    case jenkinsNo = "jenkins_no"
    case revertJenkinsYes = "revert_jenkins_yes"
    case revertJenkinsAll = "revert_jenkins_all"
    case revertJenkinsNo = "revert_jenkins_no"
    case okProd = "ok_prod"
    case okYes = "ok_yes"
    case okRevert = "ok_revert"
    case fixError = "fix_error"
}

public struct MACTimelineTurnAction: Identifiable, Equatable, Hashable {
    public var id: String { kind.rawValue }
    public let kind: MACTimelineTurnActionKind
    public let title: String
    public let systemImage: String
    public let style: MACTimelineTurnActionStyle
    public let helpText: String

    public init(
        kind: MACTimelineTurnActionKind,
        title: String,
        systemImage: String,
        style: MACTimelineTurnActionStyle,
        helpText: String
    ) {
        self.kind = kind
        self.title = title
        self.systemImage = systemImage
        self.style = style
        self.helpText = helpText
    }
}

public struct MACTimelineItem: Identifiable, Equatable {
    public let id: String
    public let status: MACTimelineStatus
    public let user: String
    public let message: String
    public let subMessages: [String]
    public let files: [String]
    public let attachments: [MACTimelineAttachment]
    public let date: Date?
    public let formattedDate: String
    public let resultLabel: String
    public let isSuccess: Bool
    public let elapsedTime: String
    public let commits: [MACTimelineCommit]
    public let outcome: String?
    public let isEdited: Bool
    public let activePhase: String?
    public let availableActions: [MACTimelineTurnAction]

    public var totalFileCount: Int {
        attachments.count + files.count
    }

    public var isQueued: Bool {
        if case .queued = status {
            return true
        }
        return false
    }

    public var isLiveTimerActive: Bool {
        switch status {
        case .working, .queued:
            return true
        case .success, .failed, .discarded:
            return false
        }
    }

    public var renderIdentity: String {
        switch status {
        case .queued(let pos):
            return "0-queued-\(pos):\(id)"
        case .working:
            return "1-working:\(id)"
        case .success, .failed, .discarded:
            return "2-history:\(id)"
        }
    }

    public func liveElapsedTime(now: Date) -> String {
        switch status {
        case .working:
            guard let startDate = date else { return elapsedTime }
            return MACWorkspaceTimelineReader.formatLiveDuration(from: startDate, to: now) + " (running)"
        case .queued:
            guard let queuedDate = date else { return elapsedTime }
            return "waiting " + MACWorkspaceTimelineReader.formatLiveDuration(from: queuedDate, to: now)
        case .success, .failed, .discarded:
            return elapsedTime
        }
    }

    public init(
        id: String = UUID().uuidString,
        status: MACTimelineStatus,
        user: String,
        message: String,
        subMessages: [String] = [],
        files: [String] = [],
        attachments: [MACTimelineAttachment] = [],
        date: Date? = nil,
        formattedDate: String,
        resultLabel: String,
        isSuccess: Bool,
        elapsedTime: String,
        commits: [MACTimelineCommit] = [],
        outcome: String? = nil,
        isEdited: Bool = false,
        activePhase: String? = nil,
        availableActions: [MACTimelineTurnAction] = []
    ) {
        self.id = id
        self.status = status
        self.user = user
        self.message = message
        self.subMessages = subMessages
        self.files = files
        self.attachments = attachments
        self.date = date
        self.formattedDate = formattedDate
        self.resultLabel = resultLabel
        self.isSuccess = isSuccess
        self.elapsedTime = elapsedTime
        self.commits = commits
        self.outcome = outcome
        self.isEdited = isEdited
        self.activePhase = activePhase
        self.availableActions = availableActions
    }
}

public enum MACWorkspaceTimelineReader {
    private static let dateParserLock = NSLock()

    private static let isoFormatterWithFraction: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return f
    }()

    private static let isoFormatterStandard: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter()
        f.formatOptions = [.withInternetDateTime]
        return f
    }()

    private static let localIsoFormatterWithFraction: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(secondsFromGMT: 0)
        f.dateFormat = "yyyy-MM-dd'T'HH:mm:ss.SSS"
        return f
    }()

    private static let localIsoFormatterStandard: DateFormatter = {
        let f = DateFormatter()
        f.locale = Locale(identifier: "en_US_POSIX")
        f.timeZone = TimeZone(secondsFromGMT: 0)
        f.dateFormat = "yyyy-MM-dd'T'HH:mm:ss"
        return f
    }()

    public static func parseDate(_ string: String?) -> Date? {
        guard let s = string?.trimmingCharacters(in: .whitespacesAndNewlines), !s.isEmpty else { return nil }
        dateParserLock.lock()
        defer { dateParserLock.unlock() }
        return isoFormatterWithFraction.date(from: s)
            ?? isoFormatterStandard.date(from: s)
            ?? localIsoFormatterWithFraction.date(from: s)
            ?? localIsoFormatterStandard.date(from: s)
    }

    public static func parseDateFromTurnId(_ id: String?) -> Date? {
        guard let raw = id?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else { return nil }
        let parts = raw.split(whereSeparator: { $0 == "-" || $0 == "_" })
        for part in parts where part.count >= 12 && part.count <= 15 {
            if let ms = Int64(part), ms > 1_500_000_000_000 && ms < 4_100_000_000_000 {
                return Date(timeIntervalSince1970: Double(ms) / 1000.0)
            }
        }
        return nil
    }

    public static func formatRelativeDate(_ date: Date?) -> String {
        guard let date else { return "Unknown date" }
        let formatter = DateFormatter()
        formatter.doesRelativeDateFormatting = true
        formatter.dateStyle = .medium
        formatter.timeStyle = .short
        return formatter.string(from: date)
    }

    public static func formatDuration(from start: Date?, to end: Date?) -> String {
        guard let start, let end else { return "—" }
        let seconds = max(0, Int(end.timeIntervalSince(start)))
        if seconds < 60 {
            return "\(seconds)s"
        }
        let minutes = seconds / 60
        let remSeconds = seconds % 60
        if minutes < 60 {
            return remSeconds > 0 ? "\(minutes)m \(remSeconds)s" : "\(minutes)m"
        }
        let hours = minutes / 60
        let remMinutes = minutes % 60
        return remMinutes > 0 ? "\(hours)h \(remMinutes)m" : "\(hours)h"
    }

    public static func formatLiveDuration(from start: Date?, to end: Date?) -> String {
        guard let start, let end else { return "—" }
        let totalSeconds = max(0, Int(end.timeIntervalSince(start)))
        if totalSeconds < 60 {
            return "\(totalSeconds)s"
        }
        if totalSeconds < 3600 {
            let minutes = totalSeconds / 60
            let seconds = totalSeconds % 60
            return String(format: "%dm %02ds", minutes, seconds)
        }
        let hours = totalSeconds / 3600
        let minutes = (totalSeconds % 3600) / 60
        let seconds = totalSeconds % 60
        return String(format: "%dh %02dm %02ds", hours, minutes, seconds)
    }

    public static func isAgentActivelyExecuting(_ dict: [String: Any]) -> Bool {
        if let explicitRunning = dict["isAgentRunning"] as? Bool {
            return explicitRunning
        }
        if let phase = (dict["phase"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased(),
           !phase.isEmpty {
            return phase == "RUNNING_AGENT"
        }
        return false
    }

    private static let activeOrPendingPhases: Set<String> = [
        "RUNNING_AGENT",
        "AWAITING_COMMIT_CHOICE",
        "AWAITING_CUSTOM_BRANCH",
        "AWAITING_FIX_PROMPT",
        "AWAITING_JENKINS_CHOICE",
        "AWAITING_REVERT_JENKINS_CHOICE",
        "AWAITING_OK_OR_REVERT",
        "RUNNING_JENKINS",
        "RUNNING_PROD_JENKINS",
        "RUNNING_REVERT_JENKINS"
    ]

    public static func isWorkspaceDictWorking(_ dict: [String: Any]) -> Bool {
        if isAgentActivelyExecuting(dict) {
            return true
        }
        if let queue = dict["messageQueue"] as? [[String: Any]], !queue.isEmpty {
            return true
        }
        let phase = (dict["phase"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() ?? ""
        if !phase.isEmpty && activeOrPendingPhases.contains(phase) {
            return true
        }
        if dict["activeTurn"] is [String: Any] && phase != "IDLE" && phase != "SELECT_CHAT" {
            return true
        }
        return false
    }

    public static func splitPromptAndSubMessages(_ rawPrompt: String) -> (mainPrompt: String, subMessages: [String]) {
        let trimmed = rawPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.contains("\n[Fix]: ") else {
            return (trimmed, [])
        }
        let parts = trimmed.components(separatedBy: "\n[Fix]: ")
        let main = parts.first?.trimmingCharacters(in: .whitespacesAndNewlines) ?? trimmed
        let subs: [String] = parts.dropFirst()
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        return (main.isEmpty ? trimmed : main, subs)
    }

    private static func workspaceHasProdDeploy(_ workspace: MACWorkspace) -> Bool {
        guard workspace.environmentMode.lowercased() == "multi" else { return false }
        if !workspace.prodJenkinsJobs.isEmpty || !workspace.prodGithubWorkflow.isEmpty || !workspace.prodGcpTrigger.isEmpty {
            return true
        }
        for repo in workspace.repos {
            if !repo.prodJenkinsJob.isEmpty || !repo.prodJenkinsJobs.isEmpty || !repo.prodGithubWorkflow.isEmpty || !repo.prodGcpTrigger.isEmpty {
                return true
            }
            if !repo.prodCommand.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                return true
            }
        }
        return false
    }

    private static func workspaceStagingJobCount(_ workspace: MACWorkspace) -> Int {
        var targets = Set<String>()
        for job in workspace.jenkinsJobs where !job.isEmpty {
            targets.insert("j:\(job)")
        }
        if !workspace.githubWorkflow.isEmpty {
            targets.insert("gh:\(workspace.githubWorkflow)")
        }
        if !workspace.gcpTrigger.isEmpty {
            targets.insert("gcp:\(workspace.gcpTrigger)")
        }
        for repo in workspace.repos {
            if !repo.jenkinsJob.isEmpty {
                targets.insert("j:\(repo.jenkinsJob)")
            }
            for job in repo.jenkinsJobs where !job.isEmpty {
                targets.insert("j:\(job)")
            }
            if !repo.githubWorkflow.isEmpty {
                targets.insert("gh:\(repo.githubWorkflow)")
            }
            if !repo.gcpTrigger.isEmpty {
                targets.insert("gcp:\(repo.gcpTrigger)")
            }
        }
        return targets.count
    }

    public static func resolveActiveTurnPresentation(
        wsObj: [String: Any],
        activeTurn: [String: Any],
        commits: [MACTimelineCommit],
        workspace: MACWorkspace
    ) -> (phase: String, resultLabel: String, actions: [MACTimelineTurnAction]) {
        let rawPhase = (wsObj["phase"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).uppercased() ?? ""
        let phase = rawPhase.isEmpty ? "RUNNING_AGENT" : rawPhase
        let lastError = (wsObj["lastError"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let hasProd = workspaceHasProdDeploy(workspace)
        let hasMultipleJobs = workspaceStagingJobCount(workspace) > 1

        switch phase {
        case "AWAITING_COMMIT_CHOICE", "AWAITING_CUSTOM_BRANCH", "AWAITING_FIX_PROMPT":
            let actions: [MACTimelineTurnAction] = [
                MACTimelineTurnAction(
                    kind: .commitYes,
                    title: "Commit",
                    systemImage: "checkmark.circle.fill",
                    style: .success,
                    helpText: "Commit and push changes (same as Telegram Yes)"
                ),
                MACTimelineTurnAction(
                    kind: .addFix,
                    title: "Fix",
                    systemImage: "wrench.and.screwdriver.fill",
                    style: .primary,
                    helpText: "Add follow-up fix prompt as a sub-message of this turn"
                ),
                MACTimelineTurnAction(
                    kind: .commitNo,
                    title: "Cancel",
                    systemImage: "xmark.circle.fill",
                    style: .destructive,
                    helpText: "Discard uncommitted changes (same as Telegram No)"
                )
            ]
            return (phase, "Awaiting Commit", actions)

        case "AWAITING_JENKINS_CHOICE":
            if !lastError.isEmpty && !commits.isEmpty {
                let actions: [MACTimelineTurnAction] = [
                    MACTimelineTurnAction(
                        kind: .retryPush,
                        title: "Retry Push",
                        systemImage: "arrow.clockwise.circle.fill",
                        style: .primary,
                        helpText: "Retry pushing committed changes to remote"
                    ),
                    MACTimelineTurnAction(
                        kind: .okRevert,
                        title: "Revert",
                        systemImage: "arrow.uturn.backward.circle.fill",
                        style: .destructive,
                        helpText: "Revert commit"
                    )
                ]
                return (phase, "Push Failed", actions)
            }
            let commitRepoNames = Set(commits.map { $0.repoName.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty })
            let matchedRepos = workspace.repos.filter { commitRepoNames.contains($0.name) && $0.deployEnabled }
            let isLocalCmdChoice = !matchedRepos.isEmpty
                && matchedRepos.allSatisfy { $0.jenkinsJob.isEmpty && $0.jenkinsJobs.filter { !$0.isEmpty }.isEmpty }
                && matchedRepos.contains { !$0.stagingCommand.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
            let localCmdNames = matchedRepos
                .filter { !$0.stagingCommand.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
                .map(\.name)
            let localCmdTitle = localCmdNames.count == 1
                ? "Run local \(localCmdNames[0]) command?"
                : "Run local \(localCmdNames.joined(separator: ", ")) commands?"

            var actions: [MACTimelineTurnAction] = [
                MACTimelineTurnAction(
                    kind: .jenkinsYes,
                    title: isLocalCmdChoice ? "Run Command" : "Run Jenkins",
                    systemImage: "play.circle.fill",
                    style: .primary,
                    helpText: isLocalCmdChoice ? "Run local repository command" : "Trigger Jenkins / staging deployment"
                )
            ]
            if hasMultipleJobs {
                actions.append(MACTimelineTurnAction(
                    kind: .jenkinsAll,
                    title: isLocalCmdChoice ? "Cmd + All Jobs" : "Run All",
                    systemImage: "bolt.circle.fill",
                    style: .secondary,
                    helpText: "Trigger all workspace Jenkins jobs"
                ))
            }
            actions.append(MACTimelineTurnAction(
                kind: .jenkinsNo,
                title: "Cancel",
                systemImage: "forward.end.fill",
                style: .secondary,
                helpText: isLocalCmdChoice ? "Skip local command" : "Skip Jenkins deployment"
            ))
            return (phase, isLocalCmdChoice ? localCmdTitle : "Awaiting Jenkins", actions)

        case "AWAITING_REVERT_JENKINS_CHOICE":
            var actions: [MACTimelineTurnAction] = [
                MACTimelineTurnAction(
                    kind: .revertJenkinsYes,
                    title: "Run Jenkins",
                    systemImage: "play.circle.fill",
                    style: .primary,
                    helpText: "Run Jenkins to deploy reverted commit"
                )
            ]
            if hasMultipleJobs {
                actions.append(MACTimelineTurnAction(
                    kind: .revertJenkinsAll,
                    title: "Run All",
                    systemImage: "bolt.circle.fill",
                    style: .secondary,
                    helpText: "Run all workspace Jenkins jobs after revert"
                ))
            }
            actions.append(MACTimelineTurnAction(
                kind: .revertJenkinsNo,
                title: "Cancel",
                systemImage: "forward.end.fill",
                style: .secondary,
                helpText: "Finish revert without running Jenkins"
            ))
            return (phase, "Rollback Jenkins?", actions)

        case "RUNNING_JENKINS", "RUNNING_REVERT_JENKINS":
            if let rj = wsObj["runningJenkins"] as? [String: Any],
               (rj["isLocalCommandOnly"] as? Bool == true || (rj["currentStep"] as? String) == "local_command") {
                let names = (rj["commandRepoNames"] as? [String] ?? []).filter { !$0.isEmpty }
                let label: String
                if names.count == 1 {
                    label = "Running local \(names[0]) command..."
                } else if names.count > 1 {
                    label = "Running local \(names.joined(separator: ", ")) commands..."
                } else {
                    label = "Running local command..."
                }
                return (phase, label, [])
            }
            return (phase, "Deploying...", [])

        case "RUNNING_PROD_JENKINS":
            if let rj = wsObj["runningJenkins"] as? [String: Any],
               (rj["isLocalCommandOnly"] as? Bool == true || (rj["currentStep"] as? String) == "local_command") {
                let names = (rj["commandRepoNames"] as? [String] ?? []).filter { !$0.isEmpty }
                let label: String
                if names.count == 1 {
                    label = "Running local \(names[0]) command..."
                } else if names.count > 1 {
                    label = "Running local \(names.joined(separator: ", ")) commands..."
                } else {
                    label = "Running local command..."
                }
                return (phase, label, [])
            }
            return (phase, "Deploying Prod...", [])

        case "AWAITING_OK_OR_REVERT":
            let prodBuilds = activeTurn["prodBuilds"] as? [[String: Any]] ?? []
            if !lastError.isEmpty && prodBuilds.isEmpty {
                let actions: [MACTimelineTurnAction] = [
                    MACTimelineTurnAction(
                        kind: .fixError,
                        title: "Fix Error",
                        systemImage: "wand.and.stars",
                        style: .primary,
                        helpText: "Fix CI build error automatically with AI"
                    ),
                    MACTimelineTurnAction(
                        kind: .addFix,
                        title: "Fix",
                        systemImage: "wrench.and.screwdriver.fill",
                        style: .secondary,
                        helpText: "Write custom follow-up fix as a sub-message"
                    ),
                    MACTimelineTurnAction(
                        kind: .okRevert,
                        title: "Revert",
                        systemImage: "arrow.uturn.backward.circle.fill",
                        style: .destructive,
                        helpText: "Revert bad commit"
                    )
                ]
                return (phase, "Build Failed", actions)
            }
            var actions: [MACTimelineTurnAction] = []
            if hasProd {
                actions.append(MACTimelineTurnAction(
                    kind: .okProd,
                    title: "Deploy Prod",
                    systemImage: "paperplane.fill",
                    style: .primary,
                    helpText: "Deploy changes to production"
                ))
            }
            actions.append(MACTimelineTurnAction(
                kind: .okYes,
                title: "Confirm",
                systemImage: "checkmark.circle.fill",
                style: .success,
                helpText: hasProd ? "Confirm changes (skip production deploy)" : "Confirm changes and finish turn"
            ))
            actions.append(MACTimelineTurnAction(
                kind: .addFix,
                title: "Fix",
                systemImage: "wrench.and.screwdriver.fill",
                style: .secondary,
                helpText: "Add follow-up fix prompt as a sub-message of this turn"
            ))
            actions.append(MACTimelineTurnAction(
                kind: .okRevert,
                title: "Revert",
                systemImage: "arrow.uturn.backward.circle.fill",
                style: .destructive,
                helpText: "Revert commit"
            ))
            return (phase, "Confirm?", actions)

        default:
            let actions: [MACTimelineTurnAction] = [
                MACTimelineTurnAction(
                    kind: .stopAgent,
                    title: "Cancel",
                    systemImage: "stop.circle.fill",
                    style: .destructive,
                    helpText: "Stop agent and discard uncommitted changes"
                )
            ]
            return (phase, "Working...", actions)
        }
    }

    public static func workingWorkspaceIds(workspaces: [MACWorkspace], dataDir: URL) -> Set<String> {
        let stateURL = dataDir.appendingPathComponent("state.json")
        guard let rawData = try? Data(contentsOf: stateURL),
              let json = (try? JSONSerialization.jsonObject(with: rawData)) as? [String: Any],
              let workspacesDict = json["workspaces"] as? [String: Any] else {
            return []
        }

        var workingIds = Set<String>()
        for workspace in workspaces {
            let wsId = workspace.id
            guard !wsId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { continue }
            let targetId = wsId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let targetPath = workspace.path.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let targetBase = URL(fileURLWithPath: workspace.path).lastPathComponent.lowercased()

            for (key, val) in workspacesDict {
                guard let dict = val as? [String: Any] else { continue }
                let lowerKey = key.lowercased()
                let isExact = lowerKey == targetId
                let isPathMatch = !targetPath.isEmpty && (targetPath.hasSuffix("/" + lowerKey) || targetBase == lowerKey)
                let isSlugMatch = !targetId.isEmpty && (targetId.contains(lowerKey) || lowerKey.contains(targetId))

                if (isExact || isPathMatch || isSlugMatch) && isWorkspaceDictWorking(dict) {
                    workingIds.insert(wsId)
                    break
                }
            }
        }
        return workingIds
    }

    public static func isAgentWorking(workspace: MACWorkspace, dataDir: URL) -> Bool {
        workingWorkspaceIds(workspaces: [workspace], dataDir: dataDir).contains(workspace.id)
    }

    public static func loadTimeline(workspace: MACWorkspace, dataDir: URL, limit: Int = 100) -> [MACTimelineItem] {
        let stateURL = dataDir.appendingPathComponent("state.json")
        guard let rawData = try? Data(contentsOf: stateURL),
              let json = (try? JSONSerialization.jsonObject(with: rawData)) as? [String: Any],
              let workspacesDict = json["workspaces"] as? [String: Any] else {
            return []
        }

        // Detect default fallback user from userSessions if available
        var fallbackUser = "User"
        if let sessions = json["userSessions"] as? [String: Any], let firstUserId = sessions.keys.first {
            fallbackUser = "User (\(firstUserId))"
        }

        // Match workspace by ID and aliases (e.g. "payment-book" vs "pb", "ai-portfolio" vs "microwave")
        let targetId = workspace.id.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let targetPath = workspace.path.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let targetBase = URL(fileURLWithPath: workspace.path).lastPathComponent.lowercased()

        var exactWorkspaceDicts: [[String: Any]] = []
        var aliasWorkspaceDicts: [[String: Any]] = []
        var seenKeys = Set<String>()

        for key in workspacesDict.keys.sorted() {
            guard let dict = workspacesDict[key] as? [String: Any] else { continue }
            let lowerKey = key.lowercased()
            let isExact = lowerKey == targetId
            let isPathMatch = !targetPath.isEmpty && (targetPath.hasSuffix("/" + lowerKey) || targetBase == lowerKey)
            let isSlugMatch = !targetId.isEmpty && (targetId.contains(lowerKey) || lowerKey.contains(targetId))

            if isExact || isPathMatch || isSlugMatch {
                if seenKeys.insert(lowerKey).inserted {
                    if isExact {
                        exactWorkspaceDicts.append(dict)
                    } else {
                        aliasWorkspaceDicts.append(dict)
                    }
                }
            }
        }

        var matchedWorkspaceDicts = exactWorkspaceDicts + aliasWorkspaceDicts
        if matchedWorkspaceDicts.isEmpty, let exact = workspacesDict[workspace.id] as? [String: Any] {
            matchedWorkspaceDicts.append(exact)
        }
        let liveSourceDicts = exactWorkspaceDicts.isEmpty ? matchedWorkspaceDicts : exactWorkspaceDicts

        // Helper to check if a user string is a real username (not nil, empty, or generic "User" / "User (...)")
        func isRealUsername(_ u: String?) -> Bool {
            guard let trimmed = u?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
                return false
            }
            if trimmed == "User" || trimmed.hasPrefix("User (") {
                return false
            }
            return true
        }

        // 1. Detect real username across matched workspaces, all workspaces, and userSessions
        var detectedUsername: String?

        // Check matched workspaces first
        for wsObj in matchedWorkspaceDicts {
            if let act = wsObj["activeTurn"] as? [String: Any],
               let u = act["user"] as? String ?? act["userName"] as? String,
               isRealUsername(u) {
                detectedUsername = u.trimmingCharacters(in: .whitespacesAndNewlines)
                break
            }
            if let queue = wsObj["messageQueue"] as? [[String: Any]] {
                for q in queue {
                    if let u = q["user"] as? String ?? q["userName"] as? String, isRealUsername(u) {
                        detectedUsername = u.trimmingCharacters(in: .whitespacesAndNewlines)
                        break
                    }
                }
                if detectedUsername != nil { break }
            }
            if let hist = wsObj["history"] as? [[String: Any]] {
                for h in hist {
                    if let u = h["user"] as? String ?? h["userName"] as? String, isRealUsername(u) {
                        detectedUsername = u.trimmingCharacters(in: .whitespacesAndNewlines)
                        break
                    }
                }
                if detectedUsername != nil { break }
            }
        }

        // Check all other workspaces in state.json if still nil
        if detectedUsername == nil {
            for (_, val) in workspacesDict {
                guard let wsObj = val as? [String: Any] else { continue }
                if let act = wsObj["activeTurn"] as? [String: Any],
                   let u = act["user"] as? String ?? act["userName"] as? String,
                   isRealUsername(u) {
                    detectedUsername = u.trimmingCharacters(in: .whitespacesAndNewlines)
                    break
                }
                if let queue = wsObj["messageQueue"] as? [[String: Any]] {
                    for q in queue {
                        if let u = q["user"] as? String ?? q["userName"] as? String, isRealUsername(u) {
                            detectedUsername = u.trimmingCharacters(in: .whitespacesAndNewlines)
                            break
                        }
                    }
                    if detectedUsername != nil { break }
                }
                if let hist = wsObj["history"] as? [[String: Any]] {
                    for h in hist {
                        if let u = h["user"] as? String ?? h["userName"] as? String, isRealUsername(u) {
                            detectedUsername = u.trimmingCharacters(in: .whitespacesAndNewlines)
                            break
                        }
                    }
                    if detectedUsername != nil { break }
                }
            }
        }

        // Check userSessions in state.json if still nil
        if detectedUsername == nil, let sessions = json["userSessions"] as? [String: Any] {
            for (_, sVal) in sessions {
                guard let sObj = sVal as? [String: Any] else { continue }
                if let u = sObj["username"] as? String ?? sObj["userName"] as? String ?? sObj["user"] as? String,
                   isRealUsername(u) {
                    detectedUsername = u.trimmingCharacters(in: .whitespacesAndNewlines)
                    break
                }
            }
        }

        // Helper to resolve user for an item
        func resolveUser(_ raw: String?) -> String {
            if isRealUsername(raw), let u = raw?.trimmingCharacters(in: .whitespacesAndNewlines) {
                return u
            }
            if let detected = detectedUsername {
                return detected
            }
            if let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty {
                return trimmed
            }
            return fallbackUser
        }

        struct RankedTimelineItem {
            let item: MACTimelineItem
            let primaryDate: Date?
            let secondaryDate: Date?
            let sequenceOrder: Int
        }

        var workingItems: [RankedTimelineItem] = []
        var queuedItems: [RankedTimelineItem] = []
        var historyItems: [RankedTimelineItem] = []
        var seenTurnIds = Set<String>()

        let uploadsDir = dataDir.appendingPathComponent("uploads", isDirectory: true)
        let fm = FileManager.default

        func parseAttachments(_ rawValues: [Any?]) -> [MACTimelineAttachment] {
            var seen = Set<String>()
            var result: [MACTimelineAttachment] = []
            for raw in rawValues {
                if let strList = raw as? [String] {
                    for s in strList {
                        let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !trimmed.isEmpty else { continue }
                        let base = URL(fileURLWithPath: trimmed).lastPathComponent
                        var resolvedPath = trimmed
                        if !fm.fileExists(atPath: resolvedPath) {
                            let inUploads = uploadsDir.appendingPathComponent(base).path
                            if fm.fileExists(atPath: inUploads) {
                                resolvedPath = inUploads
                            }
                        }
                        if seen.insert(resolvedPath).inserted {
                            result.append(MACTimelineAttachment(path: resolvedPath, fileName: base, displayName: base))
                        }
                    }
                } else if let dictList = raw as? [[String: Any]] {
                    for dict in dictList {
                        let rawPath = (dict["path"] as? String ?? dict["fileName"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                        guard !rawPath.isEmpty else { continue }
                        let fName = (dict["fileName"] as? String ?? URL(fileURLWithPath: rawPath).lastPathComponent).trimmingCharacters(in: .whitespacesAndNewlines)
                        let origName = (dict["originalName"] as? String ?? fName).trimmingCharacters(in: .whitespacesAndNewlines)
                        var resolvedPath = rawPath
                        if !fm.fileExists(atPath: resolvedPath) {
                            let inUploads = uploadsDir.appendingPathComponent(fName).path
                            if fm.fileExists(atPath: inUploads) {
                                resolvedPath = inUploads
                            }
                        }
                        if seen.insert(resolvedPath).inserted {
                            result.append(MACTimelineAttachment(path: resolvedPath, fileName: fName, displayName: origName))
                        }
                    }
                }
            }
            return result
        }

        // Index existing files in data/uploads/<wsPrefix>-[queued-]<timestampMs>-<hex>.<ext>
        // so legacy history items created before attachments were explicitly saved in state.json
        // can also recover their uploaded screenshots/files.
        struct IndexedUpload {
            let path: String
            let fileName: String
            let timestampMs: Int64
        }
        var legacyUploads: [IndexedUpload] = []
        if let uploadNames = try? fm.contentsOfDirectory(atPath: uploadsDir.path) {
            let candidatePrefixes = Array(seenKeys) + [targetId, targetBase].filter { !$0.isEmpty }
            for uName in uploadNames where !uName.hasPrefix(".") {
                let lowerName = uName.lowercased()
                var matchedPrefix: String?
                for pref in candidatePrefixes where !pref.isEmpty {
                    if lowerName.hasPrefix(pref + "-") {
                        if matchedPrefix == nil || pref.count > matchedPrefix!.count {
                            matchedPrefix = pref
                        }
                    }
                }
                guard let pref = matchedPrefix else { continue }
                var rest = String(lowerName.dropFirst(pref.count + 1))
                if rest.hasPrefix("queued-") {
                    rest = String(rest.dropFirst("queued-".count))
                }
                let parts = rest.split(separator: "-")
                if let firstPart = parts.first, let ts = Int64(firstPart) {
                    legacyUploads.append(IndexedUpload(
                        path: uploadsDir.appendingPathComponent(uName).path,
                        fileName: uName,
                        timestampMs: ts
                    ))
                }
            }
            legacyUploads.sort { $0.timestampMs < $1.timestampMs }
        }
        var claimedLegacyUploadPaths = Set<String>()

        var workingSeq = 0
        var queuedSeq = 0
        for wsObj in liveSourceDicts {
            // 1. Currently working on message (activeTurn)
            if let activeTurn = wsObj["activeTurn"] as? [String: Any] {
                let turnId = activeTurn["id"] as? String ?? "active-\(UUID().uuidString)"
                if seenTurnIds.insert(turnId).inserted {
                    let prompt = (activeTurn["prompt"] as? String ?? activeTurn["promptText"] as? String ?? "(Running Agent Task)").trimmingCharacters(in: .whitespacesAndNewlines)
                    let user = resolveUser(activeTurn["user"] as? String ?? activeTurn["userName"] as? String)
                    let createdDate = parseDate(activeTurn["createdAt"] as? String) ?? parseDateFromTurnId(turnId)
                    let elapsed = formatLiveDuration(from: createdDate, to: Date()) + " (running)"

                    var files: [String] = []
                    var commits: [MACTimelineCommit] = []
                    if let rawCommits = activeTurn["commits"] as? [[String: Any]] {
                        for c in rawCommits {
                            let repo = c["repoName"] as? String ?? ""
                            let branch = c["branch"] as? String ?? ""
                            let sha = c["shortSha"] as? String ?? ""
                            let msg = c["commitMessage"] as? String ?? ""
                            let cFiles = c["changedFiles"] as? [String] ?? []
                            files.append(contentsOf: cFiles)
                            commits.append(MACTimelineCommit(repoName: repo, branch: branch, shortSha: sha, commitMessage: msg, changedFiles: cFiles))
                        }
                    }
                    if let fList = activeTurn["files"] as? [String] {
                        files.append(contentsOf: fList)
                    }
                    if let cList = activeTurn["changedFiles"] as? [String] {
                        files.append(contentsOf: cList)
                    }
                    if let deltas = wsObj["pendingDeltas"] as? [[String: Any]] {
                        for d in deltas {
                            if let dFiles = d["changedFiles"] as? [String] {
                                files.append(contentsOf: dFiles)
                            }
                        }
                    }

                    let attachments = parseAttachments([
                        activeTurn["attachments"],
                        activeTurn["photos"],
                        wsObj["pendingPhotos"]
                    ])
                    for att in attachments {
                        claimedLegacyUploadPaths.insert(att.path)
                    }

                    let splitPrompt = splitPromptAndSubMessages(prompt)
                    let activePresentation = resolveActiveTurnPresentation(
                        wsObj: wsObj,
                        activeTurn: activeTurn,
                        commits: commits,
                        workspace: workspace
                    )

                    workingItems.append(RankedTimelineItem(
                        item: MACTimelineItem(
                            id: turnId,
                            status: .working,
                            user: user,
                            message: splitPrompt.mainPrompt,
                            subMessages: splitPrompt.subMessages,
                            files: Array(NSOrderedSet(array: files)) as? [String] ?? files,
                            attachments: attachments,
                            date: createdDate,
                            formattedDate: formatRelativeDate(createdDate),
                            resultLabel: activePresentation.resultLabel,
                            isSuccess: true,
                            elapsedTime: elapsed,
                            commits: commits,
                            outcome: "WORKING",
                            activePhase: activePresentation.phase,
                            availableActions: activePresentation.actions
                        ),
                        primaryDate: createdDate,
                        secondaryDate: createdDate,
                        sequenceOrder: workingSeq
                    ))
                    workingSeq += 1
                }
            }

            // 2. Queued messages (messageQueue)
            if let queue = wsObj["messageQueue"] as? [[String: Any]] {
                for (qIndex, entry) in queue.enumerated() {
                    let qId = entry["id"] as? String ?? UUID().uuidString
                    if seenTurnIds.insert(qId).inserted {
                        let qPos = entry["queueNumber"] as? Int ?? (qIndex + 1)
                        let text = (entry["text"] as? String ?? "(Queued Message)").trimmingCharacters(in: .whitespacesAndNewlines)
                        let user = resolveUser(entry["user"] as? String ?? entry["userName"] as? String)
                        let queuedDate = parseDate(entry["queuedAt"] as? String) ?? parseDateFromTurnId(qId)
                        let elapsed = "waiting " + formatLiveDuration(from: queuedDate, to: Date())
                        let attachments = parseAttachments([entry["attachments"], entry["photos"]])
                        for att in attachments {
                            claimedLegacyUploadPaths.insert(att.path)
                        }
                        let qFiles = entry["files"] as? [String] ?? []
                        let editedAtRaw = (entry["editedAt"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
                        let isEdited = (editedAtRaw?.isEmpty == false)

                        queuedItems.append(RankedTimelineItem(
                            item: MACTimelineItem(
                                id: qId,
                                status: .queued(qPos),
                                user: user,
                                message: text,
                                files: qFiles,
                                attachments: attachments,
                                date: queuedDate,
                                formattedDate: formatRelativeDate(queuedDate),
                                resultLabel: "Queued (#\(qPos))",
                                isSuccess: true,
                                elapsedTime: elapsed,
                                commits: [],
                                outcome: "QUEUED",
                                isEdited: isEdited
                            ),
                            primaryDate: queuedDate,
                            secondaryDate: queuedDate,
                            sequenceOrder: queuedSeq
                        ))
                        queuedSeq += 1
                    }
                }
            }
        }

        // 3. Worked messages (history) — iterate newest-first per dict so latest record wins on duplicate IDs,
        // while preserving monotonic chronological append index (`histIndex`) for strict tie-breaking.
        for (dictIdx, wsObj) in matchedWorkspaceDicts.enumerated() {
            let dictPriorityBase = (matchedWorkspaceDicts.count - dictIdx) * 1_000_000
            if let historyList = wsObj["history"] as? [[String: Any]] {
                for (histIndex, item) in historyList.enumerated().reversed() {
                    let hId = item["id"] as? String ?? UUID().uuidString
                    if seenTurnIds.insert(hId).inserted {
                        let prompt = (item["prompt"] as? String ?? "(Task prompt)").trimmingCharacters(in: .whitespacesAndNewlines)
                        let user = resolveUser(item["user"] as? String ?? item["userName"] as? String)
                        let outcome = item["outcome"] as? String ?? "CONFIRMED"
                        let createdDate = parseDate(item["createdAt"] as? String) ?? parseDateFromTurnId(hId)
                        let finishedDate = parseDate(item["finishedAt"] as? String)
                        let processedDate = finishedDate ?? createdDate
                        let elapsed = formatDuration(from: createdDate, to: finishedDate)

                        var files: [String] = []
                        var commits: [MACTimelineCommit] = []
                        if let rawCommits = item["commits"] as? [[String: Any]] {
                            for c in rawCommits {
                                let repo = c["repoName"] as? String ?? ""
                                let branch = c["branch"] as? String ?? ""
                                let sha = c["shortSha"] as? String ?? ""
                                let msg = c["commitMessage"] as? String ?? ""
                                let cFiles = c["changedFiles"] as? [String] ?? []
                                files.append(contentsOf: cFiles)
                                commits.append(MACTimelineCommit(repoName: repo, branch: branch, shortSha: sha, commitMessage: msg, changedFiles: cFiles))
                            }
                        }
                        if let fList = item["files"] as? [String] {
                            files.append(contentsOf: fList)
                        }
                        if let cList = item["changedFiles"] as? [String] {
                            files.append(contentsOf: cList)
                        }

                        var attachments = parseAttachments([item["attachments"], item["photos"]])
                        for att in attachments {
                            claimedLegacyUploadPaths.insert(att.path)
                        }
                        if attachments.isEmpty && item["attachments"] == nil && item["photos"] == nil,
                           let createdMs = createdDate.map({ Int64($0.timeIntervalSince1970 * 1000.0) }) {
                            // Recover legacy uploaded files created right before/at turn start (within 90s before to 5s after)
                            for up in legacyUploads where !claimedLegacyUploadPaths.contains(up.path) {
                                let diff = createdMs - up.timestampMs
                                if diff >= -5_000 && diff <= 90_000 {
                                    claimedLegacyUploadPaths.insert(up.path)
                                    attachments.append(MACTimelineAttachment(path: up.path, fileName: up.fileName, displayName: up.fileName))
                                }
                            }
                        }

                        let upperOutcome = outcome.uppercased()
                        let status: MACTimelineStatus
                        let resultLabel: String
                        let isSuccess: Bool

                        if ["CONFIRMED", "CONFIRMED_PROD_DEPLOYED", "CONFIRMED_SKIPPED_PROD", "DEPLOYED_IN_PARALLEL"].contains(upperOutcome) {
                            status = .success
                            resultLabel = "Success"
                            isSuccess = true
                        } else if upperOutcome == "NO_CHANGES" {
                            status = .success
                            resultLabel = "Success (No changes)"
                            isSuccess = true
                        } else if upperOutcome.contains("REVERT") {
                            status = .failed
                            resultLabel = "Reverted"
                            isSuccess = false
                        } else if upperOutcome.contains("DISCARD") {
                            status = .discarded
                            resultLabel = "Discarded"
                            isSuccess = false
                        } else if upperOutcome.contains("FAIL") || upperOutcome.contains("ERR") {
                            status = .failed
                            resultLabel = "Failed"
                            isSuccess = false
                        } else {
                            status = .success
                            resultLabel = outcome.capitalized
                            isSuccess = true
                        }

                        let splitHistPrompt = splitPromptAndSubMessages(prompt)

                        historyItems.append(RankedTimelineItem(
                            item: MACTimelineItem(
                                id: hId,
                                status: status,
                                user: user,
                                message: splitHistPrompt.mainPrompt,
                                subMessages: splitHistPrompt.subMessages,
                                files: Array(NSOrderedSet(array: files)) as? [String] ?? files,
                                attachments: attachments,
                                date: processedDate,
                                formattedDate: formatRelativeDate(processedDate),
                                resultLabel: resultLabel,
                                isSuccess: isSuccess,
                                elapsedTime: elapsed,
                                commits: commits,
                                outcome: outcome
                            ),
                            primaryDate: processedDate,
                            secondaryDate: createdDate,
                            sequenceOrder: dictPriorityBase + histIndex
                        ))
                    }
                }
            }
        }

        // Strict weak total ordering helper (descending: newest/latest processed on top, oldest on bottom, nil dates last)
        func compareOptionalDatesDescending(_ lhs: Date?, _ rhs: Date?) -> ComparisonResult {
            switch (lhs, rhs) {
            case let (da?, db?):
                if da > db { return .orderedAscending }
                if da < db { return .orderedDescending }
                return .orderedSame
            case (_?, nil):
                return .orderedAscending
            case (nil, _?):
                return .orderedDescending
            case (nil, nil):
                return .orderedSame
            }
        }

        // 1. Sort queued items: latest queued on top
        queuedItems.sort { a, b in
            let primary = compareOptionalDatesDescending(a.primaryDate, b.primaryDate)
            if primary != .orderedSame { return primary == .orderedAscending }
            if case .queued(let posA) = a.item.status, case .queued(let posB) = b.item.status, posA != posB {
                return posA > posB
            }
            if a.sequenceOrder != b.sequenceOrder {
                return a.sequenceOrder > b.sequenceOrder
            }
            return a.item.id > b.item.id
        }

        // 2. Sort active/working items: newest on top
        workingItems.sort { a, b in
            let primary = compareOptionalDatesDescending(a.primaryDate, b.primaryDate)
            if primary != .orderedSame { return primary == .orderedAscending }
            if a.sequenceOrder != b.sequenceOrder {
                return a.sequenceOrder > b.sequenceOrder
            }
            return a.item.id > b.item.id
        }

        // 3. Sort completed messages strictly: last processed on top -> oldest on bottom
        historyItems.sort { a, b in
            let primary = compareOptionalDatesDescending(a.primaryDate, b.primaryDate)
            if primary != .orderedSame { return primary == .orderedAscending }
            if a.sequenceOrder != b.sequenceOrder {
                return a.sequenceOrder > b.sequenceOrder
            }
            let secondary = compareOptionalDatesDescending(a.secondaryDate, b.secondaryDate)
            if secondary != .orderedSame { return secondary == .orderedAscending }
            return a.item.id > b.item.id
        }

        let sortedQueued = queuedItems.map(\.item)
        let sortedWorking = workingItems.map(\.item)
        let sortedHistory = historyItems.map(\.item)

        let effectiveLimit = limit > 0 ? limit : 100
        let limitedHistory = sortedHistory.count > effectiveLimit ? Array(sortedHistory.prefix(effectiveLimit)) : sortedHistory

        // Return ordered timeline: Queued -> Active/Working -> Completed (last processed on top, oldest on bottom)
        return sortedQueued + sortedWorking + limitedHistory
    }

    public static func resolveFilePath(file: String, workspace: MACWorkspace) -> String? {
        let fm = FileManager.default
        let expandedWs = MACPathUtils.expandPath(workspace.path)

        // 1. Direct absolute path
        if file.hasPrefix("/") && fm.fileExists(atPath: file) {
            return file
        }

        // 2. Direct inside workspace root
        let directWs = URL(fileURLWithPath: expandedWs).appendingPathComponent(file).path
        if fm.fileExists(atPath: directWs) {
            return directWs
        }

        // 3. Check inside each repo
        for repo in workspace.repos {
            let repoPath = MACPathUtils.expandPath(repo.path)
            let directRepo = URL(fileURLWithPath: repoPath).appendingPathComponent(file).path
            if fm.fileExists(atPath: directRepo) {
                return directRepo
            }
            let repoPrefix = repo.name + "/"
            if file.hasPrefix(repoPrefix) {
                let stripped = String(file.dropFirst(repoPrefix.count))
                let strippedPath = URL(fileURLWithPath: repoPath).appendingPathComponent(stripped).path
                if fm.fileExists(atPath: strippedPath) {
                    return strippedPath
                }
            }
        }

        // 4. Check extra dirs
        for extra in workspace.extraDirs {
            let extraPath = MACPathUtils.expandPath(extra)
            let directExtra = URL(fileURLWithPath: extraPath).appendingPathComponent(file).path
            if fm.fileExists(atPath: directExtra) {
                return directExtra
            }
            for repo in workspace.repos {
                let repoPrefix = repo.name + "/"
                if file.hasPrefix(repoPrefix) {
                    let stripped = String(file.dropFirst(repoPrefix.count))
                    let strippedExtra = URL(fileURLWithPath: extraPath).appendingPathComponent(stripped).path
                    if fm.fileExists(atPath: strippedExtra) {
                        return strippedExtra
                    }
                }
            }
        }

        return nil
    }

    private static func runGitOutput(repoPath: String, args: [String]) -> String? {
        let fm = FileManager.default
        guard fm.fileExists(atPath: "/usr/bin/git"), fm.fileExists(atPath: repoPath) else { return nil }
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/git")
        proc.arguments = ["-C", repoPath] + args
        let outPipe = Pipe()
        let errPipe = Pipe()
        proc.standardOutput = outPipe
        proc.standardError = errPipe
        do {
            try proc.run()
        } catch {
            return nil
        }
        let data = outPipe.fileHandleForReading.readDataToEndOfFile()
        proc.waitUntilExit()
        guard proc.terminationStatus == 0, !data.isEmpty, data.count <= 2 * 1024 * 1024 else { return nil }
        return String(data: data, encoding: .utf8) ?? String(data: data, encoding: .isoLatin1)
    }

    private static func resolveRepoAndRelativeFile(
        file: String,
        preferredRepoName: String? = nil,
        workspace: MACWorkspace
    ) -> (repoPath: String, relFile: String)? {
        let fm = FileManager.default
        let expandedWs = MACPathUtils.expandPath(workspace.path)

        if let pref = preferredRepoName, !pref.isEmpty,
           let matchedRepo = workspace.repos.first(where: { $0.name == pref }) {
            let repoPath = MACPathUtils.expandPath(matchedRepo.path)
            var rel = file
            if rel.hasPrefix(pref + "/") {
                rel = String(rel.dropFirst(pref.count + 1))
            } else if rel.hasPrefix(repoPath + "/") {
                rel = String(rel.dropFirst(repoPath.count + 1))
            }
            return (repoPath, rel)
        }

        // Match by repo prefix `<repoName>/...`
        for repo in workspace.repos {
            let repoPath = MACPathUtils.expandPath(repo.path)
            let prefix = repo.name + "/"
            if file.hasPrefix(prefix) {
                let rel = String(file.dropFirst(prefix.count))
                return (repoPath, rel)
            }
            if file.hasPrefix(repoPath + "/") {
                let rel = String(file.dropFirst(repoPath.count + 1))
                return (repoPath, rel)
            }
        }

        // Match repo where `<repoPath>/<file>` exists on disk or in git history
        for repo in workspace.repos {
            let repoPath = MACPathUtils.expandPath(repo.path)
            let candidate = URL(fileURLWithPath: repoPath).appendingPathComponent(file).path
            if fm.fileExists(atPath: candidate) {
                return (repoPath, file)
            }
        }

        if let firstRepo = workspace.repos.first {
            let repoPath = MACPathUtils.expandPath(firstRepo.path)
            var rel = file
            if rel.hasPrefix(firstRepo.name + "/") {
                rel = String(rel.dropFirst(firstRepo.name.count + 1))
            }
            return (repoPath, rel)
        }

        if !expandedWs.isEmpty && fm.fileExists(atPath: expandedWs) {
            var rel = file
            if rel.hasPrefix(expandedWs + "/") {
                rel = String(rel.dropFirst(expandedWs.count + 1))
            }
            return (expandedWs, rel)
        }

        return nil
    }

    private static func resolveCommitTarget(
        file: String,
        commits: [MACTimelineCommit],
        workspace: MACWorkspace
    ) -> (repoPath: String, relFile: String, shas: [String])? {
        guard !commits.isEmpty else { return nil }
        let matchingCommits = commits.filter { c in
            guard !c.shortSha.isEmpty else { return false }
            if c.changedFiles.contains(file) { return true }
            if !c.repoName.isEmpty && file.hasPrefix(c.repoName + "/") {
                let stripped = String(file.dropFirst(c.repoName.count + 1))
                if c.changedFiles.contains(stripped) { return true }
            }
            return false
        }
        let candidateCommits = matchingCommits.isEmpty ? commits.filter { !$0.shortSha.isEmpty } : matchingCommits
        guard let first = candidateCommits.first else { return nil }
        guard let resolved = resolveRepoAndRelativeFile(
            file: file,
            preferredRepoName: first.repoName,
            workspace: workspace
        ) else {
            return nil
        }
        let shas = candidateCommits.map(\.shortSha)
        return (resolved.repoPath, resolved.relFile, shas)
    }

    public static func loadCommitDiff(
        file: String,
        commits: [MACTimelineCommit],
        workspace: MACWorkspace
    ) -> String? {
        // 1. Committed turn SHAs
        if let target = resolveCommitTarget(file: file, commits: commits, workspace: workspace) {
            var chunks: [String] = []
            for sha in target.shas {
                if let out = runGitOutput(
                    repoPath: target.repoPath,
                    args: ["show", "--no-color", "--format=commit %h — %s", sha, "--", target.relFile]
                )?.trimmingCharacters(in: .whitespacesAndNewlines), !out.isEmpty {
                    chunks.append(out)
                }
            }
            if !chunks.isEmpty {
                return chunks.joined(separator: "\n\n")
            }
        }

        // 2. Working-tree / staged diff or latest commit diff fallback
        guard let repoTarget = resolveRepoAndRelativeFile(file: file, workspace: workspace) else {
            return nil
        }

        if let headDiff = runGitOutput(
            repoPath: repoTarget.repoPath,
            args: ["diff", "--no-color", "HEAD", "--", repoTarget.relFile]
        )?.trimmingCharacters(in: .whitespacesAndNewlines), !headDiff.isEmpty {
            return headDiff
        }

        if let unstagedDiff = runGitOutput(
            repoPath: repoTarget.repoPath,
            args: ["diff", "--no-color", "--", repoTarget.relFile]
        )?.trimmingCharacters(in: .whitespacesAndNewlines), !unstagedDiff.isEmpty {
            return unstagedDiff
        }

        // 3. Untracked new file diff synthesis
        if let untrackedOut = runGitOutput(
            repoPath: repoTarget.repoPath,
            args: ["ls-files", "--others", "--exclude-standard", "--", repoTarget.relFile]
        )?.trimmingCharacters(in: .whitespacesAndNewlines), !untrackedOut.isEmpty {
            let absPath = URL(fileURLWithPath: repoTarget.repoPath).appendingPathComponent(repoTarget.relFile).path
            if let data = try? Data(contentsOf: URL(fileURLWithPath: absPath)),
               data.count <= 2 * 1024 * 1024,
               let content = String(data: data, encoding: .utf8) ?? String(data: data, encoding: .isoLatin1) {
                let lines = content.components(separatedBy: "\n")
                let addedBody = lines.map { "+\($0)" }.joined(separator: "\n")
                return """
                diff --git a/\(repoTarget.relFile) b/\(repoTarget.relFile)
                new file
                --- /dev/null
                +++ b/\(repoTarget.relFile)
                @@ -0,0 +1,\(lines.count) @@
                \(addedBody)
                """
            }
        }

        // 4. Fallback to most recent commit touching this file (for legacy history items without saved SHAs)
        if let lastCommitDiff = runGitOutput(
            repoPath: repoTarget.repoPath,
            args: ["log", "-n", "1", "-p", "--no-color", "--format=commit %h — %s", "--", repoTarget.relFile]
        )?.trimmingCharacters(in: .whitespacesAndNewlines), !lastCommitDiff.isEmpty {
            return lastCommitDiff
        }

        return nil
    }

    public static func loadCommittedFileContent(
        file: String,
        commits: [MACTimelineCommit],
        workspace: MACWorkspace
    ) -> String? {
        guard let target = resolveCommitTarget(file: file, commits: commits, workspace: workspace),
              let latestSha = target.shas.last else {
            return nil
        }
        return runGitOutput(repoPath: target.repoPath, args: ["show", "\(latestSha):\(target.relFile)"])
    }
}

// MARK: - Queued Message Edit & Delete Manager (State + Live Bot IPC + Direct Telegram Sync)

public enum MACWorkspaceTimelineQueueManager {
    public static func isBotProcessAlive(dataDir: URL) -> Bool {
        let pidURL = dataDir.appendingPathComponent("bot.pid")
        guard let raw = try? Data(contentsOf: pidURL),
              let json = (try? JSONSerialization.jsonObject(with: raw)) as? [String: Any] else {
            return false
        }
        let pidVal: Int32?
        if let i = json["pid"] as? Int {
            pidVal = Int32(i)
        } else if let i32 = json["pid"] as? Int32 {
            pidVal = i32
        } else if let s = json["pid"] as? String, let parsed = Int32(s) {
            pidVal = parsed
        } else {
            pidVal = nil
        }
        guard let pid = pidVal, pid > 0 else { return false }
        return Darwin.kill(pid, 0) == 0
    }

    @discardableResult
    public static func editQueuedMessage(
        workspace: MACWorkspace,
        dataDir: URL,
        itemId: String,
        newText: String,
        syncTelegramWhenBotStopped: Bool = true
    ) -> Bool {
        let stateURL = dataDir.appendingPathComponent("state.json")
        guard !itemId.isEmpty,
              let rawData = try? Data(contentsOf: stateURL),
              var rootJson = (try? JSONSerialization.jsonObject(with: rawData)) as? [String: Any],
              var workspacesDict = rootJson["workspaces"] as? [String: Any] else {
            return false
        }

        let cleanedText = newText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let match = findQueuedEntry(itemId: itemId, workspace: workspace, workspacesDict: workspacesDict) else {
            return false
        }

        var wsObj = match.wsObj
        var queue = match.queue
        var entry = queue[match.index]
        let hasPhotos = ((entry["photos"] as? [Any])?.isEmpty == false) || ((entry["attachments"] as? [Any])?.isEmpty == false)
        if cleanedText.isEmpty && !hasPhotos {
            return false
        }

        let isoNow = ISO8601DateFormatter().string(from: Date())
        entry["text"] = cleanedText
        entry["editedAt"] = isoNow
        queue[match.index] = entry
        wsObj["messageQueue"] = queue
        workspacesDict[match.stateKey] = wsObj
        rootJson["workspaces"] = workspacesDict

        guard writeJSONAtomically(rootJson, to: stateURL) else {
            return false
        }

        let wsLabel = workspace.label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? workspace.id : workspace.label
        let phase = (wsObj["phase"] as? String) ?? ""
        let isAgentActive = MACWorkspaceTimelineReader.isAgentActivelyExecuting(wsObj)

        if isBotProcessAlive(dataDir: dataDir) {
            let actionPayload: [String: Any] = [
                "action": "edit",
                "workspaceId": workspace.id,
                "itemId": itemId,
                "text": cleanedText
            ]
            if let actionURL = writeQueueActionFile(actionPayload, dataDir: dataDir), syncTelegramWhenBotStopped {
                let capturedEntry = entry
                DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 1.2) {
                    if FileManager.default.fileExists(atPath: actionURL.path) {
                        try? FileManager.default.removeItem(at: actionURL)
                        sendDirectTelegramEdit(
                            entry: capturedEntry,
                            wsId: workspace.id,
                            wsLabel: wsLabel,
                            phase: phase,
                            isAgentActive: isAgentActive,
                            dataDir: dataDir
                        )
                    }
                }
            }
        } else if syncTelegramWhenBotStopped {
            let capturedEntry = entry
            DispatchQueue.global(qos: .utility).async {
                sendDirectTelegramEdit(
                    entry: capturedEntry,
                    wsId: workspace.id,
                    wsLabel: wsLabel,
                    phase: phase,
                    isAgentActive: isAgentActive,
                    dataDir: dataDir
                )
            }
        }

        return true
    }

    @discardableResult
    public static func deleteQueuedMessage(
        workspace: MACWorkspace,
        dataDir: URL,
        itemId: String,
        syncTelegramWhenBotStopped: Bool = true
    ) -> Bool {
        let stateURL = dataDir.appendingPathComponent("state.json")
        guard !itemId.isEmpty,
              let rawData = try? Data(contentsOf: stateURL),
              var rootJson = (try? JSONSerialization.jsonObject(with: rawData)) as? [String: Any],
              var workspacesDict = rootJson["workspaces"] as? [String: Any] else {
            return false
        }

        guard let match = findQueuedEntry(itemId: itemId, workspace: workspace, workspacesDict: workspacesDict) else {
            return false
        }

        var wsObj = match.wsObj
        var queue = match.queue
        let removedEntry = queue.remove(at: match.index)
        for idx in queue.indices {
            queue[idx]["queueNumber"] = idx + 1
        }
        wsObj["messageQueue"] = queue
        workspacesDict[match.stateKey] = wsObj
        rootJson["workspaces"] = workspacesDict

        guard writeJSONAtomically(rootJson, to: stateURL) else {
            return false
        }

        let wsLabel = workspace.label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? workspace.id : workspace.label
        let phase = (wsObj["phase"] as? String) ?? ""
        let isAgentActive = MACWorkspaceTimelineReader.isAgentActivelyExecuting(wsObj)

        if isBotProcessAlive(dataDir: dataDir) {
            var actionPayload: [String: Any] = [
                "action": "delete",
                "workspaceId": workspace.id,
                "itemId": itemId
            ]
            if let chatId = removedEntry["chatId"] { actionPayload["chatId"] = chatId }
            if let qMsgId = removedEntry["queueMessageId"] { actionPayload["queueMessageId"] = qMsgId }
            if let uMsgId = removedEntry["userMessageId"] { actionPayload["userMessageId"] = uMsgId }

            if let actionURL = writeQueueActionFile(actionPayload, dataDir: dataDir), syncTelegramWhenBotStopped {
                let remainingQueue = queue
                DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 1.2) {
                    if FileManager.default.fileExists(atPath: actionURL.path) {
                        try? FileManager.default.removeItem(at: actionURL)
                        sendDirectTelegramDelete(
                            removedEntry: removedEntry,
                            remainingQueue: remainingQueue,
                            wsId: workspace.id,
                            wsLabel: wsLabel,
                            phase: phase,
                            isAgentActive: isAgentActive,
                            dataDir: dataDir
                        )
                    }
                }
            }
        } else if syncTelegramWhenBotStopped {
            let remainingQueue = queue
            DispatchQueue.global(qos: .utility).async {
                sendDirectTelegramDelete(
                    removedEntry: removedEntry,
                    remainingQueue: remainingQueue,
                    wsId: workspace.id,
                    wsLabel: wsLabel,
                    phase: phase,
                    isAgentActive: isAgentActive,
                    dataDir: dataDir
                )
            }
        }

        return true
    }

    @discardableResult
    public static func enqueueTurnAction(
        workspace: MACWorkspace,
        dataDir: URL,
        itemId: String,
        kind: MACTimelineTurnActionKind,
        text: String? = nil,
        branch: String? = nil
    ) -> URL? {
        guard !workspace.id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return nil
        }
        var payload: [String: Any] = [
            "action": "turn_action",
            "workspaceId": workspace.id,
            "itemId": itemId,
            "subAction": kind.rawValue
        ]
        if let text = text?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty {
            payload["text"] = text
        }
        if let branch = branch?.trimmingCharacters(in: .whitespacesAndNewlines), !branch.isEmpty {
            payload["branch"] = branch
        }
        return writeQueueActionFile(payload, dataDir: dataDir)
    }

    private static func findQueuedEntry(
        itemId: String,
        workspace: MACWorkspace,
        workspacesDict: [String: Any]
    ) -> (stateKey: String, wsObj: [String: Any], queue: [[String: Any]], index: Int)? {
        let targetId = workspace.id.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let targetPath = workspace.path.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let targetBase = URL(fileURLWithPath: workspace.path).lastPathComponent.lowercased()

        // Prefer matching workspace keys first, then fallback to any workspace containing itemId
        var orderedKeys: [String] = []
        var fallbackKeys: [String] = []
        for key in workspacesDict.keys {
            let lowerKey = key.lowercased()
            let isMatch = lowerKey == targetId ||
                (!targetPath.isEmpty && (targetPath.hasSuffix("/" + lowerKey) || targetBase == lowerKey)) ||
                (!targetId.isEmpty && (targetId.contains(lowerKey) || lowerKey.contains(targetId)))
            if isMatch {
                orderedKeys.append(key)
            } else {
                fallbackKeys.append(key)
            }
        }

        for key in orderedKeys + fallbackKeys {
            guard let wsObj = workspacesDict[key] as? [String: Any],
                  let queue = wsObj["messageQueue"] as? [[String: Any]],
                  let idx = queue.firstIndex(where: { ($0["id"] as? String) == itemId }) else {
                continue
            }
            return (key, wsObj, queue, idx)
        }
        return nil
    }

    private static func writeJSONAtomically(_ jsonObject: [String: Any], to url: URL) -> Bool {
        guard let outData = try? JSONSerialization.data(withJSONObject: jsonObject, options: [.prettyPrinted, .sortedKeys]) else {
            return false
        }
        do {
            try outData.write(to: url, options: .atomic)
            try? FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: url.path)
            return true
        } catch {
            return false
        }
    }

    private static func writeQueueActionFile(_ payload: [String: Any], dataDir: URL) -> URL? {
        let fm = FileManager.default
        let dirURL = dataDir.appendingPathComponent("queue-actions", isDirectory: true)
        try? fm.createDirectory(at: dirURL, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        let tsMs = Int64(Date().timeIntervalSince1970 * 1000.0)
        let fileURL = dirURL.appendingPathComponent("\(tsMs)-\(UUID().uuidString).json")
        guard let data = try? JSONSerialization.data(withJSONObject: payload, options: []) else {
            return nil
        }
        do {
            try data.write(to: fileURL, options: .atomic)
            try? fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: fileURL.path)
            return fileURL
        } catch {
            return nil
        }
    }

    private static func loadTelegramEndpoint(dataDir: URL) -> (token: String, baseURL: String)? {
        let configURL = dataDir.appendingPathComponent("config.json")
        guard let raw = try? Data(contentsOf: configURL),
              let json = (try? JSONSerialization.jsonObject(with: raw)) as? [String: Any],
              let token = (json["telegramBotToken"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines),
              !token.isEmpty else {
            return nil
        }
        let rawBase = (json["telegramApiBaseUrl"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        let base = (rawBase?.isEmpty == false ? rawBase! : "https://api.telegram.org").trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        return (token, base)
    }

    private static func escapeTelegramHTML(_ text: String) -> String {
        text
            .replacingOccurrences(of: "&", with: "&amp;")
            .replacingOccurrences(of: "<", with: "&lt;")
            .replacingOccurrences(of: ">", with: "&gt;")
    }

    private static func buildTelegramCardPayload(
        entry: [String: Any],
        wsId: String,
        wsLabel: String,
        phase: String,
        isAgentActive: Bool
    ) -> (text: String, replyMarkup: [String: Any]) {
        let itemId = (entry["id"] as? String) ?? ""
        let queuePos = (entry["queueNumber"] as? Int) ?? 1
        let isEdited = ((entry["editedAt"] as? String)?.isEmpty == false)
        let maxLen = isEdited ? 280 : 140
        let rawText = (entry["text"] as? String) ?? ""
        let photosCount = (entry["photos"] as? [Any])?.count ?? 0
        let preview: String
        if !rawText.isEmpty {
            preview = rawText.count > maxLen ? String(rawText.prefix(maxLen - 3)) + "…" : rawText
        } else if photosCount > 0 {
            preview = "[\(photosCount) file(s)]"
        } else {
            preview = "(Message)"
        }
        let editedBadge = isEdited ? " <i>(edited)</i>" : ""

        if isAgentActive {
            let text =
                "📥 <b>Message queued (#\(queuePos)) for \(escapeTelegramHTML(wsLabel))\(editedBadge):</b>\n" +
                "<i>\"\(escapeTelegramHTML(preview))\"</i>\n\n" +
                "It will be executed before Jenkins deployment once the current agent finishes."
            let kb: [[[String: Any]]] = [[["text": "🗑 Remove from Queue", "callback_data": "agent:dequeue:\(wsId):\(itemId)"]]]
            return (text, ["inline_keyboard": kb])
        }

        var rows: [[[String: Any]]] = []
        if phase == "AWAITING_COMMIT_CHOICE" || phase == "AWAITING_FIX_PROMPT" {
            rows.append([["text": "🔧 Run as Fix Now", "callback_data": "agent:runfix:\(wsId):\(itemId)"]])
        }
        rows.append([["text": "🗑 Remove from Queue", "callback_data": "agent:dequeue:\(wsId):\(itemId)"]])
        let text =
            "📥 <b>Message queued (#\(queuePos)) for \(escapeTelegramHTML(wsLabel))\(editedBadge):</b>\n" +
            "<i>\"\(escapeTelegramHTML(preview))\"</i>\n\n" +
            "It will be executed once you complete or skip the current step."
        return (text, ["inline_keyboard": rows])
    }

    @discardableResult
    private static func postTelegramMethodSync(
        endpoint: (token: String, baseURL: String),
        method: String,
        body: [String: Any]
    ) -> Bool {
        guard let url = URL(string: "\(endpoint.baseURL)/bot\(endpoint.token)/\(method)"),
              let data = try? JSONSerialization.data(withJSONObject: body) else {
            return false
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = data
        req.timeoutInterval = 10

        let sem = DispatchSemaphore(value: 0)
        var succeeded = false
        URLSession.shared.dataTask(with: req) { respData, _, _ in
            if let respData = respData,
               let parsed = (try? JSONSerialization.jsonObject(with: respData)) as? [String: Any],
               (parsed["ok"] as? Bool) == true {
                succeeded = true
            }
            sem.signal()
        }.resume()
        _ = sem.wait(timeout: .now() + 12)
        return succeeded
    }

    private static func sendDirectTelegramEdit(
        entry: [String: Any],
        wsId: String,
        wsLabel: String,
        phase: String,
        isAgentActive: Bool,
        dataDir: URL
    ) {
        guard let endpoint = loadTelegramEndpoint(dataDir: dataDir),
              let chatId = entry["chatId"],
              let queueMessageId = entry["queueMessageId"] else {
            return
        }
        let card = buildTelegramCardPayload(
            entry: entry,
            wsId: wsId,
            wsLabel: wsLabel,
            phase: phase,
            isAgentActive: isAgentActive
        )
        _ = postTelegramMethodSync(
            endpoint: endpoint,
            method: "editMessageText",
            body: [
                "chat_id": chatId,
                "message_id": queueMessageId,
                "text": card.text,
                "parse_mode": "HTML",
                "disable_web_page_preview": true,
                "reply_markup": card.replyMarkup
            ]
        )
    }

    private static func sendDirectTelegramDelete(
        removedEntry: [String: Any],
        remainingQueue: [[String: Any]],
        wsId: String,
        wsLabel: String,
        phase: String,
        isAgentActive: Bool,
        dataDir: URL
    ) {
        guard let endpoint = loadTelegramEndpoint(dataDir: dataDir) else { return }
        if let chatId = removedEntry["chatId"], let queueMessageId = removedEntry["queueMessageId"] {
            let deleted = postTelegramMethodSync(
                endpoint: endpoint,
                method: "deleteMessage",
                body: ["chat_id": chatId, "message_id": queueMessageId]
            )
            if !deleted {
                let rawText = (removedEntry["text"] as? String) ?? ""
                let preview = rawText.isEmpty ? "(Message)" : (rawText.count > 70 ? String(rawText.prefix(67)) + "…" : rawText)
                let fallbackText =
                    "🗑 <b>Removed from queue for \(escapeTelegramHTML(wsLabel)):</b>\n" +
                    "<i>\"\(escapeTelegramHTML(preview))\"</i>\n\n" +
                    "This message was removed and will not be executed."
                _ = postTelegramMethodSync(
                    endpoint: endpoint,
                    method: "editMessageText",
                    body: [
                        "chat_id": chatId,
                        "message_id": queueMessageId,
                        "text": fallbackText,
                        "parse_mode": "HTML",
                        "disable_web_page_preview": true,
                        "reply_markup": ["inline_keyboard": []]
                    ]
                )
            }
        }
        if let chatId = removedEntry["chatId"], let userMessageId = removedEntry["userMessageId"] {
            _ = postTelegramMethodSync(
                endpoint: endpoint,
                method: "deleteMessage",
                body: ["chat_id": chatId, "message_id": userMessageId]
            )
        }
        for rem in remainingQueue {
            sendDirectTelegramEdit(
                entry: rem,
                wsId: wsId,
                wsLabel: wsLabel,
                phase: phase,
                isAgentActive: isAgentActive,
                dataDir: dataDir
            )
        }
    }
}
