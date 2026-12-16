import AppKit
import Foundation
import SwiftUI

enum GlanceSection: String, CaseIterable, Identifiable {
    case glance = "随身驾驶舱"
    case sent = "全部账本"

    var id: String { rawValue }
}

/// Unified compact receipt item surfaced in the SuperAgent cockpit glance feed.
struct AutoReceiptItem: Identifiable, Sendable {
    let id: String
    let title: String
    let subtitle: String
    let sessionKey: String
    let ledgerId: String?
    let canUndo: Bool
    let isUndone: Bool
    let updatedAt: Double
}

@MainActor
final class SpyStore: ObservableObject {
    // SuperAgent 3.0 Live State
    @Published var identity: IdentityInfo?
    @Published var userAvatarImage: NSImage?
    @Published var liveWatchersById: [String: LiveWatcher] = [:]
    @Published var connectorsById: [String: PlatformConnector] = [:]
    @Published var autonomy: AutonomyState = .empty
    @Published var knowledgeSummary: KnowledgeSummary = .empty
    @Published var recentHandledMatters: [Matter] = []
    @Published var isIngestingKnowledge: Bool = false

    // Ghost Lark 2.0 Live State
    @Published var sessionsByKey: [String: SessionSummary] = [:]
    @Published var mattersById: [String: Matter] = [:]
    @Published var activeLanes: [ActiveLaneStatus] = []
    @Published var globalPause: GlobalPauseState = GlobalPauseState(paused: false)
    @Published var capabilities: FourCapabilities?
    @Published var activeMeetingId: String?
    @Published var meetingPaused: Bool = false
    @Published var chiefQuickMessages: [SessionMessage] = []
    @Published var chiefStreamingText: String = ""
    @Published var chiefStreamingStep: String = ""
    @Published var isSendingChief: Bool = false
    @Published var selectedSection: GlanceSection = .glance

    // Legacy & Shared State
    @Published var cardsByKey: [String: Card] = [:]
    @Published var ledger: [LedgerRecord] = []
    @Published var twinMessages: [TwinChatMessage] = []
    @Published var activeJobs: [ActiveJobSummary] = []
    @Published var twinStreamingText: String = ""
    @Published var badge: BadgeCounts = .empty
    @Published var earAlert: String?
    @Published var isConnected: Bool = false
    @Published var statusToast: String?
    @Published var readCapabilities: ReadCapabilityProbe?
    @Published var labels: [String: String] = [:]

    var effectiveCapabilities: FourCapabilities {
        if let caps = capabilities {
            return caps
        }
        if let legacy = readCapabilities {
            return FourCapabilities.fromLegacy(legacy)
        }
        return FourCapabilities(
            feishuUser: ReadCapabilityCheck(ok: isConnected, detail: isConnected ? "待探测" : "未连接引擎"),
            feishuBot: ReadCapabilityCheck(ok: false, detail: "等待状态"),
            bytedcli: ReadCapabilityCheck(ok: false, detail: "等待状态"),
            codex: ReadCapabilityCheck(ok: isConnected, detail: isConnected ? "待命" : "未连接引擎")
        )
    }

    var activeWatchers: [LiveWatcher] {
        liveWatchersById.values
            .filter { $0.isActive }
            .sorted { $0.updatedAt > $1.updatedAt }
    }

    var enabledConnectors: [PlatformConnector] {
        connectorsById.values
            .filter { $0.enabled }
            .sorted { $0.displayName < $1.displayName }
    }

    var knowledgeDisplayCount: Int {
        knowledgeSummary.sourceCount > 0 ? knowledgeSummary.sourceCount : knowledgeSummary.nodeCount
    }

    var sortedMatters: [Matter] {
        mattersById.values.sorted { a, b in
            let prioRank: (String) -> Int = { p in
                switch p {
                case "interrupt": return 0
                case "briefing": return 1
                default: return 2
                }
            }
            if prioRank(a.priority) != prioRank(b.priority) {
                return prioRank(a.priority) < prioRank(b.priority)
            }
            return a.updatedAt > b.updatedAt
        }
    }

