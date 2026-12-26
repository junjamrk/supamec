import AppKit
import Foundation
import IOKit.pwr_mgt
import SupaMecAPI
import SwiftUI

/// Live Outbound Mode (`Observe Only` vs `Live Send`), High-Risk Channel Auto-Send,
/// Circuit-Breaker Thresholds, and Always-On Daemon (`launchd` login auto-start & keep-awake) (`E1`, `E6`, `B7`).
@MainActor
public final class NativeOutboundModeController: ObservableObject {
  public static let shared = NativeOutboundModeController()
  public static let liveWritesDefaultsKey = "supamec.core.liveWrites"
  public static let keepAwakeDefaultsKey = "supamec.core.keepAwake"

  @Published public private(set) var live: Bool
  @Published public private(set) var allowRiskAutoSend = false
  @Published public private(set) var riskWarning = ""
  @Published public private(set) var maxConsecutiveAutoSends = 5
  @Published public private(set) var maxConsecutiveFailures = 3
  @Published public private(set) var currentAutoSends = 0
  @Published public private(set) var currentFailures = 0
  @Published public private(set) var launchAtLogin = false
  @Published public private(set) var keepAwake = false
  @Published public private(set) var writerRestartPending = false
  @Published public private(set) var errorMessage: String?
  @Published public private(set) var busy = false

  private var sleepAssertionID: IOPMAssertionID = 0
  private var holdingAssertion = false
  private var terminationObserver: NSObjectProtocol?

  public init() {
    let envLive = ProcessInfo.processInfo.environment["MEC_CORE_MODE"] == "live"
    self.live = envLive || UserDefaults.standard.bool(forKey: Self.liveWritesDefaultsKey)
    let localKeepAwake = UserDefaults.standard.bool(forKey: Self.keepAwakeDefaultsKey)
    self.keepAwake = localKeepAwake
    if localKeepAwake {
      syncLocalKeepAwakeAssertion(true)
    }
    terminationObserver = NotificationCenter.default.addObserver(
      forName: NSApplication.willTerminateNotification, object: nil, queue: .main
    ) { [weak self] _ in
      MainActor.assumeIsolated {
        self?.releaseKeepAwakeAssertion()
      }
    }
  }

  private func ownedBundledCore(for client: CoreClient) -> BundledCore? {
    guard let shared = BundledCore.activeShared, shared.ownsProcess, shared.serves(client.baseURL) else {
      return nil
    }
    return shared
  }

  public func refresh(using client: CoreClient) async {
    let mode: JSONValue
    do {
      mode = try await client.send(CoreRequest<JSONValue>(method: .get, path: ["api", "outbound", "mode"]))
    } catch {
      errorMessage = error.localizedDescription
      return
    }
    async let settingsData = try? client.send(CoreRequest<JSONValue>(method: .get, path: ["api", "outbound", "settings"]))
    async let breakerData = try? client.send(CoreRequest<JSONValue>(method: .get, path: ["api", "outbound", "breaker"]))
    async let daemonData = try? client.send(CoreRequest<JSONValue>(method: .get, path: ["api", "sources", "daemon"]))

    let (risk, breaker, daemon) = await (settingsData, breakerData, daemonData)

    if case .bool(let isLive) = mode["liveWrites"] {
      live = isLive
    } else if let rawMode = mode["mode"]?.stringValue {
      live = (rawMode == "live")
    }

    if let owned = ownedBundledCore(for: client) {
      writerRestartPending = live && !owned.liveMode
    } else {
      writerRestartPending = false
    }

    if case .bool(let riskAllowed) = risk?["allowRiskAutoSend"] ?? mode["allowRiskAutoSend"] {
      allowRiskAutoSend = riskAllowed
    }
    riskWarning = risk?["warning"]?.stringValue ?? mode["warning"]?.stringValue ?? ""

    if case .number(let n) = mode["maxConsecutiveAutoSends"] {
      maxConsecutiveAutoSends = max(1, Int(n))
    }
    if case .number(let n) = mode["maxConsecutiveFailures"] {
      maxConsecutiveFailures = max(1, Int(n))
    }
    if case .number(let n) = breaker?["breaker"]?["consecutiveAutoSends"] { currentAutoSends = Int(n) }
    if case .number(let n) = breaker?["breaker"]?["consecutiveFailures"] { currentFailures = Int(n) }

    let daemonInstalled: Bool = {
      if case .bool(true) = daemon?["installed"] { return true }
      return false
    }()
    if case .bool(let loginOn) = daemon?["loaded"] ?? daemon?["installed"] {
      launchAtLogin = loginOn
    }
    if daemonInstalled, case .bool(let awakeOn) = daemon?["keepAwake"] {
      keepAwake = awakeOn
      UserDefaults.standard.set(awakeOn, forKey: Self.keepAwakeDefaultsKey)
      syncLocalKeepAwakeAssertion(awakeOn)
    } else {
      let localAwake = UserDefaults.standard.bool(forKey: Self.keepAwakeDefaultsKey)
      keepAwake = localAwake
      syncLocalKeepAwakeAssertion(localAwake)
    }
  }

