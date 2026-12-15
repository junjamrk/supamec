import Combine
import Foundation
import SwiftUI

/// Domain Store 3: Harness Runs, Sessions, Approvals, Transcripts, Diffs & Notes,
/// Live SSE Buffers, Runtimes, Hosts, AgentSpecs, and Routines.
/// Pure HTTP/SSE over Core `/api/harness/*`, `/api/runtimes/probe`, `/api/routines*`
/// — zero `SuperSession` simulation and zero `~/.mec/` disk I/O.
@MainActor
public final class HarnessCockpitStore: ObservableObject {
  @Published public var hosts: [SuperHost] = [
    SuperHost(id: "local", label: "本机 macOS", shortLabel: "Local", isLocal: true, sshTarget: nil, latencyMs: 1)
  ]
  @Published public var runtimes: [SuperRuntime] = []
  @Published public var specs: [SuperAgentSpec] = []
  @Published public var routines: [SuperRoutine] = []

  @Published public var harnessRuns: [HarnessRun] = []
  @Published public var harnessSessions: [HarnessSession] = []
  @Published public var harnessBoardMessages: [HarnessBoardMessage] = []
  @Published public var harnessTasks: [HarnessTask] = []

  @Published public var sessionDiffs: [String: HarnessDiffResponse] = [:]
  @Published public var sessionDiffNotes: [String: [HarnessDiffNote]] = [:]
  @Published public var sessionTranscripts: [String: String] = [:]
  @Published public var sessionTranscriptItems: [String: [HarnessTranscriptItem]] = [:]
  @Published public var sessionStreamingBuffers: [String: String] = [:]
  @Published public var sessionReasoningBuffers: [String: String] = [:]
  @Published public var pendingApprovals: [HarnessApprovalEvent] = []
  @Published public var harnessLiveEvents: [HarnessLiveEvent] = []
  @Published public var lastHarnessEventId: String?

  public let transport: CoreApiTransport
  public var onAudit: ((String) -> Void)?
  public var onToast: ((String) -> Void)?
  public var onProactiveTurnSSE: ((String, String) -> Void)?

  var harnessEventStreamTask: Task<Void, Never>?
  var harnessEventStreamRunId: String?
  var specSyncTailTasks: [String: (seq: Int, task: Task<Bool, Never>)] = [:]
  var nextSpecSyncSeq: Int = 0

  public init(transport: CoreApiTransport, demoMode: Bool = false) {
    self.transport = transport
    self.runtimes = Self.defaultLocalRuntimes()
    if demoMode {
      seedDemoSpecsAndRoutines()
    }
  }

  public static func defaultLocalRuntimes() -> [SuperRuntime] {
    [
      SuperRuntime(
        id: "local:claude",
        hostId: "local",
        preset: .claude,
        name: "Claude Code",
        version: "local",
        binaryPath: "/opt/homebrew/bin/claude",
        detectedOnDisk: false,
        channel: .acp,
        auth: .offline,
        authHint: "等待 Core / 本机探针检查",
        hidden: false,
        recentCwds: [],
        capabilities: []
      ),
      SuperRuntime(
        id: "local:codex",
        hostId: "local",
        preset: .codex,
        name: "Codex CLI",
        version: "local",
        binaryPath: "/opt/homebrew/bin/codex",
        detectedOnDisk: false,
        channel: .acp,
        auth: .offline,
        authHint: "等待 Core / 本机探针检查",
        hidden: false,
        recentCwds: [],
        capabilities: []
      ),
      SuperRuntime(
        id: "local:opencode",
        hostId: "local",
        preset: .opencode,
        name: "OpenCode",
        version: "local",
        binaryPath: "/opt/homebrew/bin/opencode",
        detectedOnDisk: false,
        channel: .acp,
        auth: .offline,
        authHint: "等待 Core / 本机探针检查",
        hidden: false,
        recentCwds: [],
        capabilities: []
      ),
    ]
  }

  // MARK: - Helpers for Dock / Episode Session Queries

  public func sessions(for runtimeId: String) -> [HarnessSession] {
    harnessSessions.filter { $0.runtimeId == runtimeId }
  }

  public func sessions(forEpisodeId episodeId: String) -> [HarnessSession] {
    let runIds = Set(
      harnessRuns
        .filter { ($0.originRef == episodeId || $0.runId == episodeId) }
        .map(\.runId)
    )
    return harnessSessions.filter { sess in
      runIds.contains(sess.runId)
        || sess.sessionId.contains(episodeId)
        || (sess.summary?.contains(episodeId) == true)
    }
  }

