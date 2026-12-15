import AppKit
import SwiftUI

@MainActor
struct AppMarketView: View {
  @Environment(\.dismiss) private var dismiss
  @StateObject private var market: AppMarketModel
  @State private var search = ""
  @State private var installedOnly = false
  @State private var inspecting: MarketApp?

  init(policy: PolicyAndVaultStore) {
    _market = StateObject(wrappedValue: AppMarketModel(policy: policy))
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack(spacing: 10) {
        Image(systemName: "square.grid.2x2.fill").foregroundStyle(Theme.agent)
        Text("应用市场").font(Theme.font(19, .bold))
        if market.busy { ProgressView().controlSize(.small) }
        Spacer()
        if market.review == nil {
          Button("刷新") { Task { await market.refresh() } }.modifier(DeskPillStyle())
          Button("完成") { dismiss() }.keyboardShortcut(.cancelAction).modifier(DeskPillStyle())
        }
      }
      if let review = market.review {
        confirmation(review)
      } else {
        catalog
      }
    }
    .font(Theme.font(12))
    .foregroundStyle(Theme.ink)
    .padding(22)
    .frame(width: 650, height: 530, alignment: .topLeading)
    .background(Color(rgb: 0xfafafa))
    .disabled(market.busy)
    .interactiveDismissDisabled(market.busy || market.review != nil)
    .task { await market.refresh() }
    .sheet(item: $inspecting) { app in MarketActivityView(market: market, app: app) }
  }

  private var filtered: [MarketApp] {
    let term = search.trimmingCharacters(in: .whitespacesAndNewlines)
    return market.items.filter { app in
      (!installedOnly || app.installed) && (term.isEmpty ||
        [app.name, app.id, app.author, app.description].contains { $0.localizedCaseInsensitiveContains(term) })
    }
  }

  @ViewBuilder private var catalog: some View {
    Text("应用来自发行包和本机 Core 状态目录下的 apps/catalog/*.json。安装与授权仅对当前用户生效。")
      .foregroundStyle(Theme.muted).fixedSize(horizontal: false, vertical: true)
    if let error = market.errorMessage {
      Label(error, systemImage: "exclamationmark.triangle").foregroundStyle(Color(rgb: 0x9a5b13))
    } else {
      if let receipt = market.receipt {
        Label(receipt, systemImage: "checkmark.circle.fill").foregroundStyle(Theme.green)
      }
      HStack(spacing: 14) {
        TextField("搜索应用、作者或描述", text: $search).textFieldStyle(.roundedBorder)
        Toggle("仅已安装", isOn: $installedOnly).toggleStyle(.checkbox)
      }
      let apps = filtered
      if apps.isEmpty && !market.busy {
        Text(market.items.isEmpty ? "本地目录暂无应用。添加应用清单后请刷新。" : "没有匹配的应用。")
          .foregroundStyle(Theme.muted).frame(maxWidth: .infinity, maxHeight: .infinity)
      }
      ScrollView {
        LazyVStack(spacing: 10) {
          ForEach(apps) { app in
            VStack(alignment: .leading, spacing: 10) {
              MarketAppHeading(app: app)
              DisclosureGroup("权限、任务与输入文件") {
                MarketAppDetails(app: app).padding(.top, 6)
              }
              HStack(spacing: 10) {
                if let path = app.inputPath { MarketPathButton(path: path) }
                if app.active && app.installedDigest != nil {
                  Button("运行记录") { inspecting = app }.modifier(DeskPillStyle())
                }
                Spacer()
                ForEach(app.actions) { action in
                  Button(action.title) { market.prepare(action, for: app) }
                    .modifier(DeskPillStyle())
                    .accessibilityLabel(action.title + app.name)
                }
              }
            }
            .padding(14)
            .background(.white, in: RoundedRectangle(cornerRadius: 14))
            .overlay(RoundedRectangle(cornerRadius: 14).stroke(Theme.line))
          }
        }
      }
    }
  }

  @ViewBuilder private func confirmation(_ review: AppMarketModel.Review) -> some View {
    Text("确认" + review.action.title).font(Theme.font(16, .bold))
    ScrollView {
      VStack(alignment: .leading, spacing: 14) {
        MarketAppHeading(app: review.app)
        Divider()
        MarketAppDetails(app: review.app)
      }
      .padding(16)
      .background(.white, in: RoundedRectangle(cornerRadius: 14))
    }
    Text(verbatim: review.action.explanation).fixedSize(horizontal: false, vertical: true)
    HStack {
      Spacer()
      Button("取消") { market.cancel() }.keyboardShortcut(.cancelAction).modifier(DeskPillStyle())
      Button {
        Task { await market.confirm() }
      } label: {
        Text("确认" + review.action.title)
          .font(Theme.font(12, .semibold)).foregroundStyle(.white)
          .padding(.horizontal, 14).frame(height: 30)
          .background(review.action == .uninstall ? Color(rgb: 0xc0352b) : Theme.ink, in: Capsule())
      }
      .buttonStyle(.plain)
    }
  }
}