  public func setLiveMode(_ nextLive: Bool, using client: CoreClient) async {
    guard !busy else { return }
    busy = true
    errorMessage = nil
    let previous = live
    defer { busy = false }
    let payload: JSONValue = .object([
      "mode": .string(nextLive ? "live" : "observe"),
      "liveWrites": .bool(nextLive),
    ])
    do {
      _ = try await client.send(CoreRequest<JSONValue>(method: .post, path: ["api", "outbound", "mode"], body: payload))
      live = nextLive
      if let owned = ownedBundledCore(for: client) {
        UserDefaults.standard.set(nextLive, forKey: Self.liveWritesDefaultsKey)
        writerRestartPending = nextLive && !owned.liveMode
      }
      await refresh(using: client)
      if live != nextLive { errorMessage = sessionText("outbound_mode_locked") }
    } catch {
      live = previous
      errorMessage = error.localizedDescription
    }
  }

  public func restartOwnedBundledCore(using client: CoreClient) async {
    guard !busy, let owned = ownedBundledCore(for: client) else { return }
    busy = true
    errorMessage = nil
    let desiredLive = live
    defer { busy = false }
    do {
      UserDefaults.standard.set(desiredLive, forKey: Self.liveWritesDefaultsKey)
      let launch = try await Task.detached(priority: .userInitiated) {
        try owned.restart(live: desiredLive)
      }.value
      let activeClient = try CoreClient(
        baseURL: launch.url,
        token: launch.token,
        configuration: client.sessionConfiguration
      )
      let payload: JSONValue = .object([
        "mode": .string(desiredLive ? "live" : "observe"),
        "liveWrites": .bool(desiredLive),
      ])
      _ = try await activeClient.send(
        CoreRequest<JSONValue>(method: .post, path: ["api", "outbound", "mode"], body: payload),
        serverMessages: true
      )
      writerRestartPending = false
      await refresh(using: activeClient)
    } catch {
      // Never clear writerRestartPending if restart or mode write fails.
      errorMessage = error.localizedDescription
    }
  }

  public func setRiskAutoSend(_ enabled: Bool, using client: CoreClient) async {
    guard !busy else { return }
    busy = true
    errorMessage = nil
    let previous = allowRiskAutoSend
    allowRiskAutoSend = enabled
    defer { busy = false }
    do {
      let body: JSONValue = .object(["allowRiskAutoSend": .bool(enabled)])
      _ = try await client.send(CoreRequest<JSONValue>(method: .post, path: ["api", "outbound", "settings"], body: body))
      await refresh(using: client)
    } catch {
      allowRiskAutoSend = previous
      errorMessage = error.localizedDescription
    }
  }

  public func saveBreakerThresholds(maxSends: Int, maxFailures: Int, using client: CoreClient) async {
    guard !busy else { return }
    busy = true
    errorMessage = nil
    defer { busy = false }
    let s = min(100, max(1, maxSends))
    let f = min(100, max(1, maxFailures))
    let body: JSONValue = .object([
      "maxConsecutiveAutoSends": .number(Double(s)),
      "maxConsecutiveFailures": .number(Double(f)),
    ])
    do {
      _ = try await client.send(CoreRequest<JSONValue>(method: .post, path: ["api", "outbound", "mode"], body: body))
      maxConsecutiveAutoSends = s
      maxConsecutiveFailures = f
      await refresh(using: client)
    } catch {
      errorMessage = error.localizedDescription
    }
  }

