import AppKit
import CoreGraphics
import SwiftUI
import UniformTypeIdentifiers

// MARK: - Live Synced Owner & Assistant Avatar Views

public struct SuperOwnerAvatarPreview: View {
  let profile: SuperProfile
  let overrideImage: NSImage?
  let size: CGFloat

  public init(profile: SuperProfile, overrideImage: NSImage? = nil, size: CGFloat) {
    self.profile = profile
    self.overrideImage = overrideImage
    self.size = size
  }

  public var body: some View {
    Group {
      if let img = overrideImage {
        Image(nsImage: img)
          .resizable()
          .interpolation(.high)
          .scaledToFill()
      } else if profile.avatarKind == .preset {
        LinearGradient(
          colors: profile.avatarPreset.colors,
          startPoint: .topLeading,
          endPoint: .bottomTrailing
        )
        .overlay {
          Text(verbatim: monogramText)
            .font(Theme.font(monogramSize, .bold))
            .foregroundStyle(.white)
        }
      } else {
        SuperImageHelper.color(hex: profile.avatarColorHex)
          .overlay {
            Text(verbatim: monogramText)
              .font(Theme.font(monogramSize, .bold))
              .foregroundStyle(.white)
          }
      }
    }
    .frame(width: size, height: size)
    .clipShape(Circle())
    .accessibilityHidden(true)
  }

  private var monogramText: String {
    let raw = profile.avatarText.trimmingCharacters(in: .whitespacesAndNewlines)
    if !raw.isEmpty { return String(raw.prefix(2)) }
    let fallback = profile.name.trimmingCharacters(in: .whitespacesAndNewlines)
    return fallback.isEmpty ? "我" : String(fallback.prefix(1))
  }

  private var monogramSize: CGFloat {
    let count = monogramText.count
    let factor: CGFloat = count >= 2 ? 0.34 : 0.42
    return max(10, size * factor)
  }
}

public struct SuperOwnerAvatarView: View {
  @ObservedObject var store: SuperAgentStore
  let size: CGFloat

  public init(store: SuperAgentStore, size: CGFloat) {
    self.store = store
    self.size = size
  }

  public var body: some View {
    let _ = store.avatarVersion
    SuperOwnerAvatarPreview(
      profile: store.profile,
      overrideImage: store.ownerAvatarImage(),
      size: size
    )
  }
}

public struct SuperAssistantAvatarPreview: View {
  let profile: SuperProfile
  let overrideImage: NSImage?
  let size: CGFloat

  public init(profile: SuperProfile, overrideImage: NSImage? = nil, size: CGFloat) {
    self.profile = profile
    self.overrideImage = overrideImage
    self.size = size
  }

  public var body: some View {
    if let img = overrideImage {
      Image(nsImage: img)
        .resizable()
        .interpolation(.high)
        .scaledToFill()
        .frame(width: size, height: size)
        .clipShape(Circle())
        .accessibilityHidden(true)
    } else {
      DeskAssetAvatar(
        assetName: profile.assistantAvatarAsset,
        label: profile.assistantName,
        color: Theme.agent,
        size: size
      )
    }
  }
}

public struct SuperAssistantAvatarView: View {
  @ObservedObject var store: SuperAgentStore
  let size: CGFloat

  public init(store: SuperAgentStore, size: CGFloat) {
    self.store = store
    self.size = size
  }

  public var body: some View {
    let _ = store.avatarVersion
    SuperAssistantAvatarPreview(
      profile: store.profile,
      overrideImage: store.assistantAvatarImage(),
      size: size
    )
  }
}

// MARK: - Single-Active Hover Sprite Sheet Player (120ms debounce, max 2 loops)

@MainActor
final class SpritePlayerCoordinator: ObservableObject {
  @Published private(set) var activeRuntimeId: String?
  @Published private(set) var frameIndex: Int = 0
  private var pendingTask: Task<Void, Never>?
  private var playTask: Task<Void, Never>?
  private var resignObserver: NSObjectProtocol?

  init() {
    resignObserver = NotificationCenter.default.addObserver(
      forName: NSApplication.didResignActiveNotification,
      object: NSApp,
      queue: .main
    ) { [weak self] _ in
      Task { @MainActor in self?.stopAll() }
    }
  }

  deinit {
    if let resignObserver { NotificationCenter.default.removeObserver(resignObserver) }
  }

  func hoverChanged(runtimeId: String, preset: CliPreset, inside: Bool, reduceMotion: Bool) {
    guard preset.hasHoverSprite else { return }
    if !inside {
      if activeRuntimeId == runtimeId { stopAll() }
      else { pendingTask?.cancel(); pendingTask = nil }
      return
    }
    guard !reduceMotion else {
      stopAll()
      return
    }
    pendingTask?.cancel()
    pendingTask = Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: 120_000_000)
      guard let self, !Task.isCancelled else { return }
      self.startLoop(runtimeId: runtimeId, preset: preset)
    }
  }

  private func startLoop(runtimeId: String, preset: CliPreset) {
    playTask?.cancel()
    activeRuntimeId = runtimeId
    frameIndex = 0
    let totalFrames = max(1, preset.frameCount)
    let maxTicks = totalFrames * 2
    let intervalNs = UInt64((1.0 / max(1.0, preset.fps)) * 1_000_000_000)
    playTask = Task { @MainActor [weak self] in
      for tick in 1...maxTicks {
        try? await Task.sleep(nanoseconds: intervalNs)
        guard let self, !Task.isCancelled, self.activeRuntimeId == runtimeId else { return }
        self.frameIndex = tick % totalFrames
      }
      if self?.activeRuntimeId == runtimeId {
        self?.frameIndex = 0
        self?.activeRuntimeId = nil
      }
    }
  }

  func stopAll() {
    pendingTask?.cancel()
    pendingTask = nil
    playTask?.cancel()
    playTask = nil
    activeRuntimeId = nil
    frameIndex = 0
  }
}

private enum SpriteSheetCache {
  private static var staticCache: [String: CGImage] = [:]
  private static var frameCache: [String: [CGImage]] = [:]

  static func resourceURL(fileName: String) -> URL? {
    if let url = Bundle.main.resourceURL?.appendingPathComponent("sprites").appendingPathComponent(fileName),
       FileManager.default.fileExists(atPath: url.path) {
      return url
    }
    if let bundleURL = Bundle.main.resourceURL?.appendingPathComponent("SupaMecMac_SupaMecClient.bundle"),
       let sub = Bundle(url: bundleURL)?.resourceURL?.appendingPathComponent("sprites").appendingPathComponent(fileName),
       FileManager.default.fileExists(atPath: sub.path) {
      return sub
    }
    return nil
  }

  static func loadCG(_ fileName: String) -> CGImage? {
    if let hit = staticCache[fileName] { return hit }
    guard let url = resourceURL(fileName: fileName),
          let nsImg = NSImage(contentsOf: url),
          let cg = nsImg.cgImage(forProposedRect: nil, context: nil, hints: nil) else { return nil }
    staticCache[fileName] = cg
    return cg
  }

  static func frames(for preset: CliPreset) -> [CGImage] {
    let key = preset.rawValue
    if let hit = frameCache[key] { return hit }
    guard let sheet = loadCG("\(key)-sheet.png") else { return [] }
    let count = max(1, preset.frameCount)
    let fw = sheet.width / count
    let fh = sheet.height
    guard fw > 0, fh > 0 else { return [] }
    var out: [CGImage] = []
    out.reserveCapacity(count)
    for i in 0..<count {
      if let cropped = sheet.cropping(to: CGRect(x: i * fw, y: 0, width: fw, height: fh)) {
        out.append(cropped)
      }
    }
    frameCache[key] = out
    return out
  }
}

struct CliSpriteIconView: View {
  let preset: CliPreset
  let size: CGFloat
  var runtimeId: String? = nil
  var coordinator: SpritePlayerCoordinator? = nil
  var reduceMotion: Bool = false
  var muted: Bool = false

  var body: some View {
    Group {
      if preset == .opencode {
        openCodeMark
      } else if preset == .custom {
        Image(systemName: "terminal")
          .font(.system(size: size * 0.56, weight: .semibold))
          .foregroundStyle(Theme.ink)
      } else if let cg = currentSpriteImage {
        Image(decorative: cg, scale: 2.0)
          .resizable()
          .interpolation(preset.isPixelSprite ? .none : .high)
          .scaledToFit()
      } else {
        DeskAssetAvatar(
          assetName: preset.rawValue,
          label: preset.defaultName,
          color: preset == .claude ? Color(rgb: 0xc86442) : Theme.agent,
          size: size,
          cornerRadius: size * 0.25
        )
      }
    }
    .frame(width: size, height: size)
    .saturation(muted ? 0.15 : 1.0)
    .opacity(muted ? 0.48 : 1.0)
    .accessibilityHidden(true)
  }

  private var currentSpriteImage: CGImage? {
    if !reduceMotion, let runtimeId, let coordinator,
       coordinator.activeRuntimeId == runtimeId {
      let frames = SpriteSheetCache.frames(for: preset)
      if !frames.isEmpty {
        return frames[coordinator.frameIndex % frames.count]
      }
    }
    return SpriteSheetCache.loadCG("\(preset.rawValue)-cut.png")
  }

  /// Crisp geometric OpenCode mark matching the approved 4B dock icon.
  private var openCodeMark: some View {
    let corner = max(3, size * 0.22)
    let stroke = max(1.6, size * 0.115)
    return ZStack {
      RoundedRectangle(cornerRadius: corner, style: .continuous)
        .strokeBorder(Color(rgb: 0x141414), lineWidth: stroke)
        .padding(size * 0.08)
      VStack(spacing: size * 0.07) {
        RoundedRectangle(cornerRadius: max(1, size * 0.04))
          .fill(Color(rgb: 0x141414))
          .frame(width: size * 0.42, height: max(1.6, size * 0.09))
        RoundedRectangle(cornerRadius: max(1.5, size * 0.06))
          .fill(Theme.agent)
          .frame(width: size * 0.36, height: size * 0.26)
      }
    }
  }
}

struct EnforcementMicroPill: View {
  let level: EnforcementLevel

  var body: some View {
    let fg: Color
    let bg: Color
    switch level {
    case .hard:
      fg = Theme.ink
      bg = Color(rgb: 0xededf0)
    case .approval:
      fg = Color(rgb: 0x9a5b13)
      bg = Color(rgb: 0xfef6e7)
    case .prompt:
      fg = Theme.muted
      bg = .clear
    }
    return Text(verbatim: level.rawValue)
      .font(.system(size: 9.5, weight: .semibold, design: .monospaced))
      .foregroundStyle(fg)
      .padding(.horizontal, 6)
      .frame(height: 17)
      .background(bg, in: Capsule())
      .overlay {
        if level == .prompt {
          Capsule().strokeBorder(Theme.muted.opacity(0.45), style: StrokeStyle(lineWidth: 1, dash: [2.5, 2]))
        }
      }
      .help(level.tooltip)
      .fixedSize()
  }
}

// MARK: - 4B Warm Pastel Left Runtime Dock (64px expanded, 4px edge collapsed)

public struct SuperAgentRuntimeDock: View {
  @ObservedObject var store: SuperAgentStore
  let reduceMotion: Bool
  let onReturnNormal: () -> Void

  @StateObject private var spritePlayer = SpritePlayerCoordinator()
  @State private var stripHover = false
  @State private var gearHover = false
  @State private var spinPhase: Double = 0
  @State private var pulsePhase: Bool = false

  public init(store: SuperAgentStore, reduceMotion: Bool, onReturnNormal: @escaping () -> Void) {
    self.store = store
    self.reduceMotion = reduceMotion
    self.onReturnNormal = onReturnNormal
  }

  public var body: some View {
    if store.dockCollapsed {
      Button {
        withAnimation(reduceMotion ? nil : .easeOut(duration: 0.16)) {
          store.dockCollapsed = false
        }
      } label: {
        Rectangle()
          .fill(store.dockEdgeColor())
          .frame(width: stripHover ? 8 : 4)
          .frame(maxHeight: .infinity)
          .contentShape(Rectangle())
      }
      .buttonStyle(.plain)
      .onHover { stripHover = $0 }
      .help("展开左侧运行时轨 (⌘⇧B)")
      .accessibilityLabel("展开左侧运行时轨")
    } else {
      expandedDock
        .frame(width: 64)
        .onAppear {
          if !reduceMotion {
            withAnimation(.linear(duration: 2.2).repeatForever(autoreverses: false)) { spinPhase = 360 }
            withAnimation(.easeInOut(duration: 1.2).repeatForever(autoreverses: true)) { pulsePhase = true }
          }
        }
        .onChange(of: reduceMotion) { reduced in
          if reduced { spritePlayer.stopAll() }
        }
    }
  }

