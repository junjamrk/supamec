import Foundation
import SupaMecAPI
import SwiftUI

private typealias ActionRow = GetSessionActionsResponse.Item
private typealias Declaration = GetSessionSurfaceResponse.Action

/// Approval and readback are native. Never render a guest-supplied approval prompt in the host.
@MainActor
public struct NativePackageSurface: View {
  private let context: SessionContext
  private let session: SessionRecord
  @Environment(\.colorScheme) private var appearance
  @State private var content: GetSessionSurfaceResponse?
  @State private var rows: [ActionRow] = []
  @State private var failure = false
  @State private var ready = false
  @State private var notice: String?
  @State private var updating = false
  @State private var deciding: String?
  @State private var revision = UUID()
  @State private var acknowledged: Set<String> = []

  public init(context: SessionContext, session: SessionRecord) {
    self.context = context
    self.session = session
  }

  private var active: Bool {
    guard let current = context.navigation.current else { return false }
    return current.id == session.id && current.owner == session.owner && !context.desk.privacyMasked
      && current.kind == .app && current.surface == session.surface
  }

  public var body: some View {
    ScrollViewReader { scroll in
      ScrollView {
        VStack(alignment: .leading, spacing: 16) {
          HStack(spacing: 8) {
            NativeRoomPill(text: sessionText("conv_surface"), tone: .orange)
            NativeRoomPill(text: sessionText("conv_sandbox"), tone: Theme.green)
          }
          if failure {
            HStack {
              Text(sessionText("package_surface_failed"))
              Button(sessionText("tree_retry")) { Task { await load() } }.buttonStyle(.bordered)
            }
          } else if let content {
            guest(content, scroll: scroll)
          } else {
            progress.frame(maxWidth: .infinity, minHeight: 300)
          }
          if let content, !content.actions.isEmpty {
            HStack {
              Text(sessionText("package_history")).font(.headline)
              Spacer()
              Button(sessionText("package_refresh")) { Task { await history() } }
                .buttonStyle(.link).disabled(updating || deciding != nil)
            }
            if let notice {
              Text(sessionText(notice)).foregroundStyle(.red).font(.callout)
            } else if !updating && rows.isEmpty {
              Text(sessionText("package_empty")).foregroundStyle(.secondary)
            }
            ForEach(rows, id: \.id) { row in
              card(row, declaration: content.actions.first(where: { $0.id == row.action && $0.delivery == .simulation }))
                .id(row.id)
            }
          }
        }
        .frame(maxWidth: 800, alignment: .leading)
        .padding(24)
        .frame(maxWidth: .infinity)
      }
    }
    .task(id: session.id) { await load() }
    .onDisappear { revision = UUID(); acknowledged.removeAll() }
  }

  private func guest(_ content: GetSessionSurfaceResponse, scroll: ScrollViewProxy) -> some View {
    NativeSandbox(surface: content, session: session, dark: appearance == .dark,
      ready: { ready = true }, failed: { failure = true }, submit: { input in
        let result = try await propose(input)
        if active, rows.contains(where: { $0.id == result.id }) {
          scroll.scrollTo(result.id, anchor: .center)
        }
        return result
      })
      .id(content.digest + (appearance == .dark ? "dark" : "light") + String(L10n.isEnglish))
      .frame(height: 372)
      .clipShape(RoundedRectangle(cornerRadius: 14))
      .padding(12)
      .overlay(RoundedRectangle(cornerRadius: 18).stroke(Color.orange.opacity(0.55),
        style: StrokeStyle(lineWidth: 1.3, dash: [4, 4])))
      .overlay { if !ready { progress } }
      .accessibilityLabel(sessionText("package_surface"))
  }

  private var progress: some View {
    ProgressView(sessionText("package_surface_loading")).controlSize(.small)
  }

