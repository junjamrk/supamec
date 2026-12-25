import Foundation
import SupaMecAPI
import SwiftUI

/// Harness Run Cockpit controls & `HOST_FACTS` verification receipts (`G6`, `G3`, `A4`):
/// - Real `/api/harness/runs/:id/cockpit` stage, `paused`, active vs queued (`X/maxConcurrency`) helper counts,
///   DAG task progress, `cost` (`actualCostUsd`, `projectedCostUsd`, `unpricedTokens`, `unpricedTokenLimit`, `budgetCeilingUsd`, `newTokens`, `writtenTokens`, `rereadTokens`, `budgetTokens`).
/// - Real Pause / Resume / Stop / USD Budget ceiling controls.
/// - `HOST_FACTS` Verification Receipt cards showing `commandOutputs` without defaulting missing `passed` or `exitCode`.
@MainActor
struct NativeHarnessRunCockpitCard: View {
  let run: HarnessRun
  let sessions: [HarnessSession]
  let client: CoreClient
  let assistantName: (HarnessSession) -> String
  let onOpenExecution: (String) -> Void
  let onRefresh: () -> Void

  @State private var rawRunDetail: JSONValue?
  @State private var rawCockpit: JSONValue?
  @State private var busy = false
  @State private var editingBudget = false
  @State private var draftBudgetUsdText = ""
  @State private var errorText: String?

  private var costObj: JSONValue? { rawCockpit?["cost"] }

  private var isPaused: Bool {
    if case .bool(let paused) = rawCockpit?["paused"] { return paused }
    return rawCockpit?["stage"]?.stringValue == "paused"
  }

  private var stageName: String? {
    rawCockpit?["stage"]?.stringValue
  }

  private var maxConcurrency: Int {
    if case .number(let n) = rawCockpit?["maxConcurrency"], n >= 1 { return Int(n) }
    return 16
  }

  private var activeCount: Int {
    if case .array(let arr) = rawCockpit?["activeHelpers"] { return arr.count }
    return sessions.filter { $0.state == .running }.count
  }

  private var queuedCount: Int {
    if case .array(let arr) = rawCockpit?["queuedHelpers"] { return arr.count }
    return sessions.filter { $0.state == .queued }.count
  }

  private var usageText: String? {
    guard case .number(let new) = costObj?["newTokens"], case .number(let written) = costObj?["writtenTokens"],
          case .number(let reread) = costObj?["rereadTokens"], new + written + reread > 0 else { return nil }
    let usage = nativeUsageText(input: new + reread, output: written, cached: reread, format: NativeReadingText.number)
    return budgetTokens > 0
      ? sessionText("cockpit_budget_label", ["usage": usage, "limit": NativeReadingText.number(Double(budgetTokens))]) : usage
  }

  private var budgetTokens: Int {
    if case .number(let n) = costObj?["budgetTokens"] ?? rawRunDetail?["run"]?["budgetTokens"] {
      return Int(n)
    }
    return 0
  }

  private var budgetCeilingUsd: Double? {
    if case .number(let c) = costObj?["budgetCeilingUsd"], c > 0 { return c }
    return nil
  }

  /// A missing price is shown as missing. It is never filled in from the token count.
  private var costText: String {
    var parts: [String] = []
    if case .number(let c) = costObj?["actualCostUsd"] {
      parts.append(sessionText("cockpit_cost_spent", ["actual": String(format: "$%.4f", c)]))
    } else {
      parts.append(sessionText("cockpit_cost_unknown"))
    }
    if case .number(let c) = costObj?["projectedCostUsd"] {
      parts.append(sessionText("cockpit_cost_projected", ["projected": String(format: "$%.4f", c)]))
    }
    if case .number = costObj?["actualCostUsd"], case .number(let n) = costObj?["unpricedTokens"], n > 0 {
      parts.append(sessionText("cockpit_unpriced_tokens"))
    }
    return parts.joined(separator: " · ")
  }