  private var expandedDock: some View {
    VStack(spacing: 0) {
      Color.clear.frame(height: 36)

      ScrollView(.vertical, showsIndicators: false) {
        VStack(spacing: 0) {
          ForEach(Array(visibleHostGroups.enumerated()), id: \.element.host.id) { idx, group in
            if idx > 0 {
              Rectangle()
                .fill(Color.black.opacity(0.09))
                .frame(width: 28, height: 1)
                .padding(.vertical, 8)
            }
            Text(verbatim: group.host.shortLabel)
              .font(Theme.font(10, .semibold))
              .foregroundStyle(Color(rgb: 0x7c7880))
              .lineLimit(1)
              .padding(.bottom, 6)

            VStack(spacing: 9) {
              ForEach(group.runtimes) { rt in
                DockRuntimeSlot(
                  runtime: rt,
                  host: group.host,
                  store: store,
                  spritePlayer: spritePlayer,
                  reduceMotion: reduceMotion,
                  spinPhase: spinPhase,
                  pulsePhase: pulsePhase
                )
              }
            }
          }

          Rectangle()
            .fill(Color.black.opacity(0.09))
            .frame(width: 28, height: 1)
            .padding(.top, 11)
            .padding(.bottom, 9)

          Button {
            store.addCliOpen = true
          } label: {
            Image(systemName: "plus")
              .font(.system(size: 16, weight: .light))
              .foregroundStyle(Color(rgb: 0x5c5863))
              .frame(width: 40, height: 40)
              .background(Color.white.opacity(0.45), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
              .overlay(
                RoundedRectangle(cornerRadius: 11, style: .continuous)
                  .strokeBorder(Color(rgb: 0xa59da5), style: StrokeStyle(lineWidth: 1, dash: [3, 2]))
              )
              .contentShape(RoundedRectangle(cornerRadius: 11, style: .continuous))
          }
          .buttonStyle(.plain)
          .help("接入本机 CLI 或远程主机")
          .accessibilityLabel("接入本机 CLI 或远程主机")
        }
        .frame(maxWidth: .infinity)
        .padding(.bottom, 12)
      }

      Spacer(minLength: 8)

      // Bottom rail: crisp wireframe Settings gear -> thin divider -> single circular Owner Avatar ("我").
      VStack(spacing: 10) {
        Button {
          store.openSettings(tab: .general)
        } label: {
          Image(systemName: "gearshape")
            .font(.system(size: 18, weight: .regular))
            .foregroundStyle(store.settingsOpen ? Theme.ink : Color(rgb: 0x4b4752))
            .rotationEffect(.degrees(gearHover && !reduceMotion ? 28 : 0))
            .animation(reduceMotion ? nil : .easeOut(duration: 0.22), value: gearHover)
            .frame(width: 36, height: 36)
            .background(
              (gearHover || store.settingsOpen) ? Color.white.opacity(0.65) : .clear,
              in: RoundedRectangle(cornerRadius: 10, style: .continuous)
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .onHover { gearHover = $0 }
        .help("软件设置 (⌘,)")
        .accessibilityLabel("软件设置")

        Rectangle()
          .fill(Color.black.opacity(0.11))
          .frame(width: 26, height: 1)

        let meActive = store.route == .me
        Button {
          withAnimation(reduceMotion ? nil : .easeOut(duration: 0.16)) {
            if meActive {
              store.exitMe()
              if store.route == .normal { onReturnNormal() }
            } else {
              store.openMe()
            }
          }
        } label: {
          ZStack {
            SuperOwnerAvatarView(store: store, size: 36)
              .overlay {
                if meActive {
                  Circle().stroke(.white, lineWidth: 2).padding(-1)
                  Circle().stroke(Theme.ink, lineWidth: 2).padding(-3)
                }
              }
          }
          .frame(width: 64, height: 42)
          .overlay(alignment: .leading) {
            if meActive {
              Capsule().fill(Theme.ink).frame(width: 4, height: 22).offset(x: 1)
            }
          }
          .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .help("\(store.profile.name) · Super Agent 空间 (⌘0)，右键换头像")
        .accessibilityLabel("我")
        .contextMenu {
          Button("更换头像与资料…") { store.openProfile(tab: .me) }
          Button("定制助手形象…") { store.openProfile(tab: .assistant) }
          Divider()
          Button(meActive ? "返回日常工作区" : "打开「我」空间 (⌘0)") { store.toggleMe() }
          Button("Vault 凭证保险箱") { store.openSettings(tab: .vault) }
          Button("软件设置 (⌘,)") { store.openSettings(tab: .general) }
          Divider()
          Button("折叠左侧运行时轨 (⌘⇧B)") { store.dockCollapsed = true }
        }
      }
      .padding(.bottom, 14)
    }
    .background(Theme.rail)
    .overlay(alignment: .trailing) {
      Rectangle().fill(Color.black.opacity(0.055)).frame(width: 1)
    }
  }

  private var visibleHostGroups: [(host: SuperHost, runtimes: [SuperRuntime])] {
    store.hosts.compactMap { h in
      let list = store.runtimes.filter { $0.hostId == h.id && !$0.hidden }
      return list.isEmpty ? nil : (h, list)
    }
  }
}

private struct DockRuntimeSlot: View {
  let runtime: SuperRuntime
  let host: SuperHost
  @ObservedObject var store: SuperAgentStore
  @ObservedObject var spritePlayer: SpritePlayerCoordinator
  let reduceMotion: Bool
  let spinPhase: Double
  let pulsePhase: Bool

  @State private var hovering = false
  @State private var isDropTarget = false
  @State private var showTelemetry = false
  @State private var hoverTask: Task<Void, Never>?

  private var sessions: [SuperSession] { store.sessions(for: runtime.id) }
  private var activeCount: Int { store.activeCount(for: runtime.id) }
  private var hasBlocked: Bool { sessions.contains { $0.status == .blocked || $0.ptyNeedsOtp } }
  private var hasWorking: Bool { sessions.contains { $0.status == .working } }
  private var isSelected: Bool {
    switch store.route {
    case .runtime(let id): return id == runtime.id
    case .session(let sid): return sessions.contains { $0.id == sid }
    default: return false
    }
  }

  private var ledColor: Color {
    if runtime.auth == .offline { return Color(rgb: 0xc4c4c9) }
    if hasBlocked || runtime.auth == .loginRequired { return Color(rgb: 0xd4892a) }
    if hasWorking { return Theme.agent }
    return Theme.green
  }

  var body: some View {
    Button {
      hoverTask?.cancel()
      showTelemetry = false
      withAnimation(reduceMotion ? nil : .easeOut(duration: 0.14)) {
        if let blocked = sessions.first(where: { $0.status == .blocked }) {
          store.openSession(blocked.id)
        } else {
          store.openRuntime(runtime.id)
        }
      }
    } label: {
      ZStack {
        ZStack {
          let activeDrop = isDropTarget && runtime.auth == .ok
          RoundedRectangle(cornerRadius: 11, style: .continuous)
            .fill(activeDrop ? Color(rgb: 0xfdece8) : Color.white.opacity(runtime.auth == .offline ? 0.72 : 0.96))
            .shadow(color: .black.opacity((hovering || activeDrop) ? 0.1 : 0.045), radius: (hovering || activeDrop) ? 6 : 2, y: 1)

          if activeDrop {
            RoundedRectangle(cornerRadius: 11, style: .continuous)
              .strokeBorder(Theme.agent, style: StrokeStyle(lineWidth: 1.9, dash: [4, 2.5]))
          } else if hasBlocked {
            RoundedRectangle(cornerRadius: 11, style: .continuous)
              .strokeBorder(
                Color(rgb: 0xd4892a).opacity(reduceMotion ? 0.95 : (pulsePhase ? 0.95 : 0.42)),
                lineWidth: 1.8
              )
          } else if isSelected {
            RoundedRectangle(cornerRadius: 11, style: .continuous)
              .strokeBorder(Theme.ink, lineWidth: 1.7)
          } else {
            RoundedRectangle(cornerRadius: 11, style: .continuous)
              .strokeBorder(Color.black.opacity(hovering ? 0.16 : 0.075), lineWidth: 1)
          }

          if hasWorking && !reduceMotion {
            Circle()
              .trim(from: 0, to: 0.3)
              .stroke(Theme.agent.opacity(0.65), style: StrokeStyle(lineWidth: 1.8, lineCap: .round))
              .frame(width: 34, height: 34)
              .rotationEffect(.degrees(spinPhase))
          }

          CliSpriteIconView(
            preset: runtime.preset,
            size: 26,
            runtimeId: runtime.id,
            coordinator: spritePlayer,
            reduceMotion: reduceMotion,
            muted: runtime.auth == .offline
          )
        }
        .frame(width: 40, height: 40)
        .scaleEffect((isDropTarget && runtime.auth == .ok) && !reduceMotion ? 1.09 : (hovering && !reduceMotion ? 1.04 : 1.0))
        .animation(reduceMotion ? nil : .easeOut(duration: 0.14), value: hovering)
        .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: isDropTarget)
        .overlay(alignment: .bottomTrailing) {
          Circle()
            .fill(ledColor)
            .frame(width: 9, height: 9)
            .overlay(Circle().stroke(.white, lineWidth: 1.6))
            .offset(x: 2, y: 2)
        }
        .overlay(alignment: .topTrailing) {
          if activeCount > 0 {
            Text(verbatim: "\(activeCount)")
              .font(.system(size: 9.5, weight: .bold))
              .foregroundStyle(.white)
              .padding(.horizontal, 4)
              .frame(minWidth: 16, minHeight: 16)
              .background(Theme.agent, in: Capsule())
              .overlay(Capsule().stroke(.white, lineWidth: 1.3))
              .offset(x: 5, y: -5)
          }
        }
      }
      .frame(width: 64, height: 42)
      .overlay(alignment: .leading) {
        if isSelected {
          Capsule().fill(Theme.ink).frame(width: 4, height: 24).offset(x: 1)
        }
      }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
    .onHover { inside in
      hovering = inside
      spritePlayer.hoverChanged(runtimeId: runtime.id, preset: runtime.preset, inside: inside, reduceMotion: reduceMotion)
      hoverTask?.cancel()
      if inside {
        hoverTask = Task { @MainActor in
          try? await Task.sleep(nanoseconds: 450_000_000)
          if !Task.isCancelled && hovering {
            showTelemetry = true
          }
        }
      } else {
        hoverTask = Task { @MainActor in
          try? await Task.sleep(nanoseconds: 140_000_000)
          if !Task.isCancelled && !hovering {
            showTelemetry = false
          }
        }
      }
    }
    .onDrop(of: [.plainText], isTargeted: $isDropTarget) { providers in
      guard let provider = providers.first else { return false }
      let targetId = runtime.id
      _ = provider.loadObject(ofClass: NSString.self) { reading, _ in
        guard let raw = reading as? String,
              let epId = SuperAgentStore.parseDraggedEpisodeId(raw) else { return }
        Task { @MainActor in
          store.requestDispatch(runtimeId: targetId, episodeId: epId)
        }
      }
      return true
    }
    .popover(isPresented: $showTelemetry, arrowEdge: .trailing) {
      telemetryPopover
    }
    .contextMenu {
      Button("打开运行时与新建会话") { store.openRuntime(runtime.id) }
      Button("在系统终端打开 >_") {
        store.openInSystemTerminal(cwd: runtime.recentCwds.first ?? "~", sshTarget: host.sshTarget)
      }
      if let path = runtime.binaryPath {
        Button("复制可执行路径") {
          NSPasteboard.general.clearContents()
          NSPasteboard.general.setString(path, forType: .string)
          store.showToast("已复制 \(path)")
        }
      }
      Divider()
      Button("设为在线") { store.toggleRuntimeAuth(runtime.id, auth: .ok) }
      Button("模拟需要登录") { store.toggleRuntimeAuth(runtime.id, auth: .loginRequired) }
      Button("模拟离线") { store.toggleRuntimeAuth(runtime.id, auth: .offline) }
      Divider()
      Button("从左侧轨隐藏") { store.toggleRuntimeHidden(runtime.id) }
    }
  }

  private var telemetryPopover: some View {
    VStack(alignment: .leading, spacing: 9) {
      HStack(spacing: 8) {
        CliSpriteIconView(preset: runtime.preset, size: 22, reduceMotion: true)
        VStack(alignment: .leading, spacing: 1) {
          HStack(spacing: 5) {
            Text(verbatim: runtime.name).font(Theme.font(13, .bold))
            Text(verbatim: runtime.version)
              .font(.system(size: 10.5, design: .monospaced))
              .foregroundStyle(Theme.muted)
          }
          Text(verbatim: "\(host.label) · \(host.latencyMs)ms · \(runtime.channel.rawValue.uppercased())")
            .font(Theme.font(11))
            .foregroundStyle(Theme.muted)
        }
        Spacer(minLength: 6)
        Badge(
          text: runtime.auth == .ok ? "在线" : runtime.auth == .loginRequired ? "需登录" : "离线",
          foreground: runtime.auth == .ok ? Theme.green : runtime.auth == .loginRequired ? Color(rgb: 0x9a5b13) : Theme.muted,
          background: runtime.auth == .ok ? Color(rgb: 0xe8f3ec) : runtime.auth == .loginRequired ? Color(rgb: 0xfef6e7) : Color(rgb: 0xf2f2f5)
        )
      }

      if runtime.detectedOnDisk, let bin = runtime.binaryPath {
        Text(verbatim: "本机已探测：\(bin)")
          .font(.system(size: 10, design: .monospaced))
          .foregroundStyle(Theme.green)
          .lineLimit(1)
          .truncationMode(.middle)
          .padding(.horizontal, 8).padding(.vertical, 4)
          .background(Color(rgb: 0xe8f3ec), in: RoundedRectangle(cornerRadius: 6))
      } else if let hint = runtime.authHint {
        Text(verbatim: hint)
          .font(Theme.font(11))
          .foregroundStyle(Theme.muted)
      }

      HStack(spacing: 6) {
        ForEach(runtime.capabilities.prefix(3)) { cap in
          EnforcementMicroPill(level: cap.enforcement)
        }
        Spacer()
        Text(verbatim: "Session \(sessions.count)")
          .font(.system(size: 10.5, design: .monospaced))
          .foregroundStyle(Theme.muted)
      }

      let worktrees = sessions.compactMap(\.worktree)
      if !worktrees.isEmpty {
        VStack(alignment: .leading, spacing: 2) {
          ForEach(worktrees.prefix(2), id: \.branch) { wt in
            Text(verbatim: "wt · \(wt.branch)")
              .font(.system(size: 10.5, design: .monospaced))
              .foregroundStyle(Theme.agent)
              .lineLimit(1)
          }
        }
      }

      Divider()
      HStack(spacing: 8) {
        Button("新建会话") {
          showTelemetry = false
          store.openRuntime(runtime.id)
        }
        .font(Theme.font(11.5, .semibold))
        .foregroundStyle(.white)
        .padding(.horizontal, 11).frame(height: 25)
        .background(Theme.ink, in: Capsule())

        Button("终端 >_") {
          showTelemetry = false
          store.openInSystemTerminal(cwd: runtime.recentCwds.first ?? "~", sshTarget: host.sshTarget)
        }
        .font(.system(size: 11, weight: .medium, design: .monospaced))
        .foregroundStyle(Theme.ink)
        .padding(.horizontal, 10).frame(height: 25)
        .background(Color(rgb: 0xf2f2f5), in: Capsule())
      }
    }
    .padding(13)
    .frame(width: 268)
    .background(.white)
    .foregroundStyle(Theme.ink)
    .buttonStyle(.plain)
  }
}

// MARK: - Normal Sidebar "活跃 Session" Section (Replaces duplicate static worker rows)

public struct SuperAgentSidebarSessions: View {
  @ObservedObject var store: SuperAgentStore
  let reduceMotion: Bool

  public init(store: SuperAgentStore, reduceMotion: Bool) {
    self.store = store
    self.reduceMotion = reduceMotion
  }

  public var body: some View {
    let activeTotal = store.workingSessionsCount + store.blockedSessionsCount
    let activeHarnessCount = store.harnessSessions.filter { $0.state == .running || $0.state == .blocked }.count
    VStack(alignment: .leading, spacing: 5) {
      HStack {
        Text(verbatim: (activeTotal + activeHarnessCount) > 0 ? "活跃 Session · \(activeTotal + activeHarnessCount)" : "活跃 Session")
          .font(Theme.font(11.5, .semibold))
          .foregroundStyle(Theme.muted)
        Spacer()
        Button {
          withAnimation(reduceMotion ? nil : .easeOut(duration: 0.16)) {
            store.openMe(section: .skills)
          }
        } label: {
          Text(verbatim: "Agent 库 (\(store.specs.count))")
            .font(Theme.font(11.5, .semibold))
            .foregroundStyle(Theme.agent)
        }
        .buttonStyle(.plain)
      }
      .padding(.horizontal, 10)
      .padding(.top, 11)
      .padding(.bottom, 2)

      if !store.harnessRuns.isEmpty {
        ForEach(store.harnessRuns.prefix(3)) { run in
          harnessRunSidebarHeader(run)
          let runSessions = store.harnessSessions.filter { $0.runId == run.runId }
          ForEach(runSessions.prefix(4)) { hs in
            harnessSessionRow(hs)
          }
        }
      }

      ForEach(store.sessions.prefix(6)) { sess in
        sessionRow(sess)
      }
    }
  }

  private func harnessRunSidebarHeader(_ run: HarnessRun) -> some View {
    HStack(spacing: 6) {
      HarnessStateBadge(state: run.state)
      Text(verbatim: run.title.isEmpty ? run.runId : run.title)
        .font(Theme.font(11.5, .bold))
        .foregroundStyle(Theme.ink)
        .lineLimit(1)
      Spacer(minLength: 4)
      if run.state != .stopped {
        Button("Stop") {
          Task { _ = await store.stopHarnessRun(runId: run.runId) }
        }
        .font(.system(size: 10, weight: .bold))
        .foregroundStyle(Color(rgb: 0xc0352b))
        .padding(.horizontal, 6).frame(height: 18)
        .background(Color(rgb: 0xfdeeed), in: Capsule())
        .buttonStyle(.plain)
      }
    }
    .padding(.horizontal, 10)
    .padding(.vertical, 4)
  }

  private func harnessSessionRow(_ hs: HarnessSession) -> some View {
    let selected = store.route == .session(hs.sessionId)
    let dotColor = HarnessStateBadge.color(for: hs.state)
    return Button {
      withAnimation(reduceMotion ? nil : .easeOut(duration: 0.14)) {
        store.openSession(hs.sessionId)
      }
    } label: {
      VStack(alignment: .leading, spacing: 3) {
        HStack(spacing: 6) {
          Circle().fill(dotColor).frame(width: 6.5, height: 6.5)
          Text(verbatim: "\(hs.role) · \(hs.agentSpecId ?? hs.sessionId)")
            .font(Theme.font(12, .semibold))
            .foregroundStyle(Theme.ink)
            .lineLimit(1)
          Spacer(minLength: 4)
          HarnessStateBadge(state: hs.state)
        }
        Text(verbatim: "\(hs.runtimeId)\(hs.model.isEmpty ? "" : " · \(hs.model)")")
          .font(.system(size: 10.5, design: .monospaced))
          .foregroundStyle(Theme.muted)
          .lineLimit(1)
      }
      .padding(.horizontal, 10)
      .padding(.vertical, 7)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(selected ? Color.black.opacity(0.065) : Color(rgb: 0xfffaf4).opacity(0.65), in: RoundedRectangle(cornerRadius: 11, style: .continuous))
      .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).strokeBorder(selected ? Theme.ink.opacity(0.2) : Theme.agent.opacity(0.14), lineWidth: 1))
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
  }

  private func sessionRow(_ sess: SuperSession) -> some View {
    let rt = store.runtimes.first { $0.id == sess.runtimeId }
    let host = store.hosts.first { $0.id == rt?.hostId }
    let selected = store.route == .session(sess.id)
    let isBlocked = sess.status == .blocked || sess.ptyNeedsOtp
    let isStale = sess.turns.contains(where: \.stale)
    let dotColor: Color = {
      switch sess.status {
      case .blocked: return Color(rgb: 0xd4892a)
      case .working: return Theme.agent
      case .done, .idle: return Theme.green
      case .lost: return Color(rgb: 0x9b9ba2)
      }
    }()
    let place = sess.worktree?.branch ?? URL(fileURLWithPath: sess.cwd).lastPathComponent

    return Button {
      withAnimation(reduceMotion ? nil : .easeOut(duration: 0.14)) {
        store.openSession(sess.id)
      }
    } label: {
      VStack(alignment: .leading, spacing: 4) {
        HStack(spacing: 6) {
          Circle().fill(dotColor).frame(width: 6.5, height: 6.5)
          Text(verbatim: sess.title)
            .font(Theme.font(12.5, .semibold))
            .foregroundStyle(Theme.ink)
            .lineLimit(1)
          Spacer(minLength: 4)
          if sess.ptyAttachable {
            Text(verbatim: ">_")
              .font(.system(size: 9.5, weight: .semibold, design: .monospaced))
              .foregroundStyle(Theme.muted)
              .padding(.horizontal, 4.5).frame(height: 16)
              .background(Color.black.opacity(0.055), in: RoundedRectangle(cornerRadius: 4))
          }
        }
        HStack(spacing: 5) {
          if let rt {
            CliSpriteIconView(preset: rt.preset, size: 12, reduceMotion: true, muted: sess.status == .lost)
          }
          Text(verbatim: "\(host?.id ?? "local") · \(place)")
            .font(.system(size: 10.5, design: .monospaced))
            .foregroundStyle(Theme.muted)
            .lineLimit(1)
            .truncationMode(.middle)
        }
        if sess.diffAdded > 0 || sess.diffRemoved > 0 || sess.status == .lost || sess.link == .detached || isStale {
          HStack(spacing: 5) {
            if sess.diffAdded > 0 || sess.diffRemoved > 0 {
              Text(verbatim: "+\(sess.diffAdded)")
                .font(.system(size: 10, weight: .semibold, design: .monospaced))
                .foregroundStyle(Theme.green)
              Text(verbatim: "-\(sess.diffRemoved)")
                .font(.system(size: 10, weight: .semibold, design: .monospaced))
                .foregroundStyle(Color(rgb: 0xb53c2f))
            }
            if sess.status == .lost {
              microTag("lost", fg: Theme.muted, bg: Color(rgb: 0xededf0))
            }
            if sess.link == .detached {
              microTag("detached", fg: Color(rgb: 0x9a5b13), bg: Color(rgb: 0xfef6e7))
            }
            if isStale {
              microTag("stale", fg: Color(rgb: 0x9a5b13), bg: Color(rgb: 0xfef6e7))
            }
            if sess.origin == .agent {
              microTag("child", fg: Theme.agent, bg: Theme.purple)
            }
          }
        }
      }
      .padding(.horizontal, 10)
      .padding(.vertical, 8)
      .frame(maxWidth: .infinity, alignment: .leading)
      .background(
        isBlocked
          ? Color(rgb: selected ? 0xfcefd8 : 0xfef9ef)
          : (selected ? Color.black.opacity(0.065) : .clear),
        in: RoundedRectangle(cornerRadius: 12, style: .continuous)
      )
      .overlay(
        RoundedRectangle(cornerRadius: 12, style: .continuous)
          .strokeBorder(
            isBlocked ? Color(rgb: 0xe8c68e) : (selected ? Color.black.opacity(0.12) : .clear),
            lineWidth: 1
          )
      )
      .overlay(alignment: .leading) {
        if selected {
          Capsule().fill(Theme.ink).frame(width: 3.5).padding(.vertical, 8)
        }
      }
      .contentShape(Rectangle())
    }
    .buttonStyle(.plain)
  }

  private func microTag(_ text: String, fg: Color, bg: Color) -> some View {
    Text(verbatim: text)
      .font(.system(size: 9.5, weight: .semibold, design: .monospaced))
      .foregroundStyle(fg)
      .padding(.horizontal, 5).frame(height: 15)
      .background(bg, in: RoundedRectangle(cornerRadius: 4))
  }
}

// MARK: - Runtime Stage View (Host × CLI + Zero-Zombie Draft Bar)

public struct SuperAgentRuntimeStageView: View {
  let runtimeId: String
  @ObservedObject var store: SuperAgentStore
  @ObservedObject var desk: DeskStore
  let onBackToDesk: () -> Void

  @State private var cwd: String = ""
  @State private var worktreeBranch: String = ""
  @State private var prompt: String = ""
  @State private var sandbox: SandboxMode = .readOnly
  @State private var liveMode: Bool = false
  @State private var selectedEpisodeId: String = ""

  public init(runtimeId: String, store: SuperAgentStore, desk: DeskStore, onBackToDesk: @escaping () -> Void) {
    self.runtimeId = runtimeId
    self.store = store
    self.desk = desk
    self.onBackToDesk = onBackToDesk
  }

  private var runtime: SuperRuntime? { store.runtimes.first { $0.id == runtimeId } }
  private var host: SuperHost? { runtime.flatMap { r in store.hosts.first { $0.id == r.hostId } } }
  private var isDrafting: Bool { !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

  public var body: some View {
    ZStack {
      if let rt = runtime, let host {
        let rtSessions = store.sessions(for: rt.id)
        VStack(spacing: 0) {
          if desk.frozen { DeskFrozenBanner(desk: desk) }
          header(rt: rt, host: host)
          ScrollView {
            VStack(alignment: .leading, spacing: 20) {
              if rt.auth != .ok {
                authBanner(rt: rt, host: host)
              }
              draftCard(rt: rt, host: host)
              if !store.harnessRuns.isEmpty || store.isCoreAPIConfigured {
                SuperAgentHarnessCockpitView(store: store, desk: desk, filterRuntimeId: rt.id)
              }
              sessionsSection(rtSessions: rtSessions, rt: rt)
              capabilitiesSection(rt: rt)
            }
            .frame(maxWidth: 820, alignment: .leading)
            .padding(28)
            .frame(maxWidth: .infinity, alignment: .center)
          }
        }
        .onAppear { seedCwd(rt) }
        .task {
          desk.syncCoreToSuperAgent()
          await store.refreshHarnessState()
        }
        .onChange(of: runtimeId) { _ in
          liveMode = false
          prompt = ""
          worktreeBranch = ""
          if let next = store.runtimes.first(where: { $0.id == runtimeId }) { seedCwd(next) }
        }
      } else {
        VStack(spacing: 10) {
          Text("未找到该运行时槽").font(Theme.font(15, .bold))
          Button(L10n.text("返回待办", "Back to Tasks"), action: onBackToDesk).modifier(DeskPillStyle())
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
      }
      if desk.privacyMasked { DeskPrivacyOverlay(desk: desk) }
    }
    .background(.white)
    .foregroundStyle(Theme.ink)
    .buttonStyle(.plain)
  }

  private func seedCwd(_ rt: SuperRuntime) {
    if cwd.isEmpty || !rt.recentCwds.contains(cwd) {
      cwd = rt.recentCwds.first ?? FileManager.default.homeDirectoryForCurrentUser.path
    }
  }

  private func header(rt: SuperRuntime, host: SuperHost) -> some View {
    HStack(spacing: 12) {
      ZStack {
        RoundedRectangle(cornerRadius: 11, style: .continuous)
          .fill(Color(rgb: 0xf7f7f9))
          .overlay(RoundedRectangle(cornerRadius: 11, style: .continuous).stroke(Theme.line, lineWidth: 1))
        CliSpriteIconView(preset: rt.preset, size: 24, reduceMotion: true, muted: rt.auth == .offline)
      }
      .frame(width: 40, height: 40)

      VStack(alignment: .leading, spacing: 2) {
        HStack(spacing: 7) {
          Text(verbatim: "\(host.shortLabel) · \(rt.name)").font(Theme.font(18, .bold))
          Badge(text: rt.channel.rawValue.uppercased(), foreground: Theme.agent, background: Theme.purple)
          if rt.detectedOnDisk {
            Badge(text: "已在本机探测", foreground: Theme.green, background: Color(rgb: 0xe8f3ec))
          } else if rt.auth == .loginRequired {
            Badge(text: "需登录", foreground: Color(rgb: 0x9a5b13), background: Color(rgb: 0xfef6e7))
          } else if rt.auth == .offline {
            Badge(text: "离线", foreground: Theme.muted, background: Color(rgb: 0xf2f2f5))
          }
        }
        Text(verbatim: rt.binaryPath ?? "\(host.label) · \(host.latencyMs)ms · \(rt.version)")
          .font(.system(size: 11.5, design: .monospaced))
          .foregroundStyle(Theme.muted)
          .lineLimit(1)
          .truncationMode(.middle)
      }
      Spacer()
      if host.isLocal {
        Button {
          Task {
            await store.probeLocalCLIs()
            store.showToast("已完成本机 CLI 可执行文件扫描")
          }
        } label: {
          HStack(spacing: 4) {
            Image(systemName: "arrow.clockwise").font(.system(size: 11, weight: .semibold))
            Text("重新探测").font(Theme.font(12, .medium))
          }
          .padding(.horizontal, 11).frame(height: 30)
          .background(Color(rgb: 0xf4f4f6), in: Capsule())
        }
      }
      Button {
        store.openInSystemTerminal(cwd: cwd.isEmpty ? (rt.recentCwds.first ?? "~") : cwd, sshTarget: host.sshTarget)
      } label: {
        Text(verbatim: "在系统终端打开 >_")
          .font(.system(size: 11.5, weight: .semibold, design: .monospaced))
          .foregroundStyle(Theme.ink)
          .padding(.horizontal, 12).frame(height: 30)
          .background(Color(rgb: 0xf2f2f5), in: Capsule())
      }
      DeskStopButton(desk: desk)
      DeskPrivacyButton(desk: desk)
    }
    .padding(.horizontal, 22)
    .frame(height: 68)
    .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
  }

  private func authBanner(rt: SuperRuntime, host: SuperHost) -> some View {
    HStack(spacing: 12) {
      Image(systemName: rt.auth == .loginRequired ? "key.fill" : "wifi.slash")
        .foregroundStyle(rt.auth == .loginRequired ? Color(rgb: 0x9a5b13) : Theme.muted)
      VStack(alignment: .leading, spacing: 2) {
        Text(verbatim: rt.auth == .loginRequired ? "运行时等待登录鉴权" : "运行时当前离线")
          .font(Theme.font(13, .semibold))
        Text(verbatim: rt.authHint ?? "请通过系统终端完成登录后恢复。")
          .font(Theme.font(12)).foregroundStyle(Theme.muted)
      }
      Spacer()
      Button("打开终端处理") {
        store.openInSystemTerminal(cwd: rt.recentCwds.first ?? "~", sshTarget: host.sshTarget)
      }.modifier(DeskPillStyle())
      Button("标记已在线") {
        store.toggleRuntimeAuth(rt.id, auth: .ok)
      }
      .font(Theme.font(12, .semibold)).foregroundStyle(.white)
      .padding(.horizontal, 12).frame(height: 28)
      .background(Theme.ink, in: Capsule())
    }
    .padding(14)
    .background(Color(rgb: 0xfef6e7), in: RoundedRectangle(cornerRadius: 14))
    .overlay(RoundedRectangle(cornerRadius: 14).stroke(Color(rgb: 0xe8c68e), lineWidth: 1))
  }

  private func draftCard(rt: SuperRuntime, host: SuperHost) -> some View {
    let canSend = rt.auth == .ok
      && !cwd.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      && !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty

    return VStack(alignment: .leading, spacing: 12) {
      HStack {
        Text(isDrafting ? "草稿态 · 发送后原子创建 Session 与 Turn #1" : "新建执行会话（零僵尸草稿栏）")
          .font(Theme.font(13, .bold))
          .foregroundStyle(isDrafting ? Theme.agent : Theme.ink)
        Spacer()
        if host.isLocal && rt.detectedOnDisk {
          HStack(spacing: 2) {
            modePill("演示", active: !liveMode) { liveMode = false }
            modePill("本机真实 CLI", active: liveMode) { liveMode = true }
          }
          .padding(2)
          .background(Color.black.opacity(0.06), in: Capsule())
        }
      }

      if liveMode {
        Text(verbatim: "真实模式已开启：点击发送后将调用本机 \(rt.binaryPath ?? rt.name) 进程，按你的本地账号计费。")
          .font(Theme.font(11.5))
          .foregroundStyle(Color(rgb: 0x9a5b13))
          .padding(.horizontal, 10).padding(.vertical, 6)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(Color(rgb: 0xfef6e7), in: RoundedRectangle(cornerRadius: 8))
      }

      HStack(spacing: 8) {
        Text("目录").font(Theme.font(12, .medium)).foregroundStyle(Theme.muted).frame(width: 34, alignment: .leading)
        TextField("工作目录路径 (cwd)", text: $cwd)
          .textFieldStyle(.plain)
          .font(.system(size: 12, design: .monospaced))
          .padding(.horizontal, 10).frame(height: 32)
          .background(.white, in: RoundedRectangle(cornerRadius: 9))
          .overlay(RoundedRectangle(cornerRadius: 9).stroke(Theme.line, lineWidth: 1))
        if host.isLocal {
          Button("选择目录…") {
            let panel = NSOpenPanel()
            panel.canChooseDirectories = true
            panel.canChooseFiles = false
            panel.allowsMultipleSelection = false
            panel.prompt = "选择"
            if panel.runModal() == .OK, let url = panel.url {
              cwd = url.path
            }
          }.modifier(DeskPillStyle())
        }
      }

      HStack(spacing: 10) {
        Text("沙箱").font(Theme.font(12, .medium)).foregroundStyle(Theme.muted).frame(width: 34, alignment: .leading)
        HStack(spacing: 2) {
          ForEach(SandboxMode.allCases, id: \.self) { m in
            modePill(m.label, active: sandbox == m) { sandbox = m }
          }
        }
        .padding(2)
        .background(Color.black.opacity(0.06), in: Capsule())

        TextField("可选 Git worktree 分支（如 wt/fix-retry）", text: $worktreeBranch)
          .textFieldStyle(.plain)
          .font(.system(size: 11.5, design: .monospaced))
          .padding(.horizontal, 10).frame(height: 30)
          .background(.white, in: RoundedRectangle(cornerRadius: 9))
          .overlay(RoundedRectangle(cornerRadius: 9).stroke(Theme.line, lineWidth: 1))
      }

      HStack(spacing: 8) {
        Text(L10n.text("事项", "Task")).font(Theme.font(12, .medium)).foregroundStyle(Theme.muted).frame(width: 34, alignment: .leading)
        Picker("", selection: $selectedEpisodeId) {
          Text(L10n.text("不关联（独立排错，不注入业务约定）", "Standalone (no linked task)")).tag("")
          ForEach(desk.episodes.prefix(8)) { ep in
            Text(verbatim: ep.title).tag(ep.id)
          }
        }
        .labelsHidden()
        .frame(maxWidth: 340)
        Spacer()
      }

      HStack(alignment: .bottom, spacing: 10) {
        TextField("输入首轮指令（如「检查 pkg/retry 超时重试并跑单测」）…", text: $prompt, axis: .vertical)
          .lineLimit(1...4)
          .textFieldStyle(.plain)
          .font(Theme.font(13.5))
          .padding(.horizontal, 12).padding(.vertical, 9)
          .background(.white, in: RoundedRectangle(cornerRadius: 12))
          .overlay(RoundedRectangle(cornerRadius: 12).stroke(isDrafting ? Theme.agent : Theme.line, lineWidth: isDrafting ? 1.3 : 1))
          .onSubmit {
            if canSend { launchSession(rt: rt) }
          }

        Button {
          launchSession(rt: rt)
        } label: {
          HStack(spacing: 5) {
            Text(liveMode ? "真实执行" : "创建并运行").font(Theme.font(12.5, .semibold))
            Image(systemName: "arrow.up").font(.system(size: 11, weight: .bold))
          }
          .foregroundStyle(.white)
          .padding(.horizontal, 15).frame(height: 36)
          .background(canSend ? (liveMode ? Color(rgb: 0x9a5b13) : Theme.ink) : Color(rgb: 0xd0d0d5), in: Capsule())
        }
        .disabled(!canSend)
      }
    }
    .padding(18)
    .background(isDrafting ? Color(rgb: 0xfdece8) : Color(rgb: 0xf8f8fa), in: RoundedRectangle(cornerRadius: 18, style: .continuous))
    .overlay {
      if isDrafting {
        RoundedRectangle(cornerRadius: 18, style: .continuous)
          .strokeBorder(Theme.agent, style: StrokeStyle(lineWidth: 1.3, dash: [5, 3]))
      } else {
        RoundedRectangle(cornerRadius: 18, style: .continuous)
          .strokeBorder(Theme.line, lineWidth: 1)
      }
    }
  }

  private func modePill(_ title: String, active: Bool, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      Text(verbatim: title)
        .font(Theme.font(11, .semibold))
        .foregroundStyle(active ? Theme.ink : Theme.muted)
        .padding(.horizontal, 10).frame(height: 24)
        .background(active ? Color.white : .clear, in: Capsule())
    }
  }

  private func launchSession(rt: SuperRuntime) {
    let ep = desk.episodes.first { $0.id == selectedEpisodeId }
    let snap: [KnowledgeSnapshotRef] = ep?.knowledge.map {
      [KnowledgeSnapshotRef(id: $0.id, rev: $0.revision, hours: $0.hours)]
    } ?? []
    if let created = store.createSession(
      runtimeId: rt.id,
      cwd: cwd,
      prompt: prompt,
      sandbox: sandbox,
      worktreeBranch: worktreeBranch,
      episodeId: ep?.id,
      episodeTitle: ep?.title,
      knowledgeSnapshot: snap,
      contextRev: ep?.contextRev,
      origin: .userDock,
      liveMode: liveMode
    ) {
      prompt = ""
      worktreeBranch = ""
      store.openSession(created.id)
    }
  }

  private func sessionsSection(rtSessions: [SuperSession], rt: SuperRuntime) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      Text(verbatim: "该运行时下的 Session（\(rtSessions.count)）")
        .font(Theme.font(12.5, .bold))
        .foregroundStyle(Theme.muted)
      if rtSessions.isEmpty {
        Text("尚无已启动 Session。仅在上方发送首轮指令后才会原子创建，绝不产生空会话。")
          .font(Theme.font(12.5))
          .foregroundStyle(Theme.muted)
          .padding(16)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(Color(rgb: 0xf8f8fa), in: RoundedRectangle(cornerRadius: 14))
      } else {
        ForEach(rtSessions) { s in
          HStack(spacing: 12) {
            VStack(alignment: .leading, spacing: 3) {
              HStack(spacing: 6) {
                Text(verbatim: s.title).font(Theme.font(13.5, .semibold))
                Badge(
                  text: s.status.rawValue,
                  foreground: s.status == .blocked ? Color(rgb: 0x9a5b13) : s.status == .working ? Theme.agent : s.status == .lost ? Theme.muted : Theme.green,
                  background: s.status == .blocked ? Color(rgb: 0xfef6e7) : s.status == .working ? Theme.purple : s.status == .lost ? Color(rgb: 0xf2f2f5) : Color(rgb: 0xe8f3ec)
                )
                if s.isLiveMode {
                  Badge(text: "真实 CLI", foreground: Color(rgb: 0x9a5b13), background: Color(rgb: 0xfef6e7))
                }
              }
              Text(verbatim: "\(s.cwd)\(s.worktree.map { " · \($0.branch)" } ?? "") · \(s.nativeSessionId) · 更新于 \(SuperImageHelper.relativeTime(s.updatedAt))")
                .font(.system(size: 11, design: .monospaced))
                .foregroundStyle(Theme.muted)
                .lineLimit(1)
            }
            Spacer()
            if s.status == .lost {
              Button("Resume") {
                store.resumeSession(s.id)
                store.openSession(s.id)
              }
              .font(Theme.font(12, .semibold)).foregroundStyle(Theme.agent)
              .padding(.horizontal, 12).frame(height: 28)
              .background(Theme.purple, in: Capsule())
            } else {
              Button("打开会话") {
                store.openSession(s.id)
              }.modifier(DeskPillStyle())
            }
          }
          .padding(14)
          .background(.white, in: RoundedRectangle(cornerRadius: 14))
          .overlay(RoundedRectangle(cornerRadius: 14).stroke(s.status == .blocked ? Color(rgb: 0xe8c68e) : Theme.line, lineWidth: 1))
        }
      }
    }
  }

  private func capabilitiesSection(rt: SuperRuntime) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      Text("能力与约束级别").font(Theme.font(12.5, .bold)).foregroundStyle(Theme.muted)
      VStack(spacing: 0) {
        ForEach(Array(rt.capabilities.enumerated()), id: \.element.id) { idx, cap in
          HStack(spacing: 12) {
            Text(verbatim: cap.name).font(Theme.font(13, .semibold))
            EnforcementMicroPill(level: cap.enforcement)
            Spacer()
            Text(verbatim: cap.note).font(Theme.font(12)).foregroundStyle(Theme.muted)
          }
          .padding(.horizontal, 14).padding(.vertical, 11)
          if idx < rt.capabilities.count - 1 { Divider().padding(.leading, 14) }
        }
      }
      .background(Color(rgb: 0xf8f8fa), in: RoundedRectangle(cornerRadius: 14))
      .overlay(RoundedRectangle(cornerRadius: 14).stroke(Theme.line, lineWidth: 1))
    }
  }
}

