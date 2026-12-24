import Darwin
import Foundation
import Testing
@testable import SupaMecClient
import SupaMecAPI

private final class Plan9MockCoreProtocol: URLProtocol, @unchecked Sendable {
  struct RecordedCall {
    let method: String
    let path: String
    let rawPercentEncodedPath: String
    let query: String?
    let bodyJSON: [String: Any]?
  }

  private static let lock = NSLock()
  private static var callsByPort: [Int: [RecordedCall]] = [:]
  private static var handlers: [Int: (String, String, String?, [String: Any]?) -> (Int, Any)] = [:]

  static func install(port: Int, handler: @escaping (String, String, String?, [String: Any]?) -> (Int, Any)) {
    lock.withLock {
      callsByPort[port] = []
      handlers[port] = handler
    }
  }

  static func calls(port: Int) -> [RecordedCall] {
    lock.withLock { callsByPort[port] ?? [] }
  }

  override class func canInit(with request: URLRequest) -> Bool { true }
  override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
  override func stopLoading() {}

  override func startLoading() {
    guard let url = request.url, let port = url.port else {
      client?.urlProtocol(self, didFailWithError: URLError(.badURL))
      return
    }
    var rawBody = request.httpBody ?? Data()
    if rawBody.isEmpty, let stream = request.httpBodyStream {
      stream.open()
      defer { stream.close() }
      var buf = [UInt8](repeating: 0, count: 4096)
      while true {
        let n = stream.read(&buf, maxLength: buf.count)
        if n <= 0 { break }
        rawBody.append(contentsOf: buf.prefix(n))
      }
    }
    let json = (try? JSONSerialization.jsonObject(with: rawBody)) as? [String: Any]
    let method = request.httpMethod ?? "GET"
    let rawPath = URLComponents(url: url, resolvingAgainstBaseURL: false)?.percentEncodedPath ?? url.path
    Self.lock.withLock {
      Self.callsByPort[port, default: []].append(
        RecordedCall(method: method, path: url.path, rawPercentEncodedPath: rawPath, query: url.query, bodyJSON: json)
      )
    }
    let handler = Self.lock.withLock { Self.handlers[port] }
    let (status, obj) = handler?(method, url.path, url.query, json) ?? (404, ["error": "not found"])
    let data = (try? JSONSerialization.data(withJSONObject: obj)) ?? Data("{}".utf8)
    let resp = HTTPURLResponse(
      url: url,
      statusCode: status,
      httpVersion: "HTTP/1.1",
      headerFields: ["Content-Type": "application/json"]
    )!
    client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
    client?.urlProtocol(self, didLoad: data)
    client?.urlProtocolDidFinishLoading(self)
  }
}

private func makePlan9Client(port: Int) throws -> CoreClient {
  let cfg = URLSessionConfiguration.ephemeral
  cfg.protocolClasses = [Plan9MockCoreProtocol.self]
  return try CoreClient(
    baseURL: URL(string: "http://127.0.0.1:\(port)")!,
    token: "plan9-contract-token",
    configuration: cfg
  )
}

// MARK: (a) BundledCore crash watchdog retry across transient spawn failure + deterministic stop() + FD close

