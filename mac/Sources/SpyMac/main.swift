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

    func applicationDidFinishLaunching(_ notification: Notification) {
        let probe = StateProbe(client: client)
        self.stateProbe = probe

        let notifier = Notifier { [weak self] threadKey, choice in
            self?.performExecute(threadKey: threadKey, choice: choice)
        }
        self.notifier = notifier

        let hud = HUDController { [weak self] whisper in
            guard let self else { return }
            let client = self.client
            Task.detached {
                try? await client.bookmarkWhisper(meetingId: whisper.meetingId, whisper: whisper)
            }
        }
        self.hud = hud

        let popover = MenuPopoverController(
            store: store,
            engineURL: client.baseURL,
            onExecute: { [weak self] key, choice in
                self?.performExecute(threadKey: key, choice: choice)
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
                let isLocalMacEligible = snap.map { !$0.locked && $0.idle < 60 && !$0.inMeeting } ?? true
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
            if !counts.earAlert {
                store.earAlert = nil
            }
            menuPopover?.updateStatusBarAppearance()
        case .ledgerUpdate(let entry):
            store.upsertLedger(entry)
        case .earStatus(_, let ok, let alert):
            store.earAlert = ok ? nil : (alert ?? "系统音频无输入，请检查屏幕与系统音频录制权限")
            menuPopover?.updateStatusBarAppearance()
        }
    }

    private func performExecute(threadKey: String, choice: String) {
        let client = self.client
        Task { [weak self] in
            do {
                let res = try await client.execute(threadKey: threadKey, choice: choice)
                await MainActor.run {
                    guard let self else { return }
                    if let card = res.card {
                        self.store.upsertCard(card)
                    }
                    self.store.statusToast = res.ok ? "已完成 ✓" : (res.collapseReason ?? res.error ?? "未执行")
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
                try await client.undo(ledgerId: ledgerId)
                await MainActor.run {
                    self?.store.statusToast = "已撤销 ✓"
                    self?.refreshAll()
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
