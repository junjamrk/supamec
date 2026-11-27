import AppKit
import Foundation
import SwiftUI

enum MenuTab: String, CaseIterable, Identifiable {
    case needsYou = "Needs you"
    case fyi = "FYI"
    case sent = "已发出"

    var id: String { rawValue }
}

@MainActor
final class SpyStore: ObservableObject {
    @Published var cardsByKey: [String: Card] = [:]
    @Published var ledger: [LedgerRecord] = []
    @Published var badge: BadgeCounts = .empty
    @Published var earAlert: String?
    @Published var isConnected: Bool = false
    @Published var selectedTab: MenuTab = .needsYou
    @Published var statusToast: String?

    var needsYouCards: [Card] {
        sortedCards.filter {
            ($0.channel == "interrupt" || $0.channel == "decide") && $0.state == "open"
        }
    }

    var fyiCards: [Card] {
        sortedCards.filter { $0.channel == "digest" }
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

    var unreadNeedsYouCount: Int {
        max(badge.needsYou, needsYouCards.count)
    }

    var hasEarAlert: Bool {
        earAlert != nil || badge.earAlert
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
        onExecute: @escaping @MainActor (String, String, String?) -> Void,
        onUndo: @escaping @MainActor (String) -> Void,
        onRefresh: @escaping @MainActor () -> Void
    ) {
        self.store = store
        self.engineURL = engineURL
        self.statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        self.popover = NSPopover()
        super.init()

        let rootView = MenuPopoverView(
            store: store,
            engineURL: engineURL,
            onExecute: onExecute,
            onUndo: onUndo,
            onRefresh: onRefresh
        )
        popover.contentViewController = NSHostingController(rootView: rootView)
        popover.behavior = .transient
        popover.contentSize = NSSize(width: 410, height: 520)

        if let button = statusItem.button {
            button.target = self
            button.action = #selector(togglePopover(_:))
        }
        updateStatusBarAppearance()
    }

    func updateStatusBarAppearance() {
        guard let button = statusItem.button else { return }
        let isAlert = store.hasEarAlert
        let count = store.unreadNeedsYouCount

        let symbolName = isAlert ? "exclamationmark.triangle.fill" : "eye.circle.fill"
        if let img = NSImage(systemSymbolName: symbolName, accessibilityDescription: "AIU-SPY") {
            img.isTemplate = !isAlert
            button.image = img
        }
        button.contentTintColor = isAlert ? .systemRed : nil

        if isAlert {
            let attrs: [NSAttributedString.Key: Any] = [
                .foregroundColor: NSColor.systemRed,
                .font: NSFont.monospacedDigitSystemFont(ofSize: 12, weight: .bold)
            ]
            button.attributedTitle = NSAttributedString(string: " !", attributes: attrs)
            button.toolTip = store.earAlert ?? "系统音频无输入，请检查屏幕与系统音频录制权限"
        } else if count > 0 {
            button.attributedTitle = NSAttributedString(
                string: " \(count)",
                attributes: [.font: NSFont.monospacedDigitSystemFont(ofSize: 12, weight: .semibold)]
            )
            button.toolTip = "AIU-SPY · \(count) 项待决定"
        } else {
            button.title = ""
            button.toolTip = "AIU-SPY · 静默运行中"
        }
    }

    func showPopover(selectingTab tab: MenuTab = .needsYou) {
        store.selectedTab = tab
        guard let button = statusItem.button else { return }
        if !popover.isShown {
            popover.show(relativeTo: button.bounds, of: button, preferredEdge: .minY)
        }
        NSApp.activate(ignoringOtherApps: true)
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

private struct MenuPopoverView: View {
    @ObservedObject var store: SpyStore
    let engineURL: URL
    let onExecute: @MainActor (String, String, String?) -> Void
    let onUndo: @MainActor (String) -> Void
    let onRefresh: @MainActor () -> Void

    var body: some View {
        VStack(spacing: 0) {
            header
            if let alert = store.earAlert {
                HStack(spacing: 6) {
                    Image(systemName: "exclamationmark.triangle.fill")
                    Text(alert)
                        .font(.caption.weight(.semibold))
                        .lineLimit(2)
                    Spacer()
                }
                .foregroundStyle(.white)
                .padding(.horizontal, 12)
                .padding(.vertical, 8)
                .background(Color.red.opacity(0.9))
            }

            Picker("", selection: $store.selectedTab) {
                ForEach(MenuTab.allCases) { tab in
                    Text(tabLabel(tab)).tag(tab)
                }
            }
            .pickerStyle(.segmented)
            .padding(.horizontal, 12)
            .padding(.vertical, 8)

            Divider()

            ScrollView {
                LazyVStack(spacing: 10) {
                    switch store.selectedTab {
                    case .needsYou:
                        if store.needsYouCards.isEmpty {
                            emptyPlaceholder("当前无待拍板卡片", subtitle: "AIU-SPY 正在静默值守")
                        } else {
                            ForEach(store.needsYouCards) { card in
                                cardRow(card)
                            }
                        }
                    case .fyi:
                        if store.fyiCards.isEmpty {
                            emptyPlaceholder("暂无 FYI 摘要", subtitle: "09:30 / 13:30 / 18:00 汇总推送")
                        } else {
                            ForEach(store.fyiCards) { card in
                                cardRow(card)
                            }
                        }
                    case .sent:
                        if store.ledger.isEmpty {
                            emptyPlaceholder("暂无已发出记录", subtitle: "执行过的写操作与撤销入口显示在此")
                        } else {
                            ForEach(store.ledger) { entry in
                                ledgerRow(entry)
                            }
                        }
                    }
                }
                .padding(12)
            }

            if let toast = store.statusToast {
                Text(toast)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .padding(.vertical, 4)
                    .padding(.horizontal, 10)
                    .lineLimit(2)
            }

            Divider()
            footer
        }
        .frame(width: 410, height: 520)
    }

    private var header: some View {
        HStack {
            Circle()
                .fill(store.isConnected ? Color.green : Color.orange)
                .frame(width: 8, height: 8)
            Text("AIU-SPY")
                .font(.headline.weight(.bold))
            Spacer()
            Button {
                onRefresh()
            } label: {
                Image(systemName: "arrow.clockwise")
            }
            .buttonStyle(.borderless)
            .help("刷新")
        }
        .padding(.horizontal, 12)
        .padding(.top, 10)
        .padding(.bottom, 6)
    }

    private var footer: some View {
        HStack {
            Button("打开 Web 面板") {
                NSWorkspace.shared.open(engineURL)
            }
            .buttonStyle(.link)
            .font(.caption)
            Spacer()
            Button("退出") {
                NSApp.terminate(nil)
            }
            .buttonStyle(.borderless)
            .font(.caption)
            .foregroundStyle(.secondary)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 8)
    }

    private func tabLabel(_ tab: MenuTab) -> String {
        switch tab {
        case .needsYou:
            return store.needsYouCards.isEmpty ? "Needs you" : "Needs you (\(store.needsYouCards.count))"
        case .fyi:
            return store.fyiCards.isEmpty ? "FYI" : "FYI (\(store.fyiCards.count))"
        case .sent:
            return "已发出"
        }
    }

    private func emptyPlaceholder(_ title: String, subtitle: String) -> some View {
        VStack(spacing: 4) {
            Text(title).font(.subheadline.weight(.semibold))
            Text(subtitle).font(.caption).foregroundStyle(.secondary)
        }
        .frame(maxWidth: .infinity)
        .padding(.vertical, 40)
    }

    private func cardRow(_ card: Card) -> some View {
        let lines = Array(card.lines.prefix(5))
        let buttons = Array(card.buttons.prefix(3))
        let isInterrupt = card.channel == "interrupt"

        return VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Text(card.typeIcon)
                if isInterrupt {
                    Text("INTERRUPT")
                        .font(.caption2.weight(.bold))
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1)
                        .background(Color.orange.opacity(0.2))
                        .foregroundStyle(.orange)
                        .clipShape(Capsule())
                } else if card.detail?.wouldInterrupt == true {
                    Text("本应打断")
                        .font(.caption2.weight(.medium))
                        .foregroundStyle(.orange)
                }
                if let hits = card.detail?.mergedHits, hits > 1 {
                    Text("+\(hits) 已合并")
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                }
                Spacer()
                Text(card.threadKey)
                    .font(.caption2.monospaced())
                    .foregroundStyle(.tertiary)
                    .lineLimit(1)
            }

            VStack(alignment: .leading, spacing: 2) {
                ForEach(Array(lines.enumerated()), id: \.offset) { idx, line in
                    Text(line)
                        .font(idx == 0 ? .subheadline.weight(.semibold) : .caption)
                        .foregroundStyle(idx == lines.count - 1 && line.hasPrefix("因为") ? .secondary : .primary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            if card.state == "open" && !buttons.isEmpty {
                HStack(spacing: 6) {
                    ForEach(buttons) { btn in
                        if btn.isPrimary {
                            Button(btn.label) {
                                handleCardButton(card: card, button: btn)
                            }
                            .buttonStyle(.borderedProminent)
                            .controlSize(.small)
                        } else {
                            Button(btn.label) {
                                handleCardButton(card: card, button: btn)
                            }
                            .buttonStyle(.bordered)
                            .controlSize(.small)
                        }
                    }
                }
                .padding(.top, 2)
            }

            HStack(spacing: 10) {
                if let thread = card.codexThread, !thread.isEmpty {
                    Button("在终端接手") {
                        EngineClient.openCodexResumeInTerminal(
                            threadId: thread,
                            worktree: card.detail?.worktreePath ?? card.detail?.repoPath
                        )
                    }
                    .buttonStyle(.link)
                    .font(.caption)
                }
                Spacer()
                if card.state == "open" {
                    Button("少来这种") {
                        onExecute(card.threadKey, "less_like_this", card.payloadSha)
                    }
                    .buttonStyle(.borderless)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                }
            }
        }
        .padding(10)
        .background(
            RoundedRectangle(cornerRadius: 10)
                .fill(Color(nsColor: .controlBackgroundColor))
        )
        .overlay(
            RoundedRectangle(cornerRadius: 10)
                .strokeBorder(isInterrupt ? Color.orange.opacity(0.6) : Color.secondary.opacity(0.2), lineWidth: isInterrupt ? 1.5 : 1)
        )
    }

    private func handleCardButton(card: Card, button: CardButton) {
        if button.action == "handoff_terminal", let thread = card.codexThread, !thread.isEmpty {
            EngineClient.openCodexResumeInTerminal(
                threadId: thread,
                worktree: card.detail?.worktreePath ?? card.detail?.repoPath
            )
            return
        }
        if button.action == "open_detail" {
            let encoded = card.threadKey.addingPercentEncoding(withAllowedCharacters: .urlFragmentAllowed) ?? card.threadKey
            if let deepUrl = URL(string: "\(engineURL.absoluteString)/#card=\(encoded)") {
                NSWorkspace.shared.open(deepUrl)
            } else {
                NSWorkspace.shared.open(engineURL)
            }
            return
        }
        onExecute(card.threadKey, button.id, card.payloadSha)
    }

    private func ledgerRow(_ entry: LedgerRecord) -> some View {
        let undoTitle: String = {
            switch entry.outcome {
            case "partial_undone": return "继续撤销"
            case "unknown": return "撤销已确认项"
            case "failed": return "撤销已执行项"
            default: return "撤销"
            }
        }()

        return HStack {
            VStack(alignment: .leading, spacing: 2) {
                Text("\(entry.threadKey) · \(entry.choice)")
                    .font(.caption.weight(.semibold))
                    .lineLimit(1)
                Text("\(entry.via) · \(entry.outcome)")
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
            Spacer()
            if entry.canUndo {
                Button(undoTitle) {
                    onUndo(entry.id)
                }
                .buttonStyle(.bordered)
                .controlSize(.mini)
                .tint(.red)
            }
        }
        .padding(9)
        .background(
            RoundedRectangle(cornerRadius: 8)
                .fill(Color(nsColor: .controlBackgroundColor))
        )
    }
}
