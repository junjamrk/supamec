import Foundation
import SupaMecAPI
import SwiftUI

enum NativeAppSseDisposition: Equatable {
  case ignore
  case reconcileReady(digest: String, revisionTag: String)
  case hotReload(revisionKey: String)
  case permissionApprovalRequired
  case stopped
  case guestData(String)
}

@MainActor
extension NativePackageSurface {
  // MARK: Queued Host Confirmation Prompts

  func presentPrompt(_ prompt: NativeHostConfirmationPrompt) {
    promptAckChecked = false
    presentingPrompt = prompt
    isPromptSheetDismissing = false
    activePrompt = prompt
  }

  func drainAllPrompts() {
    presentingPrompt?.resolve(false)
    presentingPrompt = nil
    activePrompt?.resolve(false)
    activePrompt = nil
    isPromptSheetDismissing = false
    let remaining = promptQueue
    promptQueue.removeAll()
    for p in remaining { p.resolve(false) }
  }

  func handlePromptSheetDismissed() {
    presentingPrompt?.resolve(false)
    presentingPrompt = nil
    isPromptSheetDismissing = false
    while !promptQueue.isEmpty {
      let next = promptQueue.removeFirst()
      if active && next.surfaceRevision == revision {
        presentPrompt(next)
        return
      }
      next.resolve(false)
    }
  }

  func requestHostConfirmation(
    expectedRevision: UUID,
    title: String,
    badge: String?,
    summary: String,
    jsonPreview: String,
    confirmLabel: String,
    requiresAck: Bool,
    money: NativeMoneyChoice? = nil
  ) async -> Bool {
    guard active, revision == expectedRevision else { return false }
    return await withCheckedContinuation { continuation in
      let prompt = NativeHostConfirmationPrompt(
        surfaceRevision: expectedRevision,
        title: title,
        badgeText: badge,
        summary: summary,
        jsonPreview: jsonPreview,
        confirmLabel: confirmLabel,
        requiresAck: requiresAck,
        money: money,
        continuation: continuation
      )
      guard active, revision == expectedRevision else {
        prompt.resolve(false)
        return
      }
      if activePrompt == nil && !isPromptSheetDismissing && presentingPrompt == nil {
        presentPrompt(prompt)
      } else {
        promptQueue.append(prompt)
      }
    }
  }

  // MARK: SSE Classification, Reconnect Dedupe & Permission Growth

  nonisolated static func classifySseFrame(
    eventName: String?,
    eventId: String?,
    data: String,
    seenIds: inout Set<String>
  ) -> NativeAppSseDisposition {
    if let eid = eventId, !eid.isEmpty, !seenIds.insert(eid).inserted {
      return .ignore
    }
    let parsed = data.isEmpty ? nil : (try? CoreJSON.decode(JSONValue.self, from: Data(data.utf8)))
    let frameType = (eventName?.isEmpty == false ? eventName : nil)
      ?? parsed?["type"]?.stringValue
      ?? "message"

    switch frameType {
    case "ready":
      let payload = parsed?["data"] ?? parsed
      let digest = payload?["snapshotSha256"]?.stringValue ?? ""
      let rev: String = {
        if let s = payload?["revision"]?.stringValue { return s }
        if case .number(let n) = payload?["revision"] { return String(Int(n)) }
        return ""
      }()
      return .reconcileReady(digest: digest, revisionTag: rev)
    case "hot_reload":
      let payload = parsed?["data"] ?? parsed
      let sha = payload?["snapshotSha256"]?.stringValue ?? ""
      let rev: String = {
        if let s = payload?["revision"]?.stringValue { return s }
        if case .number(let n) = payload?["revision"], n.isFinite { return String(Int(clamping: Int64(n))) }
        return ""
      }()
      let payloadKey = (!sha.isEmpty || !rev.isEmpty) ? "\(sha):\(rev)" : (eventId ?? data)
      return .hotReload(revisionKey: payloadKey)
    case "permission_approval_required":
      return .permissionApprovalRequired
    case "integrity_mismatch":
      return .stopped
    case "process_state":
      return (parsed?["data"] ?? parsed)?["state"]?.stringValue == "disabled_repeated_crash" ? .stopped : .ignore
    case "data":
      return data.isEmpty ? .ignore : .guestData(data)
    default:
      return .ignore
    }
  }

