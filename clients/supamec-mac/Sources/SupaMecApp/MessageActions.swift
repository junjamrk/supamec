import AppKit
import Foundation
import SwiftUI
import UniformTypeIdentifiers

struct DesktopError: LocalizedError {
  let message: String
  var errorDescription: String? { message }
}
struct DirectoryHit: Codable, Identifiable {
  let id: String
  let type: String
  let title: String
  let summary: String
}
extension Message {
  var sdkAttachmentFilename: String? {
    if let attachmentName { return attachmentName }
    guard ["file", "media"].contains(type.lowercased()),
      let marker = ["[文件] ", "[视频] "].first(where: { text.hasPrefix($0) }),
      let end = text.range(of: " (", options: .backwards)
    else { return nil }
    let name = String(text[..<end.lowerBound].dropFirst(marker.count))
    return name.isEmpty ? nil : name
  }
  var sdkAttachmentKey: String? {
    let type = type.lowercased()
    if type == "image", let key = rich?.blocks.first(where: { $0.kind == "image" })?.key {
      return key
    }
    let prefixes = [
      "image": "[图片]", "file": "[文件]", "media": "[视频]", "audio": "[语音]", "sticker": "[表情包]",
    ]
    guard let prefix = prefixes[type], text.hasPrefix(prefix),
      let marker = text.range(of: type == "image" ? "imageKey=" : "key=", options: .backwards)
    else { return nil }
    let tail = text[marker.upperBound...]
    let candidate = tail.prefix { $0 != ")" && !$0.isWhitespace }
    guard candidate.range(of: #"^[A-Za-z0-9_.-]{1,200}$"#, options: .regularExpression) != nil
    else { return nil }
    return String(candidate)
  }
}
/// Messages in the local workspace live on this Mac; agent commands in them run through Core.
enum ChatMutation {
  case upsert(Message)
  case recall(chatId: String, messageId: String)
}
typealias CommitMessage = @MainActor (ChatMutation) -> Void

struct ReplySelection: Codable, Equatable {
  let id: String
  let excerpt: String
  let thread: Bool
}
struct StoredAttachment: Codable, Equatable {
  let slot: UUID
  let name: String
  let image: Bool
}
struct ChatDraft: Codable {
  var text = ""
  var file: StoredAttachment?
  var reply: ReplySelection?
  var hasBody: Bool { !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || file != nil }
}

@MainActor
final class MessageActions: ObservableObject {
  @Published private var drafts: [String: ChatDraft]
  @Published private(set) var busy = Set<String>()
  @Published private var notices = [String: String]()
  @Published var previewURL: URL?
  private let defaults: UserDefaults
  private let storage: URL
  private var media: [String: StoredAttachment]
  private var previewDirectory: URL?
  private let draftKey = "conversationDrafts.v1", mediaKey = "conversationMedia.v1"