@Test func bundledCoreWatchdogRetriesAcrossTransientSpawnFailureAndStopsDeterministically() async throws {
  let tempRoot = FileManager.default.temporaryDirectory
    .appendingPathComponent("plan9-bundled-core-\(UUID().uuidString)", isDirectory: true)
  let stateDir = tempRoot.appendingPathComponent("state", isDirectory: true)
  let binDir = tempRoot.appendingPathComponent("bin", isDirectory: true)
  let appDir = tempRoot.appendingPathComponent("app", isDirectory: true)
  try FileManager.default.createDirectory(at: stateDir, withIntermediateDirectories: true)
  try FileManager.default.createDirectory(at: binDir, withIntermediateDirectories: true)
  try FileManager.default.createDirectory(at: appDir, withIntermediateDirectories: true)
  defer { try? FileManager.default.removeItem(at: tempRoot) }

  let entryURL = appDir.appendingPathComponent("main.ts")
  try "// synthetic core entry\n".write(to: entryURL, atomically: true, encoding: .utf8)

  let spawnsFile = stateDir.appendingPathComponent("spawns.log")
  let pidFile = stateDir.appendingPathComponent("latest.pid")
  let tokenFile = stateDir.appendingPathComponent("api-token")
  let fakeNodeURL = binDir.appendingPathComponent("node")

  let script = """
  #!/bin/sh
  SPAWNS="\(spawnsFile.path)"
  PIDFILE="\(pidFile.path)"
  TOKFILE="\(tokenFile.path)"
  echo "$$" >> "$SPAWNS"
  echo "$$" > "$PIDFILE"
  COUNT=$(wc -l < "$SPAWNS" | tr -d ' ')
  printf 'tok-watchdog-plan9\\n' > "$TOKFILE"
  if [ "$COUNT" = "1" ]; then
    printf '{"status":"listening","url":"http://127.0.0.1:18971"}\\n'
    sleep 0.15
    exit 1
  elif [ "$COUNT" = "2" ]; then
    printf 'transient spawn failure\\n' >&2
    exit 2
  else
    printf '{"status":"listening","url":"http://127.0.0.1:18971"}\\n'
    trap 'exit 0' TERM INT
    sleep 30 &
    wait $!
    exit 0
  fi
  """
  try script.write(to: fakeNodeURL, atomically: true, encoding: .utf8)
  try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: fakeNodeURL.path)

  let layout = BundledCore.Layout(node: fakeNodeURL, entry: entryURL, root: appDir)
  let core = try BundledCore.start(layout: layout, stateDir: stateDir, live: false, timeout: 10)
  defer { core.stop(grace: 2) }

  #expect(core.ownsProcess == true)
  #expect(core.token == "tok-watchdog-plan9")

  // Wait for crash (#1) -> 1s backoff -> transient failure (#2) -> 2s backoff -> healthy respawn (#3)
  var spawnLines: [String] = []
  for _ in 0..<80 {
    if let content = try? String(contentsOf: spawnsFile, encoding: .utf8) {
      spawnLines = content.split(whereSeparator: \.isNewline).map(String.init)
      if spawnLines.count >= 3 { break }
    }
    try await Task.sleep(nanoseconds: 100_000_000)
  }
  #expect(spawnLines.count == 3)

  let pid3 = try #require(Int32((try? String(contentsOf: pidFile, encoding: .utf8))?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""))
  // Allow listening readiness to settle, then stop deterministically
  try await Task.sleep(nanoseconds: 150_000_000)
  core.stop(grace: 2)

  for _ in 0..<20 {
    if Darwin.kill(pid3, 0) != 0 { break }
    try await Task.sleep(nanoseconds: 50_000_000)
  }
  #expect(Darwin.kill(pid3, 0) != 0)

  // Verify core.log exists, captured transient failure stderr, and no further watchdog spawns fire after stop()
  try await Task.sleep(nanoseconds: 300_000_000)
  let finalSpawns = (try? String(contentsOf: spawnsFile, encoding: .utf8))?
    .split(whereSeparator: \.isNewline).count ?? 0
  #expect(finalSpawns == 3)
  let logText = try String(contentsOf: stateDir.appendingPathComponent("logs/core.log"), encoding: .utf8)
  #expect(logText.contains("transient spawn failure"))
}

// MARK: (b) NativeLibraryModel scoped `?sessionId=` document delete vs global delete

@MainActor
@Test func nativeLibraryModelPassesSessionIdOnScopedDocumentDeleteAndOmitsOnGlobalBrain() async throws {
  let port = 29701
  let docScoped = "0123456789abcdef0123456789abcdef"
  let docGlobal = "fedcba9876543210fedcba9876543210"
  let brainRow: [String: Any] = [
    "owner": "fixture", "id": "brain-global", "scenario": "core", "kind": "brain", "title": "Brain",
    "surface": "builtin:brain", "attention": "quiet", "attentionCount": 0, "muted": false, "pinned": true,
    "updatedAt": 1, "avatar": ["kind": "monogram", "text": "B", "color": "#264673"],
  ]
  let worktreeRow: [String: Any] = [
    "owner": "fixture", "id": "wt-proj-alpha", "scenario": "coding", "kind": "worktree", "title": "Alpha Repo",
    "surface": "builtin:worktree", "attention": "quiet", "attentionCount": 0, "muted": false, "pinned": false,
    "updatedAt": 2, "avatar": ["kind": "monogram", "text": "A", "color": "#264673"],
  ]

  func pageJSON(_ id: String, title: String) -> [String: Any] {
    [
      "id": id, "revision": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa", "title": title, "path": "\(title).md",
      "parts": 2, "bytes": 512, "updatedAt": 1700000000000,
    ]
  }

  Plan9MockCoreProtocol.install(port: port) { method, path, query, _ in
    switch (method, path) {
    case ("GET", "/api/sessions"):
      return (200, ["sessions": [SessionFixtures.chief, brainRow, worktreeRow]])
    case ("GET", "/api/sessions/wt-proj-alpha/knowledge"):
      return (200, ["items": [pageJSON(docScoped, title: "ScopedSpec")]])
    case ("GET", "/api/sessions/brain-global/knowledge"):
      return (200, ["items": [pageJSON(docGlobal, title: "GlobalHandbook")]])
    case ("DELETE", "/api/brain/documents/\(docScoped)"):
      guard query == "sessionId=wt-proj-alpha" else {
        return (404, ["error": "Document not found in global scope"])
      }
      return (200, ["deleted": true, "id": docScoped])
    case ("DELETE", "/api/brain/documents/\(docGlobal)"):
      guard query == nil || query?.isEmpty == true else {
        return (400, ["error": "Unexpected sessionId on global brain delete"])
      }
      return (200, ["deleted": true, "id": docGlobal])
    default:
      return (404, ["error": "unexpected \(method) \(path)"])
    }
  }

  let context = try SessionFixtures.context(port: port, using: Plan9MockCoreProtocol.self)
  await context.refresh()

  // 1) Scoped worktree session document delete MUST send `?sessionId=wt-proj-alpha`
  let scopedTarget = try #require(NativeLibraryTarget(context: context, sessionID: "wt-proj-alpha", specID: nil))
  let scopedModel = NativeLibraryModel(context: context, target: scopedTarget, initialURLs: [])
  await scopedModel.perform(.open)
  #expect(scopedModel.documents?.map(\.id) == [docScoped])
  await scopedModel.perform(.remove(docScoped))
  #expect(scopedModel.error == nil)
  let scopedDel = try #require(Plan9MockCoreProtocol.calls(port: port).first {
    $0.method == "DELETE" && $0.path == "/api/brain/documents/\(docScoped)"
  })
  #expect(scopedDel.query == "sessionId=wt-proj-alpha")

  // 2) Global Brain session document delete omits `?sessionId=`
  let globalTarget = try #require(NativeLibraryTarget(context: context, sessionID: "brain-global", specID: nil))
  let globalModel = NativeLibraryModel(context: context, target: globalTarget, initialURLs: [])
  await globalModel.perform(.open)
  #expect(globalModel.documents?.map(\.id) == [docGlobal])
  await globalModel.perform(.remove(docGlobal))
  #expect(globalModel.error == nil)
  let globalDel = try #require(Plan9MockCoreProtocol.calls(port: port).first {
    $0.method == "DELETE" && $0.path == "/api/brain/documents/\(docGlobal)"
  })
  #expect(globalDel.query == nil)
}

