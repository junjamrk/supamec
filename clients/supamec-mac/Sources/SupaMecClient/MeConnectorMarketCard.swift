import AppKit
import SwiftUI
import SupaMecAPI

/// Connector marketplace (/api/connectors): what each source reads, stores and risks, plus connect and disconnect.
struct ConnectorMarketCard: View {
  let connection: CoreConnection
  @State private var items: [ConnectorListing] = []
  @State private var loading = false
  @State private var error: String?
  @State private var notice: String?
  @State private var setup: ConnectorListing?
  @State private var pendingDisconnect: ConnectorListing?

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      coreCardHeader("连接器市场 (/api/connectors)", loading: loading) { Task { await load() } }
      if let notice {
        Text(verbatim: notice)
          .font(Theme.font(12)).foregroundStyle(Theme.green)
          .padding(10).frame(maxWidth: .infinity, alignment: .leading)
          .background(Color(rgb: 0xe8f3ec), in: RoundedRectangle(cornerRadius: 10))
      }
      if let error { Text(verbatim: error).font(Theme.font(11.5)).foregroundStyle(Theme.agent) }
      if items.isEmpty && error == nil {
        CoreHintText(text: loading ? "正在读取…" : "连接本机 Core 后可浏览与接入连接器。")
      }
      ForEach(items, id: \.manifest.id) { item in row(item) }
    }
    .coreCard()
    .task { await load() }
    .sheet(isPresented: Binding(get: { setup != nil }, set: { if !$0 { setup = nil } })) {
      if let setup {
        ConnectorSetupSheet(connection: connection, listing: setup) { change in
          notice = describe(change, name: setup.manifest.name)
          Task { await load() }
        }
      }
    }
    .confirmationDialog(
      "断开 \(pendingDisconnect?.manifest.name ?? "")？",
      isPresented: Binding(get: { pendingDisconnect != nil }, set: { if !$0 { pendingDisconnect = nil } }),
      presenting: pendingDisconnect
    ) { item in
      Button("断开并清除数据", role: .destructive) { Task { await disconnect(item) } }
    } message: { _ in
      Text("会停止实时接入、删除保存的密钥，并清除这个来源带来的全部消息与推导数据，无法撤回。")
    }
  }

  private func row(_ item: ConnectorListing) -> some View {
    let manifest = item.manifest
    let linked = item.account != nil || (item.enabled && !item.interactive)
    return VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 8) {
        Text(verbatim: manifest.name).font(Theme.font(13, .semibold))
        Badge(text: manifest.platform, foreground: Theme.muted, background: Color.black.opacity(0.05))
        if let account = item.account {
          Badge(text: "已连接 · \(account.label)", foreground: Theme.green, background: Color(rgb: 0xe8f3ec))
        } else if item.enabled {
          Badge(text: "已启用", foreground: Theme.green, background: Color(rgb: 0xe8f3ec))
        }
        Spacer()
        Button(linked ? "重新连接" : "连接") { Task { await connect(item) } }
          .font(Theme.font(11, .semibold)).buttonStyle(.bordered).controlSize(.small)
        if linked {
          Button("断开") { pendingDisconnect = item }
            .font(Theme.font(11, .semibold)).buttonStyle(.bordered).controlSize(.small)
        }
      }
      Text(verbatim: manifest.summary).font(Theme.font(11.5)).foregroundStyle(Theme.muted)
      DisclosureGroup("权限、隐私与风险") {
        VStack(alignment: .leading, spacing: 4) {
          fact("读取", manifest.access.reads.joined(separator: "、"))
          fact("写入", manifest.access.writes.isEmpty ? "无" : manifest.access.writes.joined(separator: "、")
            + (manifest.access.writeGate == .ownerApproval ? "（需我批准）" : ""))
          fact("存储", manifest.privacy.stores.joined(separator: "、") + " · " + manifest.privacy.location)
          fact("删除", manifest.privacy.deletion)
          fact("联网", manifest.privacy.network.isEmpty ? "无" : manifest.privacy.network.joined(separator: "、"))
          ForEach(manifest.risks, id: \.self) { risk in
            Label(risk, systemImage: "exclamationmark.triangle").font(Theme.font(11)).foregroundStyle(Theme.agent)
          }
        }
        .padding(.top, 4)
      }
      .font(Theme.font(11.5))
    }
    .padding(11)
    .background(Color(rgb: 0xf8f8fa), in: RoundedRectangle(cornerRadius: 11))
  }

  private func fact(_ label: String, _ value: String) -> some View {
    HStack(alignment: .top, spacing: 6) {
      Text(verbatim: label).font(Theme.font(11, .semibold)).foregroundStyle(Theme.muted).frame(width: 34, alignment: .leading)
      Text(verbatim: value).font(Theme.font(11)).foregroundStyle(Theme.ink)
    }
  }

  @MainActor private func load() async {
    guard let client = connection.client else { return }
    loading = true
    defer { loading = false }
    do {
      items = try await client.send(CoreAPI.listConnectors()).items
      error = nil
    } catch {
      self.error = coreFailureText(error)
    }
  }

  @MainActor private func connect(_ item: ConnectorListing) async {
    if item.interactive {
      setup = item
      return
    }
    guard let client = connection.client else { return }
    do {
      notice = describe(try await client.send(CoreAPI.setupConnector(connectorId: item.manifest.id, [:])), name: item.manifest.name)
      await load()
    } catch {
      self.error = coreFailureText(error)
    }
  }

  @MainActor private func disconnect(_ item: ConnectorListing) async {
    guard let client = connection.client else { return }
    do {
      notice = describe(try await client.send(CoreAPI.disconnectConnector(connectorId: item.manifest.id)), name: item.manifest.name)
      await load()
    } catch {
      self.error = coreFailureText(error)
    }
  }

  private func describe(_ change: ConnectorChange, name: String) -> String {
    var lines: [String] = []
    if case .connected(let connected)? = change.result { lines.append("\(name) 已连接：\(connected.account.label)") }
    if let erased = change.erased {
      lines.append("\(name) 已断开。")
      for (source, counts) in erased.sorted(by: { $0.key < $1.key }) {
        lines.append("\(source)：清除 \(counts.events) 条消息、\(counts.episodes) 个片段、\(counts.situations) 个情境、\(counts.loops) 个待办、\(counts.derivedRows) 行推导数据")
      }
    } else if change.result == nil, lines.isEmpty {
      lines.append("\(name) 已更新。")
    }
    if change.restartRequired { lines.append("重启 Core 后生效。") }
    return lines.joined(separator: "\n")
  }
}

