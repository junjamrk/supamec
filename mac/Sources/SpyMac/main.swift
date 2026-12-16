import AppKit
import Foundation

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    private let client = EngineClient()
    private let store = SpyStore()
    private var stateProbe: StateProbe?
    private var notifier: Notifier?
    private var hud: HUDController?
    private var ghostWindow: GhostLarkWindowController?
    private var menuPopover: MenuPopoverController?
    private var streamTask: Task<Void, Never>?
    private var avatarLoadTask: Task<Void, Never>?
    private var avatarCacheKey: String = ""
    private var macIdleThresholdS: Double = 60.0
    private var earAlertsByMeeting: [String: String] = [:]
    private var notifiedMatterIds: Set<String> = []

    func applicationDidFinishLaunching(_ notification: Notification) {
        setupMainMenu()

        let ghostWindow = GhostLarkWindowController(engineURL: client.baseURL)
        self.ghostWindow = ghostWindow

        let notifier = Notifier(
            onExecute: { [weak self] threadKey, choice, payloadSha in
                self?.performExecute(threadKey: threadKey, choice: choice, payloadSha: payloadSha)
            },
            onReconfirmRequired: { [weak self] threadKey in
                self?.openForReconfirmation(threadKey: threadKey)
            },
            onActMatter: { [weak self] matterId, action in
                self?.performMatterAction(matterId: matterId, action: action)
            },
            onOpenSession: { [weak self] sessionKey in
                self?.openGhostLark(sessionKey: sessionKey)
            }
        )
        self.notifier = notifier

        // P1-19: Include real `can_notify` capability in every StateProbe heartbeat
        let probe = StateProbe(
            client: client,
            canNotifyProvider: { [weak notifier] in
                notifier?.canNotify ?? false
            }
        )
        self.stateProbe = probe
        notifier.onAuthorizationChanged = { [weak probe] _ in
            probe?.reportNow()
        }

        // P2-04: Return confirmed server bookmark status to HUD before showing success;
        // support jumping directly into the active Meeting Room inside GhostLarkWindow.
        let hud = HUDController(
            onBookmark: { [weak self] whisper in
                guard let self else { return false }
                return await self.client.bookmarkWhisper(meetingId: whisper.meetingId, whisper: whisper)
            },
            onOpenMeetingRoom: { [weak self] sessionKey in
                self?.openGhostLark(sessionKey: sessionKey)
            }
        )
        self.hud = hud

        let popover = MenuPopoverController(
            store: store,
            engineURL: client.baseURL,
            onOpenGhostLark: { [weak self] sessionKey in
                self?.openGhostLark(sessionKey: sessionKey)
            },
            onOpenView: { [weak self] viewKey in
                self?.openSuperAgentView(viewKey: viewKey)
            },
            onApproveMatter: { [weak self] matter in
                self?.performApproveMatter(matter)
            },
            onTuneAutonomyAskFirst: { [weak self] matter in
                self?.performTuneAutonomyAskFirst(matter)
            },
            onActMatter: { [weak self] matterId, action in
                self?.performMatterAction(matterId: matterId, action: action)
            },
            onToggleAutonomyPause: { [weak self] paused in
                self?.performToggleAutonomyPause(paused: paused)
            },
            onManageWatcher: { [weak self] watcherId, op in
                self?.performManageWatcher(watcherId: watcherId, op: op)
            },
            onControlMeeting: { [weak self] meetingId, action in
                self?.performMeetingControl(meetingId: meetingId, action: action)
            },
            onSendChiefMessage: { [weak self] text in
                self?.performSendChiefMessage(text: text)
            },
            onIngestKnowledge: { [weak self] input in
                self?.performIngestKnowledge(input: input)
            },
            onExecute: { [weak self] key, choice, payloadSha in
                self?.performExecute(threadKey: key, choice: choice, payloadSha: payloadSha)
            },
            onUndo: { [weak self] ledgerId in
                self?.performUndo(ledgerId: ledgerId)
            },
            onRefresh: { [weak self] in
                self?.refreshAll(forceAvatar: true)
            }
        )
        self.menuPopover = popover

        probe.start()
        refreshAll(forceAvatar: true)

        streamTask = client.streamEvents(
            onConnectionChanged: { [weak self] connected in
                await MainActor.run {
                    self?.store.isConnected = connected
                    self?.ghostWindow?.handleEngineConnectionChanged(connected)
                    self?.menuPopover?.updateStatusBarAppearance()
                    if connected {
                        self?.refreshAll(forceAvatar: false)
                    }
                }
            },
            onEvent: { [weak self] event in
                await MainActor.run {
                    self?.handleBusEvent(event)
                }
            }
        )
    }

    func applicationWillTerminate(_ notification: Notification) {
        streamTask?.cancel()
        avatarLoadTask?.cancel()
        stateProbe?.stop()
        hud?.tearDown()
        ghostWindow?.tearDown()
    }

    /// Installs standard Edit & Window key equivalents so ⌘C/⌘V/⌘X/⌘A/⌘Z work inside WKWebView & SwiftUI TextField.
    private func setupMainMenu() {
        let mainMenu = NSMenu()

        let appMenuItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(
            withTitle: "打开/隐藏 SupaMec SuperAgent",
            action: #selector(menuToggleGhostLark),
            keyEquivalent: "L"
        )
        appMenu.addItem(.separator())
        appMenu.addItem(
            withTitle: "退出 SupaMec",
            action: #selector(NSApplication.terminate(_:)),
            keyEquivalent: "q"
        )
        appMenuItem.submenu = appMenu
        mainMenu.addItem(appMenuItem)

        let editMenuItem = NSMenuItem()
        let editMenu = NSMenu(title: "编辑")
        editMenu.addItem(withTitle: "撤销", action: Selector(("undo:")), keyEquivalent: "z")
        editMenu.addItem(withTitle: "重做", action: Selector(("redo:")), keyEquivalent: "Z")
        editMenu.addItem(.separator())
        editMenu.addItem(withTitle: "剪切", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        editMenu.addItem(withTitle: "拷贝", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        editMenu.addItem(withTitle: "粘贴", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        editMenu.addItem(withTitle: "全选", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editMenuItem.submenu = editMenu
        mainMenu.addItem(editMenuItem)

        NSApp.mainMenu = mainMenu
    }

    @objc private func menuToggleGhostLark() {
        ghostWindow?.toggleWindow()
    }

    private func openGhostLark(sessionKey: String?) {
        menuPopover?.closePopover()
        ghostWindow?.showWindow(sessionKey: sessionKey)
    }

    private func openSuperAgentView(viewKey: String) {
        menuPopover?.closePopover()
        ghostWindow?.openView(viewKey)
    }

    // MARK: - Real Feishu HD Avatar Memory Cache

    private func loadUserAvatarIfNeeded(force: Bool) {
        let fallbackUrl = store.identity?.avatarUrl
        let key = "\(client.avatarMeURL.absoluteString)|\(fallbackUrl ?? "")"
        if !force && store.userAvatarImage != nil && avatarCacheKey == key {
            return
        }

        avatarLoadTask?.cancel()
        let client = self.client
        avatarLoadTask = Task { [weak self] in
            let imageData = await client.fetchAvatarImageData(fallbackURLString: fallbackUrl)
            guard !Task.isCancelled else { return }
            await MainActor.run {
                guard let self else { return }
                if let imageData,
                   let img = NSImage(data: imageData),
                   img.size.width > 0,
                   img.size.height > 0 {
                    self.store.userAvatarImage = img
                    self.avatarCacheKey = key
                } else if force && imageData == nil && self.avatarCacheKey != key {
                    // Only clear stale image if source URL actually changed and new fetch returned no raster
                    self.store.userAvatarImage = nil
                }
            }
        }
    }

    // MARK: - Hydration & Sync

    private func refreshAll(forceAvatar: Bool = false) {
        let client = self.client
        Task { [weak self] in
            // 1. Primary SuperAgent 3.0 / Ghost Lark hydration (/api/bootstrap-state)
            let bootstrap = await client.fetchBootstrapState()
            if let bootstrap {
                await MainActor.run {
                    guard let self else { return }
                    self.store.applyBootstrap(bootstrap)
                    if let configuredIdle = bootstrap.delivery?.macIdleS, configuredIdle > 0 {
                        self.macIdleThresholdS = configuredIdle
                        self.stateProbe?.macIdleThresholdS = configuredIdle
                    }
                    if let configuredApps = bootstrap.meeting?.apps, !configuredApps.isEmpty {
                        self.stateProbe?.meetingApps = configuredApps
                    }
                    self.loadUserAvatarIfNeeded(force: forceAvatar)
                    self.menuPopover?.updateStatusBarAppearance()
                }
            } else {
                await MainActor.run {
                    self?.loadUserAvatarIfNeeded(force: forceAvatar)
                }
            }

            // 2. Status / Ear alerts / Delivery settings (/api/status)
            if let health = await client.fetchHealth() {
                await MainActor.run {
                    guard let self else { return }
                    if let configuredIdle = health.delivery?.macIdleS, configuredIdle > 0 {
                        self.macIdleThresholdS = configuredIdle
                        self.stateProbe?.macIdleThresholdS = configuredIdle
                    }
                    if let configuredApps = health.meeting?.apps, !configuredApps.isEmpty {
                        self.stateProbe?.meetingApps = configuredApps
                    }
                    if let badge = health.badge {
                        // Preserve existing 2.0/3.0 fields when /api/status returns legacy 4-field badge
                        self.store.badge = badge.merging(fallback: self.store.badge)
                        if badge.hasGlobalPaused && bootstrap?.autonomy == nil {
                            self.store.globalPause = GlobalPauseState(paused: badge.globalPaused, until: self.store.globalPause.until)
                            self.store.autonomy = AutonomyState(
                                paused: badge.globalPaused,
                                until: self.store.autonomy.until,
                                rules: self.store.autonomy.rules,
                                markdown: self.store.autonomy.markdown,
                                hasPaused: true,
                                hasRules: self.store.autonomy.hasRules,
                                hasMarkdown: self.store.autonomy.hasMarkdown
                            )
                        }
                        if badge.hasMeetingPaused {
                            self.store.meetingPaused = badge.meetingPaused
                        }
                        if let mid = badge.activeMeetingId, !mid.isEmpty {
                            self.store.activeMeetingId = mid
                        } else if badge.hasInMeeting && !badge.inMeeting {
                            self.store.activeMeetingId = nil
                        }
                    }
                    if let caps4 = health.capabilities {
                        self.store.capabilities = caps4
                    }
                    if let caps = health.readCapabilities {
                        self.store.readCapabilities = caps
                    }
                    if let labels = health.labels {
                        self.store.labels.merge(labels) { _, new in new }
                    }
                    if let byMeeting = health.earStatusByMeeting {
                        self.earAlertsByMeeting.removeAll()
                        for (mid, st) in byMeeting where !st.ok {
                            self.earAlertsByMeeting[mid] = st.alert ?? "系统音频无输入，请检查屏幕与系统音频录制权限"
                        }
                    }
                    if let firstActive = self.earAlertsByMeeting.values.first {
                        self.store.earAlert = firstActive
                    } else if (health.earAlert ?? health.badge?.earAlert) == true {
                        self.store.earAlert = health.earAlertMessage
                            ?? health.earStatus?.alert
                            ?? self.store.earAlert
                            ?? "系统音频无输入，请检查屏幕与系统音频录制权限"
                    } else if health.earAlert == false {
                        self.store.earAlert = nil
                    }
                    self.menuPopover?.updateStatusBarAppearance()
                }
            }

            // 3. Action ledger (/api/ledger)
            if let ledger = try? await client.fetchLedger() {
                await MainActor.run {
                    self?.store.ledger = ledger
                }
            }

            // 4. Backward-compatible fallback if /api/bootstrap-state was unavailable
            if bootstrap == nil {
                if let cards = try? await client.fetchCards() {
                    await MainActor.run {
                        guard let self else { return }
                        self.store.cardsByKey = Dictionary(uniqueKeysWithValues: cards.map { ($0.threadKey, $0) })
                        self.menuPopover?.updateStatusBarAppearance()
                    }
                }
                if let chatSnap = try? await client.fetchChat() {
                    await MainActor.run {
                        guard let self else { return }
                        if let msgs = chatSnap.messages {
                            self.store.twinMessages = msgs.filter { $0.sessionKey == "twin:chief" || $0.sessionKey == "chief" }
                        }
                        if let jobs = chatSnap.activeJobs {
                            self.store.activeJobs = jobs
                        }
                        if let caps = chatSnap.readCapabilities {
                            self.store.readCapabilities = caps
                        }
                        if let labels = chatSnap.labels {
                            self.store.labels.merge(labels) { _, new in new }
                        }
                    }
                }
            }
        }
    }

    private func refreshWatchers() {
        let client = self.client
        Task { [weak self] in
            if let list = await client.fetchWatchers() {
                await MainActor.run {
                    self?.store.applyWatcherEvent(watcher: nil, watchers: list, removedId: nil)
                    self?.menuPopover?.updateStatusBarAppearance()
                }
            }
        }
    }

    private func refreshKnowledgeSummary() {
        let client = self.client
        Task { [weak self] in
            if let summary = await client.fetchKnowledgeSummary() {
                await MainActor.run {
                    self?.store.knowledgeSummary = summary
                }
            }
        }
    }

    // MARK: - SSE Bus Handling

    private func handleBusEvent(_ event: BusEvent) {
        switch event {
        // SuperAgent 3.0 Events
        case .watcherUpdated(let watcher, let watchers, let removedId):
            if watcher == nil && watchers == nil && removedId == nil {
                refreshWatchers()
            } else {
                store.applyWatcherEvent(watcher: watcher, watchers: watchers, removedId: removedId)
                menuPopover?.updateStatusBarAppearance()
            }

        case .connectorUpdated(let connector, let connectors):
            if connector == nil && connectors == nil {
                refreshAll(forceAvatar: false)
            } else {
                store.applyConnectorEvent(connector: connector, connectors: connectors)
            }

        case .autonomyUpdated(let state):
            store.applyAutonomyEvent(state)
            menuPopover?.updateStatusBarAppearance()

        case .knowledgeUpdated(let summary, let source):
            store.applyKnowledgeEvent(summary: summary, source: source)
            if summary == nil {
                refreshKnowledgeSummary()
            }

        // Ghost Lark 2.0 Events
        case .sessionUpdated(let session):
            store.upsertSession(session)
            menuPopover?.updateStatusBarAppearance()

        case .sessionMessage(let sessionKey, let msg):
            if sessionKey == "chief" || msg.sessionKey == "chief" {
                store.appendChiefSessionMessage(msg)
            }

        case .matterUpdated(let matter):
            store.upsertMatter(matter)
            menuPopover?.updateStatusBarAppearance()
            if matter.priority == "interrupt" && matter.status == "pending_approval" {
                if !notifiedMatterIds.contains(matter.id) && isLocalMacNotificationEligible() {
                    notifiedMatterIds.insert(matter.id)
                    notifier?.notifyInterrupt(matter: matter)
                }
            } else if !matter.isNeedsYou && !matter.isDelayedCountdown {
                notifiedMatterIds.remove(matter.id)
                notifier?.removeMatterNotification(matterId: matter.id)
            }

        case .matterCountdown(let matterId, _, let countdownEndsAt, _):
            store.updateMatterCountdown(matterId: matterId, countdownEndsAt: countdownEndsAt)
            menuPopover?.updateStatusBarAppearance()

        case .laneStatus(let lanes):
            store.activeLanes = lanes
            menuPopover?.updateStatusBarAppearance()

        case .traceEvent(let trace):
            store.handleTraceEvent(trace)

        case .delegationUpdated(let globalPause):
            store.globalPause = globalPause
            store.autonomy = AutonomyState(
                paused: globalPause.paused,
                until: globalPause.until,
                rules: store.autonomy.rules,
                markdown: store.autonomy.markdown,
                hasPaused: true,
                hasRules: store.autonomy.hasRules,
                hasMarkdown: store.autonomy.hasMarkdown
            )
            menuPopover?.updateStatusBarAppearance()

        case .whisper(let meetingId, let whisper):
            if !meetingId.isEmpty {
                store.activeMeetingId = meetingId
            }
            hud?.show(whisper: whisper)
            menuPopover?.updateStatusBarAppearance()

        case .badge(let counts):
            let merged = counts.merging(fallback: store.badge)
            store.badge = merged
            if counts.hasGlobalPaused {
                store.globalPause = GlobalPauseState(paused: counts.globalPaused, until: store.globalPause.until)
                store.autonomy = AutonomyState(
                    paused: counts.globalPaused,
                    until: store.autonomy.until,
                    rules: store.autonomy.rules,
                    markdown: store.autonomy.markdown,
                    hasPaused: true,
                    hasRules: store.autonomy.hasRules,
                    hasMarkdown: store.autonomy.hasMarkdown
                )
            }
            if counts.hasMeetingPaused {
                store.meetingPaused = counts.meetingPaused
            }
            if counts.hasActiveMeetingId {
                if let mid = counts.activeMeetingId, !mid.isEmpty {
                    store.activeMeetingId = mid
                } else if counts.hasInMeeting && !counts.inMeeting {
                    store.activeMeetingId = nil
                }
            } else if counts.hasInMeeting && !counts.inMeeting {
                store.activeMeetingId = nil
            }
            if merged.earAlert {
                if store.earAlert == nil {
                    store.earAlert = earAlertsByMeeting.values.first
                        ?? "系统音频无输入，请检查屏幕与系统音频录制权限"
                }
            } else if earAlertsByMeeting.isEmpty {
                store.earAlert = nil
            }
            menuPopover?.updateStatusBarAppearance()

        // Backward-compatible legacy events
        case .cardUpsert(let card):
            store.upsertCard(card)
            menuPopover?.updateStatusBarAppearance()
            if card.channel == "interrupt" && card.state == "open" {
                if isLocalMacNotificationEligible() {
                    notifier?.notifyInterrupt(card: card)
                }
            } else if card.state != "open" {
                notifier?.removeNotification(threadKey: card.threadKey)
            }

        case .cardState(let threadKey, let state, _, _):
            store.updateCardState(threadKey: threadKey, state: state)
            menuPopover?.updateStatusBarAppearance()
            if state != "open" {
                notifier?.removeNotification(threadKey: threadKey)
            }

        case .ledgerUpdate(let entry):
            store.upsertLedger(entry)

        case .earStatus(let meetingId, let ok, let alert):
            if let mid = meetingId, !mid.isEmpty {
                if ok {
                    earAlertsByMeeting.removeValue(forKey: mid)
                } else {
                    earAlertsByMeeting[mid] = alert ?? "系统音频无输入，请检查屏幕与系统音频录制权限"
                }
                store.earAlert = earAlertsByMeeting.values.first
            } else {
                store.earAlert = ok ? earAlertsByMeeting.values.first : (alert ?? "系统音频无输入，请检查屏幕与系统音频录制权限")
            }
            menuPopover?.updateStatusBarAppearance()

        case .twinMessage(let msg):
            store.appendTwinMessage(msg)

        case .twinChunk(let sessionKey, let chunk, let done):
            if let key = sessionKey, key != "twin:chief" && key != "chief" {
                break
            }
            if done {
                store.twinStreamingText = ""
                store.chiefStreamingText = ""
            } else {
                store.twinStreamingText += chunk
                store.chiefStreamingText += chunk
            }

        case .jobUpdate(let job):
            store.upsertJob(job)

        case .memoryUpdated:
            refreshAll(forceAvatar: false)
        }
    }

    private func isLocalMacNotificationEligible() -> Bool {
        let snap = stateProbe?.latestSnapshot
        let threshold = macIdleThresholdS
        return snap.map {
            $0.canNotify && !$0.locked && $0.idle < threshold && !$0.inMeeting
        } ?? (notifier?.canNotify ?? false)
    }

    // MARK: - SuperAgent 3.0 & Ghost Lark 2.0 Actions

    private func performApproveMatter(_ matter: Matter) {
        let client = self.client
        let matterId = matter.id
        Task { [weak self] in
            do {
                let a2uiRes = try await client.postA2UIAction(
                    kind: "approve_matter",
                    payload: ["matter_id": .string(matterId)]
                )
                if a2uiRes.ok {
                    await MainActor.run {
                        guard let self else { return }
                        if let updated = a2uiRes.matter {
                            self.store.upsertMatter(updated)
                        } else {
                            self.store.mattersById.removeValue(forKey: matterId)
                        }
                        if let updatedLedger = a2uiRes.ledger {
                            self.store.upsertLedger(updatedLedger)
                        }
                        self.store.statusToast = a2uiRes.summary ?? a2uiRes.message ?? "✅ 已通过并执行"
                        self.menuPopover?.updateStatusBarAppearance()
                        self.refreshAll(forceAvatar: false)
                    }
                    return
                }
                if a2uiRes.error == "HTTP 404" {
                    await MainActor.run {
                        self?.performMatterAction(matterId: matterId, action: "approve")
                    }
                    return
                }
                await MainActor.run {
                    self?.store.statusToast = a2uiRes.error ?? "操作未执行"
                }
            } catch {
                await MainActor.run {
                    self?.performMatterAction(matterId: matterId, action: "approve")
                }
            }
        }
    }

    private func performTuneAutonomyAskFirst(_ matter: Matter) {
        let client = self.client
        let targetChatId = matter.targetChatId
        let targetSenderId = matter.senderId
        let targetSenderName = matter.senderName
        let scopeHint: String = {
            if let sender = targetSenderName, !sender.isEmpty {
                return "\(sender)的\(matter.categoryLabel)类事项"
            }
            let origin = matter.originTitle.trimmingCharacters(in: .whitespacesAndNewlines)
            if !origin.isEmpty {
                return "\(origin) · \(matter.categoryLabel)类事项"
            }
            return "\(matter.categoryLabel)类事项"
        }()

        var payload: [String: JSONValue] = [
            "direction": .string("ask_first"),
            "scope_hint": .string(scopeHint),
            "matter_id": .string(matter.id),
            "origin_session_key": .string(matter.originSessionKey)
        ]
        if let chatId = targetChatId, !chatId.isEmpty {
            payload["target_chat_id"] = .string(chatId)
        }
        if let senderId = targetSenderId, !senderId.isEmpty {
            payload["target_sender_id"] = .string(senderId)
        }
        if let senderName = targetSenderName, !senderName.isEmpty {
            payload["target_sender_name"] = .string(senderName)
        }
        // Only bind `category` when scoped to a concrete chat or sender so we NEVER accidentally
        // create an unscoped global category rule that disables all `fact` auto-handling.
        let hasExplicitTarget = (targetChatId?.isEmpty == false)
            || (targetSenderId?.isEmpty == false)
            || (targetSenderName?.isEmpty == false)
        if hasExplicitTarget && !matter.category.isEmpty {
            payload["category"] = .string(matter.category)
        }

        let finalPayload = payload
        Task { [weak self] in
            do {
                let res = try await client.postA2UIAction(
                    kind: "tune_autonomy",
                    payload: finalPayload
                )
                await MainActor.run {
                    guard let self else { return }
                    if let auto = res.autonomy {
                        self.store.applyAutonomyEvent(auto)
                    }
                    if res.ok {
                        self.store.statusToast = res.summary ?? res.message ?? "✋ 已记入准则：下次「\(scopeHint)」先问你"
                        self.refreshAll(forceAvatar: false)
                    } else {
                        self.store.statusToast = res.error ?? "更新行事准则失败"
                    }
                }
            } catch {
                await MainActor.run {
                    self?.store.statusToast = "更新行事准则失败：\(error.localizedDescription)"
                }
            }
        }
    }

    private func performManageWatcher(watcherId: String, op: String) {
        let client = self.client
        Task { [weak self] in
            do {
                let res = try await client.manageWatcher(watcherId: watcherId, op: op)
                await MainActor.run {
                    guard let self else { return }
                    if let updated = res.watcher {
                        self.store.applyWatcherEvent(watcher: updated, watchers: nil, removedId: nil)
                    } else if res.ok {
                        if op == "cancel" || op == "delete" {
                            self.store.liveWatchersById.removeValue(forKey: watcherId)
                        } else if var existing = self.store.liveWatchersById[watcherId] {
                            existing.status = op == "pause" ? "paused" : "active"
                            self.store.liveWatchersById[watcherId] = existing
                        }
                    }
                    if res.ok {
                        switch op {
                        case "pause": self.store.statusToast = "🔭 已暂停该盯盘钩子"
                        case "resume": self.store.statusToast = "🔭 已恢复该盯盘钩子"
                        default: self.store.statusToast = "🔭 已取消该盯盘钩子"
                        }
                    } else {
                        self.store.statusToast = res.error ?? "盯盘操作失败"
                    }
                    self.menuPopover?.updateStatusBarAppearance()
                    self.refreshWatchers()
                }
            } catch {
                await MainActor.run {
                    self?.store.statusToast = "盯盘操作失败：\(error.localizedDescription)"
                }
            }
        }
    }

    private func performIngestKnowledge(input: String) {
        let client = self.client
        store.isIngestingKnowledge = true
        store.statusToast = "🧠 正在投喂至 PageIndex × LLM Wiki 知识树…"

        Task { [weak self] in
            do {
                let res = try await client.ingestKnowledge(input: input, sessionKey: "chief")
                await MainActor.run {
                    guard let self else { return }
                    self.store.isIngestingKnowledge = false
                    if let summary = res.knowledgeSummary {
                        self.store.knowledgeSummary = summary
                    }
                    if res.ok {
                        let label = res.title?.isEmpty == false ? res.title! : "新资料"
                        if let nodes = res.nodeCount, nodes > 0 {
                            self.store.statusToast = "🧠 已沉淀「\(label)」（\(nodes) 个语义节点）✓"
                        } else {
                            self.store.statusToast = res.summary ?? "🧠 已投喂进记忆树：\(label) ✓"
                        }
                        self.refreshKnowledgeSummary()
                    } else {
                        self.store.statusToast = "投喂失败：\(res.error ?? "引擎返回错误")"
                    }
                }
            } catch {
                await MainActor.run {
                    self?.store.isIngestingKnowledge = false
                    self?.store.statusToast = "投喂失败：\(error.localizedDescription)"
                }
            }
        }
    }

    private func performMatterAction(matterId: String, action: String) {
        let client = self.client
        Task { [weak self] in
            do {
                let res = try await client.actOnMatter(matterId: matterId, action: action)
                await MainActor.run {
                    guard let self else { return }
                    if let updated = res.matter {
                        self.store.upsertMatter(updated)
                    } else if res.ok {
                        if action == "intercept" {
                            if var m = self.store.mattersById[matterId] {
                                m.status = "intercepted"
                                m.countdownEndsAt = nil
                                self.store.mattersById[matterId] = m
                            }
                        } else {
                            self.store.mattersById.removeValue(forKey: matterId)
                        }
                    }
                    if res.ok {
                        switch action {
                        case "approve": self.store.statusToast = "✅ 已通过并执行 ✓"
                        case "intercept": self.store.statusToast = "✋ 已拦下 · 已移至待你通过 ✓"
                        case "dismiss": self.store.statusToast = "已设为不回 ✓"
                        default: self.store.statusToast = "操作已完成 ✓"
                        }
                    } else {
                        self.store.statusToast = res.error ?? "操作未执行"
                    }
                    self.menuPopover?.updateStatusBarAppearance()
                    self.refreshAll(forceAvatar: false)
                }
            } catch {
                await MainActor.run {
                    self?.store.statusToast = "操作失败：\(error.localizedDescription)"
                }
            }
        }
    }

    private func performToggleAutonomyPause(paused: Bool) {
        let client = self.client
        let previousPause = store.globalPause
        let previousAutonomy = store.autonomy
        store.globalPause = GlobalPauseState(paused: paused, until: nil)
        store.autonomy = AutonomyState(
            paused: paused,
            until: nil,
            rules: previousAutonomy.rules,
            markdown: previousAutonomy.markdown,
            hasPaused: true,
            hasRules: previousAutonomy.hasRules,
            hasMarkdown: previousAutonomy.hasMarkdown
        )
        menuPopover?.updateStatusBarAppearance()

        Task { [weak self] in
            do {
                let res = try await client.setAutonomyPause(paused: paused)
                await MainActor.run {
                    guard let self else { return }
                    if res.ok {
                        if let auto = res.autonomy {
                            self.store.applyAutonomyEvent(auto)
                        } else {
                            let gp = res.globalPause ?? GlobalPauseState(paused: res.effectivePaused)
                            self.store.globalPause = gp
                            self.store.autonomy = AutonomyState(
                                paused: gp.paused,
                                until: gp.until,
                                rules: self.store.autonomy.rules,
                                markdown: self.store.autonomy.markdown,
                                hasPaused: true,
                                hasRules: self.store.autonomy.hasRules,
                                hasMarkdown: self.store.autonomy.hasMarkdown
                            )
                        }
                        self.store.statusToast = self.store.isGloballyPaused
                            ? "⏸ 已暂停自动代办（全部对外动作将先问你）"
                            : "▶ 已恢复自然自主代办"
                    } else {
                        self.store.globalPause = previousPause
                        self.store.autonomy = previousAutonomy
                        self.store.statusToast = res.error ?? "切换自动代办开关失败"
                    }
                    self.menuPopover?.updateStatusBarAppearance()
                }
            } catch {
                await MainActor.run {
                    self?.store.globalPause = previousPause
                    self?.store.autonomy = previousAutonomy
                    self?.store.statusToast = "切换自动代办开关失败：\(error.localizedDescription)"
                    self?.menuPopover?.updateStatusBarAppearance()
                }
            }
        }
    }

    private func performMeetingControl(meetingId: String, action: String) {
        let client = self.client
        Task { [weak self] in
            do {
                let res = try await client.controlMeeting(meetingId: meetingId, action: action)
                await MainActor.run {
                    guard let self else { return }
                    if res.ok {
                        if action == "pause" {
                            self.store.meetingPaused = true
                            self.store.statusToast = "已暂停本场听会"
                        } else if action == "resume" {
                            self.store.meetingPaused = false
                            self.store.statusToast = "已恢复本场听会"
                        } else if action == "end_now" {
                            self.store.activeMeetingId = nil
                            self.store.meetingPaused = false
                            self.store.statusToast = "已结束本场听会并生成收口"
                        }
                    } else {
                        self.store.statusToast = res.error ?? "会议控制失败"
                    }
                    self.menuPopover?.updateStatusBarAppearance()
                    self.refreshAll(forceAvatar: false)
                }
            } catch {
                await MainActor.run {
                    self?.store.statusToast = "会议控制失败：\(error.localizedDescription)"
                }
            }
        }
    }

    private func performSendChiefMessage(text: String) {
        let client = self.client
        let nowMs = Date().timeIntervalSince1970 * 1000
        let localUserMsg = SessionMessage(
            id: "local-\(UUID().uuidString)",
            sessionKey: "chief",
            role: "chief_user",
            senderName: store.identity?.displayName ?? "我",
            content: text,
            createdAt: nowMs
        )
        store.appendChiefSessionMessage(localUserMsg)
        store.isSendingChief = true
        store.chiefStreamingText = ""
        store.chiefStreamingStep = "正在交给主分身处理…"

        Task { [weak self] in
            do {
                let res = try await client.sendChiefMessage(text: text)
                await MainActor.run {
                    guard let self else { return }
                    if let msg = res.message {
                        self.store.appendChiefSessionMessage(msg)
                    } else if let reply = res.replyText, !reply.isEmpty {
                        let replyMsg = SessionMessage(
                            id: "reply-\(UUID().uuidString)",
                            sessionKey: "chief",
                            role: "chief_twin",
                            senderName: "主分身",
                            content: reply,
                            createdAt: Date().timeIntervalSince1970 * 1000
                        )
                        self.store.appendChiefSessionMessage(replyMsg)
                    } else if res.steered == true {
                        self.store.statusToast = "已实时插话纠偏 ✓"
                    } else if !res.ok {
                        self.store.isSendingChief = false
                        self.store.chiefStreamingText = ""
                        self.store.twinStreamingText = ""
                        self.store.chiefStreamingStep = ""
                        self.store.statusToast = res.error ?? "发送失败"
                    }
                    if res.ok && res.message == nil && res.replyText == nil && res.turnId == nil {
                        self.store.isSendingChief = false
                        self.store.chiefStreamingText = ""
                        self.store.twinStreamingText = ""
                        self.store.chiefStreamingStep = ""
                    }
                    self.refreshAll(forceAvatar: false)
                }
            } catch {
                await MainActor.run {
                    self?.store.isSendingChief = false
                    self?.store.chiefStreamingText = ""
                    self?.store.chiefStreamingStep = ""
                    self?.store.statusToast = "发送失败：\(error.localizedDescription)"
                }
            }
        }
    }

    // MARK: - Legacy Actions

    /// P0-01 / R2-01: When an action lacks its displayed `payload_sha` (e.g. legacy notification),
    /// open the popover/card for explicit user reconfirmation rather than substituting store SHA.
    private func openForReconfirmation(threadKey: String) {
        let label = store.cardsByKey[threadKey]?.displayMeta(labels: store.labels) ?? "待确认卡片"
        store.statusToast = "请核对最新版卡片（\(label)）后再确认操作"
        refreshAll(forceAvatar: false)
        menuPopover?.showPopover(section: .glance)
    }

    private func performExecute(threadKey: String, choice: String, payloadSha: String?) {
        guard let displayedSha = payloadSha, !displayedSha.isEmpty else {
            openForReconfirmation(threadKey: threadKey)
            return
        }
        let client = self.client
        Task { [weak self] in
            do {
                let res = try await client.execute(
                    threadKey: threadKey,
                    choice: choice,
                    payloadSha: displayedSha
                )
                await MainActor.run {
                    guard let self else { return }
                    if let card = res.card {
                        self.store.upsertCard(card)
                    }
                    if res.superseded == true {
                        self.store.statusToast = "卡片已更新，请查看最新版后再操作"
                    } else if res.outcome == "unknown" {
                        self.store.statusToast = "结果不确定，请人工核对"
                    } else if res.outcome == "failed" {
                        self.store.statusToast = res.error ?? "执行失败"
                    } else if res.ok {
                        self.store.statusToast = "已完成 ✓"
                    } else {
                        self.store.statusToast = res.collapseReason ?? res.error ?? "未执行"
                    }
                    self.menuPopover?.updateStatusBarAppearance()
                    self.refreshAll(forceAvatar: false)
                }
            } catch {
                await MainActor.run {
                    self?.store.statusToast = "执行失败：\(error.localizedDescription)"
                }
            }
        }
    }

    private func performUndo(ledgerId: String) {
        let client = self.client
        Task { [weak self] in
            do {
                let a2uiRes = try? await client.postA2UIAction(
                    kind: "undo_ledger",
                    payload: ["ledger_id": .string(ledgerId)]
                )
                if let a2uiRes, a2uiRes.ok {
                    await MainActor.run {
                        guard let self else { return }
                        if let updated = a2uiRes.ledger {
                            self.store.upsertLedger(updated)
                        }
                        if a2uiRes.ledger?.outcome == "partial_undone" {
                            self.store.statusToast = "部分撤回成功，仍有可撤回项"
                        } else {
                            self.store.statusToast = a2uiRes.summary ?? a2uiRes.message ?? "↩ 已撤回 ✓"
                        }
                        self.refreshAll(forceAvatar: false)
                    }
                    return
                }

                let res = try await client.undo(ledgerId: ledgerId)
                await MainActor.run {
                    guard let self else { return }
                    if let updated = res.ledger {
                        self.store.upsertLedger(updated)
                    }
                    if res.ledger?.outcome == "partial_undone" {
                        self.store.statusToast = "部分撤回成功，仍有可撤回项"
                    } else if res.ok {
                        self.store.statusToast = "↩ 已撤回 ✓"
                    } else {
                        self.store.statusToast = "撤回失败：\(res.error ?? "服务端拒绝")"
                    }
                    self.refreshAll(forceAvatar: false)
                }
            } catch {
                await MainActor.run {
                    self?.store.statusToast = "撤回失败：\(error.localizedDescription)"
                }
            }
        }
    }
}

if CommandLine.arguments.contains("--capture-audio") {
    exit(NativeAudioCaptureCLI.run(arguments: CommandLine.arguments))
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = AppDelegate()
app.delegate = delegate
app.run()
