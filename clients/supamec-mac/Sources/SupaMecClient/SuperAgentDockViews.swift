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
  @ObservedObject var memory: DualBrainMemoryStore
  let size: CGFloat

  public init(memory: DualBrainMemoryStore, size: CGFloat) {
    self.memory = memory
    self.size = size
  }

  public init(store: SuperAgentStore, size: CGFloat) {
    self.memory = store.memory
    self.size = size
  }

  public var body: some View {
    let _ = memory.avatarVersion
    SuperOwnerAvatarPreview(
      profile: memory.profile,
      overrideImage: memory.ownerAvatarImage(),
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
  @ObservedObject var memory: DualBrainMemoryStore
  let size: CGFloat

  public init(memory: DualBrainMemoryStore, size: CGFloat) {
    self.memory = memory
    self.size = size
  }

  public init(store: SuperAgentStore, size: CGFloat) {
    self.memory = store.memory
    self.size = size
  }

  public var body: some View {
    let _ = memory.avatarVersion
    SuperAssistantAvatarPreview(
      profile: memory.profile,
      overrideImage: memory.assistantAvatarImage(),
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
    if let url = SupaMecClientResources.bundle.url(forResource: fileName, withExtension: nil, subdirectory: "sprites") {
      return url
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
        .strokeBorder(Color(rgb: 0x18181b), lineWidth: stroke)
        .padding(size * 0.08)
      VStack(spacing: size * 0.07) {
        RoundedRectangle(cornerRadius: max(1, size * 0.04))
          .fill(Color(rgb: 0x18181b))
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
  @ObservedObject var harness: HarnessCockpitStore
  @ObservedObject var memory: DualBrainMemoryStore
  let reduceMotion: Bool
  let onReturnNormal: () -> Void

  @StateObject private var spritePlayer = SpritePlayerCoordinator()
  @State private var stripHover = false
  @State private var gearHover = false
  @State private var spinPhase: Double = 0
  @State private var pulsePhase: Bool = false

  public init(store: SuperAgentStore, reduceMotion: Bool, onReturnNormal: @escaping () -> Void) {
    self.store = store
    self.harness = store.harness
    self.memory = store.memory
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
                  harness: harness,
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
        .help("\(memory.profile.name) · Super Agent 空间 (⌘0)，右键换头像")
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
    harness.hosts.compactMap { h in
      let list = harness.runtimes.filter { $0.hostId == h.id && !$0.hidden }
      return list.isEmpty ? nil : (h, list)
    }
  }
}
