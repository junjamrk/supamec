import AppKit
import Foundation

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    private let client = EngineClient()
    private let store = SpyStore()
    private var stateProbe: StateProbe?
    private var notifier: Notifier?
    private var hud: HUDController?
    private var menuPopover: MenuPopoverController?
    private var streamTask: Task<Void, Never>?
    private var macIdleThresholdS: Double = 60.0
    private var earAlertsByMeeting: [String: String] = [:]

    func applicationDidFinishLaunching(_ notification: Notification) {
        let notifier = Notifier(
            onExecute: { [weak self] threadKey, choice, payloadSha in
                self?.performExecute(threadKey: threadKey, choice: choice, payloadSha: payloadSha)
            },
            onReconfirmRequired: { [weak self] threadKey in
                self?.openForReconfirmation(threadKey: threadKey)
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

        // P2-04: Return confirmed server bookmark status to HUD before showing success
        let hud = HUDController { [weak self] whisper in
            guard let self else { return false }
            return await self.client.bookmarkWhisper(meetingId: whisper.meetingId, whisper: whisper)
        }
        self.hud = hud

        let popover = MenuPopoverController(
            store: store,
            engineURL: client.baseURL,
            onExecute: { [weak self] key, choice, payloadSha in
                self?.performExecute(threadKey: key, choice: choice, payloadSha: payloadSha)
            },
            onUndo: { [weak self] ledgerId in
                self?.performUndo(ledgerId: ledgerId)
            },
            onRefresh: { [weak self] in
                self?.refreshAll()
            }
        )
        self.menuPopover = popover

        probe.start()
        refreshAll()

        streamTask = client.streamEvents(
            onConnectionChanged: { [weak self] connected in
                await MainActor.run {
                    self?.store.isConnected = connected
                    if connected {
                        self?.refreshAll()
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
        stateProbe?.stop()
    }

    private func refreshAll() {
        let client = self.client
        Task { [weak self] in
            if let health = await client.fetchHealth() {
                await MainActor.run {
                    guard let self else { return }
                    // P1-19: Sync configured `delivery.mac_idle_s` and `meeting.apps` from engine /api/health
                    if let configuredIdle = health.delivery?.macIdleS, configuredIdle > 0 {
                        self.macIdleThresholdS = configuredIdle
                        self.stateProbe?.macIdleThresholdS = configuredIdle
                    }
                    if let configuredApps = health.meeting?.apps, !configuredApps.isEmpty {
                        self.stateProbe?.meetingApps = configuredApps
                    }
                    if let badge = health.badge {
                        self.store.badge = badge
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
            if let cards = try? await client.fetchCards() {
                await MainActor.run {
                    guard let self else { return }
                    self.store.cardsByKey = Dictionary(uniqueKeysWithValues: cards.map { ($0.threadKey, $0) })
                    self.menuPopover?.updateStatusBarAppearance()
                }
            }
            if let ledger = try? await client.fetchLedger() {
                await MainActor.run {
                    self?.store.ledger = ledger
                }
            }
        }
    }

    private func handleBusEvent(_ event: BusEvent) {
        switch event {
        case .cardUpsert(let card):
            store.upsertCard(card)
            menuPopover?.updateStatusBarAppearance()
            if card.channel == "interrupt" && card.state == "open" {
                let snap = stateProbe?.latestSnapshot
                let threshold = macIdleThresholdS
                let isLocalMacEligible = snap.map {
                    $0.canNotify && !$0.locked && $0.idle < threshold && !$0.inMeeting
                } ?? (notifier?.canNotify ?? false)
                if isLocalMacEligible {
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
        case .whisper(_, let whisper):
            hud?.show(whisper: whisper)
        case .badge(let counts):
            store.badge = counts
            if counts.earAlert {
                if store.earAlert == nil {
                    store.earAlert = earAlertsByMeeting.values.first
                        ?? "系统音频无输入，请检查屏幕与系统音频录制权限"
                }
            } else if earAlertsByMeeting.isEmpty {
                store.earAlert = nil
            }
            menuPopover?.updateStatusBarAppearance()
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
        }
    }

    /// P0-01 / R2-01: When an action lacks its displayed `payload_sha` (e.g. legacy notification),
    /// open the popover/card for explicit user reconfirmation rather than substituting store SHA.
    private func openForReconfirmation(threadKey: String) {
        store.statusToast = "请核对最新版卡片（\(threadKey)）后再确认操作"
        refreshAll()
        menuPopover?.showPopover(selectingTab: .needsYou)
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
                    self.refreshAll()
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
                let res = try await client.undo(ledgerId: ledgerId)
                await MainActor.run {
                    guard let self else { return }
                    if let updated = res.ledger {
                        self.store.upsertLedger(updated)
                    }
                    if res.ledger?.outcome == "partial_undone" {
                        self.store.statusToast = "部分撤销成功，仍有可撤销项"
                    } else if res.ok {
                        self.store.statusToast = "已撤销 ✓"
                    } else {
                        self.store.statusToast = "撤销失败：\(res.error ?? "服务端拒绝")"
                    }
                    self.refreshAll()
                }
            } catch {
                await MainActor.run {
                    self?.store.statusToast = "撤销失败：\(error.localizedDescription)"
                }
            }
        }
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = AppDelegate()
app.delegate = delegate
app.run()