// MARK: - Session Stage View (Turns + Artifacts + Diff + PTY Logs + PermissionCard)

public struct SuperAgentSessionStageView: View {
  enum SubTab: String, CaseIterable, Identifiable {
    case turns, diff, pty
    var id: String { rawValue }
    var label: String {
      switch self {
      case .turns: return "对话与产物"
      case .diff: return "Diff 审阅"
      case .pty: return "终端日志"
      }
    }
  }

  let sessionId: String
  @ObservedObject var store: SuperAgentStore
  @ObservedObject var desk: DeskStore
  let onOpenEpisode: (String) -> Void

  @State private var tab: SubTab = .turns
  @State private var followUp: String = ""
  @State private var commentingLineId: String? = nil
  @State private var commentDraft: String = ""
  @State private var attachEpisodeId: String = ""

  public init(sessionId: String, store: SuperAgentStore, desk: DeskStore, onOpenEpisode: @escaping (String) -> Void) {
    self.sessionId = sessionId
    self.store = store
    self.desk = desk
    self.onOpenEpisode = onOpenEpisode
  }

  private var session: SuperSession? { store.sessions.first { $0.id == sessionId } }
  private var harnessSession: HarnessSession? { store.harnessSessions.first { $0.sessionId == sessionId } }
  private var runtime: SuperRuntime? { session.flatMap { s in store.runtimes.first { $0.id == s.runtimeId } } }
  private var host: SuperHost? { runtime.flatMap { r in store.hosts.first { $0.id == r.hostId } } }

