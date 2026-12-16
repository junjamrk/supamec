import SwiftUI
import SupaMecAPI

struct MarketActivity: Decodable {
  struct Health: Decodable { let error: String?; let runsLastHour: Int; let lastScan: Double? }
  struct Learning: Decodable { let batchId, selected: String?; let revision: Int; let reason: String }
  struct Item: Decodable, Identifiable {
    struct Signal: Decodable { let title, observedAt, subject, revision: String }
    struct Progress: Decodable {
      struct Output: Decodable { let body, runId: String }
      struct Decision: Decodable { let decision: String; let revision: Int; let ruleId: String? }
      struct Lesson: Decodable {
        let strategy, note: String
        let features: [String: String]
        let verifiedAt: Double
      }
      struct Recall: Decodable { let sources, keys: [String] }
      let lesson: Lesson?
      let recall: Recall?
      let replayed: Bool?
      let forgotten: Bool?
      struct Feedback: Decodable {
        let reference, version: String
        let passed: Bool?
        let expectedDecision: String?
      }
      let plan: Decision?
      let started: [String: Double]?
      let decision: Decision?
      let results: [String: Output]?
      let error: String?
      let skipped: [String]?
      let feedback: Feedback?
    }
    let id, status: String
    let signal: Signal
    let progress: Progress
    var reusableLesson: Progress.Lesson? {
      status == "verified" && progress.forgotten != true ? progress.lesson : nil
    }
  }
  let health: Health
  let digest: String
  let learning: Learning?
  let items: [Item]
}

@MainActor
struct MarketActivityView: View {
  @Environment(\.dismiss) private var dismiss
  @ObservedObject var market: AppMarketModel
  let app: MarketApp
  @State private var data: MarketActivity?
  @State private var error: String?
  @State private var busy = false
  @State private var confirmBatch = false
  @State private var reason = ""

