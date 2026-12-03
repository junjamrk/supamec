import Foundation
import UserNotifications

/// Actionable UNUserNotificationCenter banners for local Interrupt cards.
/// Safely guards bundle check when executed as an unbundled CLI binary and exposes `canNotify`
/// so `StateProbe` reports accurate local notification capability to `spy-engine` (P1-19).
@MainActor
final class Notifier: NSObject, UNUserNotificationCenterDelegate {
    private let onExecute: @MainActor (String, String, String) -> Void
    private let onReconfirmRequired: @MainActor (String) -> Void
    private let onActMatter: @MainActor (String, String) -> Void
    private let onOpenSession: @MainActor (String) -> Void
    private let isBundled: Bool
    private var isAuthorized: Bool = false
    private var registeredCategories: Set<UNNotificationCategory> = []

    var onAuthorizationChanged: (@MainActor (Bool) -> Void)?

    /// True ONLY when running inside a valid `.app` bundle with `bundleIdentifier != nil`
    /// AND macOS notification authorization has been granted.
    var canNotify: Bool {
        isBundled && isAuthorized
    }

    init(
        onExecute: @escaping @MainActor (String, String, String) -> Void,
        onReconfirmRequired: @escaping @MainActor (String) -> Void,
        onActMatter: @escaping @MainActor (String, String) -> Void = { _, _ in },
        onOpenSession: @escaping @MainActor (String) -> Void = { _ in }
    ) {
        self.onExecute = onExecute
        self.onReconfirmRequired = onReconfirmRequired
        self.onActMatter = onActMatter
        self.onOpenSession = onOpenSession
        self.isBundled =
            Bundle.main.bundleURL.pathExtension == "app"
            && Bundle.main.bundleIdentifier != nil
        super.init()

        if isBundled {
            let center = UNUserNotificationCenter.current()
            center.delegate = self
            refreshAuthorizationStatus()
            center.requestAuthorization(options: [.alert, .badge]) { [weak self] granted, _ in
                Task { @MainActor [weak self] in
                    guard let self else { return }
                    self.updateAuthorized(granted)
                    self.refreshAuthorizationStatus()
                }
            }
        }
    }

    func refreshAuthorizationStatus() {
        guard isBundled else { return }
        UNUserNotificationCenter.current().getNotificationSettings { [weak self] settings in
            let allowed = settings.authorizationStatus == .authorized
                || settings.authorizationStatus == .provisional
            Task { @MainActor [weak self] in
                self?.updateAuthorized(allowed)
            }
        }
    }

    private func updateAuthorized(_ granted: Bool) {
        guard isAuthorized != granted else { return }
        isAuthorized = granted
        onAuthorizationChanged?(canNotify)
    }

    func notifyInterrupt(card: Card) {
        guard canNotify else { return }
        let center = UNUserNotificationCenter.current()

        let primaryButton = card.buttons.first(where: { $0.isPrimary }) ?? card.buttons.first
        let categoryId = "AIU_SPY_INT_\(primaryButton?.id ?? "default")"

        var actions: [UNNotificationAction] = []
        if let primary = primaryButton {
            // Empty options ensures 1-tap background execution without opening any window
            actions.append(
                UNNotificationAction(
                    identifier: "EXEC::\(primary.id)",
                    title: primary.label,
                    options: []
                )
            )
        }
        actions.append(
            UNNotificationAction(
                identifier: "DISMISS",
                title: "忽略",
                options: [.destructive]
            )
        )

        let category = UNNotificationCategory(
            identifier: categoryId,
            actions: actions,
            intentIdentifiers: [],
            options: []
        )
        registeredCategories.update(with: category)
        center.setNotificationCategories(registeredCategories)

        let content = UNMutableNotificationContent()
        content.title = "\(card.typeIcon) \(card.lines.first ?? "AIU-SPY 需要你拍板")"
        if card.lines.count > 1 {
            content.body = card.lines.dropFirst().prefix(2).joined(separator: "\n")
        }
        content.categoryIdentifier = categoryId
        // P0-01: Pin displayed payload_sha in notification userInfo
        content.userInfo = [
            "thread_key": card.threadKey,
            "primary_choice": primaryButton?.id ?? "",
            "payload_sha": card.payloadSha ?? ""
        ]

        let request = UNNotificationRequest(
            identifier: card.threadKey,
            content: content,
            trigger: nil
        )
        center.add(request)
    }

    func notifyInterrupt(matter: Matter) {
        guard canNotify else { return }
        let center = UNUserNotificationCenter.current()
        let categoryId = "AIU_SPY_MATTER_INT"

        let actions: [UNNotificationAction] = [
            UNNotificationAction(identifier: "MATTER::approve", title: "批准发出", options: []),
            UNNotificationAction(identifier: "MATTER::dismiss", title: "不回", options: [.destructive])
        ]
        let category = UNNotificationCategory(
            identifier: categoryId,
            actions: actions,
            intentIdentifiers: [],
            options: []
        )
        registeredCategories.update(with: category)
        center.setNotificationCategories(registeredCategories)

        let content = UNMutableNotificationContent()
        content.title = "🔴 \(matter.originTitle) · \(matter.title)"
        content.body = matter.draftText.isEmpty ? matter.judgment : "草稿：\(matter.draftText)"
        content.categoryIdentifier = categoryId
        content.userInfo = [
            "matter_id": matter.id,
            "session_key": matter.originSessionKey
        ]

        let request = UNNotificationRequest(
            identifier: "matter:\(matter.id)",
            content: content,
            trigger: nil
        )
        center.add(request)
    }

    func removeMatterNotification(matterId: String) {
        guard isBundled else { return }
        UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: ["matter:\(matterId)"])
    }

    func removeNotification(threadKey: String) {
        guard isBundled else { return }
        UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [threadKey])
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        completionHandler([.banner, .list])
    }

    nonisolated func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let userInfo = response.notification.request.content.userInfo
        let actionId = response.actionIdentifier

        if let matterId = userInfo["matter_id"] as? String, !matterId.isEmpty {
            let sessionKey = userInfo["session_key"] as? String ?? "chief"
            if actionId.hasPrefix("MATTER::") {
                let action = String(actionId.dropFirst("MATTER::".count))
                Task { @MainActor [weak self] in
                    self?.onActMatter(matterId, action)
                }
            } else {
                Task { @MainActor [weak self] in
                    self?.onOpenSession(sessionKey)
                }
            }
            completionHandler()
            return
        }

        let threadKey = userInfo["thread_key"] as? String ?? response.notification.request.identifier
        let rawSha = userInfo["payload_sha"] as? String
        let payloadSha = (rawSha?.isEmpty == false) ? rawSha : nil

        let choice: String?
        if actionId.hasPrefix("EXEC::") {
            choice = String(actionId.dropFirst(6))
        } else if actionId == "DISMISS" {
            choice = "dismiss"
        } else {
            choice = nil
        }

        if let choice, !choice.isEmpty {
            if let validSha = payloadSha, !validSha.isEmpty {
                Task { @MainActor [weak self] in
                    self?.onExecute(threadKey, choice, validSha)
                }
            } else {
                // P0-01 / R2-01: Legacy notification without payload_sha MUST NOT substitute
                // current store SHA — open the popover/card for explicit user reconfirmation.
                Task { @MainActor [weak self] in
                    self?.onReconfirmRequired(threadKey)
                }
            }
        }
        completionHandler()
    }
}