  init(defaults: UserDefaults = .standard, storage: URL? = nil) {
    self.defaults = defaults
    self.storage =
      storage
      ?? FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
      .appendingPathComponent("SupaMec/MessageAttachments", isDirectory: true)
    drafts =
      defaults.data(forKey: draftKey).flatMap {
        try? JSONDecoder().decode([String: ChatDraft].self, from: $0)
      } ?? [:]
    media =
      defaults.data(forKey: mediaKey).flatMap {
        try? JSONDecoder().decode([String: StoredAttachment].self, from: $0)
      } ?? [:]
  }
  func scope(_ chat: String) -> String { "local:" + chat }
  func draft(_ chat: String) -> ChatDraft { drafts[scope(chat)] ?? ChatDraft() }
  func notice(_ chat: String) -> String { notices[scope(chat)] ?? "" }
  func report(_ value: String, _ chat: String) { notices[scope(chat)] = value }
  func isBusy(_ chat: String) -> Bool { busy.contains(scope(chat)) }
  private func store(_ draft: ChatDraft, _ chat: String) {
    drafts[scope(chat)] = draft.hasBody || draft.reply != nil ? draft : nil
    if let bytes = try? JSONEncoder().encode(drafts) { defaults.set(bytes, forKey: draftKey) }
  }
  private func updateDraft(_ chat: String, _ change: (inout ChatDraft) -> Void) {
    guard !isBusy(chat) else { return }
    var d = draft(chat)
    change(&d)
    store(d, chat)
  }
  func setText(_ value: String, _ chat: String) {
    updateDraft(chat) { $0.text = value }
  }
  func mention(_ person: DirectoryHit, _ chat: String) {
    updateDraft(chat) { d in
      d.text +=
        (d.text.isEmpty || d.text.last?.isWhitespace == true ? "" : " ") + "@" + person.title + " "
    }
  }
  func beginReply(_ m: Message, inThread: Bool) {
    updateDraft(m.chatId) {
      let root = (inThread && !(m.anchor ?? "").isEmpty) ? (m.anchor ?? m.id) : m.id
      $0.reply = ReplySelection(
        id: root, excerpt: m.title + " · " + String(m.body.prefix(100)), thread: inThread)
    }
  }
  func clearReply(_ chat: String) {
    updateDraft(chat) { $0.reply = nil }
  }
  private func fileURL(_ item: StoredAttachment) -> URL {
    storage.appendingPathComponent(item.slot.uuidString)
  }
  func removeFile(_ chat: String) {
    let old = draft(chat).file
    updateDraft(chat) { $0.file = nil }
    if let old { removeIfUnused(old) }
  }
  private func removeIfUnused(_ item: StoredAttachment) {
    guard !media.values.contains(item), !drafts.values.contains(where: { $0.file == item }) else {
      return
    }
    try? FileManager.default.removeItem(at: fileURL(item))
  }
  private func indexFile(_ item: StoredAttachment, message: Message) {
    media[scope(message.chatId) + "/" + message.id] = item
    if let bytes = try? JSONEncoder().encode(media) { defaults.set(bytes, forKey: mediaKey) }
  }
  func attach(_ url: URL, asImage: Bool, chat: String) async {
    let k = scope(chat)
    guard busy.insert(k).inserted else { return }
    defer { busy.remove(k) }
    let file = StoredAttachment(
      slot: UUID(), name: Self.safeName(url.lastPathComponent), image: asImage)
    do {
      let storage = self.storage
      let dest = fileURL(file)
      try await Task.detached {
        let scoped = url.startAccessingSecurityScopedResource()
        defer { if scoped { url.stopAccessingSecurityScopedResource() } }
        let props = try url.resourceValues(forKeys: [.isRegularFileKey])
        guard props.isRegularFile == true else { throw DesktopError(message: "请选择一个文件") }
        try FileManager.default.createDirectory(
          at: storage, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try FileManager.default.copyItem(at: url.resolvingSymlinksInPath(), to: dest)
      }.value
      var d = draft(chat)
      let old = d.file
      d.file = file
      store(d, chat)
      if let old { removeIfUnused(old) }
      notices[k] = ""
    } catch {
      removeIfUnused(file)
      notices[k] = error.localizedDescription
    }
  }
  func send(_ chat: Chat, commit: CommitMessage) async {
    let k = scope(chat.id)
    var d = draft(chat.id)
    guard d.hasBody, busy.insert(k).inserted else { return }
    defer { busy.remove(k) }
    notices[k] = ""
    func sent(_ text: String, _ type: String, _ file: StoredAttachment? = nil) {
      var m = Message(
        id: UUID().uuidString, chatId: chat.id, sender: "me", name: "我", own: true, text: text,
        type: type, position: 0, time: Date().timeIntervalSince1970 * 1000)
      m.anchor = d.reply?.thread == true ? d.reply?.id : nil
      m.replyTo = d.reply?.id
      m.replyExcerpt = d.reply?.excerpt
      m.attachmentName = file?.name
      if let file { indexFile(file, message: m) }
      commit(.upsert(m))
    }
    if let file = d.file {
      sent(file.name, file.image ? "image" : "file", file)
      d.file = nil
      store(d, chat.id)
      removeIfUnused(file)
    }
    if !d.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      sent(d.text, "text")
    }
    store(ChatDraft(), chat.id)
  }
  func recall(_ m: Message, commit: CommitMessage) {
    let k = scope(m.chatId)
    guard m.own, !busy.contains(k) else { return }
    commit(.recall(chatId: m.chatId, messageId: m.id))
    if let file = media.removeValue(forKey: k + "/" + m.id) {
      if let bytes = try? JSONEncoder().encode(media) { defaults.set(bytes, forKey: mediaKey) }
      removeIfUnused(file)
    }
    notices[k] = DesktopPreferences.shared.text("已撤回消息", "Message recalled")
  }
  func forward(_ m: Message, to chat: Chat, commit: CommitMessage) {
    let k = scope(m.chatId)
    guard !busy.contains(k) else { return }
    var copy = m
    copy.id = UUID().uuidString
    copy.chatId = chat.id
    copy.own = true
    copy.sender = "me"
    copy.name = "我"
    copy.role = nil
    copy.clock = nil
    copy.replyTo = nil
    copy.replyExcerpt = nil
    copy.anchor = nil
    copy.time = Date().timeIntervalSince1970 * 1000
    copy.position = 0
    if let file = media[k + "/" + m.id] { indexFile(file, message: copy) }
    commit(.upsert(copy))
    notices[k] = DesktopPreferences.shared.text("已转发至 ", "Forwarded to ") + chat.title
  }