  private var unpricedTokenLimit: Int? {
    if case .number(let n) = costObj?["unpricedTokenLimit"] { return Int(n) }
    return nil
  }

  /// Minutes since a live helper last produced output, once Core has marked it quiet.
  private func quietMinutes(_ sessionId: String) -> Int? {
    guard case .array(let helpers) = rawCockpit?["activeHelpers"],
          let helper = helpers.first(where: { $0["sessionId"]?.stringValue == sessionId }),
          case .number(let since) = helper["quietSinceMs"] else { return nil }
    return max(1, Int((Date().timeIntervalSince1970 * 1000 - since) / 60_000))
  }

  private var queuedLabel: String {
    let base = sessionText("cockpit_stage_queued", ["n": String(queuedCount)])
    guard maxConcurrency != 16 else { return base }
    return base.replacingOccurrences(of: "/16", with: "/\(maxConcurrency)")
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack(spacing: 8) {
        Text(verbatim: run.title).font(.headline).lineLimit(1)
        HarnessStateBadge(state: run.state)
        // A stage that only repeats the run's state, in Core's own words, says nothing more than the badge before it.
        if let stageName, !stageName.isEmpty, !["running", "waiting", "completed", "blocked", "stopped", "idle"].contains(stageName) {
          NativeMarketPill(
            text: sessionText("cockpit_stage_label", ["stage": stageName]),
            color: isPaused ? .orange : Theme.agent
          )
        }
        if rawRunDetail?["run"]?["verificationBadge"]?.stringValue == "verifier_independent" {
          NativeMarketPill(text: "✓ " + sessionText("cockpit_host_facts_badge"), color: .green)
        }
        Spacer(minLength: 8)
        controlButtons
      }

      HStack(spacing: 8) {
        NativeMarketPill(text: sessionText("cockpit_stage_active", ["n": String(activeCount)]), color: Theme.agent)
        NativeMarketPill(text: queuedLabel, color: .secondary)
        Text(verbatim: costText)
          .font(.system(size: 11.5, design: .monospaced))
          .foregroundStyle(.secondary)
        if let ceiling = budgetCeilingUsd {
          Text(sessionText("cockpit_budget_usd_label", ["limit": String(format: "%.2f", ceiling)]))
            .font(.system(size: 11.5, design: .monospaced))
            .foregroundStyle(.secondary)
        }
        if let limit = unpricedTokenLimit {
          Text(sessionText("cockpit_unpriced_limit", ["limit": String(limit)]))
            .font(.system(size: 11.5, design: .monospaced))
            .foregroundStyle(.secondary)
        }
        if let usageText {
          Text(verbatim: usageText)
            .font(.system(size: 11.5, design: .monospaced))
            .foregroundStyle(.secondary)
        }
      }

      if !dagTasks.isEmpty {
        HStack(spacing: 6) {
          ForEach(dagTasks, id: \.taskId) { task in
            NativeMarketPill(
              text: (task.status == "done" ? "✓ " : "• ") + task.title,
              color: task.status == "done" ? .green : task.status == "blocked" ? .orange : .secondary
            )
          }
        }
      }

      ForEach(sessions) { item in
        Button { onOpenExecution(item.sessionId) } label: {
          HStack {
            Text(verbatim: assistantName(item)).fontWeight(.medium)
            HarnessStateBadge(sessionState: item.state)
            if let minutes = quietMinutes(item.sessionId) {
              Text(sessionText("cockpit_quiet", ["n": String(minutes)])).font(.caption).foregroundStyle(.secondary)
            }
            Text(item.worktreePath ?? item.cwd)
              .font(.system(.caption, design: .monospaced))
              .foregroundStyle(.secondary)
              .lineLimit(1)
            Spacer()
            Image(systemName: "chevron.right").font(.caption)
          }
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
      }

      ForEach(receipts, id: \.taskId) { receipt in
        verificationReceiptCard(receipt)
      }

      if let errorText {
        NativeMarketFailure(message: errorText)
      }
    }
    .nativeMarketCard()
    .disabled(busy)
    .task(id: run.updatedAt) { await loadRunDetail() }
    .sheet(isPresented: $editingBudget) {
      VStack(alignment: .leading, spacing: 14) {
        Text(sessionText("cockpit_budget_set")).font(.title3.bold())
        Text(sessionText("cockpit_budget_usd_prompt"))
          .font(.callout)
          .foregroundStyle(.secondary)
        TextField("5.00", text: $draftBudgetUsdText)
          .textFieldStyle(.roundedBorder)
          .accessibilityIdentifier("cockpit.budget.usdInput")
        HStack {
          Spacer()
          Button(sessionText("session_cancel")) { editingBudget = false }
          Button(sessionText("settings_save")) {
            Task { await saveBudgetCeiling() }
          }
          .buttonStyle(.borderedProminent)
          .disabled(!isBudgetInputValid)
        }
      }
      .padding(20)
      .frame(width: 380)
    }
  }