    var delayedMatters: [Matter] {
        sortedMatters
            .filter { $0.isDelayedCountdown }
            .sorted { ($0.countdownEndsAt ?? Double.greatestFiniteMagnitude) < ($1.countdownEndsAt ?? Double.greatestFiniteMagnitude) }
    }

    var needsYouMatters: [Matter] {
        sortedMatters.filter { $0.isNeedsYou }
    }

    /// Combines latest auto-handled matters (`recentHandledMatters`) with recent `ledger` receipts (deduped by ledgerId).
    var recentAutoReceipts: [AutoReceiptItem] {
        var items: [AutoReceiptItem] = []
        var seenLedgerIds: Set<String> = []
        let ledgerById = Dictionary(uniqueKeysWithValues: ledger.map { ($0.id, $0) })

        for matter in recentHandledMatters {
            let lid = matter.ledgerId
            let matchingLedger = lid.flatMap { ledgerById[$0] }
            if let lid, !lid.isEmpty {
                seenLedgerIds.insert(lid)
            }
            let isUndone = matter.status == "undone" || matchingLedger?.outcome == "undone"
            let canUndo = !isUndone && (matchingLedger?.canUndo ?? (matter.canUndo && (lid?.isEmpty == false)))
            let header = matter.originTitle.isEmpty ? matter.title : "\(matter.originTitle) · \(matter.title)"
            let detail = !matter.draftText.isEmpty ? matter.draftText : matter.judgment
            items.append(
                AutoReceiptItem(
                    id: "matter-receipt-\(matter.id)",
                    title: header,
                    subtitle: detail.isEmpty ? (isUndone ? "已撤回" : "已自动办完") : detail,
                    sessionKey: matter.originSessionKey,
                    ledgerId: lid,
                    canUndo: canUndo,
                    isUndone: isUndone,
                    updatedAt: matter.updatedAt
                )
            )
        }

        for entry in ledger.prefix(12) {
            if seenLedgerIds.contains(entry.id) { continue }
            let isUndone = entry.outcome == "undone"
            let sessionKey: String = {
                if entry.threadKey.hasPrefix("matter:") {
                    let mid = String(entry.threadKey.dropFirst("matter:".count))
                    if let m = mattersById[mid] { return m.originSessionKey }
                }
                return "chief"
            }()
            let ruleSuffix = entry.ruleSummary.map { " · \($0)" } ?? ""
            items.append(
                AutoReceiptItem(
                    id: "ledger-receipt-\(entry.id)",
                    title: entry.displayTitle(cards: cardsByKey, matters: mattersById),
                    subtitle: "\(entry.via) · \(entry.outcome)\(ruleSuffix)",
                    sessionKey: sessionKey,
                    ledgerId: entry.id,
                    canUndo: entry.canUndo,
                    isUndone: isUndone,
                    updatedAt: entry.executedAt ?? entry.decidedAt
                )
            )
        }

        return items.sorted { $0.updatedAt > $1.updatedAt }
    }

    var legacyNeedsYouCards: [Card] {
        guard mattersById.isEmpty else { return [] }
        return sortedCards.filter {
            ($0.channel == "interrupt" || $0.channel == "decide") && $0.state == "open"
        }
    }

    var sortedCards: [Card] {
        cardsByKey.values.sorted { a, b in
            let rank: (String) -> Int = { ch in
                switch ch {
                case "interrupt": return 0
                case "decide": return 1
                case "digest": return 2
                default: return 3
                }
            }
            if rank(a.channel) != rank(b.channel) {
                return rank(a.channel) < rank(b.channel)
            }
            return (a.updatedAt ?? 0) > (b.updatedAt ?? 0)
        }
    }

    var liveMeetingSession: SessionSummary? {
        sessionsByKey.values
            .filter { $0.isLiveMeeting }
            .sorted { $0.lastActivityAt > $1.lastActivityAt }
            .first
    }

    var isInLiveMeeting: Bool {
        if liveMeetingSession != nil { return true }
        if let mid = activeMeetingId, !mid.isEmpty { return true }
        if badge.hasInMeeting && badge.inMeeting { return true }
        return false
    }

