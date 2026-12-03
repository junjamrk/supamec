import Foundation

// MARK: - Legacy & Shared API Models

struct CardButton: Codable, Sendable, Identifiable {
    let id: String
    let label: String
    let primary: Bool?
    let style: String?
    let action: String?
    let url: String?

    var isPrimary: Bool {
        (primary ?? false) || style == "primary"
    }
}

struct ReadCapabilityCheck: Codable, Sendable, Equatable {
    let ok: Bool
    let detail: String
    let checkedAt: Double?

    enum CodingKeys: String, CodingKey {
        case ok
        case detail
        case checkedAt = "checked_at"
    }

    init(ok: Bool, detail: String, checkedAt: Double? = nil) {
        self.ok = ok
        self.detail = detail
        self.checkedAt = checkedAt
    }

    init(from decoder: Decoder) throws {
        if let single = try? decoder.singleValueContainer(), let boolVal = try? single.decode(Bool.self) {
            self.ok = boolVal
            self.detail = boolVal ? "已连接" : "未就绪"
            self.checkedAt = nil
            return
        }
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = (try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? false
        self.detail = (try? c.decodeIfPresent(String.self, forKey: .detail)) ?? (self.ok ? "正常" : "不可用")
        self.checkedAt = try? c.decodeIfPresent(Double.self, forKey: .checkedAt)
    }
}

struct ReadCapabilityProbe: Codable, Sendable, Equatable {
    let feishuRead: ReadCapabilityCheck
    let bytedcliRead: ReadCapabilityCheck

    enum CodingKeys: String, CodingKey {
        case feishuRead = "feishu_read"
        case bytedcliRead = "bytedcli_read"
    }
}

struct CapabilityIndicator: Sendable, Equatable, Identifiable {
    let id: String
    let label: String
    let ok: Bool
    let detail: String
}

struct FourCapabilities: Decodable, Sendable, Equatable {
    let feishuUser: ReadCapabilityCheck
    let feishuBot: ReadCapabilityCheck
    let bytedcli: ReadCapabilityCheck
    let codex: ReadCapabilityCheck

    var indicators: [CapabilityIndicator] {
        [
            CapabilityIndicator(id: "feishu_user", label: "飞书", ok: feishuUser.ok, detail: "飞书个人：\(feishuUser.detail)"),
            CapabilityIndicator(id: "feishu_bot", label: "Bot", ok: feishuBot.ok, detail: "飞书 Bot：\(feishuBot.detail)"),
            CapabilityIndicator(id: "bytedcli", label: "byted", ok: bytedcli.ok, detail: "bytedcli：\(bytedcli.detail)"),
            CapabilityIndicator(id: "codex", label: "Codex", ok: codex.ok, detail: "Codex 热引擎：\(codex.detail)")
        ]
    }

    init(
        feishuUser: ReadCapabilityCheck,
        feishuBot: ReadCapabilityCheck,
        bytedcli: ReadCapabilityCheck,
        codex: ReadCapabilityCheck
    ) {
        self.feishuUser = feishuUser
        self.feishuBot = feishuBot
        self.bytedcli = bytedcli
        self.codex = codex
    }

    static func fromLegacy(_ probe: ReadCapabilityProbe) -> FourCapabilities {
        FourCapabilities(
            feishuUser: probe.feishuRead,
            feishuBot: ReadCapabilityCheck(ok: false, detail: "等待探测"),
            bytedcli: probe.bytedcliRead,
            codex: ReadCapabilityCheck(ok: true, detail: "本地就绪")
        )
    }

    private struct DynamicKey: CodingKey {
        var stringValue: String
        var intValue: Int? { nil }
        init?(stringValue: String) { self.stringValue = stringValue }
        init?(intValue: Int) { nil }
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: DynamicKey.self)

        func decodeFirst(_ keys: [String], fallback: ReadCapabilityCheck) -> ReadCapabilityCheck {
            for raw in keys {
                if let key = DynamicKey(stringValue: raw),
                   let val = try? c.decodeIfPresent(ReadCapabilityCheck.self, forKey: key) {
                    return val
                }
            }
            return fallback
        }

        self.feishuUser = decodeFirst(
            ["feishu_user", "feishuUser", "feishu_read", "feishuRead", "feishu", "lark_user", "larkUser"],
            fallback: ReadCapabilityCheck(ok: false, detail: "未探测")
        )
        self.feishuBot = decodeFirst(
            ["feishu_bot", "feishuBot", "bot", "lark_bot", "larkBot", "ws_bot"],
            fallback: ReadCapabilityCheck(ok: false, detail: "未配置")
        )
        self.bytedcli = decodeFirst(
            ["bytedcli", "bytedcli_read", "bytedcliRead", "byted"],
            fallback: ReadCapabilityCheck(ok: false, detail: "未探测")
        )
        self.codex = decodeFirst(
            ["codex", "codex_runtime", "codexRuntime", "codex_app_server", "app_server", "llm"],
            fallback: ReadCapabilityCheck(ok: true, detail: "待命")
        )
    }
}

struct CardDetail: Codable, Sendable {
    let scenario: String?
    let draft: String?
    let chatId: String?
    let chatName: String?
    let displayTitle: String?
    let alertService: String?
    let worktreePath: String?
    let repoPath: String?
    let branch: String?
    let serviceId: String?
    let meegoUrl: String?
    let mergedHits: Int?
    let wouldInterrupt: Bool?
    let calibrationPending: Bool?
    let meetingId: String?
    let collapseReason: String?
    let lastOutcome: String?
    let lastLedgerId: String?

    enum CodingKeys: String, CodingKey {
        case scenario
        case draft
        case chatId = "chat_id"
        case chatName = "chat_name"
        case displayTitle = "display_title"
        case alertService = "alert_service"
        case worktreePath = "worktree_path"
        case repoPath = "repo_path"
        case branch
        case serviceId = "service_id"
        case meegoUrl = "meego_url"
        case mergedHits = "merged_hits"
        case wouldInterrupt = "would_interrupt"
        case calibrationPending = "calibration_pending"
        case meetingId = "meeting_id"
        case collapseReason = "collapse_reason"
        case lastOutcome = "last_outcome"
        case lastLedgerId = "last_ledger_id"
    }
}

struct Card: Codable, Sendable, Identifiable {
    let threadKey: String
    let jobId: String?
    let type: String
    let channel: String
    let lines: [String]
    let buttons: [CardButton]
    let links: [String: String]?
    let codexThread: String?
    let payloadSha: String?
    var state: String
    let feishuMsgId: String?
    let grantOffer: Bool?
    var detail: CardDetail?
    let updatedAt: Double?

    var id: String { threadKey }

    var typeIcon: String {
        switch type {
        case "ready": return "✅"
        case "choose": return "🔀"
        case "ask": return "❓"
        case "report": return "🧾"
        default: return "✅"
        }
    }

    func displayMeta(labels: [String: String] = [:]) -> String {
        if let title = detail?.displayTitle, !title.isEmpty { return title }
        if let chatName = detail?.chatName, !chatName.isEmpty { return "群聊 · \(chatName)" }
        if let cid = detail?.chatId, let resolved = labels[cid], !resolved.isEmpty {
            return "群聊 · \(resolved)"
        }
        if let svc = detail?.alertService, !svc.isEmpty { return "告警 · \(svc)" }
        if let svc = detail?.serviceId, !svc.isEmpty { return "仓库 · \(svc)" }
        if let sc = detail?.scenario {
            switch sc {
            case "s1_reply": return "飞书回复"
            case "s2_soc": return "告警诊断"
            case "s3_meego": return "缺陷修复"
            case "s4_meeting": return "会议助手"
            case "s5_spec": return "需求研发"
            case "s6_steward": return "E2E 管家"
            case "twin_chat": return "分身提议"
            case "clock": return "定时巡检"
            default: break
            }
        }
        if threadKey.hasPrefix("feishu:") || threadKey.hasPrefix("twin:reply:") { return "飞书回复" }
        if threadKey.hasPrefix("twin:send:") { return "飞书发送" }
        if threadKey.hasPrefix("twin:tier:") || threadKey.hasPrefix("twin:chat_tier:") { return "群关注设置" }
        if threadKey.hasPrefix("twin:bind_repo:") { return "仓库绑定" }
        if threadKey.hasPrefix("twin:suggest_mute:") { return "降噪建议" }
        if threadKey.hasPrefix("soc:") { return "告警诊断" }
        if threadKey.hasPrefix("meego:") { return "Meego 缺陷" }
        if threadKey.hasPrefix("spec:") { return "需求研发" }
        if threadKey.hasPrefix("steward:") { return "E2E 管家" }
        if threadKey.hasPrefix("routine:") { return "主动巡检" }
        if threadKey.hasPrefix("digest:") { return "每日摘要" }
        return "数字分身"
    }

    enum CodingKeys: String, CodingKey {
        case threadKey = "thread_key"
        case jobId = "job_id"
        case type
        case channel
        case lines
        case buttons
        case links
        case codexThread = "codex_thread"
        case payloadSha = "payload_sha"
        case state
        case feishuMsgId = "feishu_msg_id"
        case grantOffer = "grant_offer"
        case detail
        case updatedAt = "updated_at"
    }
}

// MARK: - Ghost Lark 2.0 Models (Tolerant Decoding)

struct WhisperEntry: Codable, Sendable, Identifiable {
    let entryId: Int?
    let meetingId: String
    let kind: String
    let icon: String
    let text: String
    let sourceQuote: String?
    let talkingPoints: [String]?
    let topic: String
    let confidence: Double
    let latencyMs: Double
    var bookmarked: Bool?
    let createdAt: Double
    let sessionKey: String?

    var id: String {
        if let entryId { return "\(meetingId)-\(entryId)" }
        return "\(meetingId)-\(Int64(createdAt))-\(topic)-\(text.prefix(12))"
    }

    var normalizedKind: String {
        kind.lowercased().trimmingCharacters(in: .whitespacesAndNewlines)
    }

    var resolvedSessionKey: String {
        if let sk = sessionKey, !sk.isEmpty { return sk }
        if meetingId.hasPrefix("meeting:") { return meetingId }
        return meetingId.isEmpty ? "chief" : "meeting:\(meetingId)"
    }

    enum CodingKeys: String, CodingKey {
        case entryId = "id"
        case meetingId = "meeting_id"
        case kind
        case advisorKind = "advisor_kind"
        case icon
        case text
        case sourceQuote = "source_quote"
        case talkingPoints = "talking_points"
        case topic
        case confidence
        case latencyMs = "latency_ms"
        case bookmarked
        case createdAt = "created_at"
        case sessionKey = "session_key"
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.entryId = try? c.decodeIfPresent(Int.self, forKey: .entryId)
        self.meetingId = (try? c.decodeIfPresent(String.self, forKey: .meetingId)) ?? ""
        let rawKind = (try? c.decodeIfPresent(String.self, forKey: .kind))
            ?? (try? c.decodeIfPresent(String.self, forKey: .advisorKind))
            ?? "fact_check"
        self.kind = rawKind
        self.icon = (try? c.decodeIfPresent(String.self, forKey: .icon)) ?? ""
        self.text = (try? c.decodeIfPresent(String.self, forKey: .text)) ?? ""
        self.sourceQuote = try? c.decodeIfPresent(String.self, forKey: .sourceQuote)
        self.talkingPoints = try? c.decodeIfPresent([String].self, forKey: .talkingPoints)
        self.topic = (try? c.decodeIfPresent(String.self, forKey: .topic)) ?? ""
        self.confidence = (try? c.decodeIfPresent(Double.self, forKey: .confidence)) ?? 1.0
        self.latencyMs = (try? c.decodeIfPresent(Double.self, forKey: .latencyMs)) ?? 0.0
        self.bookmarked = try? c.decodeIfPresent(Bool.self, forKey: .bookmarked)
        self.createdAt = (try? c.decodeIfPresent(Double.self, forKey: .createdAt)) ?? (Date().timeIntervalSince1970 * 1000)
        self.sessionKey = try? c.decodeIfPresent(String.self, forKey: .sessionKey)
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encodeIfPresent(entryId, forKey: .entryId)
        try c.encode(meetingId, forKey: .meetingId)
        try c.encode(kind, forKey: .kind)
        try c.encode(icon, forKey: .icon)
        try c.encode(text, forKey: .text)
        try c.encodeIfPresent(sourceQuote, forKey: .sourceQuote)
        try c.encodeIfPresent(talkingPoints, forKey: .talkingPoints)
        try c.encode(topic, forKey: .topic)
        try c.encode(confidence, forKey: .confidence)
        try c.encode(latencyMs, forKey: .latencyMs)
        try c.encodeIfPresent(bookmarked, forKey: .bookmarked)
        try c.encode(createdAt, forKey: .createdAt)
        try c.encodeIfPresent(sessionKey, forKey: .sessionKey)
    }
}

struct ActiveLaneStatus: Codable, Sendable, Equatable, Identifiable {
    let sessionKey: String
    let sessionTitle: String
    let turnId: String
    let stepLabel: String
    let effort: String?
    let startedAt: Double?
    let updatedAt: Double?

    var id: String { "\(sessionKey)::\(turnId)" }

    enum CodingKeys: String, CodingKey {
        case sessionKey = "session_key"
        case sessionTitle = "session_title"
        case turnId = "turn_id"
        case stepLabel = "step_label"
        case effort
        case startedAt = "started_at"
        case updatedAt = "updated_at"
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.sessionKey = (try? c.decodeIfPresent(String.self, forKey: .sessionKey)) ?? "chief"
        self.sessionTitle = (try? c.decodeIfPresent(String.self, forKey: .sessionTitle)) ?? self.sessionKey
        self.turnId = (try? c.decodeIfPresent(String.self, forKey: .turnId)) ?? UUID().uuidString
        self.stepLabel = (try? c.decodeIfPresent(String.self, forKey: .stepLabel)) ?? "正在处理…"
        self.effort = try? c.decodeIfPresent(String.self, forKey: .effort)
        self.startedAt = try? c.decodeIfPresent(Double.self, forKey: .startedAt)
        self.updatedAt = try? c.decodeIfPresent(Double.self, forKey: .updatedAt)
    }
}

struct SessionSummary: Decodable, Sendable, Identifiable {
    let sessionKey: String
    let kind: String
    let subkind: String?
    let title: String
    let subtitle: String?
    let avatarText: String?
    let pinnedRank: Int
    let attentionState: String
    let delegationMode: String
    let unreadCount: Int
    let openMatterCount: Int
    let countdownEndsAt: Double?
    let activeLane: ActiveLaneStatus?
    let lastMessagePreview: String
    let lastMessageSender: String?
    let lastActivityAt: Double
    let externalUrl: String?

    var id: String { sessionKey }

    var isLiveMeeting: Bool {
        kind == "meeting" && (subkind == "live" || subkind == "paused")
    }

    var isMeetingPaused: Bool {
        kind == "meeting" && subkind == "paused"
    }

    var meetingId: String {
        if sessionKey.hasPrefix("meeting:") {
            return String(sessionKey.dropFirst("meeting:".count))
        }
        return sessionKey
    }

