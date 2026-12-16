import AppKit
import Foundation
import SwiftUI
import UniformTypeIdentifiers

struct DirectoryHit: Codable, Identifiable {
  let id: String
  let type: String
  let title: String
  let summary: String
}
private struct SentReceipt: Decodable {
  let chatId: String
  let messageId: String
}
struct ChatMention: Codable, Equatable {
  let userId: String
  let name: String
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
private struct RecipientReply: Decodable { let chatId: String }

extension Backend {
  func peopleAndGroups(_ query: String) async throws -> [DirectoryHit] {
    try await get("messages/directory", [.init(name: "q", value: query)])
  }
  func openRecipient(_ hit: DirectoryHit) async throws -> Chat {
    if hit.type == "group" { return Chat(id: hit.id, name: hit.title, preview: hit.summary) }
    guard hit.type == "user" else { throw BackendError(message: "联系人类型无效") }
    let result: RecipientReply = try await messagePost("open", ["userId": hit.id])
    return Chat(id: result.chatId, name: hit.title, preview: hit.summary)
  }
  fileprivate func messagePost<T: Decodable>(
    _ path: String, _ body: [String: Any], key: UUID? = nil
  ) async throws -> T {
    var req = request("messages/" + path, post: true)
    req.setValue("application/json", forHTTPHeaderField: "Content-Type")
    req.setValue(key?.uuidString, forHTTPHeaderField: "Idempotency-Key")
    req.httpBody = try JSONSerialization.data(withJSONObject: body, options: [.sortedKeys])
    return try JSONDecoder().decode(T.self, from: await data(req))
  }
  fileprivate func sendFile(_ file: StoredAttachment, from url: URL, chat: String, draft: ChatDraft)
    async throws -> SentReceipt
  {
    var items = [
      URLQueryItem(name: "chat", value: chat), .init(name: "name", value: file.name),
      .init(name: "kind", value: file.image ? "image" : "file"),
    ]
    if let reply = draft.reply {
      items += [
        .init(name: "reply", value: reply.id),
        .init(name: "thread", value: reply.thread ? "1" : "0"),
      ]
    }
    var req = request("messages/attachment", query: items, post: true)
    req.setValue(draft.fileKey.uuidString, forHTTPHeaderField: "Idempotency-Key")
    req.setValue("application/octet-stream", forHTTPHeaderField: "Content-Type")
    req.timeoutInterval = 240
    let (bytes, response) = try await session.upload(for: req, fromFile: url)
    guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
      let reason = (try? JSONDecoder().decode([String: String].self, from: bytes))?["error"]
      throw BackendError(message: reason ?? "附件未取得发送回执")
    }
    return try JSONDecoder().decode(SentReceipt.self, from: bytes)
  }
  func download(
    _ m: Message, to output: URL, resourceKey: String? = nil, timeout: TimeInterval = 240
  ) async throws {
    var req = request(
      "messages/download",
      query: [.init(name: "chat", value: m.chatId), .init(name: "message", value: m.id)])
    req.setValue("1", forHTTPHeaderField: "X-SupaMec-Local")
    req.setValue(resourceKey ?? m.sdkAttachmentKey, forHTTPHeaderField: "X-SupaMec-Resource")
    req.timeoutInterval = timeout
    let (temp, response) = try await session.download(for: req)
    guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode) else {
      let reason = (try? Data(contentsOf: temp)).flatMap {
        try? JSONDecoder().decode([String: String].self, from: $0)["error"]
      }
      throw BackendError(message: reason ?? "附件下载失败")
    }
    try FileManager.default.copyItem(at: temp, to: output)
  }
}