  public var body: some View {
    ZStack {
      if let hs = harnessSession {
        VStack(spacing: 0) {
          if desk.frozen { DeskFrozenBanner(desk: desk) }
          ScrollView {
            SuperAgentHarnessCockpitView(
              store: store,
              desk: desk,
              initialRunId: hs.runId,
              initialSessionId: hs.sessionId
            )
            .padding(24)
            .frame(maxWidth: 900)
            .frame(maxWidth: .infinity)
          }
        }
      } else if let s = session, let rt = runtime, let host {
        VStack(spacing: 0) {
          if desk.frozen { DeskFrozenBanner(desk: desk) }
          header(s: s, rt: rt, host: host)
          if s.link == .detached {
            banner("SSH 隧道已断开（link = detached），远端进程保持保活。重连前无法发出新 Turn。", actionTitle: "模拟重连") {
              store.toggleSessionLink(s.id)
            }
          } else if s.status == .lost {
            banner("进程已退出（status = lost），可使用 nativeSessionId \(s.nativeSessionId) 恢复。", actionTitle: "Resume 恢复") {
              store.resumeSession(s.id)
            }
          }
          if s.episodeId == nil {
            unattachedBar(s: s)
          }
          Group {
            switch tab {
            case .turns: turnsTab(s: s, rt: rt)
            case .diff: diffTab(s: s)
            case .pty: ptyTab(s: s)
            }
          }
          .frame(maxWidth: .infinity, maxHeight: .infinity)
          if tab == .turns {
            composer(s: s)
          }
        }
      } else {
        Text("未找到该 Session").font(Theme.font(14)).foregroundStyle(Theme.muted)
          .frame(maxWidth: .infinity, maxHeight: .infinity)
      }
      if desk.privacyMasked { DeskPrivacyOverlay(desk: desk) }
    }
    .background(.white)
    .foregroundStyle(Theme.ink)
    .buttonStyle(.plain)
    .task {
      desk.syncCoreToSuperAgent()
      await store.refreshHarnessState()
    }
  }