// MARK: (c) NativeClueCanvasModel merge_frames, acknowledge_schedule, and frame-scoped detach

@MainActor
@Test func nativeClueCanvasModelSendsExactCoreActionSchemasForMergeAcknowledgeAndDetach() async throws {
  let port = 29702
  let boardVersion = String(repeating: "a", count: 64)
  let canvasPayload: [String: Any] = [
    "version": boardVersion,
    "verificationIncomplete": false,
    "needsOwner": ["card-1"],
    "cards": [
      [
        "id": "card-1", "title": "Prepare Migration", "state": "pending_me", "category": "work",
        "project": "Plan9", "source": "github", "streams": [], "pendingSince": "2026-12-23T08:00:00Z",
        "scheduleChanges": [["from": "card-0", "previous": "2026-12-24", "current": "2026-12-26"]],
        "readiness": "ready", "waitingFor": [], "unverifiedWait": false, "evidence": [], "detached": false,
      ],
    ],
    "frames": [
      ["id": "frame-keep", "title": "Release A", "cards": ["card-1"]],
      ["id": "frame-drop", "title": "Release B", "cards": []],
    ],
    "lines": [],
    "positions": ["card-1": ["x": 240, "y": 96]],
  ]

  Plan9MockCoreProtocol.install(port: port) { method, path, _, body in
    if method == "GET" && path == "/api/canvas" {
      return (200, canvasPayload)
    }
    if method == "PUT" && path == "/api/canvas/positions", let positions = body?["positions"] as? [String: [String: Double]] {
      guard positions == ["card-1": ["x": 400, "y": 16]] else { return (400, ["error": "Unexpected positions"]) }
      return (200, ["positions": positions])
    }
    if method == "POST" && path == "/api/canvas/actions", let body {
      guard let reqId = body["requestId"] as? String, UUID(uuidString: reqId) != nil,
            (body["baseVersion"] as? String) == boardVersion,
            let action = body["action"] as? String else {
        return (400, ["error": "Invalid requestBase"])
      }
      switch action {
      case "merge_frames":
        guard Set(body.keys) == ["requestId", "baseVersion", "action", "keepFrameId", "dropFrameId"] else {
          return (400, ["error": "Strict merge_frames requires keepFrameId and dropFrameId"])
        }
        return (200, canvasPayload)
      case "acknowledge_schedule":
        let allowed: Set<String> = ["requestId", "baseVersion", "action", "from", "to", "current"]
        guard body["from"] is String, body["to"] is String, body["card"] == nil,
              Set(body.keys).isSubset(of: allowed) else {
          return (400, ["error": "Strict acknowledge_schedule requires from and to (never card)"])
        }
        return (200, canvasPayload)
      case "detach":
        guard body["card"] is String, body["frameId"] is String,
              Set(body.keys) == ["requestId", "baseVersion", "action", "card", "frameId"] else {
          return (400, ["error": "Frame-scoped detach requires card and frameId"])
        }
        return (200, canvasPayload)
      default:
        return (400, ["error": "Unexpected canvas action \(action)"])
      }
    }
    return (404, ["error": "not found"])
  }

  let client = try makePlan9Client(port: port)
  let model = NativeClueCanvasModel()
  await model.load(using: client, owner: "plan9-test")
  #expect(model.canvas?.version == boardVersion)
  #expect(model.errorMessage == nil)
  #expect(model.pins == ["card-1": CGPoint(x: 240, y: 96)])
  model.savePin(CGPoint(x: 400, y: 3), for: "card-1")
  await model.pinsSaved()
  #expect(model.errorMessage == nil)
  #expect(model.pins == ["card-1": CGPoint(x: 400, y: 16)])

  await model.mutate(
    ["action": .string("merge_frames"), "keepFrameId": .string("frame-keep"), "dropFrameId": .string("frame-drop")],
    using: client
  )
  #expect(model.errorMessage == nil)

  await model.mutate(
    ["action": .string("acknowledge_schedule"), "from": .string("card-0"), "to": .string("card-1"), "current": .string("2026-12-26")],
    using: client
  )
  #expect(model.errorMessage == nil)

  await model.mutate(
    ["action": .string("detach"), "card": .string("card-1"), "frameId": .string("frame-keep")],
    using: client
  )
  #expect(model.errorMessage == nil)

  let posts = Plan9MockCoreProtocol.calls(port: port).filter { $0.method == "POST" && $0.path == "/api/canvas/actions" }
  #expect(posts.count == 3)
  #expect(posts[0].bodyJSON?["keepFrameId"] as? String == "frame-keep")
  #expect(posts[0].bodyJSON?["dropFrameId"] as? String == "frame-drop")
  #expect(posts[1].bodyJSON?["from"] as? String == "card-0")
  #expect(posts[1].bodyJSON?["to"] as? String == "card-1")
  #expect(posts[1].bodyJSON?["card"] == nil)
  #expect(posts[2].bodyJSON?["card"] as? String == "card-1")
  #expect(posts[2].bodyJSON?["frameId"] as? String == "frame-keep")
}

