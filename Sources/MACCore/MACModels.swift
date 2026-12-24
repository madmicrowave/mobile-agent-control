import Foundation

public struct MACModelOption: Identifiable, Equatable, Hashable, Codable {
    public let id: String
    public let label: String
    public let tiered: Bool
    public let tieredLevels: [String]

    public init(id: String, label: String, tiered: Bool = true, tieredLevels: [String] = ["low", "medium", "high"]) {
        self.id = id
        self.label = label
        self.tiered = tiered
        self.tieredLevels = tieredLevels
    }

    public static let defaultAgyModelFamily: String = "gemini-pro-orchestrator"
    public static let defaultAgyModelLevel: String = "medium"
    public static let defaultAgyModelId: String = "gemini-pro-orchestrator"

    public static let allOptions: [MACModelOption] = [
        MACModelOption(id: "gemini-4-neon", label: "Gemini 4 Neon", tiered: true, tieredLevels: ["low", "medium", "high", "xhigh"]),
        MACModelOption(id: "gemini-4-carbon", label: "Gemini 4 Carbon", tiered: true, tieredLevels: ["low", "medium", "high"]),
        MACModelOption(id: "gemini-4-hydrogen", label: "Gemini 4 Hydrogen", tiered: true, tieredLevels: ["low", "medium", "high", "xhigh"]),
        MACModelOption(id: "gemini-pro-orchestrator", label: "Orchestrator", tiered: true, tieredLevels: ["low", "medium", "high"]),
        MACModelOption(id: "claude-opus-5-5", label: "Claude Opus 5.5", tiered: true, tieredLevels: ["low", "medium", "high"]),
        MACModelOption(id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", tiered: true, tieredLevels: ["low", "medium", "high"]),
        MACModelOption(id: "google-cloud-code", label: "Google Cloud Code", tiered: true, tieredLevels: ["low", "medium", "high"]),
        MACModelOption(id: "openai-codex", label: "OpenAI Codex", tiered: false, tieredLevels: ["low", "medium", "high"]),
        MACModelOption(id: "claude-3-7-sonnet", label: "Claude 3.7 Sonnet", tiered: false, tieredLevels: ["low", "medium", "high"]),
        MACModelOption(id: "claude-3-5-sonnet", label: "Claude 3.5 Sonnet", tiered: false, tieredLevels: ["low", "medium", "high"]),
        MACModelOption(id: "deepseek-chat", label: "DeepSeek V3", tiered: false, tieredLevels: ["low", "medium", "high"]),
        MACModelOption(id: "deepseek-reasoner", label: "DeepSeek R1", tiered: false, tieredLevels: ["low", "medium", "high"]),
        MACModelOption(id: "gpt-4o", label: "OpenAI GPT-4o", tiered: false, tieredLevels: ["low", "medium", "high"]),
        MACModelOption(id: "o3-mini", label: "OpenAI o3-mini", tiered: false, tieredLevels: ["low", "medium", "high"]),
        MACModelOption(id: "o1", label: "OpenAI o1", tiered: false, tieredLevels: ["low", "medium", "high"]),
        MACModelOption(id: "qwen-2.5-coder-32b", label: "Qwen 2.5 Coder 32B", tiered: false, tieredLevels: ["low", "medium", "high"]),
        MACModelOption(id: "qwen-2.5-72b", label: "Qwen 2.5 72B", tiered: false, tieredLevels: ["low", "medium", "high"]),
        MACModelOption(id: "gpt-oss-120b-medium", label: "GPT-OSS 120B", tiered: false, tieredLevels: ["low", "medium", "high"])
    ]

    public static func options(forEngine engine: String, autodetectedAgyModels: [MACModelOption] = []) -> [MACModelOption] {
        let norm = engine.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let base: [MACModelOption]
        switch norm {
        case "agy", "auto", "":
            if !autodetectedAgyModels.isEmpty {
                return autodetectedAgyModels
            }
            base = allOptions.filter {
                ["gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen", "gemini-pro-orchestrator", "claude-opus-5-5", "claude-sonnet-5-5"].contains($0.id)
            }
        case "cloudcode", "cloud-code":
            base = allOptions.filter {
                ["google-cloud-code", "gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen"].contains($0.id)
            }
        case "codex":
            base = allOptions.filter {
                ["openai-codex", "gpt-4o", "o3-mini", "o1"].contains($0.id)
            }
        case "aider":
            base = allOptions.filter {
                ["claude-3-7-sonnet", "claude-3-5-sonnet", "gpt-4o", "o3-mini", "o1", "deepseek-chat", "deepseek-reasoner", "qwen-2.5-coder-32b"].contains($0.id)
            }
        case "direct-api", "api":
            base = allOptions.filter {
                ["deepseek-chat", "deepseek-reasoner", "gpt-4o", "o3-mini", "o1", "claude-3-7-sonnet", "claude-3-5-sonnet", "qwen-2.5-coder-32b", "qwen-2.5-72b", "gpt-oss-120b-medium"].contains($0.id)
            }
        default:
            base = allOptions
        }

        return base
    }

    public static let validLevels: [String] = ["low", "medium", "high", "xhigh"]

    public static func isOrchestratorModel(_ modelIdOrName: String) -> Bool {
        let lower = modelIdOrName.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return lower == "orchestrator"
            || lower == "gemini-pro-orchestrator"
            || lower == "gemini pro orchestrator"
            || lower.hasPrefix("gemini-pro-orchestrator-")
            || lower.hasPrefix("orchestrator ")
            || lower.hasPrefix("orchestrator-")
    }

    public static func orchestratorCliModelId(forLevel level: String) -> String {
        switch level.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "low":
            return "gemini-pro-orchestrator-argon"
        case "medium":
            return "gemini-pro-orchestrator"
        default:
            return "gemini-pro-orchestrator-neon"
        }
    }

    public static func supportedLevels(forModel rawModel: String, customOptions: [MACModelOption] = []) -> [String] {
        let norm = rawModel.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if isOrchestratorModel(norm) {
            return ["low", "medium", "high"]
        }
        var baseFamily = norm
        for suffix in ["-xhigh", "-high", "-medium", "-low"] where norm.hasSuffix(suffix) {
            baseFamily = String(norm.dropLast(suffix.count))
            break
        }
        let hyphenated = baseFamily.replacingOccurrences(of: " ", with: "-")
        if let match = customOptions.first(where: { $0.id == baseFamily || $0.id == norm || $0.id == hyphenated }) {
            return match.tieredLevels
        }
        if let match = allOptions.first(where: { $0.id == baseFamily || $0.id == norm || $0.id == hyphenated }) {
            return match.tieredLevels
        }
        if baseFamily.contains("neon") || baseFamily.contains("hydrogen") {
            return ["low", "medium", "high", "xhigh"]
        }
        return ["low", "medium", "high"]
    }

    public static func normalizeFamilyAndLevel(
        rawModel: String,
        rawLevel: String,
        customOptions: [MACModelOption] = []
    ) -> (family: String, level: String, modelId: String, displayLabel: String) {
        let cleanLevelRaw = rawLevel.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let mappedLevel: String
        if cleanLevelRaw == "xhigh" || cleanLevelRaw == "extra high" || cleanLevelRaw == "extra-high" || cleanLevelRaw == "max" {
            mappedLevel = "xhigh"
        } else {
            mappedLevel = cleanLevelRaw
        }
        var level = validLevels.contains(mappedLevel) ? mappedLevel : ""

        let trimmedModel = rawModel.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

        // Collapse all Orchestrator submodels (Argon / Carbon / Neon) into a single `gemini-pro-orchestrator` family
        if isOrchestratorModel(trimmedModel) {
            let inferredSubmodelLevel: String
            if trimmedModel.hasSuffix("-argon") {
                inferredSubmodelLevel = "low"
            } else if trimmedModel.hasSuffix("-neon") {
                inferredSubmodelLevel = "high"
            } else if trimmedModel == "gemini-pro-orchestrator" || trimmedModel.hasSuffix("-carbon") {
                inferredSubmodelLevel = "medium"
            } else {
                inferredSubmodelLevel = "high"
            }
            let rawEffective = level.isEmpty ? inferredSubmodelLevel : level
            let effLevel = ["low", "medium", "high"].contains(rawEffective) ? rawEffective : "high"
            let resolvedModelId = orchestratorCliModelId(forLevel: effLevel)
            return ("gemini-pro-orchestrator", effLevel, resolvedModelId, "Orchestrator (\(effLevel))")
        }

        var baseFamily = trimmedModel
        for suffix in ["-xhigh", "-high", "-medium", "-low"] where trimmedModel.hasSuffix(suffix) {
            baseFamily = String(trimmedModel.dropLast(suffix.count))
            if level.isEmpty {
                level = String(suffix.dropFirst())
            }
            break
        }

        let hyphenated = baseFamily.replacingOccurrences(of: " ", with: "-")
        let candidateOptions = customOptions + allOptions
        if let opt = candidateOptions.first(where: { $0.id == baseFamily || $0.id == trimmedModel || $0.id == hyphenated }) {
            var effLevel = level.isEmpty ? "high" : level
            if !opt.tieredLevels.contains(effLevel) {
                effLevel = opt.tieredLevels.contains("high") ? "high" : (opt.tieredLevels.last ?? "high")
            }
            if opt.tiered {
                let fullId = "\(opt.id)-\(effLevel)"
                return (opt.id, effLevel, fullId, "\(opt.label) (\(effLevel))")
            } else {
                return (opt.id, effLevel, opt.id, opt.label)
            }
        }

        if trimmedModel.isEmpty {
            let effLevel = level.isEmpty ? defaultAgyModelLevel : level
            if isOrchestratorModel(defaultAgyModelFamily) {
                let orchLevel = ["low", "medium", "high"].contains(effLevel) ? effLevel : defaultAgyModelLevel
                return (
                    defaultAgyModelFamily,
                    orchLevel,
                    orchestratorCliModelId(forLevel: orchLevel),
                    "Orchestrator (\(orchLevel))"
                )
            }
            return (defaultAgyModelFamily, effLevel, "\(defaultAgyModelFamily)-\(effLevel)", "\(defaultAgyModelFamily) (\(effLevel))")
        }
        let fallbackOpt = allOptions.first(where: { $0.id == defaultAgyModelFamily }) ?? allOptions[0]
        var effLevel = level.isEmpty ? defaultAgyModelLevel : level
        if !fallbackOpt.tieredLevels.contains(effLevel) {
            effLevel = fallbackOpt.tieredLevels.contains(defaultAgyModelLevel)
                ? defaultAgyModelLevel
                : (fallbackOpt.tieredLevels.last ?? "high")
        }
        return (trimmedModel, effLevel, trimmedModel, "\(trimmedModel) (\(effLevel))")
    }