  private func header(s: SuperSession, rt: SuperRuntime, host: SuperHost) -> some View {
    HStack(spacing: 10) {
      Button {
        store.openRuntime(rt.id)
      } label: {
        Image(systemName: "chevron.left")
          .font(.system(size: 12, weight: .semibold))
          .frame(width: 28, height: 28)
          .background(Color(rgb: 0xf4f4f6), in: Circle())
      }
      .help("返回 \(rt.name) 运行时")

      CliSpriteIconView(preset: rt.preset, size: 22, reduceMotion: true)
      VStack(alignment: .leading, spacing: 2) {
        HStack(spacing: 6) {
          Text(verbatim: s.title).font(Theme.font(15.5, .bold)).lineLimit(1)
          if s.origin == .agent {
            Badge(text: "临时子 Agent · 仅单次审批", foreground: Theme.agent, background: Theme.purple)
          }
          if s.isLiveMode {
            Badge(text: "真实 CLI", foreground: Color(rgb: 0x9a5b13), background: Color(rgb: 0xfef6e7))
          }
        }
        Text(verbatim: "\(host.id) · \(s.worktree?.branch ?? s.cwd) · \(s.sandbox.label) · \(s.nativeSessionId)")
          .font(.system(size: 10.5, design: .monospaced))
          .foregroundStyle(Theme.muted)
          .lineLimit(1)
      }

      Spacer(minLength: 8)

      HStack(spacing: 2) {
        ForEach(SubTab.allCases) { t in
          let active = tab == t
          Button {
            tab = t
          } label: {
            Text(verbatim: t == .diff && (s.diffAdded > 0 || s.diffRemoved > 0) ? "\(t.label) +\(s.diffAdded)/-\(s.diffRemoved)" : t.label)
              .font(Theme.font(11.5, .semibold))
              .foregroundStyle(active ? Theme.ink : Theme.muted)
              .padding(.horizontal, 10).frame(height: 26)
              .background(active ? Color.white : .clear, in: RoundedRectangle(cornerRadius: 7))
          }
        }
      }
      .padding(2.5)
      .background(Color(rgb: 0xf0f0f3), in: RoundedRectangle(cornerRadius: 9))

      if s.status == .working {
        Button("中断") { store.interruptSession(s.id) }
          .font(Theme.font(11.5, .semibold)).foregroundStyle(Color(rgb: 0xc0352b))
          .padding(.horizontal, 10).frame(height: 28)
          .background(Color(rgb: 0xfdeeed), in: Capsule())
      }

      Menu {
        if let epId = s.episodeId {
          Button(L10n.text("回待办查看关联事项", "View Linked Task")) { onOpenEpisode(epId) }
          Divider()
        }
        Button("派生临时只读子 Agent（测审批边界）") {
          if let child = store.createSession(
            runtimeId: rt.id,
            cwd: s.cwd,
            prompt: "只读运行竞态单测校验 retry 边界",
            sandbox: .readOnly,
            episodeId: s.episodeId,
            episodeTitle: s.episodeTitle,
            origin: .agent,
            parentSessionId: s.id,
            liveMode: false
          ) {
            store.openSession(child.id)
          }
        }
        Button(s.link == .attached ? "模拟 SSH 闪断 (detached)" : "恢复连接 (attached)") {
          store.toggleSessionLink(s.id)
        }
        Button("在系统终端打开 >_") {
          store.openInSystemTerminal(cwd: s.worktree?.path ?? s.cwd, sshTarget: host.sshTarget)
        }
      } label: {
        Image(systemName: "ellipsis")
          .font(.system(size: 13, weight: .semibold))
          .frame(width: 28, height: 28)
          .background(Color(rgb: 0xf4f4f6), in: Circle())
      }
      .menuStyle(.borderlessButton)
      .frame(width: 28)

      Button {
        store.openInSystemTerminal(cwd: s.worktree?.path ?? s.cwd, sshTarget: host.sshTarget)
      } label: {
        Text(verbatim: ">_")
          .font(.system(size: 11, weight: .semibold, design: .monospaced))
          .frame(width: 30, height: 28)
          .background(Color(rgb: 0xf2f2f5), in: RoundedRectangle(cornerRadius: 8))
      }
      .help("在系统 Terminal.app 打开")
    }
    .padding(.horizontal, 18)
    .frame(height: 64)
    .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
  }

  private func banner(_ text: String, actionTitle: String, action: @escaping () -> Void) -> some View {
    HStack {
      Text(verbatim: text).font(Theme.font(12, .medium)).foregroundStyle(Color(rgb: 0x9a5b13))
      Spacer()
      Button(actionTitle, action: action)
        .font(Theme.font(11.5, .semibold)).foregroundStyle(Color(rgb: 0x9a5b13))
        .padding(.horizontal, 10).frame(height: 24)
        .overlay(Capsule().stroke(Color(rgb: 0x9a5b13), lineWidth: 1))
    }
    .padding(.horizontal, 20).padding(.vertical, 8)
    .background(Color(rgb: 0xfef6e7))
    .overlay(alignment: .bottom) { Rectangle().fill(Color(rgb: 0xe8c68e)).frame(height: 1) }
  }

