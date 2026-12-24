import Foundation
import Testing
@testable import SupaMecClient
import SupaMecAPI

private func marketCatalog(
  installed: Bool = false, enabled: Bool = false, active: Bool = false,
  update: Bool = false, digest: String = "manifest-1",
  permissions: [String] = ["observations:read", "agents:trigger"]
) -> M4MockCoreProtocol.MockReply {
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
  return M4MockCoreProtocol.json(200, ["items": [app]])
}

@MainActor
private func makeMarketPolicy(port: Int) -> PolicyAndVaultStore {
  let cfg = URLSessionConfiguration.ephemeral
  cfg.protocolClasses = [M4MockCoreProtocol.self]
  return PolicyAndVaultStore(transport: CoreConnection(
    coreBaseURL: URL(string: "http://127.0.0.1:\(port)"), bearerToken: "test-market", urlSessionConfiguration: cfg
  ))
}

@MainActor
@Test func scenarioPacksShowPendingRestartAndPreserveActiveState() async throws {
  let port = 29863
  M4MockCoreProtocol.install(port: port) { method, path, _, _ in
    switch (method, path) {
    case ("POST", "/api/packs/feishu/enable"):
      return M4MockCoreProtocol.json(202, ["ok": true, "id": "feishu", "enabled": false, "restartRequired": true])
    case ("POST", "/api/packs/im-ingress/disable"):
      return M4MockCoreProtocol.json(202, ["ok": true, "id": "im-ingress", "enabled": true, "restartRequired": true])
    case ("GET", "/api/packs"):
      return M4MockCoreProtocol.json(200, ["available": [
        ["id": "feishu", "enabled": false], ["id": "im-ingress", "enabled": true]
      ]])
    default: return M4MockCoreProtocol.json(404, [:])
    }
  }
  let policy = makeMarketPolicy(port: port)
  var toasts: [String] = []
  policy.onToast = { toasts.append($0) }
  await policy.toggleScenarioPack("feishu", enabled: true)
  await policy.toggleScenarioPack("im-ingress", enabled: false)
  #expect(toasts == ["已保存选择，重启 Core 后启用场景包 feishu", "已保存选择，重启 Core 后停用场景包 im-ingress"])
  #expect(policy.activePacks.map(\.id) == ["im-ingress"])
  #expect(policy.hubAuditLog.first?.text == toasts.last)
  #expect(policy.lastActionError == nil)
}