    enum CodingKeys: String, CodingKey {
        case sessionKey = "session_key"
        case kind
        case subkind
        case title
        case subtitle
        case avatarText = "avatar_text"
        case pinnedRank = "pinned_rank"
        case attentionState = "attention_state"
        case delegationMode = "delegation_mode"
        case unreadCount = "unread_count"
        case openMatterCount = "open_matter_count"
        case countdownEndsAt = "countdown_ends_at"
        case activeLane = "active_lane"
        case lastMessagePreview = "last_message_preview"
        case lastMessageSender = "last_message_sender"
        case lastActivityAt = "last_activity_at"
        case externalUrl = "external_url"
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.sessionKey = (try? c.decodeIfPresent(String.self, forKey: .sessionKey)) ?? ""
        self.kind = (try? c.decodeIfPresent(String.self, forKey: .kind)) ?? "lark"
        self.subkind = try? c.decodeIfPresent(String.self, forKey: .subkind)
        self.title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? self.sessionKey
        self.subtitle = try? c.decodeIfPresent(String.self, forKey: .subtitle)
        self.avatarText = try? c.decodeIfPresent(String.self, forKey: .avatarText)
        self.pinnedRank = (try? c.decodeIfPresent(Int.self, forKey: .pinnedRank)) ?? 0
        self.attentionState = (try? c.decodeIfPresent(String.self, forKey: .attentionState)) ?? "watching"
        self.delegationMode = (try? c.decodeIfPresent(String.self, forKey: .delegationMode)) ?? "approve"
        self.unreadCount = (try? c.decodeIfPresent(Int.self, forKey: .unreadCount)) ?? 0
        self.openMatterCount = (try? c.decodeIfPresent(Int.self, forKey: .openMatterCount)) ?? 0
        self.countdownEndsAt = try? c.decodeIfPresent(Double.self, forKey: .countdownEndsAt)
        self.activeLane = try? c.decodeIfPresent(ActiveLaneStatus.self, forKey: .activeLane)
        self.lastMessagePreview = (try? c.decodeIfPresent(String.self, forKey: .lastMessagePreview)) ?? ""
        self.lastMessageSender = try? c.decodeIfPresent(String.self, forKey: .lastMessageSender)
        self.lastActivityAt = (try? c.decodeIfPresent(Double.self, forKey: .lastActivityAt)) ?? 0
        self.externalUrl = try? c.decodeIfPresent(String.self, forKey: .externalUrl)
    }
}

struct SessionMessage: Decodable, Sendable, Identifiable {
    let id: String
    let sessionKey: String
    let role: String
    let senderName: String?
    let content: String
    let createdAt: Double

    enum CodingKeys: String, CodingKey {
        case id
        case sessionKey = "session_key"
        case role
        case senderName = "sender_name"
        case content
        case createdAt = "created_at"
    }

    init(id: String, sessionKey: String, role: String, senderName: String?, content: String, createdAt: Double) {
        self.id = id
        self.sessionKey = sessionKey
        self.role = role
        self.senderName = senderName
        self.content = content
        self.createdAt = createdAt
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? UUID().uuidString
        self.sessionKey = (try? c.decodeIfPresent(String.self, forKey: .sessionKey)) ?? "chief"
        self.role = (try? c.decodeIfPresent(String.self, forKey: .role)) ?? "chief_twin"
        self.senderName = try? c.decodeIfPresent(String.self, forKey: .senderName)
        self.content = (try? c.decodeIfPresent(String.self, forKey: .content)) ?? ""
        self.createdAt = (try? c.decodeIfPresent(Double.self, forKey: .createdAt)) ?? (Date().timeIntervalSince1970 * 1000)
    }
}

struct MatterEvidence: Decodable, Sendable {
    let sourceType: String?
    let sourceSessionKey: String?
    let isRestrictedSource: Bool?
    let title: String?
    let snippet: String?
    let url: String?

    enum CodingKeys: String, CodingKey {
        case sourceType = "source_type"
        case sourceSessionKey = "source_session_key"
        case isRestrictedSource = "is_restricted_source"
        case title
        case snippet
        case url
    }
}

struct Matter: Decodable, Sendable, Identifiable {
    let id: String
    let originSessionKey: String
    let originTitle: String
    let senderId: String?
    let senderName: String?
    let routeSessionKey: String?
    let kind: String
    let category: String
    let priority: String
    var status: String
    let delegationTierApplied: String
    let redlineReasons: [String]
    var countdownEndsAt: Double?
    let title: String
    let judgment: String
    let confidence: Double
    let draftText: String
    let evidence: [MatterEvidence]
    let ledgerId: String?
    let canUndo: Bool
    let seenInOriginAt: Double?
    let updatedAt: Double
    let createdAt: Double

    /// Extracts raw Feishu `chat_id` when `originSessionKey` is `lark:<chat_id>`.
    var targetChatId: String? {
        guard originSessionKey.hasPrefix("lark:") else { return nil }
        let stripped = String(originSessionKey.dropFirst("lark:".count))
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return stripped.isEmpty ? nil : stripped
    }

    var isPendingApproval: Bool {
        status == "pending_approval"
    }

    var isIntercepted: Bool {
        status == "intercepted"
    }

    var isInvestigating: Bool {
        status == "investigating"
    }

    var isDelayedCountdown: Bool {
        status == "delayed_countdown"
    }

    var isNeedsYou: Bool {
        status == "pending_approval" || status == "intercepted" || status == "investigating"
    }

    /// Only allow approving once a draft/proposal is ready (never while still investigating).
    var canApprove: Bool {
        status == "pending_approval" || status == "intercepted"
    }

    var categoryLabel: String {
        switch category {
        case "fact": return "事实"
        case "schedule": return "日程"
        case "stance": return "表态"
        case "commitment": return "承诺"
        case "sensitive": return "敏感"
        default: return category.isEmpty ? "事项" : category
        }
    }

    enum CodingKeys: String, CodingKey {
        case id
        case originSessionKey = "origin_session_key"
        case originTitle = "origin_title"
        case senderId = "sender_id"
        case senderIdCamel = "senderId"
        case senderName = "sender_name"
        case senderNameCamel = "senderName"
        case routeSessionKey = "route_session_key"
        case routeSessionKeyCamel = "routeSessionKey"
        case kind
        case category
        case priority
        case status
        case delegationTierApplied = "delegation_tier_applied"
        case redlineReasons = "redline_reasons"
        case countdownEndsAt = "countdown_ends_at"
        case title
        case judgment
        case confidence
        case draftText = "draft_text"
        case evidence
        case ledgerId = "ledger_id"
        case canUndo = "can_undo"
        case seenInOriginAt = "seen_in_origin_at"
        case updatedAt = "updated_at"
        case createdAt = "created_at"
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? UUID().uuidString
        self.originSessionKey = (try? c.decodeIfPresent(String.self, forKey: .originSessionKey)) ?? "chief"
        self.originTitle = (try? c.decodeIfPresent(String.self, forKey: .originTitle)) ?? self.originSessionKey
        let rawSenderId = (try? c.decodeIfPresent(String.self, forKey: .senderId))
            ?? (try? c.decodeIfPresent(String.self, forKey: .senderIdCamel))
        self.senderId = rawSenderId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false ? rawSenderId : nil
        let rawSenderName = (try? c.decodeIfPresent(String.self, forKey: .senderName))
            ?? (try? c.decodeIfPresent(String.self, forKey: .senderNameCamel))
        self.senderName = rawSenderName?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false ? rawSenderName : nil
        let rawRouteKey = (try? c.decodeIfPresent(String.self, forKey: .routeSessionKey))
            ?? (try? c.decodeIfPresent(String.self, forKey: .routeSessionKeyCamel))
        self.routeSessionKey = rawRouteKey?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false ? rawRouteKey : nil
        self.kind = (try? c.decodeIfPresent(String.self, forKey: .kind)) ?? "reply"
        self.category = (try? c.decodeIfPresent(String.self, forKey: .category)) ?? "fact"
        self.priority = (try? c.decodeIfPresent(String.self, forKey: .priority)) ?? "briefing"
        self.status = (try? c.decodeIfPresent(String.self, forKey: .status)) ?? "pending_approval"
        self.delegationTierApplied = (try? c.decodeIfPresent(String.self, forKey: .delegationTierApplied)) ?? "approve"
        self.redlineReasons = (try? c.decodeIfPresent([String].self, forKey: .redlineReasons)) ?? []
        self.countdownEndsAt = try? c.decodeIfPresent(Double.self, forKey: .countdownEndsAt)
        self.title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? "待处理事项"
        self.judgment = (try? c.decodeIfPresent(String.self, forKey: .judgment)) ?? ""
        self.confidence = (try? c.decodeIfPresent(Double.self, forKey: .confidence)) ?? 0.0
        self.draftText = (try? c.decodeIfPresent(String.self, forKey: .draftText)) ?? ""
        self.evidence = (try? c.decodeIfPresent([MatterEvidence].self, forKey: .evidence)) ?? []
        self.ledgerId = try? c.decodeIfPresent(String.self, forKey: .ledgerId)
        self.canUndo = (try? c.decodeIfPresent(Bool.self, forKey: .canUndo)) ?? false
        self.seenInOriginAt = try? c.decodeIfPresent(Double.self, forKey: .seenInOriginAt)
        let nowMs = Date().timeIntervalSince1970 * 1000
        self.updatedAt = (try? c.decodeIfPresent(Double.self, forKey: .updatedAt)) ?? nowMs
        self.createdAt = (try? c.decodeIfPresent(Double.self, forKey: .createdAt)) ?? nowMs
    }
}

struct TraceEvent: Decodable, Sendable {
    let id: Int?
    let turnId: String
    let sessionKey: String
    let matterId: String?
    let seq: Int?
    let kind: String
    let title: String?
    let content: String?
    let toolName: String?
    let command: String?
    let exitCode: Int?
    let durationMs: Double?
    let confidence: Double?
    let createdAt: Double?

    enum CodingKeys: String, CodingKey {
        case id
        case turnId = "turn_id"
        case sessionKey = "session_key"
        case matterId = "matter_id"
        case seq
        case kind
        case title
        case content
        case toolName = "tool_name"
        case command
        case exitCode = "exit_code"
        case durationMs = "duration_ms"
        case confidence
        case createdAt = "created_at"
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = try? c.decodeIfPresent(Int.self, forKey: .id)
        self.turnId = (try? c.decodeIfPresent(String.self, forKey: .turnId)) ?? ""
        self.sessionKey = (try? c.decodeIfPresent(String.self, forKey: .sessionKey)) ?? "chief"
        self.matterId = try? c.decodeIfPresent(String.self, forKey: .matterId)
        self.seq = try? c.decodeIfPresent(Int.self, forKey: .seq)
        self.kind = (try? c.decodeIfPresent(String.self, forKey: .kind)) ?? ""
        self.title = try? c.decodeIfPresent(String.self, forKey: .title)
        self.content = try? c.decodeIfPresent(String.self, forKey: .content)
        self.toolName = try? c.decodeIfPresent(String.self, forKey: .toolName)
        self.command = try? c.decodeIfPresent(String.self, forKey: .command)
        self.exitCode = try? c.decodeIfPresent(Int.self, forKey: .exitCode)
        self.durationMs = try? c.decodeIfPresent(Double.self, forKey: .durationMs)
        self.confidence = try? c.decodeIfPresent(Double.self, forKey: .confidence)
        self.createdAt = try? c.decodeIfPresent(Double.self, forKey: .createdAt)
    }
}

struct GlobalPauseState: Decodable, Sendable, Equatable {
    let paused: Bool
    let until: Double?

    init(paused: Bool, until: Double? = nil) {
        self.paused = paused
        self.until = until
    }

    enum CodingKeys: String, CodingKey {
        case paused
        case until
        case pausedUntil = "paused_until"
        case pausedUntilCamel = "pausedUntil"
    }

    init(from decoder: Decoder) throws {
        if let single = try? decoder.singleValueContainer(), let flag = try? single.decode(Bool.self) {
            self.paused = flag
            self.until = nil
            return
        }
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.paused = (try? c.decodeIfPresent(Bool.self, forKey: .paused)) ?? false
        let untilKeys: [CodingKeys] = [.until, .pausedUntil, .pausedUntilCamel]
        var resolvedUntil: Double?
        for key in untilKeys {
            if let v = try? c.decodeIfPresent(Double.self, forKey: key) {
                resolvedUntil = v
                break
            }
        }
        self.until = resolvedUntil
    }
}

struct ActiveMeetingSnapshot: Decodable, Sendable, Equatable {
    let meetingId: String?
    let sessionKey: String?
    let inMeeting: Bool?
    let paused: Bool?

    private enum CodingKeys: String, CodingKey {
        case meetingId = "meeting_id"
        case meetingIdCamel = "meetingId"
        case id
        case sessionKey = "session_key"
        case sessionKeyCamel = "sessionKey"
        case inMeeting = "in_meeting"
        case inMeetingCamel = "inMeeting"
        case paused
        case meetingPaused = "meeting_paused"
    }

    var resolvedMeetingId: String? {
        if let mid = meetingId, !mid.isEmpty { return mid }
        if let sk = sessionKey, sk.hasPrefix("meeting:") {
            let stripped = String(sk.dropFirst("meeting:".count))
            return stripped.isEmpty ? nil : stripped
        }
        return nil
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.meetingId = (try? c.decodeIfPresent(String.self, forKey: .meetingId))
            ?? (try? c.decodeIfPresent(String.self, forKey: .meetingIdCamel))
            ?? (try? c.decodeIfPresent(String.self, forKey: .id))
        self.sessionKey = (try? c.decodeIfPresent(String.self, forKey: .sessionKey))
            ?? (try? c.decodeIfPresent(String.self, forKey: .sessionKeyCamel))
        self.inMeeting = (try? c.decodeIfPresent(Bool.self, forKey: .inMeeting))
            ?? (try? c.decodeIfPresent(Bool.self, forKey: .inMeetingCamel))
        self.paused = (try? c.decodeIfPresent(Bool.self, forKey: .paused))
            ?? (try? c.decodeIfPresent(Bool.self, forKey: .meetingPaused))
    }
}

struct BadgeCounts: Codable, Sendable, Equatable {
    let needsYou: Int
    let fyi: Int
    let interrupt: Int
    let delayedCount: Int
    let activeLanes: Int
    let inMeeting: Bool
    let meetingPaused: Bool
    let globalPaused: Bool
    let earAlert: Bool
    let activeMeetingId: String?

    // Explicit presence flags so legacy 4-field `counts` payloads NEVER clobber 2.0 fields!
    let hasNeedsYou: Bool
    let hasFyi: Bool
    let hasInterrupt: Bool
    let hasDelayedCount: Bool
    let hasActiveLanes: Bool
    let hasInMeeting: Bool
    let hasMeetingPaused: Bool
    let hasGlobalPaused: Bool
    let hasEarAlert: Bool
    let hasActiveMeetingId: Bool

    static let empty = BadgeCounts(
        needsYou: 0,
        fyi: 0,
        interrupt: 0,
        delayedCount: 0,
        activeLanes: 0,
        inMeeting: false,
        meetingPaused: false,
        globalPaused: false,
        earAlert: false,
        activeMeetingId: nil
    )

    enum CodingKeys: String, CodingKey {
        case needsYou = "needs_you"
        case fyi
        case interrupt
        case delayedCount = "delayed_count"
        case activeLanes = "active_lanes"
        case inMeeting = "in_meeting"
        case meetingPaused = "meeting_paused"
        case globalPaused = "global_paused"
        case earAlert = "ear_alert"
        case activeMeetingId = "active_meeting_id"
    }