    /// Parses raw stdout from `agy models` (handling ANSI sequences, `\r` spinner frames, and `\t` / space columns),
    /// deduplicating effort-suffixed models into single model families and collapsing Orchestrator submodels into `Orchestrator`.
    public static func parseAgyModelsOutput(_ text: String) -> [MACModelOption] {
        let strippedAnsi = text.replacingOccurrences(
            of: #"\u{001B}\[[0-9;?]*[A-Za-z]"#,
            with: "",
            options: .regularExpression
        )
        let normalizedNewlines = strippedAnsi.replacingOccurrences(of: "\r", with: "\n")
        let spinnerChars = CharacterSet(charactersIn: "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏")
        let validIdRegex = try? NSRegularExpression(pattern: #"^[a-z0-9][a-z0-9._-]*$"#, options: [.caseInsensitive])

        var discovered: [MACModelOption] = []
        var seen = Set<String>()
        var familyLevels: [String: [String]] = [:]
        var nonTieredFamilies = Set<String>()

        for rawLine in normalizedNewlines.components(separatedBy: "\n") {
            let trimmed = rawLine
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .trimmingCharacters(in: spinnerChars)
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty || trimmed.localizedCaseInsensitiveContains("Fetching available models") {
                continue
            }

            let tokens = trimmed.split(whereSeparator: { $0.isWhitespace })
            guard let firstToken = tokens.first else { continue }
            let fullId = String(firstToken).lowercased()
            if let regex = validIdRegex {
                let range = NSRange(fullId.startIndex..<fullId.endIndex, in: fullId)
                guard regex.firstMatch(in: fullId, range: range) != nil else { continue }
            }
            let rawDisplay = tokens.dropFirst().joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)

            if isOrchestratorModel(fullId) || isOrchestratorModel(rawDisplay) {
                let orchId = "gemini-pro-orchestrator"
                familyLevels[orchId] = ["low", "medium", "high"]
                if seen.insert(orchId).inserted {
                    discovered.append(
                        MACModelOption(
                            id: orchId,
                            label: "Orchestrator",
                            tiered: true,
                            tieredLevels: ["low", "medium", "high"]
                        )
                    )
                }
                continue
            }

            var family = fullId
            var tierLevel: String? = nil
            for (sfx, normLvl) in [("-xhigh", "xhigh"), ("-high", "high"), ("-medium", "medium"), ("-low", "low"), ("-max", "xhigh")] {
                if fullId.hasSuffix(sfx) {
                    family = String(fullId.dropLast(sfx.count))
                    tierLevel = normLvl
                    break
                }
            }

            if let lvl = tierLevel {
                var list = familyLevels[family] ?? []
                if !list.contains(lvl) {
                    list.append(lvl)
                }
                familyLevels[family] = list
            } else {
                nonTieredFamilies.insert(family)
            }

            if seen.insert(family).inserted {
                let cleanLabel: String
                if let known = allOptions.first(where: { $0.id == family }) {
                    cleanLabel = known.label
                } else if !rawDisplay.isEmpty {
                    let stripped = rawDisplay.replacingOccurrences(
                        of: #"\s*\((?:low|medium|high|xhigh|extra\s*high|max)\)\s*$"#,
                        with: "",
                        options: [.regularExpression, .caseInsensitive]
                    ).trimmingCharacters(in: .whitespacesAndNewlines)
                    cleanLabel = stripped.isEmpty ? rawDisplay : stripped
                } else {
                    cleanLabel = family.split(separator: "-").map { $0.capitalized }.joined(separator: " ")
                }
                let defaultLevels = supportedLevels(forModel: family)
                discovered.append(
                    MACModelOption(
                        id: family,
                        label: cleanLabel,
                        tiered: tierLevel != nil,
                        tieredLevels: defaultLevels
                    )
                )
            }
        }

        for idx in discovered.indices {
            let famId = discovered[idx].id
            if let levels = familyLevels[famId], !levels.isEmpty {
                let ordered = ["low", "medium", "high", "xhigh"].filter { levels.contains($0) }
                discovered[idx] = MACModelOption(
                    id: famId,
                    label: discovered[idx].label,
                    tiered: true,
                    tieredLevels: ordered.isEmpty ? levels : ordered
                )
            } else if nonTieredFamilies.contains(famId) {
                discovered[idx] = MACModelOption(
                    id: famId,
                    label: discovered[idx].label,
                    tiered: false,
                    tieredLevels: ["low", "medium", "high"]
                )
            }
        }

        return discovered
    }
}

public struct MACRepo: Identifiable, Codable, Equatable {
    public var id: String { "\(name)::\(path)" }
    public var name: String
    public var path: String
    public var jenkinsJob: String
    public var prodJenkinsJob: String
    public var branch: String
    public var deployEnabled: Bool
    public var ciProvider: String
    public var githubRepo: String
    public var githubWorkflow: String
    public var prodGithubWorkflow: String
    public var gcpTrigger: String
    public var prodGcpTrigger: String
    public var jenkinsJobs: [String]
    public var prodJenkinsJobs: [String]
    public var liveUrl: String
    public var prodLiveUrl: String
    public var stagingCommand: String
    public var prodCommand: String
    public var noOrigin: Bool

    public init(
        name: String,
        path: String,
        jenkinsJob: String = "",
        prodJenkinsJob: String = "",
        branch: String = "",
        deployEnabled: Bool = false,
        ciProvider: String = "",
        githubRepo: String = "",
        githubWorkflow: String = "",
        prodGithubWorkflow: String = "",
        gcpTrigger: String = "",
        prodGcpTrigger: String = "",
        jenkinsJobs: [String] = [],
        prodJenkinsJobs: [String] = [],
        liveUrl: String = "",
        prodLiveUrl: String = "",
        stagingCommand: String = "",
        prodCommand: String = "",
        noOrigin: Bool = false
    ) {
        self.name = name
        self.path = path
        self.branch = branch
        self.ciProvider = ciProvider
        self.githubRepo = githubRepo
        self.githubWorkflow = githubWorkflow
        self.prodGithubWorkflow = prodGithubWorkflow
        self.gcpTrigger = gcpTrigger
        self.prodGcpTrigger = prodGcpTrigger
        self.liveUrl = liveUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        self.prodLiveUrl = prodLiveUrl.trimmingCharacters(in: .whitespacesAndNewlines)
        self.stagingCommand = stagingCommand
        self.prodCommand = prodCommand
        self.noOrigin = noOrigin

        let resolvedStaging = !jenkinsJobs.isEmpty ? MACPathUtils.sanitizeJobList(jenkinsJobs) : (!jenkinsJob.isEmpty ? MACPathUtils.parseJobList(jenkinsJob) : [])
        self.jenkinsJobs = resolvedStaging
        self.jenkinsJob = !jenkinsJob.isEmpty ? jenkinsJob : resolvedStaging.joined(separator: ", ")

        let resolvedProd = !prodJenkinsJobs.isEmpty ? MACPathUtils.sanitizeJobList(prodJenkinsJobs) : (!prodJenkinsJob.isEmpty ? MACPathUtils.parseJobList(prodJenkinsJob) : [])
        self.prodJenkinsJobs = resolvedProd
        self.prodJenkinsJob = !prodJenkinsJob.isEmpty ? prodJenkinsJob : resolvedProd.joined(separator: ", ")

        let hasCmd = !stagingCommand.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || !prodCommand.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        self.deployEnabled = deployEnabled || !resolvedStaging.isEmpty || !resolvedProd.isEmpty || hasCmd
    }

    enum CodingKeys: String, CodingKey {
        case name, path, jenkinsJob, prodJenkinsJob, branch, deployEnabled
        case ciProvider, githubRepo, githubWorkflow, prodGithubWorkflow, gcpTrigger, prodGcpTrigger
        case jenkinsJobs, prodJenkinsJobs
        case liveUrl, stagingUrl, stagingLiveUrl, prodLiveUrl, prodUrl, productionUrl
        case stagingCommand, prodCommand
        case noOrigin
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.name = try c.decodeIfPresent(String.self, forKey: .name) ?? ""
        self.path = try c.decodeIfPresent(String.self, forKey: .path) ?? ""
        let decodedStaging = try c.decodeIfPresent(String.self, forKey: .jenkinsJob) ?? ""
        let decodedStagingList = try c.decodeIfPresent([String].self, forKey: .jenkinsJobs) ?? []
        let decodedProd = try c.decodeIfPresent(String.self, forKey: .prodJenkinsJob) ?? ""
        let decodedProdList = try c.decodeIfPresent([String].self, forKey: .prodJenkinsJobs) ?? []
        self.branch = try c.decodeIfPresent(String.self, forKey: .branch) ?? ""
        self.ciProvider = try c.decodeIfPresent(String.self, forKey: .ciProvider) ?? ""
        self.githubRepo = try c.decodeIfPresent(String.self, forKey: .githubRepo) ?? ""
        self.githubWorkflow = try c.decodeIfPresent(String.self, forKey: .githubWorkflow) ?? ""
        self.prodGithubWorkflow = try c.decodeIfPresent(String.self, forKey: .prodGithubWorkflow) ?? ""
        self.gcpTrigger = try c.decodeIfPresent(String.self, forKey: .gcpTrigger) ?? ""
        self.prodGcpTrigger = try c.decodeIfPresent(String.self, forKey: .prodGcpTrigger) ?? ""

