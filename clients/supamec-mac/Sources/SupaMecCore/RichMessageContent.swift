import AppKit
import ImageIO
import SwiftUI

struct RichPayload: Codable, Equatable {
  var title: String?
  var blocks: [RichBlock]
}
struct RichBlock: Codable, Equatable {
  var kind: String
  var runs: [RichRun]
  var prefix: String?
  var key: String?
  var width: Double?
  var height: Double?
  var alt: String?
}
struct RichRun: Codable, Equatable {
  var kind: String
  var text: String
  var url: String?
  var userId: String?
  var styles: [String]?
}
extension Message {
  var richContent: RichPayload? {
    if let rich, !rich.blocks.isEmpty { return rich }
    if ["image", "图片"].contains(type.lowercased()) {
      return RichPayload(blocks: [RichBlock(kind: "image", runs: [], key: sdkAttachmentKey)])
    }
    return nil
  }
}
struct RichMessageContent: View {
  let message: Message
  let content: RichPayload
  let live: Bool
  let api: Backend
  @ObservedObject var actions: MessageActions
  var accountID: String? = nil
  @ObservedObject private var prefs = DesktopPreferences.shared
  @State private var expanded = false
  private var isLong: Bool {
    content.blocks.count > 18
      || content.blocks.reduce(0) { $0 + $1.runs.reduce(0) { $0 + $1.text.count } } > 1000
  }
  private var folded: Bool { !prefs.expandLongMessages && !expanded && isLong }
  var body: some View {
    if content.blocks.count == 1, content.blocks[0].kind == "image", (content.title ?? "").isEmpty {
      InlineMessageImage(
        message: message, block: content.blocks[0], live: live, api: api, actions: actions,
        accountID: accountID)
    } else {
      bodyContent
    }
  }
  private var bodyContent: some View {
    VStack(alignment: .leading, spacing: 7) {
      if let title = content.title, !title.isEmpty {
        Text(verbatim: title).font(Theme.font(prefs.messageFontSize, .semibold)).textSelection(
          .enabled)
      }
      ForEach(0..<(folded ? min(6, content.blocks.count) : content.blocks.count), id: \.self) {
        index in
        let b = content.blocks[index]
        switch b.kind {
        case "image":
          InlineMessageImage(
            message: message, block: b, live: live, api: api, actions: actions, accountID: accountID
          )
        case "rule": Divider().frame(maxWidth: 320)
        case "quote":
          HStack(alignment: .top, spacing: 7) {
            RoundedRectangle(cornerRadius: 2).fill(.secondary.opacity(0.45)).frame(width: 3)
            text(b)
          }.fixedSize(horizontal: false, vertical: true)
        case "code":
          text(b).padding(8).background(
            .secondary.opacity(0.09), in: RoundedRectangle(cornerRadius: 5))
        default: text(b)
        }
      }
      if isLong && !prefs.expandLongMessages {
        Button(expanded ? prefs.text("收起", "Show less") : prefs.text("展开全文", "Show more")) {
          expanded.toggle()
        }
        .font(Theme.font(12, .semibold)).foregroundStyle(Color(rgb: 0x2e5fd0))
      }
    }.padding(.horizontal, 14).padding(.vertical, 9)
      .background(
        Color(rgb: (message.own || message.role == "Human") ? 0xe3f3ec : 0xf5f5f7),
        in: Bubble(own: message.own)
      )
      .onChange(of: message.id) { _ in expanded = false }
  }
  private func text(_ block: RichBlock) -> some View {
    Text(Self.attributed(block, size: prefs.messageFontSize)).lineLimit(folded ? 8 : nil).fixedSize(
      horizontal: false, vertical: true
    )
    .textSelection(.enabled).frame(minHeight: 8, alignment: .leading)
  }
  static func attributed(_ block: RichBlock, size: CGFloat) -> AttributedString {
    var result = AttributedString(block.prefix ?? "")
    for s in block.runs {
      var run = AttributedString(s.text)
      let styles = s.styles ?? []
      let weight: Font.Weight =
        block.kind == "heading" || styles.contains("bold") ? .semibold : .regular
      var font =
        (block.kind == "code" || styles.contains("code"))
        ? Font.system(size: size, weight: weight, design: .monospaced) : Theme.font(size, weight)
      if styles.contains("italic") { font = font.italic() }
      run.font = font
      if styles.contains("underline") { run.underlineStyle = .single }
      if styles.contains("strike") { run.strikethroughStyle = .single }
      if s.kind == "mention" { run.foregroundColor = Color(red: 0.08, green: 0.39, blue: 0.31) }
      if s.kind == "link", let raw = s.url, let u = URL(string: raw),
        let scheme = u.scheme?.lowercased(), ["http", "https", "mailto"].contains(scheme)
      {
        run.link = u
        run.foregroundColor = Color(rgb: 0x2e5fd0)
        run.underlineStyle = .single
      }
      result.append(run)
    }
    return result
  }
}