  private func unattachedBar(s: SuperSession) -> some View {
    HStack(spacing: 8) {
      Image(systemName: "link.badge.plus").font(.system(size: 12)).foregroundStyle(Theme.muted)
      Text(L10n.text("未关联待办事项 · 可自由排错，关联事项后可更新回复草稿。", "Standalone session · Link to a task to update reply drafts."))
        .font(Theme.font(11.5)).foregroundStyle(Theme.muted)
      Spacer()
      if !desk.episodes.isEmpty {
        Picker("", selection: $attachEpisodeId) {
          Text(L10n.text("选择事项…", "Choose task…")).tag("")
          ForEach(desk.episodes.prefix(8)) { ep in
            Text(verbatim: ep.title).tag(ep.id)
          }
        }
        .labelsHidden()
        .frame(maxWidth: 210)
        Button("挂载") {
          if let ep = desk.episodes.first(where: { $0.id == attachEpisodeId }) {
            store.attachSessionToEpisode(sessionId: s.id, episodeId: ep.id, episodeTitle: ep.title, contextRev: ep.contextRev)
            attachEpisodeId = ""
          }
        }
        .font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.agent)
        .padding(.horizontal, 10).frame(height: 24)
        .background(Theme.purple, in: Capsule())
        .disabled(attachEpisodeId.isEmpty)
      }
    }
    .padding(.horizontal, 20).padding(.vertical, 7)
    .background(Color(rgb: 0xf8f8fa))
    .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
  }

  private func turnsTab(s: SuperSession, rt: SuperRuntime) -> some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 16) {
        if !s.hubApprovalCache.isEmpty {
          HStack(spacing: 6) {
            Image(systemName: "checkmark.shield.fill").foregroundStyle(Theme.green).font(.system(size: 12))
            Text(verbatim: "Hub 本会话缓存：\(s.hubApprovalCache.joined(separator: "、"))（向下游 CLI 始终发送 allow_once）")
              .font(Theme.font(11.5)).foregroundStyle(Theme.green)
          }
          .padding(.horizontal, 12).padding(.vertical, 7)
          .background(Color(rgb: 0xe8f3ec), in: RoundedRectangle(cornerRadius: 10))
        }
        if s.turns.isEmpty {
          Text("该会话暂无历史 Turn 记录。恢复连接后可在下方发送新一轮指令。")
            .font(Theme.font(13)).foregroundStyle(Theme.muted).padding(.top, 16)
        } else {
          ForEach(s.turns) { t in
            turnCard(t: t, session: s, rt: rt)
          }
        }
      }
      .frame(maxWidth: 820, alignment: .leading)
      .padding(24)
      .frame(maxWidth: .infinity, alignment: .center)
    }
  }

  private func turnCard(t: SuperTurn, session: SuperSession, rt: SuperRuntime) -> some View {
    VStack(alignment: .leading, spacing: 11) {
      HStack(spacing: 7) {
        Text(verbatim: "Turn #\(t.seq)")
          .font(.system(size: 11.5, weight: .bold, design: .monospaced))
          .foregroundStyle(Theme.agent)
          .padding(.horizontal, 7).frame(height: 20)
          .background(Theme.purple, in: Capsule())
        EnforcementMicroPill(level: t.enforcement)
        if let rev = t.contextRev {
          Text(verbatim: "rev.\(rev)")
            .font(.system(size: 10.5, design: .monospaced))
            .foregroundStyle(Theme.muted)
        }
        ForEach(t.knowledgeSnapshot) { snap in
          Text(verbatim: "\(snap.id)@v\(snap.rev)")
            .font(.system(size: 10, design: .monospaced))
            .foregroundStyle(t.stale ? Color(rgb: 0x9a5b13) : Theme.green)
            .padding(.horizontal, 6).frame(height: 18)
            .background(t.stale ? Color(rgb: 0xfef6e7) : Color(rgb: 0xe8f3ec), in: Capsule())
        }
        Spacer()
        Text(verbatim: t.status)
          .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
          .foregroundStyle(t.status == "blocked" ? Color(rgb: 0x9a5b13) : t.status == "completed" ? Theme.green : Theme.muted)
      }

      Text(verbatim: t.prompt)
        .font(Theme.font(14, .semibold))
        .fixedSize(horizontal: false, vertical: true)

      if t.stale {
        HStack(spacing: 8) {
          Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(Color(rgb: 0x9a5b13)).font(.system(size: 12))
          Text(verbatim: L10n.text("上下文已更新：", "Context updated: ") + (t.staleReason ?? L10n.text("团队约定或事项有新消息，请重新核对后再发送。", "Guidelines or task messages changed; please re-verify before sending.")))
            .font(Theme.font(12)).foregroundStyle(Color(rgb: 0x9a5b13))
            .fixedSize(horizontal: false, vertical: true)
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(rgb: 0xfef6e7), in: RoundedRectangle(cornerRadius: 10))
      }

      if !t.steps.isEmpty {
        VStack(alignment: .leading, spacing: 5) {
          ForEach(t.steps) { st in
            HStack(alignment: .top, spacing: 6) {
              Image(systemName: st.ok ? "checkmark.circle.fill" : "xmark.circle.fill")
                .font(.system(size: 11))
                .foregroundStyle(st.ok ? Theme.green : Color(rgb: 0xc0352b))
                .padding(.top, 2)
              Text(verbatim: st.text)
                .font(Theme.font(12)).foregroundStyle(Theme.muted)
                .fixedSize(horizontal: false, vertical: true)
            }
          }
        }
      }

      if let perm = t.permission {
        permissionCard(perm: perm, isEphemeral: session.origin == .agent)
      }

      if let resp = t.response, !resp.isEmpty {
        Text(verbatim: resp)
          .font(Theme.font(13.5))
          .textSelection(.enabled)
          .fixedSize(horizontal: false, vertical: true)
          .padding(12)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(Color(rgb: 0xf7f7f9), in: RoundedRectangle(cornerRadius: 12))
      }

      if !t.artifacts.isEmpty {
        DeskFlowLayout(spacing: 8, lineSpacing: 6) {
          ForEach(t.artifacts) { art in
            HStack(spacing: 6) {
              Image(systemName: art.kind == "diff" ? "doc.text.magnifyingglass" : art.kind == "test_report" ? "checkmark.seal" : "doc.plaintext")
                .font(.system(size: 11)).foregroundStyle(Theme.agent)
              Text(verbatim: art.title).font(Theme.font(11.5, .semibold))
              Text(verbatim: String(art.sha256.prefix(8)))
                .font(.system(size: 10, design: .monospaced)).foregroundStyle(Theme.muted)
            }
            .padding(.horizontal, 10).padding(.vertical, 6)
            .background(Color(rgb: 0xfdece8), in: RoundedRectangle(cornerRadius: 9))
          }
        }
      }
    }
    .padding(16)
    .background(.white, in: RoundedRectangle(cornerRadius: 16, style: .continuous))
    .overlay(
      RoundedRectangle(cornerRadius: 16, style: .continuous)
        .stroke(t.status == "blocked" ? Color(rgb: 0xd4892a) : t.stale ? Color(rgb: 0xe8c68e) : Theme.line, lineWidth: t.status == "blocked" ? 1.4 : 1)
    )
  }

  private func permissionCard(perm: SuperPermissionRequest, isEphemeral: Bool) -> some View {
    VStack(alignment: .leading, spacing: 9) {
      HStack {
        Image(systemName: "hand.raised.fill").foregroundStyle(Color(rgb: 0x9a5b13)).font(.system(size: 12))
        Text("工具执行审批请求").font(Theme.font(12.5, .bold)).foregroundStyle(Color(rgb: 0x9a5b13))
        EnforcementMicroPill(level: .approval)
        if !perm.network {
          Badge(text: "断网沙箱", foreground: Theme.ink, background: Color.black.opacity(0.06))
        }
        Spacer()
        if let sent = perm.downstreamSent {
          Text(verbatim: "downstream: \(sent)")
            .font(.system(size: 10, weight: .semibold, design: .monospaced))
            .foregroundStyle(sent == "allow_once" ? Theme.green : Color(rgb: 0xc0352b))
        }
      }
      Text(verbatim: perm.summary).font(Theme.font(12)).foregroundStyle(Theme.ink)
      Text(verbatim: "$ \(perm.command)")
        .font(.system(size: 11.5, weight: .medium, design: .monospaced))
        .textSelection(.enabled)
        .padding(.horizontal, 10).padding(.vertical, 7)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(rgb: 0x16171d), in: RoundedRectangle(cornerRadius: 8))
        .foregroundStyle(Color(rgb: 0xeaf0f6))
      Text(verbatim: "cwd: \(perm.cwd)")
        .font(.system(size: 10.5, design: .monospaced)).foregroundStyle(Theme.muted)

      if perm.decision == nil {
        HStack(spacing: 8) {
          Button("仅本次允许") {
            store.resolvePermission(permissionId: perm.id, decision: .once)
          }
          .font(Theme.font(12, .semibold)).foregroundStyle(.white)
          .padding(.horizontal, 13).frame(height: 29)
          .background(Theme.ink, in: Capsule())

          if !isEphemeral && perm.options.contains(.session) {
            Button("本会话允许（Hub 缓存）") {
              store.resolvePermission(permissionId: perm.id, decision: .session)
            }
            .font(Theme.font(12, .semibold)).foregroundStyle(Theme.agent)
            .padding(.horizontal, 12).frame(height: 29)
            .background(Theme.purple, in: Capsule())
          }

          Button("拒绝") {
            store.resolvePermission(permissionId: perm.id, decision: .reject)
          }
          .font(Theme.font(12, .semibold)).foregroundStyle(Color(rgb: 0xc0352b))
          .padding(.horizontal, 12).frame(height: 29)
          .background(Color(rgb: 0xfdeeed), in: Capsule())

          Spacer()
          Text("永不下发 allow_always").font(Theme.font(10.5)).foregroundStyle(Theme.muted)
        }
      } else {
        Text(verbatim: "已裁决：\(perm.decision?.rawValue ?? "") · 向下游发送 \(perm.downstreamSent ?? "")")
          .font(Theme.font(11.5, .medium))
          .foregroundStyle(perm.decision == .reject ? Color(rgb: 0xc0352b) : Theme.green)
      }
    }
    .padding(13)
    .background(Color(rgb: 0xfef9ef), in: RoundedRectangle(cornerRadius: 12))
    .overlay(RoundedRectangle(cornerRadius: 12).stroke(Color(rgb: 0xe8c68e), lineWidth: 1))
  }

  private func diffTab(s: SuperSession) -> some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 8) {
        if s.diffLines.isEmpty {
          Text("当前 Session 暂无代码 Diff。点击单行可添加行级审阅批注。")
            .font(Theme.font(13)).foregroundStyle(Theme.muted).padding(20)
        } else {
          VStack(spacing: 0) {
            ForEach(s.diffLines) { line in
              let bg: Color = line.kind == "hdr" ? Color(rgb: 0xfdece8)
                : line.kind == "add" ? Color(rgb: 0xeaf7ee)
                : line.kind == "del" ? Color(rgb: 0xfdeeee)
                : .white
              let lineComments = s.diffComments.filter { $0.lineId == line.id }

              VStack(alignment: .leading, spacing: 4) {
                Button {
                  if line.kind != "hdr" {
                    commentingLineId = commentingLineId == line.id ? nil : line.id
                    commentDraft = ""
                  }
                } label: {
                  HStack(spacing: 8) {
                    Text(verbatim: line.oldNo.map(String.init) ?? "")
                      .frame(width: 28, alignment: .trailing)
                      .foregroundStyle(Theme.muted)
                    Text(verbatim: line.newNo.map(String.init) ?? "")
                      .frame(width: 28, alignment: .trailing)
                      .foregroundStyle(Theme.muted)
                    Text(verbatim: line.kind == "add" ? "+" : line.kind == "del" ? "-" : " ")
                      .frame(width: 10)
                      .foregroundStyle(line.kind == "add" ? Theme.green : line.kind == "del" ? Color(rgb: 0xc0352b) : Theme.muted)
                    Text(verbatim: line.text)
                      .foregroundStyle(line.kind == "hdr" ? Theme.agent : Theme.ink)
                      .frame(maxWidth: .infinity, alignment: .leading)
                  }
                  .font(.system(size: 12, design: .monospaced))
                  .padding(.horizontal, 12).padding(.vertical, 5)
                  .background(bg)
                  .contentShape(Rectangle())
                }

                ForEach(lineComments) { c in
                  HStack(spacing: 6) {
                    Image(systemName: "text.bubble.fill").font(.system(size: 10)).foregroundStyle(Theme.agent)
                    Text(verbatim: c.text).font(Theme.font(12))
                    Spacer()
                    Text(verbatim: SuperImageHelper.relativeTime(c.at)).font(Theme.font(10.5)).foregroundStyle(Theme.muted)
                  }
                  .padding(.horizontal, 12).padding(.vertical, 6)
                  .background(Color(rgb: 0xfdece8), in: RoundedRectangle(cornerRadius: 8))
                  .padding(.horizontal, 16).padding(.bottom, 4)
                }

                if commentingLineId == line.id {
                  HStack(spacing: 8) {
                    TextField("写一条行级批注…", text: $commentDraft)
                      .textFieldStyle(.plain).font(Theme.font(12.5))
                      .padding(.horizontal, 10).frame(height: 28)
                      .background(.white, in: RoundedRectangle(cornerRadius: 7))
                      .overlay(RoundedRectangle(cornerRadius: 7).stroke(Theme.agent, lineWidth: 1))
                      .onSubmit {
                        store.addDiffComment(sessionId: s.id, lineId: line.id, text: commentDraft)
                        commentingLineId = nil
                        commentDraft = ""
                      }
                    Button("保存") {
                      store.addDiffComment(sessionId: s.id, lineId: line.id, text: commentDraft)
                      commentingLineId = nil
                      commentDraft = ""
                    }
                    .font(Theme.font(11.5, .semibold)).foregroundStyle(.white)
                    .padding(.horizontal, 10).frame(height: 26)
                    .background(Theme.ink, in: Capsule())
                  }
                  .padding(.horizontal, 16).padding(.vertical, 6)
                  .background(Color(rgb: 0xf8f8fa))
                }
              }
            }
          }
          .clipShape(RoundedRectangle(cornerRadius: 14))
          .overlay(RoundedRectangle(cornerRadius: 14).stroke(Theme.line, lineWidth: 1))
          Text("提示：点击任意代码行即可添加批注。").font(Theme.font(11.5)).foregroundStyle(Theme.muted)
        }
      }
      .frame(maxWidth: 860, alignment: .leading)
      .padding(24)
      .frame(maxWidth: .infinity, alignment: .center)
    }
  }

  private func ptyTab(s: SuperSession) -> some View {
    ScrollView {
      VStack(alignment: .leading, spacing: 5) {
        ForEach(s.ptyLog) { row in
          let color: Color = {
            switch row.kind {
            case "warn": return Color(rgb: 0xf5c46b)
            case "ok": return Color(rgb: 0x6ee7b7)
            case "in": return Color(rgb: 0xc4b5fd)
            case "sys": return Color(rgb: 0x94a3b8)
            default: return Color(rgb: 0xe2e8f0)
            }
          }()
          Text(verbatim: "[\(DeskProjection.shortTime(row.at))] \(row.text)")
            .font(.system(size: 11.5, design: .monospaced))
            .foregroundStyle(color)
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
      }
      .padding(18)
    }
    .background(Color(rgb: 0x14151a))
  }

  private func composer(s: SuperSession) -> some View {
    let blocked = s.link == .detached || s.status == .lost
    let canSend = !blocked && !followUp.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    return HStack(spacing: 10) {
      TextField(blocked ? "请先恢复连接或 Resume 后继续追问…" : "继续发出下一个 Turn（含 test / 单测 字样可触发审批卡片）…", text: $followUp)
        .textFieldStyle(.plain)
        .font(Theme.font(13.5))
        .disabled(blocked)
        .onSubmit { if canSend { submitFollowUp(s) } }
      Button {
        submitFollowUp(s)
      } label: {
        Image(systemName: "arrow.up")
          .font(.system(size: 12, weight: .bold))
          .foregroundStyle(.white)
          .frame(width: 30, height: 30)
          .background(canSend ? Theme.ink : Color(rgb: 0xd0d0d5), in: Circle())
      }
      .disabled(!canSend)
    }
    .padding(.horizontal, 14).padding(.vertical, 9)
    .background(.white, in: RoundedRectangle(cornerRadius: 16))
    .overlay(RoundedRectangle(cornerRadius: 16).stroke(blocked ? Theme.line : Theme.ink, lineWidth: 1.15))
    .padding(.horizontal, 24).padding(.vertical, 14)
  }

  private func submitFollowUp(_ s: SuperSession) {
    let ep = s.episodeId.flatMap { id in desk.episodes.first { $0.id == id } }
    let snap: [KnowledgeSnapshotRef] = ep?.knowledge.map {
      [KnowledgeSnapshotRef(id: $0.id, rev: $0.revision, hours: $0.hours)]
    } ?? []
    store.sendTurn(sessionId: s.id, prompt: followUp, knowledgeSnapshot: snap, contextRev: ep?.contextRev)
    followUp = ""
  }
}

// MARK: - Add CLI / Remote SSH Host Modal

public struct SuperAgentAddCliSheet: View {
  @ObservedObject var store: SuperAgentStore
  let onClose: () -> Void

  @State private var hostId = "sh01"
  @State private var hostLabel = "devbox-sh-01"
  @State private var sshTarget = "dev@devbox-sh-01"
  @State private var preset: CliPreset = .codex
  @State private var customName = ""

  public init(store: SuperAgentStore, onClose: @escaping () -> Void) {
    self.store = store
    self.onClose = onClose
  }

  public var body: some View {
    let hiddenRuntimes = store.runtimes.filter(\.hidden)
    VStack(alignment: .leading, spacing: 14) {
      HStack {
        Text("接入 CLI 运行时或远程主机").font(Theme.font(16, .bold))
        Spacer()
        Button {
          onClose()
        } label: {
          Image(systemName: "xmark")
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(Theme.muted)
            .frame(width: 28, height: 28)
            .background(Color(rgb: 0xf2f2f5), in: Circle())
        }
        .keyboardShortcut(.cancelAction)
      }

      HStack {
        VStack(alignment: .leading, spacing: 2) {
          Text("扫描本机 macOS CLI").font(Theme.font(13, .semibold))
          let found = store.runtimes.filter { $0.hostId == "local" && $0.detectedOnDisk }.map(\.name)
          Text(verbatim: found.isEmpty ? "尚未探测到可执行文件（支持 claude / codex / opencode）" : "已探测：\(found.joined(separator: "、"))")
            .font(Theme.font(11.5)).foregroundStyle(found.isEmpty ? Theme.muted : Theme.green)
        }
        Spacer()
        Button("立即扫描") {
          Task {
            await store.probeLocalCLIs()
            store.showToast("已完成本机 CLI 扫描")
          }
        }.modifier(DeskPillStyle())
      }
      .padding(12)
      .background(Color(rgb: 0xf2f2f5), in: RoundedRectangle(cornerRadius: 14))

      if !hiddenRuntimes.isEmpty {
        VStack(alignment: .leading, spacing: 6) {
          Text("恢复已隐藏的运行时").font(Theme.font(12, .semibold)).foregroundStyle(Theme.muted)
          DeskFlowLayout(spacing: 6, lineSpacing: 6) {
            ForEach(hiddenRuntimes) { rt in
              Button {
                store.toggleRuntimeHidden(rt.id)
              } label: {
                Text(verbatim: "+ \(rt.id)")
                  .font(.system(size: 11.5, weight: .medium, design: .monospaced))
                  .padding(.horizontal, 10).frame(height: 26)
                  .background(Theme.purple, in: Capsule())
                  .foregroundStyle(Theme.agent)
              }
            }
          }
        }
      }

      Divider()

      Text("新增远程 SSH 主机 / 运行时槽").font(Theme.font(12.5, .bold)).foregroundStyle(Theme.muted)
      VStack(spacing: 8) {
        HStack(spacing: 8) {
          labeledField("主机 ID", text: $hostId)
          labeledField("显示名", text: $hostLabel)
        }
        labeledField("SSH 目标", text: $sshTarget)
        HStack(spacing: 8) {
          Picker("CLI", selection: $preset) {
            Text("Codex").tag(CliPreset.codex)
            Text("Claude").tag(CliPreset.claude)
            Text("OpenCode").tag(CliPreset.opencode)
            Text("自定义 CLI").tag(CliPreset.custom)
          }
          .frame(maxWidth: 190)
          TextField("自定义名称（可选）", text: $customName)
            .textFieldStyle(.plain).font(Theme.font(12.5))
            .padding(.horizontal, 10).frame(height: 30)
            .background(Color(rgb: 0xf2f2f5), in: RoundedRectangle(cornerRadius: 8))
        }
      }

      HStack {
        Spacer()
        Button("取消", action: onClose).modifier(DeskPillStyle())
        Button("添加到左侧轨") {
          store.addHostOrRuntime(hostId: hostId, hostLabel: hostLabel, sshTarget: sshTarget, preset: preset, name: customName)
          onClose()
        }
        .font(Theme.font(12.5, .semibold)).foregroundStyle(.white)
        .padding(.horizontal, 16).frame(height: 32)
        .background(hostId.trimmingCharacters(in: .whitespaces).isEmpty ? Color(rgb: 0xd0d0d5) : Theme.ink, in: Capsule())
        .disabled(hostId.trimmingCharacters(in: .whitespaces).isEmpty)
      }
      .padding(.top, 4)
    }
    .padding(22)
    .frame(width: 440)
    .background(.white, in: RoundedRectangle(cornerRadius: 24, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 24, style: .continuous).stroke(Theme.line, lineWidth: 1))
    .shadow(color: .black.opacity(0.18), radius: 30, y: 12)
    .foregroundStyle(Theme.ink)
    .buttonStyle(.plain)
  }