  var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack {
        Text(verbatim: app.name + "  ·  运行记录").font(Theme.font(17, .bold))
        Spacer()
        if busy { ProgressView().controlSize(.small) }
        Button("刷新") { Task { await load() } }
        Button("完成") { dismiss() }.keyboardShortcut(.cancelAction)
      }
      if let error { Text(error).foregroundStyle(.orange) }
      if let data {
        if !app.updateAvailable, let title = app.workflow?.title {
          Label(title + "  ·  由 Core 自动核验", systemImage: "checkmark.shield")
        }
        HStack {
          if let at = data.health.lastScan {
            Text("上次检查 \(Date(timeIntervalSince1970: at / 1000).formatted())")
          }
          Text("近一小时派发 \(data.health.runsLastHour) 次")
        }.foregroundStyle(Theme.muted)
        if let problem = data.health.error { Text(verbatim: problem).foregroundStyle(.orange) }
        if let state = data.learning { batch(state) }
        if app.updateAvailable { Text("清单已更新。此处展示运行中版本的记录，暂不接受新版本的验收条件。") }
        Divider()
        if data.items.isEmpty { Text("尚未收到观测记录。").foregroundStyle(Theme.muted) }
        ScrollView {
          LazyVStack(alignment: .leading, spacing: 10) {
            ForEach(data.items) { item in
              DisclosureGroup {
                details(item)
              } label: {
                HStack {
                  Text(verbatim: item.signal.title).lineLimit(1)
                  Spacer()
                  if let choice = item.progress.plan ?? item.progress.decision { Text(verbatim: choice.decision).bold() }
                  Text(verbatim: status(item.status)).foregroundStyle(Theme.muted)
                }
              }
              .padding(12).background(.white, in: RoundedRectangle(cornerRadius: 10))
            }
          }
        }
      }
    }
    .font(Theme.font(12)).foregroundStyle(Theme.ink).padding(20)
    .frame(width: 610, height: 490, alignment: .topLeading).background(Color(rgb: 0xfafafa))
    .disabled(busy).interactiveDismissDisabled(busy)
    .task { await load() }
  }

  private func status(_ value: String) -> String {
    ["baseline": "基线", "pending": "排队中", "running": "执行中", "completed": "已处理",
     "verified": "已验收", "rejected": "未通过", "failed": "执行失败", "revoked": "已撤销"][value] ?? value
  }

  @ViewBuilder private func batch(_ state: MarketActivity.Learning) -> some View {
    HStack {
      Text("学习批次 \(state.revision)")
      Text(state.selected == nil ? "默认建议" : "已选用规则").foregroundStyle(Theme.muted)
      Spacer()
      if app.updateAvailable {
        Text("当前版本只读").foregroundStyle(Theme.muted)
      } else if let id = state.batchId, let count = app.learning?.autoBatchSize {
        Text("满 \(count) 条并完成核验后自动评估").foregroundStyle(Theme.muted)
          .help(id)
      } else if let id = state.batchId {
        Button("评估本批") { confirmBatch = true }
          .confirmationDialog("全部任务均需独立验收。评估后可能更改下一批建议。", isPresented: $confirmBatch) {
            Button("确认评估") { Task { await load(["operation": "advance", "batchId": id]) } }
          }
      }
      if !app.updateAvailable && state.selected != nil && (state.batchId == nil || app.learning?.autoBatchSize != nil) {
        TextField("回滚原因", text: $reason).textFieldStyle(.roundedBorder)
        Button("回滚规则") { Task { await load(["operation": "rollback", "reason": reason]) } }
          .disabled(reason.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
      }
    }
  }

  @ViewBuilder private func details(_ item: MarketActivity.Item) -> some View {
    VStack(alignment: .leading, spacing: 8) {
      Text(verbatim: [item.signal.subject, item.signal.revision, item.signal.observedAt].joined(separator: "  ·  "))
      if let plan = item.progress.plan {
        let origin = plan.ruleId == nil ? "默认路线" : "已选规则"
        Text(verbatim: "派工路线  \(plan.decision)  ·  \(origin)  ·  第 \(plan.revision) 批").bold()
      } else if let choice = item.progress.decision {
        Text(verbatim: "建议  \(choice.decision)  ·  第 \(choice.revision) 批")
      }
      if let recall = item.progress.recall, !recall.sources.isEmpty {
        if item.progress.replayed == true {
          Text("已在当前用例上重试历史修复参数").bold()
        }
        Text(verbatim: "引用经验  ·  命中特征  " + recall.keys.joined(separator: "、")).bold()
        Text(verbatim: "来源事件  " + recall.sources.joined(separator: "\n"))
          .font(.system(size: 11, design: .monospaced)).foregroundStyle(Theme.muted)
      }
      if let started = item.progress.started, !started.isEmpty {
        ForEach(started.keys.sorted(), id: \.self) { id in
          if let time = started[id] {
            let when = Date(timeIntervalSince1970: time / 1000).formatted()
            let result = item.progress.results?[id] == nil ? "暂无结果" : "已返回结果"
            Text(verbatim: "发起派工  \(id)  ·  \(when)  ·  \(result)").foregroundStyle(Theme.muted)
          }
        }
      }
      if let error = item.progress.error { Text(verbatim: error).foregroundStyle(.orange) }
      if let skipped = item.progress.skipped, !skipped.isEmpty { Text(verbatim: "跳过  " + skipped.joined(separator: "、")) }
      ForEach((item.progress.results ?? [:]).keys.sorted(), id: \.self) { id in
        if let result = item.progress.results?[id] {
          Text(verbatim: id + "  ·  " + result.runId).foregroundStyle(Theme.muted)
          Text(verbatim: result.body).fixedSize(horizontal: false, vertical: true)
        }
      }
      if let feedback = item.progress.feedback {
        if let expected = feedback.expectedDecision, let plan = item.progress.plan {
          let matched = expected == plan.decision ? "与派工路线一致" : "与派工路线不同"
          Text(verbatim: "核验建议路线  \(expected)  ·  \(matched)")
        }
        if let passed = feedback.passed {
          Text(passed ? "交付物核验通过" : "交付物核验未通过")
            .foregroundStyle(passed ? Theme.green : Color.orange)
        }
        Text(verbatim: "回读依据  " + feedback.reference + "  ·  " + feedback.version)
      } else if item.status == "completed", app.allowsOwnerVerification, let rule = app.acceptance,
                let agent = rule.agent, item.progress.results?[agent] != nil {
        OwnerReadback(item: item, rule: rule, options: app.learning?.allowed ?? []) { body in
          Task { await load(body) }
        }
      }
      if let lesson = item.reusableLesson {
        MarketLesson(lesson: lesson, canForget: app.allowsForgettingLessons) {
          Task { await load(["operation": "forget", "eventId": item.id]) }
        }
      } else if item.progress.forgotten == true {
        Text("已忘记这条经验，保留验收与派工记录。").foregroundStyle(Theme.muted)
      }
    }.textSelection(.enabled).padding(.top, 8)
  }

  private func load(_ body: [String: Any]? = nil) async {
    guard !busy else { return }
    busy = true
    defer { busy = false }
    do {
      data = try await market.activity(for: app, submit: body)
      error = nil
    } catch CoreError.badStatus(409) where body?["operation"] as? String == "forget" {
      data = nil
      error = "经验或应用版本已变化，请刷新运行记录后核对。"
    } catch CoreError.badStatus(409) {
      error = "复核未通过，请检查证据版本、判断与待验收记录，刷新后再试。"
    } catch {
      data = nil
      self.error = "无法确认当前运行状态，请刷新核对。"
    }
  }
}