    var effectiveActiveMeetingId: String {
        if let live = liveMeetingSession { return live.meetingId }
        if let mid = activeMeetingId, !mid.isEmpty { return mid }
        if let mid = badge.activeMeetingId, !mid.isEmpty { return mid }
        return "current"
    }

    var effectiveMeetingPaused: Bool {
        if let live = liveMeetingSession {
            return live.isMeetingPaused || meetingPaused
        }
        return meetingPaused
    }

    var isGloballyPaused: Bool {
        autonomy.paused || globalPause.paused
    }

    var unreadNeedsYouCount: Int {
        max(badge.needsYou, needsYouMatters.count + legacyNeedsYouCards.count)
    }

    var delayedCount: Int {
        max(badge.delayedCount, delayedMatters.count)
    }

    var hasEarAlert: Bool {
        earAlert != nil || badge.earAlert
    }

    var runningJobs: [ActiveJobSummary] {
        activeJobs.filter { $0.state == "running" || $0.state == "queued" }
    }

    func applyBootstrap(_ snap: BootstrapStateResponse) {
        if let idInfo = snap.identity {
            identity = idInfo
        }
        if let caps = snap.capabilities {
            capabilities = caps
        }
        if let auto = snap.autonomy {
            autonomy = auto.merging(fallback: autonomy)
            globalPause = GlobalPauseState(paused: auto.paused, until: auto.until ?? globalPause.until)
        } else if let gp = snap.globalPause {
            globalPause = gp
            autonomy = AutonomyState(
                paused: gp.paused,
                until: gp.until,
                rules: autonomy.rules,
                markdown: autonomy.markdown,
                hasPaused: true,
                hasRules: autonomy.hasRules,
                hasMarkdown: autonomy.hasMarkdown
            )
        }
        liveWatchersById = Dictionary(uniqueKeysWithValues: snap.liveWatchers.map { ($0.id, $0) })
        connectorsById = Dictionary(uniqueKeysWithValues: snap.connectors.map { ($0.id, $0) })
        if let ks = snap.knowledgeSummary {
            knowledgeSummary = ks
        }
        activeLanes = snap.activeLanes
        sessionsByKey = Dictionary(uniqueKeysWithValues: snap.sessions.map { ($0.sessionKey, $0) })
        mattersById = Dictionary(uniqueKeysWithValues: snap.openMatters.map { ($0.id, $0) })
        recentHandledMatters = snap.recentHandledMatters
        if !snap.labels.isEmpty {
            labels.merge(snap.labels) { _, new in new }
        }
        if let b = snap.badge {
            badge = b.merging(fallback: badge)
            if snap.autonomy == nil && snap.globalPause == nil && b.hasGlobalPaused {
                globalPause = GlobalPauseState(paused: b.globalPaused, until: globalPause.until)
                autonomy = AutonomyState(
                    paused: b.globalPaused,
                    until: globalPause.until,
                    rules: autonomy.rules,
                    markdown: autonomy.markdown,
                    hasPaused: true,
                    hasRules: autonomy.hasRules,
                    hasMarkdown: autonomy.hasMarkdown
                )
            }
            if snap.meetingPaused == nil && b.hasMeetingPaused {
                meetingPaused = b.meetingPaused
            }
        }
        if let mid = snap.activeMeetingId, !mid.isEmpty {
            activeMeetingId = mid
        } else if let live = liveMeetingSession {
            activeMeetingId = live.meetingId
        } else if snap.inMeeting == false {
            activeMeetingId = nil
        }
        if let mp = snap.meetingPaused {
            meetingPaused = mp
        } else if let live = liveMeetingSession {
            meetingPaused = live.isMeetingPaused
        }
    }