  func cancelAllStreams() {
    for (_, task) in sseTasks { task.cancel() }
    sseTasks.removeAll()
  }

  func normalizedTopic(_ raw: String?) -> String {
    let trimmed = (raw ?? "*").trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? "*" : trimmed
  }

  func topicQueryItems(for topic: String) -> [URLQueryItem] {
    let key = normalizedTopic(topic)
    return key == "*" ? [] : [URLQueryItem(name: "topic", value: key)]
  }

  func ensureLiveEventStream(appId: String, topic: String) {
    let key = normalizedTopic(topic)
    if key == "*" {
      for (existingKey, task) in sseTasks where existingKey != "*" {
        task.cancel()
        sseTasks.removeValue(forKey: existingKey)
      }
    }
    if (key != "*" && sseTasks["*"] != nil) || sseTasks[key] != nil { return }
    let query = topicQueryItems(for: key)
    sseTasks[key] = Task { @MainActor in
      var attempt = 0
      while !Task.isCancelled && active {
        let endpoint = CoreRequest<JSONValue>(method: .get, path: ["api", "apps", "v2", appId, "events"], query: query)
        do {
          // Reset per-connection event.id and hot-reload dedupe on each SSE connection attempt (`seq` restarts at 1 per connection).
          var seenEventIds = Set<String>()
          lastHotReloadRev = ""
          let stream = try await context.client.rawEvents(endpoint, timeout: 300)
          attempt = 0
          for try await event in stream {
            guard !Task.isCancelled, active else { break }
            switch Self.classifySseFrame(
              eventName: event.name, eventId: event.id, data: event.data, seenIds: &seenEventIds
            ) {
            case .ignore:
              break
            case .reconcileReady(let readyDigest, let readyRev):
              if let cur = content,
                 (!readyDigest.isEmpty && readyDigest != cur.digest) ||
                 (!readyRev.isEmpty && !cur.revisionTag.isEmpty && readyRev != cur.revisionTag) {
                await load(tab: activeTabId)
              } else {
                await refreshPendingPermissionGrowth(appId: appId, expectedRevision: revision)
              }
            case .hotReload(let revKey):
              if revKey != lastHotReloadRev {
                lastHotReloadRev = revKey
                await load(tab: activeTabId)
                hotReloadedBanner = true
                Task { @MainActor in
                  try? await Task.sleep(for: .seconds(2))
                  hotReloadedBanner = false
                }
              }
            case .permissionApprovalRequired:
              await refreshPendingPermissionGrowth(appId: appId, expectedRevision: revision)
            case .stopped:
              // The refreshed session row carries the reason, and the pane shows it.
              await context.refresh()
            case .guestData(let jsonPayload):
              pushSeq += 1
              dataPushEvent = (seq: pushSeq, json: jsonPayload)
            }
          }
        } catch {
          if Task.isCancelled || !active { break }
        }
        guard !Task.isCancelled, active else { break }
        let backoffSeconds = min(8, 1 << min(attempt, 3))
        attempt += 1
        try? await Task.sleep(for: .seconds(backoffSeconds))
      }
      sseTasks.removeValue(forKey: key)
    }
  }

  func refreshPendingPermissionGrowth(appId: String, expectedRevision: UUID) async {
    guard !appId.isEmpty else { return }
    do {
      let perms = try await context.client.send(
        CoreRequest<JSONValue>(method: .get, path: ["api", "apps", "v2", appId, "permissions"])
      )
      guard active, revision == expectedRevision else { return }
      approvedPermissions = perms["approved"]
      if case .array(let reqArr) = perms["requests"] {
        pendingPermissionRequests = reqArr.filter { item in
          let st = item["status"]?.stringValue ?? "pending"
          return st == "pending"
        }
      } else {
        pendingPermissionRequests = []
      }
    } catch {
      // Keep existing pending requests banner if transient probe fails.
    }
  }