@MainActor
final class MessageThumbnailCache {
  static let shared = MessageThumbnailCache()
  private let cache = NSCache<NSString, NSImage>()
  // CGImage is immutable. Construct the mutable AppKit wrapper on the main actor.
  private struct Pixels: @unchecked Sendable { let image: CGImage }
  private struct Transfer {
    let job: Task<Pixels, Error>
    var users: Set<UUID>
  }
  private var pending: [String: Transfer] = [:]
  private var slots = 3
  private var waiters = [CheckedContinuation<Void, Never>]()
  init() {
    cache.totalCostLimit = 48 * 1024 * 1024
    cache.countLimit = 128
  }
  private func acquire() async {
    if slots > 0 {
      slots -= 1
      return
    }
    await withCheckedContinuation { waiters.append($0) }
  }
  private func release() {
    if waiters.isEmpty { slots += 1 } else { waiters.removeFirst().resume() }
  }
  private func leave(_ id: String, _ user: UUID) {
    guard var entry = pending[id], entry.users.remove(user) != nil else { return }
    if entry.users.isEmpty {
      entry.job.cancel()
      pending.removeValue(forKey: id)
    } else {
      pending[id] = entry
    }
  }
  func image(
    id: String, message: Message, key: String?, live: Bool, api: Backend, actions: MessageActions
  ) async throws -> NSImage {
    try Task.checkCancellation()
    if let value = cache.object(forKey: id as NSString) { return value }
    let user = UUID()
    let work: Task<Pixels, Error>
    if var current = pending[id] {
      current.users.insert(user)
      pending[id] = current
      work = current.job
    } else {
      work = Task<Pixels, Error> {
        await acquire()
        defer { release() }
        try Task.checkCancellation()
        let temp = FileManager.default.temporaryDirectory.appendingPathComponent(
          "supamec-image-" + UUID().uuidString)
        var shouldClean = false
        defer { if shouldClean { try? FileManager.default.removeItem(at: temp) } }
        let file: URL
        if let local = actions.localMedia(message, live: live) {
          file = local
        } else if live && (key != nil || message.type.lowercased() == "image") {
          shouldClean = true
          try await api.download(message, to: temp, resourceKey: key, timeout: 24)
          file = temp
        } else {
          throw BackendError(message: "未找到图片资源")
        }
        return try await Task.detached(priority: .utility) {
          guard let source = CGImageSourceCreateWithURL(file as CFURL, nil),
            let cg = CGImageSourceCreateThumbnailAtIndex(
              source, 0,
              [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: 720,
                kCGImageSourceShouldCacheImmediately: true,
              ] as CFDictionary)
          else { throw BackendError(message: "无法解码图片") }
          return Pixels(image: cg)
        }.value
      }
      pending[id] = Transfer(job: work, users: [user])
    }
    defer { leave(id, user) }
    let pixels = try await withTaskCancellationHandler {
      try await work.value
    } onCancel: {
      Task { @MainActor in self.leave(id, user) }
    }
    try Task.checkCancellation()
    let cg = pixels.image
    let result = NSImage(cgImage: cg, size: NSSize(width: cg.width, height: cg.height))
    cache.setObject(
      result, forKey: id as NSString, cost: Int(result.size.width * result.size.height * 4))
    return result
  }
}

private struct InlineMessageImage: View {
  let message: Message
  let block: RichBlock
  let live: Bool
  let api: Backend
  @ObservedObject var actions: MessageActions
  let accountID: String?
  @ObservedObject private var prefs = DesktopPreferences.shared
  @State private var loaded: NSImage?
  @State private var failed = false
  @State private var attempt = 0
  private var cacheId: String {
    [
      api.base.absoluteString, accountID ?? "", live ? "live" : "local", message.chatId, message.id,
      block.key ?? "",
    ].joined(separator: "/")
  }
  private var size: CGSize {
    let w = loaded?.size.width ?? block.width ?? 238
    let h = loaded?.size.height ?? block.height ?? 136
    let factor = min(1, 290 / max(w, 1), 210 / max(h, 1))
    return CGSize(width: max(32, w * factor), height: max(28, h * factor))
  }
  var body: some View {
    Group {
      if let loaded {
        Button {
          Task {
            await actions.attachment(
              message, live: live, api: api, preview: true, resourceKey: block.key)
          }
        } label: {
          Image(nsImage: loaded).resizable().interpolation(.high).scaledToFit()
            .frame(width: size.width, height: size.height).clipShape(
              RoundedRectangle(cornerRadius: 8))
        }.buttonStyle(.plain)
          .accessibilityLabel(block.alt ?? prefs.text("预览图片", "Preview image"))
          .contextMenu {
            Button(prefs.text("预览图片", "Preview image")) {
              Task {
                await actions.attachment(
                  message, live: live, api: api, preview: true, resourceKey: block.key)
              }
            }
            Button(prefs.text("存储图片…", "Save image…")) {
              Task {
                await actions.attachment(
                  message, live: live, api: api, preview: false, resourceKey: block.key)
              }
            }
          }
      } else {
        VStack(spacing: 6) {
          if failed {
            Image(systemName: "photo")
            Button(prefs.text("重新载入图片", "Retry image")) {
              failed = false
              attempt += 1
            }
          } else {
            ProgressView().controlSize(.small)
            Text(prefs.text("载入图片…", "Loading image…")).font(.caption)
          }
        }.font(.caption).foregroundStyle(.secondary)
          .frame(width: max(118, size.width), height: max(56, size.height))
          .background(.secondary.opacity(0.07), in: RoundedRectangle(cornerRadius: 8))
      }
    }.task(id: cacheId + "#" + String(attempt)) {
      loaded = nil
      failed = false
      do {
        let image = try await MessageThumbnailCache.shared.image(
          id: cacheId, message: message, key: block.key, live: live, api: api, actions: actions)
        try Task.checkCancellation()
        loaded = image
      } catch { if !Task.isCancelled { failed = true } }
    }
  }
}
