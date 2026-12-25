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
  public var onAfterTurnCompleted: (@MainActor () async -> Void)?

  public init(transport: CoreConnection) {
    self.transport = transport
  }

  public var resolvedSensitivity: String {
    ownerSensitivityL4 ? "L4" : "L3"
  }

  public func markRead() {
    unread = false
  }

  public func clearConversation() {
    messages.removeAll()
    sessionId = nil
    offlineError = nil
    thinking = false
  }

  public func appendLocalSystemMessage(id: String = "cr_\(UUID().uuidString.prefix(8))", text: String, ref: String?) {
    if !messages.contains(where: { $0.id == id }) {
      messages.append(DeskChiefMessage(id: id, own: false, at: Date(), text: text, ref: ref))
    }
  }

  public func ask(
    _ raw: String,
    sensitivityOverride: String? = nil,
    contextEpisodeId: String? = nil,
    selectedIds: [String] = []
  ) async {
    let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else { return }

    let historyPayload = messages.suffix(8).map {
      ["role": $0.own ? "user" : "assistant", "content": String($0.text.prefix(1500))]
    }
    messages.append(DeskChiefMessage(
      id: "cu_\(UUID().uuidString.prefix(8))",
      own: true,
      at: Date(),
      text: text,
      ref: nil
    ))
    offlineError = nil

    guard let client = transport.client else {
      let offlineMsg = "本机 Core 服务离线，暂时无法发送对话，请检查连接后重试。"
      offlineError = offlineMsg
      messages.append(DeskChiefMessage(
        id: "ca_offline_\(UUID().uuidString.prefix(6))",
        own: false,
        at: Date(),
        text: offlineMsg,
        ref: "offline",
        isOfflineError: true
      ))
      return
    }

    var payload: [String: Any] = [
      "question": text,
      "sensitivity": sensitivityOverride ?? resolvedSensitivity,
      "requestId": UUID().uuidString.lowercased(),
      "history": historyPayload,
      "maxTurns": 8,
      "timeoutMs": 45_000,
    ]
    if let sid = sessionId {
      payload["sessionId"] = sid
    }
    if let ep = contextEpisodeId {
      payload["episodeId"] = ep
    }
    if !selectedIds.isEmpty {
      payload["selectedIds"] = selectedIds
    }

    guard let reqBody = try? JSONSerialization.data(withJSONObject: payload) else {
      return
    }

    thinking = true
    defer { thinking = false }

    do {
      let ask = CoreRequest<JSONValue>(
        method: .post, path: ["api", "chief", "ask"], query: [URLQueryItem(name: "stream", value: "1")], json: reqBody
      )
      let resp = try await client.eventsOrJSON(ask, timeout: 60)
      switch resp {
      case .json(let data):
        let res = try JSONDecoder().decode(SuperAgentChiefAnswer.self, from: data)
        var footers: [String] = []
        if let tools = res.toolCalls, !tools.isEmpty {
          footers.append("工具：" + tools.map(\.name).joined(separator: " → "))
        }
        if let m = res.meter {
          let sec = String(format: "%.1fs", Double(m.elapsedMs) / 1000.0)
          let usage = nativeUsageText(input: Double(m.inputTokens), output: Double(m.outputTokens), cached: Double(m.cachedInputTokens)) {
            $0.formatted(.number.precision(.fractionLength(0)))
          }
          footers.append("\(usage) · \(m.turns) 轮 · \(sec)")
        }
        if let drafts = res.draftKeys, !drafts.isEmpty {
          footers.append("已生成 \(drafts.count) 份待审批草稿（未外发）")
        }
        let body = footers.isEmpty ? res.answer : "\(res.answer)\n\n[\(footers.joined(separator: " · "))]"
        let ref = res.citations?.first ?? res.model ?? "api/chief/ask"
        messages.append(DeskChiefMessage(
          id: "ca_\(UUID().uuidString.prefix(8))",
          own: false,
          at: Date(),
          text: body,
          ref: ref
        ))
        unread = true
        await onAfterTurnCompleted?()

      case .events(let stream):
        let msgId = "ca_\(UUID().uuidString.prefix(8))"
        messages.append(DeskChiefMessage(id: msgId, own: false, at: Date(), text: "", ref: "api/chief/ask"))
        var accumulated = ""
        var toolNames: [String] = []
        var finalRef: String? = "api/chief/ask"

        for try await ev in stream {
          guard let rawData = ev.data.data(using: .utf8),
                let obj = try? JSONSerialization.jsonObject(with: rawData) as? [String: Any] else {
            continue
          }
          let chunkType = (obj["type"] as? String) ?? ev.name ?? ""
          switch chunkType {
          case "text_delta", "delta", "token":
            let delta = (obj["text"] as? String) ?? (obj["delta"] as? String) ?? ""
            accumulated += delta
            if let idx = messages.firstIndex(where: { $0.id == msgId }) {
              messages[idx].text = accumulated
            }
          case "tool_call":
            if let name = obj["name"] as? String, !name.isEmpty {
              toolNames.append(name)
            }
          case "done":
            if let resultObj = obj["result"] as? [String: Any],
               let answer = resultObj["answer"] as? String, !answer.isEmpty {
              accumulated = answer
            } else if let answer = obj["answer"] as? String, !answer.isEmpty {
              accumulated = answer
            }
            if let model = obj["model"] as? String, !model.isEmpty {
              finalRef = model
            }
            if let sid = obj["sessionId"] as? String ?? obj["session_id"] as? String {
              sessionId = sid
            }
          case "error":
            let errText = (obj["message"] as? String) ?? (obj["error"] as? String) ?? "Chief SSE 流出错"
            throw NSError(domain: "ChiefSSE", code: 1, userInfo: [NSLocalizedDescriptionKey: errText])
          case "chief.proactive_turn":
            handleProactiveTurnSSE(eventName: chunkType, dataString: ev.data)
          default:
            break
          }
        }

        if let idx = messages.firstIndex(where: { $0.id == msgId }) {
          let footer = toolNames.isEmpty ? "" : "\n\n[工具：\(toolNames.joined(separator: " → "))]"
          messages[idx].text = (accumulated.isEmpty ? "（助手未返回文本）" : accumulated) + footer
          messages[idx].ref = finalRef
        }
        unread = true
        await onAfterTurnCompleted?()
      }
    } catch {
      let offlineMsg = "请求失败，本机助手服务当前离线：\(error.localizedDescription)"
      offlineError = offlineMsg
      messages.append(DeskChiefMessage(
        id: "ca_offline_\(UUID().uuidString.prefix(6))",
        own: false,
        at: Date(),
        text: offlineMsg,
        ref: "offline",
        isOfflineError: true
      ))
    }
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
