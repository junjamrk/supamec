import AppKit
import Foundation

private enum BookmarkVisualState {
    case idle
    case saving
    case saved
    case failed
}

/// Floating private meeting HUD panel.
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

    init(onBookmark: @escaping @MainActor (WhisperEntry) async -> Bool) {
        self.onBookmark = onBookmark
        let initialRect = NSRect(x: 0, y: 0, width: 460, height: 74)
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
        // Invisible during screen sharing / capture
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

        installHotkeyMonitors()
    }

    func show(whisper: WhisperEntry) {
        currentWhisper = whisper
        bookmarkState = (whisper.bookmarked ?? false) ? .saved : .idle
        contentView.configure(whisper: whisper, expanded: isHovered, bookmarkState: bookmarkState)
        layoutPanel(expanded: isHovered)

        panel.alphaValue = 0.0
        panel.orderFrontRegardless()
        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = 0.22
            panel.animator().alphaValue = 1.0
        }
        scheduleAutoFade()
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

    /// P2-04: Awaits server-confirmed bookmark response BEFORE showing `"已记下 ✓"`.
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
        let hasQuote = !(currentWhisper?.sourceQuote?.isEmpty ?? true)
        let width: CGFloat = 460
        let height: CGFloat = (expanded && hasQuote) ? 118 : 74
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

    private let effectView = NSVisualEffectView()
    private let titleLabel = NSTextField(labelWithString: "")
    private let hintButton = NSButton(title: "⌥⌘J 记下", target: nil, action: nil)
    private let quoteLabel = NSTextField(wrappingLabelWithString: "")

    override init(frame frameRect: NSRect) {
        super.init(frame: frameRect)
        wantsLayer = true
        layer?.cornerRadius = 14
        layer?.masksToBounds = true
        layer?.borderWidth = 1
        layer?.borderColor = NSColor.white.withAlphaComponent(0.16).cgColor

        effectView.material = .hudWindow
        effectView.blendingMode = .behindWindow
        effectView.state = .active
        effectView.translatesAutoresizingMaskIntoConstraints = false
        addSubview(effectView)

        titleLabel.font = NSFont.systemFont(ofSize: 15, weight: .semibold)
        titleLabel.textColor = .labelColor
        titleLabel.lineBreakMode = .byTruncatingTail
        titleLabel.maximumNumberOfLines = 2
        titleLabel.translatesAutoresizingMaskIntoConstraints = false

        hintButton.bezelStyle = .recessed
        hintButton.isBordered = false
        hintButton.font = NSFont.monospacedSystemFont(ofSize: 11, weight: .medium)
        hintButton.contentTintColor = .secondaryLabelColor
        hintButton.target = self
        hintButton.action = #selector(didClickBookmark)
        hintButton.translatesAutoresizingMaskIntoConstraints = false

        quoteLabel.font = NSFont.systemFont(ofSize: 12, weight: .regular)
        quoteLabel.textColor = .secondaryLabelColor
        quoteLabel.maximumNumberOfLines = 2
        quoteLabel.isHidden = true
        quoteLabel.translatesAutoresizingMaskIntoConstraints = false

        effectView.addSubview(titleLabel)
        effectView.addSubview(hintButton)
        effectView.addSubview(quoteLabel)

        NSLayoutConstraint.activate([
            effectView.leadingAnchor.constraint(equalTo: leadingAnchor),
            effectView.trailingAnchor.constraint(equalTo: trailingAnchor),
            effectView.topAnchor.constraint(equalTo: topAnchor),
            effectView.bottomAnchor.constraint(equalTo: bottomAnchor),

            titleLabel.leadingAnchor.constraint(equalTo: effectView.leadingAnchor, constant: 16),
            titleLabel.trailingAnchor.constraint(lessThanOrEqualTo: hintButton.leadingAnchor, constant: -10),
            titleLabel.topAnchor.constraint(equalTo: effectView.topAnchor, constant: 14),

            hintButton.trailingAnchor.constraint(equalTo: effectView.trailingAnchor, constant: -14),
            hintButton.centerYAnchor.constraint(equalTo: titleLabel.centerYAnchor),

            quoteLabel.leadingAnchor.constraint(equalTo: effectView.leadingAnchor, constant: 16),
            quoteLabel.trailingAnchor.constraint(equalTo: effectView.trailingAnchor, constant: -16),
            quoteLabel.topAnchor.constraint(equalTo: titleLabel.bottomAnchor, constant: 8)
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
        let prefix = whisper.icon.isEmpty ? "" : "\(whisper.icon) "
        titleLabel.stringValue = "\(prefix)\(whisper.text)"
        switch bookmarkState {
        case .idle:
            hintButton.title = "⌥⌘J 记下"
            hintButton.contentTintColor = .secondaryLabelColor
        case .saving:
            hintButton.title = "保存中…"
            hintButton.contentTintColor = .secondaryLabelColor
        case .saved:
            hintButton.title = "★ 已记下 ✓"
            hintButton.contentTintColor = .systemYellow
        case .failed:
            hintButton.title = "⚠ 失败·重试"
            hintButton.contentTintColor = .systemOrange
        }

        if let quote = whisper.sourceQuote, !quote.isEmpty, expanded {
            quoteLabel.stringValue = "出处：「\(quote)」"
            quoteLabel.isHidden = false
        } else {
            quoteLabel.stringValue = ""
            quoteLabel.isHidden = true
        }
    }

    @objc private func didClickBookmark() {
        onBookmarkClicked?()
    }

    override func mouseEntered(with event: NSEvent) {
        onHoverChanged?(true)
    }

    override func mouseExited(with event: NSEvent) {
        onHoverChanged?(false)
    }
}