  public func activeCount(for runtimeId: String) -> Int {
    harnessSessions.filter { $0.runtimeId == runtimeId && $0.state.isActive }.count
  }

  // MARK: - Runtime Probe (Pure Read-Only + Core /api/runtimes/probe)

  public func refreshRuntimesFromCore() async {
    guard transport.isCoreAPIConfigured else { return }
    do {
      let data = try await transport.performCoreRequest(method: "GET", segments: ["api", "runtimes", "probe"])
      guard let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
      if let dict = obj["runtimes"] as? [String: [String: Any]] {
        var mapped: [SuperRuntime] = []
        for (id, item) in dict.sorted(by: { $0.key < $1.key }) {
          let parts = id.split(separator: ":", maxSplits: 1).map(String.init)
          let hostId = parts.count == 2 ? parts[0] : "local"
          let presetRaw = parts.count == 2 ? parts[1] : id
          let preset = CliPreset(rawValue: presetRaw) ?? .custom
          let available = (item["available"] as? Bool) ?? (item["detected"] as? Bool) ?? false
          let version = (item["version"] as? String) ?? "core"
          let binary = (item["binaryPath"] as? String) ?? (item["binary"] as? String)
          let hint = (item["hint"] as? String) ?? (available ? "Core 探针就绪" : "未检测到可执行文件")
          let authRaw = (item["auth"] as? String) ?? (available ? "ok" : "offline")
          let auth = RuntimeAuthState(rawValue: authRaw) ?? (available ? .ok : .offline)
          mapped.append(SuperRuntime(
            id: id,
            hostId: hostId,
            preset: preset,
            name: (item["name"] as? String) ?? preset.defaultName,
            version: version,
            binaryPath: binary,
            detectedOnDisk: available,
            channel: .acp,
            auth: auth,
            authHint: hint,
            hidden: false,
            recentCwds: [],
            capabilities: []
          ))
        }
        if !mapped.isEmpty {
          runtimes = mapped
        }
      } else if let arr = obj["runtimes"] as? [[String: Any]] {
        for item in arr {
          guard let id = (item["id"] as? String) ?? (item["runtimeId"] as? String) else { continue }
          let available = (item["available"] as? Bool) ?? (item["detected"] as? Bool) ?? false
          let binary = (item["binaryPath"] as? String) ?? (item["binary"] as? String) ?? "/usr/local/bin/\(id)"
          let authRaw = (item["auth"] as? String) ?? (available ? "ok" : "offline")
          let auth = RuntimeAuthState(rawValue: authRaw) ?? (available ? .ok : .offline)
          if let idx = runtimes.firstIndex(where: { $0.id == id }) {
            runtimes[idx].detectedOnDisk = available
            runtimes[idx].binaryPath = binary
            runtimes[idx].auth = auth
            runtimes[idx].authHint = (item["hint"] as? String) ?? (available ? "Core 探针就绪" : "未检测到可执行文件")
          }
        }
      }
    } catch {
      await probeLocalCLIs()
    }
  }

  public func probeLocalCLIs() async {
    let fm = FileManager.default
    let home = fm.homeDirectoryForCurrentUser.path
    let candidates: [(preset: CliPreset, names: [String])] = [
      (.claude, ["\(home)/.local/bin/claude", "/opt/homebrew/bin/claude", "/usr/local/bin/claude"]),
      (.codex, ["\(home)/.nvm/versions/node/v24.15.0/bin/codex", "/opt/homebrew/bin/codex", "/usr/local/bin/codex"]),
      (.opencode, ["\(home)/.nvm/versions/node/v24.15.0/bin/opencode", "\(home)/.opencode/bin/opencode", "/opt/homebrew/bin/opencode", "/usr/local/bin/opencode"]),
    ]
    let pathDirs = (ProcessInfo.processInfo.environment["PATH"] ?? "").split(separator: ":").map(String.init)
    var nvmBins: [String] = []
    let nvmRoot = "\(home)/.nvm/versions/node"
    if let versions = try? fm.contentsOfDirectory(atPath: nvmRoot) {
      nvmBins = versions.sorted().reversed().map { "\(nvmRoot)/\($0)/bin" }
    }

    let found: [CliPreset: String] = await Task.detached(priority: .utility) {
      let localFM = FileManager.default
      var map: [CliPreset: String] = [:]
      for (preset, explicit) in candidates {
        let binName = preset.rawValue
        let dynamicPaths = (pathDirs + nvmBins).map { "\($0)/\(binName)" }
        for path in explicit + dynamicPaths {
          if localFM.isExecutableFile(atPath: path) {
            map[preset] = path
            break
          }
        }
      }
      return map
    }.value

    for i in runtimes.indices where runtimes[i].hostId == "local" {
      let preset = runtimes[i].preset
      if let path = found[preset] {
        runtimes[i].binaryPath = path
        runtimes[i].detectedOnDisk = true
        runtimes[i].auth = .ok
        runtimes[i].authHint = "已探测到本机可执行文件"
      } else {
        runtimes[i].detectedOnDisk = false
      }
    }
  }

