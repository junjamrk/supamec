import SwiftUI
import SupaMecAPI

extension View {
  /// Presents first-run onboarding and the model-only setup sheet over the main window.
  public func supamecOnboarding(_ onboarding: OnboardingCoordinator) -> some View {
    modifier(OnboardingPresenter(onboarding: onboarding))
  }
}

private struct OnboardingPresenter: ViewModifier {
  @ObservedObject var onboarding: OnboardingCoordinator

  func body(content: Self.Content) -> some View {
    content
      .task { await onboarding.start() }
      .sheet(isPresented: $onboarding.presented) {
        OnboardingSheet(onboarding: onboarding)
      }
      .sheet(isPresented: $onboarding.modelSheetOpen) {
        ModelSetupSheet(onboarding: onboarding)
      }
  }
}

private struct ModelSetupSheet: View {
  @ObservedObject var onboarding: OnboardingCoordinator

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      Text("配置模型").font(Theme.font(16, .bold))
      ModelProviderForm(onboarding: onboarding)
      HStack {
        Spacer()
        Button("完成") { onboarding.modelSheetOpen = false }.keyboardShortcut(.defaultAction)
      }
    }
    .padding(22)
    .frame(width: 480)
  }
}

/// Shown above the stage while no model is usable after onboarding; never modal.
public struct ModelSetupBanner: View {
  @ObservedObject var onboarding: OnboardingCoordinator

  public init(onboarding: OnboardingCoordinator) { self.onboarding = onboarding }

  public var body: some View {
    if onboarding.bannerVisible {
      HStack(spacing: 10) {
        Image(systemName: "cpu").foregroundStyle(Theme.agent)
        Text("还没有可用的模型，Agent 暂时只能观察。").font(Theme.font(12.5)).foregroundStyle(Theme.ink)
        Button("配置模型") { onboarding.modelSheetOpen = true }
          .font(Theme.font(12, .semibold)).buttonStyle(.bordered).controlSize(.small)
      }
      .padding(.horizontal, 14).padding(.vertical, 8)
      .background(Theme.purple, in: Capsule())
      .overlay(Capsule().stroke(Theme.agent.opacity(0.25), lineWidth: 1))
      .padding(.top, 12)
    }
  }
}

private struct OnboardingSheet: View {
  private enum Step: Int, CaseIterable { case model, sources, defaults }
  @ObservedObject var onboarding: OnboardingCoordinator
  @State private var step = Step.model

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      HStack {
        Text("欢迎使用 SupaMec").font(Theme.font(18, .bold))
        Spacer()
        HStack(spacing: 5) {
          ForEach(Step.allCases, id: \.self) { item in
            Circle().fill(item == step ? Theme.agent : Theme.line).frame(width: 7, height: 7)
          }
        }
        Button("跳过") { onboarding.finish() }.buttonStyle(.borderless).foregroundStyle(Theme.muted)
      }
      Group {
        switch step {
        case .model:
          stepTitle("1 · 选择模型", "Agent 需要一个模型来理解消息和起草回复。")
          ModelProviderForm(onboarding: onboarding)
        case .sources:
          stepTitle("2 · 接入来源", "接入聊天和代码平台后，Agent 才能把分散的消息串成线索。")
          ScrollView { ConnectorMarketCard(connection: onboarding.connection) }.frame(maxHeight: 380)
        case .defaults:
          stepTitle("3 · 默认这样工作", "以后可以在「我 → 连接器 → 自主度矩阵」里逐项调整。")
          VStack(alignment: .leading, spacing: 10) {
            principle("desktopcomputer", "在这台 Mac 上的工作（整理、检索、起草）由 Agent 自行完成。")
            principle("paperplane", "任何离开这台 Mac 的动作，如发消息、发帖、推送代码、改日历，都会先问你。")
            principle("arrow.uturn.backward", "你随时可以撤回或纠正，Agent 会从纠正里学习，不需要你打标签。")
          }
          .coreCard()
        }
      }
      Spacer(minLength: 0)
      HStack {
        if step != .model {
          Button("上一步") { step = Step(rawValue: step.rawValue - 1) ?? .model }
        }
        Spacer()
        if step == .defaults {
          Button("开始使用") { onboarding.finish() }.keyboardShortcut(.defaultAction)
        } else {
          Button("下一步") { step = Step(rawValue: step.rawValue + 1) ?? .defaults }.keyboardShortcut(.defaultAction)
        }
      }
    }
    .padding(24)
    .frame(width: 560, height: 560)
    .onDisappear { onboarding.finish() }
  }

  private func stepTitle(_ title: String, _ detail: String) -> some View {
    VStack(alignment: .leading, spacing: 3) {
      Text(verbatim: title).font(Theme.font(14, .bold))
      CoreHintText(text: detail)
    }
  }

  private func principle(_ symbol: String, _ text: String) -> some View {
    Label { Text(verbatim: text).font(Theme.font(12.5)) } icon: { Image(systemName: symbol).foregroundStyle(Theme.green) }
  }
}