  private func card(_ row: ActionRow, declaration: Declaration?) -> some View {
    let checked = acknowledged.contains(row.id)
    let review = declaration != nil && row.status == .pending
    let order = declaration?.kind == .order
    return VStack(alignment: .leading, spacing: 10) {
      HStack {
        Text(sessionText("package_" + row.status.rawValue)).font(.callout.bold())
          .foregroundStyle(row.status == .approved ? Color.green : review ? .orange : .secondary)
        Text(verbatim: row.action).font(.headline)
        Spacer()
        Text(Date(timeIntervalSince1970: Double(row.createdAt) / 1000), style: .time)
          .font(.caption).foregroundStyle(.secondary)
      }
      Text(sessionText(declaration == nil ? "package_history_only" : order ? "package_order" : "package_simulation"))
        .font(.callout).foregroundStyle(.secondary)
      if order, case let .string(symbol) = row.input["symbol"], case let .string(side) = row.input["side"],
         case let .double(count) = row.input["quantity"], let units = Int(exactly: count), case let .double(price) = row.input["limitPrice"],
         row.input.count == 4, ["buy", "sell"].contains(side) {
        HStack(spacing: 18) {
          Text(verbatim: sessionText("order_side_" + side) + " " + symbol).bold()
          Text(verbatim: sessionText("order_units") + " " + String(units))
          Text(verbatim: sessionText("order_price") + " " + String(price))
        }
        .font(.body.monospacedDigit())
        DisclosureGroup(sessionText("order_details")) { parameters(row) }
      } else {
        parameters(row)
      }
      if let reason = row.reason { Text(verbatim: reason).foregroundStyle(.secondary) }
      if !row.redLines.isEmpty {
        VStack(alignment: .leading, spacing: 5) {
          Label(sessionText("package_red_lines"), systemImage: "exclamationmark.shield").font(.callout.bold())
          ForEach(row.redLines, id: \.self) { code in
            let label = code == "business_write" ? sessionText("scenario_write_warning") :
              code == "sensitive_disclosure" ? sessionText("scenario_disclosure_warning") : ""
            Text(verbatim: label + " " + code).font(.caption)
          }
          if review {
            Toggle(sessionText("package_acknowledge"), isOn: Binding(
              get: { acknowledged.contains(row.id) }, set: { enabled in
                if enabled { acknowledged.insert(row.id) } else { acknowledged.remove(row.id) }
              }))
              .toggleStyle(.checkbox)
              .accessibilityIdentifier("acknowledge-" + row.id)
          }
        }
        .padding(10).frame(maxWidth: .infinity, alignment: .leading)
        .background(Color.orange.opacity(0.09), in: RoundedRectangle(cornerRadius: 10))
      }
      if let receipt = row.receipt {
        Text(verbatim: sessionText("package_receipt") + " · " + receipt).font(.caption.monospaced())
          .textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
      }
      if review {
        HStack {
          Button(sessionText("conv_reject")) { Task { await decide(row, .reject) } }
            .buttonStyle(.bordered).accessibilityIdentifier("reject-" + row.id)
          Spacer()
          Button(sessionText(row.redLines.isEmpty ? "package_approve" : "package_approve_red_lines")) {
            Task { await decide(row, .approve) }
          }
          .buttonStyle(.borderedProminent)
          .disabled(!row.redLines.isEmpty && !checked)
          .accessibilityIdentifier("approve-" + row.id)
        }
      }
    }
    .disabled(updating || deciding != nil)
    .padding(16)
    .background(Color.primary.opacity(0.04), in: RoundedRectangle(cornerRadius: 15))
    .overlay(RoundedRectangle(cornerRadius: 15).stroke(Color.primary.opacity(0.09)))
  }

  private func parameters(_ row: ActionRow) -> some View {
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
    var text = (try? String(decoding: encoder.encode(row.input), as: UTF8.self)) ?? ""
    for mark in text.unicodeScalars where mark.properties.generalCategory == .format {
      text = text.replacingOccurrences(of: String(mark), with: String(format: "\\u%04X", mark.value))
    }
    return Text(verbatim: text).font(.caption.monospaced()).textSelection(.enabled)
      .frame(maxWidth: .infinity, alignment: .leading).fixedSize(horizontal: false, vertical: true)
  }

  private func load() async {
    let token = UUID()
    revision = token
    failure = false
    ready = false
    content = nil
    rows = []
    acknowledged.removeAll()
    do {
      let surface = try await context.client.send(CoreAPI.getSessionSurface(sessionId: session.id))
      guard active, revision == token, !Task.isCancelled else { return }
      guard surface.resource == session.surface else { throw CoreError.badResponse }
      content = surface
      if !surface.actions.isEmpty { await history() }
    } catch {
      if revision == token && !Task.isCancelled { failure = true }
    }
  }

  private func history(message: String? = nil) async {
    guard active else { return }
    let token = UUID()
    revision = token
    updating = true
    acknowledged.removeAll()
    do {
      let result = try await context.client.send(CoreAPI.getSessionActions(sessionId: session.id))
      guard revision == token, active else { return }
      guard Set(result.items.map(\.id)).count == result.items.count else { throw CoreError.badResponse }
      rows = result.items.sorted { a, b in
        if (a.status == .pending) != (b.status == .pending) { return a.status == .pending }
        return a.createdAt > b.createdAt
      }
      notice = message
    } catch {
      guard revision == token else { return }
      rows = []
      notice = "package_history_failed"
    }
    updating = false
  }

  private func propose(_ body: ProposeSessionActionBody) async throws -> SessionActionResult {
    guard active, ready, content?.digest == body.digest else { throw CoreError.badResponse }
    do {
      let result = try await context.client.send(CoreAPI.proposeSessionAction(sessionId: session.id, body))
      await history()
      return result
    } catch {
      await history(message: "package_action_failed")
      throw error
    }
  }

  private func decide(_ row: ActionRow, _ decision: DecideSessionActionBody.Decision) async {
    let checked = acknowledged.contains(row.id)
    guard active, !updating, deciding == nil, rows.contains(row), row.status == .pending,
          decision == .reject || row.redLines.isEmpty || checked else { return }
    deciding = row.id
    defer { deciding = nil }
    let body = DecideSessionActionBody(decision: decision, acknowledgedRedLines: decision == .approve && checked)
    do {
      let result = try await context.client.send(CoreAPI.decideSessionAction(sessionId: session.id, actionId: row.id, body))
      guard result.id == row.id else { throw CoreError.badResponse }
      await history()
    } catch {
      await history(message: "package_action_failed")
    }
  }
}