  func reviewPendingPermissionGrowth() async {
    let callerRevision = revision
    let appId = resolvedAppId
    guard active, let pending = pendingPermissionRequests.first, let grantId = pending["grantId"]?.stringValue else { return }
    let reason = pending["reason"]?.stringValue ?? ""
    let requested = pending["requested"] ?? pending["permissions"] ?? .object([:])
    let stagedDigest = pending["stagedSnapshotSha256"]?.stringValue
    let money = NativeMoneyChoice(requested: requested, approved: approvedPermissions)
    let summary = [
      "grantId: \(grantId)",
      stagedDigest.map { "digest: \($0.prefix(16))…" },
      reason.isEmpty ? nil : reason,
    ].compactMap { $0 }.joined(separator: " · ")

    let approved = await requestHostConfirmation(
      expectedRevision: callerRevision,
      title: sessionText("appsurf_perm_req_title"),
      badge: nil,
      summary: summary,
      jsonPreview: NativeSurfacePayload.prettyJSON(requested),
      confirmLabel: sessionText("appsurf_perm_approve"),
      requiresAck: false,
      money: money
    )
    guard active, revision == callerRevision else { return }
    do {
      let body: [String: JSONValue] = ["grantId": .string(grantId), "approve": .bool(approved), "permissions": requested]
      let decided = try await context.client.send(
        CoreRequest<JSONValue>(method: .post, path: ["api", "apps", "v2", appId, "permissions", "decide"], body: JSONValue.object(body)),
        serverMessages: true
      )
      if approved { try await money.save(context.client, appId: appId, approved: decided["approvedPermissions"]) }
      await refreshPendingPermissionGrowth(appId: appId, expectedRevision: callerRevision)
      if approved || decided["reloaded"] == .bool(true) {
        await load(tab: activeTabId)
      }
    } catch {
      notice = error.localizedDescription
    }
  }

  // MARK: AppBridge Host RPC (`sources.read`, `permissions.request`, `data.*`, `storage.*`, `agent.*`)

