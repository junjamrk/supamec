import Foundation
import SupaMecAPI
import SwiftUI

/// The owner's choice, per domain an app asks for, whether an account that moves money is behind it.
@MainActor
final class NativeMoneyChoice: ObservableObject {
  let domains: [String]
  /// The app itself lists these as money, so they cannot be unticked.
  let locked: Set<String>
  /// Marked domains of the installed app that this request does not mention.
  let kept: [String]
  @Published private(set) var ticked: Set<String>

  /// `approved` is what an installed app already has. Its marks start ticked.
  init(requested: JSONValue?, approved: JSONValue? = nil, declared: JSONValue? = nil) {
    let names = Self.requestedDomains(requested)
    let marks = Self.strings(approved?["moneyDomains"])
    let own = Self.strings((declared ?? requested)?["moneyDomains"])
    let locked = Set(names.filter { Self.covers($0, any: own) })
    domains = names
    self.locked = locked
    kept = Self.strings(approved?["egressDomains"]).filter { !names.contains($0) && Self.covers($0, any: marks) }
    ticked = locked.union(names.filter { Self.covers($0, any: marks) })
  }

  func set(_ domain: String, _ on: Bool) {
    guard !locked.contains(domain) else { return }
    if on { ticked.insert(domain) } else { ticked.remove(domain) }
  }

  var tickedDomains: [String] { domains.filter(ticked.contains) }

  /// The marks to send when the owner ticked other domains than Core holds. `approved` is what the app may do now.
  func replacement(for approved: JSONValue?) -> [String]? {
    let allowed = Self.strings(approved?["egressDomains"])
    let marks = Self.strings(approved?["moneyDomains"])
    let wanted = allowed.filter { kept.contains($0) || ticked.contains($0) }
    return wanted == allowed.filter { Self.covers($0, any: marks) } ? nil : wanted
  }

  func save(_ client: CoreClient, appId: String, approved: JSONValue?) async throws {
    guard let wanted = replacement(for: approved) else { return }
    _ = try await client.send(CoreRequest<JSONValue>(
      method: .post, path: ["api", "apps", "v2", appId, "permissions", "money-domains"],
      body: JSONValue.object(["domains": .array(wanted.map(JSONValue.string))])
    ), serverMessages: true)
  }

  /// A catalog entry without its manifest names domains only in its summary lines.
  static func requestedDomains(_ permissions: JSONValue?) -> [String] {
    let raw: [String]
    if case .array = permissions {
      raw = strings(permissions).compactMap { line in
        ["network:", "egress:"].first(where: line.hasPrefix).map { String(line.dropFirst($0.count)) }
      }
    } else {
      raw = strings(permissions?["egressDomains"])
    }
    var seen = Set<String>()
    return raw.filter { seen.insert($0).inserted }
  }

  private static func strings(_ value: JSONValue?) -> [String] {
    if case .array(let items) = value { return items.compactMap(\.stringValue) }
    return []
  }

  private static func covers(_ pattern: String, any domains: [String]) -> Bool {
    domains.contains { domain in
      pattern == domain || (pattern.hasPrefix("*.") && (domain == pattern.dropFirst(2) || domain.hasSuffix(pattern.dropFirst(1))))
    }
  }
}

struct NativeMoneyDomainToggles: View {
  @ObservedObject var choice: NativeMoneyChoice

  var body: some View {
    if !choice.domains.isEmpty {
      VStack(alignment: .leading, spacing: 6) {
        ForEach(choice.domains, id: \.self) { domain in
          Toggle(isOn: Binding(get: { choice.ticked.contains(domain) }, set: { choice.set(domain, $0) })) {
            Text(verbatim: "\(domain) · \(sessionText("app_money_domain"))").font(.caption)
          }
          .toggleStyle(.checkbox)
          .disabled(choice.locked.contains(domain))
        }
        Text(sessionText("app_money_note")).font(.caption).foregroundStyle(.secondary)
      }
    }
  }
}

/// Changes the marks of an app that is already installed.
@MainActor
struct NativeMoneyDomainsSheet: View {
  let client: CoreClient
  let appId: String
  let name: String
  let close: () -> Void

  @State private var approved: JSONValue?
  @State private var choice: NativeMoneyChoice?
  @State private var busy = false
  @State private var failure: String?

  var body: some View {
    NativeMarketSheet(title: "\(sessionText("app_money_btn")) · \(name)", busy: busy, close: close) {
      if let choice { NativeMoneyDomainToggles(choice: choice) }
      if let failure { NativeMarketFailure(message: failure) }
    } footer: {
      Button(sessionText("settings_save")) { Task { await save() } }
        .buttonStyle(.borderedProminent)
        .disabled(busy || choice == nil)
    }
    .task { await load() }
  }

  private func load() async {
    do {
      let app = try await client.send(CoreRequest<JSONValue>(method: .get, path: ["api", "apps", "v2", appId]))
      approved = app["approvedPermissions"]
      choice = NativeMoneyChoice(requested: approved, approved: approved, declared: app["manifest"]?["permissions"] ?? .null)
    } catch {
      failure = error.localizedDescription
    }
  }

  private func save() async {
    busy = true
    defer { busy = false }
    do {
      try await choice?.save(client, appId: appId, approved: approved)
      close()
    } catch {
      failure = error.localizedDescription
    }
  }
}

@MainActor
struct NativeAppUninstallSheet: View {
  let name: String
  let busy: Bool
  let failure: String?
  let close: () -> Void
  let uninstall: (_ keepData: Bool) -> Void

  @State private var keepData = false

  var body: some View {
    NativeMarketSheet(title: "\(sessionText("package_uninstall")) · \(name)", busy: busy, close: close) {
      Text(sessionText("app_uninstall_note")).font(.callout)
      Toggle(sessionText("app_keep_data"), isOn: $keepData).toggleStyle(.checkbox)
      if let failure { NativeMarketFailure(message: failure) }
    } footer: {
      Button(sessionText("package_uninstall"), role: .destructive) { uninstall(keepData) }.disabled(busy)
    }
  }
}