  public func toggleRuntimeAuth(_ id: String, auth: RuntimeAuthState) {
    guard let idx = runtimes.firstIndex(where: { $0.id == id }) else { return }
    runtimes[idx].auth = auth
    runtimes[idx].authHint = auth == .ok ? nil : auth == .loginRequired ? "需要通过终端完成 SSO 登录" : "探针离线"
    onAudit?("运行时 \(id) 状态切换为 \(auth.rawValue)")
    onToast?("\(runtimes[idx].name) 状态已更新")
  }

  public func toggleRuntimeHidden(_ id: String) {
    guard let idx = runtimes.firstIndex(where: { $0.id == id }) else { return }
    runtimes[idx].hidden.toggle()
  }

  public func addHostOrRuntime(hostId: String, hostLabel: String, sshTarget: String?, preset: CliPreset, name: String) {
    let hid = hostId.trimmingCharacters(in: .whitespacesAndNewlines)
      .replacingOccurrences(of: "/", with: "-")
      .lowercased()
    guard !hid.isEmpty else { return }
    if !hosts.contains(where: { $0.id == hid }) {
      hosts.append(SuperHost(
        id: hid,
        label: hostLabel.isEmpty ? hid : hostLabel,
        shortLabel: String(hid.prefix(6)),
        isLocal: false,
        sshTarget: sshTarget,
        latencyMs: 24
      ))
    }
    let rid = "\(hid):\(preset.rawValue)"
    if !runtimes.contains(where: { $0.id == rid }) {
      runtimes.append(SuperRuntime(
        id: rid,
        hostId: hid,
        preset: preset,
        name: name.isEmpty ? "\(preset.defaultName) @ \(hid)" : name,
        version: "remote",
        binaryPath: "/usr/local/bin/\(preset.rawValue)",
        detectedOnDisk: true,
        channel: .acp,
        auth: .ok,
        authHint: "远端探针已配置",
        hidden: false,
        recentCwds: [],
        capabilities: []
      ))
    }
    onAudit?("添加执行节点与运行时：\(rid)")
    onToast?("已注册 \(rid)")
  }

  // MARK: - Harness Runs & Sessions (Core API)

  @discardableResult
  public func launchRuntimeSession(
    runtimeId: String,
    specId: String? = nil,
    prompt: String,
    title: String? = nil,
    episodeId: String? = nil,
    cwd: String? = nil,
    workspaceMode: String? = nil,
    model: String? = nil
  ) async -> HarnessSession? {
    let cleanPrompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanPrompt.isEmpty else {
      onToast?("请输入任务指令后再启动会话")
      return nil
    }
    guard transport.isCoreAPIConfigured else {
      onToast?("未连接 Core 服务，无法启动执行会话")
      return nil
    }
    let runTitle = (title?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false)
      ? title!
      : String(cleanPrompt.prefix(48))
    guard let run = await createHarnessRun(
      title: runTitle,
      goal: cleanPrompt,
      originStream: episodeId != nil ? "episode" : "dock",
      originRef: episodeId
    ) else {
      return nil
    }
    let resolvedSpec = specId ?? specs.first?.id ?? "coder"
    let ok = await addAgentToBoard(
      runId: run.runId,
      specId: resolvedSpec,
      runtimeId: runtimeId,
      model: model,
      prompt: cleanPrompt,
      standby: false,
      cwd: cwd,
      workspaceMode: workspaceMode
    )
    guard ok else { return nil }
    subscribeHarnessEvents(runId: run.runId)
    return harnessSessions.first(where: { $0.runId == run.runId })
  }