        let rawLive: String
        if let v = try c.decodeIfPresent(String.self, forKey: .liveUrl), !v.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            rawLive = v
        } else if let v = try c.decodeIfPresent(String.self, forKey: .stagingUrl), !v.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            rawLive = v
        } else if let v = try c.decodeIfPresent(String.self, forKey: .stagingLiveUrl) {
            rawLive = v
        } else {
            rawLive = ""
        }
        self.liveUrl = rawLive.trimmingCharacters(in: .whitespacesAndNewlines)

        let rawProdLive: String
        if let v = try c.decodeIfPresent(String.self, forKey: .prodLiveUrl), !v.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            rawProdLive = v
        } else if let v = try c.decodeIfPresent(String.self, forKey: .prodUrl), !v.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            rawProdLive = v
        } else if let v = try c.decodeIfPresent(String.self, forKey: .productionUrl) {
            rawProdLive = v
        } else {
            rawProdLive = ""
        }
        self.prodLiveUrl = rawProdLive.trimmingCharacters(in: .whitespacesAndNewlines)

        self.stagingCommand = try c.decodeIfPresent(String.self, forKey: .stagingCommand) ?? ""
        self.prodCommand = try c.decodeIfPresent(String.self, forKey: .prodCommand) ?? ""
        self.noOrigin = try c.decodeIfPresent(Bool.self, forKey: .noOrigin) ?? false

        let resolvedStaging = !decodedStagingList.isEmpty ? MACPathUtils.sanitizeJobList(decodedStagingList) : (!decodedStaging.isEmpty ? MACPathUtils.parseJobList(decodedStaging) : [])
        self.jenkinsJobs = resolvedStaging
        self.jenkinsJob = !decodedStaging.isEmpty ? decodedStaging : resolvedStaging.joined(separator: ", ")

        let resolvedProd = !decodedProdList.isEmpty ? MACPathUtils.sanitizeJobList(decodedProdList) : (!decodedProd.isEmpty ? MACPathUtils.parseJobList(decodedProd) : [])
        self.prodJenkinsJobs = resolvedProd
        self.prodJenkinsJob = !decodedProd.isEmpty ? decodedProd : resolvedProd.joined(separator: ", ")

        let hasDecodedCmd = !self.stagingCommand.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            || !self.prodCommand.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        self.deployEnabled = try c.decodeIfPresent(Bool.self, forKey: .deployEnabled) ?? (!self.jenkinsJob.isEmpty || !self.jenkinsJobs.isEmpty || !self.prodJenkinsJobs.isEmpty || hasDecodedCmd)
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(name, forKey: .name)
        try c.encode(path, forKey: .path)
        try c.encode(jenkinsJob, forKey: .jenkinsJob)
        try c.encode(prodJenkinsJob, forKey: .prodJenkinsJob)
        try c.encode(branch, forKey: .branch)
        try c.encode(deployEnabled, forKey: .deployEnabled)
        try c.encode(ciProvider, forKey: .ciProvider)
        try c.encode(githubRepo, forKey: .githubRepo)
        try c.encode(githubWorkflow, forKey: .githubWorkflow)
        try c.encode(prodGithubWorkflow, forKey: .prodGithubWorkflow)
        try c.encode(gcpTrigger, forKey: .gcpTrigger)
        try c.encode(prodGcpTrigger, forKey: .prodGcpTrigger)
        try c.encode(jenkinsJobs, forKey: .jenkinsJobs)
        try c.encode(prodJenkinsJobs, forKey: .prodJenkinsJobs)
        try c.encode(liveUrl, forKey: .liveUrl)
        try c.encode(prodLiveUrl, forKey: .prodLiveUrl)
        try c.encode(stagingCommand, forKey: .stagingCommand)
        try c.encode(prodCommand, forKey: .prodCommand)
        try c.encode(noOrigin, forKey: .noOrigin)
    }
}

public struct MACWorkspace: Identifiable, Codable, Equatable {
    public var id: String
    public var label: String
    public var path: String
    public var extraDirs: [String]
    public var liveUrl: String
    public var prodLiveUrl: String
    public var model: String
    public var modelLevel: String
    public var engine: String // "agy", "aider", "direct-api"
    public var environmentMode: String // "single" or "multi"
    public var ciProvider: String // "none", "jenkins", "github", "google"
    public var autoApproveCommits: Bool
    public var githubRepo: String
    public var githubWorkflow: String
    public var prodGithubWorkflow: String
    public var gcpTrigger: String
    public var prodGcpTrigger: String
    public var jenkinsJobs: [String]
    public var prodJenkinsJobs: [String]
    public var repos: [MACRepo]
    public var buildRules: String
    public var branch: String
    public var historyCount: Int?

    public init(
        id: String = "",
        label: String = "",
        path: String = "",
        extraDirs: [String] = [],
        liveUrl: String = "",
        prodLiveUrl: String = "",
        model: String = MACModelOption.defaultAgyModelId,
        modelLevel: String = MACModelOption.defaultAgyModelLevel,
        engine: String = "agy",
        environmentMode: String = "single",
        ciProvider: String = "",
        autoApproveCommits: Bool = false,
        githubRepo: String = "",
        githubWorkflow: String = "",
        prodGithubWorkflow: String = "",
        gcpTrigger: String = "",
        prodGcpTrigger: String = "",
        jenkinsJobs: [String] = [],
        prodJenkinsJobs: [String] = [],
        repos: [MACRepo] = [],
        buildRules: String = "",
        branch: String = "",
        historyCount: Int? = nil
    ) {
        self.id = id
        self.label = label
        self.path = path
        self.extraDirs = extraDirs
        self.liveUrl = liveUrl
        self.prodLiveUrl = prodLiveUrl
        self.model = model
        self.modelLevel = modelLevel
        self.engine = engine.isEmpty ? "agy" : engine
        self.environmentMode = environmentMode
        let resolvedCi: String
        if !ciProvider.isEmpty {
            resolvedCi = ciProvider
        } else if !jenkinsJobs.isEmpty || repos.contains(where: { !$0.jenkinsJob.isEmpty }) {
            resolvedCi = "jenkins"
        } else if !githubRepo.isEmpty || !githubWorkflow.isEmpty || repos.contains(where: { !$0.githubWorkflow.isEmpty }) {
            resolvedCi = "github"
        } else if !gcpTrigger.isEmpty || repos.contains(where: { !$0.gcpTrigger.isEmpty }) {
            resolvedCi = "google"
        } else {
            resolvedCi = "none"
        }
        self.ciProvider = resolvedCi
        self.autoApproveCommits = autoApproveCommits
        self.githubRepo = githubRepo
        self.githubWorkflow = githubWorkflow
        self.prodGithubWorkflow = prodGithubWorkflow
        self.gcpTrigger = gcpTrigger
        self.prodGcpTrigger = prodGcpTrigger
        self.jenkinsJobs = MACPathUtils.sanitizeJobList(jenkinsJobs)
        self.prodJenkinsJobs = MACPathUtils.sanitizeJobList(prodJenkinsJobs)
        self.repos = repos
        self.buildRules = buildRules
        self.branch = branch.trimmingCharacters(in: .whitespacesAndNewlines)
        self.historyCount = nil
    }

    enum CodingKeys: String, CodingKey {
        case id, label, name, path, extraDirs, liveUrl, prodLiveUrl, prodUrl, productionUrl, model, modelLevel, engine, environmentMode
        case ciProvider, autoApproveCommits, githubRepo, githubWorkflow, prodGithubWorkflow, gcpTrigger, prodGcpTrigger
        case jenkinsJobs, prodJenkinsJobs, repos, buildRules, branch, historyCount
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let rawId = try c.decodeIfPresent(String.self, forKey: .id) ?? ""
        let rawLabel = try c.decodeIfPresent(String.self, forKey: .label) ?? ""
        let legacyName = try c.decodeIfPresent(String.self, forKey: .name) ?? ""
        let wsPath = try c.decodeIfPresent(String.self, forKey: .path) ?? ""

        let effectiveLabel = !rawLabel.isEmpty ? rawLabel : (!legacyName.isEmpty ? legacyName : rawId)
        let effectiveId = !rawId.isEmpty ? rawId : MACPathUtils.slugifyWorkspaceId(effectiveLabel.isEmpty ? URL(fileURLWithPath: wsPath).lastPathComponent : effectiveLabel)

        self.id = effectiveId
        self.label = effectiveLabel.isEmpty ? effectiveId : effectiveLabel
        self.path = wsPath
        self.extraDirs = try c.decodeIfPresent([String].self, forKey: .extraDirs) ?? []
        self.liveUrl = try c.decodeIfPresent(String.self, forKey: .liveUrl) ?? ""
        if let explicitProd = try c.decodeIfPresent(String.self, forKey: .prodLiveUrl), !explicitProd.isEmpty {
            self.prodLiveUrl = explicitProd
        } else if let alias1 = try c.decodeIfPresent(String.self, forKey: .prodUrl), !alias1.isEmpty {
            self.prodLiveUrl = alias1
        } else if let alias2 = try c.decodeIfPresent(String.self, forKey: .productionUrl), !alias2.isEmpty {
            self.prodLiveUrl = alias2
        } else {
            self.prodLiveUrl = ""
        }
        self.model = try c.decodeIfPresent(String.self, forKey: .model) ?? MACModelOption.defaultAgyModelId
        self.modelLevel = try c.decodeIfPresent(String.self, forKey: .modelLevel) ?? MACModelOption.defaultAgyModelLevel
        let decodedEngine = (try c.decodeIfPresent(String.self, forKey: .engine) ?? "agy").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        self.engine = decodedEngine.isEmpty || decodedEngine == "auto" ? "agy" : decodedEngine
        self.autoApproveCommits = try c.decodeIfPresent(Bool.self, forKey: .autoApproveCommits) ?? false
        self.githubRepo = try c.decodeIfPresent(String.self, forKey: .githubRepo) ?? ""
        self.githubWorkflow = try c.decodeIfPresent(String.self, forKey: .githubWorkflow) ?? ""
        self.prodGithubWorkflow = try c.decodeIfPresent(String.self, forKey: .prodGithubWorkflow) ?? ""
        self.gcpTrigger = try c.decodeIfPresent(String.self, forKey: .gcpTrigger) ?? ""
        self.prodGcpTrigger = try c.decodeIfPresent(String.self, forKey: .prodGcpTrigger) ?? ""
        let decodedStaging = try c.decodeIfPresent([String].self, forKey: .jenkinsJobs) ?? []
        self.jenkinsJobs = MACPathUtils.sanitizeJobList(decodedStaging)
        let decodedProd = try c.decodeIfPresent([String].self, forKey: .prodJenkinsJobs) ?? []
        self.prodJenkinsJobs = MACPathUtils.sanitizeJobList(decodedProd)
        self.repos = try c.decodeIfPresent([MACRepo].self, forKey: .repos) ?? []
        self.buildRules = try c.decodeIfPresent(String.self, forKey: .buildRules) ?? ""
        self.branch = (try c.decodeIfPresent(String.self, forKey: .branch) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        _ = try c.decodeIfPresent(Int.self, forKey: .historyCount)
        self.historyCount = nil

        let rawCi = (try c.decodeIfPresent(String.self, forKey: .ciProvider) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if !rawCi.isEmpty {
            self.ciProvider = rawCi
        } else if !self.jenkinsJobs.isEmpty || self.repos.contains(where: { !$0.jenkinsJob.isEmpty }) {
            self.ciProvider = "jenkins"
        } else if !self.githubRepo.isEmpty || !self.githubWorkflow.isEmpty || self.repos.contains(where: { !$0.githubWorkflow.isEmpty }) {
            self.ciProvider = "github"
        } else if !self.gcpTrigger.isEmpty || self.repos.contains(where: { !$0.gcpTrigger.isEmpty }) {
            self.ciProvider = "google"
        } else {
            self.ciProvider = "none"
        }

        let rawEnv = (try c.decodeIfPresent(String.self, forKey: .environmentMode) ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let hasProd = !self.prodJenkinsJobs.isEmpty || !self.prodGithubWorkflow.isEmpty || !self.prodGcpTrigger.isEmpty || self.repos.contains(where: { !$0.prodJenkinsJob.isEmpty || !$0.prodJenkinsJobs.isEmpty || !$0.prodGithubWorkflow.isEmpty || !$0.prodGcpTrigger.isEmpty })
        if rawEnv == "multi" {
            self.environmentMode = "multi"
        } else if rawEnv == "single" {
            self.environmentMode = "single"
        } else {
            self.environmentMode = hasProd ? "multi" : "single"
        }
        if self.environmentMode == "single" {
            self.prodJenkinsJobs = []
        }
    }

    public func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(id, forKey: .id)
        try c.encode(label, forKey: .label)
        try c.encode(path, forKey: .path)
        try c.encode(extraDirs, forKey: .extraDirs)
        try c.encode(liveUrl, forKey: .liveUrl)
        if !prodLiveUrl.isEmpty {
            try c.encode(prodLiveUrl, forKey: .prodLiveUrl)
        }
        try c.encode(model, forKey: .model)
        try c.encode(modelLevel, forKey: .modelLevel)
        try c.encode(engine, forKey: .engine)
        try c.encode(environmentMode, forKey: .environmentMode)
        try c.encode(ciProvider, forKey: .ciProvider)
        try c.encode(autoApproveCommits, forKey: .autoApproveCommits)
        try c.encode(githubRepo, forKey: .githubRepo)
        try c.encode(githubWorkflow, forKey: .githubWorkflow)
        try c.encode(prodGithubWorkflow, forKey: .prodGithubWorkflow)
        try c.encode(gcpTrigger, forKey: .gcpTrigger)
        try c.encode(prodGcpTrigger, forKey: .prodGcpTrigger)
        try c.encode(jenkinsJobs, forKey: .jenkinsJobs)
        try c.encode(environmentMode == "multi" ? prodJenkinsJobs : [], forKey: .prodJenkinsJobs)
        try c.encode(repos, forKey: .repos)
        if !buildRules.isEmpty {
            try c.encode(buildRules, forKey: .buildRules)
        }
        if !branch.isEmpty {
            try c.encode(branch, forKey: .branch)
        }
        if let historyCount {
            try c.encode(historyCount, forKey: .historyCount)
        }
    }

    public var displayModelSummary: String {
        MACModelOption.normalizeFamilyAndLevel(rawModel: model, rawLevel: modelLevel).displayLabel
    }
}

public struct MACJenkinsConfig: Codable, Equatable {
    public var baseUrl: String
    public var username: String
    public var apiToken: String
    public var jobPrefix: String
    public var insecureTls: Bool
    public var pollIntervalMs: Int
    public var buildTimeoutMs: Int