  private func labeledField(_ label: String, text: Binding<String>) -> some View {
    VStack(alignment: .leading, spacing: 3) {
      Text(label).font(Theme.font(11, .medium)).foregroundStyle(Theme.muted)
      TextField(label, text: text)
        .textFieldStyle(.plain).font(.system(size: 12, design: .monospaced))
        .padding(.horizontal, 10).frame(height: 30)
        .background(Color(rgb: 0xf2f2f5), in: RoundedRectangle(cornerRadius: 8))
    }
  }
}

// MARK: - 2026 Dynamic Harness Cockpit UI (4-State Runs/Sessions + Board + Steer + Model Switch + Stop + Add Agent)

public struct HarnessStateBadge: View {
  let state: HarnessRunState

  public init(state: HarnessRunState) {
    self.state = state
  }

  public static func color(for state: HarnessRunState) -> Color {
    switch state {
    case .running: return Theme.agent
    case .waiting: return Theme.green
    case .blocked: return Color(rgb: 0x9a5b13)
    case .stopped: return Color(rgb: 0xc0352b)
    }
  }

  private var bgColor: Color {
    switch state {
    case .running: return Theme.purple
    case .waiting: return Color(rgb: 0xe8f3ec)
    case .blocked: return Color(rgb: 0xfef6e7)
    case .stopped: return Color(rgb: 0xfdeeed)
    }
  }

  public var body: some View {
    Text(verbatim: state.rawValue)
      .font(.system(size: 10, weight: .bold, design: .monospaced))
      .foregroundStyle(Self.color(for: state))
      .padding(.horizontal, 6).frame(height: 18)
      .background(bgColor, in: Capsule())
  }
}

public struct HarnessAddAgentSheet: View {
  @ObservedObject var store: SuperAgentStore
  let runId: String
  let defaultRuntimeId: String?
  let onClose: () -> Void

  @State private var specId: String = ""
  @State private var runtimeId: String = ""
  @State private var model: String = ""
  @State private var prompt: String = ""
  @State private var standbyMode: Bool = false
  @State private var submitting = false

  private var canSubmit: Bool {
    let hasPrompt = !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    return !submitting && !specId.isEmpty && !runtimeId.isEmpty && (hasPrompt || standbyMode)
  }

  public init(
    store: SuperAgentStore,
    runId: String,
    defaultRuntimeId: String? = nil,
    onClose: @escaping () -> Void
  ) {
    self.store = store
    self.runId = runId
    self.defaultRuntimeId = defaultRuntimeId
    self.onClose = onClose
  }

  public var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack {
        Text("+ Add Agent 到协作面板").font(Theme.font(16, .bold))
        Spacer()
        Button("关闭", action: onClose).modifier(DeskPillStyle())
          .keyboardShortcut(.cancelAction)
      }

      Text(verbatim: "目标 Run: \(runId)")
        .font(.system(size: 11, design: .monospaced))
        .foregroundStyle(Theme.muted)

      VStack(alignment: .leading, spacing: 8) {
        Text("选择 Agent 蓝图 (SuperAgentSpec)").font(Theme.font(12, .semibold))
        Picker("Agent 蓝图", selection: $specId) {
          ForEach(store.specs) { sp in
            Text(verbatim: "\(sp.name) (\(sp.role))").tag(sp.id)
          }
        }
        .labelsHidden()

        Text("选择运行时 (Runtime)").font(Theme.font(12, .semibold))
        Picker("运行时", selection: $runtimeId) {
          ForEach(store.runtimes.filter { !$0.hidden }) { rt in
            Text(verbatim: "\(rt.id) · \(rt.name)").tag(rt.id)
          }
        }
        .labelsHidden()

        Text("指定模型（可选）").font(Theme.font(12, .semibold))
        TextField("例如 claude-sonnet / gpt-5 / aiden/reviewer", text: $model)
          .textFieldStyle(.plain)
          .font(.system(size: 12, design: .monospaced))
          .padding(.horizontal, 10).frame(height: 32)
          .background(Color(rgb: 0xf4f4f6), in: RoundedRectangle(cornerRadius: 8))

        Toggle("待命模式（不立即启动，显式保持 waiting）", isOn: $standbyMode)
          .font(Theme.font(11.5, .medium))

        if !standbyMode {
          Text("初始任务 Prompt（非待命模式必填）").font(Theme.font(12, .semibold))
          TextField("例如：只读审查 pkg/retry 的并发与重试边界", text: $prompt)
            .textFieldStyle(.plain)
            .font(Theme.font(12))
            .padding(.horizontal, 10).frame(height: 34)
            .background(Color(rgb: 0xf4f4f6), in: RoundedRectangle(cornerRadius: 8))
        }
      }

      HStack {
        Spacer()
        Button("取消", action: onClose).modifier(DeskPillStyle())
        Button(submitting ? "加入中…" : "确认加入面板") {
          guard canSubmit else { return }
          submitting = true
          Task {
            let trimmedModel = model.trimmingCharacters(in: .whitespacesAndNewlines)
            let trimmedPrompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
            let ok = await store.addAgentToBoard(
              runId: runId,
              specId: specId,
              runtimeId: runtimeId,
              model: trimmedModel.isEmpty ? nil : trimmedModel,
              prompt: trimmedPrompt.isEmpty ? nil : trimmedPrompt,
              standby: standbyMode
            )
            submitting = false
            if ok { onClose() }
          }
        }
        .font(Theme.font(12.5, .semibold)).foregroundStyle(.white)
        .padding(.horizontal, 15).frame(height: 30)
        .background(canSubmit ? Theme.agent : Color(rgb: 0xd0d0d5), in: Capsule())
        .disabled(!canSubmit)
      }
    }
    .padding(20)
    .frame(width: 440)
    .background(.white, in: RoundedRectangle(cornerRadius: 18))
    .overlay(RoundedRectangle(cornerRadius: 18).stroke(Theme.line, lineWidth: 1))
    .buttonStyle(.plain)
    .onAppear {
      if specId.isEmpty { specId = store.specs.first?.id ?? "" }
      if runtimeId.isEmpty {
        runtimeId = defaultRuntimeId
          ?? store.specs.first(where: { $0.id == specId })?.defaultRuntimeId
          ?? store.runtimes.first(where: { !$0.hidden })?.id
          ?? "local:claude"
      }
      if model.isEmpty, let sp = store.specs.first(where: { $0.id == specId }), !sp.model.isEmpty {
        model = sp.model
      }
    }
  }
}

public struct SuperAgentHarnessCockpitView: View {
  enum CockpitTab: String, CaseIterable, Identifiable {
    case board, diff, stream
    var id: String { rawValue }
    var label: String {
      switch self {
      case .board: return "协作面板 & Steer"
      case .diff: return "Diff 审阅"
      case .stream: return "终端流日志"
      }
    }
  }

  @ObservedObject var store: SuperAgentStore
  @ObservedObject var desk: DeskStore
  let filterRuntimeId: String?
  let initialRunId: String?
  let initialSessionId: String?

  @State private var selectedRunId: String = ""
  @State private var selectedSessionId: String = ""
  @State private var tab: CockpitTab = .board
  @State private var steerText: String = ""
  @State private var steerAction: String = "steer"
  @State private var modelDraft: String = ""
  @State private var addAgentOpen = false
  @State private var createRunOpen = false
  @State private var newRunTitle = ""
  @State private var newRunGoal = ""

  private let quickModels = ["claude-sonnet", "claude-opus", "gpt-5", "codex-mini", "aiden/model-v2"]

  public init(
    store: SuperAgentStore,
    desk: DeskStore,
    filterRuntimeId: String? = nil,
    initialRunId: String? = nil,
    initialSessionId: String? = nil
  ) {
    self.store = store
    self.desk = desk
    self.filterRuntimeId = filterRuntimeId
    self.initialRunId = initialRunId
    self.initialSessionId = initialSessionId
  }

  private var activeRun: HarnessRun? {
    store.harnessRuns.first(where: { $0.runId == selectedRunId }) ?? store.harnessRuns.first
  }

  private var visibleSessions: [HarnessSession] {
    let runSessions: [HarnessSession]
    if let run = activeRun {
      runSessions = store.harnessSessions.filter { $0.runId == run.runId }
    } else {
      runSessions = store.harnessSessions
    }
    if let filterRuntimeId {
      let filtered = runSessions.filter { $0.runtimeId == filterRuntimeId }
      return filtered.isEmpty ? runSessions : filtered
    }
    return runSessions
  }

  private var activeSession: HarnessSession? {
    visibleSessions.first(where: { $0.sessionId == selectedSessionId }) ?? visibleSessions.first
  }

