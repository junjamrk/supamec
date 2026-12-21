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
    return fallback.isEmpty ? String(sessionText("me_short").prefix(2)) : String(fallback.prefix(1))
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

  func frame(for runtimeId: String, reduceMotion: Bool) -> Int? {
    !reduceMotion && activeRuntimeId == runtimeId ? frameIndex : nil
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
  // A value change must reach this view when the player's frame advances.
  var frameIndex: Int? = nil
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
    if let frameIndex {
      let frames = SpriteSheetCache.frames(for: preset)
      if !frames.isEmpty {
        return frames[frameIndex % frames.count]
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