@MainActor
@Test func appMarketConfirmsEveryChangeAndUsesTheReturnedCatalog() async throws {
  let port = 29455
  nonisolated(unsafe) var currentReply = marketCatalog()
  M4MockCoreProtocol.install(port: port) { method, path, _, _ in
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
    default: return M4MockCoreProtocol.json(404, [:])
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
  #expect(M4MockCoreProtocol.calls(port: port).count == 1)
  for action in [MarketAction.install, .disable, .update, .enable, .uninstall] {
    let item = try #require(market.items.first)
    market.prepare(action, for: item)
    #expect(market.review?.action == action)
    await market.confirm()
    #expect(market.review == nil)
    #expect(market.errorMessage == nil)
    let call = try #require(M4MockCoreProtocol.calls(port: port).last)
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
  #expect(M4MockCoreProtocol.calls(port: port).count == 10)
}

@MainActor
@Test func appMarketRejectsStaleReviewsAndDoesNotRepeatConflictingRequests() async throws {
  let port = 29456
  M4MockCoreProtocol.install(port: port) { method, _, _, _ in
    method == "GET" ? marketCatalog(permissions: ["observations:read"]) : M4MockCoreProtocol.json(409, [:])
  }
  let policy = makeMarketPolicy(port: port)
  let market = AppMarketModel(policy: policy)
  await market.refresh()
  let original = try #require(market.items.first)
  #expect(original.agents.isEmpty)
  market.prepare(.install, for: original)
  policy.transport.configure(baseURL: policy.transport.client?.baseURL, bearerToken: "new-owner")
  await market.confirm()
  #expect(market.errorMessage == sessionText("mac_settings_identity"))
  #expect(M4MockCoreProtocol.calls(port: port).count == 1)

  await market.refresh()
  market.prepare(.install, for: try #require(market.items.first))
  await market.confirm()
  await market.confirm()
  #expect(market.errorMessage == sessionText("package_catalog_changed"))
  #expect(market.items.isEmpty)
  #expect(policy.hubAuditLog.isEmpty)
  #expect(M4MockCoreProtocol.calls(port: port).count == 3)
}

@MainActor
@Test func appMarketUnknownPermissionsBlockGrantsButAllowRevocation() async throws {
  let port = 29457
  M4MockCoreProtocol.install(port: port) { _, _, _, _ in
    marketCatalog(installed: true, enabled: true, active: true, update: true, permissions: ["observations:read", "unknown"])
  }
  let market = AppMarketModel(policy: makeMarketPolicy(port: port))
  await market.refresh()
  let app = try #require(market.items.first)
  #expect(app.actions == [.disable, .uninstall])
  market.prepare(.update, for: app)
  #expect(market.review == nil)
  M4MockCoreProtocol.install(port: port) { _, _, _, _ in marketCatalog(digest: "") }
  await market.refresh()
  #expect(market.errorMessage != nil)
  #expect(market.items.isEmpty)
}

@MainActor
@Test func appMarketShowsScopedMemoryAndBindsReadbackToInstalledDigest() async throws {
  let port = 29469
  M4MockCoreProtocol.install(port: port) { method, path, _, _ in
    switch (method, path) {
    case ("GET", "/api/apps"):
      let app: [String: Any] = [
        "id": "triage", "name": "分诊", "author": "Local", "description": "测试", "version": "1.1.0",
        "trust": "declarative",
        "digest": "installed", "installedDigest": "installed", "installed": true, "enabled": true,
        "active": true, "restartRequired": false, "updateAvailable": false,
        "permissions": ["observations:read","agents:trigger","history:subject","decisions:learn"],
        "agents": [
          ["id":"first","name":"检查","task":"诊断","when":["field":"failed","equals":true]],
          ["id":"second","name":"复核","task":"验证","after":["first"]]
        ], "memory": ["recent":2], "maxRunsPerHour":6,
        "acceptance":["agent":"second","field":"matched","equals":true],
        "learning":["feature":"category","fallback":"hold","allowed":["hold","review"]],
        "pollIntervalMs":10000, "journalPath":"/tmp/triage.jsonl"
      ]
      return M4MockCoreProtocol.json(200, ["items":[app]])
    case ("GET", "/api/apps/triage/activity"):
      return M4MockCoreProtocol.json(200, [
        "digest":"installed", "health":["runsLastHour":2],
        "learning":["batchId":"batch","revision":1,"reason":"retained"],
        "items":[["id":"e-1","status":"completed",
          "signal":["title":"CI","observedAt":"2026-12-15T08:00:00Z","subject":"repo-a","revision":"r1"],
          "progress":["decision":["decision":"hold","revision":1],"results":["second":["runId":"run","body":"ok"]]]]]
      ])
    case ("POST", "/api/apps/triage/review"):
      return M4MockCoreProtocol.json(200, ["status":"rejected"])
    default: return M4MockCoreProtocol.json(404, [:])
    }
  }
  let policy = makeMarketPolicy(port: port)
  let market = AppMarketModel(policy: policy)
  await market.refresh()
  let app = try #require(market.items.first)
  #expect(app.supportsPermissions)
  #expect(app.agents.last?.after == ["first"])
  #expect(app.agents.first?.when?.equals == .flag(true))
  #expect(app.memory?.recent == 2)

  let client = try #require(policy.transport.client)
  let activity = try #require(try await client.send(CoreAPI.getAppActivity(appId: "triage")))
  #expect(activity["digest"]?.stringValue == "installed")
  if case .array(let actItems) = activity["items"], let firstItem = actItems.first {
    #expect(firstItem["progress"]?["decision"]?["decision"]?.stringValue == "hold")
    #expect(firstItem["progress"]?["results"]?["second"]?["body"]?.stringValue == "ok")
  } else {
    Issue.record("Expected activity items for triage")
  }

  _ = try await client.send(CoreRequest<JSONValue>(
    method: .post,
    path: ["api", "apps", "triage", "review"],
    body: ReviewAppBody.verify(.init(
      digest: app.installedDigest ?? app.digest,
      eventId: "e-1",
      reference: "result",
      version: "1",
      fields: ["matched": .bool(false)],
      expectedDecision: "review"
    ))
  ))
  let submitted = try #require(M4MockCoreProtocol.calls(port: port).first { $0.method == "POST" && $0.path == "/api/apps/triage/review" })
  #expect(submitted.bodyJSON?["digest"] as? String == "installed")
  #expect(submitted.bodyJSON?["operation"] as? String == "verify")
}

private func hostWorkflowFixture(_ capability: String) -> [String: Any] {
  [
    "id": "repair", "name": "本地工作流", "author": "Local", "description": "测试", "version": "1.0.0",
    "trust": "declarative",
    "digest": "v1", "installedDigest": "v1", "installed": true, "enabled": true, "active": true,
    "restartRequired": false, "updateAvailable": false, "maxRunsPerHour": 10,
    "permissions": ["observations:read", "agents:trigger", "workflow:" + capability, "decisions:trial", "decisions:learn"],
    "workflow": ["capability": capability],
    "agents": [
      ["id": "propose", "name": "修复", "task": "调整逻辑"],
      ["id": "review", "name": "复核", "task": "检查结果", "route": "review", "after": ["propose"]]
    ],
    "acceptance": ["agent": "propose", "field": "verified", "equals": true],
    "learning": ["feature": "category", "fallback": "review", "allowed": ["direct", "review"], "autoBatchSize": 3],
    "pollIntervalMs": 10000, "journalPath": "/tmp/repair.jsonl", "localInputDir": "/tmp/repair-input"
  ]
}

@MainActor
@Test func appMarketHostWorkflowsRequireExactGrantsAndKnownRoutes() throws {
  func decode(_ value: [String: Any]) throws -> MarketApp {
    try JSONDecoder().decode(MarketApp.self, from: JSONSerialization.data(withJSONObject: value))
  }
  for capability in ["ci-repair", "commitment-audit"] {
    var fixture = hostWorkflowFixture(capability)
    let app = try decode(fixture)
    #expect(app.supportsPermissions)
    #expect(app.workflow?.title != nil)
    #expect(app.learning?.autoBatchSize == 3)
    #expect(app.agents.last?.route == "review")
    #expect(app.localInputDir == "/tmp/repair-input")
    fixture["installed"] = false
    #expect(try decode(fixture).actions == [.install])
    fixture["permissions"] = app.permissions.filter { $0 != "decisions:trial" }
    #expect(try decode(fixture).actions.isEmpty)
    fixture["permissions"] = app.permissions
    fixture["workflow"] = ["capability": "other"]
    #expect(try decode(fixture).actions.isEmpty)
    fixture["workflow"] = ["capability": capability]
    fixture["agents"] = [["id": "check", "name": "复核", "task": "检查结果", "route": "unknown"]]
    #expect(try decode(fixture).actions.isEmpty)
  }
  let unknown = try decode(hostWorkflowFixture("unknown"))
  #expect(!unknown.supportsPermissions)
  #expect(unknown.actions == [.disable, .uninstall])
}

@MainActor
@Test func appMarketShowsHostRouteDispatchAndEvidenceWithoutManualVerify() async throws {
  let port = 29865
  M4MockCoreProtocol.install(port: port) { method, path, _, _ in
    switch (method, path) {
    case ("GET", "/api/apps"):
      return M4MockCoreProtocol.json(200, ["items": [hostWorkflowFixture("ci-repair")]])
    case ("GET", "/api/apps/repair/activity"):
      let progress: [String: Any] = [
        "plan": ["decision": "review", "revision": 3, "ruleId": "rule3"],
        "started": ["propose": 1800000000000, "review": 1800000000010],
        "results": ["propose": ["body": "done", "runId": "run1"]],
        "feedback": ["reference": "artifact", "version": "hash", "passed": true, "expectedDecision": "direct"]
      ]
      let signal = ["title": "单测失败", "observedAt": "2026-12-15T08:00:00Z", "subject": "repo", "revision": "1"]
      let item: [String: Any] = ["id": "event", "status": "verified", "signal": signal, "progress": progress]
      return M4MockCoreProtocol.json(200, ["digest": "v1", "health": ["runsLastHour": 2], "items": [item]])
    default: return M4MockCoreProtocol.json(404, [:])
    }
  }
  let policy = makeMarketPolicy(port: port)
  let market = AppMarketModel(policy: policy)
  await market.refresh()
  let app = try #require(market.items.first)
  #expect(app.id == "repair")

  let client = try #require(policy.transport.client)
  let activity = try #require(try await client.send(CoreAPI.getAppActivity(appId: "repair")))
  if case .array(let items) = activity["items"], let first = items.first {
    let progress = first["progress"]
    #expect(progress?["plan"]?["decision"]?.stringValue == "review")
    #expect(progress?["feedback"]?["passed"] == .bool(true))
    #expect(progress?["feedback"]?["expectedDecision"]?.stringValue == "direct")
  } else {
    Issue.record("Expected repair activity items")
  }
  #expect(!M4MockCoreProtocol.calls(port: port).contains { $0.method == "POST" })
}

@Test func appMarketVerifiedHistoryRequiresMatchingWorkflowOptIn() throws {
  var fixture = hostWorkflowFixture("ci-repair")
  fixture["installed"] = false
  func actions() throws -> [MarketAction] {
    try JSONDecoder().decode(MarketApp.self, from: JSONSerialization.data(withJSONObject: fixture)).actions
  }
  #expect(try actions() == [.install])
  fixture["workflow"] = ["capability": "ci-repair", "transfer": true]
  #expect(try actions().isEmpty)
  let permissions = try #require(fixture["permissions"] as? [String])
  fixture["permissions"] = permissions + ["history:verified"]
  #expect(try actions() == [.install])
  fixture["workflow"] = ["capability": "ci-repair", "transfer": false]
  #expect(try actions().isEmpty)
  fixture["workflow"] = ["capability": "ci-repair"]
  #expect(try actions().isEmpty)
  fixture["workflow"] = nil
  fixture["agents"] = []
  fixture["learning"] = nil
  fixture["acceptance"] = nil
  fixture["permissions"] = ["observations:read", "history:verified"]
  #expect(try actions().isEmpty)
}

@MainActor
@Test func appMarketForgetsOnlyOneVerifiedLessonAndReadsBackAudit() async throws {
  let port = 29866
  M4MockCoreProtocol.install(port: port) { method, path, _, _ in
    switch (method, path) {
    case ("GET", "/api/apps"):
      var app = hostWorkflowFixture("commitment-audit")
      app["workflow"] = ["capability": "commitment-audit", "transfer": true]
      app["permissions"] = (app["permissions"] as? [String] ?? []) + ["history:verified"]
      return M4MockCoreProtocol.json(200, ["items": [app]])
    case ("GET", "/api/apps/repair/activity"):
      let removed = M4MockCoreProtocol.calls(port: port).contains { $0.method == "POST" }
      let lesson: [String: Any] = [
        "strategy": "latest", "note": "按最新版本核对承诺", "features": ["kind": "promise"], "verifiedAt": 1800000000000
      ]
      let signal = ["title": "承诺", "observedAt": "2026-12-15T08:00:00Z", "subject": "a", "revision": "1"]
      var progress: [String: Any] = [
        "started": ["propose": 1800000000000],
        "feedback": ["reference": "artifact", "version": "hash", "passed": true]
      ]
      if removed { progress["forgotten"] = true } else { progress["lesson"] = lesson }
      let items: [[String: Any]] = [
        ["id": "first", "status": "verified", "signal": signal, "progress": progress],
        ["id": "second", "status": "verified", "signal": signal, "progress": ["lesson": lesson]],
        ["id": "consumer", "status": "running", "signal": signal,
         "progress": ["recall": ["sources": ["first"], "keys": ["kind"]]]]
      ]
      return M4MockCoreProtocol.json(200, ["digest": "v1", "health": ["runsLastHour": 1], "items": items])
    case ("POST", "/api/apps/repair/review"):
      return M4MockCoreProtocol.json(200, ["eventId": "first", "forgotten": true])
    default: return M4MockCoreProtocol.json(404, [:])
    }
  }
  let policy = makeMarketPolicy(port: port)
  let market = AppMarketModel(policy: policy)
  await market.refresh()
  let app = try #require(market.items.first)
  #expect(app.permissions.contains("history:verified"))

  let client = try #require(policy.transport.client)
  let before = try #require(try await client.send(CoreAPI.getAppActivity(appId: "repair")))
  if case .array(let itemsBefore) = before["items"] {
    #expect(itemsBefore.first?["progress"]?["lesson"]?["strategy"]?.stringValue == "latest")
    #expect(itemsBefore.last?["progress"]?["recall"]?["sources"] == .array([.string("first")]))
  }

  _ = try await client.send(CoreRequest<JSONValue>(
    method: .post,
    path: ["api", "apps", "repair", "review"],
    body: ReviewAppBody.forget(.init(digest: app.installedDigest ?? app.digest, eventId: "first"))
  ))
  let after = try #require(try await client.send(CoreAPI.getAppActivity(appId: "repair")))
  if case .array(let itemsAfter) = after["items"] {
    #expect(itemsAfter.first?["progress"]?["forgotten"] == .bool(true))
    #expect(itemsAfter.first?["progress"]?["lesson"] == nil)
    #expect(itemsAfter[1]["progress"]?["lesson"]?["note"]?.stringValue == "按最新版本核对承诺")
  }
  let posts = M4MockCoreProtocol.calls(port: port).filter { $0.method == "POST" }
  #expect(posts.count == 1)
  #expect(posts.first?.bodyJSON as? [String: String] == ["operation": "forget", "eventId": "first", "digest": "v1"])
}
