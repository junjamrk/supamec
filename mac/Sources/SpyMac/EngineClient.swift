import Foundation

// MARK: - API Models (matching engine/src/types.ts)

struct CardButton: Codable, Sendable, Identifiable {
    let id: String
    let label: String
    let primary: Bool?
    let style: String?
    let action: String?

    var isPrimary: Bool {
        (primary ?? false) || style == "primary"
    }
}

struct CardDetail: Codable, Sendable {
    let scenario: String?
    let draft: String?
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

struct WhisperEntry: Codable, Sendable, Identifiable {
    let entryId: Int?
    let meetingId: String
    let kind: String
    let icon: String
    let text: String
    let sourceQuote: String?
    let topic: String
    let confidence: Double
    let latencyMs: Double
    var bookmarked: Bool?
    let createdAt: Double

    var id: String {
        if let entryId { return "\(meetingId)-\(entryId)" }
        return "\(meetingId)-\(createdAt)-\(topic)"
    }

    enum CodingKeys: String, CodingKey {
        case entryId = "id"
        case meetingId = "meeting_id"
        case kind
        case icon
        case text
        case sourceQuote = "source_quote"
        case topic
        case confidence
        case latencyMs = "latency_ms"
        case bookmarked
        case createdAt = "created_at"
    }
}

struct BadgeCounts: Codable, Sendable, Equatable {
    let needsYou: Int
    let fyi: Int
    let interrupt: Int
    let earAlert: Bool

    static let empty = BadgeCounts(needsYou: 0, fyi: 0, interrupt: 0, earAlert: false)

    enum CodingKeys: String, CodingKey {
        case needsYou = "needs_you"
        case fyi
        case interrupt
        case earAlert = "ear_alert"
    }
}

struct UndoDescriptorStub: Codable, Sendable {
    let op: String?
}

struct LedgerRecord: Codable, Sendable, Identifiable {
    let id: String
    let threadKey: String
    let choice: String
    let via: String
    let decidedAt: Double
    let executedAt: Double?
    let outcome: String
    let undo: [UndoDescriptorStub]?

    var canUndo: Bool {
        outcome == "ok" && !(undo?.isEmpty ?? true)
    }

    enum CodingKeys: String, CodingKey {
        case id
        case threadKey = "thread_key"
        case choice
        case via
        case decidedAt = "decided_at"
        case executedAt = "executed_at"
        case outcome
        case undo
    }
}

struct UserStateSnapshot: Codable, Sendable, Equatable {
    let idle: Double
    let frontApp: String
    let micBusy: Bool
    let locked: Bool
    let focus: String
    let inMeeting: Bool
    let updatedAt: Int64

    enum CodingKeys: String, CodingKey {
        case idle
        case frontApp = "front_app"
        case micBusy = "mic_busy"
        case locked
        case focus
        case inMeeting = "in_meeting"
        case updatedAt = "updated_at"
    }
}

struct ExecuteRequest: Codable, Sendable {
    let threadKey: String
    let choice: String
    let via: String

    enum CodingKeys: String, CodingKey {
        case threadKey = "thread_key"
        case choice
        case via
    }
}

struct ExecuteResponse: Codable, Sendable {
    let ok: Bool
    let deduped: Bool?
    let collapsed: Bool?
    let collapseReason: String?
    let ledgerId: String?
    let outcome: String?
    let card: Card?
    let error: String?

    enum CodingKeys: String, CodingKey {
        case ok
        case deduped
        case collapsed
        case collapseReason = "collapse_reason"
        case ledgerId = "ledger_id"
        case outcome
        case card
        case error
    }
}

enum BusEvent: Sendable {
    case cardUpsert(Card)
    case cardState(threadKey: String, state: String, reason: String?, outcome: String?)
    case whisper(meetingId: String, whisper: WhisperEntry)
    case badge(BadgeCounts)
    case ledgerUpdate(LedgerRecord)
    case earStatus(meetingId: String?, ok: Bool, alert: String?)
}

private struct RawBusEnvelope: Decodable {
    let type: String?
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