// MARK: (d) NativeOutboundModeController liveWrites & keepAwake preservation when launchd isn't installed

@MainActor
@Test func nativeOutboundModeControllerHonorsLiveWritesFalseAndPreservesLocalKeepAwakeWithoutLaunchd() async throws {
  let port = 29703
  let liveKey = NativeOutboundModeController.liveWritesDefaultsKey
  let awakeKey = NativeOutboundModeController.keepAwakeDefaultsKey
  let savedLive = UserDefaults.standard.object(forKey: liveKey)
  let savedAwake = UserDefaults.standard.object(forKey: awakeKey)
  defer {
    if let savedLive { UserDefaults.standard.set(savedLive, forKey: liveKey) }
    else { UserDefaults.standard.removeObject(forKey: liveKey) }
    if let savedAwake { UserDefaults.standard.set(savedAwake, forKey: awakeKey) }
    else { UserDefaults.standard.removeObject(forKey: awakeKey) }
  }

  UserDefaults.standard.set(true, forKey: liveKey)
  UserDefaults.standard.set(true, forKey: awakeKey)

  Plan9MockCoreProtocol.install(port: port) { method, path, _, _ in
    switch (method, path) {
    case ("GET", "/api/outbound/mode"):
      return (200, ["mode": "observe", "liveWrites": false, "maxConsecutiveAutoSends": 5, "maxConsecutiveFailures": 3])
    case ("GET", "/api/outbound/settings"):
      return (200, ["allowRiskAutoSend": false])
    case ("GET", "/api/outbound/breaker"):
      return (200, ["breaker": ["consecutiveAutoSends": 1, "consecutiveFailures": 0]])
    case ("GET", "/api/sources/daemon"):
      // Launchd plist not installed -> Core reports installed: false, keepAwake: false
      return (200, ["installed": false, "loaded": false, "keepAwake": false])
    case ("POST", "/api/outbound/mode"):
      return (500, ["error": "mode switch rejected"])
    default:
      return (404, ["error": "unexpected \(method) \(path)"])
    }
  }

  let client = try makePlan9Client(port: port)
  let controller = NativeOutboundModeController()
  defer { controller.releaseKeepAwakeAssertion() }

  await controller.refresh(using: client)
  #expect(controller.live == false)
  #expect(controller.keepAwake == true)
  #expect(UserDefaults.standard.bool(forKey: awakeKey) == true)
  // Foreign Core probe must NOT overwrite local startup preference in UserDefaults
  #expect(UserDefaults.standard.bool(forKey: liveKey) == true)

  let callsAfterRefresh = Plan9MockCoreProtocol.calls(port: port)
  #expect(!callsAfterRefresh.contains { $0.path == "/api/daemon/status" })

  // Failed POST /api/outbound/mode rolls back cleanly and never writes fake policy dials
  await controller.setLiveMode(true, using: client)
  #expect(controller.live == false)
  #expect(controller.errorMessage != nil)
  #expect(!Plan9MockCoreProtocol.calls(port: port).contains { $0.path == "/api/policy/dials" && $0.method == "PUT" })
}

// MARK: (e) V2 registry entry unwrapping, export bundle contract, multi-tab surface, and Person Page compiledTruth