    init(
        needsYou: Int,
        fyi: Int,
        interrupt: Int,
        delayedCount: Int = 0,
        activeLanes: Int = 0,
        inMeeting: Bool = false,
        meetingPaused: Bool = false,
        globalPaused: Bool = false,
        earAlert: Bool = false,
        activeMeetingId: String? = nil,
        hasNeedsYou: Bool = true,
        hasFyi: Bool = true,
        hasInterrupt: Bool = true,
        hasDelayedCount: Bool = false,
        hasActiveLanes: Bool = false,
        hasInMeeting: Bool = false,
        hasMeetingPaused: Bool = false,
        hasGlobalPaused: Bool = false,
        hasEarAlert: Bool = true,
        hasActiveMeetingId: Bool = false
    ) {
        self.needsYou = needsYou
        self.fyi = fyi
        self.interrupt = interrupt
        self.delayedCount = delayedCount
        self.activeLanes = activeLanes
        self.inMeeting = inMeeting
        self.meetingPaused = meetingPaused
        self.globalPaused = globalPaused
        self.earAlert = earAlert
        self.activeMeetingId = activeMeetingId
        self.hasNeedsYou = hasNeedsYou
        self.hasFyi = hasFyi
        self.hasInterrupt = hasInterrupt
        self.hasDelayedCount = hasDelayedCount
        self.hasActiveLanes = hasActiveLanes
        self.hasInMeeting = hasInMeeting
        self.hasMeetingPaused = hasMeetingPaused
        self.hasGlobalPaused = hasGlobalPaused
        self.hasEarAlert = hasEarAlert
        self.hasActiveMeetingId = hasActiveMeetingId
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let ny = try? c.decodeIfPresent(Int.self, forKey: .needsYou)
        let fyiVal = try? c.decodeIfPresent(Int.self, forKey: .fyi)
        let intVal = try? c.decodeIfPresent(Int.self, forKey: .interrupt)
        let dc = try? c.decodeIfPresent(Int.self, forKey: .delayedCount)
        let al = try? c.decodeIfPresent(Int.self, forKey: .activeLanes)
        let im = try? c.decodeIfPresent(Bool.self, forKey: .inMeeting)
        let mp = try? c.decodeIfPresent(Bool.self, forKey: .meetingPaused)
        let gp = try? c.decodeIfPresent(Bool.self, forKey: .globalPaused)
        let ea = try? c.decodeIfPresent(Bool.self, forKey: .earAlert)
        let hasMidKey = c.contains(.activeMeetingId)
        let mid = try? c.decodeIfPresent(String.self, forKey: .activeMeetingId)

        self.needsYou = ny ?? 0
        self.fyi = fyiVal ?? 0
        self.interrupt = intVal ?? 0
        self.delayedCount = dc ?? 0
        self.activeLanes = al ?? 0
        self.inMeeting = im ?? false
        self.meetingPaused = mp ?? false
        self.globalPaused = gp ?? false
        self.earAlert = ea ?? false
        self.activeMeetingId = mid

        self.hasNeedsYou = ny != nil
        self.hasFyi = fyiVal != nil
        self.hasInterrupt = intVal != nil
        self.hasDelayedCount = dc != nil
        self.hasActiveLanes = al != nil
        self.hasInMeeting = im != nil
        self.hasMeetingPaused = mp != nil
        self.hasGlobalPaused = gp != nil
        self.hasEarAlert = ea != nil
        self.hasActiveMeetingId = hasMidKey
    }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(needsYou, forKey: .needsYou)
        try c.encode(fyi, forKey: .fyi)
        try c.encode(interrupt, forKey: .interrupt)
        try c.encode(delayedCount, forKey: .delayedCount)
        try c.encode(activeLanes, forKey: .activeLanes)
        try c.encode(inMeeting, forKey: .inMeeting)
        try c.encode(meetingPaused, forKey: .meetingPaused)
        try c.encode(globalPaused, forKey: .globalPaused)
        try c.encode(earAlert, forKey: .earAlert)
        try c.encodeIfPresent(activeMeetingId, forKey: .activeMeetingId)
    }

    var hasAnyField: Bool {
        hasNeedsYou || hasFyi || hasInterrupt || hasDelayedCount || hasActiveLanes
            || hasInMeeting || hasMeetingPaused || hasGlobalPaused || hasEarAlert || hasActiveMeetingId
    }

    /// Merges two badge payloads where `self` takes priority for any field explicitly present in `self`,
    /// falling back to `fallback` for omitted fields (prevents legacy 4-field `counts` from clobbering 2.0 state).
    func merging(fallback: BadgeCounts) -> BadgeCounts {
        BadgeCounts(
            needsYou: hasNeedsYou ? needsYou : fallback.needsYou,
            fyi: hasFyi ? fyi : fallback.fyi,
            interrupt: hasInterrupt ? interrupt : fallback.interrupt,
            delayedCount: hasDelayedCount ? delayedCount : fallback.delayedCount,
            activeLanes: hasActiveLanes ? activeLanes : fallback.activeLanes,
            inMeeting: hasInMeeting ? inMeeting : fallback.inMeeting,
            meetingPaused: hasMeetingPaused ? meetingPaused : fallback.meetingPaused,
            globalPaused: hasGlobalPaused ? globalPaused : fallback.globalPaused,
            earAlert: hasEarAlert ? earAlert : fallback.earAlert,
            activeMeetingId: hasActiveMeetingId ? activeMeetingId : fallback.activeMeetingId,
            hasNeedsYou: hasNeedsYou || fallback.hasNeedsYou,
            hasFyi: hasFyi || fallback.hasFyi,
            hasInterrupt: hasInterrupt || fallback.hasInterrupt,
            hasDelayedCount: hasDelayedCount || fallback.hasDelayedCount,
            hasActiveLanes: hasActiveLanes || fallback.hasActiveLanes,
            hasInMeeting: hasInMeeting || fallback.hasInMeeting,
            hasMeetingPaused: hasMeetingPaused || fallback.hasMeetingPaused,
            hasGlobalPaused: hasGlobalPaused || fallback.hasGlobalPaused,
            hasEarAlert: hasEarAlert || fallback.hasEarAlert,
            hasActiveMeetingId: hasActiveMeetingId || fallback.hasActiveMeetingId
        )
    }
}

// MARK: - SuperAgent 3.0 Models (Identity, Live Watchers, Connectors, Autonomy, Knowledge, A2UI)

enum JSONValue: Codable, Sendable, Equatable {
    case string(String)
    case number(Double)
    case bool(Bool)
    case array([JSONValue])
    case object([String: JSONValue])
    case null

    init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        if container.decodeNil() {
            self = .null
        } else if let b = try? container.decode(Bool.self) {
            self = .bool(b)
        } else if let n = try? container.decode(Double.self) {
            self = .number(n)
        } else if let s = try? container.decode(String.self) {
            self = .string(s)
        } else if let arr = try? container.decode([JSONValue].self) {
            self = .array(arr)
        } else if let obj = try? container.decode([String: JSONValue].self) {
            self = .object(obj)
        } else {
            self = .null
        }
    }

    func encode(to encoder: Encoder) throws {
        var container = encoder.singleValueContainer()
        switch self {
        case .string(let s): try container.encode(s)
        case .number(let n): try container.encode(n)
        case .bool(let b): try container.encode(b)
        case .array(let arr): try container.encode(arr)
        case .object(let obj): try container.encode(obj)
        case .null: try container.encodeNil()
        }
    }
}

struct IdentityInfo: Decodable, Sendable, Equatable {
    let userName: String?
    let openId: String?
    let avatarUrl: String?
    let email: String?
    let department: String?

    var displayName: String {
        let trimmed = (userName ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? "我" : trimmed
    }

    var initial: String {
        let name = displayName
        if let first = name.first {
            return String(first).uppercased()
        }
        return "我"
    }

    private enum CodingKeys: String, CodingKey {
        case userName
        case userNameSnake = "user_name"
        case name
        case displayName
        case displayNameSnake = "display_name"
        case openId
        case openIdSnake = "open_id"
        case avatarUrl
        case avatarUrlSnake = "avatar_url"
        case avatar
        case email
        case department
    }

    init(
        userName: String? = nil,
        openId: String? = nil,
        avatarUrl: String? = nil,
        email: String? = nil,
        department: String? = nil
    ) {
        self.userName = userName
        self.openId = openId
        self.avatarUrl = avatarUrl
        self.email = email
        self.department = department
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let candidateNames: [CodingKeys] = [.userName, .userNameSnake, .displayName, .displayNameSnake, .name]
        var resolvedName: String?
        for key in candidateNames {
            if let v = try? c.decodeIfPresent(String.self, forKey: key), !v.isEmpty {
                resolvedName = v
                break
            }
        }
        self.userName = resolvedName
        self.openId = (try? c.decodeIfPresent(String.self, forKey: .openId))
            ?? (try? c.decodeIfPresent(String.self, forKey: .openIdSnake))
        let candidateAvatars: [CodingKeys] = [.avatarUrl, .avatarUrlSnake, .avatar]
        var resolvedAvatar: String?
        for key in candidateAvatars {
            if let v = try? c.decodeIfPresent(String.self, forKey: key), !v.isEmpty {
                resolvedAvatar = v
                break
            }
        }
        self.avatarUrl = resolvedAvatar
        self.email = try? c.decodeIfPresent(String.self, forKey: .email)
        self.department = try? c.decodeIfPresent(String.self, forKey: .department)
    }
}

struct LiveWatcher: Decodable, Sendable, Equatable, Identifiable {
    let id: String
    let title: String
    let origin: String
    let sourceKind: String
    let targetChatId: String?
    let targetSenderId: String?
    let targetSenderName: String?
    let matchKeywords: [String]
    let conditionDesc: String
    let onMatchAction: String
    let actionPrompt: String?
    let routeSessionKey: String
    var status: String
    let deadlineAt: Double?
    let triggeredAt: Double?
    let triggerSummary: String?
    let createdAt: Double
    let updatedAt: Double

    var isActive: Bool {
        status == "active"
    }

    var sourceBadge: String {
        switch sourceKind.lowercased() {
        case "feishu", "lark": return "飞书"
        case "meego": return "Meego"
        case "codebase": return "Codebase"
        case "bits": return "BITS"
        default: return "全域"
        }
    }

    var originLabel: String {
        switch origin {
        case "user_explicit": return "口头交办"
        case "auto_sniffed": return "自动嗅探"
        case "agent_followup": return "分身跟进"
        default: return "盯盘"
        }
    }

    var actionLabel: String {
        switch onMatchAction {
        case "notify": return "命中即提醒"
        case "propose_reply": return "起草回复"
        case "auto_reply": return "自动回复"
        case "run_prompt": return "执行指令"
        default: return onMatchAction.isEmpty ? "提醒" : onMatchAction
        }
    }

    private enum CodingKeys: String, CodingKey {
        case id
        case title
        case origin
        case sourceKind = "source_kind"
        case sourceKindCamel = "sourceKind"
        case targetChatId = "target_chat_id"
        case targetChatIdCamel = "targetChatId"
        case targetSenderId = "target_sender_id"
        case targetSenderIdCamel = "targetSenderId"
        case targetSenderName = "target_sender_name"
        case targetSenderNameCamel = "targetSenderName"
        case matchKeywords = "match_keywords"
        case matchKeywordsCamel = "matchKeywords"
        case conditionDesc = "condition_desc"
        case conditionDescCamel = "conditionDesc"
        case onMatchAction = "on_match_action"
        case onMatchActionCamel = "onMatchAction"
        case actionPrompt = "action_prompt"
        case actionPromptCamel = "actionPrompt"
        case routeSessionKey = "route_session_key"
        case routeSessionKeyCamel = "routeSessionKey"
        case status
        case deadlineAt = "deadline_at"
        case deadlineAtCamel = "deadlineAt"
        case triggeredAt = "triggered_at"
        case triggeredAtCamel = "triggeredAt"
        case triggerSummary = "trigger_summary"
        case triggerSummaryCamel = "triggerSummary"
        case createdAt = "created_at"
        case createdAtCamel = "createdAt"
        case updatedAt = "updated_at"
        case updatedAtCamel = "updatedAt"
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? UUID().uuidString
        self.title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? "动态盯盘"
        self.origin = (try? c.decodeIfPresent(String.self, forKey: .origin)) ?? "user_explicit"
        self.sourceKind = (try? c.decodeIfPresent(String.self, forKey: .sourceKind))
            ?? (try? c.decodeIfPresent(String.self, forKey: .sourceKindCamel))
            ?? "feishu"
        self.targetChatId = (try? c.decodeIfPresent(String.self, forKey: .targetChatId))
            ?? (try? c.decodeIfPresent(String.self, forKey: .targetChatIdCamel))
        self.targetSenderId = (try? c.decodeIfPresent(String.self, forKey: .targetSenderId))
            ?? (try? c.decodeIfPresent(String.self, forKey: .targetSenderIdCamel))
        self.targetSenderName = (try? c.decodeIfPresent(String.self, forKey: .targetSenderName))
            ?? (try? c.decodeIfPresent(String.self, forKey: .targetSenderNameCamel))
        self.matchKeywords = (try? c.decodeIfPresent([String].self, forKey: .matchKeywords))
            ?? (try? c.decodeIfPresent([String].self, forKey: .matchKeywordsCamel))
            ?? []
        self.conditionDesc = (try? c.decodeIfPresent(String.self, forKey: .conditionDesc))
            ?? (try? c.decodeIfPresent(String.self, forKey: .conditionDescCamel))
            ?? ""
        self.onMatchAction = (try? c.decodeIfPresent(String.self, forKey: .onMatchAction))
            ?? (try? c.decodeIfPresent(String.self, forKey: .onMatchActionCamel))
            ?? "notify"
        self.actionPrompt = (try? c.decodeIfPresent(String.self, forKey: .actionPrompt))
            ?? (try? c.decodeIfPresent(String.self, forKey: .actionPromptCamel))
        self.routeSessionKey = (try? c.decodeIfPresent(String.self, forKey: .routeSessionKey))
            ?? (try? c.decodeIfPresent(String.self, forKey: .routeSessionKeyCamel))
            ?? "chief"
        self.status = (try? c.decodeIfPresent(String.self, forKey: .status)) ?? "active"
        self.deadlineAt = (try? c.decodeIfPresent(Double.self, forKey: .deadlineAt))
            ?? (try? c.decodeIfPresent(Double.self, forKey: .deadlineAtCamel))
        self.triggeredAt = (try? c.decodeIfPresent(Double.self, forKey: .triggeredAt))
            ?? (try? c.decodeIfPresent(Double.self, forKey: .triggeredAtCamel))
        self.triggerSummary = (try? c.decodeIfPresent(String.self, forKey: .triggerSummary))
            ?? (try? c.decodeIfPresent(String.self, forKey: .triggerSummaryCamel))
        let nowMs = Date().timeIntervalSince1970 * 1000
        self.createdAt = (try? c.decodeIfPresent(Double.self, forKey: .createdAt))
            ?? (try? c.decodeIfPresent(Double.self, forKey: .createdAtCamel))
            ?? nowMs
        self.updatedAt = (try? c.decodeIfPresent(Double.self, forKey: .updatedAt))
            ?? (try? c.decodeIfPresent(Double.self, forKey: .updatedAtCamel))
            ?? nowMs
    }
}

struct PlatformConnector: Decodable, Sendable, Equatable, Identifiable {
    let id: String
    let kind: String
    let name: String
    let enabled: Bool
    let status: String?
    let cursorValue: String?
    let baseIntervalS: Double?
    let currentIntervalS: Double?
    let lastPolledAt: Double?
    let lastHitAt: Double?
    let lastError: String?

    var displayName: String {
        if !name.isEmpty { return name }
        switch kind {
        case "feishu_im": return "飞书 IM"
        case "meego_mine": return "Meego"
        case "codebase_mrs": return "Codebase"
        case "bits_mrs": return "BITS"
        case "lark_oncall": return "Oncall"
        case "custom_cli": return "自定义 CLI"
        default: return kind.isEmpty ? id : kind
        }
    }