  static func canDownload(_ m: Message) -> Bool {
    let t = m.type.lowercased()
    return m.attachmentName != nil || m.decoration == "chart"
      || ["image", "file", "media", "video", "audio", "sticker", "图片", "文件", "视频", "语音"].contains(t)
  }
  private static func safeName(_ raw: String) -> String {
    let safe = raw.components(
      separatedBy: CharacterSet.controlCharacters.union(CharacterSet(charactersIn: "/:\\"))
    ).joined(separator: "_")
    guard !safe.isEmpty, safe != ".", safe != ".." else { return "attachment" }
    var result = safe
    while result.utf8.count > 245 { result.removeLast() }
    return result.isEmpty ? "attachment" : result
  }
  private func nameFor(_ m: Message) -> String {
    if let name = m.sdkAttachmentFilename { return Self.safeName(name) }
    if m.decoration == "chart" { return "chart.png" }
    if m.type.lowercased() == "image" || m.type == "图片" {
      return "image-" + Self.safeName(m.id) + ".jpg"
    }
    if m.text.count < 150 && m.text.contains(".") { return Self.safeName(m.text) }
    return "attachment-" + Self.safeName(m.id)
  }
  func localMedia(_ m: Message) -> URL? {
    if let f = media[scope(m.chatId) + "/" + m.id] { return fileURL(f) }
    if m.decoration == "chart" { return Assets.file("chart") }
    return nil
  }
  func attachment(_ m: Message, preview: Bool, resourceKey: String? = nil) async {
    let k = scope(m.chatId)
    guard Self.canDownload(m) || resourceKey != nil, busy.insert(k).inserted else { return }
    defer { busy.remove(k) }
    let filename =
      resourceKey != nil && m.type.lowercased() == "post"
      ? "image-" + Self.safeName(m.id) + ".jpg" : nameFor(m)
    var output: URL?
    if !preview {
      let panel = NSSavePanel()
      panel.nameFieldStringValue = filename
      panel.canCreateDirectories = true
      panel.directoryURL = DesktopPreferences.shared.downloadDirectory
      guard panel.runModal() == .OK, let dest = panel.url else { return }
      output = dest
    }
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(
      "supamec-preview-" + UUID().uuidString, isDirectory: true)
    var keep = false
    defer { if !keep { try? FileManager.default.removeItem(at: dir) } }
    do {
      try FileManager.default.createDirectory(
        at: dir, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
      let item = dir.appendingPathComponent(filename)
      if let f = media[k + "/" + m.id] {
        try FileManager.default.copyItem(at: fileURL(f), to: item)
      } else if m.decoration == "chart" {
        try FileManager.default.copyItem(at: Assets.file("chart"), to: item)
      } else {
        throw DesktopError(message: "本地附件未找到")
      }
      if let output {
        let scope = output.startAccessingSecurityScopedResource()
        defer { if scope { output.stopAccessingSecurityScopedResource() } }
        let destDir = output.deletingLastPathComponent()
        let tmp = destDir.appendingPathComponent(".supamec-" + UUID().uuidString)
        defer { try? FileManager.default.removeItem(at: tmp) }
        try FileManager.default.copyItem(at: item, to: tmp)
        if FileManager.default.fileExists(atPath: output.path) {
          _ = try FileManager.default.replaceItemAt(output, withItemAt: tmp)
        } else {
          try FileManager.default.moveItem(at: tmp, to: output)
        }
        notices[k] = DesktopPreferences.shared.text("已保存 ", "Saved ") + output.lastPathComponent
      } else {
        closePreview()
        keep = true
        previewDirectory = dir
        previewURL = item
      }
    } catch { notices[k] = error.localizedDescription }
  }
  func closePreview() {
    previewURL = nil
    if let dir = previewDirectory { try? FileManager.default.removeItem(at: dir) }
    previewDirectory = nil
  }
}
