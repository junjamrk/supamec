import Foundation
import SupaMecAPI

public struct SpecSyncConfirmation: Codable, Equatable, Sendable {
  public let synced: Bool?
  public let effectiveRevision: Int?
  public let activeTriggerCount: Int?

  public init(synced: Bool? = nil, effectiveRevision: Int? = nil, activeTriggerCount: Int? = nil) {
    self.synced = synced
    self.effectiveRevision = effectiveRevision
    self.activeTriggerCount = activeTriggerCount
  }

  private enum CodingKeys: String, CodingKey {
    case synced
    case effectiveRevision
    case effective_revision
    case activeTriggerCount
    case active_trigger_count
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    self.synced = try c.decodeIfPresent(Bool.self, forKey: .synced)
    self.effectiveRevision = try c.decodeIfPresent(Int.self, forKey: .effectiveRevision)
      ?? (try c.decodeIfPresent(Int.self, forKey: .effective_revision))
    self.activeTriggerCount = try c.decodeIfPresent(Int.self, forKey: .activeTriggerCount)
      ?? (try c.decodeIfPresent(Int.self, forKey: .active_trigger_count))
  }

  public func encode(to encoder: Encoder) throws {
    var c = encoder.container(keyedBy: CodingKeys.self)
    try c.encodeIfPresent(synced, forKey: .synced)
    try c.encodeIfPresent(effectiveRevision, forKey: .effectiveRevision)
    try c.encodeIfPresent(activeTriggerCount, forKey: .activeTriggerCount)
  }
}

private struct SpecSaveResponseEnvelope: Decodable {
  let revision: Int?
  let syncConfirmation: SpecSyncConfirmation?
  let sync_confirmation: SpecSyncConfirmation?
}

extension HarnessCockpitStore {
  // MARK: - AgentSpecs CRUD & Core Sync

  public nonisolated static func decodeSpecSyncConfirmation(from data: Data) -> SpecSyncConfirmation? {
    guard !data.isEmpty,
          let envelope = try? JSONDecoder().decode(SpecSaveResponseEnvelope.self, from: data),
          let raw = envelope.syncConfirmation ?? envelope.sync_confirmation else {
      return nil
    }
    if raw.effectiveRevision == nil, let topRev = envelope.revision {
      return SpecSyncConfirmation(
        synced: raw.synced,
        effectiveRevision: topRev,
        activeTriggerCount: raw.activeTriggerCount
      )
    }
    return raw
  }

  public nonisolated static func formatSpecSyncFeedback(
    specName: String, specId: String, confirmation: SpecSyncConfirmation?,
    isUpdate: Bool = true, successPrefixOverride: String? = nil
  ) -> (ok: Bool, audit: String, toast: String?) {
    let baseToast = successPrefixOverride ?? "\(isUpdate ? "已保存" : "已创建")「\(specName)」"
    guard let confirmation else {
      return (true, "已提交保存 Agent 蓝图「\(specName)」(\(specId))", "\(baseToast)（已提交保存）")
    }
    var parts: [String] = []
    if let rev = confirmation.effectiveRevision { parts.append("rev.\(rev)") }
    if let triggers = confirmation.activeTriggerCount { parts.append("触发器 \(triggers) 个") }
    let detail = parts.isEmpty ? "" : "（\(parts.joined(separator: " · "))）"
    if confirmation.synced == false {
      return (
        false,
        "告警：Agent 蓝图「\(specName)」(\(specId)) Core 同步未确认生效\(detail)",
        "同步告警：「\(specName)」未获 Core 生效确认\(detail)"
      )
    }
    guard confirmation.synced == true else {
      let submitSuffix = parts.isEmpty ? "（已提交保存）" : "（已提交保存 · \(parts.joined(separator: " · "))）"
      return (true, "已提交保存 Agent 蓝图「\(specName)」(\(specId))\(detail)", "\(baseToast)\(submitSuffix)")
    }
    let syncSuffix = parts.isEmpty ? "（Core 已同步）" : "（Core 已同步 · \(parts.joined(separator: " · "))）"
    return (
      true,
      "已同步 Agent 蓝图「\(specName)」(\(specId)) 至 Core\(detail)",
      "\(baseToast)\(syncSuffix)"
    )
  }