  private var isBudgetInputValid: Bool {
    let trimmed = draftBudgetUsdText.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { return true }
    guard let value = Double(trimmed), value.isFinite, value > 0 else { return false }
    return true
  }

  private func saveBudgetCeiling() async {
    let trimmed = draftBudgetUsdText.trimmingCharacters(in: .whitespacesAndNewlines)
    let ceilingVal: JSONValue
    if trimmed.isEmpty {
      ceilingVal = .null
    } else if let parsed = Double(trimmed), parsed.isFinite, parsed > 0 {
      ceilingVal = .number(parsed)
    } else {
      return
    }
    if await runControl("budget", payload: ["budgetCeilingUsd": ceilingVal]) {
      editingBudget = false
    }
  }

  @ViewBuilder private var controlButtons: some View {
    if run.state != .stopped {
      if isPaused {
        Button(sessionText("cockpit_resume")) {
          Task { _ = await runControl("resume", payload: [:]) }
        }
        .controlSize(.small)
      } else {
        Button(sessionText("cockpit_pause")) {
          Task { _ = await runControl("pause", payload: ["reason": .string("owner_cockpit_pause")]) }
        }
        .controlSize(.small)
      }
      Button(sessionText("cockpit_stop"), role: .destructive) {
        Task { _ = await runControl("stop", payload: ["reason": .string("owner_cockpit_stop")]) }
      }
      .controlSize(.small)
    }
    Button(sessionText("cockpit_budget_set")) {
      draftBudgetUsdText = budgetCeilingUsd.map { String(format: "%.2f", $0) } ?? ""
      editingBudget = true
    }
    .controlSize(.small)
  }

  private struct DagTaskItem {
    let taskId: String
    let title: String
    let status: String
  }

  private struct VerificationCommandOutput {
    let command: String
    let exitCode: Int?
  }

  private struct VerificationReceiptItem {
    let taskId: String
    let title: String
    let passed: Bool
    let verifierRole: String
    let reason: String
    let commands: [VerificationCommandOutput]
  }

  private var dagTasks: [DagTaskItem] {
    guard case .array(let arr) = rawRunDetail?["tasks"] ?? rawRunDetail?["shared_tasks"] else { return [] }
    return arr.compactMap { item in
      guard let id = item["taskId"]?.stringValue, let title = item["title"]?.stringValue else { return nil }
      return DagTaskItem(taskId: id, title: title, status: item["status"]?.stringValue ?? "open")
    }
  }