    func applyWatcherEvent(watcher: LiveWatcher?, watchers: [LiveWatcher]?, removedId: String?) {
        if let list = watchers {
            liveWatchersById = Dictionary(uniqueKeysWithValues: list.map { ($0.id, $0) })
        }
        if let removed = removedId, !removed.isEmpty {
            liveWatchersById.removeValue(forKey: removed)
        }
        if let single = watcher {
            if single.status == "cancelled" || single.status == "expired" {
                liveWatchersById[single.id] = single
            } else {
                liveWatchersById[single.id] = single
            }
        }
    }

    func applyConnectorEvent(connector: PlatformConnector?, connectors: [PlatformConnector]?) {
        if let list = connectors {
            connectorsById = Dictionary(uniqueKeysWithValues: list.map { ($0.id, $0) })
        }
        if let single = connector {
            connectorsById[single.id] = single
        }
    }

    func applyAutonomyEvent(_ state: AutonomyState) {
        let merged = state.merging(fallback: autonomy)
        autonomy = merged
        globalPause = GlobalPauseState(paused: merged.paused, until: merged.until)
    }

    func applyKnowledgeEvent(summary: KnowledgeSummary?, source: KnowledgeSourceSummary?) {
        if let summary {
            knowledgeSummary = summary
            return
        }
        if let source {
            var updatedSources = knowledgeSummary.recentSources.filter { $0.id != source.id }
            updatedSources.insert(source, at: 0)
            let isNew = !knowledgeSummary.recentSources.contains(where: { $0.id == source.id })
            knowledgeSummary = KnowledgeSummary(
                sourceCount: isNew ? knowledgeSummary.sourceCount + 1 : max(knowledgeSummary.sourceCount, updatedSources.count),
                nodeCount: knowledgeSummary.nodeCount + (isNew ? source.nodeCount : 0),
                recentSources: Array(updatedSources.prefix(12))
            )
        }
    }

    func upsertSession(_ session: SessionSummary) {
        sessionsByKey[session.sessionKey] = session
        if session.kind == "meeting" {
            if session.subkind == "live" {
                activeMeetingId = session.meetingId
                meetingPaused = false
            } else if session.subkind == "paused" {
                activeMeetingId = session.meetingId
                meetingPaused = true
            } else if session.subkind == "ended" && activeMeetingId == session.meetingId {
                activeMeetingId = nil
                meetingPaused = false
            }
        }
    }

    func upsertMatter(_ matter: Matter) {
        if matter.status == "sent" || matter.status == "undone" || matter.status == "auto_handled" {
            mattersById.removeValue(forKey: matter.id)
            if let idx = recentHandledMatters.firstIndex(where: { $0.id == matter.id }) {
                recentHandledMatters[idx] = matter
            } else {
                recentHandledMatters.insert(matter, at: 0)
                if recentHandledMatters.count > 24 {
                    recentHandledMatters = Array(recentHandledMatters.prefix(24))
                }
            }
        } else if matter.status == "dismissed" || matter.status == "closed" {
            mattersById.removeValue(forKey: matter.id)
        } else {
            mattersById[matter.id] = matter
        }
    }

    func updateMatterCountdown(matterId: String, countdownEndsAt: Double) {
        if var m = mattersById[matterId] {
            m.countdownEndsAt = countdownEndsAt
            if m.status != "delayed_countdown" {
                m.status = "delayed_countdown"
            }
            mattersById[matterId] = m
        }
    }