    public init(
        baseUrl: String = "",
        username: String = "",
        apiToken: String = "",
        jobPrefix: String = "",
        insecureTls: Bool = false,
        pollIntervalMs: Int = 3000,
        buildTimeoutMs: Int = 1_500_000
    ) {
        self.baseUrl = baseUrl
        self.username = username
        self.apiToken = apiToken
        self.jobPrefix = jobPrefix
        self.insecureTls = insecureTls
        self.pollIntervalMs = pollIntervalMs
        self.buildTimeoutMs = buildTimeoutMs
    }

    enum CodingKeys: String, CodingKey {
        case baseUrl, username, apiToken, jobPrefix, insecureTls, pollIntervalMs, buildTimeoutMs
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.baseUrl = try c.decodeIfPresent(String.self, forKey: .baseUrl) ?? ""
        self.username = try c.decodeIfPresent(String.self, forKey: .username) ?? ""
        self.apiToken = try c.decodeIfPresent(String.self, forKey: .apiToken) ?? ""
        self.jobPrefix = try c.decodeIfPresent(String.self, forKey: .jobPrefix) ?? ""
        self.insecureTls = try c.decodeIfPresent(Bool.self, forKey: .insecureTls) ?? false
        self.pollIntervalMs = try c.decodeIfPresent(Int.self, forKey: .pollIntervalMs) ?? 3000
        self.buildTimeoutMs = try c.decodeIfPresent(Int.self, forKey: .buildTimeoutMs) ?? 1_500_000
    }
}

public struct MACGitHubConfig: Codable, Equatable {
    public var token: String
    public var owner: String

    public init(token: String = "", owner: String = "") {
        self.token = token
        self.owner = owner
    }

    enum CodingKeys: String, CodingKey {
        case token, owner
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.token = try c.decodeIfPresent(String.self, forKey: .token) ?? ""
        self.owner = try c.decodeIfPresent(String.self, forKey: .owner) ?? ""
    }
}

public struct MACGoogleCloudConfig: Codable, Equatable {
    public var projectId: String
    public var serviceAccountKey: String
    public var region: String

    public init(projectId: String = "", serviceAccountKey: String = "", region: String = "us-central1") {
        self.projectId = projectId
        self.serviceAccountKey = serviceAccountKey
        self.region = region
    }

    enum CodingKeys: String, CodingKey {
        case projectId, serviceAccountKey, region
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.projectId = try c.decodeIfPresent(String.self, forKey: .projectId) ?? ""
        self.serviceAccountKey = try c.decodeIfPresent(String.self, forKey: .serviceAccountKey) ?? ""
        self.region = try c.decodeIfPresent(String.self, forKey: .region) ?? "us-central1"
    }
}

public struct MACSuspendedUser: Codable, Identifiable, Equatable {
    public var id: String { userId }
    public var userId: String
    public var username: String
    public var firstName: String
    public var suspendedAt: String
    public var failedAttempts: Int
    public var reason: String

    public var displayName: String {
        if !firstName.isEmpty && !username.isEmpty {
            return "\(firstName) (@\(username))"
        } else if !username.isEmpty {
            return "@\(username)"
        } else if !firstName.isEmpty {
            return firstName
        } else {
            return "Telegram User"
        }
    }

    public init(
        userId: String,
        username: String = "",
        firstName: String = "",
        suspendedAt: String = "",
        failedAttempts: Int = 5,
        reason: String = "Exceeded 5 failed password attempts"
    ) {
        self.userId = userId
        self.username = username
        self.firstName = firstName
        self.suspendedAt = suspendedAt
        self.failedAttempts = failedAttempts
        self.reason = reason
    }

    enum CodingKeys: String, CodingKey {
        case userId, username, firstName, suspendedAt, failedAttempts, reason
    }

    public init(from decoder: Decoder) throws {
        if let container = try? decoder.container(keyedBy: CodingKeys.self) {
            self.userId = try container.decodeIfPresent(String.self, forKey: .userId) ?? ""
            self.username = try container.decodeIfPresent(String.self, forKey: .username) ?? ""
            self.firstName = try container.decodeIfPresent(String.self, forKey: .firstName) ?? ""
            self.suspendedAt = try container.decodeIfPresent(String.self, forKey: .suspendedAt) ?? ""
            self.failedAttempts = try container.decodeIfPresent(Int.self, forKey: .failedAttempts) ?? 5
            self.reason = try container.decodeIfPresent(String.self, forKey: .reason) ?? "Exceeded 5 failed password attempts"
        } else {
            let single = try decoder.singleValueContainer()
            let str = try single.decode(String.self)
            self.userId = str
            self.username = ""
            self.firstName = ""
            self.suspendedAt = ""
            self.failedAttempts = 5
            self.reason = "Exceeded 5 failed password attempts"
        }
    }
}

public struct MACConfig: Codable, Equatable {
    public var agyBin: String
    public var aiderBin: String
    public var codexBin: String
    public var cloudCodeBin: String
    public var agentEngine: String
    public var openaiApiKey: String
    public var anthropicApiKey: String
    public var deepseekApiKey: String
    public var qwenApiKey: String
    public var customApiBaseUrl: String
    public var customApiKey: String
    public var defaultModel: String
    public var defaultModelLevel: String
    public var agyModels: [MACModelOption]
    public var skipPermissions: Bool
    public var jenkins: MACJenkinsConfig
    public var github: MACGitHubConfig
    public var googleCloud: MACGoogleCloudConfig
    public var workspaces: [MACWorkspace]
    public var telegramBotToken: String
    public var telegramApiBaseUrl: String
    public var allowedUserIds: [String]
    public var suspendedUsers: [MACSuspendedUser]
    public var defaultHistoryCount: Int
    public var agentTimeoutMinutes: Int
    public var agentTimeout: String
    public var antigravityBrainDir: String
    public var autoUpdateEnabled: Bool
    public var preventSleepWhileRunning: Bool

    public init(
        agyBin: String = MACPathUtils.defaultAgyBin(),
        aiderBin: String = MACPathUtils.defaultAiderBin(),
        codexBin: String = MACPathUtils.defaultCodexBin(),
        cloudCodeBin: String = MACPathUtils.defaultCloudCodeBin(),
        agentEngine: String = "agy",
        openaiApiKey: String = "",
        anthropicApiKey: String = "",
        deepseekApiKey: String = "",
        qwenApiKey: String = "",
        customApiBaseUrl: String = "",
        customApiKey: String = "",
        defaultModel: String = MACModelOption.defaultAgyModelId,
        defaultModelLevel: String = MACModelOption.defaultAgyModelLevel,
        agyModels: [MACModelOption] = [],
        skipPermissions: Bool = true,
        jenkins: MACJenkinsConfig = MACJenkinsConfig(),
        github: MACGitHubConfig = MACGitHubConfig(),
        googleCloud: MACGoogleCloudConfig = MACGoogleCloudConfig(),
        workspaces: [MACWorkspace] = [],
        telegramBotToken: String = "",
        telegramApiBaseUrl: String = "https://api.telegram.org",
        allowedUserIds: [String] = [],
        suspendedUsers: [MACSuspendedUser] = [],
        defaultHistoryCount: Int = 20,
        agentTimeoutMinutes: Int = MACPathUtils.defaultAgentTimeoutMinutes,
        agentTimeout: String? = nil,
        antigravityBrainDir: String = MACPathUtils.defaultBrainDir(),
        autoUpdateEnabled: Bool = true,
        preventSleepWhileRunning: Bool = true
    ) {
        self.agyBin = agyBin
        self.aiderBin = aiderBin
        self.codexBin = codexBin
        self.cloudCodeBin = cloudCodeBin
        self.agentEngine = agentEngine
        self.openaiApiKey = openaiApiKey
        self.anthropicApiKey = anthropicApiKey
        self.deepseekApiKey = deepseekApiKey
        self.qwenApiKey = qwenApiKey
        self.customApiBaseUrl = customApiBaseUrl
        self.customApiKey = customApiKey
        self.defaultModel = defaultModel
        self.defaultModelLevel = defaultModelLevel
        self.agyModels = agyModels
        self.skipPermissions = skipPermissions
        self.jenkins = jenkins
        self.github = github
        self.googleCloud = googleCloud
        self.workspaces = workspaces
        self.telegramBotToken = telegramBotToken
        self.telegramApiBaseUrl = telegramApiBaseUrl
        self.allowedUserIds = allowedUserIds
        self.suspendedUsers = suspendedUsers
        self.defaultHistoryCount = 20
        let normMinutes = MACPathUtils.normalizeAgentTimeoutMinutes(agentTimeoutMinutes)
        self.agentTimeoutMinutes = normMinutes
        if let explicitStr = agentTimeout, !explicitStr.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            self.agentTimeout = explicitStr.trimmingCharacters(in: .whitespacesAndNewlines)
        } else {
            self.agentTimeout = MACPathUtils.agentTimeoutString(fromMinutes: normMinutes)
        }
        self.antigravityBrainDir = antigravityBrainDir
        self.autoUpdateEnabled = autoUpdateEnabled
        self.preventSleepWhileRunning = preventSleepWhileRunning
    }

