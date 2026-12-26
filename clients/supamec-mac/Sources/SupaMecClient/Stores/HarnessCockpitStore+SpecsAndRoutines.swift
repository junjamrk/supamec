import Foundation
import SupaMecAPI

extension HarnessCockpitStore {
  // MARK: - AgentSpecs CRUD & Core Sync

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
        sandbox: .readOnly,
        systemPrompt: "只读审查 MR 变更与回归风险。"
      ),
      SuperAgentSpec(
        id: "coder",
        name: "代码代理",
        kind: .configured,
        summary: "在隔离 worktree 内分析缺陷、修复代码与跑测试。",
        iconAsset: "agent_coder",
        enforcement: .approval,
        role: "Coding Worker",
        sandbox: .workspaceWrite,
        systemPrompt: "在独立 worktree 中完成代码修改，先跑单测再提交 diff。"
      ),
      SuperAgentSpec(
        id: "chief",
        name: "个人幕僚",
        kind: .ephemeral,
        summary: "汇总上下文、整理知识页并草拟待审批回复。",
        iconAsset: "agent_chief",
        enforcement: .hard,
        role: "Chief Assistant",
        sandbox: .readOnly,
        systemPrompt: "遵循只读原则，所有对外发言必须生成待审批草稿。"
      ),
    ]
  }
}