    func appendChiefSessionMessage(_ msg: SessionMessage) {
        guard msg.sessionKey == "chief" else { return }
        let isUserRole = msg.role == "chief_user" || msg.role == "whisper_user" || msg.role == "user"
        let isAssistantRole = msg.role == "chief_twin" || msg.role == "whisper_twin" || msg.role == "chief_briefing" || msg.role == "assistant"
        let normalizedContent = msg.content.trimmingCharacters(in: .whitespacesAndNewlines)

        if let idx = chiefQuickMessages.firstIndex(where: { $0.id == msg.id }) {
            chiefQuickMessages[idx] = msg
        } else if isUserRole && !msg.id.hasPrefix("local-"),
                  let localIdx = chiefQuickMessages.lastIndex(where: { existing in
                      existing.id.hasPrefix("local-")
                          && existing.content.trimmingCharacters(in: .whitespacesAndNewlines) == normalizedContent
                          && abs(existing.createdAt - msg.createdAt) < 30_000
                  }) {
            chiefQuickMessages[localIdx] = msg
        } else if isAssistantRole && !msg.id.hasPrefix("reply-"),
                  let tempReplyIdx = chiefQuickMessages.lastIndex(where: { existing in
                      existing.id.hasPrefix("reply-")
                          && existing.content.trimmingCharacters(in: .whitespacesAndNewlines) == normalizedContent
                          && abs(existing.createdAt - msg.createdAt) < 30_000
                  }) {
            chiefQuickMessages[tempReplyIdx] = msg
        } else if let dupIdx = chiefQuickMessages.lastIndex(where: { existing in
            existing.role == msg.role
                && existing.content.trimmingCharacters(in: .whitespacesAndNewlines) == normalizedContent
                && abs(existing.createdAt - msg.createdAt) < 2_000
        }) {
            chiefQuickMessages[dupIdx] = msg
        } else {
            chiefQuickMessages.append(msg)
            if chiefQuickMessages.count > 12 {
                chiefQuickMessages = Array(chiefQuickMessages.suffix(12))
            }
        }
        if isAssistantRole {
            chiefStreamingText = ""
            twinStreamingText = ""
            chiefStreamingStep = ""
            isSendingChief = false
        }
    }

    func handleTraceEvent(_ trace: TraceEvent) {
        guard trace.sessionKey == "chief" else { return }
        switch trace.kind {
        case "turn_start":
            isSendingChief = true
            chiefStreamingText = ""
            chiefStreamingStep = trace.title ?? "主分身正在思考…"
        case "preliminary_judgment":
            if let text = trace.content, !text.isEmpty {
                chiefStreamingStep = "初步判断：\(text)"
            }
        case "tool_start":
            chiefStreamingStep = trace.title ?? "正在调用 \(trace.toolName ?? "工具")…"
        case "reasoning_delta", "draft_delta":
            if let chunk = trace.content, !chunk.isEmpty {
                chiefStreamingText += chunk
            }
        case "turn_end", "error":
            isSendingChief = false
            chiefStreamingText = ""
            twinStreamingText = ""
            chiefStreamingStep = ""
        default:
            break
        }
    }

    func upsertCard(_ card: Card) {
        cardsByKey[card.threadKey] = card
    }

    func updateCardState(threadKey: String, state: String) {
        if var card = cardsByKey[threadKey] {
            card.state = state
            cardsByKey[threadKey] = card
        }
    }

    func upsertLedger(_ entry: LedgerRecord) {
        if let idx = ledger.firstIndex(where: { $0.id == entry.id }) {
            ledger[idx] = entry
        } else {
            ledger.insert(entry, at: 0)
        }
    }

    func appendTwinMessage(_ msg: TwinChatMessage) {
        guard msg.sessionKey == "twin:chief" || msg.sessionKey == "chief" else { return }
        if !twinMessages.contains(where: { $0.id == msg.id }) {
            twinMessages.append(msg)
        }
        if msg.role == "assistant" && msg.via != "routine" {
            twinStreamingText = ""
            chiefStreamingText = ""
            isSendingChief = false
        }
    }

    func upsertJob(_ job: ActiveJobSummary) {
        if let idx = activeJobs.firstIndex(where: { $0.id == job.id }) {
            activeJobs[idx] = job
        } else {
            activeJobs.insert(job, at: 0)
        }
    }
}

@MainActor
final class MenuPopoverController: NSObject {
    private let statusItem: NSStatusItem
    private let popover: NSPopover
    private let store: SpyStore
    private let engineURL: URL

