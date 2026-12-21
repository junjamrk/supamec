import SupaMecAPI
import SwiftUI

/// The pending tool approvals of the chief's room or of one assistant's page (web runtime-ui.js renderRuntimeStage:
/// a `rtui_pending_count` heading over one blocked card per execution).
@MainActor
struct NativeHarnessActions: View {
  let scope: NativeHarnessScope
  @State private var review: NativeHarnessReview?
  @State private var revision = UUID()
  @State private var operation: Task<Void, Never>?
  @State private var errorKey: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      if operation != nil { ProgressView().controlSize(.small) }
      content
    }
    .disabled(operation != nil)
    .buttonStyle(.bordered)
    .task(id: revision) { [revision] in await load(revision) }
    .onDisappear {
      operation?.cancel()
      operation = nil
    }
  }

  @ViewBuilder private var content: some View {
    if let errorKey {
      NativeAssistantNotice(message: sessionText(errorKey), retry: refresh)
    }
    if let review {
      if !review.approvals.isEmpty {
        HStack(spacing: 7) {
          Circle().fill(DeskColors.warning).frame(width: 7, height: 7).accessibilityHidden(true)
          Text(sessionText("rtui_pending_count", ["n": String(review.approvals.count)])).font(.headline)
          Spacer()
          if case .chief = scope.target { Button(sessionText("computer_refresh")) { refresh() } }
        }
        ForEach(review.approvals, id: \.item.approvalId) { approval in
          NativeToolApprovalCard(approval: approval, resolve: { submit(approval, $0) },
                                 openDetails: { scope.context.navigation.showExecution(approval.item.sessionId) })
            .id(approval)
        }
      }
    } else if errorKey == nil {
      ProgressView().controlSize(.small)
    }
  }

  private func refresh() {
    guard operation == nil else { return }
    errorKey = nil
    revision = UUID()
  }

  private func load(_ version: UUID) async {
    do {
      let next = try await scope.load()
      guard version == revision, operation == nil, !Task.isCancelled else { return }
      review = next
    } catch {
      guard version == revision, operation == nil, !Task.isCancelled else { return }
      review = nil
      errorKey = NativeHarnessScope.problem(error, fallback: "mac_settings_approvalFailed")
    }
  }

  private func submit(_ approval: NativeHarnessReview.Approval, _ body: HarnessApprovalResolveRequest) {
    guard operation == nil else { return }
    guard review?.approvals.contains(approval) == true else {
      errorKey = "mac_settings_approvalFailed"
      revision = UUID()
      return
    }
    errorKey = nil
    operation = Task {
      do {
        let key = try await scope.perform(.resolve(approval, body))
        scope.context.store.showToast(sessionText(key))
        await scope.context.refresh()
      } catch {
        guard !Task.isCancelled else { return }
        errorKey = NativeHarnessScope.problem(error, fallback: "mac_settings_approvalFailed")
      }
      guard !Task.isCancelled else { return }
      review = nil
      operation = nil
      revision = UUID()
    }
  }
}

extension NativeHarnessScope {
  static func problem(_ error: Error, fallback: String) -> String {
    switch error {
    case CoreError.forbidden, CoreError.missingToken: return "mac_assistant_forbidden"
    case CoreError.identityChanged: return "mac_settings_identity"
    case CoreError.server(409, _, "checkpoint_conflict"): return "checkpoint_conflict"
    case CoreError.badResponse: return "mac_assistant_unconfirmed"
    default: return fallback
    }
  }
}

/// A tool call waiting for the owner, laid out as the web's blocked card (runtime-ui.js renderInlineBlockedCard).
/// Inside the code page it sits in its turn; in a list it links to that page. A list has no transcript, so its turn
/// is the first, as on the web.
@MainActor
struct NativeToolApprovalCard: View {
  let approval: NativeHarnessReview.Approval
  var turn = 1
  let resolve: (HarnessApprovalResolveRequest) -> Void
  var openDetails: (() -> Void)?
  @State private var rejecting = false
  @State private var note = ""

  private var command: String {
    if case let .string(command) = approval.item.args["command"], !command.isEmpty { return command }
    return approval.item.title ?? approval.item.toolName
  }

  private var network: String? {
    guard case let .bool(network) = approval.item.args["network"] else { return nil }
    return sessionText(network ? "rtui_network" : "rtui_no_network")
  }

