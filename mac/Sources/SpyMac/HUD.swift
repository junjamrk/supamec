import AppKit
import Foundation

private enum BookmarkVisualState {
    case idle
    case saving
    case saved
    case failed
}

private struct AdvisorTheme {
    let badgeText: String
    let accentColor: NSColor
    let badgeBackground: NSColor
    let badgeTextColor: NSColor

    static func resolve(for whisper: WhisperEntry) -> AdvisorTheme {
        switch whisper.normalizedKind {
        case "fact_check", "conflict":
            let accent = NSColor(calibratedRed: 0.96, green: 0.62, blue: 0.04, alpha: 1.0)
            return AdvisorTheme(
                badgeText: "⚡ 事实纠偏",
                accentColor: accent,
                badgeBackground: accent.withAlphaComponent(0.22),
                badgeTextColor: NSColor(calibratedRed: 1.0, green: 0.80, blue: 0.30, alpha: 1.0)
            )
        case "stance":
            let accent = NSColor(calibratedRed: 0.56, green: 0.38, blue: 0.98, alpha: 1.0)
            return AdvisorTheme(
                badgeText: "🧭 拍板立场",
                accentColor: accent,
                badgeBackground: accent.withAlphaComponent(0.24),
                badgeTextColor: NSColor(calibratedRed: 0.80, green: 0.70, blue: 1.0, alpha: 1.0)
            )
        case "mentioned":
            let accent = NSColor(calibratedRed: 0.06, green: 0.73, blue: 0.51, alpha: 1.0)
            return AdvisorTheme(
                badgeText: "🎯 点名替答",
                accentColor: accent,
                badgeBackground: accent.withAlphaComponent(0.22),
                badgeTextColor: NSColor(calibratedRed: 0.42, green: 0.95, blue: 0.74, alpha: 1.0)
            )
        case "qa_reply":
            let accent = NSColor(calibratedRed: 0.23, green: 0.55, blue: 0.98, alpha: 1.0)
            return AdvisorTheme(
                badgeText: "💬 会中问答",
                accentColor: accent,
                badgeBackground: accent.withAlphaComponent(0.22),
                badgeTextColor: NSColor(calibratedRed: 0.60, green: 0.82, blue: 1.0, alpha: 1.0)
            )
        case "gap":
            let accent = NSColor.systemOrange
            return AdvisorTheme(
                badgeText: "❓ 方案缺口",
                accentColor: accent,
                badgeBackground: accent.withAlphaComponent(0.22),
                badgeTextColor: NSColor(calibratedRed: 1.0, green: 0.78, blue: 0.42, alpha: 1.0)
            )
        case "owner":
            let accent = NSColor.systemPink
            return AdvisorTheme(
                badgeText: "👤 缺 Owner",
                accentColor: accent,
                badgeBackground: accent.withAlphaComponent(0.22),
                badgeTextColor: NSColor(calibratedRed: 1.0, green: 0.65, blue: 0.76, alpha: 1.0)
            )
        default:
            let icon = whisper.icon.isEmpty ? "⚡" : whisper.icon
            let accent = NSColor.systemPurple
            return AdvisorTheme(
                badgeText: "\(icon) 会议参谋",
                accentColor: accent,
                badgeBackground: accent.withAlphaComponent(0.22),
                badgeTextColor: NSColor(calibratedRed: 0.85, green: 0.72, blue: 1.0, alpha: 1.0)
            )
        }
    }
}

/// Floating private meeting Runtime Advisor HUD panel.
/// CRITICAL: `panel.sharingType = .none` hides this window completely from screen sharing and recordings.
@MainActor
final class HUDController {
    private let panel: NSPanel
    private let contentView: HUDContentView
    private var currentWhisper: WhisperEntry?
    private var bookmarkState: BookmarkVisualState = .idle
    private var fadeTask: Task<Void, Never>?
    private var isHovered: Bool = false
    private var globalKeyMonitor: Any?
    private var localKeyMonitor: Any?
    private let onBookmark: @MainActor (WhisperEntry) async -> Bool
    private let onOpenMeetingRoom: @MainActor (String) -> Void