    init(
        store: SpyStore,
        engineURL: URL,
        onOpenGhostLark: @escaping @MainActor (String?) -> Void,
        onOpenView: @escaping @MainActor (String) -> Void,
        onApproveMatter: @escaping @MainActor (Matter) -> Void,
        onTuneAutonomyAskFirst: @escaping @MainActor (Matter) -> Void,
        onActMatter: @escaping @MainActor (String, String) -> Void,
        onToggleAutonomyPause: @escaping @MainActor (Bool) -> Void,
        onManageWatcher: @escaping @MainActor (String, String) -> Void,
        onControlMeeting: @escaping @MainActor (String, String) -> Void,
        onSendChiefMessage: @escaping @MainActor (String) -> Void,
        onIngestKnowledge: @escaping @MainActor (String) -> Void,
        onExecute: @escaping @MainActor (String, String, String?) -> Void,
        onUndo: @escaping @MainActor (String) -> Void,
        onRefresh: @escaping @MainActor () -> Void
    ) {
        self.store = store
        self.engineURL = engineURL
        self.statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        self.popover = NSPopover()
        super.init()

        let closeAndOpenWindow: @MainActor (String?) -> Void = { [weak self] sessionKey in
            self?.popover.performClose(nil)
            onOpenGhostLark(sessionKey)
        }

        _ = onOpenView

        let rootView = MinimalMenuPopoverView(
            store: store,
            engineURL: engineURL,
            onOpenMainWindow: closeAndOpenWindow,
            onSendChiefMessage: onSendChiefMessage
        )
        popover.contentViewController = NSHostingController(rootView: rootView)
        popover.behavior = .transient
        popover.contentSize = NSSize(width: 340, height: 184)

        if let button = statusItem.button {
            button.target = self
            button.action = #selector(togglePopover(_:))
        }
        updateStatusBarAppearance()
    }

    func updateStatusBarAppearance() {
        guard let button = statusItem.button else { return }
        let isAlert = store.hasEarAlert
        let needsCount = store.unreadNeedsYouCount
        let delayedCount = store.delayedCount
        let watcherCount = store.activeWatchers.count
        let inMeeting = store.isInLiveMeeting
        let paused = store.isGloballyPaused

        let symbolName: String
        if isAlert {
            symbolName = "exclamationmark.triangle.fill"
        } else if inMeeting {
            symbolName = store.effectiveMeetingPaused ? "mic.slash.circle.fill" : "waveform.circle.fill"
        } else if paused {
            symbolName = "pause.circle.fill"
        } else {
            symbolName = "sparkles"
        }

        if let img = NSImage(systemSymbolName: symbolName, accessibilityDescription: "SupaMec SuperAgent") {
            img.isTemplate = !(isAlert || inMeeting)
            button.image = img
        }
        if isAlert {
            button.contentTintColor = .systemRed
        } else if inMeeting {
            button.contentTintColor = store.effectiveMeetingPaused ? .systemOrange : .systemRed
        } else {
            button.contentTintColor = nil
        }

        let watcherNote = watcherCount > 0 ? " · 🔭 盯盘 \(watcherCount) 项" : ""

        if isAlert {
            let attrs: [NSAttributedString.Key: Any] = [
                .foregroundColor: NSColor.systemRed,
                .font: NSFont.monospacedDigitSystemFont(ofSize: 12, weight: .bold)
            ]
            button.attributedTitle = NSAttributedString(string: " !", attributes: attrs)
            button.toolTip = store.earAlert ?? "系统音频无输入，请检查屏幕与系统音频录制权限"
        } else if needsCount > 0 {
            button.attributedTitle = NSAttributedString(
                string: " \(needsCount)",
                attributes: [.font: NSFont.monospacedDigitSystemFont(ofSize: 12, weight: .semibold)]
            )
            button.toolTip = "SupaMec SuperAgent · \(needsCount) 项待你通过\(watcherNote)"
        } else if delayedCount > 0 {
            button.attributedTitle = NSAttributedString(
                string: " ⏱\(delayedCount)",
                attributes: [.font: NSFont.monospacedDigitSystemFont(ofSize: 11, weight: .semibold)]
            )
            button.toolTip = "SupaMec SuperAgent · \(delayedCount) 项倒计时中\(watcherNote)"
        } else if inMeeting {
            button.attributedTitle = NSAttributedString(
                string: store.effectiveMeetingPaused ? " 暂停" : " 听会",
                attributes: [.font: NSFont.systemFont(ofSize: 11, weight: .semibold)]
            )
            button.toolTip = store.effectiveMeetingPaused ? "SupaMec SuperAgent · 本场听会已暂停" : "SupaMec SuperAgent · 正在静默听会"
        } else if paused {
            button.attributedTitle = NSAttributedString(
                string: " 已暂停",
                attributes: [.font: NSFont.systemFont(ofSize: 11, weight: .medium)]
            )
            button.toolTip = "SupaMec SuperAgent · 自动代办已暂停（全部动作将先问你）\(watcherNote)"
        } else {
            button.title = ""
            button.toolTip = "SupaMec SuperAgent · 随身值守中（⌘⇧L 打开主窗）\(watcherNote)"
        }
    }

