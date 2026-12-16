import Foundation
import SupaMecAPI

/// First-run setup state (/api/setup): whether onboarding shows, the missing-model banner, and model keys.
@MainActor
public final class OnboardingCoordinator: ObservableObject {
  public enum KeyResult: Equatable {
    case verified(String)
    case failed(String)
  }

  @Published public private(set) var state: SetupState?
  @Published public var presented = false
  @Published public var modelSheetOpen = false
  @Published public private(set) var busy = false
  @Published public private(set) var keyResult: KeyResult?
  @Published private var finishedFlag: Bool

  let connection: CoreConnection
  private let defaults: UserDefaults
  private var started = false
  private static let finishedKey = "onboarding.v1.finished"

  public init(connection: CoreConnection, defaults: UserDefaults = .standard) {
    self.connection = connection
    self.defaults = defaults
    finishedFlag = defaults.bool(forKey: Self.finishedKey)
  }

  public var finished: Bool { finishedFlag }

  /// After onboarding, a missing model comes back only as a non-modal banner.
  public var bannerVisible: Bool { finishedFlag && state?.models.ready == false && !modelSheetOpen }

  /// Loads the setup state once per launch, retrying while a freshly launched Core comes up.
  func start() async {
    guard !started else { return }
    started = true
    for attempt in 0..<5 {
      if await refresh() { break }
      try? await Task.sleep(for: .seconds(Double(2 << attempt)))
      if Task.isCancelled { return }
    }
    guard let state, !finishedFlag else { return }
    presented = !state.models.ready || state.connectors.connected == 0
  }

  @discardableResult
  func refresh() async -> Bool {
    guard let client = connection.client else { return false }
    do {
      state = try await client.send(CoreAPI.getSetup())
      return true
    } catch {
      return false
    }
  }

  /// Marks onboarding done, whether finished or skipped, so it never opens again.
  func finish() {
    defaults.set(true, forKey: Self.finishedKey)
    finishedFlag = true
    presented = false
  }

  func saveKey(provider: String, key: String) async {
    let trimmed = key.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let client = connection.client, !trimmed.isEmpty else { return }
    busy = true
    defer { busy = false }
    do {
      let next = try await client.send(CoreAPI.putModelKey(providerId: provider, PutModelKeyBody(apiKey: trimmed)), serverMessages: true)
      state = next
      keyResult = .verified("已验证，当前使用 \(providerName(next.models.activeProvider)) · \(next.models.model)")
    } catch CoreError.server(_, let message, let code) {
      let prefix = code == "key_rejected" ? "密钥未通过验证：" : code == "provider_unreachable" ? "暂时连不上服务商：" : ""
      keyResult = .failed(prefix + message)
    } catch {
      keyResult = .failed(coreFailureText(error))
    }
  }

  func removeKey(provider: String) async {
    guard let client = connection.client else { return }
    busy = true
    defer { busy = false }
    do {
      state = try await client.send(CoreAPI.deleteModelKey(providerId: provider), serverMessages: true)
      keyResult = nil
    } catch {
      keyResult = .failed(coreFailureText(error))
    }
  }
}

func providerName(_ id: String) -> String {
  switch id {
  case "openai": return "OpenAI"
  case "anthropic": return "Anthropic"
  case "openrouter": return "OpenRouter"
  case "ollama": return "Ollama"
  default: return id
  }
}