    private enum CodingKeys: String, CodingKey {
        case id
        case kind
        case name
        case title
        case label
        case enabled
        case status
        case cursorValue = "cursor_value"
        case cursorValueCamel = "cursorValue"
        case baseIntervalS = "base_interval_s"
        case baseIntervalSCamel = "baseIntervalS"
        case currentIntervalS = "current_interval_s"
        case currentIntervalSCamel = "currentIntervalS"
        case lastPolledAt = "last_polled_at"
        case lastPolledAtCamel = "lastPolledAt"
        case lastHitAt = "last_hit_at"
        case lastHitAtCamel = "lastHitAt"
        case lastError = "last_error"
        case lastErrorCamel = "lastError"
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let decodedKind = (try? c.decodeIfPresent(String.self, forKey: .kind)) ?? ""
        self.id = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? (decodedKind.isEmpty ? UUID().uuidString : decodedKind)
        self.kind = decodedKind.isEmpty ? self.id : decodedKind
        self.name = (try? c.decodeIfPresent(String.self, forKey: .name))
            ?? (try? c.decodeIfPresent(String.self, forKey: .title))
            ?? (try? c.decodeIfPresent(String.self, forKey: .label))
            ?? ""
        if let boolEnabled = try? c.decodeIfPresent(Bool.self, forKey: .enabled) {
            self.enabled = boolEnabled
        } else if let intEnabled = try? c.decodeIfPresent(Int.self, forKey: .enabled) {
            self.enabled = intEnabled != 0
        } else {
            self.enabled = true
        }
        self.status = try? c.decodeIfPresent(String.self, forKey: .status)
        self.cursorValue = (try? c.decodeIfPresent(String.self, forKey: .cursorValue))
            ?? (try? c.decodeIfPresent(String.self, forKey: .cursorValueCamel))
        self.baseIntervalS = (try? c.decodeIfPresent(Double.self, forKey: .baseIntervalS))
            ?? (try? c.decodeIfPresent(Double.self, forKey: .baseIntervalSCamel))
        self.currentIntervalS = (try? c.decodeIfPresent(Double.self, forKey: .currentIntervalS))
            ?? (try? c.decodeIfPresent(Double.self, forKey: .currentIntervalSCamel))
        self.lastPolledAt = (try? c.decodeIfPresent(Double.self, forKey: .lastPolledAt))
            ?? (try? c.decodeIfPresent(Double.self, forKey: .lastPolledAtCamel))
        self.lastHitAt = (try? c.decodeIfPresent(Double.self, forKey: .lastHitAt))
            ?? (try? c.decodeIfPresent(Double.self, forKey: .lastHitAtCamel))
        self.lastError = (try? c.decodeIfPresent(String.self, forKey: .lastError))
            ?? (try? c.decodeIfPresent(String.self, forKey: .lastErrorCamel))
    }
}

struct AutonomyRule: Decodable, Sendable, Equatable, Identifiable {
    let id: String
    let direction: String
    let scopeHint: String
    let enabled: Bool
    let createdAt: Double?
    let updatedAt: Double?

    private enum CodingKeys: String, CodingKey {
        case id
        case direction
        case mode
        case action
        case scopeHint = "scope_hint"
        case scopeHintCamel = "scopeHint"
        case label
        case summary
        case rule
        case enabled
        case createdAt = "created_at"
        case createdAtCamel = "createdAt"
        case updatedAt = "updated_at"
        case updatedAtCamel = "updatedAt"
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.id = (try? c.decodeIfPresent(String.self, forKey: .id)) ?? UUID().uuidString
        let dirKeys: [CodingKeys] = [.direction, .mode, .action]
        var resolvedDir: String?
        for key in dirKeys {
            if let v = try? c.decodeIfPresent(String.self, forKey: key), !v.isEmpty {
                resolvedDir = v
                break
            }
        }
        self.direction = resolvedDir ?? "ask_first"
        let scopeKeys: [CodingKeys] = [.scopeHint, .scopeHintCamel, .label, .summary, .rule]
        var resolvedScope: String?
        for key in scopeKeys {
            if let v = try? c.decodeIfPresent(String.self, forKey: key), !v.isEmpty {
                resolvedScope = v
                break
            }
        }
        self.scopeHint = resolvedScope ?? ""
        if let b = try? c.decodeIfPresent(Bool.self, forKey: .enabled) {
            self.enabled = b
        } else if let n = try? c.decodeIfPresent(Int.self, forKey: .enabled) {
            self.enabled = n != 0
        } else {
            self.enabled = true
        }
        self.createdAt = (try? c.decodeIfPresent(Double.self, forKey: .createdAt))
            ?? (try? c.decodeIfPresent(Double.self, forKey: .createdAtCamel))
        self.updatedAt = (try? c.decodeIfPresent(Double.self, forKey: .updatedAt))
            ?? (try? c.decodeIfPresent(Double.self, forKey: .updatedAtCamel))
    }
}

struct AutonomyState: Decodable, Sendable, Equatable {
    let paused: Bool
    let until: Double?
    let rules: [AutonomyRule]
    let markdown: String
    let hasPaused: Bool
    let hasRules: Bool
    let hasMarkdown: Bool

    static let empty = AutonomyState(paused: false, until: nil, rules: [], markdown: "")

    init(
        paused: Bool,
        until: Double? = nil,
        rules: [AutonomyRule] = [],
        markdown: String = "",
        hasPaused: Bool = true,
        hasRules: Bool = false,
        hasMarkdown: Bool = false
    ) {
        self.paused = paused
        self.until = until
        self.rules = rules
        self.markdown = markdown
        self.hasPaused = hasPaused
        self.hasRules = hasRules
        self.hasMarkdown = hasMarkdown
    }

    private enum CodingKeys: String, CodingKey {
        case paused
        case until
        case pausedUntil = "paused_until"
        case pausedUntilCamel = "pausedUntil"
        case rules
        case markdown
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let decodedPaused = try? c.decodeIfPresent(Bool.self, forKey: .paused)
        let decodedRules = try? c.decodeIfPresent([AutonomyRule].self, forKey: .rules)
        let decodedMd = try? c.decodeIfPresent(String.self, forKey: .markdown)
        self.paused = decodedPaused ?? false
        let untilKeys: [CodingKeys] = [.until, .pausedUntil, .pausedUntilCamel]
        var resolvedUntil: Double?
        for key in untilKeys {
            if let v = try? c.decodeIfPresent(Double.self, forKey: key) {
                resolvedUntil = v
                break
            }
        }
        self.until = resolvedUntil
        self.rules = decodedRules ?? []
        self.markdown = decodedMd ?? ""
        self.hasPaused = decodedPaused != nil
        self.hasRules = decodedRules != nil
        self.hasMarkdown = decodedMd != nil
    }

    func merging(fallback: AutonomyState) -> AutonomyState {
        AutonomyState(
            paused: hasPaused ? paused : fallback.paused,
            until: hasPaused ? until : fallback.until,
            rules: hasRules ? rules : fallback.rules,
            markdown: hasMarkdown ? markdown : fallback.markdown,
            hasPaused: hasPaused || fallback.hasPaused,
            hasRules: hasRules || fallback.hasRules,
            hasMarkdown: hasMarkdown || fallback.hasMarkdown
        )
    }
}

struct KnowledgeSourceSummary: Decodable, Sendable, Equatable, Identifiable {
    let id: String
    let title: String
    let sourceType: String
    let nodeCount: Int
    let url: String?
    let updatedAt: Double?

    private enum CodingKeys: String, CodingKey {
        case id
        case sourceId = "source_id"
        case sourceIdCamel = "sourceId"
        case title
        case sourceKind = "source_kind"
        case sourceKindCamel = "sourceKind"
        case sourceType = "source_type"
        case sourceTypeCamel = "sourceType"
        case kind
        case nodeCount = "node_count"
        case nodeCountCamel = "nodeCount"
        case originUrl = "origin_url"
        case originUrlCamel = "originUrl"
        case url
        case updatedAt = "updated_at"
        case updatedAtCamel = "updatedAt"
        case createdAt = "created_at"
        case createdAtCamel = "createdAt"
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let idKeys: [CodingKeys] = [.id, .sourceId, .sourceIdCamel]
        var resolvedId: String?
        for key in idKeys {
            if let v = try? c.decodeIfPresent(String.self, forKey: key), !v.isEmpty {
                resolvedId = v
                break
            }
        }
        self.id = resolvedId ?? UUID().uuidString
        self.title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? "未命名知识源"
        let typeKeys: [CodingKeys] = [.sourceKind, .sourceKindCamel, .sourceType, .sourceTypeCamel, .kind]
        var resolvedType: String?
        for key in typeKeys {
            if let v = try? c.decodeIfPresent(String.self, forKey: key), !v.isEmpty {
                resolvedType = v
                break
            }
        }
        self.sourceType = resolvedType ?? "raw_snippet"
        let countA = try? c.decodeIfPresent(Int.self, forKey: .nodeCount)
        let countB = try? c.decodeIfPresent(Int.self, forKey: .nodeCountCamel)
        self.nodeCount = countA ?? countB ?? 0
        let urlKeys: [CodingKeys] = [.originUrl, .originUrlCamel, .url]
        var resolvedUrl: String?
        for key in urlKeys {
            if let v = try? c.decodeIfPresent(String.self, forKey: key), !v.isEmpty {
                resolvedUrl = v
                break
            }
        }
        self.url = resolvedUrl
        let tsKeys: [CodingKeys] = [.updatedAt, .updatedAtCamel, .createdAt, .createdAtCamel]
        var resolvedTs: Double?
        for key in tsKeys {
            if let v = try? c.decodeIfPresent(Double.self, forKey: key) {
                resolvedTs = v
                break
            }
        }
        self.updatedAt = resolvedTs
    }
}

struct KnowledgeSummary: Decodable, Sendable, Equatable {
    let sourceCount: Int
    let nodeCount: Int
    let recentSources: [KnowledgeSourceSummary]

    static let empty = KnowledgeSummary(sourceCount: 0, nodeCount: 0, recentSources: [])

    init(sourceCount: Int, nodeCount: Int, recentSources: [KnowledgeSourceSummary] = []) {
        self.sourceCount = sourceCount
        self.nodeCount = nodeCount
        self.recentSources = recentSources
    }

    private enum CodingKeys: String, CodingKey {
        case sourceCount
        case sourceCountSnake = "source_count"
        case nodeCount
        case nodeCountSnake = "node_count"
        case recentSources
        case recentSourcesSnake = "recent_sources"
        case sources
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        let recent = (try? c.decodeIfPresent([KnowledgeSourceSummary].self, forKey: .recentSources))
            ?? (try? c.decodeIfPresent([KnowledgeSourceSummary].self, forKey: .recentSourcesSnake))
            ?? (try? c.decodeIfPresent([KnowledgeSourceSummary].self, forKey: .sources))
            ?? []
        self.recentSources = recent
        self.sourceCount = (try? c.decodeIfPresent(Int.self, forKey: .sourceCount))
            ?? (try? c.decodeIfPresent(Int.self, forKey: .sourceCountSnake))
            ?? recent.count
        self.nodeCount = (try? c.decodeIfPresent(Int.self, forKey: .nodeCount))
            ?? (try? c.decodeIfPresent(Int.self, forKey: .nodeCountSnake))
            ?? recent.reduce(0) { $0 + $1.nodeCount }
    }
}

struct A2UIActionResponse: Decodable, Sendable {
    let ok: Bool
    let message: String?
    let summary: String?
    let matter: Matter?
    let watcher: LiveWatcher?
    let autonomy: AutonomyState?
    let ledger: LedgerRecord?
    let error: String?

    init(
        ok: Bool,
        message: String? = nil,
        summary: String? = nil,
        matter: Matter? = nil,
        watcher: LiveWatcher? = nil,
        autonomy: AutonomyState? = nil,
        ledger: LedgerRecord? = nil,
        error: String? = nil
    ) {
        self.ok = ok
        self.message = message
        self.summary = summary
        self.matter = matter
        self.watcher = watcher
        self.autonomy = autonomy
        self.ledger = ledger
        self.error = error
    }

    private enum CodingKeys: String, CodingKey {
        case ok
        case message
        case summary
        case detail
        case matter
        case watcher
        case liveWatcher
        case liveWatcherSnake = "live_watcher"
        case autonomy
        case ledger
        case error
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = (try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? false
        self.message = (try? c.decodeIfPresent(String.self, forKey: .message))
            ?? (try? c.decodeIfPresent(String.self, forKey: .detail))
        self.summary = try? c.decodeIfPresent(String.self, forKey: .summary)
        self.matter = try? c.decodeIfPresent(Matter.self, forKey: .matter)
        self.watcher = (try? c.decodeIfPresent(LiveWatcher.self, forKey: .watcher))
            ?? (try? c.decodeIfPresent(LiveWatcher.self, forKey: .liveWatcher))
            ?? (try? c.decodeIfPresent(LiveWatcher.self, forKey: .liveWatcherSnake))
        self.autonomy = try? c.decodeIfPresent(AutonomyState.self, forKey: .autonomy)
        self.ledger = try? c.decodeIfPresent(LedgerRecord.self, forKey: .ledger)
        self.error = try? c.decodeIfPresent(String.self, forKey: .error)
    }
}

struct KnowledgeIngestResponse: Decodable, Sendable {
    let ok: Bool
    let sourceId: String?
    let title: String?
    let nodeCount: Int?
    let summary: String?
    let knowledgeSummary: KnowledgeSummary?
    let error: String?

    init(
        ok: Bool,
        sourceId: String? = nil,
        title: String? = nil,
        nodeCount: Int? = nil,
        summary: String? = nil,
        knowledgeSummary: KnowledgeSummary? = nil,
        error: String? = nil
    ) {
        self.ok = ok
        self.sourceId = sourceId
        self.title = title
        self.nodeCount = nodeCount
        self.summary = summary
        self.knowledgeSummary = knowledgeSummary
        self.error = error
    }

    private enum CodingKeys: String, CodingKey {
        case ok
        case sourceId
        case sourceIdSnake = "source_id"
        case source
        case title
        case nodeCount
        case nodeCountSnake = "node_count"
        case summary
        case knowledgeSummary
        case knowledgeSummarySnake = "knowledge_summary"
        case error
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = (try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? false
        let nestedSource = try? c.decodeIfPresent(KnowledgeSourceSummary.self, forKey: .source)
        self.sourceId = (try? c.decodeIfPresent(String.self, forKey: .sourceId))
            ?? (try? c.decodeIfPresent(String.self, forKey: .sourceIdSnake))
            ?? nestedSource?.id
        self.title = (try? c.decodeIfPresent(String.self, forKey: .title)) ?? nestedSource?.title
        self.nodeCount = (try? c.decodeIfPresent(Int.self, forKey: .nodeCount))
            ?? (try? c.decodeIfPresent(Int.self, forKey: .nodeCountSnake))
            ?? nestedSource?.nodeCount
        self.summary = try? c.decodeIfPresent(String.self, forKey: .summary)
        self.knowledgeSummary = (try? c.decodeIfPresent(KnowledgeSummary.self, forKey: .knowledgeSummary))
            ?? (try? c.decodeIfPresent(KnowledgeSummary.self, forKey: .knowledgeSummarySnake))
        self.error = try? c.decodeIfPresent(String.self, forKey: .error)
    }
}

struct BootstrapStateResponse: Decodable, Sendable {
    let identity: IdentityInfo?
    let capabilities: FourCapabilities?
    let globalPause: GlobalPauseState?
    let autonomy: AutonomyState?
    let liveWatchers: [LiveWatcher]
    let connectors: [PlatformConnector]
    let knowledgeSummary: KnowledgeSummary?
    let activeLanes: [ActiveLaneStatus]
    let sessions: [SessionSummary]
    let openMatters: [Matter]
    let recentHandledMatters: [Matter]
    let labels: [String: String]
    let badge: BadgeCounts?
    let activeMeeting: ActiveMeetingSnapshot?
    let activeMeetingId: String?
    let inMeeting: Bool?
    let meetingPaused: Bool?
    let delivery: DeliverySettings?
    let meeting: MeetingSettings?