    func showPopover(section: GlanceSection = .glance) {
        store.selectedSection = section
        guard let button = statusItem.button else { return }
        if !popover.isShown {
            popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
        }
        NSApp.activate(ignoringOtherApps: true)
    }

    func closePopover() {
        if popover.isShown {
            popover.performClose(nil)
        }
    }

    @objc private func togglePopover(_ sender: AnyObject?) {
        guard let button = statusItem.button else { return }
        if popover.isShown {
            popover.performClose(sender)
        } else {
            popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
            NSApp.activate(ignoringOtherApps: true)
        }
    }
}


// MARK: - Digital Twin v1 Minimal 4-Item Menu Bar Popover (Blueprint §3.4 & Q12)
// Only 4 elements: 1) Status dot  2) 等你 N  3) 问分身 input  4) Open Main Window (⌘⇧L)

private struct MinimalMenuPopoverView: View {
    @ObservedObject var store: SpyStore
    let engineURL: URL
    let onOpenMainWindow: @MainActor (String?) -> Void
    let onSendChiefMessage: @MainActor (String) -> Void

    @State private var draft: String = ""

    var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            // 1. Status Dot + 2. 等你 N
            HStack(spacing: 8) {
                Circle()
                    .fill(store.isConnected ? Color.green : Color.orange)
                    .frame(width: 8, height: 8)
                Text(store.isConnected ? (store.isInLiveMeeting ? "分身 · 听会中" : "分身 · 在线") : "分身 · 连接中…")
                    .font(.system(size: 13, weight: .semibold))

                Spacer()

                Button {
                    onOpenMainWindow(nil)
                } label: {
                    Text("等你 \(store.unreadNeedsYouCount)")
                        .font(.system(size: 12, weight: .semibold))
                        .padding(.horizontal, 8)
                        .padding(.vertical, 3)
                        .background(
                            Capsule().fill(
                                store.unreadNeedsYouCount > 0
                                    ? Color.accentColor.opacity(0.18)
                                    : Color.secondary.opacity(0.12)
                            )
                        )
                }
                .buttonStyle(.plain)
            }

            // 3. 问分身 Quick Input
            HStack(spacing: 6) {
                TextField("问分身…", text: $draft)
                    .textFieldStyle(.roundedBorder)
                    .font(.system(size: 12.5))
                    .onSubmit {
                        submit()
                    }

                Button("发送") {
                    submit()
                }
                .buttonStyle(.borderedProminent)
                .controlSize(.small)
                .disabled(draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }

            Divider()

            // 4. Open Main Window Entry (+ subtle Quit)
            HStack {
                Button("打开主窗口 (⌘⇧L)") {
                    onOpenMainWindow(nil)
                }
                .buttonStyle(.bordered)
                .controlSize(.small)

                Spacer()

                Button("浏览器") {
                    NSWorkspace.shared.open(engineURL)
                }
                .buttonStyle(.link)
                .font(.caption)

                Button("退出") {
                    NSApp.terminate(nil)
                }
                .buttonStyle(.borderless)
                .font(.caption)
                .foregroundStyle(.secondary)
            }
        }
        .padding(14)
        .frame(width: 340)
    }

    private func submit() {
        let trimmed = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        draft = ""
        onSendChiefMessage(trimmed)
        onOpenMainWindow("chief")
    }
}