    init(
        onBookmark: @escaping @MainActor (WhisperEntry) async -> Bool,
        onOpenMeetingRoom: @escaping @MainActor (String) -> Void = { _ in }
    ) {
        self.onBookmark = onBookmark
        self.onOpenMeetingRoom = onOpenMeetingRoom
        let initialRect = NSRect(x: 0, y: 0, width: 520, height: 96)
        let panel = NSPanel(
            contentRect: initialRect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        panel.level = .statusBar
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .ignoresCycle]
        panel.isFloatingPanel = true
        panel.hidesOnDeactivate = false
        panel.becomesKeyOnlyIfNeeded = true
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.ignoresMouseEvents = false
        // STRICT INVARIANT: Invisible during screen sharing / capture / recording
        panel.sharingType = .none

        let contentView = HUDContentView(frame: initialRect)
        panel.contentView = contentView

        self.panel = panel
        self.contentView = contentView

        contentView.onHoverChanged = { [weak self] hovered in
            self?.handleHoverChanged(hovered)
        }
        contentView.onBookmarkClicked = { [weak self] in
            self?.bookmarkCurrentWhisper()
        }
        contentView.onOpenMeetingRoomClicked = { [weak self] in
            guard let self, let whisper = self.currentWhisper else { return }
            self.onOpenMeetingRoom(whisper.resolvedSessionKey)
        }

        installHotkeyMonitors()
    }

    func tearDown() {
        fadeTask?.cancel()
        fadeTask = nil
        if let monitor = globalKeyMonitor {
            NSEvent.removeMonitor(monitor)
            globalKeyMonitor = nil
        }
        if let monitor = localKeyMonitor {
            NSEvent.removeMonitor(monitor)
            localKeyMonitor = nil
        }
    }

    func show(whisper: WhisperEntry) {
        currentWhisper = whisper
        bookmarkState = (whisper.bookmarked ?? false) ? .saved : .idle
        // Ensure sharingType invariant before every presentation
        panel.sharingType = .none
        contentView.configure(whisper: whisper, expanded: isHovered, bookmarkState: bookmarkState)
        layoutPanel(expanded: isHovered)

        panel.alphaValue = 0.0
        panel.orderFrontRegardless()
        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = 0.22
            panel.animator().alphaValue = 1.0
        }
        if !isHovered {
            scheduleAutoFade()
        }
    }

    func hide() {
        fadeTask?.cancel()
        fadeTask = nil
        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.35
            panel.animator().alphaValue = 0.0
        }, completionHandler: { [weak self] in
            Task { @MainActor in
                self?.panel.orderOut(nil)
            }
        })
    }

    /// P2-04: Awaits server-confirmed bookmark response BEFORE showing `"★ 已记下 ✓"`.
    /// On failure, displays an error hint and keeps the whisper selectable for retry.
    func bookmarkCurrentWhisper() {
        guard bookmarkState != .saving, let target = currentWhisper else { return }
        bookmarkState = .saving
        fadeTask?.cancel()
        panel.alphaValue = 1.0
        contentView.configure(whisper: target, expanded: isHovered, bookmarkState: .saving)

        let targetId = target.id
        Task { @MainActor [weak self] in
            guard let self else { return }
            let confirmed = await self.onBookmark(target)
            guard var active = self.currentWhisper, active.id == targetId else { return }

            if confirmed {
                active.bookmarked = true
                self.currentWhisper = active
                self.bookmarkState = .saved
            } else {
                active.bookmarked = false
                self.currentWhisper = active
                self.bookmarkState = .failed
            }
            self.contentView.configure(
                whisper: active,
                expanded: self.isHovered,
                bookmarkState: self.bookmarkState
            )
            if !self.isHovered {
                self.scheduleAutoFade()
            }
        }
    }

    private func handleHoverChanged(_ hovered: Bool) {
        isHovered = hovered
        guard let whisper = currentWhisper else { return }
        contentView.configure(whisper: whisper, expanded: hovered, bookmarkState: bookmarkState)
        layoutPanel(expanded: hovered)
        if hovered {
            fadeTask?.cancel()
            panel.alphaValue = 1.0
        } else if bookmarkState != .saving {
            scheduleAutoFade()
        }
    }

    private func scheduleAutoFade() {
        fadeTask?.cancel()
        fadeTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 20_000_000_000)
            guard !Task.isCancelled else { return }
            self?.hide()
        }
    }

    private func layoutPanel(expanded: Bool) {
        let width: CGFloat = 520
        let measured = contentView.preferredHeight(forWidth: width, expanded: expanded)
        let height = min(320, max(86, measured))
        let screenFrame = NSScreen.main?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let x = screenFrame.midX - width / 2
        let y = screenFrame.maxY - height - 24
        panel.setFrame(NSRect(x: x, y: y, width: width, height: height), display: true, animate: true)
    }

    private func installHotkeyMonitors() {
        globalKeyMonitor = NSEvent.addGlobalMonitorForEvents(matching: .keyDown) { [weak self] event in
            if Self.isBookmarkHotkey(event) {
                Task { @MainActor in self?.bookmarkCurrentWhisper() }
            }
        }
        localKeyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            if Self.isBookmarkHotkey(event) {
                Task { @MainActor in self?.bookmarkCurrentWhisper() }
                return nil
            }
            return event
        }
    }

    private static func isBookmarkHotkey(_ event: NSEvent) -> Bool {
        let mods = event.modifierFlags.intersection([.option, .command, .control, .shift])
        guard mods == [.option, .command] else { return false }
        return event.keyCode == 38 || event.charactersIgnoringModifiers?.lowercased() == "j"
    }
}