    private enum CodingKeys: String, CodingKey {
        case identity
        case capabilities
        case globalPause
        case globalPauseSnake = "global_pause"
        case autonomy
        case liveWatchers
        case liveWatchersSnake = "live_watchers"
        case watchers
        case connectors
        case platformConnectors
        case platformConnectorsSnake = "platform_connectors"
        case knowledgeSummary
        case knowledgeSummarySnake = "knowledge_summary"
        case knowledge
        case activeLanes
        case activeLanesSnake = "active_lanes"
        case sessions
        case openMatters
        case openMattersSnake = "open_matters"
        case matters
        case recentHandledMatters
        case recentHandledMattersSnake = "recent_handled_matters"
        case labels
        case badge
        case activeMeeting
        case activeMeetingSnake = "active_meeting"
        case activeMeetingId
        case activeMeetingIdSnake = "active_meeting_id"
        case inMeeting
        case inMeetingSnake = "in_meeting"
        case meetingPaused
        case meetingPausedSnake = "meeting_paused"
        case delivery
        case meeting
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.identity = try? c.decodeIfPresent(IdentityInfo.self, forKey: .identity)
        self.capabilities = try? c.decodeIfPresent(FourCapabilities.self, forKey: .capabilities)
        let decodedAutonomy = try? c.decodeIfPresent(AutonomyState.self, forKey: .autonomy)
        self.autonomy = decodedAutonomy
        self.globalPause = (try? c.decodeIfPresent(GlobalPauseState.self, forKey: .globalPause))
            ?? (try? c.decodeIfPresent(GlobalPauseState.self, forKey: .globalPauseSnake))
            ?? decodedAutonomy.map { GlobalPauseState(paused: $0.paused, until: $0.until) }
        self.liveWatchers = (try? c.decodeIfPresent([LiveWatcher].self, forKey: .liveWatchers))
            ?? (try? c.decodeIfPresent([LiveWatcher].self, forKey: .liveWatchersSnake))
            ?? (try? c.decodeIfPresent([LiveWatcher].self, forKey: .watchers))
            ?? []
        self.connectors = (try? c.decodeIfPresent([PlatformConnector].self, forKey: .connectors))
            ?? (try? c.decodeIfPresent([PlatformConnector].self, forKey: .platformConnectors))
            ?? (try? c.decodeIfPresent([PlatformConnector].self, forKey: .platformConnectorsSnake))
            ?? []
        self.knowledgeSummary = (try? c.decodeIfPresent(KnowledgeSummary.self, forKey: .knowledgeSummary))
            ?? (try? c.decodeIfPresent(KnowledgeSummary.self, forKey: .knowledgeSummarySnake))
            ?? (try? c.decodeIfPresent(KnowledgeSummary.self, forKey: .knowledge))
        self.activeLanes = (try? c.decodeIfPresent([ActiveLaneStatus].self, forKey: .activeLanes))
            ?? (try? c.decodeIfPresent([ActiveLaneStatus].self, forKey: .activeLanesSnake))
            ?? []
        self.sessions = (try? c.decodeIfPresent([SessionSummary].self, forKey: .sessions)) ?? []
        self.openMatters = (try? c.decodeIfPresent([Matter].self, forKey: .openMatters))
            ?? (try? c.decodeIfPresent([Matter].self, forKey: .openMattersSnake))
            ?? (try? c.decodeIfPresent([Matter].self, forKey: .matters))
            ?? []
        self.recentHandledMatters = (try? c.decodeIfPresent([Matter].self, forKey: .recentHandledMatters))
            ?? (try? c.decodeIfPresent([Matter].self, forKey: .recentHandledMattersSnake))
            ?? []
        self.labels = (try? c.decodeIfPresent([String: String].self, forKey: .labels)) ?? [:]
        self.badge = try? c.decodeIfPresent(BadgeCounts.self, forKey: .badge)
        let nestedMeeting = (try? c.decodeIfPresent(ActiveMeetingSnapshot.self, forKey: .activeMeeting))
            ?? (try? c.decodeIfPresent(ActiveMeetingSnapshot.self, forKey: .activeMeetingSnake))
        self.activeMeeting = nestedMeeting
        let topMid = (try? c.decodeIfPresent(String.self, forKey: .activeMeetingId))
            ?? (try? c.decodeIfPresent(String.self, forKey: .activeMeetingIdSnake))
        self.activeMeetingId = (topMid?.isEmpty == false ? topMid : nil) ?? nestedMeeting?.resolvedMeetingId
        self.inMeeting = (try? c.decodeIfPresent(Bool.self, forKey: .inMeeting))
            ?? (try? c.decodeIfPresent(Bool.self, forKey: .inMeetingSnake))
            ?? nestedMeeting?.inMeeting
        self.meetingPaused = (try? c.decodeIfPresent(Bool.self, forKey: .meetingPaused))
            ?? (try? c.decodeIfPresent(Bool.self, forKey: .meetingPausedSnake))
            ?? nestedMeeting?.paused
        self.delivery = try? c.decodeIfPresent(DeliverySettings.self, forKey: .delivery)
        self.meeting = try? c.decodeIfPresent(MeetingSettings.self, forKey: .meeting)
    }
}

struct MatterActionResponse: Decodable, Sendable {
    let ok: Bool
    let matter: Matter?
    let error: String?

    init(ok: Bool, matter: Matter? = nil, error: String? = nil) {
        self.ok = ok
        self.matter = matter
        self.error = error
    }

    enum CodingKeys: String, CodingKey {
        case ok
        case matter
        case error
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = (try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? false
        self.matter = try? c.decodeIfPresent(Matter.self, forKey: .matter)
        self.error = try? c.decodeIfPresent(String.self, forKey: .error)
    }
}

struct GlobalPauseResponse: Decodable, Sendable {
    let ok: Bool
    let autonomy: AutonomyState?
    let globalPause: GlobalPauseState?
    let paused: Bool?
    let error: String?

    var effectivePaused: Bool {
        if let auto = autonomy, auto.hasPaused {
            return auto.paused
        }
        return globalPause?.paused ?? paused ?? false
    }

    enum CodingKeys: String, CodingKey {
        case ok
        case autonomy
        case globalPause
        case globalPauseSnake = "global_pause"
        case paused
        case error
    }

    init(
        ok: Bool,
        autonomy: AutonomyState? = nil,
        globalPause: GlobalPauseState? = nil,
        paused: Bool? = nil,
        error: String? = nil
    ) {
        self.ok = ok
        self.autonomy = autonomy
        self.globalPause = globalPause
        self.paused = paused
        self.error = error
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = (try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? false
        self.autonomy = try? c.decodeIfPresent(AutonomyState.self, forKey: .autonomy)
        self.globalPause = (try? c.decodeIfPresent(GlobalPauseState.self, forKey: .globalPause))
            ?? (try? c.decodeIfPresent(GlobalPauseState.self, forKey: .globalPauseSnake))
        self.paused = try? c.decodeIfPresent(Bool.self, forKey: .paused)
        self.error = try? c.decodeIfPresent(String.self, forKey: .error)
    }
}

struct MeetingControlResponse: Decodable, Sendable {
    let ok: Bool
    let paused: Bool?
    let status: String?
    let answer: String?
    let error: String?

    init(ok: Bool, paused: Bool? = nil, status: String? = nil, answer: String? = nil, error: String? = nil) {
        self.ok = ok
        self.paused = paused
        self.status = status
        self.answer = answer
        self.error = error
    }

    enum CodingKeys: String, CodingKey {
        case ok
        case paused
        case status
        case answer
        case error
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = (try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? false
        self.paused = try? c.decodeIfPresent(Bool.self, forKey: .paused)
        self.status = try? c.decodeIfPresent(String.self, forKey: .status)
        self.answer = try? c.decodeIfPresent(String.self, forKey: .answer)
        self.error = try? c.decodeIfPresent(String.self, forKey: .error)
    }
}

struct ChiefMessageResponse: Decodable, Sendable {
    let ok: Bool
    let message: SessionMessage?
    let assistantMessage: TwinChatMessage?
    let replyText: String?
    let turnId: String?
    let steered: Bool?
    let error: String?

    init(
        ok: Bool,
        message: SessionMessage? = nil,
        assistantMessage: TwinChatMessage? = nil,
        replyText: String? = nil,
        turnId: String? = nil,
        steered: Bool? = nil,
        error: String? = nil
    ) {
        self.ok = ok
        self.message = message
        self.assistantMessage = assistantMessage
        self.replyText = replyText
        self.turnId = turnId
        self.steered = steered
        self.error = error
    }

    enum CodingKeys: String, CodingKey {
        case ok
        case message
        case assistantMessage = "assistant_message"
        case reply
        case text
        case turnId = "turn_id"
        case steered
        case error
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.ok = (try? c.decodeIfPresent(Bool.self, forKey: .ok)) ?? true
        self.message = try? c.decodeIfPresent(SessionMessage.self, forKey: .message)
        self.assistantMessage = try? c.decodeIfPresent(TwinChatMessage.self, forKey: .assistantMessage)
        self.replyText = (try? c.decodeIfPresent(String.self, forKey: .reply))
            ?? (try? c.decodeIfPresent(String.self, forKey: .text))
            ?? self.message?.content
            ?? self.assistantMessage?.content
        self.turnId = try? c.decodeIfPresent(String.self, forKey: .turnId)
        self.steered = try? c.decodeIfPresent(Bool.self, forKey: .steered)
        self.error = try? c.decodeIfPresent(String.self, forKey: .error)
    }
}

struct UndoDescriptorStub: Codable, Sendable {
    let id: String?
    let op: String?
    let undone: Bool?
    let irreversible: Bool?
}

struct LedgerReceiptStub: Codable, Sendable {
    let displayTitle: String?
    let summary: String?
    let text: String?
    let delegationRule: String?

    enum CodingKeys: String, CodingKey {
        case displayTitle = "display_title"
        case summary
        case text
        case delegationRule = "delegation_rule"
    }
}

struct LedgerRecord: Codable, Sendable, Identifiable {
    let id: String
    let threadKey: String
    let choice: String
    let via: String
    let decidedAt: Double
    let executedAt: Double?
    let outcome: String
    let receipt: LedgerReceiptStub?
    let undo: [UndoDescriptorStub]?
    let summary: String?
    let preview: String?
    let ruleExplanation: String?
    let canUndoFlag: Bool?
    let createdAt: Double?

    var canUndo: Bool {
        if let flag = canUndoFlag {
            return flag
        }
        guard outcome == "ok" || outcome == "partial_undone" || outcome == "failed" || outcome == "unknown" else {
            return false
        }
        return undo?.contains(where: { !($0.undone ?? false) && !($0.irreversible ?? false) }) ?? false
    }

    var ruleSummary: String? {
        if let r = ruleExplanation, !r.isEmpty { return r }
        if let r = receipt?.delegationRule, !r.isEmpty { return r }
        return nil
    }

    func displayTitle(cards: [String: Card], matters: [String: Matter] = [:]) -> String {
        if let s = summary, !s.isEmpty { return s }
        if let p = preview, !p.isEmpty { return p }
        if let title = receipt?.displayTitle, !title.isEmpty { return title }
        if let sum = receipt?.summary, !sum.isEmpty { return sum }
        if let txt = receipt?.text, !txt.isEmpty { return txt }
        if threadKey.hasPrefix("matter:") {
            let mid = String(threadKey.dropFirst("matter:".count))
            if let m = matters[mid] {
                return m.originTitle.isEmpty ? m.title : "\(m.originTitle) · \(m.title)"
            }
        }
        if let line0 = cards[threadKey]?.lines.first, !line0.isEmpty { return line0 }
        if threadKey.hasPrefix("memory:") { return "记忆更新" }
        if threadKey.hasPrefix("feishu:") || threadKey.hasPrefix("twin:reply:") { return "飞书消息回复" }
        if threadKey.hasPrefix("twin:send:") { return "飞书消息发送" }
        if threadKey.hasPrefix("matter:") { return "已处理事项" }
        if threadKey.hasPrefix("soc:") { return "告警处置" }
        if threadKey.hasPrefix("meego:") { return "Meego 缺陷处理" }
        if threadKey.hasPrefix("spec:") { return "需求研发动作" }
        if threadKey.hasPrefix("steward:") { return "E2E 需求推进" }
        return "对外动作"
    }

    enum CodingKeys: String, CodingKey {
        case id
        case threadKey = "thread_key"
        case choice
        case via
        case decidedAt = "decided_at"
        case executedAt = "executed_at"
        case outcome
        case receipt
        case undo
        case summary
        case preview
        case ruleExplanation = "rule_explanation"
        case canUndoFlag = "can_undo"
        case createdAt = "created_at"
    }
}

struct UserStateSnapshot: Codable, Sendable, Equatable {
    let idle: Double
    let frontApp: String
    let micBusy: Bool
    let locked: Bool
    let focus: String
    let inMeeting: Bool
    let canNotify: Bool
    let updatedAt: Int64

    enum CodingKeys: String, CodingKey {
        case idle
        case frontApp = "front_app"
        case micBusy = "mic_busy"
        case locked
        case focus
        case inMeeting = "in_meeting"
        case canNotify = "can_notify"
        case updatedAt = "updated_at"
    }
}

struct ExecuteRequest: Codable, Sendable {
    let threadKey: String
    let choice: String
    let payloadSha: String?
    let via: String

    enum CodingKeys: String, CodingKey {
        case threadKey = "thread_key"
        case choice
        case payloadSha = "payload_sha"
        case via
    }
}

struct ExecuteResponse: Codable, Sendable {
    let ok: Bool
    let deduped: Bool?
    let superseded: Bool?
    let collapsed: Bool?
    let collapseReason: String?
    let ledgerId: String?
    let outcome: String?
    let card: Card?
    let error: String?

    enum CodingKeys: String, CodingKey {
        case ok
        case deduped
        case superseded
        case collapsed
        case collapseReason = "collapse_reason"
        case ledgerId = "ledger_id"
        case outcome
        case card
        case error
    }
}

struct UndoResponse: Codable, Sendable {
    let ok: Bool
    let ledger: LedgerRecord?
    let error: String?
}

struct DeliverySettings: Codable, Sendable {
    let macIdleS: Double?
    let macHeartbeatStaleS: Double?

    enum CodingKeys: String, CodingKey {
        case macIdleS = "mac_idle_s"
        case macHeartbeatStaleS = "mac_heartbeat_stale_s"
    }
}

struct EarStatusSnapshot: Codable, Sendable {
    let meetingId: String?
    let ok: Bool
    let alert: String?

    enum CodingKeys: String, CodingKey {
        case meetingId = "meeting_id"
        case ok
        case alert
    }
}

struct MeetingSettings: Codable, Sendable {
    let apps: [String]?
}

struct HealthSnapshot: Decodable, Sendable {
    let ok: Bool?
    let earAlert: Bool?
    let earAlertMessage: String?
    let earStatus: EarStatusSnapshot?
    let earStatusByMeeting: [String: EarStatusSnapshot]?
    let badge: BadgeCounts?
    let delivery: DeliverySettings?
    let meeting: MeetingSettings?
    let readCapabilities: ReadCapabilityProbe?
    let capabilities: FourCapabilities?
    let labels: [String: String]?

    enum CodingKeys: String, CodingKey {
        case ok
        case earAlert = "ear_alert"
        case earAlertMessage = "ear_alert_message"
        case earStatus = "ear_status"
        case earStatusByMeeting = "ear_status_by_meeting"
        case badge
        case delivery
        case meeting
        case readCapabilities = "read_capabilities"
        case capabilities
        case labels
    }
}

struct TwinMemoryUndoEntry: Codable, Sendable, Identifiable {
    let file: String
    let summary: String
    let ledgerId: String

    var id: String { ledgerId }

    enum CodingKeys: String, CodingKey {
        case file
        case summary
        case ledgerId = "ledger_id"
    }
}

struct TwinChatMessage: Codable, Sendable, Identifiable {
    let id: String
    let sessionKey: String
    let role: String
    let content: String
    let via: String?
    let cardKeys: [String]?
    let jobIds: [String]?
    let memoryUpdates: [String]?
    let memoryUndoEntries: [TwinMemoryUndoEntry]?
    let quickReplies: [String]?
    let createdAt: Double