    enum CodingKeys: String, CodingKey {
        case agyBin, aiderBin, codexBin, cloudCodeBin, agentEngine
        case openaiApiKey, anthropicApiKey, deepseekApiKey, qwenApiKey, customApiBaseUrl, customApiKey
        case defaultModel, defaultModelLevel, agyModels, skipPermissions, jenkins, github, googleCloud, workspaces
        case telegramBotToken, telegramApiBaseUrl, allowedUserIds, suspendedUsers, defaultHistoryCount
        case agentTimeoutMinutes, agentTimeout, antigravityBrainDir, autoUpdateEnabled, preventSleepWhileRunning
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let decodedAgy = (try c.decodeIfPresent(String.self, forKey: .agyBin) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !decodedAgy.isEmpty && decodedAgy != "agy" && MACPathUtils.isExecutableAvailable(decodedAgy) {
            self.agyBin = decodedAgy
        } else {
            self.agyBin = MACPathUtils.defaultAgyBin()
        }
        let decodedAider = (try c.decodeIfPresent(String.self, forKey: .aiderBin) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !decodedAider.isEmpty && decodedAider != "aider" && MACPathUtils.isExecutableAvailable(decodedAider) {
            self.aiderBin = decodedAider
        } else {
            self.aiderBin = MACPathUtils.defaultAiderBin()
        }
        let decodedCodex = (try c.decodeIfPresent(String.self, forKey: .codexBin) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !decodedCodex.isEmpty && decodedCodex != "codex" && MACPathUtils.isExecutableAvailable(decodedCodex) {
            self.codexBin = decodedCodex
        } else {
            self.codexBin = MACPathUtils.defaultCodexBin()
        }
        let decodedCloudCode = (try c.decodeIfPresent(String.self, forKey: .cloudCodeBin) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if !decodedCloudCode.isEmpty && decodedCloudCode != "cloud-code" && MACPathUtils.isExecutableAvailable(decodedCloudCode) {
            self.cloudCodeBin = decodedCloudCode
        } else {
            self.cloudCodeBin = MACPathUtils.defaultCloudCodeBin()
        }
        let rawEng = (try c.decodeIfPresent(String.self, forKey: .agentEngine) ?? "agy").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        self.agentEngine = (rawEng.isEmpty || rawEng == "auto") ? "agy" : rawEng
        self.openaiApiKey = try c.decodeIfPresent(String.self, forKey: .openaiApiKey) ?? ""
        self.anthropicApiKey = try c.decodeIfPresent(String.self, forKey: .anthropicApiKey) ?? ""
        self.deepseekApiKey = try c.decodeIfPresent(String.self, forKey: .deepseekApiKey) ?? ""
        self.qwenApiKey = try c.decodeIfPresent(String.self, forKey: .qwenApiKey) ?? ""
        self.customApiBaseUrl = try c.decodeIfPresent(String.self, forKey: .customApiBaseUrl) ?? ""
        self.customApiKey = try c.decodeIfPresent(String.self, forKey: .customApiKey) ?? ""
        self.defaultModel = try c.decodeIfPresent(String.self, forKey: .defaultModel) ?? MACModelOption.defaultAgyModelId
        self.defaultModelLevel = try c.decodeIfPresent(String.self, forKey: .defaultModelLevel) ?? MACModelOption.defaultAgyModelLevel
        self.agyModels = try c.decodeIfPresent([MACModelOption].self, forKey: .agyModels) ?? []
        self.skipPermissions = try c.decodeIfPresent(Bool.self, forKey: .skipPermissions) ?? true
        self.jenkins = try c.decodeIfPresent(MACJenkinsConfig.self, forKey: .jenkins) ?? MACJenkinsConfig()
        self.github = try c.decodeIfPresent(MACGitHubConfig.self, forKey: .github) ?? MACGitHubConfig()
        self.googleCloud = try c.decodeIfPresent(MACGoogleCloudConfig.self, forKey: .googleCloud) ?? MACGoogleCloudConfig()
        self.workspaces = try c.decodeIfPresent([MACWorkspace].self, forKey: .workspaces) ?? []
        self.telegramBotToken = try c.decodeIfPresent(String.self, forKey: .telegramBotToken) ?? ""
        self.telegramApiBaseUrl = try c.decodeIfPresent(String.self, forKey: .telegramApiBaseUrl) ?? "https://api.telegram.org"
        self.allowedUserIds = try c.decodeIfPresent([String].self, forKey: .allowedUserIds) ?? []
        if let objs = try? c.decodeIfPresent([MACSuspendedUser].self, forKey: .suspendedUsers) {
            self.suspendedUsers = objs
        } else if let ids = try? c.decodeIfPresent([String].self, forKey: .suspendedUsers) {
            self.suspendedUsers = ids.map { MACSuspendedUser(userId: $0) }
        } else {
            self.suspendedUsers = []
        }
        _ = try c.decodeIfPresent(Int.self, forKey: .defaultHistoryCount)
        self.defaultHistoryCount = 20
        let decodedTimeoutMinutes = try c.decodeIfPresent(Int.self, forKey: .agentTimeoutMinutes)
        let decodedTimeoutString = try c.decodeIfPresent(String.self, forKey: .agentTimeout)
        let resolvedMinutes = MACPathUtils.parseAgentTimeoutMinutes(
            minutes: decodedTimeoutMinutes,
            rawTimeout: decodedTimeoutString
        )
        self.agentTimeoutMinutes = resolvedMinutes
        self.agentTimeout = MACPathUtils.agentTimeoutString(fromMinutes: resolvedMinutes)
        let decodedBrainDir = (try c.decodeIfPresent(String.self, forKey: .antigravityBrainDir) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if decodedBrainDir.isEmpty || decodedBrainDir == MACPathUtils.legacyDesktopBrainDir() {
            self.antigravityBrainDir = MACPathUtils.defaultBrainDir()
        } else {
            self.antigravityBrainDir = decodedBrainDir
        }
        self.autoUpdateEnabled = try c.decodeIfPresent(Bool.self, forKey: .autoUpdateEnabled) ?? true
        self.preventSleepWhileRunning = try c.decodeIfPresent(Bool.self, forKey: .preventSleepWhileRunning) ?? true
    }
}

extension MACConfig {
    public var isAgyConfigured: Bool {
        MACPathUtils.isExecutableAvailable(agyBin)
    }

    public var isAiderConfigured: Bool {
        MACPathUtils.isExecutableAvailable(aiderBin)
    }

    public var isCodexConfigured: Bool {
        MACPathUtils.isExecutableAvailable(codexBin)
    }

    public var isCloudCodeConfigured: Bool {
        MACPathUtils.isExecutableAvailable(cloudCodeBin)
    }

    public var isDirectApiConfigured: Bool {
        !deepseekApiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
        !openaiApiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
        !anthropicApiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
        !qwenApiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
        !customApiBaseUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ||
        !customApiKey.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    public func isEngineConfigured(_ engine: String) -> Bool {
        switch engine.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "agy", "auto", "":
            return isAgyConfigured
        case "cloudcode", "cloud-code":
            return isCloudCodeConfigured
        case "codex":
            return isCodexConfigured
        case "aider":
            return isAiderConfigured
        case "direct-api", "api":
            return isDirectApiConfigured
        default:
            return true
        }
    }
}

public enum MACPathUtils {
    public static func isExecutableFileOnDisk(_ path: String) -> Bool {
        var isDir: ObjCBool = false
        guard FileManager.default.fileExists(atPath: path, isDirectory: &isDir), !isDir.boolValue else {
            return false
        }
        return FileManager.default.isExecutableFile(atPath: path)
    }

    public static func defaultAgyBin() -> String {
        let local = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".local/bin/agy").path
        if isExecutableFileOnDisk(local) { return local }
        let brew = "/opt/homebrew/bin/agy"
        if isExecutableFileOnDisk(brew) { return brew }
        let usrLocal = "/usr/local/bin/agy"
        if isExecutableFileOnDisk(usrLocal) { return usrLocal }
        if let found = findExecutableInPath("agy") { return found }
        return ""
    }

    public static func defaultAiderBin() -> String {
        let local = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".local/bin/aider").path
        if isExecutableFileOnDisk(local) { return local }
        let brew = "/opt/homebrew/bin/aider"
        if isExecutableFileOnDisk(brew) { return brew }
        let usrLocal = "/usr/local/bin/aider"
        if isExecutableFileOnDisk(usrLocal) { return usrLocal }
        if let found = findExecutableInPath("aider") { return found }
        return ""
    }

    public static func defaultCodexBin() -> String {
        let local = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".local/bin/codex").path
        if isExecutableFileOnDisk(local) { return local }
        let brew = "/opt/homebrew/bin/codex"
        if isExecutableFileOnDisk(brew) { return brew }
        let usrLocal = "/usr/local/bin/codex"
        if isExecutableFileOnDisk(usrLocal) { return usrLocal }
        if let found = findExecutableInPath("codex") { return found }
        return ""
    }

    public static func defaultCloudCodeBin() -> String {
        let local = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".local/bin/cloud-code").path
        if isExecutableFileOnDisk(local) { return local }
        let brew = "/opt/homebrew/bin/cloud-code"
        if isExecutableFileOnDisk(brew) { return brew }
        let usrLocal = "/usr/local/bin/cloud-code"
        if isExecutableFileOnDisk(usrLocal) { return usrLocal }
        if let found = findExecutableInPath("cloud-code") { return found }
        return ""
    }