/// Runs a connector's setup steps: each answer is posted with its step id until Core reports `connected`.
private struct ConnectorSetupSheet: View {
  let connection: CoreConnection
  let listing: ConnectorListing
  let finished: (ConnectorChange) -> Void
  @Environment(\.dismiss) private var dismiss
  @State private var step: ConnectorSetupResult.InputRequired?
  @State private var values: [String: String] = [:]
  @State private var busy = false
  @State private var error: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      Text(verbatim: "连接 \(listing.manifest.name)").font(Theme.font(16, .bold))
      if let step {
        if let guide = listing.manifest.auth.steps.first(where: { $0.id == step.step }) {
          Text(verbatim: guide.title).font(Theme.font(13, .semibold))
          Text(verbatim: guide.detail).font(Theme.font(11.5)).foregroundStyle(Theme.muted)
          if let link = guide.url.flatMap(URL.init(string:)) { Link(link.absoluteString, destination: link).font(Theme.font(11.5)) }
        }
        if let hint = step.hint { CoreHintText(text: hint) }
        if let artifact = step.artifact { artifactView(artifact) }
        ForEach(step.fields, id: \.name) { field in
          VStack(alignment: .leading, spacing: 3) {
            Text(verbatim: field.label).font(Theme.font(11.5, .semibold))
            if field.secret {
              SecureField(field.placeholder ?? "", text: binding(field.name))
            } else {
              TextField(field.placeholder ?? "", text: binding(field.name))
            }
          }
          .textFieldStyle(.roundedBorder)
        }
      } else if busy {
        ProgressView().controlSize(.small)
      }
      if let error { Text(verbatim: error).font(Theme.font(11.5)).foregroundStyle(Theme.agent) }
      HStack {
        Spacer()
        Button("取消") { dismiss() }
        Button("继续") { Task { await submit() } }
          .keyboardShortcut(.defaultAction)
          .disabled(busy || step == nil)
      }
    }
    .padding(22)
    .frame(width: 460)
    .task { await submit() }
  }

  private func binding(_ name: String) -> Binding<String> {
    Binding(get: { values[name, default: ""] }, set: { values[name] = $0 })
  }

  @ViewBuilder private func artifactView(_ artifact: ConnectorSetupResult.InputRequired.Artifact) -> some View {
    if let link = artifact.url.flatMap(URL.init(string:)) { Link(artifact.name, destination: link).font(Theme.font(12, .semibold)) }
    if artifact.mediaType.hasPrefix("image/"), let data = Data(base64Encoded: artifact.content), let image = NSImage(data: data) {
      Image(nsImage: image).resizable().interpolation(.none).scaledToFit().frame(maxWidth: 220, maxHeight: 220)
    } else if !artifact.content.isEmpty {
      Text(verbatim: artifact.content).font(.system(size: 11, design: .monospaced)).textSelection(.enabled)
    }
  }

  @MainActor private func submit() async {
    guard let client = connection.client else {
      error = "连接本机 Core 后才能接入。"
      return
    }
    var answer: [String: JSONValue] = [:]
    if let step {
      answer["step"] = .string(step.step)
      for field in step.fields { answer[field.name] = .string(values[field.name, default: ""]) }
    }
    busy = true
    defer { busy = false }
    do {
      let change = try await client.send(CoreAPI.setupConnector(connectorId: listing.manifest.id, answer), serverMessages: true)
      switch change.result {
      case .inputRequired(let next)?:
        if next.step != step?.step { values = [:] }
        step = next
        error = nil
      case .undocumented?:
        error = "Core 返回了这个版本不认识的设置状态。"
      case .connected?, nil:
        finished(change)
        dismiss()
      }
    } catch {
      self.error = coreFailureText(error)
    }
  }
}