    enum CodingKeys: String, CodingKey {
        case type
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
    }
}

private struct CardsWrapper: Decodable {
    let cards: [Card]
}

private struct LedgerWrapper: Decodable {
    let ledger: [LedgerRecord]?
    let entries: [LedgerRecord]?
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

    @discardableResult
    func execute(threadKey: String, choice: String) async throws -> ExecuteResponse {
        let url = baseURL.appendingPathComponent("api/execute")
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        let payload = ExecuteRequest(threadKey: threadKey, choice: choice, via: "mac")
        req.httpBody = try JSONEncoder().encode(payload)
        let (data, _) = try await session.data(for: req)
        return try JSONDecoder().decode(ExecuteResponse.self, from: data)
    }

    func undo(ledgerId: String) async throws {
        let escaped = ledgerId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? ledgerId
        let url = baseURL.appendingPathComponent("api/undo/\(escaped)")
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = Data("{}".utf8)
        _ = try await session.data(for: req)
    }

    func reportState(_ snapshot: UserStateSnapshot) async throws {
        let url = baseURL.appendingPathComponent("api/state")
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONEncoder().encode(snapshot)
        _ = try await session.data(for: req)
    }

    func bookmarkWhisper(meetingId: String, whisper: WhisperEntry) async throws {
        let escaped = meetingId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? meetingId
        let url = baseURL.appendingPathComponent("api/meeting/\(escaped)/bookmark")
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        struct BookmarkPayload: Encodable {
            let whisper_id: Int?
            let text: String
            let topic: String
            let kind: String
            let source_quote: String?
        }
        let body = BookmarkPayload(
            whisper_id: whisper.entryId,
            text: whisper.text,
            topic: whisper.topic,
            kind: whisper.kind,
            source_quote: whisper.sourceQuote
        )
        req.httpBody = try JSONEncoder().encode(body)
        _ = try await session.data(for: req)
    }

    func streamEvents(
        onConnectionChanged: @escaping @Sendable (Bool) async -> Void,
        onEvent: @escaping @Sendable (BusEvent) async -> Void
    ) -> Task<Void, Never> {
        Task { [weak self] in
            var retrySeconds: UInt64 = 1
            while !Task.isCancelled {
                guard let self else { break }
                do {
                    let url = self.baseURL.appendingPathComponent("api/stream")
                    var req = URLRequest(url: url)
                    req.setValue("text/event-stream", forHTTPHeaderField: "Accept")
                    req.timeoutInterval = 3600

                    let (bytes, response) = try await self.session.bytes(for: req)
                    if let http = response as? HTTPURLResponse, !(200...299).contains(http.statusCode) {
                        throw URLError(.badServerResponse)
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
                    // Reconnect with exponential backoff
                }
                await onConnectionChanged(false)
                try? await Task.sleep(nanoseconds: retrySeconds * 1_000_000_000)
                retrySeconds = min(15, retrySeconds * 2)
            }
        }
    }

    private static func decodeBusEvent(json: String, fallbackType: String?) -> BusEvent? {
        guard let data = json.data(using: .utf8),
              let env = try? JSONDecoder().decode(RawBusEnvelope.self, from: data) else {
            return nil
        }
        let kind = env.type ?? fallbackType ?? ""
        switch kind {
        case "card.upsert":
            guard let card = env.card else { return nil }
            return .cardUpsert(card)
        case "card.state":
            guard let key = env.threadKey, let state = env.state else { return nil }
            return .cardState(threadKey: key, state: state, reason: env.reason, outcome: env.outcome)
        case "whisper":
            guard let whisper = env.whisper else { return nil }
            return .whisper(meetingId: env.meetingId ?? whisper.meetingId, whisper: whisper)
        case "badge":
            guard let counts = env.counts else { return nil }
            return .badge(counts)
        case "ledger.update":
            guard let ledger = env.ledger else { return nil }
            return .ledgerUpdate(ledger)
        case "ear.status":
            return .earStatus(meetingId: env.meetingId, ok: env.ok ?? true, alert: env.alert)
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
        let appleScriptCmd = command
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