@MainActor
@Test func v2RegistryUnwrappingExportBundleAndPersonPagePathSegmentsMatchLiveCore() async throws {
  let port = 29704
  let shaInstalled = String(repeating: "b", count: 64)
  let shaRegistry = String(repeating: "c", count: 64)
  let pubKeyId = String(repeating: "d", count: 64)

  let v2JSON: JSONValue = try CoreJSON.decode(JSONValue.self, from: Data("""
  {
    "items": [{
      "id": "local-portfolio",
      "name": "Local Portfolio",
      "version": "1.2.0",
      "author": "Owner",
      "description": "Portfolio tracker",
      "snapshotSha256": "\(shaInstalled)",
      "revision": 7,
      "enabled": true,
      "processState": "running",
      "approvedPermissions": {
        "egressDomains": ["api.market.example"],
        "sourceIdsReadOnly": ["src.quotes"],
        "notifications": true,
        "agent": { "enabled": true, "maxTokensPerHour": 12000, "maxCostUsdPerDay": 1.5 }
      }
    }]
  }
  """.utf8))

  let regJSON: JSONValue = try CoreJSON.decode(JSONValue.self, from: Data("""
  {
    "items": [{
      "sourceId": "official",
      "registryId": "supamec-official",
      "registryName": "SupaMec Verified Registry",
      "verified": true,
      "publisherKeyId": "\(pubKeyId)",
      "entry": {
        "kind": "app",
        "id": "stock-desk",
        "name": "Stock Desk",
        "version": "2.0.1",
        "author": "SupaMec Labs",
        "description": "Zero-npm market desk",
        "category": "finance",
        "tags": ["stocks"],
        "tabsCount": 2,
        "permissionsSummary": ["egress:quotes.example.com"],
        "monetaryRisk": "live_ask_every_time",
        "snapshotSha256": "\(shaRegistry)",
        "packageUrl": "https://packages.supamec.example/stock-desk-2.0.1.supamecpkg"
      }
    }]
  }
  """.utf8))

  let items = NativeUnifiedStoreHeaderAndRegistryView.parseRegistryItems(v2: v2JSON, registry: regJSON)
  #expect(items.count == 2)
  let installed = try #require(items.first { $0.id == "local-portfolio" })
  #expect(installed.digest == shaInstalled)
  #expect(installed.permissions.contains("notifications:allow"))
  #expect(installed.agentQuotaLine?.contains("maxTokensPerHour=12000") == true)
  #expect(installed.agentQuotaLine?.contains("maxCostUsdPerDay=$1.50") == true)

  let regItem = try #require(items.first { $0.id == "stock-desk" })
  #expect(regItem.registryId == "supamec-official")
  #expect(regItem.publisherKeyId == pubKeyId)
  #expect(regItem.kind == "app")
  #expect(regItem.digest == shaRegistry)
  #expect(regItem.packageUrl == "https://packages.supamec.example/stock-desk-2.0.1.supamecpkg")

  // Export contract `{ outputPath, audit, bundle }`
  let exportJSON: JSONValue = try CoreJSON.decode(JSONValue.self, from: Data("""
  {
    "protocol": "supamec.pkg.v2",
    "id": "local-portfolio",
    "version": "1.2.0",
    "outputPath": "/tmp/exports/local-portfolio-1.2.0.supamecpkg",
    "audit": {
      "passed": true,
      "embeddedSecretFindings": [],
      "undeclaredEgressFindings": [],
      "undeclaredPermissionFindings": []
    },
    "bundle": {
      "protocol": "supamec.pkg.v2",
      "id": "local-portfolio",
      "version": "1.2.0",
      "snapshotSha256": "\(shaInstalled)"
    }
  }
  """.utf8))
  let exported = try NativeUnifiedStoreHeaderAndRegistryView.parseExportResult(exportJSON)
  #expect(exported.findings.isEmpty)
  #expect(exported.outputPath == "/tmp/exports/local-portfolio-1.2.0.supamecpkg")
  let bundleBytes = try #require(exported.bundleData)
  let decodedBundle = try CoreJSON.decode(JSONValue.self, from: bundleBytes)
  #expect(decodedBundle["snapshotSha256"]?.stringValue == shaInstalled)

  // Multi-tab V2 surface resource matching (`ui://stock-desk/positions` under `ui://stock-desk`)
  let surfaceData = Data("""
  {
    "protocol": "supamec.app.v2",
    "appId": "stock-desk",
    "tabId": "positions",
    "resource": "ui://stock-desk/positions",
    "html": "<!doctype html><html><body>Positions</body></html>",
    "digest": "\(shaRegistry)",
    "revision": 3,
    "tabs": [{"id":"overview","title":"Overview","default":true},{"id":"positions","title":"Positions"}],
    "actions": [{"id":"place_order","title":"Place Order","kind":"financial_order","defaultAutonomy":"ask","monetary":{"risk":"money","involvesMoney":true,"tradingMode":"live_ask_every_time","currency":"USD","maxAmountPerAction":500,"maxDailyAmount":2000}}]
  }
  """.utf8)
  let parsedSurface = try NativeSurfacePayload.parse(
    from: surfaceData, expectedSurface: "ui://stock-desk", expectedAppId: "stock-desk", forceV2: false
  )
  #expect(parsedSurface.isV2 == true)
  #expect(parsedSurface.tabId == "positions")
  #expect(parsedSurface.actions.first?.involvesMoney == true)
  #expect(parsedSurface.actions.first?.maxAmountPerAction == 500)

  // Builtin surfaces fallback message status derivation
  let resolvedItem = NativeBuiltinSurfacesView.deriveLaneAndCleanTitle(from: "[resolved] Ship Plan 9\nAll checks green")
  #expect(resolvedItem.lane == .resolved && resolvedItem.title == "Ship Plan 9")
  let progressItem = NativeBuiltinSurfacesView.deriveLaneAndCleanTitle(from: "[in_progress] Audit connectors")
  #expect(progressItem.lane == .progress && progressItem.title == "Audit connectors")

  // Person Page separate path segments & `page.compiledTruth` extraction
  Plan9MockCoreProtocol.install(port: port) { method, path, _, _ in
    if method == "GET" && path == "/api/memory/pages/work/people/alex-rivera" {
      return (200, [
        "page": [
          "slug": "people/alex-rivera",
          "title": "Alex Rivera",
          "compiledTruth": "Staff Infrastructure Lead · prefers concise async updates.",
          "trustTag": "agent_dreamed",
        ],
      ])
    }
    return (404, ["error": "not found"])
  }
  let client = try makePlan9Client(port: port)
  let pageRes = try await client.send(NativePersonPageSheet.personPageRequest(for: "Alex Rivera"))
  let pageCall = try #require(Plan9MockCoreProtocol.calls(port: port).first)
  #expect(pageCall.rawPercentEncodedPath == "/api/memory/pages/work/people/alex-rivera")
  #expect(!pageCall.rawPercentEncodedPath.contains("%2F"))
  #expect(NativePersonPageSheet.extractCompiledTruth(from: pageRes) == "Staff Infrastructure Lead · prefers concise async updates.")
}

