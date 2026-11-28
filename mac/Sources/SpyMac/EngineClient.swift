import Foundation

// MARK: - API Models (matching engine/src/types.ts)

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
    let id: String?
    let op: String?
    let undone: Bool?
    let irreversible: Bool?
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
        guard outcome == "ok" || outcome == "partial_undone" || outcome == "failed" || outcome == "unknown" else {
            return false
        }
        return undo?.contains(where: { !($0.undone ?? false) && !($0.irreversible ?? false) }) ?? false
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

struct HealthSnapshot: Codable, Sendable {
    let ok: Bool?
    let earAlert: Bool?
    let earAlertMessage: String?
    let earStatus: EarStatusSnapshot?
    let earStatusByMeeting: [String: EarStatusSnapshot]?
    let badge: BadgeCounts?
    let delivery: DeliverySettings?
    let meeting: MeetingSettings?

    enum CodingKeys: String, CodingKey {
        case ok
        case earAlert = "ear_alert"
        case earAlertMessage = "ear_alert_message"
        case earStatus = "ear_status"
        case earStatusByMeeting = "ear_status_by_meeting"
        case badge
        case delivery
        case meeting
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

    func fetchHealth() async -> HealthSnapshot? {
        let url = baseURL.appendingPathComponent("api/health")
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
        let escaped = ledgerId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? ledgerId
        let url = baseURL.appendingPathComponent("api/undo/\(escaped)")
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
        guard let encoded = try? JSONEncoder().encode(body) else { return false }
        req.httpBody = encoded

        guard let (data, response) = try? await session.data(for: req),
              let http = response as? HTTPURLResponse,
              (200...299).contains(http.statusCode),
              let ack = try? JSONDecoder().decode(BookmarkAck.self, from: data),
              ack.ok == true else {
            return false
        }
        return true
    }

    /// Convenience overload matching `(meetingId:whisperId:)` returning true ONLY on HTTP 2xx with `ok == true`.
    func bookmarkWhisper(meetingId: String, whisperId: Int?) async -> Bool {
        let escaped = meetingId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? meetingId
        let url = baseURL.appendingPathComponent("api/meeting/\(escaped)/bookmark")
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        struct IdOnlyPayload: Encodable {
            let whisper_id: Int?
        }
        guard let encoded = try? JSONEncoder().encode(IdOnlyPayload(whisper_id: whisperId)) else {
            return false
        }
        req.httpBody = encoded

        guard let (data, response) = try? await session.data(for: req),
              let http = response as? HTTPURLResponse,
              (200...299).contains(http.statusCode),
              let ack = try? JSONDecoder().decode(BookmarkAck.self, from: data),
              ack.ok == true else {
            return false
        }
        return true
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