  @discardableResult
  public func createHarnessRun(
    title: String,
    goal: String? = nil,
    originStream: String? = nil,
    originRef: String? = nil
  ) async -> HarnessRun? {
    let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanTitle.isEmpty, transport.isCoreAPIConfigured else { return nil }
    var payload: [String: Any] = ["title": cleanTitle]
    if let goal = goal?.trimmingCharacters(in: .whitespacesAndNewlines), !goal.isEmpty {
      payload["goal"] = goal
    }
    if let originStream, !originStream.isEmpty { payload["originStream"] = originStream }
    if let originRef, !originRef.isEmpty { payload["originRef"] = originRef }
    do {
      let data = try await transport.performCoreRequest(method: "POST", segments: ["api", "harness", "runs"], jsonBody: payload)
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
         let runObj = obj["run"],
         let runData = try? JSONSerialization.data(withJSONObject: runObj),
         let run = try? JSONDecoder().decode(HarnessRun.self, from: runData) {
        if let idx = harnessRuns.firstIndex(where: { $0.runId == run.runId }) {
          harnessRuns[idx] = run
        } else {
          harnessRuns.insert(run, at: 0)
        }
        onAudit?("已创建 Harness 运行「\(run.title)」(\(run.runId))")
        onToast?("已创建运行：\(run.title)")
        return run
      }
    } catch {
      onAudit?("创建 Harness 运行失败：\(error.localizedDescription)")
      onToast?("创建运行失败：\(error.localizedDescription)")
    }
    return nil
  }

  @discardableResult
  public func killHarnessSession(sessionId: String, reason: String = "owner_ui_kill") async -> Bool {
    let cleanSess = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanSess.isEmpty, transport.isCoreAPIConfigured else { return false }
    do {
      let data = try await transport.performCoreRequest(
        method: "POST",
        segments: ["api", "harness", "sessions", cleanSess, "kill"],
        jsonBody: ["reason": reason]
      )
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
         let sessObj = obj["session"], !(sessObj is NSNull),
         let sData = try? JSONSerialization.data(withJSONObject: sessObj),
         let sess = try? JSONDecoder().decode(HarnessSession.self, from: sData) {
        upsertHarnessSession(sess)
      } else if let idx = harnessSessions.firstIndex(where: { $0.sessionId == cleanSess }) {
        harnessSessions[idx].state = .stopped
      }
      onAudit?("已终止会话 \(cleanSess)")
      onToast?("已终止会话")
      return true
    } catch {
      onAudit?("终止会话 \(cleanSess) 失败：\(error.localizedDescription)")
      onToast?("终止会话失败：\(error.localizedDescription)")
      return false
    }
  }

  @discardableResult
  public func resumeHarnessSession(sessionId: String) async -> Bool {
    let cleanSess = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanSess.isEmpty, transport.isCoreAPIConfigured else { return false }
    do {
      let data = try await transport.performCoreRequest(
        method: "POST",
        segments: ["api", "harness", "sessions", cleanSess, "resume"],
        jsonBody: [:]
      )
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
         let sessObj = obj["session"], !(sessObj is NSNull),
         let sData = try? JSONSerialization.data(withJSONObject: sessObj),
         let sess = try? JSONDecoder().decode(HarnessSession.self, from: sData) {
        upsertHarnessSession(sess)
      }
      onAudit?("已恢复会话 \(cleanSess)")
      onToast?("已恢复会话")
      return true
    } catch {
      onAudit?("恢复会话 \(cleanSess) 失败：\(error.localizedDescription)")
      onToast?("恢复会话失败：\(error.localizedDescription)")
      return false
    }
  }