    enum CodingKeys: String, CodingKey {
        case id
        case sessionKey = "session_key"
        case role
        case content
        case via
        case cardKeys = "card_keys"
        case jobIds = "job_ids"
        case memoryUpdates = "memory_updates"
        case memoryUndoEntries = "memory_undo_entries"
        case quickReplies = "quick_replies"
        case createdAt = "created_at"
    }
}

struct ActiveJobSummary: Codable, Sendable, Identifiable {
    let id: String
    let scenario: String
    let threadKey: String
    let state: String
    let displayTitle: String?

    var displayLabel: String {
        let base: String = {
            if let dt = displayTitle, !dt.isEmpty { return dt }
            switch scenario {
            case "s1_reply": return "起草消息回复"
            case "s2_soc": return "排查线上告警"
            case "s3_meego": return "修复缺陷"
            case "s4_meeting": return "会议实时助手"
            case "s5_spec": return "推进需求研发"
            case "s6_steward": return "E2E 需求拆解"
            default: return scenario
            }
        }()
        let stLabel: String = {
            switch state {
            case "running": return "运行中"
            case "queued": return "排队中"
            case "done": return "已完成"
            case "failed": return "失败"
            default: return state
            }
        }()
        return "\(base) · \(stLabel)"
    }

    enum CodingKeys: String, CodingKey {
        case id
        case scenario
        case threadKey = "thread_key"
        case state
        case displayTitle = "display_title"
    }
}

struct ChatSnapshotResponse: Decodable, Sendable {
    let ok: Bool?
    let messages: [TwinChatMessage]?
    let activeJobs: [ActiveJobSummary]?
    let readCapabilities: ReadCapabilityProbe?
    let labels: [String: String]?

    enum CodingKeys: String, CodingKey {
        case ok
        case messages
        case activeJobs = "active_jobs"
        case readCapabilities = "read_capabilities"
        case labels
    }
}

struct ChatSendResponse: Decodable, Sendable {
    let ok: Bool
    let assistantMessage: TwinChatMessage?
    let cards: [Card]?
    let error: String?

    enum CodingKeys: String, CodingKey {
        case ok
        case assistantMessage = "assistant_message"
        case cards
        case error
    }
}

// MARK: - SSE Bus Events (SuperAgent 3.0 + Ghost Lark 2.0 + Legacy)

enum BusEvent: Sendable {
    // SuperAgent 3.0 events
    case watcherUpdated(watcher: LiveWatcher?, watchers: [LiveWatcher]?, removedId: String?)
    case connectorUpdated(connector: PlatformConnector?, connectors: [PlatformConnector]?)
    case autonomyUpdated(AutonomyState)
    case knowledgeUpdated(summary: KnowledgeSummary?, source: KnowledgeSourceSummary?)

    // Ghost Lark 2.0 primary events
    case sessionUpdated(SessionSummary)
    case sessionMessage(sessionKey: String, message: SessionMessage)
    case matterUpdated(Matter)
    case matterCountdown(matterId: String, sessionKey: String?, countdownEndsAt: Double, remainingMs: Double)
    case laneStatus([ActiveLaneStatus])
    case traceEvent(TraceEvent)
    case delegationUpdated(GlobalPauseState)
    case whisper(meetingId: String, whisper: WhisperEntry)
    case badge(BadgeCounts)

    // Backward-compatible legacy events
    case cardUpsert(Card)
    case cardState(threadKey: String, state: String, reason: String?, outcome: String?)
    case ledgerUpdate(LedgerRecord)
    case earStatus(meetingId: String?, ok: Bool, alert: String?)
    case twinMessage(TwinChatMessage)
    case twinChunk(sessionKey: String?, chunk: String, done: Bool)
    case jobUpdate(ActiveJobSummary)
    case memoryUpdated
}

private struct RawBusEnvelope: Decodable {
    let type: String?

    // SuperAgent 3.0 fields
    let id: String?
    let watcher: LiveWatcher?
    let liveWatcher: LiveWatcher?
    let liveWatcherSnake: LiveWatcher?
    let watchers: [LiveWatcher]?
    let liveWatchers: [LiveWatcher]?
    let liveWatchersSnake: [LiveWatcher]?
    let watcherId: String?
    let watcherIdSnake: String?
    let removedId: String?
    let removedIdSnake: String?
    let deleted: Bool?
    let connector: PlatformConnector?
    let platformConnector: PlatformConnector?
    let platformConnectorSnake: PlatformConnector?
    let connectors: [PlatformConnector]?
    let platformConnectors: [PlatformConnector]?
    let platformConnectorsSnake: [PlatformConnector]?
    let autonomy: AutonomyState?
    let knowledgeSummary: KnowledgeSummary?
    let knowledgeSummarySnake: KnowledgeSummary?
    let knowledge: KnowledgeSummary?
    let summaryObj: KnowledgeSummary?
    let source: KnowledgeSourceSummary?

    // Ghost Lark 2.0 fields
    let session: SessionSummary?
    let sessionMessage: SessionMessage?
    let matter: Matter?
    let matterId: String?
    let countdownEndsAt: Double?
    let remainingMs: Double?
    let activeLanes: [ActiveLaneStatus]?
    let activeLanesSnake: [ActiveLaneStatus]?
    let lanes: [ActiveLaneStatus]?
    let event: TraceEvent?
    let globalPause: GlobalPauseState?
    let globalPauseSnake: GlobalPauseState?
    let paused: Bool?
    let badge: BadgeCounts?

    // Shared / Legacy fields
    let card: Card?
    let threadKey: String?
    let state: String?
    let reason: String?
    let outcome: String?
    let meetingId: String?
    let whisper: WhisperEntry?
    let counts: BadgeCounts?
    let ledger: LedgerRecord?
    let ok: Bool?
    let alert: String?
    let message: TwinChatMessage?
    let sessionKey: String?
    let chunk: String?
    let done: Bool?
    let job: ActiveJobSummary?

    enum CodingKeys: String, CodingKey {
        case type
        case id
        case watcher
        case liveWatcher
        case liveWatcherSnake = "live_watcher"
        case watchers
        case liveWatchers
        case liveWatchersSnake = "live_watchers"
        case watcherId
        case watcherIdSnake = "watcher_id"
        case removedId
        case removedIdSnake = "removed_id"
        case deleted
        case connector
        case platformConnector
        case platformConnectorSnake = "platform_connector"
        case connectors
        case platformConnectors
        case platformConnectorsSnake = "platform_connectors"
        case autonomy
        case knowledgeSummary
        case knowledgeSummarySnake = "knowledge_summary"
        case knowledge
        case summary
        case source
        case session
        case matter
        case matterId = "matter_id"
        case countdownEndsAt = "countdown_ends_at"
        case remainingMs = "remaining_ms"
        case activeLanes
        case activeLanesSnake = "active_lanes"
        case lanes
        case event
        case globalPause
        case globalPauseSnake = "global_pause"
        case paused
        case badge
        case card
        case threadKey = "thread_key"
        case state
        case reason
        case outcome
        case meetingId = "meeting_id"
        case whisper
        case counts
        case ledger
        case ok
        case alert
        case message
        case sessionKey = "session_key"
        case chunk
        case done
        case job
    }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        self.type = try? c.decodeIfPresent(String.self, forKey: .type)
        self.id = try? c.decodeIfPresent(String.self, forKey: .id)
        self.watcher = try? c.decodeIfPresent(LiveWatcher.self, forKey: .watcher)
        self.liveWatcher = try? c.decodeIfPresent(LiveWatcher.self, forKey: .liveWatcher)
        self.liveWatcherSnake = try? c.decodeIfPresent(LiveWatcher.self, forKey: .liveWatcherSnake)
        self.watchers = try? c.decodeIfPresent([LiveWatcher].self, forKey: .watchers)
        self.liveWatchers = try? c.decodeIfPresent([LiveWatcher].self, forKey: .liveWatchers)
        self.liveWatchersSnake = try? c.decodeIfPresent([LiveWatcher].self, forKey: .liveWatchersSnake)
        self.watcherId = try? c.decodeIfPresent(String.self, forKey: .watcherId)
        self.watcherIdSnake = try? c.decodeIfPresent(String.self, forKey: .watcherIdSnake)
        self.removedId = try? c.decodeIfPresent(String.self, forKey: .removedId)
        self.removedIdSnake = try? c.decodeIfPresent(String.self, forKey: .removedIdSnake)
        self.deleted = try? c.decodeIfPresent(Bool.self, forKey: .deleted)
        self.connector = try? c.decodeIfPresent(PlatformConnector.self, forKey: .connector)
        self.platformConnector = try? c.decodeIfPresent(PlatformConnector.self, forKey: .platformConnector)
        self.platformConnectorSnake = try? c.decodeIfPresent(PlatformConnector.self, forKey: .platformConnectorSnake)
        self.connectors = try? c.decodeIfPresent([PlatformConnector].self, forKey: .connectors)
        self.platformConnectors = try? c.decodeIfPresent([PlatformConnector].self, forKey: .platformConnectors)
        self.platformConnectorsSnake = try? c.decodeIfPresent([PlatformConnector].self, forKey: .platformConnectorsSnake)
        self.autonomy = try? c.decodeIfPresent(AutonomyState.self, forKey: .autonomy)
        self.knowledgeSummary = try? c.decodeIfPresent(KnowledgeSummary.self, forKey: .knowledgeSummary)
        self.knowledgeSummarySnake = try? c.decodeIfPresent(KnowledgeSummary.self, forKey: .knowledgeSummarySnake)
        self.knowledge = try? c.decodeIfPresent(KnowledgeSummary.self, forKey: .knowledge)
        self.summaryObj = try? c.decodeIfPresent(KnowledgeSummary.self, forKey: .summary)
        self.source = try? c.decodeIfPresent(KnowledgeSourceSummary.self, forKey: .source)
        self.session = try? c.decodeIfPresent(SessionSummary.self, forKey: .session)
        self.sessionMessage = try? c.decodeIfPresent(SessionMessage.self, forKey: .message)
        self.matter = try? c.decodeIfPresent(Matter.self, forKey: .matter)
        self.matterId = try? c.decodeIfPresent(String.self, forKey: .matterId)
        self.countdownEndsAt = try? c.decodeIfPresent(Double.self, forKey: .countdownEndsAt)
        self.remainingMs = try? c.decodeIfPresent(Double.self, forKey: .remainingMs)
        self.activeLanes = try? c.decodeIfPresent([ActiveLaneStatus].self, forKey: .activeLanes)
        self.activeLanesSnake = try? c.decodeIfPresent([ActiveLaneStatus].self, forKey: .activeLanesSnake)
        self.lanes = try? c.decodeIfPresent([ActiveLaneStatus].self, forKey: .lanes)
        self.event = try? c.decodeIfPresent(TraceEvent.self, forKey: .event)
        self.globalPause = try? c.decodeIfPresent(GlobalPauseState.self, forKey: .globalPause)
        self.globalPauseSnake = try? c.decodeIfPresent(GlobalPauseState.self, forKey: .globalPauseSnake)
        self.paused = try? c.decodeIfPresent(Bool.self, forKey: .paused)
        self.badge = try? c.decodeIfPresent(BadgeCounts.self, forKey: .badge)
        self.card = try? c.decodeIfPresent(Card.self, forKey: .card)
        self.threadKey = try? c.decodeIfPresent(String.self, forKey: .threadKey)
        self.state = try? c.decodeIfPresent(String.self, forKey: .state)
        self.reason = try? c.decodeIfPresent(String.self, forKey: .reason)
        self.outcome = try? c.decodeIfPresent(String.self, forKey: .outcome)
        self.meetingId = try? c.decodeIfPresent(String.self, forKey: .meetingId)
        self.whisper = try? c.decodeIfPresent(WhisperEntry.self, forKey: .whisper)
        self.counts = try? c.decodeIfPresent(BadgeCounts.self, forKey: .counts)
        self.ledger = try? c.decodeIfPresent(LedgerRecord.self, forKey: .ledger)
        self.ok = try? c.decodeIfPresent(Bool.self, forKey: .ok)
        self.alert = try? c.decodeIfPresent(String.self, forKey: .alert)
        self.message = try? c.decodeIfPresent(TwinChatMessage.self, forKey: .message)
        self.sessionKey = try? c.decodeIfPresent(String.self, forKey: .sessionKey)
        self.chunk = try? c.decodeIfPresent(String.self, forKey: .chunk)
        self.done = try? c.decodeIfPresent(Bool.self, forKey: .done)
        self.job = try? c.decodeIfPresent(ActiveJobSummary.self, forKey: .job)
    }
}

private struct WatchersWrapper: Decodable {
    let watchers: [LiveWatcher]?
    let liveWatchers: [LiveWatcher]?
    let liveWatchersSnake: [LiveWatcher]?

    enum CodingKeys: String, CodingKey {
        case watchers
        case liveWatchers
        case liveWatchersSnake = "live_watchers"
    }
}

private struct KnowledgeWrapper: Decodable {
    let summary: KnowledgeSummary?
    let knowledgeSummary: KnowledgeSummary?
    let knowledgeSummarySnake: KnowledgeSummary?
    let sources: [KnowledgeSourceSummary]?
    let sourceCount: Int?
    let sourceCountSnake: Int?
    let nodeCount: Int?
    let nodeCountSnake: Int?

    enum CodingKeys: String, CodingKey {
        case summary
        case knowledgeSummary
        case knowledgeSummarySnake = "knowledge_summary"
        case sources
        case sourceCount
        case sourceCountSnake = "source_count"
        case nodeCount
        case nodeCountSnake = "node_count"
    }
}

private struct CardsWrapper: Decodable {
    let cards: [Card]
}

private struct LedgerWrapper: Decodable {
    let ledger: [LedgerRecord]?
    let entries: [LedgerRecord]?
}

private struct BookmarkAck: Decodable {
    let ok: Bool?
}

// MARK: - Engine HTTP + SSE Client

final class EngineClient: Sendable {
    let baseURL: URL
    private let session: URLSession

    init(baseURLString: String? = nil) {
        let raw = baseURLString
            ?? ProcessInfo.processInfo.environment["AIU_SPY_URL"]
            ?? "http://127.0.0.1:7788"
        self.baseURL = URL(string: raw) ?? URL(string: "http://127.0.0.1:7788")!
        let config = URLSessionConfiguration.default
        config.timeoutIntervalForRequest = 30
        config.timeoutIntervalForResource = 0
        self.session = URLSession(configuration: config)
    }

    // MARK: - Single-Pass URL Segment Encoding (Prevents Double `%25` Encoding)

    private func endpointURL(segments: [String], queryItems: [URLQueryItem]? = nil) -> URL {
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove(charactersIn: "/?&#%:")
        let encodedSegments = segments.map { seg in
            seg.addingPercentEncoding(withAllowedCharacters: allowed) ?? seg
        }
        let encodedPath = "/" + encodedSegments.joined(separator: "/")

        var comps = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) ?? URLComponents()
        let basePath = comps.percentEncodedPath.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        comps.percentEncodedPath = basePath.isEmpty ? encodedPath : "/\(basePath)\(encodedPath)"
        if let queryItems, !queryItems.isEmpty {
            comps.queryItems = queryItems
        }
        return comps.url ?? baseURL
    }

    // MARK: - SuperAgent 3.0 REST API

    var avatarMeURL: URL {
        baseURL.appendingPathComponent("api/avatar/me")
    }

