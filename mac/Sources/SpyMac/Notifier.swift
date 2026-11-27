import Foundation
import UserNotifications

/// Actionable UNUserNotificationCenter banners for local Interrupt cards.
/// Safely no-ops when executed as an unbundled CLI binary (where UNUserNotificationCenter would abort).
@MainActor
final class Notifier: NSObject, UNUserNotificationCenterDelegate {
    private let onExecute: @MainActor (String, String) -> Void
    private let isAvailable: Bool
    private var registeredCategories: Set<UNNotificationCategory> = []

    init(onExecute: @escaping @MainActor (String, String) -> Void) {
        self.onExecute = onExecute
        self.isAvailable =
            Bundle.main.bundleURL.pathExtension == "app"
            && Bundle.main.bundleIdentifier != nil
        super.init()

        if isAvailable {
            let center = UNUserNotificationCenter.current()
            center.delegate = self
            center.requestAuthorization(options: [.alert, .badge]) { _, _ in }
        }
    }

    func notifyInterrupt(card: Card) {
        guard isAvailable else { return }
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
        content.userInfo = [
            "thread_key": card.threadKey,
            "primary_choice": primaryButton?.id ?? ""
        ]

        let request = UNNotificationRequest(
            identifier: card.threadKey,
            content: content,
            trigger: nil
        )
        center.add(request)
    }

    func removeNotification(threadKey: String) {
        guard isAvailable else { return }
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
        let threadKey = userInfo["thread_key"] as? String ?? response.notification.request.identifier
        let actionId = response.actionIdentifier

        let choice: String?
        if actionId.hasPrefix("EXEC::") {
            choice = String(actionId.dropFirst(6))
        } else if actionId == "DISMISS" {
            choice = "dismiss"
        } else {
            choice = nil
        }

        if let choice, !choice.isEmpty {
            Task { @MainActor [weak self] in
                self?.onExecute(threadKey, choice)
            }
        }
        completionHandler()
    }
}