  public func setDaemonFlag(field: String, enabled: Bool, using client: CoreClient) async {
    guard !busy else { return }
    busy = true
    errorMessage = nil
    defer { busy = false }
    do {
      if field == "launchAtLogin" {
        let daemonBody: JSONValue = enabled
          ? .object(["action": .string("install"), "keepAwake": .bool(keepAwake)])
          : .object(["action": .string("uninstall")])
        _ = try await client.send(CoreRequest<JSONValue>(method: .post, path: ["api", "sources", "daemon"], body: daemonBody))
        launchAtLogin = enabled
      } else if field == "keepAwake" {
        keepAwake = enabled
        UserDefaults.standard.set(enabled, forKey: Self.keepAwakeDefaultsKey)
        syncLocalKeepAwakeAssertion(enabled)
        if launchAtLogin {
          _ = try await client.send(CoreRequest<JSONValue>(
            method: .post,
            path: ["api", "sources", "daemon"],
            body: JSONValue.object(["action": .string("install"), "keepAwake": .bool(enabled)])
          ))
        }
      }
      await refresh(using: client)
    } catch {
      errorMessage = error.localizedDescription
    }
  }

  public func releaseKeepAwakeAssertion() {
    syncLocalKeepAwakeAssertion(false)
  }

  private func syncLocalKeepAwakeAssertion(_ enabled: Bool) {
    if enabled && !holdingAssertion {
      let reason = "SupaMec Always-On Personal Agent" as CFString
      if IOPMAssertionCreateWithName(kIOPMAssertionTypePreventUserIdleSystemSleep as CFString,
                                     IOPMAssertionLevel(kIOPMAssertionLevelOn), reason, &sleepAssertionID) == kIOReturnSuccess {
        holdingAssertion = true
      }
    } else if !enabled && holdingAssertion {
      IOPMAssertionRelease(sleepAssertionID)
      sleepAssertionID = 0
      holdingAssertion = false
    }
  }
}

@MainActor
public struct NativeOutboundModePill: View {
  @State private var refused: String?
  let client: CoreClient?
  @ObservedObject private var controller = NativeOutboundModeController.shared

  public init(client: CoreClient?) {
    self.client = client
  }

  public var body: some View {
    let isLive = controller.live
    let pendingRestart = controller.writerRestartPending
    let dotColor = pendingRestart ? Color(rgb: 0xeaa825) : (isLive ? Color(rgb: 0x14b8a6) : Color(rgb: 0xeaa825))
    Button {
      guard let client else { return }
      Task {
        await controller.setLiveMode(!isLive, using: client)
        refused = controller.errorMessage
      }
    } label: {
      HStack(spacing: 6) {
        Circle().fill(dotColor).frame(width: 7, height: 7)
        Text(sessionText(isLive ? "outbound_mode_live" : "outbound_mode_observe"))
          .font(Theme.font(12, .semibold))
          .foregroundStyle(Theme.ink)
      }
      .padding(.horizontal, 11)
      .frame(height: 30)
      .background(Theme.surface, in: Capsule())
      .overlay(Capsule().stroke(dotColor.opacity(0.65), lineWidth: 1.2))
    }
    .buttonStyle(.plain)
    .disabled(client == nil || controller.busy)
    .help(sessionText(pendingRestart ? "outbound_writer_pending" : (isLive ? "outbound_mode_live_tip" : "outbound_mode_observe_tip")))
    .accessibilityIdentifier("outbound.mode.toggle")
    .alert(refused ?? "", isPresented: Binding(get: { refused != nil }, set: { if !$0 { refused = nil } })) {}
    .task(id: client?.baseURL) {
      if let client { await controller.refresh(using: client) }
    }
  }
}

@MainActor
struct NativeOutboundDaemonSettingsSection: View {
  let scope: NativeMarketScope
  @ObservedObject private var controller = NativeOutboundModeController.shared
  @State private var editingBreaker = false
  @State private var draftMaxSends = 5
  @State private var draftMaxFailures = 3

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      NativeMarketHeading(title: "outbound_mode_title")

      if let err = controller.errorMessage {
        NativeMarketFailure(message: err)
      }