@MainActor
private final class HUDContentView: NSView {
    var onHoverChanged: ((Bool) -> Void)?
    var onBookmarkClicked: (() -> Void)?
    var onOpenMeetingRoomClicked: (() -> Void)?

    private let effectView = NSVisualEffectView()
    private let accentBar = NSView()
    private let badgeContainer = NSView()
    private let badgeLabel = NSTextField(labelWithString: "")
    private let topicLabel = NSTextField(labelWithString: "")
    private let meetingRoomButton = NSButton(title: "进入会议室 ↗", target: nil, action: nil)
    private let bookmarkButton = NSButton(title: "⌥⌘J 记下", target: nil, action: nil)
    private let bodyLabel = NSTextField(wrappingLabelWithString: "")
    private let hoverHintLabel = NSTextField(labelWithString: "")
    private let detailsDivider = NSBox()
    private let pointsLabel = NSTextField(wrappingLabelWithString: "")
    private let quoteLabel = NSTextField(wrappingLabelWithString: "")
    private let rootStack = NSStackView()

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.cornerRadius = 14
        layer?.masksToBounds = true
        layer?.borderWidth = 1
        layer?.borderColor = NSColor.white.withAlphaComponent(0.18).cgColor

        effectView.material = .hudWindow
        effectView.blendingMode = .behindWindow
        effectView.state = .active
        effectView.appearance = NSAppearance(named: .darkAqua)
        effectView.translatesAutoresizingMaskIntoConstraints = false
        addSubview(effectView)

        accentBar.wantsLayer = true
        accentBar.layer?.backgroundColor = NSColor.systemOrange.cgColor
        accentBar.translatesAutoresizingMaskIntoConstraints = false
        effectView.addSubview(accentBar)

        badgeContainer.wantsLayer = true
        badgeContainer.layer?.cornerRadius = 6
        badgeContainer.layer?.masksToBounds = true
        badgeContainer.translatesAutoresizingMaskIntoConstraints = false

        badgeLabel.font = NSFont.systemFont(ofSize: 11, weight: .bold)
        badgeLabel.lineBreakMode = .byTruncatingTail
        badgeLabel.translatesAutoresizingMaskIntoConstraints = false
        badgeContainer.addSubview(badgeLabel)
        NSLayoutConstraint.activate([
            badgeLabel.leadingAnchor.constraint(equalTo: badgeContainer.leadingAnchor, constant: 7),
            badgeLabel.trailingAnchor.constraint(equalTo: badgeContainer.trailingAnchor, constant: -7),
            badgeLabel.topAnchor.constraint(equalTo: badgeContainer.topAnchor, constant: 2),
            badgeLabel.bottomAnchor.constraint(equalTo: badgeContainer.bottomAnchor, constant: -2)
        ])

        topicLabel.font = NSFont.systemFont(ofSize: 11, weight: .medium)
        topicLabel.textColor = NSColor.white.withAlphaComponent(0.62)
        topicLabel.lineBreakMode = .byTruncatingTail
        topicLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        meetingRoomButton.bezelStyle = .recessed
        meetingRoomButton.isBordered = false
        meetingRoomButton.font = NSFont.systemFont(ofSize: 11, weight: .semibold)
        meetingRoomButton.contentTintColor = NSColor(calibratedRed: 0.68, green: 0.84, blue: 1.0, alpha: 1.0)
        meetingRoomButton.target = self
        meetingRoomButton.action = #selector(didClickMeetingRoom)