// MARK: (f) Round-3 P1 Regressions: BundledCore immediate-exit non-deadlock + port reuse, WKWebView CSP data: + 4 MiB cap, person slug punctuation, and shadow-promote calibrationId

@Test func bundledCoreImmediateExitWatchdogNeverDeadlocksAndReusesBoundPort() async throws {
  // 1) Watchdog exponential backoff must not reset on failed spawns after a prior healthy run
  var watchdog = CoreCrashWatchdog()
  let t0 = Date(timeIntervalSince1970: 1_000_000)
  watchdog.recordStart(at: t0)
  #expect(watchdog.nextRestartDelay(exitedAt: t0.addingTimeInterval(45)) == 1)
  // Failed spawn at t0+46 does NOT call recordStart(); next delay must back off to 2s (never reset to 1s)
  #expect(watchdog.nextRestartDelay(exitedAt: t0.addingTimeInterval(46)) == 2)
  #expect(watchdog.nextRestartDelay(exitedAt: t0.addingTimeInterval(48)) == 4)

  // 2) Live process test: immediate exit right after listening must never deadlock stateLock, and restart() reuses lastPort
  let tempRoot = FileManager.default.temporaryDirectory
    .appendingPathComponent("plan9-r3-core-\(UUID().uuidString)", isDirectory: true)
  let stateDir = tempRoot.appendingPathComponent("state", isDirectory: true)
  let binDir = tempRoot.appendingPathComponent("bin", isDirectory: true)
  let appDir = tempRoot.appendingPathComponent("app", isDirectory: true)
  try FileManager.default.createDirectory(at: stateDir, withIntermediateDirectories: true)
  try FileManager.default.createDirectory(at: binDir, withIntermediateDirectories: true)
  try FileManager.default.createDirectory(at: appDir, withIntermediateDirectories: true)
  defer { try? FileManager.default.removeItem(at: tempRoot) }

  let entryURL = appDir.appendingPathComponent("main.ts")
  try "// synthetic core entry\n".write(to: entryURL, atomically: true, encoding: .utf8)
  let argsLog = stateDir.appendingPathComponent("args.log")
  let tokenFile = stateDir.appendingPathComponent("api-token")
  let fakeNodeURL = binDir.appendingPathComponent("node")

  let script = """
  #!/bin/sh
  ARGSFILE="\(argsLog.path)"
  TOKFILE="\(tokenFile.path)"
  echo "$*" >> "$ARGSFILE"
  COUNT=$(wc -l < "$ARGSFILE" | tr -d ' ')
  printf 'tok-r3-%s\\n' "$COUNT" > "$TOKFILE"
  if [ "$COUNT" = "1" ]; then
    printf '{"status":"listening","url":"http://127.0.0.1:18988"}\\n'
    exit 1
  elif [ "$COUNT" = "2" ]; then
    printf '{"status":"listening","url":"http://127.0.0.1:18988"}\\n'
    exit 1
  else
    printf '{"status":"listening","url":"http://127.0.0.1:18988"}\\n'
    trap 'exit 0' TERM INT
    sleep 30 &
    wait $!
    exit 0
  fi
  """
  try script.write(to: fakeNodeURL, atomically: true, encoding: .utf8)
  try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: fakeNodeURL.path)

  let layout = BundledCore.Layout(node: fakeNodeURL, entry: entryURL, root: appDir)
  let core = try BundledCore.start(layout: layout, stateDir: stateDir, live: false, timeout: 10)
  defer { core.stop(grace: 2) }

  let restartedBox = NSLock()
  var observedLaunch: BundledCore.Launch?
  core.onRestarted = { launch in
    restartedBox.withLock { observedLaunch = launch }
  }

  // Wait for immediate-exit watchdog recovery through spawns #2 and #3 without deadlocking stateLock
  var lines: [String] = []
  for _ in 0..<80 {
    if let text = try? String(contentsOf: argsLog, encoding: .utf8) {
      lines = text.split(whereSeparator: \.isNewline).map(String.init)
      if lines.count >= 3 { break }
    }
    try await Task.sleep(nanoseconds: 100_000_000)
  }
  #expect(lines.count >= 3)
  #expect(lines[1].contains("--port 18988"))

  // Explicit restart(live: true) reuses bound port 18988 and delivers Launch callback
  let launch = try core.restart(live: true, grace: 2, timeout: 10)
  #expect(launch.url.port == 18988)
  #expect(launch.liveMode == true)
  #expect(restartedBox.withLock { observedLaunch } == launch)

  let allArgs = try String(contentsOf: argsLog, encoding: .utf8).split(whereSeparator: \.isNewline).map(String.init)
  #expect(allArgs.last?.contains("--port 18988") == true)
  #expect(allArgs.last?.contains("--live") == true)
}