  public func promoteSpec(_ specId: String) {
    guard let idx = specs.firstIndex(where: { $0.id == specId }) else { return }
    specs[idx].kind = .configured
    specs[idx].enforcement = .approval
    specs[idx].sandbox = .workspaceWrite
    specs[idx].sandboxTier = SuperAgentSpec.sandboxTier(for: specs[idx].defaultRuntimeId, sandbox: .workspaceWrite)
    specs[idx].workspacePermission = "rw"
    let updated = specs[idx]
    onAudit?("将 AgentSpec \(specId) 升级为长期代理")
    if transport.isCoreAPIConfigured {
      onToast?("正在同步「\(updated.name)」...")
      _ = enqueueSpecSync(updated, isUpdate: true, successPrefixOverride: "已将「\(updated.name)」升级为长期代理")
    } else {
      onToast?("已将「\(updated.name)」升级为长期代理")
    }
  }

  @discardableResult
  public func createSpec(_ spec: SuperAgentSpec) -> Bool {
    guard let clean = validatedSpec(spec), !specs.contains(where: { $0.id == clean.id }) else {
      return false
    }
    specs.insert(clean, at: 0)
    onAudit?("创建 Agent 蓝图：\(clean.name)（\(clean.id)）")
    if transport.isCoreAPIConfigured {
      onToast?("正在同步「\(clean.name)」...")
      _ = enqueueSpecSync(clean, isUpdate: false)
    } else {
      onToast?("已创建「\(clean.name)」")
    }
    return true
  }

  @discardableResult
  public func saveSpec(_ spec: SuperAgentSpec) -> Bool {
    guard let clean = validatedSpec(spec) else {
      return false
    }
    let isUpdate: Bool
    if let idx = specs.firstIndex(where: { $0.id == clean.id }) {
      specs[idx] = clean
      isUpdate = true
    } else {
      specs.insert(clean, at: 0)
      isUpdate = false
    }
    onAudit?("更新 Agent 蓝图：\(clean.name)（\(clean.id)）")
    if transport.isCoreAPIConfigured {
      onToast?("正在同步「\(clean.name)」...")
      _ = enqueueSpecSync(clean, isUpdate: isUpdate)
    } else {
      onToast?(isUpdate ? "已保存「\(clean.name)」" : "已创建「\(clean.name)」")
    }
    return true
  }

  @discardableResult
  public func enqueueSpecSync(
    _ spec: SuperAgentSpec, runtimeIdOverride: String? = nil, isUpdate: Bool = false, successPrefixOverride: String? = nil
  ) -> Task<Bool, Never> {
    let previousTask = specSyncTailTasks[spec.id]?.task
    nextSpecSyncSeq += 1
    let mySeq = nextSpecSyncSeq
    let task = Task<Bool, Never> { @MainActor [weak self] in
      if let previousTask { _ = await previousTask.value }
      guard let self else { return false }
      let ok = await self.syncSpecToCore(spec, runtimeIdOverride: runtimeIdOverride, isUpdate: isUpdate, successPrefixOverride: successPrefixOverride)
      if self.specSyncTailTasks[spec.id]?.seq == mySeq {
        self.specSyncTailTasks.removeValue(forKey: spec.id)
      }
      return ok
    }
    specSyncTailTasks[spec.id] = (seq: mySeq, task: task)
    return task
  }

  public func fetchSpecsFromCore() async {
    guard transport.isCoreAPIConfigured else { return }
    do {
      let data = try await transport.performCoreRequest(method: "GET", segments: ["api", "harness", "specs"])
      guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
            let arr = obj["specs"] as? [[String: Any]] else { return }
      var decoded: [SuperAgentSpec] = []
      let jsonDecoder = JSONDecoder()
      for item in arr {
        guard let itemData = try? JSONSerialization.data(withJSONObject: item),
              var spec = try? jsonDecoder.decode(SuperAgentSpec.self, from: itemData),
              !spec.id.isEmpty else { continue }
        if spec.summary.isEmpty {
          spec.summary = spec.description ?? (spec.systemPrompt.isEmpty ? "\(spec.name) · \(spec.role)" : String(spec.systemPrompt.prefix(140)))
        }
        spec.enforcement = spec.sandbox == .readOnly ? .hard : .approval
        decoded.append(spec)
      }
      specs = decoded
    } catch {
      onAudit?("拉取 Agent 蓝图失败：\(error.localizedDescription)")
    }
  }