  public func refreshHarnessState() async {
    guard transport.isCoreAPIConfigured else { return }
    do {
      let data = try await transport.performCoreRequest(method: "GET", segments: ["api", "harness", "runs"])
      let decoder = JSONDecoder()
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
        var foundSessions = false
        for key in ["runs", "items"] {
          if let arr = obj[key], let arrData = try? JSONSerialization.data(withJSONObject: arr),
             let decoded = try? decoder.decode([HarnessRun].self, from: arrData) {
            harnessRuns = decoded
            break
          }
        }
        if let arr = obj["sessions"], let arrData = try? JSONSerialization.data(withJSONObject: arr),
           let decoded = try? decoder.decode([HarnessSession].self, from: arrData) {
          harnessSessions = decoded
          foundSessions = true
        }
        for key in ["boardMessages", "board_messages"] {
          if let arr = obj[key], let arrData = try? JSONSerialization.data(withJSONObject: arr),
             let decoded = try? decoder.decode([HarnessBoardMessage].self, from: arrData) {
            harnessBoardMessages = decoded
            break
          }
        }
        if let arr = obj["tasks"], let arrData = try? JSONSerialization.data(withJSONObject: arr),
           let decoded = try? decoder.decode([HarnessTask].self, from: arrData) {
          harnessTasks = decoded
        }
        if let arr = obj["specs"], let arrData = try? JSONSerialization.data(withJSONObject: arr),
           let decoded = try? decoder.decode([SuperAgentSpec].self, from: arrData) {
          specs = decoded
        }
        if !foundSessions, let firstRun = harnessRuns.first {
          await refreshHarnessRunDetail(runId: firstRun.runId)
        }
      } else if let directRuns = try? decoder.decode([HarnessRun].self, from: data) {
        harnessRuns = directRuns
        if let firstRun = harnessRuns.first {
          await refreshHarnessRunDetail(runId: firstRun.runId)
        }
      }
    } catch {
      onAudit?("刷新 Harness 状态失败：\(error.localizedDescription)")
    }
  }

  public func refreshHarnessRunDetail(runId: String) async {
    guard transport.isCoreAPIConfigured else { return }
    guard let data = try? await transport.performCoreRequest(method: "GET", segments: ["api", "harness", "runs", runId]),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }
    let decoder = JSONDecoder()
    if let arr = obj["sessions"], let arrData = try? JSONSerialization.data(withJSONObject: arr),
       let decoded = try? decoder.decode([HarnessSession].self, from: arrData) {
      harnessSessions = decoded
    }
    for key in ["boardMessages", "board_messages"] {
      if let arr = obj[key], let arrData = try? JSONSerialization.data(withJSONObject: arr),
         let decoded = try? decoder.decode([HarnessBoardMessage].self, from: arrData) {
        harnessBoardMessages = decoded
        break
      }
    }
    if let arr = obj["tasks"], let arrData = try? JSONSerialization.data(withJSONObject: arr),
       let decoded = try? decoder.decode([HarnessTask].self, from: arrData) {
      harnessTasks = decoded
    }
  }

  @discardableResult
  public func addAgentToBoard(
    runId: String,
    specId: String,
    runtimeId: String,
    model: String? = nil,
    prompt: String? = nil,
    standby: Bool = false,
    cwd: String? = nil,
    workspaceMode: String? = nil
  ) async -> Bool {
    let cleanRun = runId.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanSpec = specId.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanRuntime = runtimeId.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanPrompt = prompt?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard !cleanRun.isEmpty, !cleanSpec.isEmpty, !cleanRuntime.isEmpty, transport.isCoreAPIConfigured else {
      return false
    }
    guard !cleanPrompt.isEmpty || standby else {
      onToast?("请填写初始任务 Prompt，或显式勾选「待命模式」后再加入 Agent")
      return false
    }
    if let pending = specSyncTailTasks[cleanSpec]?.task {
      _ = await pending.value
    }
    var payload: [String: Any] = [
      "specId": cleanSpec,
      "runtimeId": cleanRuntime,
      "source": "owner_ui",
      "auto_start": !cleanPrompt.isEmpty && !standby,
    ]
    if !cleanPrompt.isEmpty { payload["prompt"] = cleanPrompt }
    if let cwd = cwd?.trimmingCharacters(in: .whitespacesAndNewlines), !cwd.isEmpty { payload["cwd"] = cwd }
    if let workspaceMode = workspaceMode?.trimmingCharacters(in: .whitespacesAndNewlines), !workspaceMode.isEmpty {
      payload["workspace_mode"] = workspaceMode
    }
    if let cleanModel = model?.trimmingCharacters(in: .whitespacesAndNewlines), !cleanModel.isEmpty {
      payload["model"] = cleanModel
    }
    do {
      let data = try await transport.performCoreRequest(
        method: "POST",
        segments: ["api", "harness", "runs", cleanRun, "agents"],
        jsonBody: payload
      )
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
        if let arr = obj["sessions"], let sData = try? JSONSerialization.data(withJSONObject: arr),
           let decoded = try? JSONDecoder().decode([HarnessSession].self, from: sData) {
          harnessSessions = decoded
        } else if let sessObj = obj["session"], !(sessObj is NSNull),
                  let sData = try? JSONSerialization.data(withJSONObject: sessObj),
                  let decoded = try? JSONDecoder().decode(HarnessSession.self, from: sData) {
          upsertHarnessSession(decoded)
        }
      }
      onAudit?("已将 Agent \(cleanSpec) (\(cleanRuntime)) 加入运行 \(cleanRun)")
      onToast?("已加入 Agent 并启动会话")
      return true
    } catch {
      onAudit?("加入 Agent 失败：\(error.localizedDescription)")
      onToast?("加入 Agent 失败：\(error.localizedDescription)")
      return false
    }
  }

  @discardableResult
  public func steerSession(sessionId: String, message: String, action: String) async -> Bool {
    let cleanSess = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanAction = action.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanMsg = message.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanSess.isEmpty, !cleanAction.isEmpty, transport.isCoreAPIConfigured else { return false }
    do {
      let data = try await transport.performCoreRequest(
        method: "POST",
        segments: ["api", "harness", "sessions", cleanSess, "steer"],
        jsonBody: ["message": cleanMsg, "action": cleanAction]
      )
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
         let sessObj = obj["session"], !(sessObj is NSNull),
         let sData = try? JSONSerialization.data(withJSONObject: sessObj),
         let sess = try? JSONDecoder().decode(HarnessSession.self, from: sData),
         !sess.sessionId.isEmpty {
        upsertHarnessSession(sess)
      }
      onAudit?("已向会话 \(cleanSess) 发送干预指令（action=\(cleanAction)）")
      onToast?("已下发会话干预指令")
      return true
    } catch {
      onAudit?("干预会话 \(cleanSess) 失败：\(error.localizedDescription)")
      onToast?("干预会话失败：\(error.localizedDescription)")
      return false
    }
  }

  @discardableResult
  public func switchSessionModel(sessionId: String, model: String) async -> Bool {
    let cleanSess = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanModel = model.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanSess.isEmpty, !cleanModel.isEmpty, transport.isCoreAPIConfigured else { return false }
    do {
      let data = try await transport.performCoreRequest(
        method: "POST",
        segments: ["api", "harness", "sessions", cleanSess, "model"],
        jsonBody: ["model": cleanModel]
      )
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
         let sessObj = obj["session"], !(sessObj is NSNull),
         let sData = try? JSONSerialization.data(withJSONObject: sessObj),
         let sess = try? JSONDecoder().decode(HarnessSession.self, from: sData),
         !sess.sessionId.isEmpty {
        upsertHarnessSession(sess)
      } else if let idx = harnessSessions.firstIndex(where: { $0.sessionId == cleanSess }) {
        harnessSessions[idx].model = cleanModel
      }
      onAudit?("会话 \(cleanSess) 模型已热切换为 \(cleanModel)")
      onToast?("模型已热切换为 \(cleanModel)")
      return true
    } catch {
      onAudit?("切换模型 \(cleanModel) 失败：\(error.localizedDescription)")
      onToast?("切换模型失败：\(error.localizedDescription)")
      return false
    }
  }

  @discardableResult
  public func stopHarnessRun(runId: String) async -> Bool {
    let cleanRun = runId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanRun.isEmpty, transport.isCoreAPIConfigured else { return false }
    do {
      let data = try await transport.performCoreRequest(
        method: "POST",
        segments: ["api", "harness", "runs", cleanRun, "stop"],
        jsonBody: ["reason": "owner_ui_stop"]
      )
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
         let runObj = obj["run"], !(runObj is NSNull),
         let rData = try? JSONSerialization.data(withJSONObject: runObj),
         let updatedRun = try? JSONDecoder().decode(HarnessRun.self, from: rData),
         !updatedRun.runId.isEmpty {
        if let idx = harnessRuns.firstIndex(where: { $0.runId == updatedRun.runId }) {
          harnessRuns[idx] = updatedRun
        }
      } else if let idx = harnessRuns.firstIndex(where: { $0.runId == cleanRun }) {
        harnessRuns[idx].state = .stopped
        harnessRuns[idx].outboxFrozen = true
      }
      for idx in harnessSessions.indices where harnessSessions[idx].runId == cleanRun {
        harnessSessions[idx].state = .stopped
      }
      onAudit?("已一键停止 Harness 运行 \(cleanRun) 并冻结 Outbox")
      onToast?("已停止当前运行并冻结外发队列")
      return true
    } catch {
      onAudit?("停止运行 \(cleanRun) 失败：\(error.localizedDescription)")
      onToast?("停止运行失败：\(error.localizedDescription)")
      return false
    }
  }

  public func upsertHarnessSession(_ session: HarnessSession) {
    if let idx = harnessSessions.firstIndex(where: { $0.sessionId == session.sessionId }) {
      harnessSessions[idx] = session
    } else {
      harnessSessions.insert(session, at: 0)
    }
  }
}