  func handleBridgeRpc(toolName: String, args: [String: JSONValue]) async throws -> JSONValue {
    let callerRevision = revision
    let appId = resolvedAppId
    let client = context.client
    let topic = normalizedTopic(args["topic"]?.stringValue ?? args["channel"]?.stringValue)

    if toolName == "data.subscribe" {
      ensureLiveEventStream(appId: appId, topic: topic)
      let latest = try await client.send(CoreRequest<JSONValue>(
        method: .get, path: ["api", "apps", "v2", appId, "data"], query: topicQueryItems(for: topic)
      ))
      let dataVal = latest["data"] ?? latest["payload"] ?? .null
      var out: [String: JSONValue] = [
        "subscribed": .bool(true), "topic": .string(topic), "channel": .string(topic), "data": dataVal,
      ]
      if dataVal != .null { out["latest"] = dataVal }
      return .object(out)
    }
    if toolName == "data.unsubscribe" {
      if topic != "*" { sseTasks[topic]?.cancel(); sseTasks.removeValue(forKey: topic) }
      return .object(["unsubscribed": .bool(true)])
    }
    if toolName == "data.latest" {
      let latest = try await client.send(CoreRequest<JSONValue>(
        method: .get, path: ["api", "apps", "v2", appId, "data"], query: topicQueryItems(for: topic)
      ))
      let dataVal = latest["data"] ?? latest["payload"] ?? .null
      return .object(["data": dataVal, "latest": dataVal])
    }
    if toolName.hasPrefix("storage.") {
      var body: [String: JSONValue] = ["op": .string(String(toolName.dropFirst("storage.".count)))]
      if let k = args["key"]?.stringValue, !k.isEmpty { body["key"] = .string(k) }
      if let p = args["prefix"]?.stringValue { body["prefix"] = .string(p) }
      if let v = args["value"] { body["value"] = v }
      return try await client.send(CoreRequest<JSONValue>(
        method: .post, path: ["api", "apps", "v2", appId, "storage"], body: JSONValue.object(body)
      ))
    }
    if toolName == "actions.history" {
      return try await client.send(CoreRequest<JSONValue>(method: .get, path: ["api", "apps", "v2", appId, "actions"]))
    }
    if toolName == "agent.ask" || toolName == "agent.decide" {
      var body: [String: JSONValue] = ["mode": .string(toolName == "agent.ask" ? "ask" : "decide")]
      if let prompt = args["prompt"]?.stringValue, !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        body["prompt"] = .string(prompt)
      }
      if let rubric = args["rubricSpec"] ?? args["rubric"], case .object = rubric { body["rubricSpec"] = rubric }
      return try await client.send(CoreRequest<JSONValue>(
        method: .post, path: ["api", "apps", "v2", appId, "agent"], body: JSONValue.object(body)
      ), timeout: 60, serverMessages: true)
    }
    if toolName == "sources.read" {
      let sourceId = args["sourceId"]?.stringValue ?? ""
      var query = [URLQueryItem(name: "sourceId", value: sourceId)]
      if case .number(let n) = args["limit"] { query.append(URLQueryItem(name: "limit", value: String(format: "%.0f", n))) }
      do {
        return try await client.send(CoreRequest<JSONValue>(
          method: .get, path: ["api", "apps", "v2", appId, "sources", "read"], query: query
        ), serverMessages: true)
      } catch CoreError.forbidden {
        // The client's own text for 403 is about the launcher's token. Tell the page what was refused.
        throw CoreError.server(status: 403, message: "Permission denied: source '\(sourceId)' is not approved for this app", code: nil)
      }
    }
    if toolName == "permissions.get" {
      let res = try await client.send(CoreRequest<JSONValue>(method: .get, path: ["api", "apps", "v2", appId, "permissions"]))
      return res["approved"] ?? res
    }
    if toolName == "permissions.request" {
      let requested = args["requested"] ?? .object([:])
      let reason = args["reason"]?.stringValue ?? ""
      let pending = try await client.send(CoreRequest<JSONValue>(
        method: .post, path: ["api", "apps", "v2", appId, "permissions", "request"],
        body: JSONValue.object(["requested": requested, "reason": .string(reason)])
      ), serverMessages: true)
      if pending["granted"] == .bool(true) { return pending }
      var resolvedGrantId = pending["grantId"]?.stringValue
      if resolvedGrantId == nil,
         let permsState = try? await client.send(CoreRequest<JSONValue>(method: .get, path: ["api", "apps", "v2", appId, "permissions"])),
         case .array(let reqArr) = permsState["requests"] {
        resolvedGrantId = reqArr.first(where: { $0["status"]?.stringValue == "pending" })?["grantId"]?.stringValue
      }
      guard active, revision == callerRevision else {
        return .object([
          "granted": .bool(false),
          "effectivePermissions": pending["effectivePermissions"] ?? .object([:]),
        ])
      }
      guard let grantId = resolvedGrantId else { throw CoreError.badResponse }
      let money = NativeMoneyChoice(requested: requested, approved: pending["effectivePermissions"])
      let summary = ["grantId: \(grantId)", reason.isEmpty ? nil : reason].compactMap { $0 }.joined(separator: " · ")
      let approved = await requestHostConfirmation(
        expectedRevision: callerRevision,
        title: sessionText("appsurf_perm_req_title"),
        badge: nil,
        summary: summary,
        jsonPreview: NativeSurfacePayload.prettyJSON(requested),
        confirmLabel: sessionText("appsurf_perm_approve"),
        requiresAck: false,
        money: money
      )
      guard active, revision == callerRevision else {
        return .object([
          "granted": .bool(false),
          "effectivePermissions": pending["effectivePermissions"] ?? .object([:]),
        ])
      }
      let decideBody: [String: JSONValue] = ["grantId": .string(grantId), "approve": .bool(approved), "permissions": requested]
      let decided = try await client.send(CoreRequest<JSONValue>(
        method: .post, path: ["api", "apps", "v2", appId, "permissions", "decide"], body: JSONValue.object(decideBody)
      ), serverMessages: true)
      if approved { try await money.save(client, appId: appId, approved: decided["approvedPermissions"]) }
      await refreshPendingPermissionGrowth(appId: appId, expectedRevision: callerRevision)
      let effective = decided["approvedPermissions"] ?? decided["effectivePermissions"] ?? pending["effectivePermissions"] ?? .object([:])
      return .object([
        "granted": .bool(approved), "effectivePermissions": effective, "approvedPermissions": effective,
        "reloaded": decided["reloaded"] ?? .bool(false),
      ])
    }
    throw CoreError.badResponse
  }
}
