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

  @Published public var pendingApprovals: [HarnessApprovalEvent] = []
  @Published public var lastHarnessEventId: String?

  public let transport: CoreConnection
  public var onAudit: ((String) -> Void)?
  public var onToast: ((String) -> Void)?
  public var onProactiveTurnSSE: ((String, String) -> Void)?

  var harnessEventStreamTask: Task<Void, Never>?
  var harnessEventStreamRunId: String?

  public init(transport: CoreConnection, demoMode: Bool = false) {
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
  }

  public func upsertHarnessSession(_ session: HarnessSession) {
    if let idx = harnessSessions.firstIndex(where: { $0.sessionId == session.sessionId }) {
      harnessSessions[idx] = session
    } else {
      harnessSessions.insert(session, at: 0)
    }
  }
}