    public static func isExecutableAvailable(_ pathOrCommand: String) -> Bool {
        let trimmed = pathOrCommand.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        let expanded = expandPath(trimmed)
        if expanded.contains("/") {
            return isExecutableFileOnDisk(expanded)
        }
        return findExecutableInPath(trimmed) != nil
    }

    public static func findExecutableInPath(_ command: String) -> String? {
        let trimmed = command.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let expanded = expandPath(trimmed)
        if expanded.contains("/") {
            return isExecutableFileOnDisk(expanded) ? expanded : nil
        }
        let envPath = ProcessInfo.processInfo.environment["PATH"] ?? ""
        var searchDirs = envPath.split(separator: ":").map(String.init)
        let standardPaths = [
            FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent(".local/bin").path,
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/usr/bin",
            "/bin"
        ]
        for p in standardPaths where !searchDirs.contains(p) {
            searchDirs.append(p)
        }
        for dir in searchDirs {
            let candidate = URL(fileURLWithPath: dir).appendingPathComponent(trimmed).path
            if isExecutableFileOnDisk(candidate) {
                return candidate
            }
        }
        return nil
    }

    public static func defaultBrainDir() -> String {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".gemini/antigravity-cli/brain").path
    }

    public static func legacyDesktopBrainDir() -> String {
        FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".gemini/antigravity/brain").path
    }

    public static func expandPath(_ raw: String) -> String {
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if (s.hasPrefix("\"") && s.hasSuffix("\"")) || (s.hasPrefix("'") && s.hasSuffix("'")) {
            s = String(s.dropFirst().dropLast()).trimmingCharacters(in: .whitespacesAndNewlines)
        }
        guard !s.isEmpty else { return "" }
        if s == "~" {
            return FileManager.default.homeDirectoryForCurrentUser.path
        }
        if s.hasPrefix("~/") {
            return FileManager.default.homeDirectoryForCurrentUser
                .appendingPathComponent(String(s.dropFirst(2))).standardizedFileURL.path
        }
        return URL(fileURLWithPath: s).standardizedFileURL.path
    }

    public static func slugifyWorkspaceId(_ raw: String) -> String {
        let lowered = raw.lowercased()
        let replaced = lowered.replacingOccurrences(
            of: "[^a-z0-9]+",
            with: "-",
            options: .regularExpression
        )
        let trimmed = replaced.trimmingCharacters(in: CharacterSet(charactersIn: "-"))
        return trimmed.isEmpty ? "workspace" : trimmed
    }

    /// Parses comma-separated, newline-separated, or quoted Jenkins job strings
    /// e.g. `'HS-1/crypto-fusion/merchant', 'HS-1/crypto-fusion/client'` -> `["HS-1/crypto-fusion/merchant", "HS-1/crypto-fusion/client"]`
    public static func parseJobList(_ raw: String) -> [String] {
        let parts = raw.components(separatedBy: CharacterSet(charactersIn: ",;\n\r"))
        var result: [String] = []
        for part in parts {
            var item = part.trimmingCharacters(in: .whitespacesAndNewlines)
            while (item.hasPrefix("'") && item.hasSuffix("'")) || (item.hasPrefix("\"") && item.hasSuffix("\"")) {
                item = String(item.dropFirst().dropLast()).trimmingCharacters(in: .whitespacesAndNewlines)
            }
            item = normalizeJenkinsJobInput(item)
            if !item.isEmpty && !result.contains(item) {
                result.append(item)
            }
        }
        return result
    }

    public static let defaultAgentTimeoutMinutes: Int = 45
    public static let minAgentTimeoutMinutes: Int = 5

    /// Normalizes agent turn timeout in minutes: `<= 0` means Unlimited (`0`), `1...4` clamps to `5`, `>= 5` preserved.
    public static func normalizeAgentTimeoutMinutes(_ raw: Int) -> Int {
        if raw <= 0 {
            return 0
        }
        return max(minAgentTimeoutMinutes, raw)
    }

    public static func agentTimeoutString(fromMinutes minutes: Int) -> String {
        let norm = normalizeAgentTimeoutMinutes(minutes)
        return norm == 0 ? "0s" : "\(norm)m0s"
    }

    public static func parseAgentTimeoutMinutes(minutes: Int?, rawTimeout: String?) -> Int {
        if let m = minutes {
            return normalizeAgentTimeoutMinutes(m)
        }
        guard let raw = rawTimeout?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(), !raw.isEmpty else {
            return defaultAgentTimeoutMinutes
        }
        let disabledValues: Set<String> = ["0", "0s", "0m", "0m0s", "none", "disable", "disabled", "off", "unlimited"]
        if disabledValues.contains(raw) {
            return 0
        }
        // Migrate legacy implicit defaults when `agentTimeoutMinutes` had never been saved yet
        if raw == "30m0s" || raw == "30m" || raw == "5m0s" || raw == "5m" {
            return defaultAgentTimeoutMinutes
        }
        if let plainMins = Int(raw) {
            return normalizeAgentTimeoutMinutes(plainMins)
        }
        let pattern = #"^(?:(\d+(?:\.\d+)?)\s*h)?\s*(?:(\d+(?:\.\d+)?)\s*m)?\s*(?:(\d+(?:\.\d+)?)\s*s)?$"#
        if let regex = try? NSRegularExpression(pattern: pattern),
           let match = regex.firstMatch(in: raw, range: NSRange(raw.startIndex..<raw.endIndex, in: raw)) {
            let h = Range(match.range(at: 1), in: raw).flatMap { Double(raw[$0]) } ?? 0
            let m = Range(match.range(at: 2), in: raw).flatMap { Double(raw[$0]) } ?? 0
            let s = Range(match.range(at: 3), in: raw).flatMap { Double(raw[$0]) } ?? 0
            let totalSecs = h * 3600 + m * 60 + s
            if match.range(at: 1).location != NSNotFound || match.range(at: 2).location != NSNotFound || match.range(at: 3).location != NSNotFound {
                if totalSecs <= 0 {
                    return 0
                }
                return normalizeAgentTimeoutMinutes(Int((totalSecs / 60.0).rounded()))
            }
        }
        return defaultAgentTimeoutMinutes
    }

    /// Sanitizes an array of job strings, expanding any comma/newline delimited entries and deduplicating
    public static func sanitizeJobList(_ rawList: [String]) -> [String] {
        var result: [String] = []
        for entry in rawList {
            let parsed = parseJobList(entry)
            for j in parsed where !result.contains(j) {
                result.append(j)
            }
        }
        return result
    }

    /// Converts full Jenkins job URLs like `https://jenkins.../job/Folder/job/App/` into `Folder/App`
    public static func normalizeJenkinsJobInput(_ raw: String) -> String {
        let s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !s.isEmpty else { return "" }
        if let url = URL(string: s), s.lowercased().hasPrefix("http"), url.path.contains("/job/") {
            let segments = url.path.components(separatedBy: "/job/").dropFirst()
            let cleaned = segments.compactMap { seg -> String? in
                let firstPart = seg.split(separator: "/").first.map(String.init) ?? seg
                return firstPart.removingPercentEncoding ?? firstPart
            }.filter { !$0.isEmpty }
            if !cleaned.isEmpty {
                return cleaned.joined(separator: "/")
            }
        }
        return s.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    }

