import SwiftUI
import SupaMecAPI

@MainActor
struct NativeMarketComputer: View {
  private enum Panel: String, Identifiable {
    case settings, pending
    var id: String { rawValue }
    var title: String { sessionText("computer_" + rawValue) }
  }

  typealias Snapshot = ConfigureComputerResponse
  typealias Proposal = Snapshot.PendingItem
  let scope: NativeMarketScope
  @StateObject private var status = NativeMarketResource<Snapshot>()
  @State private var panel: Panel?
  @State private var bundle = ""
  @State private var acknowledged = Set<Proposal>()
  @State private var busy = false
  @State private var error: String?
  @State private var receipt: String?

  private var summary: String {
    guard let data = status.value else { return status.error ?? sessionText("computer_loading") }
    return sessionText("computer_summary", [
      "provider": sessionText("computer_" + data.provider.rawValue),
      "status": sessionText(data.available ? "computer_available" : "computer_unavailable"),
      "apps": String(data.allowlist.count), "pending": String(data.pending.count),
    ])
  }

  var body: some View {
    NativeMarketRow(symbol: "desktopcomputer", title: sessionText("settings_action_computer_use"),
                    detail: sessionText("computer_scope"), meta: summary) {
      Button(Panel.settings.title) { show(.settings) }.accessibilityIdentifier("settings.computer.settings")
      Button(Panel.pending.title) { show(.pending) }
        .buttonStyle(.borderedProminent).accessibilityIdentifier("settings.computer.pending")
    }
    .task { await read() }
    .sheet(item: $panel) { selected in
      NativeMarketSheet(title: selected.title, busy: busy, close: { panel = nil }) {
        if let failure = status.error { NativeMarketFailure(message: failure, retry: read) }
        if status.loading {
          ProgressView(sessionText("computer_loading")).controlSize(.small)
        } else if let data = status.value {
          if selected == .settings { settings(data) } else { pending(data) }
        }
      } footer: {
        if let error { NativeMarketFailure(message: error) }
        if let receipt { Text(verbatim: receipt).foregroundStyle(.secondary) }
        Spacer()
        Button(sessionText("computer_refresh")) {
          error = nil
          receipt = nil
          Task { await read() }
        }.disabled(status.loading)
      }
      .task { await read() }
      .onDisappear { acknowledged.removeAll(); bundle = "" }
    }
  }

  private func show(_ next: Panel) {
    error = nil
    receipt = nil
    panel = next
  }

  @ViewBuilder private func settings(_ data: Snapshot) -> some View {
    let alternative: ConfigureComputerBody.Option1.Provider = data.provider == .mac ? .freefall : .mac
    NativeMarketHeading(title: "settings_provider")
    HStack {
      Text(sessionText("computer_" + data.provider.rawValue)).font(.headline)
      NativeMarketPill(text: sessionText(data.available ? "computer_available" : "computer_unavailable"),
                       color: data.available ? .green : .orange)
      Spacer()
      Button(sessionText("computer_switch", ["provider": sessionText("computer_" + alternative.rawValue)])) {
        Task { await configure(.option1(.init(provider: alternative))) }
      }
    }
    Text(sessionText("computer_mac_note") + " " + sessionText("computer_freefall_note"))
      .foregroundStyle(.secondary).font(.callout)
    Divider()
    NativeMarketHeading(title: "computer_apps", note: "computer_limits")
    HStack {
      TextField(sessionText("computer_app_id"), text: $bundle, prompt: Text(sessionText("computer_example")))
        .disableAutocorrection(true).accessibilityIdentifier("settings.computer.bundle")
      Button(sessionText("computer_add")) {
        let id = bundle.trimmingCharacters(in: .whitespacesAndNewlines)
        receipt = nil
        guard Self.validBundle(id) else { error = sessionText("computer_invalid"); return }
        guard !data.allowlist.contains(id) else { error = sessionText("computer_duplicate"); return }
        Task { await configure(.option2(.init(appId: id, allowed: true))) }
      }
      .buttonStyle(.borderedProminent).disabled(bundle.isEmpty)
    }
    if data.allowlist.isEmpty { Text(sessionText("computer_no_apps")).foregroundStyle(.secondary) }
    ForEach(data.allowlist, id: \.self) { id in
      HStack {
        Text(verbatim: id).font(.system(.callout, design: .monospaced)).textSelection(.enabled)
        Spacer()
        Button(sessionText("settings_remove"), role: .destructive) {
          Task { await configure(.option2(.init(appId: id, allowed: false))) }
        }
        .accessibilityLabel(sessionText("computer_remove", ["app": id]))
      }
    }
  }