  var body: some View {
    let item = approval.item
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 6) {
        NativeExecutionBadge(text: sessionText("rtui_blocked_turn", ["n": String(turn)]), tint: DeskColors.warning)
        Text(verbatim: approval.execution.title).font(Theme.font(12, .bold)).lineLimit(1)
        if approval.execution.child { NativeExecutionBadge(text: sessionText("rtui_helper"), tint: Theme.agent) }
        if let openDetails {
          Spacer(minLength: 8)
          Button(sessionText("rtui_details"), action: openDetails)
            .buttonStyle(.link)
            .accessibilityIdentifier("approval.details." + item.approvalId)
        }
      }
      let meta = ([approval.execution.session.cwd] + [network].compactMap { $0 }).joined(separator: " · ")
      Text("\(Text(verbatim: "$ " + command))  \(Text(verbatim: "· " + meta).foregroundColor(Color.white.opacity(0.55)))")
        .font(.system(size: 12, design: .monospaced)).foregroundStyle(Color(rgb: 0xf4f4f6))
        .textSelection(.enabled)
        .padding(.horizontal, 11).padding(.vertical, 8)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(rgb: 0x1e1d24), in: RoundedRectangle(cornerRadius: 9))
      Text(verbatim: item.reason).font(Theme.font(12)).foregroundStyle(Theme.muted).textSelection(.enabled)
      HStack(spacing: 6) {
        Button(sessionText("rtui_allow_once")) { resolve(.init(decision: .approveOnce)) }
          .buttonStyle(.borderedProminent)
          .disabled(!approval.canAllow)
          .accessibilityIdentifier("approval.once." + item.approvalId)
        if approval.canAlwaysAllow {
          Button(sessionText("rtui_always")) { resolve(.init(decision: .alwaysAllowRule)) }
            .help(sessionText("rtui_always_hint"))
            .disabled(!approval.canAllow)
            .accessibilityIdentifier("approval.always." + item.approvalId)
        } else {
          Text(sessionText("rtui_once_only")).font(.caption).foregroundStyle(.secondary)
        }
        Button(sessionText("rtui_reject")) { rejecting = true }
          .accessibilityIdentifier("approval.deny." + item.approvalId)
          .popover(isPresented: $rejecting, arrowEdge: .bottom) { rejectNote }
      }
      Divider()
      Text(sessionText(approval.canAlwaysAllow ? "rtui_policy" : "rtui_policy_once"))
        .font(.caption).foregroundStyle(.secondary)
    }
    .buttonStyle(.bordered)
    .padding(14)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(DeskColors.warningBackground, in: RoundedRectangle(cornerRadius: 13))
    .overlay(RoundedRectangle(cornerRadius: 13).strokeBorder(DeskColors.warningBorder))
  }

  /// The web asks for the reason in a prompt; a popover is the Mac's anchored equivalent.
  private var rejectNote: some View {
    let reason = note.trimmingCharacters(in: .whitespacesAndNewlines)
    let reject = {
      rejecting = false
      resolve(.init(decision: .deny, reason: reason.isEmpty ? nil : String(reason.prefix(500))))
    }
    return VStack(alignment: .leading, spacing: 10) {
      Text(sessionText("rtui_reject_note")).font(.headline)
      TextField(sessionText("rtui_reject_example"), text: $note)
        .textFieldStyle(.roundedBorder).frame(width: 300)
        .onSubmit(reject)
        .accessibilityIdentifier("approval.denyNote." + approval.item.approvalId)
      HStack {
        Spacer()
        Button(sessionText("session_cancel"), role: .cancel) { rejecting = false }
          .keyboardShortcut(.cancelAction)
        Button(sessionText("rtui_reject"), role: .destructive, action: reject)
          .keyboardShortcut(.defaultAction)
          .accessibilityIdentifier("approval.denyConfirm." + approval.item.approvalId)
      }
    }
    .padding(14)
  }
}

/// The turn's workspace checkpoint (web runtime-ui.js checkpointCard). Restoring asks first: it overwrites files.
@MainActor
struct NativeCheckpointCard: View {
  let execution: NativeHarnessReview.Execution
  let checkpoint: NativeHarnessReview.Checkpoint
  let restore: () -> Void
  @State private var expanded = false
  @State private var confirming = false

  var body: some View {
    if checkpoint.phase == .ready {
      let title = sessionText("checkpoint_title", ["n": String(checkpoint.files.count)])
      VStack(alignment: .leading, spacing: 0) {
        Button { expanded.toggle() } label: {
          HStack(spacing: 6) {
            Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.secondary)
              .rotationEffect(.degrees(expanded ? 90 : 0))
            Text(title).fontWeight(.medium)
            Spacer(minLength: 0)
          }
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(expanded ? .isSelected : [])
        .accessibilityIdentifier("checkpoint.toggle." + checkpoint.id)
        if expanded {
          VStack(alignment: .leading, spacing: 8) {
            ForEach(checkpoint.files.indices, id: \.self) { index in
              Text(verbatim: checkpoint.files[index]).font(.callout.monospaced()).textSelection(.enabled)
            }
            HStack(alignment: .firstTextBaseline) {
              Text(sessionText("checkpoint_hint")).font(.caption).foregroundStyle(.secondary)
              Spacer(minLength: 10)
              Button(sessionText("checkpoint_action")) { confirming = true }
                .buttonStyle(.borderedProminent).tint(.red)
                .disabled(!execution.canRestore(checkpoint))
                .accessibilityIdentifier("checkpoint.restore." + checkpoint.id)
            }
          }
          .frame(maxWidth: .infinity, alignment: .leading)
          .padding(.top, 10)
        }
      }
      .nativeMarketCard()
      .confirmationDialog(title, isPresented: $confirming, titleVisibility: .visible) {
        Button(sessionText("checkpoint_action"), role: .destructive, action: restore)
        Button(sessionText("session_cancel"), role: .cancel) {}
      } message: {
        Text(verbatim: sessionText("checkpoint_hint") + "\n" + execution.workspace)
      }
    } else {
      let key = checkpoint.phase.undocumentedValue == nil ? "checkpoint_" + checkpoint.phase.rawValue : "checkpoint_unavailable"
      Text(sessionText(key)).font(.callout).foregroundStyle(.secondary)
        .padding(.horizontal, 14).padding(.vertical, 10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(DeskColors.inset, in: RoundedRectangle(cornerRadius: 12))
        .accessibilityAddTraits(.updatesFrequently)
    }
  }
}

/// A small status capsule of the code page (the web's `badge`).
struct NativeExecutionBadge: View {
  let text: String
  var tint: Color = .secondary

  var body: some View {
    Text(verbatim: text).font(Theme.font(11, .semibold)).foregroundStyle(tint).lineLimit(1)
      .padding(.horizontal, 7).padding(.vertical, 2)
      .background(tint.opacity(0.12), in: Capsule())
  }
}