        bookmarkButton.bezelStyle = .recessed
        bookmarkButton.isBordered = false
        bookmarkButton.font = NSFont.monospacedSystemFont(ofSize: 11, weight: .medium)
        bookmarkButton.contentTintColor = NSColor.white.withAlphaComponent(0.75)
        bookmarkButton.target = self
        bookmarkButton.action = #selector(didClickBookmark)

        let spacer = NSView()
        spacer.setContentHuggingPriority(.defaultLow, for: .horizontal)

        let topRow = NSStackView(views: [badgeContainer, topicLabel, spacer, meetingRoomButton, bookmarkButton])
        topRow.orientation = .horizontal
        topRow.alignment = .centerY
        topRow.spacing = 8

        bodyLabel.font = NSFont.systemFont(ofSize: 14, weight: .semibold)
        bodyLabel.textColor = NSColor.white.withAlphaComponent(0.96)
        bodyLabel.maximumNumberOfLines = 4
        bodyLabel.lineBreakMode = .byWordWrapping
        bodyLabel.preferredMaxLayoutWidth = 480

        hoverHintLabel.font = NSFont.systemFont(ofSize: 10, weight: .regular)
        hoverHintLabel.textColor = NSColor.white.withAlphaComponent(0.45)
        hoverHintLabel.alignment = .right
        hoverHintLabel.isHidden = true

        detailsDivider.boxType = .separator
        detailsDivider.isHidden = true

        pointsLabel.font = NSFont.systemFont(ofSize: 12, weight: .medium)
        pointsLabel.textColor = NSColor.white.withAlphaComponent(0.9)
        pointsLabel.maximumNumberOfLines = 6
        pointsLabel.lineBreakMode = .byWordWrapping
        pointsLabel.preferredMaxLayoutWidth = 480
        pointsLabel.isHidden = true

        quoteLabel.font = NSFont.systemFont(ofSize: 11.5, weight: .regular)
        quoteLabel.textColor = NSColor.white.withAlphaComponent(0.65)
        quoteLabel.maximumNumberOfLines = 3
        quoteLabel.lineBreakMode = .byWordWrapping
        quoteLabel.preferredMaxLayoutWidth = 480
        quoteLabel.isHidden = true

        rootStack.orientation = .vertical
        rootStack.alignment = .leading
        rootStack.spacing = 7
        rootStack.translatesAutoresizingMaskIntoConstraints = false
        rootStack.addArrangedSubview(topRow)
        rootStack.addArrangedSubview(bodyLabel)
        rootStack.addArrangedSubview(hoverHintLabel)
        rootStack.addArrangedSubview(detailsDivider)
        rootStack.addArrangedSubview(pointsLabel)
        rootStack.addArrangedSubview(quoteLabel)
        effectView.addSubview(rootStack)

        NSLayoutConstraint.activate([
            effectView.leadingAnchor.constraint(equalTo: leadingAnchor),
            effectView.trailingAnchor.constraint(equalTo: trailingAnchor),
            effectView.topAnchor.constraint(equalTo: topAnchor),
            effectView.bottomAnchor.constraint(equalTo: bottomAnchor),

            accentBar.leadingAnchor.constraint(equalTo: effectView.leadingAnchor),
            accentBar.topAnchor.constraint(equalTo: effectView.topAnchor),
            accentBar.bottomAnchor.constraint(equalTo: effectView.bottomAnchor),
            accentBar.widthAnchor.constraint(equalToConstant: 4),

            rootStack.leadingAnchor.constraint(equalTo: effectView.leadingAnchor, constant: 16),
            rootStack.trailingAnchor.constraint(equalTo: effectView.trailingAnchor, constant: -14),
            rootStack.topAnchor.constraint(equalTo: effectView.topAnchor, constant: 11),
            rootStack.bottomAnchor.constraint(lessThanOrEqualTo: effectView.bottomAnchor, constant: -11),

            topRow.widthAnchor.constraint(equalTo: rootStack.widthAnchor),
            bodyLabel.widthAnchor.constraint(equalTo: rootStack.widthAnchor),
            hoverHintLabel.widthAnchor.constraint(equalTo: rootStack.widthAnchor),
            detailsDivider.widthAnchor.constraint(equalTo: rootStack.widthAnchor),
            pointsLabel.widthAnchor.constraint(equalTo: rootStack.widthAnchor),
            quoteLabel.widthAnchor.constraint(equalTo: rootStack.widthAnchor)
        ])