  @ViewBuilder private func pending(_ data: Snapshot) -> some View {
    if data.pending.isEmpty {
      Text(sessionText("computer_empty")).foregroundStyle(.secondary)
    } else {
      Text(sessionText(data.available ? "computer_review_note" : "computer_" + data.provider.rawValue + "_note"))
      ForEach(data.pending, id: \.id) { proposal in
        let blocked = blockReason(proposal, data)
        let checked = acknowledged.contains(proposal)
        VStack(alignment: .leading, spacing: 10) {
          Text(verbatim: proposal.appId).font(.headline)
          Text(Date(timeIntervalSince1970: Double(proposal.createdAt) / 1000).formatted())
            .font(.caption).foregroundStyle(.secondary)
          if !proposal.target.isEmpty { literal(proposal.target) }
          if let name = describe(proposal.action) { Text(verbatim: name).fontWeight(.medium) }
          if case let .type(input) = proposal.action { literal(input.text) }
          if !proposal.redLines.isEmpty {
            Label(sessionText("package_red_lines"), systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
            ForEach(Array(proposal.redLines.enumerated()), id: \.offset) { _, line in
              let names = ["business_write": "computer_business_write", "first_contact": "delivery_first",
                           "commitment": "delivery_commitment", "sensitive_disclosure": "delivery_sensitive",
                           "large_audience": "delivery_group", "mention_all": "delivery_all", "external_members": "delivery_external"]
              if let key = names[line] { Text(sessionText(key)) }
              literal(line)
            }
            if blocked == nil {
              Toggle(sessionText("computer_ack"), isOn: Binding(get: { checked }, set: { value in
                if value { acknowledged.insert(proposal) } else { acknowledged.remove(proposal) }
              }))
            }
          }
          if let blocked { NativeMarketFailure(message: blocked) }
          HStack {
            Button(sessionText("conv_reject")) { Task { await decide(proposal, decision: .reject) } }
            Spacer()
            Button(sessionText("computer_approve")) { Task { await decide(proposal, decision: .approve) } }
              .buttonStyle(.borderedProminent)
              .disabled(blocked != nil || (!proposal.redLines.isEmpty && !checked))
          }
        }
        .nativeMarketCard()
      }
    }
  }

  private func literal(_ value: String) -> some View {
    let escaped = value.unicodeScalars.map { scalar -> String in
      switch scalar.properties.generalCategory {
      case .control, .format, .lineSeparator, .paragraphSeparator:
        return String(format: "\\u%04x", scalar.value)
      default:
        return scalar == "\\" || scalar == "\"" ? "\\" + String(scalar) : String(scalar)
      }
    }.joined()
    return Text(verbatim: "\"" + escaped + "\"").font(.system(.callout, design: .monospaced))
      .fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
      .environment(\.layoutDirection, .leftToRight)
  }

  private func describe(_ action: Proposal.Action) -> String? {
    switch action {
    case .observe: return sessionText("computer_observe")
    case .click(let value) where value.index >= 0:
      return sessionText("computer_click", ["index": String(value.index)])
    case .type(let value) where !value.text.isEmpty: return sessionText("computer_type")
    case .press(let value) where value.key.undocumentedValue == nil:
      return sessionText("computer_press", ["key": value.key.rawValue])
    case .scroll(let value) where value.direction.undocumentedValue == nil && value.amount > 0 && value.amount <= 10:
      let key = "computer_scroll_" + value.direction.rawValue + (value.amount == 1 ? "_one" : "")
      return sessionText(key, ["amount": value.amount.formatted()])
    default: return nil
    }
  }

  private func blockReason(_ item: Proposal, _ data: Snapshot) -> String? {
    if describe(item.action) == nil { return sessionText("computer_unsupported") }
    if !data.allowlist.contains(item.appId) { return sessionText("computer_blocked") }
    if !data.available { return sessionText("computer_unavailable") }
    return nil
  }

  private static func validBundle(_ id: String) -> Bool {
    id.count <= 255 && id.wholeMatch(of: #/[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+/#) != nil
  }

  private static func validate(_ data: Snapshot) throws -> Snapshot {
    guard data.provider.undocumentedValue == nil,
          data.allowlist.allSatisfy(validBundle), Set(data.allowlist).count == data.allowlist.count,
          data.pending.allSatisfy({ !$0.id.isEmpty && validBundle($0.appId) }),
          Set(data.pending.map(\.id)).count == data.pending.count else { throw CoreError.badResponse }
    return data
  }

  private func read() async {
    acknowledged.removeAll()
    await status.load(scope, "computer_failed") {
      try Self.validate(await scope.client.send(CoreAPI.getComputer()))
    }
  }

  private func configure(_ command: ConfigureComputerBody) async {
    guard !busy, !status.loading, panel == .settings else { return }
    busy = true
    receipt = nil
    error = nil
    defer { busy = false }
    do {
      try scope.check(writing: true)
      let result = try Self.validate(await scope.client.send(CoreAPI.configureComputer(command)))
      try scope.check()
      switch command {
      case .option1(let selection):
        guard result.provider.rawValue == selection.provider.rawValue else { throw CoreError.badResponse }
      case .option2(let change):
        guard result.allowlist.contains(change.appId) == change.allowed else { throw CoreError.badResponse }
        if change.allowed { bundle = "" }
      }
      status.replace(result)
      receipt = sessionText("computer_saved")
    } catch {
      if case let .option2(change) = command, change.allowed,
         error as? CoreError == .forbidden || error as? CoreError == .badStatus(400) {
        self.error = sessionText("computer_blocked")
      } else {
        self.error = scope.failure(error, "computer_save_failed")
      }
      await read()
    }
  }

  private func decide(_ item: Proposal, decision: DecideComputerBody.Decision) async {
    guard !busy, !status.loading, panel == .pending else { return }
    busy = true
    receipt = nil
    error = nil
    defer { busy = false }
    do {
      try scope.check(writing: true)
      let latest = try Self.validate(await scope.client.send(CoreAPI.getComputer()))
      try scope.check(writing: true)
      guard latest.pending.contains(item), latest.provider == status.value?.provider,
            decision == .reject || (blockReason(item, latest) == nil && (item.redLines.isEmpty || acknowledged.contains(item)))
      else { throw CoreError.badStatus(409) }
      let body = DecideComputerBody(id: item.id, version: item.version, decision: decision,
                                    acknowledgedRedLines: decision == .approve && acknowledged.contains(item) ? true : nil)
      let response = try await scope.client.send(CoreAPI.decideComputer(body))
      try scope.check()
      switch response.state {
      case .confirmed: receipt = sessionText("computer_confirmed")
      case .denied where decision == .reject: receipt = sessionText("computer_denied")
      case .denied: error = sessionText("computer_denied")
      case .unknown, .undocumented: error = sessionText("computer_unknown")
      }
    } catch CoreError.badStatus(409) {
      error = sessionText("computer_changed")
    } catch {
      self.error = scope.failure(error, "computer_unknown")
    }
    await read()
  }
}