  @discardableResult
  public func syncSpecToCore(
    _ spec: SuperAgentSpec, runtimeIdOverride: String? = nil, isUpdate: Bool = false, successPrefixOverride: String? = nil
  ) async -> Bool {
    guard transport.isCoreAPIConfigured else { return false }
    let resolvedRuntime = [runtimeIdOverride, spec.defaultRuntimeId, "local:claude"]
      .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
      .first { !$0.isEmpty } ?? "local:claude"
    let resolvedTier = (spec.sandboxTier?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
      ? spec.sandboxTier!.trimmingCharacters(in: .whitespacesAndNewlines)
      : SuperAgentSpec.sandboxTier(for: resolvedRuntime, sandbox: spec.sandbox)
    let resolvedSensitivity = SuperAgentSpec.clampedMaxSensitivity(spec.maxSensitivity, forRuntime: resolvedRuntime)
    let resolvedWorkspaceMode = SuperAgentSpec.normalizedWorkspaceMode(spec.workspaceMode)
    let resolvedWorkspacePerm = SuperAgentSpec.normalizedWorkspacePermission(spec.workspacePermission, sandbox: spec.sandbox)
    let resolvedMemoryScope = spec.memoryScope.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      ? "run" : spec.memoryScope.trimmingCharacters(in: .whitespacesAndNewlines)
    let resolvedAutonomy = SuperAgentSpec.normalizedAutonomy(spec.autonomy)

    var payload: [String: Any] = [
      "spec_id": spec.id,
      "name": spec.name,
      "role": spec.role,
      "runtime_id": resolvedRuntime,
      "model": spec.model,
      "sandbox_tier": resolvedTier,
      "max_sensitivity": resolvedSensitivity,
      "system_prompt": spec.systemPrompt,
      "workspace_mode": resolvedWorkspaceMode,
      "workspace_permission": resolvedWorkspacePerm,
      "memory_scope": resolvedMemoryScope,
      "autonomy": resolvedAutonomy,
      "daily_checkins": spec.dailyCheckins,
      "enabled": spec.enabled,
      "tools": spec.tools.filter { !$0.isEmpty },
      "tools_deny": spec.toolsDeny.filter { !$0.isEmpty },
      "skills": spec.skills.filter { !$0.isEmpty },
      "mcp_servers": spec.mcpServers.map(\.anyValue),
      "triggers": spec.triggers.map(\.anyValue),
    ]
    if let avatar = spec.avatar?.trimmingCharacters(in: .whitespacesAndNewlines), !avatar.isEmpty { payload["avatar"] = avatar }
    if let desc = spec.description?.trimmingCharacters(in: .whitespacesAndNewlines), !desc.isEmpty {
      payload["description"] = desc
    } else if !spec.summary.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      payload["description"] = spec.summary.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    if let effort = spec.effort { payload["effort"] = effort.rawValue }
    if let egress = spec.egress { payload["egress"] = egress.jsonDictionary }
    if let command = spec.command?.trimmingCharacters(in: .whitespacesAndNewlines), !command.isEmpty { payload["command"] = command }
    if let args = spec.args { payload["args"] = args }
    if let defaultCwd = spec.defaultCwd?.trimmingCharacters(in: .whitespacesAndNewlines), !defaultCwd.isEmpty { payload["default_cwd"] = defaultCwd }
    if let budgetDict = spec.budget?.jsonDictionary { payload["budget"] = budgetDict }

    do {
      let responseData: Data
      if isUpdate {
        do {
          responseData = try await transport.performCoreRequest(method: "PATCH", segments: ["api", "harness", "specs", spec.id], jsonBody: payload)
        } catch CoreError.missing {
          responseData = try await transport.performCoreRequest(method: "POST", segments: ["api", "harness", "specs"], jsonBody: payload)
        }
      } else {
        responseData = try await transport.performCoreRequest(method: "POST", segments: ["api", "harness", "specs"], jsonBody: payload)
      }
      let confirmation = Self.decodeSpecSyncConfirmation(from: responseData)
      await fetchSpecsFromCore()
      let feedback = Self.formatSpecSyncFeedback(
        specName: spec.name, specId: spec.id, confirmation: confirmation, isUpdate: isUpdate, successPrefixOverride: successPrefixOverride
      )
      onAudit?(feedback.audit)
      if let toast = feedback.toast {
        onToast?(toast)
      }
      return feedback.ok
    } catch {
      onAudit?("同步 Agent 蓝图 \(spec.id) 至 Core 失败：\(error.localizedDescription)")
      onToast?("同步「\(spec.name)」失败：\(error.localizedDescription)")
      return false
    }
  }

  public func exportSpecMarkdown(_ specId: String) async -> String? {
    let cleanId = specId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanId.isEmpty, transport.isCoreAPIConfigured else { return nil }
    do {
      let data = try await transport.performCoreRequest(method: "GET", segments: ["api", "harness", "specs", cleanId, "export"])
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
         let md = (obj["markdown"] as? String) ?? (obj["content"] as? String) {
        return md
      }
      return String(data: data, encoding: .utf8)
    } catch {
      onAudit?("导出 Agent 蓝图 \(cleanId) 失败：\(error.localizedDescription)")
      onToast?("导出失败：\(error.localizedDescription)")
      return nil
    }
  }

  @discardableResult
  public func importSpecMarkdown(_ markdown: String, overwrite: Bool = true) async -> SuperAgentSpec? {
    let cleanMd = markdown.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanMd.isEmpty, transport.isCoreAPIConfigured else { return nil }
    do {
      let data = try await transport.performCoreRequest(
        method: "POST",
        segments: ["api", "harness", "specs", "import"],
        jsonBody: ["markdown": cleanMd, "overwrite": overwrite]
      )
      let confirmation = Self.decodeSpecSyncConfirmation(from: data)
      await fetchSpecsFromCore()
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
         let specObj = obj["spec"],
         let specData = try? JSONSerialization.data(withJSONObject: specObj),
         let decoded = try? JSONDecoder().decode(SuperAgentSpec.self, from: specData) {
        if let confirmation {
          let feedback = Self.formatSpecSyncFeedback(specName: decoded.name, specId: decoded.id, confirmation: confirmation)
          onAudit?(feedback.audit)
          onToast?(feedback.toast ?? "已导入 Agent 蓝图「\(decoded.name)」")
        } else {
          onAudit?("已导入 Agent 蓝图「\(decoded.name)」(\(decoded.id))")
          onToast?("已导入 Agent 蓝图「\(decoded.name)」")
        }
        return decoded
      }
      onToast?("已导入 Agent 蓝图")
      return specs.first
    } catch {
      onAudit?("导入 Agent 蓝图失败：\(error.localizedDescription)")
      onToast?("导入失败：\(error.localizedDescription)")
      return nil
    }
  }

  @discardableResult
  public func deleteSpecFromCore(_ specId: String) async -> Bool {
    let cleanId = specId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanId.isEmpty else { return false }
    if transport.isCoreAPIConfigured {
      do {
        _ = try await transport.performCoreRequest(method: "DELETE", segments: ["api", "harness", "specs", cleanId])
      } catch CoreError.missing {
        // Already absent
      } catch {
        onAudit?("从 Core 删除 Agent 蓝图 \(cleanId) 失败：\(error.localizedDescription)")
        onToast?("删除蓝图失败：\(error.localizedDescription)")
        return false
      }
    }
    specs.removeAll { $0.id == cleanId }
    onAudit?("已删除 Agent 蓝图 \(cleanId)")
    onToast?("已删除 Agent 蓝图")
    return true
  }

  @discardableResult
  public func deleteSpec(_ specId: String) -> Bool {
    guard specs.contains(where: { $0.id == specId }) else { return false }
    specs.removeAll { $0.id == specId }
    if transport.isCoreAPIConfigured {
      Task { @MainActor [weak self] in
        _ = await self?.deleteSpecFromCore(specId)
      }
    }
    onAudit?("已移除 Agent 蓝图：\(specId)")
    onToast?("已删除蓝图")
    return true
  }

  private func validatedSpec(_ spec: SuperAgentSpec) -> SuperAgentSpec? {
    let cleanId = spec.id
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .replacingOccurrences(of: "/", with: "-")
      .replacingOccurrences(of: "..", with: "")
    let cleanName = spec.name.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanRole = spec.role.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanId.isEmpty, !cleanName.isEmpty, !cleanRole.isEmpty else { return nil }
    let cleanPrompt = spec.systemPrompt.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanSummary = spec.summary.trimmingCharacters(in: .whitespacesAndNewlines)
    let resolvedSummary = cleanSummary.isEmpty
      ? (cleanPrompt.isEmpty ? "\(cleanName) · \(cleanRole)" : String(cleanPrompt.prefix(140)))
      : String(cleanSummary.prefix(240))
    let resolvedPrompt = cleanPrompt.isEmpty ? resolvedSummary : cleanPrompt
    let cleanRuntime = spec.defaultRuntimeId?.trimmingCharacters(in: .whitespacesAndNewlines)
    let resolvedRuntime = (cleanRuntime?.isEmpty == false) ? cleanRuntime : nil
    let cleanModel = spec.model.trimmingCharacters(in: .whitespacesAndNewlines)
    let resolvedTier = (spec.sandboxTier?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
      ? spec.sandboxTier!.trimmingCharacters(in: .whitespacesAndNewlines)
      : SuperAgentSpec.sandboxTier(for: resolvedRuntime, sandbox: spec.sandbox)
    let clampedSens = SuperAgentSpec.clampedMaxSensitivity(spec.maxSensitivity, forRuntime: resolvedRuntime)
    return SuperAgentSpec(
      id: cleanId,
      owner: spec.owner,
      name: String(cleanName.prefix(64)),
      avatar: spec.avatar?.trimmingCharacters(in: .whitespacesAndNewlines),
      description: spec.description?.trimmingCharacters(in: .whitespacesAndNewlines) ?? resolvedSummary,
      kind: spec.kind,
      summary: resolvedSummary,
      defaultRuntimeId: resolvedRuntime,
      iconAsset: spec.iconAsset,
      enforcement: spec.enforcement,
      role: String(cleanRole.prefix(48)),
      model: String(cleanModel.prefix(80)),
      effort: spec.effort,
      egress: spec.egress,
      sandbox: spec.sandbox,
      sandboxTier: resolvedTier,
      maxSensitivity: clampedSens,
      systemPrompt: resolvedPrompt,
      command: spec.command?.trimmingCharacters(in: .whitespacesAndNewlines),
      args: spec.args?.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty },
      workspaceMode: SuperAgentSpec.normalizedWorkspaceMode(spec.workspaceMode),
      defaultCwd: spec.defaultCwd?.trimmingCharacters(in: .whitespacesAndNewlines),
      workspacePermission: SuperAgentSpec.normalizedWorkspacePermission(spec.workspacePermission, sandbox: spec.sandbox),
      memoryScope: spec.memoryScope.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "run" : spec.memoryScope.trimmingCharacters(in: .whitespacesAndNewlines),
      autonomy: SuperAgentSpec.normalizedAutonomy(spec.autonomy),
      budget: spec.budget,
      tools: spec.tools.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty },
      toolsDeny: spec.toolsDeny.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty },
      mcpServers: spec.mcpServers,
      skills: spec.skills.map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty },
      triggers: spec.triggers,
      dailyCheckins: spec.dailyCheckins,
      enabled: spec.enabled,
      contentSha256: spec.contentSha256,
      sourcePath: spec.sourcePath,
      deletedAt: spec.deletedAt,
      createdAt: spec.createdAt,
      updatedAt: spec.updatedAt
    )
  }

  public nonisolated static func parseMcpServersInput(_ raw: String, preserving existing: [JSONValue] = []) -> [JSONValue] {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return [] }
    if trimmed.hasPrefix("["),
       let data = trimmed.data(using: .utf8),
       let parsed = try? JSONDecoder().decode([JSONValue].self, from: data) {
      return parsed
    }
    let tokens = trimmed
      .components(separatedBy: CharacterSet(charactersIn: ",\n"))
      .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty }
    return tokens.map { token in
      if let match = existing.first(where: { entry in
        switch entry {
        case .string(let s): return s == token
        case .object(let obj):
          return [obj["server"], obj["name"], obj["id"]].contains {
            if case .string(let val)? = $0 { return val == token }
            return false
          }
        default: return false
        }
      }) {
        return match
      }
      return .string(token)
    }
  }

  public nonisolated static func formatMcpServersInput(_ values: [JSONValue]) -> String {
    guard !values.isEmpty else { return "" }
    let simpleNames: [String]? = values.reduce(into: []) { acc, val in
      guard acc != nil else { return }
      switch val {
      case .string(let s):
        acc?.append(s)
      case .object(let obj):
        if obj.count == 1, case .string(let s)? = obj["server"] ?? obj["name"] ?? obj["id"] {
          acc?.append(s)
        } else {
          acc = nil
        }
      default:
        acc = nil
      }
    }
    if let simpleNames { return simpleNames.joined(separator: ", ") }
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    if let data = try? encoder.encode(values), let str = String(data: data, encoding: .utf8) { return str }
    return ""
  }

  public nonisolated static func parseTriggersInput(_ raw: String, preserving existing: [JSONValue] = []) -> [JSONValue] {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else { return [] }
    if trimmed.hasPrefix("["),
       let data = trimmed.data(using: .utf8),
       let parsed = try? JSONDecoder().decode([JSONValue].self, from: data) {
      return parsed
    }
    let tokens = trimmed
      .components(separatedBy: CharacterSet(charactersIn: ",\n"))
      .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty }
    return tokens.map { token in
      if let match = existing.first(where: { entry in
        switch entry {
        case .string(let s): return s == token
        case .object(let obj):
          return [obj["event"], obj["kind"], obj["id"], obj["cron"], obj["expr"]].contains {
            if case .string(let val)? = $0 { return val == token }
            return false
          }
        default: return false
        }
      }) {
        return match
      }
      return .string(token)
    }
  }

  public nonisolated static func formatTriggersInput(_ values: [JSONValue]) -> String {
    guard !values.isEmpty else { return "" }
    let simpleNames: [String]? = values.reduce(into: []) { acc, val in
      guard acc != nil else { return }
      if case .string(let s) = val { acc?.append(s) } else { acc = nil }
    }
    if let simpleNames { return simpleNames.joined(separator: ", ") }
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    if let data = try? encoder.encode(values), let str = String(data: data, encoding: .utf8) { return str }
    return ""
  }

  // MARK: - Routines (/api/routines*)

  public func refreshRoutinesFromCore() async {
    guard transport.isCoreAPIConfigured else { return }
    do {
      let data = try await transport.performCoreRequest(method: "GET", segments: ["api", "routines"])
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
        let rawList = (obj["routines"] as? [[String: Any]]) ?? (obj["items"] as? [[String: Any]]) ?? []
        var mapped: [SuperRoutine] = []
        for item in rawList {
          if let itemData = try? JSONSerialization.data(withJSONObject: item),
             let decoded = try? JSONDecoder().decode(SuperRoutine.self, from: itemData) {
            mapped.append(decoded)
            continue
          }
          let id = (item["id"] as? String) ?? (item["routineId"] as? String) ?? (item["routine_id"] as? String) ?? ""
          let name = (item["name"] as? String) ?? (item["title"] as? String) ?? id
          guard !id.isEmpty else { continue }
          let kindRaw = ((item["kind"] as? String) ?? (item["triggerKind"] as? String) ?? (item["trigger_kind"] as? String) ?? "cron").lowercased()
          let triggerKind: RoutineTriggerKind = (kindRaw == "event" || kindRaw == "watch_diff") ? .event : .schedule
          let triggerLabel = (item["scheduleExpr"] as? String)
            ?? (item["schedule_expr"] as? String)
            ?? (item["triggerLabel"] as? String)
            ?? (item["trigger_label"] as? String)
            ?? (item["cron"] as? String)
            ?? "Core Routine"
          let runtimeId = (item["runtimeId"] as? String)
            ?? (item["runtime_id"] as? String)
            ?? (item["agentSpecId"] as? String)
            ?? (item["agent_spec_id"] as? String)
            ?? "local:claude"
          let stateStr = (item["state"] as? String)?.lowercased()
          let enabled = stateStr != nil ? (stateStr == "active") : ((item["enabled"] as? Bool) ?? true)
          let matchObj = item["match"] as? [String: Any]
          let inst = (item["instruction"] as? String) ?? (item["prompt"] as? String) ?? (matchObj?["prompt"] as? String) ?? ""
          let desc = (item["description"] as? String) ?? (item["summary"] as? String) ?? inst
          mapped.append(SuperRoutine(
            id: id,
            name: name,
            triggerKind: triggerKind,
            triggerLabel: triggerLabel,
            runtimeId: runtimeId,
            enabled: enabled,
            description: desc,
            instruction: inst,
            dryRunSample: RoutineDryRun(scanned: 0, matched: 0, examples: []),
            runs: []
          ))
        }
        routines = mapped
      }
    } catch {
      onAudit?("拉取自动化列表失败：\(error.localizedDescription)")
    }
  }

  public func toggleRoutine(_ id: String) {
    guard let idx = routines.firstIndex(where: { $0.id == id }) else { return }
    let next = !routines[idx].enabled
    routines[idx].enabled = next
    Task { @MainActor [weak self] in
      _ = await self?.toggleRoutineOnCore(id: id, enabled: next)
    }
  }

  @discardableResult
  public func toggleRoutineOnCore(id: String, enabled: Bool) async -> Bool {
    guard transport.isCoreAPIConfigured else {
      onToast?("未连接本机 Core，无法同步自动化开关")
      return false
    }
    do {
      _ = try await transport.performCoreRequest(method: "PATCH", segments: ["api", "routines", id], jsonBody: ["enabled": enabled])
      await refreshRoutinesFromCore()
      return true
    } catch {
      onAudit?("切换自动化 \(id) 失败：\(error.localizedDescription)")
      onToast?("切换自动化失败：\(error.localizedDescription)")
      return false
    }
  }

  public func runRoutineNow(_ id: String) {
    Task { @MainActor [weak self] in
      _ = await self?.runRoutineNowAsync(id)
    }
  }

  @discardableResult
  public func runRoutineNowAsync(_ id: String) async -> Bool {
    guard transport.isCoreAPIConfigured else {
      onToast?("Core 未连接，无法触发自动化试跑")
      return false
    }
    do {
      let data = try await transport.performCoreRequest(method: "POST", segments: ["api", "routines", id, "run"], jsonBody: [:])
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
         let idx = routines.firstIndex(where: { $0.id == id }) {
        let logId = (obj["runId"] as? String) ?? "rr_\(UUID().uuidString.prefix(6).lowercased())"
        let summary = (obj["summary"] as? String) ?? "已由 Core 调度执行"
        let duration = (obj["durationMs"] as? Int) ?? 0
        routines[idx].runs.insert(
          RoutineRunLog(id: logId, at: Date(), durationMs: duration, status: (obj["status"] as? String) ?? "ok", summary: summary),
          at: 0
        )
      }
      await refreshRoutinesFromCore()
      onAudit?("已触发 Core 自动化 \(id)")
      onToast?("已触发自动化执行")
      return true
    } catch {
      onAudit?("触发自动化 \(id) 失败：\(error.localizedDescription)")
      onToast?("触发自动化失败：\(error.localizedDescription)")
      return false
    }
  }

  public func createRoutine(
    name: String,
    triggerKind: RoutineTriggerKind,
    triggerLabel: String,
    runtimeId: String,
    instruction: String,
    agentSpecId: String? = nil
  ) {
    let n = name.trimmingCharacters(in: .whitespacesAndNewlines)
    let inst = instruction.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !n.isEmpty, !inst.isEmpty else { return }
    let trig = triggerLabel.trimmingCharacters(in: .whitespacesAndNewlines)
    let resolvedLabel = trig.isEmpty ? (triggerKind == .schedule ? "工作日 09:00" : "事件 · 提及我") : String(trig.prefix(40))
    Task { @MainActor [weak self] in
      _ = await self?.createRoutineAsync(
        name: String(n.prefix(48)),
        triggerKind: triggerKind,
        triggerLabel: resolvedLabel,
        runtimeId: runtimeId,
        instruction: String(inst.prefix(300)),
        agentSpecId: agentSpecId
      )
    }
  }

  @discardableResult
  public func createRoutineAsync(
    name: String,
    triggerKind: RoutineTriggerKind,
    triggerLabel: String,
    runtimeId: String,
    instruction: String,
    agentSpecId: String? = nil
  ) async -> Bool {
    guard transport.isCoreAPIConfigured else {
      onToast?("Core 未连接，无法创建自动化")
      return false
    }
    let cleanTitle = name.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanPrompt = instruction.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanSchedule = triggerLabel.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanTitle.isEmpty, !cleanPrompt.isEmpty else { return false }
    let resolvedSpecId: String? = {
      if let explicit = agentSpecId?.trimmingCharacters(in: .whitespacesAndNewlines), !explicit.isEmpty { return explicit }
      return specs.first(where: { $0.defaultRuntimeId == runtimeId })?.id
    }()
    let backendKind = triggerKind == .event ? "event" : "cron"
    let payload: [String: Any] = [
      "title": cleanTitle,
      "kind": backendKind,
      "scheduleExpr": cleanSchedule.isEmpty ? NSNull() : cleanSchedule,
      "prompt": cleanPrompt,
      "agentSpecId": resolvedSpecId ?? NSNull(),
    ]
    do {
      _ = try await transport.performCoreRequest(method: "POST", segments: ["api", "routines"], jsonBody: payload)
      await refreshRoutinesFromCore()
      onAudit?("已创建 Core 自动化「\(cleanTitle)」")
      onToast?("已创建自动化「\(cleanTitle)」")
      return true
    } catch {
      onAudit?("创建自动化失败：\(error.localizedDescription)")
      onToast?("创建自动化失败：\(error.localizedDescription)")
      return false
    }
  }

  public func deleteRoutine(_ id: String) {
    Task { @MainActor [weak self] in
      _ = await self?.deleteRoutineAsync(id)
    }
  }

  @discardableResult
  public func deleteRoutineAsync(_ id: String) async -> Bool {
    guard transport.isCoreAPIConfigured else {
      onToast?("Core 未连接，无法删除自动化")
      return false
    }
    do {
      _ = try await transport.performCoreRequest(method: "DELETE", segments: ["api", "routines", id])
      routines.removeAll { $0.id == id }
      onAudit?("已删除 Core 自动化 \(id)")
      onToast?("已删除自动化")
      return true
    } catch {
      onAudit?("删除自动化 \(id) 失败：\(error.localizedDescription)")
      onToast?("删除自动化失败：\(error.localizedDescription)")
      return false
    }
  }

  func seedDemoSpecsAndRoutines() {
    specs = [
      SuperAgentSpec(
        id: "spec_mr_rev",
        name: "MR 审阅助手",
        kind: .configured,
        summary: "在远端或隔离环境预审代码 diff 与单测覆盖。",
        defaultRuntimeId: "bj02:codex",
        iconAsset: "agent_coder",
        enforcement: .approval,
        role: "MR Reviewer",
        model: "gpt-5",
        sandbox: .readOnly,
        systemPrompt: "只读审查 MR 变更与回归风险。"
      ),
      SuperAgentSpec(
        id: "coder",
        name: "代码代理",
        kind: .configured,
        summary: "在隔离 worktree 内分析缺陷、修复代码与跑测试。",
        defaultRuntimeId: "local:claude",
        iconAsset: "agent_coder",
        enforcement: .approval,
        role: "Coding Worker",
        model: "claude-sonnet-4-5",
        sandbox: .workspaceWrite,
        systemPrompt: "在独立 worktree 中完成代码修改，先跑单测再提交 diff。"
      ),
      SuperAgentSpec(
        id: "chief",
        name: "个人幕僚",
        kind: .ephemeral,
        summary: "汇总上下文、整理知识页并草拟待审批回复。",
        defaultRuntimeId: "local:claude",
        iconAsset: "agent_chief",
        enforcement: .hard,
        role: "Chief Assistant",
        model: "claude-sonnet-4-5",
        sandbox: .readOnly,
        systemPrompt: "遵循只读原则，所有对外发言必须生成待审批草稿。"
      ),
    ]
  }
}