    /// Fetches real Feishu avatar raster image bytes.
    /// Priority: `GET <engineURL>/api/avatar/me`, falling back to `identity.avatarUrl` if the local endpoint returns an SVG fallback or fails.
    /// Returns `nil` when only SVG / invalid data is available so the UI renders a crisp initial avatar.
    func fetchAvatarImageData(fallbackURLString: String? = nil) async -> Data? {
        if let localData = await fetchRasterImageBytes(from: avatarMeURL) {
            return localData
        }
        if let raw = fallbackURLString?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty {
            let resolvedURL: URL?
            if raw.hasPrefix("http://") || raw.hasPrefix("https://") {
                resolvedURL = URL(string: raw)
            } else if raw.hasPrefix("/") {
                resolvedURL = URL(string: raw, relativeTo: baseURL)?.absoluteURL
            } else {
                resolvedURL = nil
            }
            if let resolvedURL, resolvedURL != avatarMeURL,
               let fallbackData = await fetchRasterImageBytes(from: resolvedURL) {
                return fallbackData
            }
        }
        return nil
    }

    private func fetchRasterImageBytes(from url: URL) async -> Data? {
        var req = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 8)
        req.setValue("image/png, image/jpeg, image/webp, image/gif, image/*;q=0.8", forHTTPHeaderField: "Accept")
        guard let (data, response) = try? await session.data(for: req),
              let http = response as? HTTPURLResponse,
              (200...299).contains(http.statusCode),
              !data.isEmpty else {
            return nil
        }
        let mime = (http.value(forHTTPHeaderField: "Content-Type") ?? "").lowercased()
        if mime.contains("svg") || mime.contains("html") || mime.contains("json") || mime.contains("text/") {
            return nil
        }
        // Reject raw SVG/XML/JSON payloads even if Content-Type header is missing or generic
        let prefixStr = String(data: data.prefix(64), encoding: .utf8)?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased() ?? ""
        if prefixStr.hasPrefix("<svg") || prefixStr.hasPrefix("<?xml") || prefixStr.hasPrefix("<!doctype") || prefixStr.hasPrefix("{") {
            return nil
        }
        return data
    }

    /// Unified SuperAgent 3.0 A2UI action executor (`POST /api/a2ui/action`).
    func postA2UIAction(
        kind: String,
        payload: [String: JSONValue],
        messageId: String? = nil,
        buttonId: String? = nil
    ) async throws -> A2UIActionResponse {
        let url = endpointURL(segments: ["api", "a2ui", "action"])
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")

        struct CommandObj: Encodable {
            let kind: String
            let payload: [String: JSONValue]
        }
        struct A2UIRequestBody: Encodable {
            let message_id: String?
            let button_id: String?
            let command: CommandObj
            let kind: String
            let payload: [String: JSONValue]
            let via: String
        }

        let cmd = CommandObj(kind: kind, payload: payload)
        req.httpBody = try JSONEncoder().encode(
            A2UIRequestBody(
                message_id: messageId,
                button_id: buttonId,
                command: cmd,
                kind: kind,
                payload: payload,
                via: "mac"
            )
        )

        let (data, response) = try await session.data(for: req)
        let statusCode = (response as? HTTPURLResponse)?.statusCode ?? 0
        if let decoded = try? JSONDecoder().decode(A2UIActionResponse.self, from: data) {
            if !(200...299).contains(statusCode) && decoded.ok {
                return A2UIActionResponse(
                    ok: false,
                    message: decoded.message,
                    summary: decoded.summary,
                    matter: decoded.matter,
                    watcher: decoded.watcher,
                    autonomy: decoded.autonomy,
                    ledger: decoded.ledger,
                    error: decoded.error ?? "HTTP \(statusCode)"
                )
            }
            return decoded
        }
        return A2UIActionResponse(
            ok: (200...299).contains(statusCode),
            error: (200...299).contains(statusCode) ? nil : "HTTP \(statusCode)"
        )
    }

    /// SuperAgent 3.0 global auto-handling pause toggle (`POST /api/autonomy/pause`),
    /// seamlessly falling back to 2.0 `POST /api/delegation/pause` on 404.
    func setAutonomyPause(paused: Bool, durationMinutes: Int? = nil) async throws -> GlobalPauseResponse {
        let url = baseURL.appendingPathComponent("api/autonomy/pause")
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        struct PauseBody: Encodable {
            let paused: Bool
            let duration_minutes: Int?
            let via: String
        }
        req.httpBody = try JSONEncoder().encode(PauseBody(paused: paused, duration_minutes: durationMinutes, via: "mac"))
        let (data, response) = try await session.data(for: req)
        let statusCode = (response as? HTTPURLResponse)?.statusCode ?? 0
        if statusCode == 404 {
            return try await setGlobalPause(paused: paused, durationMinutes: durationMinutes)
        }
        if let decoded = try? JSONDecoder().decode(GlobalPauseResponse.self, from: data) {
            if !(200...299).contains(statusCode) && decoded.ok {
                return GlobalPauseResponse(ok: false, globalPause: decoded.globalPause, paused: decoded.paused, error: decoded.error ?? "HTTP \(statusCode)")
            }
            return decoded
        }
        return GlobalPauseResponse(
            ok: (200...299).contains(statusCode),
            globalPause: GlobalPauseState(paused: paused),
            paused: paused,
            error: (200...299).contains(statusCode) ? nil : "HTTP \(statusCode)"
        )
    }

    /// Pauses, resumes, or cancels a `LiveWatcher` via `POST /api/a2ui/action` with REST fallback (`PATCH`/`DELETE /api/watchers/:id`).
    func manageWatcher(watcherId: String, op: String) async throws -> A2UIActionResponse {
        let a2ui = try await postA2UIAction(
            kind: "manage_watcher",
            payload: [
                "watcher_id": .string(watcherId),
                "op": .string(op)
            ]
        )
        if a2ui.ok || (a2ui.error != "HTTP 404") {
            return a2ui
        }

        let url = endpointURL(segments: ["api", "watchers", watcherId])
        var req = URLRequest(url: url)
        if op == "cancel" || op == "delete" {
            req.httpMethod = "DELETE"
        } else {
            req.httpMethod = "PATCH"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            let nextStatus = op == "pause" ? "paused" : "active"
            req.httpBody = try JSONEncoder().encode(["status": nextStatus])
        }
        let (data, response) = try await session.data(for: req)
        let statusCode = (response as? HTTPURLResponse)?.statusCode ?? 0
        if let decoded = try? JSONDecoder().decode(A2UIActionResponse.self, from: data) {
            return decoded
        }
        return A2UIActionResponse(
            ok: (200...299).contains(statusCode),
            error: (200...299).contains(statusCode) ? nil : "HTTP \(statusCode)"
        )
    }

    /// Feeds a URL, local path, or code snippet into the PageIndex × LLM Wiki Codex Skill (`POST /api/knowledge/ingest`).
    func ingestKnowledge(input: String, note: String? = nil, sessionKey: String = "chief") async throws -> KnowledgeIngestResponse {
        let url = baseURL.appendingPathComponent("api/knowledge/ingest")
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        struct IngestBody: Encodable {
            let input: String
            let note: String?
            let session_key: String
            let via: String
        }
        req.httpBody = try JSONEncoder().encode(
            IngestBody(input: input, note: note, session_key: sessionKey, via: "mac")
        )
        let (data, response) = try await session.data(for: req)
        let statusCode = (response as? HTTPURLResponse)?.statusCode ?? 0
        if let decoded = try? JSONDecoder().decode(KnowledgeIngestResponse.self, from: data) {
            if !(200...299).contains(statusCode) && decoded.ok {
                return KnowledgeIngestResponse(
                    ok: false,
                    sourceId: decoded.sourceId,
                    title: decoded.title,
                    nodeCount: decoded.nodeCount,
                    summary: decoded.summary,
                    knowledgeSummary: decoded.knowledgeSummary,
                    error: decoded.error ?? "HTTP \(statusCode)"
                )
            }
            return decoded
        }
        return KnowledgeIngestResponse(
            ok: (200...299).contains(statusCode),
            error: (200...299).contains(statusCode) ? nil : "HTTP \(statusCode)"
        )
    }

    func fetchWatchers() async -> [LiveWatcher]? {
        let url = baseURL.appendingPathComponent("api/watchers")
        guard let (data, response) = try? await session.data(from: url),
              let http = response as? HTTPURLResponse,
              (200...299).contains(http.statusCode) else {
            return nil
        }
        let decoder = JSONDecoder()
        if let direct = try? decoder.decode([LiveWatcher].self, from: data) {
            return direct
        }
        if let wrapped = try? decoder.decode(WatchersWrapper.self, from: data) {
            return wrapped.liveWatchers ?? wrapped.liveWatchersSnake ?? wrapped.watchers
        }
        return nil
    }

    func fetchKnowledgeSummary() async -> KnowledgeSummary? {
        let url = baseURL.appendingPathComponent("api/knowledge")
        guard let (data, response) = try? await session.data(from: url),
              let http = response as? HTTPURLResponse,
              (200...299).contains(http.statusCode) else {
            return nil
        }
        let decoder = JSONDecoder()
        if let wrapped = try? decoder.decode(KnowledgeWrapper.self, from: data) {
            if let s = wrapped.knowledgeSummary ?? wrapped.knowledgeSummarySnake ?? wrapped.summary {
                return s
            }
            if let sources = wrapped.sources {
                let sCount = wrapped.sourceCount ?? wrapped.sourceCountSnake ?? sources.count
                let nCount = wrapped.nodeCount ?? wrapped.nodeCountSnake ?? sources.reduce(0) { $0 + $1.nodeCount }
                return KnowledgeSummary(sourceCount: sCount, nodeCount: nCount, recentSources: sources)
            }
        }
        return try? decoder.decode(KnowledgeSummary.self, from: data)
    }

    // MARK: - Ghost Lark 2.0 REST API

    func fetchBootstrapState() async -> BootstrapStateResponse? {
        let url = endpointURL(segments: ["api", "bootstrap-state"])
        guard let (data, response) = try? await session.data(from: url),
              let http = response as? HTTPURLResponse,
              (200...299).contains(http.statusCode) else {
            return nil
        }
        return try? JSONDecoder().decode(BootstrapStateResponse.self, from: data)
    }

    func actOnMatter(
        matterId: String,
        action: String,
        editedText: String? = nil,
        correctionText: String? = nil
    ) async throws -> MatterActionResponse {
        let url = endpointURL(segments: ["api", "matters", matterId, "act"])
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        struct ActBody: Encodable {
            let action: String
            let edited_text: String?
            let correction_text: String?
            let via: String
        }
        req.httpBody = try JSONEncoder().encode(
            ActBody(action: action, edited_text: editedText, correction_text: correctionText, via: "mac")
        )
        let (data, response) = try await session.data(for: req)
        let statusCode = (response as? HTTPURLResponse)?.statusCode ?? 0
        if let decoded = try? JSONDecoder().decode(MatterActionResponse.self, from: data) {
            if !(200...299).contains(statusCode) && decoded.ok {
                return MatterActionResponse(ok: false, matter: decoded.matter, error: decoded.error ?? "HTTP \(statusCode)")
            }
            return decoded
        }
        return MatterActionResponse(
            ok: (200...299).contains(statusCode),
            matter: nil,
            error: (200...299).contains(statusCode) ? nil : "HTTP \(statusCode)"
        )
    }

    func setGlobalPause(paused: Bool, durationMinutes: Int? = nil) async throws -> GlobalPauseResponse {
        let url = baseURL.appendingPathComponent("api/delegation/pause")
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        struct PauseBody: Encodable {
            let paused: Bool
            let duration_minutes: Int?
        }
        req.httpBody = try JSONEncoder().encode(PauseBody(paused: paused, duration_minutes: durationMinutes))
        let (data, response) = try await session.data(for: req)
        let statusCode = (response as? HTTPURLResponse)?.statusCode ?? 0
        if let decoded = try? JSONDecoder().decode(GlobalPauseResponse.self, from: data) {
            return decoded
        }
        return GlobalPauseResponse(
            ok: (200...299).contains(statusCode),
            globalPause: GlobalPauseState(paused: paused),
            paused: paused,
            error: (200...299).contains(statusCode) ? nil : "HTTP \(statusCode)"
        )
    }

    func controlMeeting(meetingId: String, action: String, question: String? = nil) async throws -> MeetingControlResponse {
        let url = endpointURL(segments: ["api", "meetings", meetingId, "control"])
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        struct ControlBody: Encodable {
            let action: String
            let question: String?
            let via: String
        }
        req.httpBody = try JSONEncoder().encode(ControlBody(action: action, question: question, via: "mac"))
        let (data, response) = try await session.data(for: req)
        let statusCode = (response as? HTTPURLResponse)?.statusCode ?? 0
        if let decoded = try? JSONDecoder().decode(MeetingControlResponse.self, from: data) {
            return decoded
        }
        return MeetingControlResponse(
            ok: (200...299).contains(statusCode),
            paused: action == "pause" ? true : (action == "resume" ? false : nil),
            status: nil,
            answer: nil,
            error: (200...299).contains(statusCode) ? nil : "HTTP \(statusCode)"
        )
    }

    func sendChiefMessage(text: String) async throws -> ChiefMessageResponse {
        let url = baseURL.appendingPathComponent("api/sessions/chief/message")
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        struct ChiefBody: Encodable {
            let mode: String
            let text: String
            let via: String
        }
        req.httpBody = try JSONEncoder().encode(ChiefBody(mode: "whisper", text: text, via: "mac"))
        let (data, response) = try await session.data(for: req)
        let statusCode = (response as? HTTPURLResponse)?.statusCode ?? 0

        if statusCode == 404 {
            // Smooth fallback to legacy /api/chat if engine hasn't registered /api/sessions/chief/message
            let legacy = try await sendChat(text: text)
            return ChiefMessageResponse(
                ok: legacy.ok,
                message: nil,
                assistantMessage: legacy.assistantMessage,
                replyText: legacy.assistantMessage?.content,
                turnId: nil,
                steered: nil,
                error: legacy.error
            )
        }

        if let decoded = try? JSONDecoder().decode(ChiefMessageResponse.self, from: data) {
            if !(200...299).contains(statusCode) && decoded.ok {
                return ChiefMessageResponse(ok: false, error: decoded.error ?? "HTTP \(statusCode)")
            }
            return decoded
        }
        return ChiefMessageResponse(
            ok: (200...299).contains(statusCode),
            error: (200...299).contains(statusCode) ? nil : "HTTP \(statusCode)"
        )
    }

    // MARK: - Legacy & Compatibility REST API

    func fetchHealth() async -> HealthSnapshot? {
        let url = baseURL.appendingPathComponent("api/status")
        guard let (data, response) = try? await session.data(from: url),
              let http = response as? HTTPURLResponse,
              (200...299).contains(http.statusCode) else {
            return nil
        }
        return try? JSONDecoder().decode(HealthSnapshot.self, from: data)
    }

    func fetchCards() async throws -> [Card] {
        let url = baseURL.appendingPathComponent("api/cards")
        let (data, _) = try await session.data(from: url)
        let decoder = JSONDecoder()
        if let list = try? decoder.decode([Card].self, from: data) {
            return list
        }
        return try decoder.decode(CardsWrapper.self, from: data).cards
    }

    func fetchLedger() async throws -> [LedgerRecord] {
        let url = baseURL.appendingPathComponent("api/ledger")
        let (data, _) = try await session.data(from: url)
        let decoder = JSONDecoder()
        if let list = try? decoder.decode([LedgerRecord].self, from: data) {
            return list
        }
        let wrapped = try decoder.decode(LedgerWrapper.self, from: data)
        return wrapped.ledger ?? wrapped.entries ?? []
    }

    func fetchChat() async throws -> ChatSnapshotResponse {
        let url = baseURL.appendingPathComponent("api/chat")
        let (data, _) = try await session.data(from: url)
        return try JSONDecoder().decode(ChatSnapshotResponse.self, from: data)
    }