  public var body: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 8) {
        Text("Dynamic Harness 驾驶舱").font(Theme.font(14, .bold))
        if let run = activeRun {
          HarnessStateBadge(state: run.state)
          if run.outboxFrozen {
            Badge(text: "Outbox 已冻结", foreground: Color(rgb: 0xc0352b), background: Color(rgb: 0xfdeeed))
          }
          Text(verbatim: "\(run.usedTokens)/\(run.budgetTokens) tok")
            .font(.system(size: 10.5, design: .monospaced))
            .foregroundStyle(Theme.muted)
        }
        Spacer()
        Button {
          Task {
            desk.syncCoreToSuperAgent()
            await store.refreshHarnessState()
          }
        } label: {
          Image(systemName: "arrow.clockwise").font(.system(size: 11, weight: .semibold))
            .frame(width: 26, height: 26).background(Color(rgb: 0xf2f2f5), in: Circle())
        }.help("刷新 Harness 运行态")

        Button {
          createRunOpen = true
        } label: {
          Text("+ New Run")
            .font(Theme.font(11.5, .semibold))
            .foregroundStyle(Theme.ink)
            .padding(.horizontal, 10).frame(height: 26)
            .background(Color(rgb: 0xf2f2f5), in: Capsule())
        }

        if let run = activeRun {
          Button("+ Add Agent") {
            addAgentOpen = true
          }
          .font(Theme.font(11.5, .semibold)).foregroundStyle(.white)
          .padding(.horizontal, 11).frame(height: 26)
          .background(Theme.agent, in: Capsule())

          Button(run.state == .stopped ? "已停止" : "Stop") {
            Task { _ = await store.stopHarnessRun(runId: run.runId) }
          }
          .font(Theme.font(11.5, .bold)).foregroundStyle(.white)
          .padding(.horizontal, 12).frame(height: 26)
          .background(run.state == .stopped ? Color(rgb: 0xd0d0d5) : Color(rgb: 0xc0352b), in: Capsule())
          .disabled(run.state == .stopped)
        }
      }

      if !store.harnessLiveEvents.isEmpty {
        ScrollView(.horizontal, showsIndicators: false) {
          HStack(spacing: 6) {
            ForEach(store.harnessLiveEvents.prefix(5)) { ev in
              HStack(spacing: 5) {
                Circle().fill(Theme.agent).frame(width: 6, height: 6)
                Text(verbatim: "\(ev.event): \(ev.summary)")
                  .font(Theme.font(10.5))
                  .foregroundStyle(Theme.ink)
                  .lineLimit(1)
              }
              .padding(.horizontal, 8).padding(.vertical, 4)
              .background(Theme.purple.opacity(0.65), in: Capsule())
            }
          }
        }
      }

      if store.harnessRuns.count > 1 {
        Picker("选择运行", selection: $selectedRunId) {
          ForEach(store.harnessRuns) { r in
            Text(verbatim: "\(r.title.isEmpty ? r.runId : r.title) [\(r.state.rawValue)]").tag(r.runId)
          }
        }
        .labelsHidden()
        .frame(maxWidth: 320)
      }

      if visibleSessions.isEmpty {
        VStack(alignment: .leading, spacing: 10) {
          SupaMecGifBannerView(name: "subagent-dispatch", aspect: 640.0 / 230.0)
            .frame(maxHeight: 176)
          Text(store.isCoreAPIConfigured
            ? "当前暂无活跃 Harness Session，可点击右上角「+ Add Agent」或由 Chief 派发 Petits Mecs 并行任务。"
            : "尚未配置 Core Loopback Token，正在等待 Core 就绪同步。")
            .font(Theme.font(12)).foregroundStyle(Theme.muted)
        }
        .padding(12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Color(rgb: 0xfffaf4), in: RoundedRectangle(cornerRadius: 12))
        .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.line, lineWidth: 1))
      } else {
        // 4-State Sessions Strip
        ScrollView(.horizontal, showsIndicators: false) {
          HStack(spacing: 8) {
            ForEach(visibleSessions) { hs in
              let isSel = hs.sessionId == activeSession?.sessionId
              Button {
                selectedSessionId = hs.sessionId
                modelDraft = hs.model
              } label: {
                VStack(alignment: .leading, spacing: 3) {
                  HStack(spacing: 6) {
                    Text(verbatim: hs.role).font(Theme.font(12, .bold))
                    HarnessStateBadge(state: hs.state)
                  }
                  Text(verbatim: "\(hs.runtimeId) · \(hs.model.isEmpty ? "default" : hs.model)")
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(Theme.muted)
                    .lineLimit(1)
                }
                .padding(.horizontal, 10).padding(.vertical, 7)
                .background(isSel ? Color(rgb: 0xfdece8) : .white, in: RoundedRectangle(cornerRadius: 10))
                .overlay(RoundedRectangle(cornerRadius: 10).stroke(isSel ? Theme.agent : Theme.line, lineWidth: isSel ? 1.3 : 1))
              }
            }
          }
        }

        if let hs = activeSession {
          // Hot-Switch Model + Metadata Strip
          HStack(spacing: 8) {
            Text(verbatim: "沙箱: \(hs.sandboxTier) · 敏感度上限: \(hs.maxSensitivity)")
              .font(.system(size: 10.5, design: .monospaced))
              .foregroundStyle(Theme.muted)
            if !hs.taintTags.isEmpty {
              Badge(text: "taint: \(hs.taintTags.joined(separator: ","))", foreground: Color(rgb: 0x9a5b13), background: Color(rgb: 0xfef6e7))
            }
            Spacer()
            Menu {
              ForEach(quickModels, id: \.self) { m in
                Button(m) {
                  modelDraft = m
                  Task { _ = await store.switchSessionModel(sessionId: hs.sessionId, model: m) }
                }
              }
            } label: {
              Text("常用模型 ▾").font(Theme.font(11, .medium)).foregroundStyle(Theme.agent)
                .padding(.horizontal, 8).frame(height: 24)
                .background(Theme.purple, in: Capsule())
            }.menuStyle(.borderlessButton).fixedSize()

            TextField("模型名", text: $modelDraft)
              .textFieldStyle(.plain)
              .font(.system(size: 11, design: .monospaced))
              .padding(.horizontal, 8).frame(width: 140, height: 24)
              .background(.white, in: RoundedRectangle(cornerRadius: 6))
              .overlay(RoundedRectangle(cornerRadius: 6).stroke(Theme.line, lineWidth: 1))

            Button("热切换模型") {
              let target = modelDraft.trimmingCharacters(in: .whitespacesAndNewlines)
              guard !target.isEmpty else { return }
              Task { _ = await store.switchSessionModel(sessionId: hs.sessionId, model: target) }
            }
            .font(Theme.font(11, .semibold)).foregroundStyle(.white)
            .padding(.horizontal, 10).frame(height: 24)
            .background(Theme.ink, in: Capsule())

            if hs.state == .stopped || hs.state == .waiting || hs.state == .blocked {
              Button("Resume") {
                Task { _ = await store.resumeHarnessSession(sessionId: hs.sessionId) }
              }
              .font(Theme.font(11, .semibold)).foregroundStyle(.white)
              .padding(.horizontal, 10).frame(height: 24)
              .background(Theme.green, in: Capsule())
            }
            if hs.state != .stopped {
              Button("Kill") {
                Task { _ = await store.killHarnessSession(sessionId: hs.sessionId) }
              }
              .font(Theme.font(11, .semibold)).foregroundStyle(.white)
              .padding(.horizontal, 10).frame(height: 24)
              .background(Color(rgb: 0xc0352b), in: Capsule())
            }
          }

          // Cockpit sub-tabs
          HStack(spacing: 2) {
            ForEach(CockpitTab.allCases) { t in
              let active = tab == t
              Button {
                tab = t
              } label: {
                Text(verbatim: t.label)
                  .font(Theme.font(11.5, .semibold))
                  .foregroundStyle(active ? Theme.ink : Theme.muted)
                  .padding(.horizontal, 10).frame(height: 25)
                  .background(active ? Color.white : .clear, in: RoundedRectangle(cornerRadius: 7))
              }
            }
          }
          .padding(2.5)
          .background(Color(rgb: 0xf0f0f3), in: RoundedRectangle(cornerRadius: 9))

          switch tab {
          case .board:
            boardAndSteerTab(runId: activeRun?.runId ?? hs.runId, session: hs)
          case .diff:
            cockpitDiffTab(session: hs)
          case .stream:
            cockpitStreamTab(session: hs)
          }
        }
      }
    }
    .padding(16)
    .background(Color(rgb: 0xfffdf9), in: RoundedRectangle(cornerRadius: 16))
    .overlay(RoundedRectangle(cornerRadius: 16).stroke(Theme.line, lineWidth: 1))
    .sheet(isPresented: $addAgentOpen) {
      if let run = activeRun {
        HarnessAddAgentSheet(store: store, runId: run.runId, defaultRuntimeId: filterRuntimeId) {
          addAgentOpen = false
        }
      }
    }
    .sheet(isPresented: $createRunOpen) {
      VStack(alignment: .leading, spacing: 12) {
        Text("新建协作 Run (Dynamic Harness)").font(Theme.font(15, .bold))
        TextField("Run 标题（例如：MR!17 并发审查）", text: $newRunTitle)
          .textFieldStyle(.roundedBorder)
        TextField("目标描述（可选）", text: $newRunGoal)
          .textFieldStyle(.roundedBorder)
        HStack {
          Spacer()
          Button("取消") { createRunOpen = false }.modifier(DeskPillStyle())
          Button("创建") {
            let t = newRunTitle.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !t.isEmpty else { return }
            let g = newRunGoal.trimmingCharacters(in: .whitespacesAndNewlines)
            Task {
              if let created = await store.createHarnessRun(title: t, goal: g) {
                selectedRunId = created.runId
                newRunTitle = ""
                newRunGoal = ""
                createRunOpen = false
              }
            }
          }
          .font(Theme.font(12, .semibold)).foregroundStyle(.white)
          .padding(.horizontal, 14).frame(height: 28)
          .background(Theme.agent, in: Capsule())
          .disabled(newRunTitle.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        }
      }
      .padding(20)
      .frame(width: 400)
      .buttonStyle(.plain)
    }
    .task(id: activeRun?.runId) {
      if let runId = activeRun?.runId, store.isCoreAPIConfigured {
        store.subscribeHarnessEvents(runId: runId)
      }
    }
    .onDisappear {
      store.stopHarnessEventStream()
    }
    .onAppear {
      if selectedRunId.isEmpty { selectedRunId = initialRunId ?? store.harnessRuns.first?.runId ?? "" }
      if selectedSessionId.isEmpty { selectedSessionId = initialSessionId ?? visibleSessions.first?.sessionId ?? "" }
      if modelDraft.isEmpty { modelDraft = activeSession?.model ?? "" }
    }
  }

  private func boardAndSteerTab(runId: String, session: HarnessSession) -> some View {
    let msgs = store.harnessBoardMessages.filter { $0.runId == runId }
    let tasks = store.harnessTasks.filter { $0.runId == runId }
    return VStack(alignment: .leading, spacing: 10) {
      if !tasks.isEmpty {
        Text(verbatim: "共享任务 DAG（\(tasks.count)）").font(Theme.font(11.5, .bold)).foregroundStyle(Theme.muted)
        ForEach(tasks) { t in
          HStack(spacing: 8) {
            Badge(text: t.status, foreground: Theme.agent, background: Theme.purple)
            Text(verbatim: t.title).font(Theme.font(12, .semibold)).lineLimit(1)
            Spacer()
            if let claimed = t.claimedBySessionId {
              Text(verbatim: claimed).font(.system(size: 10.5, design: .monospaced)).foregroundStyle(Theme.muted)
            }
          }
          .padding(.horizontal, 10).padding(.vertical, 6)
          .background(.white, in: RoundedRectangle(cornerRadius: 8))
        }
      }

      Text(verbatim: "协作面板消息 · board_messages（\(msgs.count)）").font(Theme.font(11.5, .bold)).foregroundStyle(Theme.muted)
      if msgs.isEmpty {
        Text("暂无面板消息。").font(Theme.font(11.5)).foregroundStyle(Theme.muted)
      } else {
        ForEach(msgs) { m in
          VStack(alignment: .leading, spacing: 3) {
            HStack(spacing: 6) {
              Text(verbatim: "\(m.fromSessionId) → \(m.toSessionId ?? "all")")
                .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                .foregroundStyle(Theme.agent)
              Badge(text: m.topic, foreground: Theme.muted, background: Color(rgb: 0xf2f2f5))
              Badge(text: m.trustTag, foreground: Theme.green, background: Color(rgb: 0xe8f3ec))
              Spacer()
            }
            Text(verbatim: m.body).font(Theme.font(12)).fixedSize(horizontal: false, vertical: true)
          }
          .padding(9)
          .frame(maxWidth: .infinity, alignment: .leading)
          .background(.white, in: RoundedRectangle(cornerRadius: 9))
          .overlay(RoundedRectangle(cornerRadius: 9).stroke(Theme.line, lineWidth: 1))
        }
      }

      // Steer / Interject input
      HStack(spacing: 8) {
        Picker("动作", selection: $steerAction) {
          Text("Steer").tag("steer")
          Text("Interrupt").tag("interrupt")
        }
        .labelsHidden()
        .frame(width: 96)

        TextField("向 \(session.role) (\(session.sessionId)) 发送干预指令…", text: $steerText)
          .textFieldStyle(.plain).font(Theme.font(12.5))
          .padding(.horizontal, 10).frame(height: 30)
          .background(.white, in: RoundedRectangle(cornerRadius: 8))
          .overlay(RoundedRectangle(cornerRadius: 8).stroke(Theme.line, lineWidth: 1))
          .onSubmit { sendSteer(session.sessionId) }

        Button("发送干预") { sendSteer(session.sessionId) }
          .font(Theme.font(11.5, .semibold)).foregroundStyle(.white)
          .padding(.horizontal, 12).frame(height: 30)
          .background(steerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? Color(rgb: 0xd0d0d5) : Theme.ink, in: Capsule())
          .disabled(steerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
      }
    }
  }

  private func sendSteer(_ sessionId: String) {
    let clean = steerText.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !clean.isEmpty else { return }
    steerText = ""
    Task { _ = await store.steerSession(sessionId: sessionId, message: clean, action: steerAction) }
  }

  private func cockpitDiffTab(session: HarnessSession) -> some View {
    DiffReviewView(store: store, sessionId: session.sessionId)
  }

  private func cockpitStreamTab(session: HarnessSession) -> some View {
    let linked = store.sessions.first {
      $0.id == session.sessionId || (!($0.nativeSessionId.isEmpty) && $0.nativeSessionId == session.nativeSessionId)
    }
    let liveText = store.sessionStreamingBuffers[session.sessionId] ?? ""
    let liveReasoning = store.sessionReasoningBuffers[session.sessionId] ?? ""
    let items = store.sessionTranscriptItems[session.sessionId] ?? []
    return VStack(alignment: .leading, spacing: 6) {
      HStack {
        Text(verbatim: "[harness] session=\(session.sessionId) state=\(session.state.rawValue) epoch=\(session.bootEpoch) pid=\(session.pid.map(String.init) ?? "-")")
          .font(.system(size: 11, design: .monospaced))
          .foregroundStyle(Color(rgb: 0x94a3b8))
        Spacer()
        Button("拉取结构化日志") {
          Task { _ = await store.fetchSessionTranscript(sessionId: session.sessionId) }
        }
        .font(Theme.font(10.5, .semibold))
        .foregroundStyle(.white)
        .padding(.horizontal, 8).frame(height: 22)
        .background(Color.white.opacity(0.14), in: Capsule())
      }
      if let reason = session.blockedReason, !reason.isEmpty {
        Text(verbatim: "[blocked] \(reason)")
          .font(.system(size: 11, design: .monospaced))
          .foregroundStyle(Color(rgb: 0xf5c46b))
      }
      if !liveReasoning.isEmpty {
        ScrollView {
          Text(verbatim: "[reasoning] \(liveReasoning)")
            .font(.system(size: 10.5, design: .monospaced))
            .foregroundStyle(Color(rgb: 0x94a3b8))
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(maxHeight: 90)
      }
      if !liveText.isEmpty {
        ScrollView {
          Text(verbatim: liveText)
            .font(.system(size: 11.5, design: .monospaced))
            .foregroundStyle(Color(rgb: 0x93c5fd))
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(maxHeight: 160)
      }
      if !items.isEmpty {
        ScrollView {
          VStack(alignment: .leading, spacing: 6) {
            ForEach(items) { item in
              VStack(alignment: .leading, spacing: 2) {
                HStack(spacing: 6) {
                  Text(verbatim: item.role == "tool" ? "TOOL \(item.toolName ?? "") \(item.isError ? "✗" : "✓")" : item.role.uppercased())
                    .font(.system(size: 9.5, weight: .bold, design: .monospaced))
                    .foregroundStyle(item.isError ? Color(rgb: 0xf87171) : Color(rgb: 0x6ee7b7))
                  Text(verbatim: "#\(item.seq)")
                    .font(.system(size: 9.5, design: .monospaced))
                    .foregroundStyle(Color(rgb: 0x64748b))
                }
                if !item.content.isEmpty {
                  Text(verbatim: item.content)
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(Color(rgb: 0xe2e8f0))
                    .textSelection(.enabled)
                }
                ForEach(item.toolCalls) { tc in
                  Text(verbatim: "↳ \(tc.name)(\(tc.argumentsSummary ?? ""))")
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundStyle(Color(rgb: 0xfbbf24))
                    .textSelection(.enabled)
                }
              }
              .frame(maxWidth: .infinity, alignment: .leading)
            }
          }
        }
        .frame(maxHeight: 220)
      } else if let transcript = store.sessionTranscripts[session.sessionId], !transcript.isEmpty {
        ScrollView {
          Text(verbatim: transcript)
            .font(.system(size: 11, design: .monospaced))
            .foregroundStyle(Color(rgb: 0xe2e8f0))
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(maxHeight: 200)
      } else if let linked {
        ForEach(linked.ptyLog) { row in
          Text(verbatim: "[\(DeskProjection.shortTime(row.at))] \(row.text)")
            .font(.system(size: 11, design: .monospaced))
            .foregroundStyle(Color(rgb: 0xe2e8f0))
            .frame(maxWidth: .infinity, alignment: .leading)
        }
      } else if let summary = session.summary, !summary.isEmpty {
        Text(verbatim: summary)
          .font(.system(size: 11, design: .monospaced))
          .foregroundStyle(Color(rgb: 0x6ee7b7))
      }
    }
    .padding(12)
    .frame(maxWidth: .infinity, alignment: .leading)
    .background(Color(rgb: 0x14151a), in: RoundedRectangle(cornerRadius: 10))
  }
}