/// Provider status plus a verified key entry; shared by onboarding, the banner sheet and the Me hub card.
struct ModelProviderForm: View {
  @ObservedObject var onboarding: OnboardingCoordinator
  @State private var provider = ""
  @State private var key = ""

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      if let models = onboarding.state?.models {
        Text(verbatim: models.ready ? "模型已就绪：\(providerName(models.activeProvider)) · \(models.model)" : "还没有可用的模型。")
          .font(Theme.font(12.5, .semibold))
          .foregroundStyle(models.ready ? Theme.green : Theme.agent)
        ForEach(models.providers, id: \.id) { item in providerRow(item, active: models.ready && item.id == models.activeProvider) }
        let keyed = models.providers.filter { !$0.local }
        HStack(spacing: 8) {
          Picker("", selection: $provider) {
            ForEach(keyed, id: \.id) { Text(verbatim: providerName($0.id)).tag($0.id) }
          }
          .labelsHidden()
          .frame(width: 130)
          SecureField("粘贴 API Key", text: $key).textFieldStyle(.roundedBorder)
          Button("验证并保存") {
            Task {
              await onboarding.saveKey(provider: provider, key: key)
              if case .verified? = onboarding.keyResult { key = "" }
            }
          }
          .disabled(onboarding.busy || provider.isEmpty || key.trimmingCharacters(in: .whitespaces).isEmpty)
        }
        .onAppear { if provider.isEmpty { provider = keyed.first?.id ?? "" } }
        if onboarding.busy { ProgressView().controlSize(.small) }
        switch onboarding.keyResult {
        case .verified(let text)?: Text(verbatim: text).font(Theme.font(11.5)).foregroundStyle(Theme.green)
        case .failed(let text)?: Text(verbatim: text).font(Theme.font(11.5)).foregroundStyle(Theme.agent)
        case nil: EmptyView()
        }
        CoreHintText(text: "在本机运行 Ollama 服务时无需密钥，SupaMec 会直接使用它。密钥只保存在本机 Vault，保存前会先向服务商验证。")
      } else {
        CoreHintText(text: "正在连接本机 Core…")
      }
    }
    .task { await onboarding.refresh() }
  }

  private func providerRow(_ item: SetupState.Models.Provider, active: Bool) -> some View {
    HStack(spacing: 6) {
      Text(verbatim: providerName(item.id)).font(Theme.font(12, .semibold)).frame(width: 90, alignment: .leading)
      if active { Badge(text: "使用中", foreground: Theme.green, background: Color(rgb: 0xe8f3ec)) }
      if item.local { Badge(text: "本机 · 无需密钥", foreground: Theme.muted, background: Color.black.opacity(0.05)) }
      if item.keyStored { Badge(text: "已保存密钥", foreground: Theme.muted, background: Color.black.opacity(0.05)) }
      if item.envKey { Badge(text: "来自环境变量", foreground: Theme.muted, background: Color.black.opacity(0.05)) }
      Spacer()
      if item.keyStored {
        Button("移除密钥") { Task { await onboarding.removeKey(provider: item.id) } }
          .font(Theme.font(11)).buttonStyle(.borderless).foregroundStyle(Theme.agent)
          .disabled(onboarding.busy)
      }
    }
  }
}

/// Me hub → Connectors: change or remove model keys after onboarding.
struct ModelProviderCard: View {
  let onboarding: OnboardingCoordinator

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      Text("模型服务商 (/api/setup)").font(Theme.font(13, .bold))
      ModelProviderForm(onboarding: onboarding)
    }
    .coreCard()
  }
}