    func sendChat(text: String) async throws -> ChatSendResponse {
        let url = baseURL.appendingPathComponent("api/chat")
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        struct ChatBody: Encodable {
            let text: String
            let via: String
        }
        req.httpBody = try JSONEncoder().encode(ChatBody(text: text, via: "mac"))
        let (data, _) = try await session.data(for: req)
        return try JSONDecoder().decode(ChatSendResponse.self, from: data)
    }

    /// P0-01: Includes displayed `payload_sha` and cleanly handles HTTP 409 / superseded responses.
    @discardableResult
    func execute(threadKey: String, choice: String, payloadSha: String?) async throws -> ExecuteResponse {
        let url = baseURL.appendingPathComponent("api/execute")
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let payload = ExecuteRequest(
            threadKey: threadKey,
            choice: choice,
            payloadSha: payloadSha,
            via: "mac"
        )
        req.httpBody = try JSONEncoder().encode(payload)
        let (data, response) = try await session.data(for: req)
        let statusCode = (response as? HTTPURLResponse)?.statusCode ?? 0

        if let decoded = try? JSONDecoder().decode(ExecuteResponse.self, from: data) {
            if statusCode == 409 && decoded.superseded != true {
                return ExecuteResponse(
                    ok: false,
                    deduped: decoded.deduped,
                    superseded: true,
                    collapsed: decoded.collapsed,
                    collapseReason: decoded.collapseReason,
                    ledgerId: decoded.ledgerId,
                    outcome: decoded.outcome,
                    card: decoded.card,
                    error: decoded.error ?? "stale_or_closed_card"
                )
            }
            if !(200...299).contains(statusCode) && statusCode != 409 && decoded.ok {
                return ExecuteResponse(
                    ok: false,
                    deduped: decoded.deduped,
                    superseded: decoded.superseded,
                    collapsed: decoded.collapsed,
                    collapseReason: decoded.collapseReason,
                    ledgerId: decoded.ledgerId,
                    outcome: decoded.outcome,
                    card: decoded.card,
                    error: decoded.error ?? "HTTP \(statusCode)"
                )
            }
            return decoded
        }

        return ExecuteResponse(
            ok: false,
            deduped: nil,
            superseded: statusCode == 409 ? true : nil,
            collapsed: nil,
            collapseReason: nil,
            ledgerId: nil,
            outcome: nil,
            card: nil,
            error: "HTTP \(statusCode)"
        )
    }

    /// P1-12: Inspects HTTP 2xx AND JSON `ok == true` before returning confirmed UndoResponse.
    func undo(ledgerId: String) async throws -> UndoResponse {
        let url = endpointURL(segments: ["api", "undo", ledgerId])
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = Data("{}".utf8)
        let (data, response) = try await session.data(for: req)
        let statusCode = (response as? HTTPURLResponse)?.statusCode ?? 0
        let decoded = try? JSONDecoder().decode(UndoResponse.self, from: data)

        guard (200...299).contains(statusCode) else {
            return UndoResponse(
                ok: false,
                ledger: decoded?.ledger,
                error: decoded?.error ?? "HTTP \(statusCode)"
            )
        }
        guard let decoded else {
            return UndoResponse(ok: false, ledger: nil, error: "Invalid undo response")
        }
        return decoded
    }

    func reportState(_ snapshot: UserStateSnapshot) async throws {
        let url = baseURL.appendingPathComponent("api/state")
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONEncoder().encode(snapshot)
        _ = try await session.data(for: req)
    }

    /// P2-04: Returns `true` ONLY on HTTP 2xx AND JSON `{ "ok": true }`.
    func bookmarkWhisper(meetingId: String, whisper: WhisperEntry) async -> Bool {
        struct BookmarkPayload: Encodable {
            let meeting_id: String
            let whisper_id: Int?
            let text: String
            let topic: String
            let kind: String
            let source_quote: String?
            let talking_points: [String]?
        }
        let body = BookmarkPayload(
            meeting_id: meetingId,
            whisper_id: whisper.entryId,
            text: whisper.text,
            topic: whisper.topic,
            kind: whisper.kind,
            source_quote: whisper.sourceQuote,
            talking_points: whisper.talkingPoints
        )
        guard let encoded = try? JSONEncoder().encode(body) else { return false }

        let candidateURLs = [
            endpointURL(segments: ["api", "meeting", meetingId, "bookmark"]),
            endpointURL(segments: ["api", "meeting", "whisper", "bookmark"])
        ]
        for url in candidateURLs {
            var req = URLRequest(url: url)
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = encoded

            guard let (data, response) = try? await session.data(for: req),
                  let http = response as? HTTPURLResponse else {
                continue
            }
            if http.statusCode == 404 {
                continue
            }
            if (200...299).contains(http.statusCode),
               let ack = try? JSONDecoder().decode(BookmarkAck.self, from: data),
               ack.ok == true {
                return true
            }
            return false
        }
        return false
    }

    /// Convenience overload matching `(meetingId:whisperId:)` returning true ONLY on HTTP 2xx with `ok == true`.
    func bookmarkWhisper(meetingId: String, whisperId: Int?) async -> Bool {
        struct IdOnlyPayload: Encodable {
            let meeting_id: String
            let whisper_id: Int?
        }
        guard let encoded = try? JSONEncoder().encode(IdOnlyPayload(meeting_id: meetingId, whisper_id: whisperId)) else {
            return false
        }

        let candidateURLs = [
            endpointURL(segments: ["api", "meeting", meetingId, "bookmark"]),
            endpointURL(segments: ["api", "meeting", "whisper", "bookmark"])
        ]
        for url in candidateURLs {
            var req = URLRequest(url: url)
            req.httpMethod = "POST"
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = encoded

            guard let (data, response) = try? await session.data(for: req),
                  let http = response as? HTTPURLResponse else {
                continue
            }
            if http.statusCode == 404 {
                continue
            }
            if (200...299).contains(http.statusCode),
               let ack = try? JSONDecoder().decode(BookmarkAck.self, from: data),
               ack.ok == true {
                return true
            }
            return false
        }
        return false
    }

    // MARK: - SSE Event Stream (/api/events with /api/stream fallback)

    func streamEvents(
        onConnectionChanged: @escaping @Sendable (Bool) async -> Void,
        onEvent: @escaping @Sendable (BusEvent) async -> Void
    ) -> Task<Void, Never> {
        Task { [weak self] in
            var retrySeconds: UInt64 = 1
            var preferLegacyStream = false
            while !Task.isCancelled {
                guard let self else { break }
                let path = preferLegacyStream ? "api/stream" : "api/events"
                do {
                    let url = self.baseURL.appendingPathComponent(path)
                    var req = URLRequest(url: url)
                    req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
                    req.timeoutInterval = 3600

                    let (bytes, response) = try await self.session.bytes(for: req)
                    if let http = response as? HTTPURLResponse {
                        if http.statusCode == 404 && !preferLegacyStream {
                            preferLegacyStream = true
                            continue
                        }
                        if !(200...299).contains(http.statusCode) {
                            throw URLError(.badServerResponse)
                        }
                    }

                    retrySeconds = 1
                    await onConnectionChanged(true)

                    var currentEventName: String?
                    for try await rawLine in bytes.lines {
                        if Task.isCancelled { break }
                        let line = rawLine.trimmingCharacters(in: .newlines)
                        if line.hasPrefix(":") { continue }
                        if line.hasPrefix("event:") {
                            currentEventName = line.dropFirst(6).trimmingCharacters(in: .whitespaces)
                            continue
                        }
                        if line.hasPrefix("data:") {
                            let jsonStr = line.dropFirst(5).trimmingCharacters(in: .whitespaces)
                            if let ev = Self.decodeBusEvent(json: jsonStr, fallbackType: currentEventName) {
                                await onEvent(ev)
                            }
                            currentEventName = nil
                        }
                    }
                } catch {
                    // If legacy stream failed, re-probe /api/events on next cycle after backoff
                    if preferLegacyStream && retrySeconds >= 4 {
                        preferLegacyStream = false
                    }
                }
                await onConnectionChanged(false)
                try? await Task.sleep(nanoseconds: retrySeconds * 1_000_000_000)
                retrySeconds = min(15, retrySeconds * 2)
            }
        }
    }

    private static func decodeBusEvent(json: String, fallbackType: String?) -> BusEvent? {
        guard let data = json.data(using: .utf8) else { return nil }
        let decoder = JSONDecoder()
        guard let env = try? decoder.decode(RawBusEnvelope.self, from: data) else {
            return nil
        }
        let kind = env.type ?? fallbackType ?? ""
        switch kind {
        // SuperAgent 3.0 Events
        case "watcher.updated", "watcher.created", "watcher.triggered", "watcher.deleted":
            let list = env.liveWatchers ?? env.liveWatchersSnake ?? env.watchers
            let single = env.watcher ?? env.liveWatcher ?? env.liveWatcherSnake
            let removed: String?
            if kind == "watcher.deleted" || env.deleted == true {
                removed = env.removedId ?? env.removedIdSnake ?? env.watcherId ?? env.watcherIdSnake ?? env.id ?? single?.id
            } else {
                removed = env.removedId ?? env.removedIdSnake
            }
            if single != nil || list != nil || removed != nil {
                return .watcherUpdated(watcher: single, watchers: list, removedId: removed)
            }
            if let topWatcher = try? decoder.decode(LiveWatcher.self, from: data), !topWatcher.id.isEmpty {
                return .watcherUpdated(watcher: topWatcher, watchers: nil, removedId: nil)
            }
            return .watcherUpdated(watcher: nil, watchers: nil, removedId: nil)

        case "connector.updated", "connector.added":
            let list = env.platformConnectors ?? env.platformConnectorsSnake ?? env.connectors
            let single = env.connector ?? env.platformConnector ?? env.platformConnectorSnake
            return .connectorUpdated(connector: single, connectors: list)

        case "autonomy.updated":
            if let state = env.autonomy {
                return .autonomyUpdated(state)
            }
            if let top = try? decoder.decode(AutonomyState.self, from: data),
               (top.hasPaused || top.hasRules || top.hasMarkdown) {
                return .autonomyUpdated(top)
            }
            if let gp = env.globalPause ?? env.globalPauseSnake {
                return .autonomyUpdated(AutonomyState(paused: gp.paused, until: gp.until, hasPaused: true))
            }
            if let paused = env.paused {
                return .autonomyUpdated(AutonomyState(paused: paused, hasPaused: true))
            }
            return nil

        case "knowledge.updated", "knowledge.ingested":
            let summary = env.knowledgeSummary ?? env.knowledgeSummarySnake ?? env.knowledge ?? env.summaryObj
            return .knowledgeUpdated(summary: summary, source: env.source)

        // Ghost Lark 2.0 Events
        case "session.updated":
            if let session = env.session ?? (try? decoder.decode(SessionSummary.self, from: data)) {
                return .sessionUpdated(session)
            }
            return nil
        case "message.created", "message.updated":
            if let msg = env.sessionMessage {
                return .sessionMessage(sessionKey: env.sessionKey ?? msg.sessionKey, message: msg)
            }
            return nil
        case "matter.updated":
            if let matter = env.matter ?? (try? decoder.decode(Matter.self, from: data)) {
                return .matterUpdated(matter)
            }
            return nil
        case "matter.countdown":
            guard let mid = env.matterId else { return nil }
            let endsAt = env.countdownEndsAt ?? (Date().timeIntervalSince1970 * 1000 + (env.remainingMs ?? 0))
            let remMs = env.remainingMs ?? max(0, endsAt - Date().timeIntervalSince1970 * 1000)
            return .matterCountdown(matterId: mid, sessionKey: env.sessionKey, countdownEndsAt: endsAt, remainingMs: remMs)
        case "lane.status":
            let lanes = env.activeLanes ?? env.activeLanesSnake ?? env.lanes ?? []
            return .laneStatus(lanes)
        case "trace.event":
            if let trace = env.event ?? (try? decoder.decode(TraceEvent.self, from: data)) {
                return .traceEvent(trace)
            }
            return nil
        case "delegation.updated":
            if let gp = env.globalPause ?? env.globalPauseSnake {
                return .delegationUpdated(gp)
            }
            if let paused = env.paused {
                return .delegationUpdated(GlobalPauseState(paused: paused))
            }
            return nil
        case "whisper":
            if let whisper = env.whisper ?? (try? decoder.decode(WhisperEntry.self, from: data)), !whisper.text.isEmpty {
                return .whisper(meetingId: env.meetingId ?? whisper.meetingId, whisper: whisper)
            }
            return nil
        case "badge":
            // Prioritize top-level 2.0 badge fields over legacy 4-field `counts` so global_paused & meeting_paused are NEVER clobbered!
            let topLevel = try? decoder.decode(BadgeCounts.self, from: data)
            let nested = env.badge ?? env.counts
            if let top = topLevel, top.hasAnyField {
                let merged = nested.map { top.merging(fallback: $0) } ?? top
                return .badge(merged)
            }
            if let nested {
                return .badge(nested)
            }
            return nil

        // Legacy Events
        case "card.upsert":
            guard let card = env.card else { return nil }
            return .cardUpsert(card)
        case "card.state":
            guard let key = env.threadKey, let state = env.state else { return nil }
            return .cardState(threadKey: key, state: state, reason: env.reason, outcome: env.outcome)
        case "ledger.update":
            guard let ledger = env.ledger else { return nil }
            return .ledgerUpdate(ledger)
        case "ear.status":
            return .earStatus(meetingId: env.meetingId, ok: env.ok ?? true, alert: env.alert)
        case "twin.message":
            guard let msg = env.message else { return nil }
            return .twinMessage(msg)
        case "twin.chunk":
            return .twinChunk(sessionKey: env.sessionKey, chunk: env.chunk ?? "", done: env.done ?? false)
        case "job.update":
            guard let job = env.job else { return nil }
            return .jobUpdate(job)
        case "memory.updated":
            return .memoryUpdated
        default:
            return nil
        }
    }

    /// Hand-to-AI on Mac: opens Terminal.app running `codex resume <threadId>` (inside worktree when provided).
    static func openCodexResumeInTerminal(threadId: String, worktree: String?) {
        let escapedThread = shellQuote(threadId)
        let command: String
        if let wt = worktree, !wt.isEmpty {
            command = "cd \(shellQuote(wt)) && codex resume \(escapedThread)"
        } else {
            command = "codex resume \(escapedThread)"
        }
        openCommandInTerminal(command: command, cwd: nil)
    }

    /// Opens Terminal.app and executes an arbitrary shell command (optionally inside `cwd`).
    static func openCommandInTerminal(command: String, cwd: String?) {
        let trimmedCmd = command.trimmingCharacters(in: .whitespacesAndNewlines)
        let fullCommand: String
        if let dir = cwd?.trimmingCharacters(in: .whitespacesAndNewlines), !dir.isEmpty {
            if trimmedCmd.isEmpty {
                fullCommand = "cd \(shellQuote(dir))"
            } else if trimmedCmd.hasPrefix("cd ") {
                fullCommand = trimmedCmd
            } else {
                fullCommand = "cd \(shellQuote(dir)) && \(trimmedCmd)"
            }
        } else {
            fullCommand = trimmedCmd
        }
        guard !fullCommand.isEmpty else { return }

        let appleScriptCmd = fullCommand
            .replacingOccurrences(of: "\\", with: "\\\\")
            .replacingOccurrences(of: "\"", with: "\\\"")
        let script = """
        tell application "Terminal"
            activate
            do script "\(appleScriptCmd)"
        end tell
        """
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
        process.arguments = ["-e", script]
        try? process.run()
    }

    private static func shellQuote(_ value: String) -> String {
        "'" + value.replacingOccurrences(of: "'", with: "'\\''") + "'"
    }
}