private struct MarketLesson: View {
  let lesson: MarketActivity.Item.Progress.Lesson
  let canForget: Bool
  let forget: () -> Void
  @State private var confirming = false

  var body: some View {
    VStack(alignment: .leading, spacing: 5) {
      HStack {
        Text(verbatim: "可复用经验  ·  " + lesson.strategy).bold()
        Spacer()
        if canForget {
          Button("忘记这条经验") { confirming = true }
            .confirmationDialog("忘记这条经验？", isPresented: $confirming, titleVisibility: .visible) {
              Button("确认忘记", role: .destructive, action: forget)
              Button("取消", role: .cancel) {}
            } message: {
              Text("后续任务不再引用这条经验。验收和派工记录会保留，现有策略不会回退。")
            }
        }
      }
      Text(verbatim: lesson.note).fixedSize(horizontal: false, vertical: true)
      let features = lesson.features.sorted { $0.key < $1.key }.map { $0.key + " = " + $0.value }
      if !features.isEmpty { Text(verbatim: features.joined(separator: "  ·  ")) }
      Text("核验时间 \(Date(timeIntervalSince1970: lesson.verifiedAt / 1000).formatted())").foregroundStyle(Theme.muted)
    }
  }
}

private struct OwnerReadback: View {
  let item: MarketActivity.Item
  let rule: MarketApp.Predicate
  let options: [String]
  let send: ([String: Any]) -> Void
  @State private var reference = ""
  @State private var version = ""
  @State private var actual = ""
  @State private var expected = ""

  private var value: Any? {
    switch rule.equals {
    case .flag: return Bool(actual)
    case .number: return Double(actual).flatMap { $0.isFinite ? $0 : nil }
    case .text: return actual.isEmpty ? nil : actual
    }
  }

  var body: some View {
    VStack(alignment: .leading) {
      Text("请依据独立记录核对，助手输出不能作为验收证据。")
      HStack {
        TextField("证据引用", text: $reference)
        TextField("证据版本", text: $version)
      }
      HStack {
        Text(verbatim: "实际回读  " + rule.field)
        if case .flag = rule.equals {
          Picker("", selection: $actual) {
            Text("选择").tag("")
            Text("true").tag("true")
            Text("false").tag("false")
          }
        } else { TextField("回读值", text: $actual) }
        if !options.isEmpty {
          Picker("正确决策", selection: $expected) {
            Text("选择").tag("")
            ForEach(options, id: \.self) { Text(verbatim: $0).tag($0) }
          }
        }
        Button("确认验收") {
          guard let value else { return }
          var body: [String: Any] = ["operation": "verify", "eventId": item.id, "reference": reference,
                                     "version": version, "fields": [rule.field: value]]
          if !options.isEmpty { body["expectedDecision"] = expected }
          send(body)
        }.disabled(value == nil || reference.isEmpty || version.isEmpty || (!options.isEmpty && expected.isEmpty))
      }
    }.textFieldStyle(.roundedBorder)
  }
}
