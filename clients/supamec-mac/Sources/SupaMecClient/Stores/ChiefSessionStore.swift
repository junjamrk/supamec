import Combine
import Foundation
import SupaMecAPI
import SwiftUI

/// Domain Store 2: Chief conversation, SSE token streaming, and proactive Chief turns.
/// Pure HTTP/SSE over Core `/api/chief/ask` and `/api/events` — zero direct disk I/O.
@MainActor
public final class ChiefSessionStore: ObservableObject {
  @Published public var messages: [DeskChiefMessage] = []
  @Published public var proactiveTurns: [ChiefProactiveTurn] = []
  @Published public var thinking: Bool = false
  @Published public var unread: Bool = false
  @Published public var sessionId: String?
  @Published public var offlineError: String?
  @Published public var ownerSensitivityL4: Bool = {
    if UserDefaults.standard.object(forKey: "superagent.ownerSensitivityL4") == nil { return true }
    return UserDefaults.standard.bool(forKey: "superagent.ownerSensitivityL4")
  }() {
    didSet { UserDefaults.standard.set(ownerSensitivityL4, forKey: "superagent.ownerSensitivityL4") }
  }

  public let transport: CoreConnection
  public var toastHandler: ((String) -> Void)?

  public init(transport: CoreConnection) {
    self.transport = transport
  }

  public func clearConversation() {
    messages.removeAll()
    sessionId = nil
    offlineError = nil
    thinking = false
  }

  public func handleProactiveTurnSSE(eventName: String, dataString: String) {
    let cleanName = eventName.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let rawData = dataString.data(using: .utf8),
          let obj = try? JSONSerialization.jsonObject(with: rawData) as? [String: Any] else {
      return
    }
    let payload = (obj["payload"] as? [String: Any]) ?? obj
    let effectiveEvent = (obj["event"] as? String) ?? (obj["type"] as? String) ?? cleanName
    guard effectiveEvent == "chief.proactive_turn" else { return }

    let text = ((payload["text"] as? String)
      ?? (payload["message"] as? String)
      ?? (payload["answer"] as? String)
      ?? (payload["summary"] as? String)
      ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else { return }

    let ref = (payload["ref"] as? String)
      ?? (payload["episodeId"] as? String)
      ?? (payload["episode_id"] as? String)
      ?? (payload["stream"] as? String)
      ?? "chief.proactive_turn"
    let msgId = (payload["turnId"] as? String)
      ?? (payload["turn_id"] as? String)
      ?? (obj["id"] as? String)
      ?? "cpt_\(UUID().uuidString.prefix(8).lowercased())"

    let turn = ChiefProactiveTurn(
      id: msgId,
      text: text,
      reason: payload["reason"] as? String,
      episodeId: (payload["episodeId"] as? String) ?? (payload["episode_id"] as? String),
      stream: payload["stream"] as? String,
      receivedAt: Date()
    )
    if !proactiveTurns.contains(where: { $0.id == turn.id }) {
      proactiveTurns.insert(turn, at: 0)
      if proactiveTurns.count > 40 {
        proactiveTurns.removeLast(proactiveTurns.count - 40)
      }
    }

    if !messages.contains(where: { $0.id == msgId }) {
      messages.append(DeskChiefMessage(
        id: msgId,
        own: false,
        at: Date(),
        text: text,
        ref: ref
      ))
      unread = true
      toastHandler?("Chief 主动提醒：\(String(text.prefix(40)))")
    }
  }
}
