import Foundation
import Testing
@testable import SupaMecClient
import SupaMecAPI

private func marketCatalog(
  installed: Bool = false, enabled: Bool = false, active: Bool = false,
  update: Bool = false, digest: String = "manifest-1",
  permissions: [String] = ["observations:read", "agents:trigger"]
) -> MockCore.MockReply {
  let app: [String: Any] = [
    "id": "local-demo", "name": "本地示例", "author": "Local", "description": "样例输入",
    "trust": "declarative",
    "version": digest == "manifest-1" ? "1.0.0" : "2.0.0", "digest": digest, "installed": installed,
    "installedDigest": installed ? (update ? "manifest-1" : digest) as Any : NSNull(),
    "installedVersion": installed ? (update || digest == "manifest-1" ? "1.0.0" : "2.0.0") as Any : NSNull(),
    "enabled": enabled, "active": active, "restartRequired": enabled && !active,
    "updateAvailable": update, "permissions": permissions,
    "agents": permissions.contains("agents:trigger") ? [["id": "one", "name": "分析助手", "task": "整理新增记录"]] : [],
    "pollIntervalMs": 10000, "journalPath": installed ? "/tmp/local-demo/observations.jsonl" : "",
  ]
  return MockCore.json(200, ["items": [app]])
}

@MainActor
private func makeMarketPolicy(port: Int) -> PolicyAndVaultStore {
  let cfg = URLSessionConfiguration.ephemeral
  cfg.protocolClasses = [MockCore.self]
  return PolicyAndVaultStore(transport: CoreConnection(
    coreBaseURL: URL(string: "http://127.0.0.1:\(port)"), bearerToken: "test-market", urlSessionConfiguration: cfg
  ))
}

@MainActor
@Test func appMarketConfirmsEveryChangeAndUsesTheReturnedCatalog() async throws {
  let port = 29455
  nonisolated(unsafe) var currentReply = marketCatalog()
  MockCore.install(port: port) { method, path, _, _ in
    switch (method, path) {
    case ("GET", "/api/apps"):
      return currentReply
    case ("POST", "/api/apps/local-demo/uninstall"):
      currentReply = marketCatalog()
      return currentReply
    case ("POST", "/api/apps/local-demo/install"):
      currentReply = marketCatalog(installed: true, enabled: true)
      return currentReply
    case ("POST", "/api/apps/local-demo/disable"):
      currentReply = marketCatalog(installed: true, update: true, digest: "manifest-2")
      return currentReply
    case ("POST", "/api/apps/local-demo/update"):
      currentReply = marketCatalog(installed: true, digest: "manifest-2")
      return currentReply
    case ("POST", "/api/apps/local-demo/enable"):
      currentReply = marketCatalog(installed: true, enabled: true, active: true, digest: "manifest-2")
      return currentReply
    default: return MockCore.json(404, [:])
    }
  }
  let policy = makeMarketPolicy(port: port)
  let market = AppMarketModel(policy: policy)
  await market.refresh()
  let app = try #require(market.items.first)
  #expect(app.actions == [.install])
  #expect(app.agents.first?.task == "整理新增记录")
  #expect(app.inputPath == nil)
  market.prepare(.install, for: app)
  #expect(market.review?.app.digest == "manifest-1")
  market.cancel()
  await market.confirm()
  #expect(MockCore.calls(port: port).count == 1)
  for action in [MarketAction.install, .disable, .update, .enable, .uninstall] {
    let item = try #require(market.items.first)
    market.prepare(action, for: item)
    #expect(market.review?.action == action)
    await market.confirm()
    #expect(market.review == nil)
    #expect(market.errorMessage == nil)
    let call = try #require(MockCore.calls(port: port).last)
    #expect(call.method == "POST")
    #expect(call.path == "/api/apps/local-demo/\(action.rawValue)")
    #expect(call.bodyJSON as? [String: String] == ["digest": item.digest])
    #expect(call.headers["Authorization"] == "Bearer test-market")
    switch action {
    case .install:
      #expect(market.receipt?.contains(sessionText("package_restart")) == true)
      #expect(market.items.first?.inputPath == "/tmp/local-demo/observations.jsonl")
    case .disable:
      #expect(market.items.first?.actions == [.update, .uninstall])
      #expect(market.items.first?.versionLabel == "v1.0.0 → v2.0.0")
    case .update: #expect(market.items.first?.actions == [.enable, .uninstall])
    case .enable: #expect(market.items.first?.status == sessionText("settings_installed"))
    case .uninstall: #expect(market.items.first?.installed == false)
    }
  }
  #expect(policy.hubAuditLog.count == 5)
  #expect(MockCore.calls(port: port).count == 10)
}

@MainActor
@Test func appMarketUnknownPermissionsBlockGrantsButAllowRevocation() async throws {
  let port = 29457
  MockCore.install(port: port) { _, _, _, _ in
    marketCatalog(installed: true, enabled: true, active: true, update: true, permissions: ["observations:read", "unknown"])
  }
  let market = AppMarketModel(policy: makeMarketPolicy(port: port))
  await market.refresh()
  let app = try #require(market.items.first)
  #expect(app.actions == [.disable, .uninstall])
  market.prepare(.update, for: app)
  #expect(market.review == nil)
  MockCore.install(port: port) { _, _, _, _ in marketCatalog(digest: "") }
  await market.refresh()
  #expect(market.errorMessage != nil)
  #expect(market.items.isEmpty)
}
