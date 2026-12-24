import SwiftUI
import SupaMecAPI

@MainActor
struct NativeRoomUndoCard: View {
  @ObservedObject var room: NativeRoomModel
  let card: SessionDelivery
  let undo: SessionDelivery.Undo

  /// 可见时的上报之间也要照常倒数，所以优先用卡片自己按真实时间算出的剩余。
  private var remainingMs: Int { room.undoRemainingMs ?? undo.remainingMs }

  private var remaining: String {
    let seconds = Int(ceil(Double(max(0, remainingMs)) / 1000))
    return String(format: "%d:%02d", seconds / 60, seconds % 60)
  }

  var body: some View {
    let duration = Double(undo.remainingMs) + Double(undo.visibleMs)
    // 到了 0:00 也可能还在等来源恢复。没发出去之前都能撤回。
    let expired = undo.phase == .closed
    NativeRoomPanel(tint: .orange) {
      VStack(alignment: .leading, spacing: 12) {
        HStack(spacing: 8) {
          SuperAssistantAvatarView(store: room.context.store, size: 26)
          Badge(text: sessionText("conv_auto_badge"), foreground: DeskColors.warning, background: DeskColors.warningBackground)
          Text(sessionText(expired ? "conv_undo_expired" : "conv_undo_window")).font(.headline)
            .accessibilityAddTraits(.isHeader)
          Spacer()
          Text(verbatim: remaining).font(.callout.monospaced())
        }
        Text(verbatim: card.text).textSelection(.enabled)
          .fixedSize(horizontal: false, vertical: true)
      }
      .background(NativeRoomUndoPreview(visibility: room.visibility, card: card).accessibilityHidden(true))
      ProgressView(value: duration > 0 ? min(1, max(0, Double(remainingMs) / duration)) : 0)
        .tint(.orange)
        .accessibilityLabel(sessionText("conv_undo_window"))
        .accessibilityValue(remaining)
      Text(sessionText("conv_always_ask")).font(.caption).foregroundStyle(.secondary)
      NativeRoomActions {
        NativeRoomUndoButton(room: room, card: card)
          .accessibilityIdentifier("undo." + card.id)
          .id(NativeRoomDraft.Origin.card(card.id, card.version))
          .fixedSize()
        Button(sessionText("conv_ask_first")) { room.dismiss(card, askFirst: true) }
          .buttonStyle(.bordered)
      }
      .disabled(room.busy || expired)
      // 只有 Core 报 waiting 时倒计时才真的没走。自动撤回按真实时间，窗口在不在前台都会发出。
      if undo.phase == .waiting && !expired {
        Label(sessionText("delivery_paused"), systemImage: "pause.circle")
          .font(.caption).foregroundStyle(.secondary)
      }
    }
  }
}

@MainActor
struct NativeRoomReviewView: View {
  @ObservedObject var room: NativeRoomModel
  let item: NativeRoomReview
  let session: SessionRecord
  @State private var acknowledged = false

  var body: some View {
    let lines = item.draft.redLines
    let unknown = lines.contains { NativeRoomRedLine(rawValue: $0) == nil }
    ScrollView {
      NativeRoomPanel(tint: .accentColor) {
        NativeRoomHeading(title: sessionText("delivery_review") + " · " + session.title, symbol: "paperplane")
        Text(verbatim: (session.source.map { sessionSourceLabel($0) + " · " } ?? "") + sessionText("delivery_owner"))
          .font(.callout).foregroundStyle(.secondary)
        Text(verbatim: item.draft.text)
          .font(.body).lineSpacing(3)
          .textSelection(.enabled)
          .fixedSize(horizontal: false, vertical: true)
          .frame(maxWidth: .infinity, alignment: .leading).padding(11)
          .background(.quaternary.opacity(0.45), in: RoundedRectangle(cornerRadius: 9))
        if !lines.isEmpty {
          VStack(alignment: .leading, spacing: 9) {
            Label(sessionText("delivery_check"), systemImage: "exclamationmark.triangle.fill")
              .font(.headline)
            ForEach(lines.indices, id: \.self) { index in
              let line = NativeRoomRedLine(rawValue: lines[index])
              Text(verbatim: "• " + (line?.label ?? sessionText("mac_room_unknownRisk")))
            }
            if !unknown {
              // One acknowledgment covers every line, as on the web; its identifier names the lines it covers.
              Toggle(sessionText("delivery_ack"), isOn: $acknowledged)
                .toggleStyle(.checkbox)
                .disabled(room.busy)
                .accessibilityIdentifier("review.acknowledge." + lines.sorted().joined(separator: ","))
            }
          }
          .frame(maxWidth: .infinity, alignment: .leading).padding(12)
          .background(Color.orange.opacity(0.12), in: RoundedRectangle(cornerRadius: 10))
        }
        if lines.isEmpty, let why = askExplanation(item.draft) ?? item.original.flatMap(askExplanation) {
          Text(verbatim: why).foregroundStyle(DeskColors.warning).fixedSize(horizontal: false, vertical: true)
        }
        if !room.canSend { Text(sessionText("conv_blocked")).foregroundStyle(.secondary) }
        HStack {
          Button(sessionText("session_cancel")) { room.cancelReview(item) }
            .keyboardShortcut(.cancelAction)
          Spacer()
          if room.busy { ProgressView().controlSize(.small).accessibilityLabel(sessionText("delivery_review")) }
          Button(sessionText("delivery_submit")) { room.approve(item, acknowledged: acknowledged) }
            .buttonStyle(.borderedProminent)
            .disabled(unknown || !room.canSend || (!lines.isEmpty && !acknowledged))
            .accessibilityIdentifier("review.approve")
        }
        .disabled(room.busy)
      }
      .frame(maxWidth: 600)
      .padding(22)
      .frame(maxWidth: .infinity)
    }
  }
}

@MainActor
struct NativeRoomHandoffView: View {
  @ObservedObject var room: NativeRoomModel

  var body: some View {
    if let form = Binding($room.handoff) {
      ScrollView {
        NativeRoomPanel(tint: .accentColor) {
          NativeRoomHeading(title: sessionText("dispatch_title", ["name": form.wrappedValue.selected.name]),
                            symbol: "person.crop.circle.badge.plus")
          Badge(text: form.wrappedValue.title, foreground: Theme.agent, background: Theme.purple)
          Text(sessionText("dispatch_cwd")).font(.headline)
          TextField(sessionText("dispatch_cwd"), text: form.cwd)
            .textFieldStyle(.roundedBorder)
          Text(sessionText("dispatch_prompt")).font(.headline)
          TextEditor(text: form.prompt)
            .font(.body)
            .frame(height: 145)
            .padding(7)
            .overlay(RoundedRectangle(cornerRadius: 9).strokeBorder(.secondary.opacity(0.25)))
            .accessibilityLabel(sessionText("dispatch_prompt"))
          HStack {
            Button(sessionText("session_cancel")) { room.handoff = nil }
              .keyboardShortcut(.cancelAction)
            Spacer()
            if room.busy { ProgressView().controlSize(.small).accessibilityLabel(sessionText("dispatch_busy")) }
            Button(sessionText("dispatch_go")) { room.dispatchConversation(form.wrappedValue) }
              .buttonStyle(.borderedProminent)
              .disabled(form.prompt.wrappedValue.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
          }
        }
        .disabled(room.busy)
        .frame(maxWidth: 620).padding(22).frame(maxWidth: .infinity)
      }
    }
  }
}