      NativeMarketRow(
        symbol: controller.live ? "paperplane.fill" : "eye",
        title: sessionText("outbound_mode_title"),
        badge: NativeMarketPill(
          text: sessionText(controller.live ? "outbound_mode_live" : "outbound_mode_observe"),
          color: controller.writerRestartPending ? .orange : (controller.live ? .green : .orange)
        ),
        detail: sessionText(controller.live ? "outbound_mode_live_tip" : "outbound_mode_observe_tip"),
        notice: controller.writerRestartPending ? sessionText("outbound_writer_pending") : nil
      ) {
        if controller.writerRestartPending {
          Button(sessionText("outbound_restart_live_btn")) {
            Task { await controller.restartOwnedBundledCore(using: scope.client) }
          }
          .buttonStyle(.borderedProminent)
          .controlSize(.small)
          .accessibilityIdentifier("settings.outbound.restartLive")
        }
        Toggle("", isOn: Binding(
          get: { controller.live },
          set: { next in Task { await controller.setLiveMode(next, using: scope.client) } }
        ))
        .labelsHidden()
        .toggleStyle(.switch)
        .accessibilityIdentifier("settings.outbound.live")
      }

      NativeMarketRow(
        symbol: "bolt.shield",
        title: sessionText("outbound_risk_channel"),
        detail: sessionText("outbound_risk_channel_note"),
        meta: controller.riskWarning
      ) {
        Toggle("", isOn: Binding(
          get: { controller.allowRiskAutoSend },
          set: { next in Task { await controller.setRiskAutoSend(next, using: scope.client) } }
        ))
        .labelsHidden()
        .toggleStyle(.switch)
        .accessibilityIdentifier("settings.outbound.risk")
      }

      NativeMarketRow(
        symbol: "gauge.with.dots.needle.67percent",
        title: sessionText("outbound_breaker_title"),
        detail: "\(sessionText("outbound_breaker_sends")): \(controller.maxConsecutiveAutoSends) · \(sessionText("outbound_breaker_failures")): \(controller.maxConsecutiveFailures)",
        meta: sessionText("outbound_breaker_live_meta", [
          "auto": String(controller.currentAutoSends),
          "fail": String(controller.currentFailures),
        ])
      ) {
        Button(sessionText("setup_edit")) {
          draftMaxSends = controller.maxConsecutiveAutoSends
          draftMaxFailures = controller.maxConsecutiveFailures
          editingBreaker = true
        }
        .accessibilityIdentifier("settings.outbound.breaker")
      }

      NativeMarketRow(
        symbol: "power.circle",
        title: sessionText("outbound_daemon_login"),
        detail: sessionText("outbound_daemon_login_note")
      ) {
        Toggle("", isOn: Binding(
          get: { controller.launchAtLogin },
          set: { next in Task { await controller.setDaemonFlag(field: "launchAtLogin", enabled: next, using: scope.client) } }
        ))
        .labelsHidden()
        .toggleStyle(.switch)
        .accessibilityIdentifier("settings.outbound.login")
      }

      NativeMarketRow(
        symbol: "cup.and.saucer.fill",
        title: sessionText("outbound_daemon_awake"),
        detail: sessionText("outbound_daemon_awake_note")
      ) {
        Toggle("", isOn: Binding(
          get: { controller.keepAwake },
          set: { next in Task { await controller.setDaemonFlag(field: "keepAwake", enabled: next, using: scope.client) } }
        ))
        .labelsHidden()
        .toggleStyle(.switch)
        .accessibilityIdentifier("settings.outbound.awake")
      }
    }
    .disabled(controller.busy)
    .task { await controller.refresh(using: scope.client) }
    .sheet(isPresented: $editingBreaker) {
      NativeMarketSheet(title: sessionText("outbound_breaker_title"), busy: controller.busy, close: { editingBreaker = false }) {
        Stepper("\(sessionText("outbound_breaker_sends")): \(draftMaxSends)", value: $draftMaxSends, in: 1...100)
        Stepper("\(sessionText("outbound_breaker_failures")): \(draftMaxFailures)", value: $draftMaxFailures, in: 1...20)
      } footer: {
        Button(sessionText("outbound_breaker_save")) {
          Task {
            await controller.saveBreakerThresholds(maxSends: draftMaxSends, maxFailures: draftMaxFailures, using: scope.client)
            editingBreaker = false
          }
        }
        .buttonStyle(.borderedProminent)
      }
    }
  }
}