@MainActor
@Test func wkWebViewSandboxAllowsDataScriptSrcRaisesCapTo4MiBAndNormalizesSlugsAndCalibrations() throws {
  let digest = String(repeating: "e", count: 64)
  // 1) 2.5 MiB rendered HTML succeeds under 4 MiB cap; > 4 MiB is rejected
  let mediumHtml = "<!doctype html><html><body>" + String(repeating: "A", count: 2_500_000) + "</body></html>"
  let payloadData = try JSONSerialization.data(withJSONObject: [
    "protocol": "supamec.app.v2",
    "appId": "stock-desk",
    "resource": "ui://stock-desk",
    "html": mediumHtml,
    "digest": digest,
    "revision": 2,
    "actions": [],
  ])
  let parsed = try NativeSurfacePayload.parse(
    from: payloadData, expectedSurface: "ui://stock-desk", expectedAppId: "stock-desk", forceV2: true
  )
  #expect(parsed.html.utf8.count > 2 * 1024 * 1024)

  let oversizedHtml = String(repeating: "B", count: 4 * 1024 * 1024 + 16)
  let oversizedData = try JSONSerialization.data(withJSONObject: [
    "protocol": "supamec.app.v2",
    "appId": "stock-desk",
    "resource": "ui://stock-desk",
    "html": oversizedHtml,
    "digest": digest,
    "actions": [],
  ])
  #expect(throws: CoreError.badResponse) {
    _ = try NativeSurfacePayload.parse(
      from: oversizedData, expectedSurface: "ui://stock-desk", expectedAppId: "stock-desk", forceV2: true
    )
  }

  // 2) Parent WKWebView container CSP permits `data:` in `script-src` for Core base64 ESM import maps
  let appSession = try CoreJSON.decode(SessionRecord.self, from: Data("""
  {
    "id": "v2app:stock-desk", "owner": "fixture", "scenario": "stock-desk", "kind": "app", "title": "Stock Desk",
    "surface": "ui://stock-desk", "attention": "quiet", "attentionCount": 0, "muted": false, "pinned": false,
    "updatedAt": 1, "avatar": {"kind": "monogram", "text": "S", "color": "#264673"}, "packId": "stock-desk"
  }
  """.utf8))
  let sandbox = NativeSandbox(
    surface: parsed, session: appSession, activeTabId: nil, dark: false, dataPushEvent: nil,
    ready: {}, failed: {}, onSelectTab: { _ in }, onRequestEdit: { _ in },
    onRpc: { _, _ in .null }, submit: { _ in [:] }
  )
  let containerHTML = try sandbox.container()
  #expect(containerHTML.contains("script-src 'unsafe-inline' data:;"))
  #expect(containerHTML.contains("connect-src 'none'"))

  // 3) Action history `executing` state + SSE per-connection dedupe & strict data filter
  let executingJSON = try CoreJSON.decode(JSONValue.self, from: Data("""
  {"actionLogId":"act_1","actionId":"trade","outcome":"executing","result":{"redLines":["money_or_financial_order"]}}
  """.utf8))
  let execRow = try #require(NativeSurfaceActionRow.parseV2(executingJSON))
  #expect(execRow.state == .executing)
  #expect(execRow.redLines == ["money_or_financial_order"])

  var conn1Seen = Set<String>()
  #expect(NativePackageSurface.classifySseFrame(eventName: "ready", eventId: nil, data: #"{"revision":5,"snapshotSha256":"abc"}"#, seenIds: &conn1Seen) == .reconcileReady(digest: "abc", revisionTag: "5"))
  #expect(NativePackageSurface.classifySseFrame(eventName: "process_state", eventId: "1", data: #"{"state":"running"}"#, seenIds: &conn1Seen) == .ignore)
  #expect(NativePackageSurface.classifySseFrame(eventName: "process_state", eventId: nil, data: #"{"state":"disabled_repeated_crash"}"#, seenIds: &conn1Seen) == .stopped)
  #expect(NativePackageSurface.classifySseFrame(eventName: "integrity_mismatch", eventId: nil, data: #"{"appId":"stock-desk"}"#, seenIds: &conn1Seen) == .stopped)
  #expect(NativePackageSurface.classifySseFrame(eventName: "data", eventId: "2", data: #"{"quote":101}"#, seenIds: &conn1Seen) == .guestData(#"{"quote":101}"#))
  #expect(NativePackageSurface.classifySseFrame(eventName: "data", eventId: "2", data: #"{"quote":101}"#, seenIds: &conn1Seen) == .ignore)
  var conn2Seen = Set<String>() // Reconnect resets event.id dedupe set
  #expect(NativePackageSurface.classifySseFrame(eventName: "data", eventId: "1", data: #"{"quote":102}"#, seenIds: &conn2Seen) == .guestData(#"{"quote":102}"#))

  // 4) Person slug punctuation normalization (`Jane.Doe` -> `jane-doe`, canonical `people/...` preferred)
  #expect(NativePersonPageSheet.personSlug(for: "Jane.Doe") == "jane-doe")
  #expect(NativePersonPageSheet.personSlug(for: "Dr. O'Connor / Platform!") == "dr-o-connor-platform")
  #expect(NativePersonPageSheet.personSlug(for: "Jane.Doe", preferredSlug: "people/jane_canonical") == "jane_canonical")

  // 5) Shadow-promote authoritative `calibrationId` extraction from session results without fabricating 5 / 90%
  let sessionDetailOnly = try CoreJSON.decode(JSONValue.self, from: Data("""
  {
    "results": [{
      "kind": "suggestion",
      "id": "shadow-promote/cal_live_77",
      "routineId": "shadow-calibration",
      "title": "建议调高主动程度至 auto_draft",
      "text": "最近 8 条影子草稿匹配率达 100%"
    }]
  }
  """.utf8))
  let resolvedNoWeekly = try #require(NativeShadowCalibrationBannerView.resolveCalibration(
    sessionId: "sess-1", fallbackLevel: "ask", sessionDetail: sessionDetailOnly, weeklyReport: nil
  ))
  #expect(resolvedNoWeekly.calibrationId == "cal_live_77")
  #expect(resolvedNoWeekly.recommendedLevel == "auto_draft")
  #expect(resolvedNoWeekly.comparedSampleCount == nil)
  #expect(resolvedNoWeekly.shadowMatchRatePercent == nil)

  let weeklyEvidence = try CoreJSON.decode(JSONValue.self, from: Data("""
  {"calibrations":[{"sessionId":"sess-1","kind":"suggest_one_click_upgrade","recommendedLevel":"auto_draft","comparedSampleCount":8,"shadowMatchRate":0.95}]}
  """.utf8))
  let resolvedEnriched = try #require(NativeShadowCalibrationBannerView.resolveCalibration(
    sessionId: "sess-1", fallbackLevel: "ask", sessionDetail: sessionDetailOnly, weeklyReport: weeklyEvidence
  ))
  #expect(resolvedEnriched.calibrationId == "cal_live_77")
  #expect(resolvedEnriched.comparedSampleCount == 8)
  #expect(resolvedEnriched.shadowMatchRatePercent == 95)

  // 6) Untouched sub-second/fractional timeoutMs (1500 ms) preserved, malformed budget rejected, and registry updates kept visible
  let specJSON = try CoreJSON.decode(AgentSpec.self, from: Data("""
  {
    "specId":"eng","owner":"fixture","name":"Engineer","role":"Engineer","runtimeId":"internal","model":"",
    "sandboxTier":"seatbelt_ro","maxSensitivity":"normal","systemPrompt":"Help","tools":[],
    "budget":{"maxTurns":10,"timeoutMs":1500},"createdAt":1,"updatedAt":1
  }
  """.utf8))
  var draft = NativeSetupDraft(specJSON)
  #expect(draft.timeoutSecondsText == "1.5")
  draft.maxTurnsText = "20"
  #expect(draft.validation(creating: false) == nil)
  #expect(draft.budgetPayload?["timeoutMs"] == .number(1500))
  draft.maxTurnsText = "not-a-number"
  #expect(draft.validation(creating: false) != nil)

  let v2Installed = try CoreJSON.decode(JSONValue.self, from: Data("""
  {"items":[{"id":"stock-desk","name":"Stock Desk","version":"1.2.0","snapshotSha256":"\(digest)","enabled":true,"pendingPermissionRequests":1}]}
  """.utf8))
  let regNewer = try CoreJSON.decode(JSONValue.self, from: Data("""
  {"items":[{"registryId":"official","entry":{"kind":"app","id":"stock-desk","name":"Stock Desk","version":"2.0.0","snapshotSha256":"\(digest)"}}]}
  """.utf8))
  let mergedItems = NativeUnifiedStoreHeaderAndRegistryView.parseRegistryItems(v2: v2Installed, registry: regNewer)
  #expect(mergedItems.count == 2)
  #expect(mergedItems.first(where: { $0.installed })?.pendingPermissionRequests == 1)
  #expect(mergedItems.first(where: { !$0.installed })?.isUpdate == true)
}