  private var receipts: [VerificationReceiptItem] {
    guard case .array(let arr) = rawRunDetail?["tasks"] ?? rawRunDetail?["shared_tasks"] else { return [] }
    return arr.compactMap { item in
      guard let id = item["taskId"]?.stringValue,
            let title = item["title"]?.stringValue,
            let rec = item["verificationReceipt"], rec != .null else { return nil }
      // Never default a missing `passed` boolean to `true`.
      let passed: Bool
      if case .bool(let p) = rec["passed"] { passed = p } else { passed = false }
      let verifierRole = rec["verifierRole"]?.stringValue ?? sessionText("cockpit_verifier_host")
      let reason = rec["reason"]?.stringValue ?? ""
      var cmds: [VerificationCommandOutput] = []
      if case .array(let cmdArr) = rec["commandOutputs"] ?? rec["commands"] {
        for c in cmdArr {
          if let cmdStr = c["command"]?.stringValue {
            // Never default a missing `exitCode` to `0`.
            let code: Int?
            if case .number(let n) = c["exitCode"] { code = Int(n) } else { code = nil }
            cmds.append(VerificationCommandOutput(command: cmdStr, exitCode: code))
          }
        }
      }
      return VerificationReceiptItem(
        taskId: id, title: title, passed: passed, verifierRole: verifierRole, reason: reason, commands: cmds
      )
    }
  }

  private func verificationReceiptCard(_ receipt: VerificationReceiptItem) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack {
        Text(verbatim: "\(receipt.passed ? "✓" : "✕") \(sessionText("cockpit_receipt_title")) · \(receipt.title)")
          .font(.caption.bold())
        Text(verbatim: "(\(receipt.verifierRole))")
          .font(.caption)
          .foregroundStyle(.secondary)
        Spacer()
        NativeMarketPill(
          text: sessionText(receipt.passed ? "cockpit_receipt_pass" : "cockpit_receipt_fail"),
          color: receipt.passed ? .green : .orange
        )
      }
      if !receipt.reason.isEmpty {
        Text(verbatim: receipt.reason).font(.caption).foregroundStyle(.secondary)
      }
      ForEach(Array(receipt.commands.enumerated()), id: \.offset) { _, cmd in
        let codeLabel = cmd.exitCode.map(String.init) ?? "?"
        HStack {
          Text(verbatim: cmd.command)
            .font(.system(size: 11, design: .monospaced))
            .lineLimit(1)
          Spacer()
          Text(verbatim: "exit=\(codeLabel) · \(sessionText("cockpit_host_rerun"))")
            .font(.system(size: 10.5, design: .monospaced))
            .foregroundStyle(.secondary)
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 4)
        .background(Theme.ink.opacity(0.045), in: RoundedRectangle(cornerRadius: 6))
      }
    }
    .padding(10)
    .background(Theme.surface, in: RoundedRectangle(cornerRadius: 10))
    .overlay(RoundedRectangle(cornerRadius: 10).stroke(Theme.ink, lineWidth: 1.1))
  }

  private func loadRunDetail() async {
    var refreshErr: Error?
    do {
      let detail = try await client.send(CoreRequest<JSONValue>(
        method: .get, path: ["api", "harness", "runs", run.runId]
      ))
      rawRunDetail = detail
    } catch {
      refreshErr = error
    }

    do {
      let cockpit = try await client.send(CoreRequest<JSONValue>(
        method: .get, path: ["api", "harness", "runs", run.runId, "cockpit"]
      ))
      rawCockpit = cockpit["cockpit"] ?? cockpit
    } catch {
      if refreshErr == nil { refreshErr = error }
    }

    if let refreshErr {
      errorText = refreshErr.localizedDescription
    }
  }

  @discardableResult
  private func runControl(_ action: String, payload: [String: JSONValue]) async -> Bool {
    guard !busy else { return false }
    busy = true
    errorText = nil
    defer { busy = false }
    do {
      let res = try await client.send(CoreRequest<JSONValue>(
        method: .post, path: ["api", "harness", "runs", run.runId, action], body: JSONValue.object(payload)
      ))
      if let updatedCockpit = res["cockpit"], updatedCockpit != .null {
        rawCockpit = updatedCockpit
      }
      await loadRunDetail()
      onRefresh()
      return true
    } catch {
      errorText = error.localizedDescription
      return false
    }
  }
}
