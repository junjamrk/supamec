import SupaMecAPI
import SwiftUI

/// Inspector, causal line builder, Clue frame merge, and topological DAG dispatch sheets
/// for `NativeClueCanvasView` (`C5`, `C7`, `C8`, `G1`).
@MainActor
struct NativeClueCanvasSheetView: View {
  @ObservedObject var model: NativeClueCanvasModel
  let board: TaskCanvas
  let target: NativeClueCanvasModel.SheetTarget
  let assistants: [(id: String, title: String)]
  let client: CoreClient
  var asDrawer: Bool = false
  var onEditInList: (() -> Void)? = nil
  let onOpenSession: (String) -> Void

  @State private var selectedTargetCard = ""
  @State private var selectedLineKind = "wait"
  @State private var selectedFrameId = ""
  @State private var selectedAssistantId = ""
  @State private var ackRedLines = false
  @State private var serverRequestedRedLineAck = false

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      switch target {
      case .cardDetail(let card):
        cardDetailBody(card)
      case .connect(let fromId, let preselectedTo):
        connectBody(fromId: fromId, preselectedTo: preselectedTo)
      case .lineDetail(let line):
        lineDetailBody(line)
      case .mergeFrame(let fromFrameId):
        mergeFrameBody(fromFrameId: fromFrameId)
      case .dispatchPlan(let cardIds, let preselectedAssistant):
        dispatchPlanBody(cardIds: cardIds, preselectedAssistant: preselectedAssistant)
      }
      if let err = model.errorMessage {
        NativeMarketFailure(message: err)
      }
    }
    .padding(asDrawer ? 16 : 20)
    .frame(width: asDrawer ? 352 : 460)
    .disabled(model.mutating)
  }

  private func titleOf(_ cardId: String) -> String {
    board.cards.first(where: { $0.id == cardId })?.title ?? cardId
  }

  @ViewBuilder private func cardDetailBody(_ card: TaskCanvas.Card) -> some View {
    let currentFrame = board.frames.first { $0.cards.contains(card.id) }
    let otherFrames = board.frames.filter { $0.id != currentFrame?.id }
    let conflictLines = model.activeConflictLines(for: card.id, in: board)
    let holdReasons = model.nonWaitHoldReasons(for: card, in: board)

    HStack(alignment: .top, spacing: 8) {
      Text(verbatim: card.title).font(asDrawer ? .headline : .title3.bold())
        .fixedSize(horizontal: false, vertical: true)
      Spacer(minLength: 4)
      if let onEditInList {
        Button(L10n.text("在列表中编辑 ->", "Edit in list ->"), action: onEditInList)
          .buttonStyle(.link)
          .font(.caption.weight(.semibold))
      }
      Button(sessionText("settings_close")) { model.sheet = nil }
        .controlSize(asDrawer ? .small : .regular)
    }
    Text(verbatim: "\(model.personName(for: card)) · \(card.project) · \(card.source)")
      .font(.callout).foregroundStyle(.secondary)

    ForEach(card.waitingFor, id: \.self) { blockerId in
      HStack {
        Text(sessionText("clue_hold_banner", ["title": titleOf(blockerId)]))
          .font(.callout.bold())
          .foregroundStyle(Color(rgb: 0xe04f33))
        Spacer()
        Button(sessionText("clue_remove_line")) {
          Task {
            await model.mutate(
              ["action": .string("unlink"), "from": .string(blockerId), "to": .string(card.id), "kind": .string("wait")],
              toast: sessionText("clue_line_removed"),
              using: client
            )
          }
        }
      }
      .padding(10)
      .background(Color(rgb: 0xe04f33).opacity(0.14), in: RoundedRectangle(cornerRadius: 10))
    }

    ForEach(Array(conflictLines.enumerated()), id: \.offset) { _, line in
      let peerId = line.from == card.id ? line.to : line.from
      HStack {
        Text(sessionText("clue_hold_conflict", ["reason": titleOf(peerId)]))
          .font(.callout.bold())
          .foregroundStyle(Color(rgb: 0xe04f33))
        Spacer()
        Button(sessionText("clue_remove_line")) {
          Task {
            await model.mutate(
              ["action": .string("unlink"), "from": .string(line.from), "to": .string(line.to), "kind": .string("conflict")],
              toast: sessionText("clue_line_removed"),
              using: client
            )
          }
        }
      }
      .padding(10)
      .background(Color(rgb: 0xe04f33).opacity(0.14), in: RoundedRectangle(cornerRadius: 10))
    }

    if conflictLines.isEmpty {
      ForEach(holdReasons, id: \.self) { reason in
        Text(sessionText("clue_hold_conflict", ["reason": reason]))
          .font(.callout.bold())
          .foregroundStyle(Color(rgb: 0xe04f33))
          .padding(10)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(Color(rgb: 0xe04f33).opacity(0.14), in: RoundedRectangle(cornerRadius: 10))
      }
    }

    ForEach(Array(card.scheduleChanges.enumerated()), id: \.offset) { _, resched in
      HStack {
        Text(sessionText("clue_reschedule_badge", ["date": String(resched.current.prefix(10))]))
          .font(.callout.bold())
          .foregroundStyle(Color(rgb: 0xeaa825))
        Spacer()
        Button(sessionText("clue_reschedule_confirm")) {
          Task {
            await model.mutate(
              [
                "action": .string("acknowledge_schedule"),
                "from": .string(resched.from),
                "to": .string(card.id),
                "current": .string(resched.current),
              ],
              toast: sessionText("clue_reschedule_confirmed"),
              using: client
            )
          }
        }
      }
      .padding(10)
      .background(Color(rgb: 0xeaa825).opacity(0.16), in: RoundedRectangle(cornerRadius: 10))
    }

    if !otherFrames.isEmpty {
      HStack {
        Picker(sessionText("clue_attach_btn"), selection: $selectedFrameId) {
          ForEach(otherFrames, id: \.id) { f in Text(verbatim: f.title).tag(f.id) }
        }
        Button(sessionText("clue_attach_btn")) {
          let targetId = selectedFrameId.isEmpty ? otherFrames[0].id : selectedFrameId
          Task {
            await model.mutate(
              ["action": .string("assign_frame"), "card": .string(card.id), "frameId": .string(targetId)],
              using: client
            )
          }
        }
      }
      .onAppear { if selectedFrameId.isEmpty { selectedFrameId = otherFrames[0].id } }
    }

    HStack {
      if card.detached {
        Button(sessionText("macDeskUnpin")) {
          Task { await model.mutate(["action": .string("restore"), "card": .string(card.id)], using: client) }
        }
      } else if let currentFrame {
        Button(sessionText("clue_detach_btn")) {
          Task {
            await model.mutate(
              ["action": .string("detach"), "card": .string(card.id), "frameId": .string(currentFrame.id)],
              toast: sessionText("clue_detached_note"),
              using: client
            )
          }
        }
      }
      Spacer()
      if board.cards.count > 1 {
        Button(sessionText("clue_link_btn")) {
          model.sheet = .connect(fromId: card.id, preselectedToId: nil)
        }
        .buttonStyle(.borderedProminent)
      }
    }
  }

  @ViewBuilder private func connectBody(fromId: String, preselectedTo: String?) -> some View {
    let targets = board.cards.filter { $0.id != fromId }
    Text(sessionText("clue_link_btn")).font(.title3.bold())
    Text(verbatim: titleOf(fromId)).font(.headline)

    Picker(sessionText("macDeskPickNext"), selection: $selectedTargetCard) {
      ForEach(targets, id: \.id) { c in Text(verbatim: c.title).tag(c.id) }
    }
    .onAppear {
      if selectedTargetCard.isEmpty {
        selectedTargetCard = preselectedTo ?? targets.first?.id ?? ""
      }
    }

    Picker(sessionText("clue_link_btn"), selection: $selectedLineKind) {
      Text(sessionText("clue_kind_wait")).tag("wait")
      Text(sessionText("clue_kind_order")).tag("order")
      Text(sessionText("clue_kind_conflict")).tag("conflict")
    }

    Text(sessionText("clue_effect_" + selectedLineKind))
      .font(.caption)
      .foregroundStyle(.secondary)

    HStack {
      Spacer()
      Button(sessionText("session_cancel")) { model.sheet = nil }
      Button(sessionText("clue_link_btn")) {
        guard !selectedTargetCard.isEmpty else { return }
        Task {
          await model.mutate(
            ["action": .string("link"), "from": .string(fromId), "to": .string(selectedTargetCard), "kind": .string(selectedLineKind)],
            using: client
          )
        }
      }
      .buttonStyle(.borderedProminent)
    }
  }

  @ViewBuilder private func lineDetailBody(_ line: TaskCanvas.Line) -> some View {
    Text(sessionText("clue_kind_" + line.kind.rawValue)).font(.title3.bold())
    Text(verbatim: "\(titleOf(line.from)) → \(titleOf(line.to))").font(.headline)
    Text(sessionText("clue_effect_" + line.kind.rawValue)).font(.callout).foregroundStyle(.secondary)
    HStack {
      Spacer()
      Button(sessionText("session_cancel")) { model.sheet = nil }
      Button(sessionText("clue_remove_line"), role: .destructive) {
        Task {
          await model.mutate(
            ["action": .string("unlink"), "from": .string(line.from), "to": .string(line.to), "kind": .string(line.kind.rawValue)],
            toast: sessionText("clue_line_removed"),
            using: client
          )
        }
      }
      .buttonStyle(.borderedProminent)
    }
  }

  @ViewBuilder private func mergeFrameBody(fromFrameId: String) -> some View {
    let source = board.frames.first { $0.id == fromFrameId }
    let targets = board.frames.filter { $0.id != fromFrameId }
    Text(sessionText("clue_merge_btn")).font(.title3.bold())
    if let source { Text(verbatim: source.title + " →").font(.headline) }
    Picker(sessionText("clue_merge_btn"), selection: $selectedFrameId) {
      ForEach(targets, id: \.id) { f in Text(verbatim: "\(f.title) (\(f.cards.count))").tag(f.id) }
    }
    .onAppear { if selectedFrameId.isEmpty { selectedFrameId = targets.first?.id ?? "" } }
    HStack {
      Spacer()
      Button(sessionText("session_cancel")) { model.sheet = nil }
      Button(sessionText("clue_merge_btn")) {
        guard !selectedFrameId.isEmpty else { return }
        Task {
          await model.mutate(
            [
              "action": .string("merge_frames"),
              "keepFrameId": .string(selectedFrameId),
              "dropFrameId": .string(fromFrameId),
            ],
            toast: sessionText("clue_merged_note"),
            using: client
          )
        }
      }
      .buttonStyle(.borderedProminent)
    }
  }

  private static func cardHasRedLineRisk(_ card: TaskCanvas.Card) -> Bool {
    let lower = card.title.lowercased()
    let keywords = [
      "密码", "密钥", "token", "secret", "password", "合同", "签署", "付款", "转账", "报价", "承诺", "保证",
      "pay", "wire", "invoice", "contract", "sign", "commit", "promise", "guarantee", "$", "¥", "￥",
    ]
    return keywords.contains { lower.contains($0) }
  }

  @ViewBuilder private func dispatchPlanBody(cardIds: [String], preselectedAssistant: String?) -> some View {
    let chosenSet = Set(cardIds)
    let openCards = board.cards.filter { chosenSet.contains($0.id) && ($0.readiness == .ready || $0.readiness == .waiting) }
    let ordered = model.topologicalSort(openCards.map(\.id), lines: board.lines)
    let externalBlockers = openCards.flatMap { c in c.waitingFor.filter { !chosenSet.contains($0) } }
    let hasExternalBlocker = !externalBlockers.isEmpty || openCards.contains(where: \.unverifiedWait)
    let requiresAck = serverRequestedRedLineAck || openCards.contains { Self.cardHasRedLineRisk($0) }

    Text(sessionText("clue_dispatch_selected", ["n": String(ordered.count)])).font(.title3.bold())

    if ordered.isEmpty {
      Text(sessionText("digest_empty_todo")).foregroundStyle(.secondary)
    } else if hasExternalBlocker {
      let names = Array(Set(externalBlockers.map(titleOf))).joined(separator: ", ")
      Text(sessionText("executionPrerequisites", ["titles": names.isEmpty ? sessionText("macDeskPrerequisite") : names]))
        .foregroundStyle(Color(rgb: 0xe04f33))
    } else if assistants.isEmpty {
      Text(sessionText("session_unavailable")).foregroundStyle(.secondary)
    } else {
      VStack(alignment: .leading, spacing: 4) {
        ForEach(Array(ordered.enumerated()), id: \.element) { idx, id in
          Text(verbatim: "\(idx + 1). \(titleOf(id))").font(.callout)
        }
      }
      Picker(sessionText("session_assistant"), selection: $selectedAssistantId) {
        ForEach(assistants, id: \.id) { a in Text(verbatim: a.title).tag(a.id) }
      }
      .onAppear {
        ackRedLines = false
        serverRequestedRedLineAck = false
        if selectedAssistantId.isEmpty {
          selectedAssistantId = preselectedAssistant ?? assistants.first?.id ?? ""
        }
      }

      if requiresAck {
        Text(sessionText("delivery_commitment") + " · " + sessionText("delivery_sensitive"))
          .font(.caption.bold())
          .foregroundStyle(Color(rgb: 0xe04f33))
      }
      Toggle(sessionText("package_approve_red_lines"), isOn: $ackRedLines)
        .accessibilityIdentifier("clueCanvas.dispatch.ackRedLines")
      Text(sessionText("conv_always_ask"))
        .font(.caption)
        .foregroundStyle(.secondary)
    }

    HStack {
      Spacer()
      Button(sessionText("session_cancel")) { model.sheet = nil }
      if !ordered.isEmpty && !hasExternalBlocker && !assistants.isEmpty {
        Button(sessionText("dispatch_go")) {
          Task {
            let outcome = await model.dispatchCards(
              ordered,
              assistantId: selectedAssistantId,
              acknowledgedRedLines: ackRedLines,
              using: client,
              onOpenSession: onOpenSession
            )
            if outcome == .redLineAckRequired, !ackRedLines {
              serverRequestedRedLineAck = true
            }
          }
        }
        .buttonStyle(.borderedProminent)
        .disabled((requiresAck && !ackRedLines) || selectedAssistantId.isEmpty)
        .accessibilityIdentifier("clueCanvas.dispatch.confirm")
      }
    }
  }
}