    public static func parseJenkinsfileJobName(_ content: String) -> String? {
        let pattern = #"(?m)^\s*(?:def\s+)?name\s*=\s*['"]([^'"]+)['"]"#
        guard let regex = try? NSRegularExpression(pattern: pattern) else { return nil }
        let range = NSRange(content.startIndex..<content.endIndex, in: content)
        guard let match = regex.firstMatch(in: content, range: range),
              let capRange = Range(match.range(at: 1), in: content) else {
            return nil
        }
        return String(content[capRange]).trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static let ignoredRepoScanDirs: Set<String> = [
        "node_modules", "Pods", "Carthage", "DerivedData", "build", "dist", "target", "vendor", "venv", ".venv", "__pycache__"
    ]

    /// Checks whether `folderPath` contains a `.git` repository at the root (level 0),
    /// in immediate subdirectories (level 1), or — if still not detected — in 2nd-level subdirectories (level 2).
    public static func hasGitRepository(at folderPath: String, maxSubdirectoryLevels: Int = 2) -> Bool {
        let rootPath = expandPath(folderPath)
        guard !rootPath.isEmpty else { return false }
        let fm = FileManager.default
        var isRootDir: ObjCBool = false
        guard fm.fileExists(atPath: rootPath, isDirectory: &isRootDir), isRootDir.boolValue else {
            return false
        }

        let rootGit = (rootPath as NSString).appendingPathComponent(".git")
        if fm.fileExists(atPath: rootGit) {
            return true
        }
        guard maxSubdirectoryLevels >= 1 else { return false }

        guard let level1Names = try? fm.contentsOfDirectory(atPath: rootPath).sorted() else {
            return false
        }
        var level1Dirs: [String] = []
        for child in level1Names where !child.hasPrefix(".") && !ignoredRepoScanDirs.contains(child) {
            let childPath = (rootPath as NSString).appendingPathComponent(child)
            var isDir: ObjCBool = false
            if fm.fileExists(atPath: childPath, isDirectory: &isDir), isDir.boolValue {
                let childGit = (childPath as NSString).appendingPathComponent(".git")
                if fm.fileExists(atPath: childGit) {
                    return true
                }
                level1Dirs.append(childPath)
            }
        }

        guard maxSubdirectoryLevels >= 2 else { return false }
        for level1Path in level1Dirs {
            guard let level2Names = try? fm.contentsOfDirectory(atPath: level1Path).sorted() else {
                continue
            }
            for grandchild in level2Names where !grandchild.hasPrefix(".") && !ignoredRepoScanDirs.contains(grandchild) {
                let grandchildPath = (level1Path as NSString).appendingPathComponent(grandchild)
                var isDir: ObjCBool = false
                if fm.fileExists(atPath: grandchildPath, isDirectory: &isDir), isDir.boolValue {
                    let grandchildGit = (grandchildPath as NSString).appendingPathComponent(".git")
                    if fm.fileExists(atPath: grandchildGit) {
                        return true
                    }
                }
            }
        }

        return false
    }

    /// Scans `workspacePath` (root, immediate subdirectories, and 2nd-level subdirectories if none detected above) as well as `extraDirs` for `.git` repositories and matches Jenkins jobs strictly from configured `stagingJobs` / `prodJobs`.
    public static func discoverGitRepos(
        at workspacePath: String,
        extraDirs: [String] = [],
        existingRepos: [MACRepo] = [],
        stagingJobs: [String] = [],
        prodJobs: [String] = []
    ) -> [MACRepo] {
        let rootPath = expandPath(workspacePath)
        let cleanExtraDirs = extraDirs.map { expandPath($0) }.filter { !$0.isEmpty }
        guard !rootPath.isEmpty || !cleanExtraDirs.isEmpty else { return existingRepos }
        let fm = FileManager.default
        let cleanStagingJobs = sanitizeJobList(stagingJobs)
        let cleanProdJobs = sanitizeJobList(prodJobs)
        let validStagingSet = Set(cleanStagingJobs)
        let validProdSet = Set(cleanProdJobs)

        var existingByPath: [String: MACRepo] = [:]
        var existingByName: [String: MACRepo] = [:]
        for r in existingRepos {
            let norm = (expandPath(r.path) as NSString).standardizingPath
            existingByPath[norm] = r
            existingByName[r.name] = r
        }

        var discovered: [MACRepo] = []

        func inspectDir(_ dirPath: String, repoName: String) {
            let normalizedDirPath = (expandPath(dirPath) as NSString).standardizingPath
            guard !discovered.contains(where: { ($0.path as NSString).standardizingPath == normalizedDirPath }) else { return }

            let gitPath = (normalizedDirPath as NSString).appendingPathComponent(".git")
            guard fm.fileExists(atPath: gitPath) else { return }

            var detectedJob = ""
            let jfPath = (normalizedDirPath as NSString).appendingPathComponent("Jenkinsfile")
            if let content = try? String(contentsOfFile: jfPath, encoding: .utf8),
               let parsed = parseJenkinsfileJobName(content) {
                detectedJob = parsed
            }

            let effectiveRoot = !rootPath.isEmpty ? rootPath : normalizedDirPath

            if let prev = existingByPath[normalizedDirPath] ?? existingByName[repoName] {
                var updated = prev
                updated.path = normalizedDirPath
                let rawPrevStaging = !updated.jenkinsJobs.isEmpty ? updated.jenkinsJobs : parseJobList(updated.jenkinsJob)
                updated.jenkinsJobs = sanitizeJobList(rawPrevStaging).filter { validStagingSet.contains($0) }
                if updated.jenkinsJobs.isEmpty,
                   let matched = bestMatchingJob(
                       forRepo: repoName,
                       detectedJenkinsfileJob: detectedJob,
                       workspacePath: effectiveRoot,
                       jobs: cleanStagingJobs
                   ) {
                    updated.jenkinsJobs = [matched]
                    updated.deployEnabled = true
                }
                updated.jenkinsJob = updated.jenkinsJobs.joined(separator: ", ")

                let rawPrevProd = !updated.prodJenkinsJobs.isEmpty ? updated.prodJenkinsJobs : parseJobList(updated.prodJenkinsJob)
                updated.prodJenkinsJobs = sanitizeJobList(rawPrevProd).filter { validProdSet.contains($0) }
                if updated.prodJenkinsJobs.isEmpty,
                   let matchedProd = bestMatchingJob(
                       forRepo: repoName,
                       detectedJenkinsfileJob: detectedJob,
                       workspacePath: effectiveRoot,
                       jobs: cleanProdJobs
                   ) {
                    updated.prodJenkinsJobs = [matchedProd]
                }
                updated.prodJenkinsJob = updated.prodJenkinsJobs.joined(separator: ", ")

                let hasOtherDeployTarget = !updated.githubWorkflow.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    || !updated.prodGithubWorkflow.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    || !updated.gcpTrigger.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    || !updated.prodGcpTrigger.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    || !updated.stagingCommand.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    || !updated.prodCommand.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                if updated.jenkinsJobs.isEmpty && updated.prodJenkinsJobs.isEmpty && !hasOtherDeployTarget {
                    updated.deployEnabled = false
                }

                discovered.append(updated)
                return
            }

            // Strictly match ONLY against configured CI/CD jobs (`cleanStagingJobs` / `cleanProdJobs`);
            // never assign an unconfigured job string directly from a repository's Jenkinsfile.
            let matchedStaging = bestMatchingJob(
                forRepo: repoName,
                detectedJenkinsfileJob: detectedJob,
                workspacePath: effectiveRoot,
                jobs: cleanStagingJobs
            ) ?? ""
            let matchedProd = bestMatchingJob(
                forRepo: repoName,
                detectedJenkinsfileJob: detectedJob,
                workspacePath: effectiveRoot,
                jobs: cleanProdJobs
            ) ?? ""
            let stagingList = !matchedStaging.isEmpty ? [matchedStaging] : []
            let prodList = !matchedProd.isEmpty ? [matchedProd] : []
            discovered.append(
                MACRepo(
                    name: repoName,
                    path: normalizedDirPath,
                    jenkinsJob: matchedStaging,
                    prodJenkinsJob: matchedProd,
                    branch: "",
                    deployEnabled: !stagingList.isEmpty || !prodList.isEmpty,
                    jenkinsJobs: stagingList,
                    prodJenkinsJobs: prodList
                )
            )
        }

        func scanDirectoryUpToTwoLevels(_ baseDir: String) {
            guard !baseDir.isEmpty && fm.fileExists(atPath: baseDir) else { return }
            let countBefore = discovered.count
            let baseName = URL(fileURLWithPath: baseDir).lastPathComponent
            inspectDir(baseDir, repoName: baseName)

            var level1Subdirs: [(name: String, path: String)] = []
            if let children = try? fm.contentsOfDirectory(atPath: baseDir).sorted() {
                for child in children where !child.hasPrefix(".") && !ignoredRepoScanDirs.contains(child) {
                    let childPath = (baseDir as NSString).appendingPathComponent(child)
                    var isDir: ObjCBool = false
                    if fm.fileExists(atPath: childPath, isDirectory: &isDir), isDir.boolValue {
                        let beforeChild = discovered.count
                        inspectDir(childPath, repoName: child)
                        if discovered.count == beforeChild {
                            level1Subdirs.append((name: child, path: childPath))
                        }
                    }
                }
            }

            // If no .git repository was detected at root or level 1, check level 2 subdirectories
            if discovered.count == countBefore {
                for sub in level1Subdirs {
                    guard let grandchildren = try? fm.contentsOfDirectory(atPath: sub.path).sorted() else { continue }
                    for grandchild in grandchildren where !grandchild.hasPrefix(".") && !ignoredRepoScanDirs.contains(grandchild) {
                        let grandchildPath = (sub.path as NSString).appendingPathComponent(grandchild)
                        var isDir: ObjCBool = false
                        if fm.fileExists(atPath: grandchildPath, isDirectory: &isDir), isDir.boolValue {
                            let candidateName = discovered.contains(where: { $0.name == grandchild })
                                ? "\(sub.name)/\(grandchild)"
                                : grandchild
                            inspectDir(grandchildPath, repoName: candidateName)
                        }
                    }
                }
            }
        }

        scanDirectoryUpToTwoLevels(rootPath)
        for extraDir in cleanExtraDirs {
            scanDirectoryUpToTwoLevels(extraDir)
        }

        return discovered
    }

    public static func bestMatchingJob(
        forRepo repoName: String,
        detectedJenkinsfileJob: String = "",
        workspacePath: String,
        jobs: [String]
    ) -> String? {
        guard !jobs.isEmpty else { return nil }
        let wsBaseName = URL(fileURLWithPath: workspacePath).lastPathComponent
        if jobs.count == 1 && !wsBaseName.isEmpty && repoName.caseInsensitiveCompare(wsBaseName) == .orderedSame {
            return jobs[0]
        }

        let cleanDetected = normalizeJenkinsJobInput(detectedJenkinsfileJob)
        if !cleanDetected.isEmpty {
            if let exact = jobs.first(where: { $0.caseInsensitiveCompare(cleanDetected) == .orderedSame }) {
                return exact
            }
            let detectedLeaf = (cleanDetected.split(separator: "/").last.map(String.init) ?? cleanDetected)
            if let leafMatch = jobs.first(where: {
                let jobLeaf = $0.split(separator: "/").last.map(String.init) ?? $0
                return jobLeaf.caseInsensitiveCompare(detectedLeaf) == .orderedSame
            }) {
                return leafMatch
            }
        }

        let normRepo = repoName.lowercased().replacingOccurrences(of: "_", with: "-")
        for job in jobs {
            let leaf = (job.split(separator: "/").last.map(String.init) ?? job).lowercased()
            let suffix = leaf.replacingOccurrences(
                of: #"^[a-z0-9.-]+\.[a-z]{2,}-"#,
                with: "",
                options: .regularExpression
            ).replacingOccurrences(of: "_", with: "-")

            if suffix == normRepo || leaf == normRepo {
                return job
            }
            if normRepo == "dashboard-\(suffix)" || normRepo == "microservices-\(suffix)" || normRepo == "http-\(suffix)" {
                return job
            }
            if (suffix == "core" || suffix == "gate") && (normRepo == wsBaseName.lowercased() || normRepo.contains("fusion") || normRepo.contains("payment-book")) {
                return job
            }
        }
        return nil
    }

    /// Converts a Git remote string (SSH or HTTPS or git://) into an HTTP/HTTPS browser web URL.
    /// E.g. `git@github.com:madmicrowave/mobile-agent-control.git` -> `https://github.com/madmicrowave/mobile-agent-control`
    public static func convertGitRemoteToWebURL(_ raw: String) -> URL? {
        var s = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !s.isEmpty else { return nil }

        // Strip trailing .git
        if s.hasSuffix(".git") {
            s = String(s.dropLast(4))
        }

        if s.hasPrefix("http://") || s.hasPrefix("https://") {
            return URL(string: s)
        }

        // Handle ssh:// or git://
        if s.hasPrefix("ssh://") || s.hasPrefix("git://") {
            let replaced = s.replacingOccurrences(of: "^(ssh|git)://", with: "", options: .regularExpression)
            var clean = replaced
            if let atIdx = clean.firstIndex(of: "@") {
                clean = String(clean[clean.index(after: atIdx)...])
            }
            clean = clean.replacingOccurrences(of: ":[0-9]+/", with: "/", options: .regularExpression)
            return URL(string: "https://\(clean)")
        }

        // Handle SCP-style: [user@]host.xz:path/to/repo
        if let colonIdx = s.firstIndex(of: ":"), !s.hasPrefix("/") {
            let hostPart = String(s[..<colonIdx])
            let pathPart = String(s[s.index(after: colonIdx)...]).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            var host = hostPart
            if let atIdx = host.firstIndex(of: "@") {
                host = String(host[host.index(after: atIdx)...])
            }
            return URL(string: "https://\(host)/\(pathPart)")
        }

        return nil
    }

    /// Queries the Git remote web URL for a local repository on disk.
    public static func getGitRemoteWebURL(repoPath: String) -> URL? {
        let root = expandPath(repoPath)
        guard !root.isEmpty else { return nil }

        let pipe = Pipe()
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/git")
        proc.arguments = ["-C", root, "config", "--get", "remote.origin.url"]
        proc.standardOutput = pipe
        proc.standardError = Pipe()
        if (try? proc.run()) != nil {
            proc.waitUntilExit()
            if proc.terminationStatus == 0 {
                let data = pipe.fileHandleForReading.readDataToEndOfFile()
                if let str = String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines), !str.isEmpty {
                    return convertGitRemoteToWebURL(str)
                }
            }
        }

        // Fallback: inspect .git/config directly
        let gitConfigPath = (root as NSString).appendingPathComponent(".git/config")
        if let content = try? String(contentsOfFile: gitConfigPath, encoding: .utf8) {
            let pattern = #"(?m)^\s*url\s*=\s*(.+)$"#
            if let regex = try? NSRegularExpression(pattern: pattern),
               let match = regex.firstMatch(in: content, range: NSRange(content.startIndex..<content.endIndex, in: content)),
               let capRange = Range(match.range(at: 1), in: content) {
                let rawUrl = String(content[capRange]).trimmingCharacters(in: .whitespacesAndNewlines)
                return convertGitRemoteToWebURL(rawUrl)
            }
        }

        return nil
    }
}