enum ChatMutation {
  case upsert(live: Bool, message: Message)
  case recall(live: Bool, chatId: String, messageId: String)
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
  var mentions: [ChatMention] = []
  var file: StoredAttachment?
  var reply: ReplySelection?
  var textKey = UUID()
  var fileKey = UUID()
  var uncertain = false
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
      .appendingPathComponent("SupaMecMac/MessageAttachments", isDirectory: true)
    drafts =
      defaults.data(forKey: draftKey).flatMap {
        try? JSONDecoder().decode([String: ChatDraft].self, from: $0)
      } ?? [:]
    media =
      defaults.data(forKey: mediaKey).flatMap {
        try? JSONDecoder().decode([String: StoredAttachment].self, from: $0)
      } ?? [:]
  }
  func scope(_ chat: String, _ live: Bool) -> String { (live ? "lark:" : "local:") + chat }
  func draft(_ chat: String, _ live: Bool) -> ChatDraft { drafts[scope(chat, live)] ?? ChatDraft() }
  func notice(_ chat: String, _ live: Bool) -> String { notices[scope(chat, live)] ?? "" }
  func report(_ value: String, _ chat: String, _ live: Bool) { notices[scope(chat, live)] = value }
  func isBusy(_ chat: String, _ live: Bool) -> Bool { busy.contains(scope(chat, live)) }
  private func store(_ draft: ChatDraft, _ chat: String, _ live: Bool) {
    let k = scope(chat, live)
    drafts[k] = draft.hasBody || draft.reply != nil ? draft : nil
    if let bytes = try? JSONEncoder().encode(drafts) { defaults.set(bytes, forKey: draftKey) }
  }
  private func updateDraft(_ chat: String, _ live: Bool, _ change: (inout ChatDraft) -> Void) {
    guard !isBusy(chat, live) else { return }
    var d = draft(chat, live)
    change(&d)
    store(d, chat, live)
  }
  func setText(_ value: String, _ chat: String, _ live: Bool) {
    updateDraft(chat, live) { d in
      d.text = value
      d.textKey = UUID()
      d.mentions = d.mentions.filter { value.contains("@" + $0.name) }
    }
  }
  func mention(_ person: DirectoryHit, _ chat: String, _ live: Bool) {
    updateDraft(chat, live) { d in
      d.text +=
        (d.text.isEmpty || d.text.last?.isWhitespace == true ? "" : " ") + "@" + person.title + " "
      if live && !d.mentions.contains(where: { $0.userId == person.id }) {
        d.mentions.append(ChatMention(userId: person.id, name: person.title))
      }
      d.textKey = UUID()
    }
  }
  func beginReply(_ m: Message, live: Bool, inThread: Bool) {
    updateDraft(m.chatId, live) {
      let root = (inThread && !(m.anchor ?? "").isEmpty) ? (m.anchor ?? m.id) : m.id
      $0.reply = ReplySelection(
        id: root, excerpt: m.title + " · " + String(m.body.prefix(100)), thread: inThread)
      $0.textKey = UUID()
      $0.fileKey = UUID()
    }
  }
  func clearReply(_ chat: String, _ live: Bool) {
    updateDraft(chat, live) {
      $0.reply = nil
      $0.textKey = UUID()
      $0.fileKey = UUID()
    }
  }
  private func fileURL(_ item: StoredAttachment) -> URL {
    storage.appendingPathComponent(item.slot.uuidString)
  }
  func removeFile(_ chat: String, _ live: Bool) {
    let old = draft(chat, live).file
    updateDraft(chat, live) {
      $0.file = nil
      $0.fileKey = UUID()
    }
    if let old { removeIfUnused(old) }
  }
  private func removeIfUnused(_ item: StoredAttachment) {
    guard !media.values.contains(item), !drafts.values.contains(where: { $0.file == item }) else {
      return
    }
    try? FileManager.default.removeItem(at: fileURL(item))
  }
  private func indexFile(_ item: StoredAttachment, message: Message, live: Bool) {
    media[scope(message.chatId, live) + "/" + message.id] = item
    if let bytes = try? JSONEncoder().encode(media) { defaults.set(bytes, forKey: mediaKey) }
  }
  func attach(_ url: URL, asImage: Bool, chat: String, live: Bool) async {
    let k = scope(chat, live)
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
        let props = try url.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
        guard props.isRegularFile == true else { throw BackendError(message: "请选择一个文件") }
        if live && (props.fileSize ?? 0) > 100 * 1024 * 1024 {
          throw BackendError(message: "飞书上传上限为 100 MiB")
        }
        try FileManager.default.createDirectory(
          at: storage, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
        try FileManager.default.copyItem(at: url.resolvingSymlinksInPath(), to: dest)
      }.value
      var d = draft(chat, live)
      let old = d.file
      d.file = file
      d.fileKey = UUID()
      store(d, chat, live)
      if let old { removeIfUnused(old) }
      notices[k] = ""
    } catch {
      removeIfUnused(file)
      notices[k] = error.localizedDescription
    }
  }
  func resetUncertain(_ chat: String, _ live: Bool) {
    updateDraft(chat, live) {
      $0.uncertain = false
      $0.textKey = UUID()
      $0.fileKey = UUID()
    }
    notices[scope(chat, live)] = ""
  }
  func send(_ chat: Chat, live: Bool, api: Backend, commit: CommitMessage) async {
    let k = scope(chat.id, live)
    var d = draft(chat.id, live)
    guard d.hasBody, !d.uncertain, busy.insert(k).inserted else { return }
    defer { busy.remove(k) }
    notices[k] = ""
    func sent(_ id: String, _ text: String, _ type: String, _ file: StoredAttachment? = nil) {
      var m = Message(
        id: id, chatId: chat.id, sender: "me", name: "我", own: true, text: text, type: type,
        position: 0, time: Date().timeIntervalSince1970 * 1000)
      m.anchor = d.reply?.thread == true ? d.reply?.id : nil
      m.replyTo = d.reply?.id
      m.replyExcerpt = d.reply?.excerpt
      m.attachmentName = file?.name
      if let file { indexFile(file, message: m, live: live) }
      commit(.upsert(live: live, message: m))
    }
    do {
      // If the app exits before a receipt arrives, keep the draft but require
      // the sender to check the conversation before making another attempt.
      if live {
        d.uncertain = true
        store(d, chat.id, true)
      }
      if let file = d.file {
        let id =
          live
          ? try await api.sendFile(file, from: fileURL(file), chat: chat.id, draft: d).messageId
          : UUID().uuidString
        sent(id, file.name, file.image ? "image" : "file", file)
        d.file = nil
        store(d, chat.id, live)
        removeIfUnused(file)
      }
      if !d.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        var args: [String: Any] = ["chatId": chat.id, "text": d.text]
        if let r = d.reply {
          args["replyTo"] = r.id
          args["inThread"] = r.thread
        }
        if !d.mentions.isEmpty {
          args["mentions"] = d.mentions.map { ["userId": $0.userId, "name": $0.name] }
        }
        let id: String
        if live {
          let receipt: SentReceipt = try await api.messagePost("send", args, key: d.textKey)
          id = receipt.messageId
        } else {
          id = UUID().uuidString
        }
        sent(id, d.text, "text")
      }
      store(ChatDraft(), chat.id, live)
    } catch {
      d.uncertain = live
      store(d, chat.id, live)
      notices[k] = error.localizedDescription
    }
  }
  func recall(_ m: Message, live: Bool, api: Backend, commit: CommitMessage) async {
    let k = scope(m.chatId, live)
    guard m.own, busy.insert(k).inserted else { return }
    defer { busy.remove(k) }
    do {
      if live {
        let _: SentReceipt = try await api.messagePost(
          "recall", ["chatId": m.chatId, "messageId": m.id], key: UUID())
      }
      commit(.recall(live: live, chatId: m.chatId, messageId: m.id))
      if let file = media.removeValue(forKey: k + "/" + m.id) {
        if let bytes = try? JSONEncoder().encode(media) { defaults.set(bytes, forKey: mediaKey) }
        removeIfUnused(file)
      }
      notices[k] = DesktopPreferences.shared.text("已撤回消息", "Message recalled")
    } catch { notices[k] = error.localizedDescription }
  }
  func forward(_ m: Message, to chat: Chat, live: Bool, api: Backend, commit: CommitMessage) async {
    let k = scope(m.chatId, live)
    guard busy.insert(k).inserted else { return }
    defer { busy.remove(k) }
    do {
      let id: String
      if live {
        let receipt: SentReceipt = try await api.messagePost(
          "forward", ["chatId": m.chatId, "messageId": m.id, "target": chat.id], key: UUID())
        id = receipt.messageId
      } else {
        id = UUID().uuidString
      }
      var copy = m
      copy.id = id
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
      if let file = media[k + "/" + m.id] { indexFile(file, message: copy, live: live) }
      commit(.upsert(live: live, message: copy))
      notices[k] = DesktopPreferences.shared.text("已转发至 ", "Forwarded to ") + chat.title
    } catch { notices[k] = error.localizedDescription }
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
  func localMedia(_ m: Message, live: Bool) -> URL? {
    if let f = media[scope(m.chatId, live) + "/" + m.id] { return fileURL(f) }
    if !live && m.decoration == "chart" { return Assets.file("chart") }
    return nil
  }
  func attachment(_ m: Message, live: Bool, api: Backend, preview: Bool, resourceKey: String? = nil)
    async
  {
    let k = scope(m.chatId, live)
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
      } else if !live && m.decoration == "chart" {
        try FileManager.default.copyItem(at: Assets.file("chart"), to: item)
      } else if live {
        try await api.download(m, to: item, resourceKey: resourceKey)
      } else {
        throw BackendError(message: "本地附件未找到")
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