private struct MarketAppHeading: View {
  let app: MarketApp

  var body: some View {
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 6) {
        Text(verbatim: app.name).font(Theme.font(14, .bold))
        if let workflow = app.workflow?.title {
          Badge(text: workflow, foreground: Theme.agent, background: Theme.purple)
        }
        Spacer()
        Badge(text: app.status, foreground: app.active && app.enabled ? Theme.green : Theme.muted,
              background: app.active && app.enabled ? Color(rgb: 0xe8f3ec) : Color(rgb: 0xf4f4f4))
        if app.restartRequired {
          Badge(text: "需重启 Core", foreground: Color(rgb: 0x9a5b13), background: Color(rgb: 0xfef6e7))
        }
      }
      Text(verbatim: "\(app.author)  ·  \(app.id)  ·  \(app.versionLabel)")
        .font(Theme.font(11)).foregroundStyle(Theme.muted)
      Text(verbatim: app.description).fixedSize(horizontal: false, vertical: true)
      if !app.supportsPermissions {
        Text("当前客户端无法核对全部权限，请先更新客户端。").foregroundStyle(Color(rgb: 0x9a5b13))
      }
    }
  }
}

private struct MarketAppDetails: View {
  let app: MarketApp

  var body: some View {
    VStack(alignment: .leading, spacing: 9) {
      if app.updateAvailable {
        Text("以下权限和任务属于待升级版本，确认升级后才会替换当前授权。")
          .font(Theme.font(12, .semibold))
      }
      ForEach(Array(app.permissions.enumerated()), id: \.offset) { _, permission in
        switch permission {
        case "observations:read":
          let seconds = Double(app.pollIntervalMs) / 1000
          Label("每 \(seconds.formatted()) 秒读取一次本应用的观测文件。", systemImage: "doc.text")
        case "agents:trigger":
          Label("新增记录会触发无工具的内置助手。观测和任务上下文可能交给你在 Core 配置的模型处理。", systemImage: "sparkles")
        case "history:subject":
          Label("可读取同一对象最近 \(app.memory?.recent ?? 0) 条观测和已验收结果。", systemImage: "clock")
        case "history:verified":
          Label("允许本次安装的应用跨任务复用 Core 从已验收副本提炼的简短经验。复用时不传递原文件或专家回复全文。", systemImage: "book.closed")
          if app.workflow?.capability == "ci-repair" {
            Text("专家修复未通过时，允许在沙箱中额外试一次已验收的运算符替换，必须通过当前全部用例。")
          }
        case "decisions:learn":
          if let learning = app.learning {
            let target = app.workflow == nil ? "建议" : "派工路线"
            Label("按 \(learning.feature) 学习\(target)，默认 \(learning.fallback)，选项为 \(learning.allowed.joined(separator: "、"))。", systemImage: "list.bullet")
          }
        case "workflow:ci-repair":
          Label("读取本地输入目录中的 JavaScript 单模块与 JSON 用例，在只读沙箱中运行独立用例。通过后另存运算符修复副本，保留原件。", systemImage: "chevron.left.forwardslash.chevron.right")
        case "workflow:commitment-audit":
          Label("读取本地承诺台账，核对双方、日期和版本，去重后另存修订副本，保留原件。", systemImage: "checklist")
        case "decisions:trial":
          if let count = app.learning?.autoBatchSize {
            Label("每批至少 \(count) 条决策全部核验后，Core 自动评估规则，可能改变后续派工路线。", systemImage: "arrow.triangle.2.circlepath")
          }
        default:
          Text(verbatim: "未识别的权限  \(permission)").foregroundStyle(Color(rgb: 0x9a5b13))
        }
      }
      if let key = app.publisher {
        Text(verbatim: "签名公钥指纹  \(key)").textSelection(.enabled)
      } else {
        Text("目录未提供发布者签名").foregroundStyle(Theme.muted)
      }
      if let limit = app.maxRunsPerHour { Text("每小时最多派发 \(limit) 次，仍受全局额度限制。") }
      if let test = app.acceptance {
        let mode = app.workflow == nil ? "人工验收" : "Core 自动核验"
        Text(verbatim: "\(mode)  \(test.agent ?? "")  ·  \(test.field) = \(test.equals.label)")
      }
      ForEach(app.agents) { agent in
        VStack(alignment: .leading, spacing: 4) {
          Text(verbatim: "\(agent.name)  ·  \(agent.id)").font(Theme.font(12, .semibold))
          if let route = agent.route { Text(verbatim: "仅路线 " + route + " 会派发此任务") }
          if let rule = agent.when { Text(verbatim: "触发条件  \(rule.field) = \(rule.equals.label)") }
          if let prior = agent.after, !prior.isEmpty { Text(verbatim: "读取前序结果  " + prior.joined(separator: "、")) }
          Text(verbatim: agent.task).fixedSize(horizontal: false, vertical: true)
        }
        .padding(10).frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.purple, in: RoundedRectangle(cornerRadius: 8))
      }
      if let path = app.inputPath {
        Text("本地数据源写入路径").font(Theme.font(12, .semibold))
        Text(verbatim: path).textSelection(.enabled).font(.system(size: 11.5, design: .monospaced))
      } else if !app.installed {
        Text("安装后会创建专属观测文件。请复制文件路径，交给本机数据源写入新增记录。")
          .foregroundStyle(Theme.muted)
      }
      if app.localExecutionAvailable == false {
        Text("当前 Core 未开启本地执行。任务将保持排队，需在允许本地写入的模式下重启 Core。")
          .foregroundStyle(Theme.muted)
      }
      if app.installed, let path = app.localInputDir, !path.isEmpty {
        Text("本地工作流输入目录").font(Theme.font(12, .semibold))
        Text(verbatim: path).textSelection(.enabled).font(.system(size: 11.5, design: .monospaced))
        MarketPathButton(path: path, title: "复制输入目录")
      }
      Text(verbatim: "清单摘要  \(app.digest)").font(.system(size: 10.5, design: .monospaced))
        .foregroundStyle(Theme.muted).textSelection(.enabled)
    }
    .frame(maxWidth: .infinity, alignment: .leading)
    .fixedSize(horizontal: false, vertical: true)
  }
}

private struct MarketPathButton: View {
  let path: String
  var title = "复制观测文件路径"
  @State private var result: String?

  var body: some View {
    Button(result ?? title) {
      NSPasteboard.general.clearContents()
      result = NSPasteboard.general.setString(path, forType: .string) ? "已复制路径" : "复制失败，请重试"
    }
    .modifier(DeskPillStyle())
    .help(path)
    .task(id: result) {
      guard result != nil else { return }
      try? await Task.sleep(nanoseconds: 2_000_000_000)
      if !Task.isCancelled { result = nil }
    }
  }
}