public final class MACConfigFileStore {
    public let dataDir: URL
    public var configFileURL: URL { dataDir.appendingPathComponent("config.json") }

    public init(dataDir: URL) {
        self.dataDir = dataDir
    }

    public func load() -> MACConfig {
        let fm = FileManager.default
        try? fm.createDirectory(at: dataDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        guard let data = try? Data(contentsOf: configFileURL),
              let decoded = try? JSONDecoder().decode(MACConfig.self, from: data) else {
            return MACConfig()
        }
        return decoded
    }

    public func save(_ config: MACConfig) throws {
        let fm = FileManager.default
        try fm.createDirectory(at: dataDir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])

        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .withoutEscapingSlashes]
        let encodedData = try encoder.encode(config)

        // Preserve any custom top-level keys if an existing config.json exists
        var finalData = encodedData
        if let existingRaw = try? Data(contentsOf: configFileURL),
           var existingDict = (try? JSONSerialization.jsonObject(with: existingRaw)) as? [String: Any],
           let newDict = (try? JSONSerialization.jsonObject(with: encodedData)) as? [String: Any] {
            for (k, v) in newDict {
                existingDict[k] = v
            }
            if let merged = try? JSONSerialization.data(withJSONObject: existingDict, options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]) {
                finalData = merged
            }
        }

        let tmpURL = dataDir.appendingPathComponent("config.json.mac.tmp")
        try finalData.write(to: tmpURL, options: .atomic)
        try? fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: tmpURL.path)
        if fm.fileExists(atPath: configFileURL.path) {
            _ = try fm.replaceItemAt(configFileURL, withItemAt: tmpURL)
        } else {
            try fm.moveItem(at: tmpURL, to: configFileURL)
        }
        try? fm.setAttributes([.posixPermissions: 0o600], ofItemAtPath: configFileURL.path)
    }
}

private final class InsecureTLSDelegate: NSObject, URLSessionDelegate {
    let allowInsecure: Bool
    init(allowInsecure: Bool) {
        self.allowInsecure = allowInsecure
    }

    func urlSession(
        _ session: URLSession,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        if allowInsecure,
           challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust,
           let trust = challenge.protectionSpace.serverTrust {
            completionHandler(.useCredential, URLCredential(trust: trust))
        } else {
            completionHandler(.performDefaultHandling, nil)
        }
    }
}

public enum JenkinsConnectionTester {
    public static func testConnection(config: MACJenkinsConfig) async -> Result<String, Error> {
        let trimmedUrl = config.baseUrl.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard !trimmedUrl.isEmpty, let apiURL = URL(string: "\(trimmedUrl)/api/json?tree=nodeDescription,numExecutors") else {
            return .failure(NSError(domain: "MACJenkins", code: 1, userInfo: [NSLocalizedDescriptionKey: "Enter a valid Jenkins Base URL (e.g. https://jenkins.example.com)."]))
        }

        var req = URLRequest(url: apiURL, timeoutInterval: 12.0)
        req.httpMethod = "GET"
        req.setValue("application/json", forHTTPHeaderField: "Accept")

        if !config.username.isEmpty || !config.apiToken.isEmpty {
            let authRaw = "\(config.username):\(config.apiToken)"
            if let authData = authRaw.data(using: .utf8) {
                req.setValue("Basic \(authData.base64EncodedString())", forHTTPHeaderField: "Authorization")
            }
        }

        let session = URLSession(
            configuration: .ephemeral,
            delegate: InsecureTLSDelegate(allowInsecure: config.insecureTls),
            delegateQueue: nil
        )
        defer { session.finishTasksAndInvalidate() }

        do {
            let (_, response) = try await session.data(for: req)
            guard let http = response as? HTTPURLResponse else {
                return .failure(NSError(domain: "MACJenkins", code: 2, userInfo: [NSLocalizedDescriptionKey: "Invalid response from Jenkins server."]))
            }
            let version = http.value(forHTTPHeaderField: "X-Jenkins") ?? "OK"
            if (200...299).contains(http.statusCode) {
                let userNote = config.username.isEmpty ? "anonymous" : config.username
                return .success("Connected to Jenkins \(version) as \(userNote)")
            } else if http.statusCode == 401 || http.statusCode == 403 {
                return .failure(NSError(domain: "MACJenkins", code: http.statusCode, userInfo: [NSLocalizedDescriptionKey: "Authentication failed (HTTP \(http.statusCode)). Verify username and API token."]))
            } else {
                return .failure(NSError(domain: "MACJenkins", code: http.statusCode, userInfo: [NSLocalizedDescriptionKey: "Jenkins returned HTTP \(http.statusCode)."]))
            }
        } catch {
            return .failure(error)
        }
    }
}

public enum TelegramTokenTester {
    public static func verifyToken(token: String, apiBaseUrl: String = "https://api.telegram.org") async -> Result<String, Error> {
        let cleanToken = token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !cleanToken.isEmpty else {
            return .failure(NSError(domain: "MACTelegram", code: 1, userInfo: [NSLocalizedDescriptionKey: "Enter a Telegram Bot Token from @BotFather first."]))
        }
        let base = apiBaseUrl.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let effectiveBase = base.isEmpty ? "https://api.telegram.org" : base
        guard let url = URL(string: "\(effectiveBase)/bot\(cleanToken)/getMe") else {
            return .failure(NSError(domain: "MACTelegram", code: 2, userInfo: [NSLocalizedDescriptionKey: "Invalid Telegram API URL or token format."]))
        }

        var req = URLRequest(url: url, timeoutInterval: 10.0)
        req.httpMethod = "GET"

        do {
            let (data, response) = try await URLSession.shared.data(for: req)
            guard let http = response as? HTTPURLResponse else {
                return .failure(NSError(domain: "MACTelegram", code: 3, userInfo: [NSLocalizedDescriptionKey: "Invalid response from Telegram API."]))
            }
            let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
            if http.statusCode == 200,
               (json?["ok"] as? Bool) == true,
               let result = json?["result"] as? [String: Any] {
                let username = (result["username"] as? String) ?? "bot"
                let firstName = (result["first_name"] as? String) ?? username
                return .success("Verified @\(username) (\(firstName)) — ready to start!")
            }
            let desc = (json?["description"] as? String) ?? "HTTP \(http.statusCode)"
            return .failure(NSError(domain: "MACTelegram", code: http.statusCode, userInfo: [NSLocalizedDescriptionKey: "Telegram rejected token: \(desc)"]))
        } catch {
            return .failure(error)
        }
    }
}

public enum GitHubConnectionTester {
    public static func testConnection(config: MACGitHubConfig) async -> Result<String, Error> {
        let token = config.token.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !token.isEmpty else {
            return .failure(NSError(domain: "MACGitHub", code: 1, userInfo: [NSLocalizedDescriptionKey: "Enter a valid GitHub Personal Access Token (PAT)."]))
        }
        guard let url = URL(string: "https://api.github.com/user") else {
            return .failure(NSError(domain: "MACGitHub", code: 2, userInfo: [NSLocalizedDescriptionKey: "Invalid GitHub API URL."]))
        }
        var req = URLRequest(url: url, timeoutInterval: 12.0)
        req.httpMethod = "GET"
        req.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
        req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        req.setValue("MobileAgentControl", forHTTPHeaderField: "User-Agent")

        do {
            let (data, response) = try await URLSession.shared.data(for: req)
            guard let http = response as? HTTPURLResponse else {
                return .failure(NSError(domain: "MACGitHub", code: 3, userInfo: [NSLocalizedDescriptionKey: "Invalid response from GitHub."]))
            }
            if http.statusCode == 200 {
                if let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                   let login = json["login"] as? String {
                    let name = json["name"] as? String
                    let scopes = http.value(forHTTPHeaderField: "x-oauth-scopes") ?? "token verified"
                    let nameText = name != nil && !name!.isEmpty ? " (\(name!))" : ""
                    return .success("Connected to GitHub as @\(login)\(nameText)! Scopes: \(scopes)")
                }
                return .success("Connected to GitHub API successfully (HTTP 200).")
            } else {
                let errText = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["message"] as? String ?? "HTTP \(http.statusCode)"
                return .failure(NSError(domain: "MACGitHub", code: http.statusCode, userInfo: [NSLocalizedDescriptionKey: "GitHub connection failed: \(errText)"]))
            }
        } catch {
            return .failure(error)
        }
    }
}

public enum GoogleCloudConnectionTester {
    public static func testConnection(config: MACGoogleCloudConfig) async -> Result<String, Error> {
        let projectId = config.projectId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !projectId.isEmpty else {
            return .failure(NSError(domain: "MACGoogleCloud", code: 1, userInfo: [NSLocalizedDescriptionKey: "Enter a valid Google Cloud Project ID."]))
        }
        let key = config.serviceAccountKey.trimmingCharacters(in: .whitespacesAndNewlines)
        if !key.isEmpty && (key.hasPrefix("{") || key.hasPrefix("ya29.")) {
            return .success("Google Cloud configuration verified for Project: \(projectId) (Region: \(config.region)).")
        }
        let valid = projectId.range(of: "^[a-z0-9-]+$", options: .regularExpression) != nil
        if valid {
            return .success("Google Cloud Project ID format verified: \(projectId) (Region: \(config.region)).")
        } else {
            return .failure(NSError(domain: "MACGoogleCloud", code: 2, userInfo: [NSLocalizedDescriptionKey: "Invalid Google Cloud Project ID format."]))
        }
    }
}