        let tracking = NSTrackingArea(
            rect: bounds,
            options: [.mouseEnteredAndExited, .activeAlways, .inVisibleRect],
            owner: self,
            userInfo: nil
        )
        addTrackingArea(tracking)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    func configure(whisper: WhisperEntry, expanded: Bool, bookmarkState: BookmarkVisualState) {
        let theme = AdvisorTheme.resolve(for: whisper)
        accentBar.layer?.backgroundColor = theme.accentColor.cgColor
        layer?.borderColor = theme.accentColor.withAlphaComponent(0.38).cgColor

        badgeContainer.layer?.backgroundColor = theme.badgeBackground.cgColor
        badgeLabel.stringValue = theme.badgeText
        badgeLabel.textColor = theme.badgeTextColor

        let cleanedTopic = whisper.topic.trimmingCharacters(in: .whitespacesAndNewlines)
        topicLabel.stringValue = cleanedTopic.isEmpty ? "" : "· \(cleanedTopic)"
        topicLabel.isHidden = cleanedTopic.isEmpty

        bodyLabel.stringValue = whisper.text

        switch bookmarkState {
        case .idle:
            bookmarkButton.title = "⌥⌘J 记下"
            bookmarkButton.contentTintColor = NSColor.white.withAlphaComponent(0.76)
        case .saving:
            bookmarkButton.title = "保存中…"
            bookmarkButton.contentTintColor = NSColor.white.withAlphaComponent(0.6)
        case .saved:
            bookmarkButton.title = "★ 已记下 ✓"
            bookmarkButton.contentTintColor = .systemYellow
        case .failed:
            bookmarkButton.title = "⚠ 失败·重试"
            bookmarkButton.contentTintColor = .systemOrange
        }

        let cleanPoints = (whisper.talkingPoints ?? [])
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        let cleanQuote = (whisper.sourceQuote ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let hasExtra = !cleanPoints.isEmpty || !cleanQuote.isEmpty

        if expanded && hasExtra {
            hoverHintLabel.isHidden = true
            detailsDivider.isHidden = false
            if !cleanPoints.isEmpty {
                let bulletText = cleanPoints.map { "• \($0)" }.joined(separator: "\n")
                pointsLabel.stringValue = "建议要点：\n\(bulletText)"
                pointsLabel.isHidden = false
            } else {
                pointsLabel.stringValue = ""
                pointsLabel.isHidden = true
            }
            if !cleanQuote.isEmpty {
                quoteLabel.stringValue = "依据摘录：「\(cleanQuote)」"
                quoteLabel.isHidden = false
            } else {
                quoteLabel.stringValue = ""
                quoteLabel.isHidden = true
            }
        } else {
            detailsDivider.isHidden = true
            pointsLabel.isHidden = true
            quoteLabel.isHidden = true
            if hasExtra {
                let hintParts = [
                    !cleanPoints.isEmpty ? "\(cleanPoints.count) 条要点" : nil,
                    !cleanQuote.isEmpty ? "依据摘录" : nil
                ].compactMap { $0 }
                hoverHintLabel.stringValue = "悬停展开 \(hintParts.joined(separator: " & "))"
                hoverHintLabel.isHidden = false
            } else {
                hoverHintLabel.isHidden = true
            }
        }
    }

    func preferredHeight(forWidth width: CGFloat, expanded: Bool) -> CGFloat {
        let contentWidth = max(240, width - 30)
        bodyLabel.preferredMaxLayoutWidth = contentWidth
        pointsLabel.preferredMaxLayoutWidth = contentWidth
        quoteLabel.preferredMaxLayoutWidth = contentWidth
        needsLayout = true
        layoutSubtreeIfNeeded()
        let fitted = rootStack.fittingSize.height
        return fitted + 24
    }

    @objc private func didClickBookmark() {
        onBookmarkClicked?()
    }

    @objc private func didClickMeetingRoom() {
        onOpenMeetingRoomClicked?()
    }

    override func mouseEntered(with event: NSEvent) {
        onHoverChanged?(true)
    }

    override func mouseExited(with event: NSEvent) {
        onHoverChanged?(false)
    }
}
