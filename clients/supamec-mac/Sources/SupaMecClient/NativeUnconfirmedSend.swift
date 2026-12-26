import SupaMecAPI
import SwiftUI

typealias UnconfirmedSend = SessionDetail.ResultValue.UnconfirmedSend

/// The owner's answer about a message that may or may not have arrived.
enum UnconfirmedSendChoice: String, CaseIterable {
  case sent, drop, again

  var action: ResolveIntentBody.Action {
    switch self {
    case .sent: return .markSent
    case .drop: return .abandon
    case .again: return .resend
    }
  }
}

/// What the owner reads after choosing. `putBack` is text for the message box.
struct SettledSend: Equatable {
  let key: String
  var refused = false
  var putBack: String?
}

private extension OutboundOp {
  /// The words as written, without the twin's mark that sending adds.
  var message: String? {
    switch self {
    case .op(.send(let message)): return message.text
    case .op(.reply(let message)): return message.text
    default: return nil
    }
  }
}

extension CoreClient {
  /// Sending again only puts the text back in front of the owner: on the draft Core made when it can still be sent,
  /// otherwise in the message box (web session-delivery.js settleSend).
  func settle(_ send: UnconfirmedSend, _ choice: UnconfirmedSendChoice, in sessionID: String) async -> SettledSend {
    let result: ResolveIntentResponse
    do {
      // Sending again waits for the source to answer.
      result = try await self.send(CoreAPI.resolveIntent(intentKey: send.id, ResolveIntentBody(action: choice.action)),
                                   timeout: 60, serverMessages: true)
    } catch CoreError.server(_, _, "conflict") {
      return SettledSend(key: "send_refused_source", refused: true)
    } catch CoreError.server(_, _, "invalid_state"), CoreError.missing {
      return SettledSend(key: "send_refused_settled", refused: true)
    } catch {
      return SettledSend(key: "send_refused_failed", refused: true)
    }
    switch result.action {
    case .abandon: return SettledSend(key: "send_settled_dropped")
    case .markSent: return SettledSend(key: choice == .again ? "send_settled_arrived" : "send_settled_sent")
    case .undocumented: return SettledSend(key: "send_refused_failed", refused: true)
    case .resend: break
    }
    let draft = result.intent
    if let latest = try? await self.send(CoreAPI.getSession(sessionId: sessionID)),
       let card = latest.delivery, card.id == draft.idempotencyKey,
       card.messageId == nil || card.messageId == latest.messages.last?.id {
      return SettledSend(key: "send_settled_card")
    }
    _ = try? await self.send(CoreAPI.decideDelivery(sessionId: sessionID, deliveryId: draft.idempotencyKey,
                                                   DecideDeliveryBody(decision: .reject, version: draft.draftRevision)))
    return SettledSend(key: "send_settled_box", putBack: draft.op.message ?? send.text)
  }
}

extension NativeRoomModel {
  func settle(_ send: UnconfirmedSend, _ choice: UnconfirmedSendChoice) {
    if choice == .again, session?.level == .observe {
      notice = NativeRoomNotice("send_refused_observe")
      return
    }
    perform("send_refused_failed") { [self] in
      // The room reloads as soon as Core records the answer, which must not lose the text on its way to the message box.
      await Task {
        let settled = await context.client.settle(send, choice, in: identity.id)
        guard identity.connection == SessionConnection(context, owner: identity.owner) else { return }
        if let text = settled.putBack {
          reply = reply.isEmpty ? text : text + "\n" + reply
          privateMode = false
        }
        await context.refresh()
        suspend()
        notice = NativeRoomNotice(settled.key, warning: settled.refused)
        tick()
      }.value
    }
  }
}

@MainActor
struct NativeUnconfirmedSendCard: View {
  @ObservedObject var room: NativeRoomModel
  let send: UnconfirmedSend

  var body: some View {
    NativeRoomPanel(tint: .orange) {
      NativeRoomHeading(title: sessionText("send_unsure_title"), symbol: "questionmark.circle")
      Text(verbatim: send.text).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
      Text(verbatim: sessionText(send.accepted ? "send_unsure_accepted" : "send_unsure_stopped")
        + (L10n.isEnglish ? " " : "") + sessionText("send_unsure_hint"))
        .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
      NativeRoomActions {
        ForEach(UnconfirmedSendChoice.allCases, id: \.self) { choice in
          Button(sessionText("send_unsure_" + choice.rawValue)) { room.settle(send, choice) }
            .accessibilityIdentifier("delivery.unsure.\(choice.rawValue)." + send.id)
        }
      }
      .buttonStyle(.bordered)
      .controlSize(.small)
    }
    .disabled(room.busy)
  }
}
