import AppKit
import QuickLook
import SwiftUI
import UniformTypeIdentifiers

private struct SendButtonStyle: ButtonStyle {
  func makeBody(configuration: Configuration) -> some View {
    configuration.label.opacity(configuration.isPressed ? 0.78 : 1)
  }
}

struct ComposerView: View {
  @ObservedObject var actions: MessageActions
  let chat: Chat
  let live: Bool
  let api: AccountControls
  var draftOnly = false
  var localPeople: [Identity] = []
  var ownerName: String = "Me"
  var ownerID: String? = nil
  let commit: CommitMessage
  @ObservedObject private var prefs = DesktopPreferences.shared
  @StateObject private var dictation = ComposerDictation()
  private func t(_ zh: String, _ en: String) -> String { prefs.text(zh, en) }
  @State private var mentioning = false
  @State private var focusRequest = 0
  @State private var fieldHeight: CGFloat = 23
  @State private var fieldFocused = false
  @State private var emoji = false
  @State private var dragging = false

  private var draft: ChatDraft { actions.draft(chat.id, live) }
  private var busy: Bool { actions.isBusy(chat.id, live) }

  var body: some View {
    VStack(alignment: .leading, spacing: 7) {
      let note = actions.notice(chat.id, live)
      if !note.isEmpty || (draft.uncertain && !busy) {
        HStack {
          Text(
            note.isEmpty
              ? t("发送结果待核对，请查看当前会话记录。", "Check this conversation to verify delivery.") : note
          )
          .font(.caption).foregroundStyle(draft.uncertain ? Color.orange : .secondary)
          .textSelection(.enabled).lineLimit(3)
          if draft.uncertain && !busy {
            Button(t("已核对，允许重发", "Checked history, enable resend")) {
              actions.resetUncertain(chat.id, live)
            }
          }
          Spacer()
        }.font(.caption)
      }
      if let r = draft.reply {
        HStack {
          Image(systemName: r.thread ? "bubble.left.and.bubble.right" : "arrowshape.turn.up.left")
          Text((r.thread ? t("话题回复 · ", "Thread · ") : t("引用 · ", "Reply · ")) + r.excerpt)
            .lineLimit(1)
          Spacer()
          Button {
            actions.clearReply(chat.id, live)
          } label: {
            Image(systemName: "xmark.circle.fill")
          }
          .accessibilityLabel(t("取消回复", "Cancel reply"))
        }.font(.caption).foregroundStyle(.secondary)
      }
      if let file = draft.file {
        HStack {
          Image(systemName: file.image ? "photo" : "doc")
          Text(file.name).lineLimit(1).truncationMode(.middle)
          if !draft.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            Text(t("附件和文字将分别发送", "File and text send separately")).foregroundStyle(.secondary)
          }
          Spacer()
          Button {
            actions.removeFile(chat.id, live)
          } label: {
            Image(systemName: "xmark.circle.fill")
          }
          .accessibilityLabel(t("移除附件", "Remove attachment"))
        }.font(.caption)
      }
      if dictation.phase != .idle {
        HStack {
          Image(systemName: "waveform").foregroundStyle(.red)
          Text(dictation.transcript.isEmpty ? phaseText : dictation.transcript)
            .font(.caption).lineLimit(2).frame(maxWidth: .infinity, alignment: .leading)
          if dictation.phase == .listening {
            Button(t("完成听写", "Finish dictation")) { dictation.stop() }
          }
          Button(t("取消", "Cancel")) { dictation.cancel() }
        }
      }
      HStack(spacing: 7) {
        if live {
          LiveAvatar(
            api: api, kind: .me, id: ownerID ?? "", label: ownerName, size: 20, accountID: ownerID)
        } else {
          Avatar(key: nil, label: ownerName, size: 20)
        }
        Text(t("发言身份", "Posting as")).foregroundStyle(Theme.muted)
        Text(ownerName).fontWeight(.semibold).lineLimit(1)
        Spacer()
      }.font(Theme.font(12.5))
      VStack(alignment: .leading, spacing: 6) {
        ZStack(alignment: .topLeading) {
          if draft.text.isEmpty {
            Text(draftOnly ? t("在此会话保存草稿","Save a draft for this chat") : t("以自己的身份发言", "Say something as yourself")).font(Theme.font(15.5)).foregroundStyle(
              Color(rgb: 0x909096)
            ).allowsHitTesting(false)
          }
          DraftField(
            text: Binding(get: { draft.text }, set: { actions.setText($0, chat.id, live) }),
            height: $fieldHeight, focusRequest: focusRequest, send: send,
            attach: { url, image in
              Task { await actions.attach(url, asImage: image, chat: chat.id, live: live) }
            },
            pastedImage: pasteImage, focused: { fieldFocused = $0 }
          )
          .frame(height: fieldHeight)
        }.padding(.horizontal, 17).padding(.top, 10)
        HStack(spacing: 2) {
          icon("paperclip", t("添加文件", "Attach file")) { chooseFile(image: false) }
          icon("photo", t("添加图片", "Attach image")) { chooseFile(image: true) }
          icon("at", t("提及成员", "Mention someone")) { mentioning.toggle() }
            .popover(isPresented: $mentioning) {
              MentionPicker(
                actions: actions, chat: chat, live: live, api: api, localPeople: localPeople,
                accountID: ownerID,
                close: {
                  mentioning = false
                  focusRequest += 1
                })
            }
          icon("face.smiling", t("表情", "Emoji")) { emoji.toggle() }
            .popover(isPresented: $emoji) {
              LazyVGrid(columns: Array(repeating: GridItem(.fixed(30)), count: 6), spacing: 5) {
                ForEach(
                  [
                    "😀", "😄", "😂", "😍", "🥳", "🤔", "👍", "👏", "🙏", "💪", "👀", "❤️", "🎉", "✨", "🚀", "✅",
                    "💡", "📎",
                  ], id: \.self
                ) { item in
                  Button(item) {
                    actions.setText(draft.text + item, chat.id, live)
                    emoji = false
                    focusRequest += 1
                  }.font(.system(size: 19))
                }
              }.padding(12)
            }
          Spacer()
          if busy { ProgressView().controlSize(.small) }
          icon(dictation.phase == .idle ? "mic" : "waveform", t("听写", "Dictate")) {
            startDictation()
          }.disabled(dictation.phase != .idle)
          Button(action: send) {
            Image(systemName: "arrow.up").font(.system(size: 15, weight: .semibold))
              .foregroundStyle(.white)
              .frame(width: 34, height: 34).background(
                canSend ? Theme.ink : Color(rgb: 0xdadadf), in: Circle())
          }.buttonStyle(SendButtonStyle()).keyboardShortcut(.return, modifiers: .command).disabled(
            !canSend
          )
          .help(draftOnly ? t("此会话可保存草稿","Drafts are saved for this chat") : t("发送消息", "Send message")).accessibilityLabel(t("发送消息", "Send message"))
        }.padding(.leading, 9).padding(.trailing, 10).padding(.bottom, 8)
      }.padding(.vertical, 1).background(
        dragging ? Color(rgb: 0xf4fbf7) : Color.white, in: RoundedRectangle(cornerRadius: 20)
      )
      .onDrop(of: [UTType.fileURL.identifier], isTargeted: $dragging) { items in
        guard let first = items.first else { return false }
        let room = chat.id
        let source = live
        _ = first.loadDataRepresentation(forTypeIdentifier: UTType.fileURL.identifier) { data, _ in
          guard let data, let url = URL(dataRepresentation: data, relativeTo: nil), url.isFileURL
          else { return }
          let isImage =
            (try? url.resourceValues(forKeys: [.contentTypeKey]).contentType?.conforms(to: .image))
            == true
          Task { @MainActor in await actions.attach(url, asImage: isImage, chat: room, live: source)
          }
        }
        return true
      }
      .overlay(
        RoundedRectangle(cornerRadius: 20).strokeBorder(
          dragging ? Color(rgb: 0x17614a) : fieldFocused ? Theme.ink : Color(rgb: 0xdedede),
          style: StrokeStyle(lineWidth: 1, dash: dragging ? [4, 3] : []))
      )
      .background {
        if fieldFocused {
          RoundedRectangle(cornerRadius: 24).strokeBorder(Color.black.opacity(0.06), lineWidth: 4)
            .padding(-4)
        }
      }
    }
    .padding(.horizontal, 24).padding(.top, 14).padding(.bottom, 20).background(.white)
    .quickLookPreview($actions.previewURL)
    .onChange(of: actions.previewURL) { newValue in if newValue == nil { actions.closePreview() } }
    .onChange(of: actions.scope(chat.id, live)) { _ in
      mentioning = false
      dictation.cancel()
    }
    .onDisappear { dictation.cancel() }
    .onChange(of: draft.reply) { r in if r != nil { focusRequest += 1 } }
  }
  private var canSend: Bool {
    !draftOnly && draft.hasBody && !busy && !draft.uncertain && dictation.phase == .idle
  }
  private func icon(_ symbol: String, _ title: String, _ action: @escaping () -> Void) -> some View
  {
    Button(action: action) {
      Image(systemName: symbol).font(.system(size: 16, weight: .medium)).foregroundStyle(
        Color(rgb: 0x5e5e65)
      ).frame(width: 32, height: 32).contentShape(Rectangle())
    }.modifier(IconHover()).help(title).accessibilityLabel(title)
  }
  private func pasteImage(_ data: Data) {
    let target = chat.id
    let source = live
    Task {
      let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
      do {
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: folder) }
        let file = folder.appendingPathComponent("Pasted image.png")
        try data.write(to: file)
        await actions.attach(file, asImage: true, chat: target, live: source)
      } catch { actions.report(error.localizedDescription, target, source) }
    }
  }
  private var phaseText: String {
    switch dictation.phase {
    case .requesting: return t("正在等待授权…", "Waiting for permission…")
    case .listening: return t("正在听…", "Listening…")
    case .finishing: return t("正在整理听写…", "Finishing dictation…")
    case .idle: return ""
    }
  }
  private func startDictation() {
    let target = chat.id
    let source = live
    let locale =
      prefs.language == "system"
      ? Locale.current : Locale(identifier: prefs.language.hasPrefix("zh") ? "zh-CN" : "en-US")
    Task {
      await dictation.start(
        locale: locale,
        commit: { text in
          let old = actions.draft(target, source).text
          actions.setText(
            old + (old.isEmpty || old.last?.isWhitespace == true ? "" : " ") + text, target, source)
          focusRequest += 1
        }, failure: { zh, en in actions.report(t(zh, en), target, source) })
    }
  }
  private func chooseFile(image: Bool) {
    let panel = NSOpenPanel()
    panel.canChooseDirectories = false
    panel.allowsMultipleSelection = false
    if image { panel.allowedContentTypes = [.image] }
    guard panel.runModal() == .OK, let url = panel.url else { return }
    let id = chat.id
    let source = live
    Task { await actions.attach(url, asImage: image, chat: id, live: source) }
  }
  private func send() {
    guard canSend else { return }
    let to = chat
    let source = live
    Task { await actions.send(to, live: source, api: api, commit: commit) }
  }
}

private struct MentionPicker: View {
  @ObservedObject var actions: MessageActions
  let chat: Chat
  let live: Bool
  let api: AccountControls
  let localPeople: [Identity]
  let accountID: String?
  let close: () -> Void
  @ObservedObject private var prefs = DesktopPreferences.shared
  private func t(_ zh: String, _ en: String) -> String { prefs.text(zh, en) }
  @State private var query = ""
  @State private var hits: [DirectoryHit] = []
  @State private var note = ""
  var body: some View {
    VStack(alignment: .leading, spacing: 9) {
      TextField(t("搜索联系人", "Search contacts"), text: $query).textFieldStyle(.roundedBorder)
      if !note.isEmpty { Text(note).font(.caption).foregroundStyle(.secondary) }
      ScrollView {
        VStack(alignment: .leading, spacing: 0) {
          ForEach(hits) { p in
            Button {
              actions.mention(p, chat.id, live)
              close()
            } label: {
              HStack {
                if live {
                  LiveAvatar(
                    api: api, kind: .user, id: p.id, label: p.title, size: 26, accountID: accountID)
                }
                VStack(alignment: .leading) {
                  Text(p.title)
                  if !p.summary.isEmpty {
                    Text(p.summary).font(.caption).foregroundStyle(.secondary)
                  }
                }
              }.frame(maxWidth: .infinity, alignment: .leading).padding(5).contentShape(Rectangle())
            }.buttonStyle(.plain)
          }
        }
      }
    }.padding(12).frame(width: 260, height: 245).task(id: query) {
      let q = query.trimmingCharacters(in: .whitespacesAndNewlines)
      do {
        if live {
          if q.isEmpty {
            hits = []
            note = t("输入姓名以搜索飞书联系人", "Enter a name to search contacts")
            return
          }
          try await Task.sleep(nanoseconds: 220_000_000)
          let result = try await api.peopleAndGroups(q)
          try Task.checkCancellation()
          hits = result.filter { $0.type == "user" }
        } else {
          var seen = Set<String>()
          let members = localPeople.filter {
            q.isEmpty || $0.label.localizedCaseInsensitiveContains(q)
          }
          .map { DirectoryHit(id: $0.id, type: "user", title: $0.label, summary: "") }
          let examples =
            (try? DemoData.load().messages)?.filter {
              $0.chatId == chat.id && seen.insert($0.sender).inserted
                && (q.isEmpty || $0.title.localizedCaseInsensitiveContains(q))
            }
            .map {
              DirectoryHit(id: $0.sender, type: "user", title: $0.title, summary: $0.role ?? "")
            } ?? []
          hits = localPeople.isEmpty ? examples : members
        }
        note = hits.isEmpty ? t("暂无匹配联系人", "No matching contacts") : ""
      } catch {
        if !Task.isCancelled {
          hits = []
          note = t("联系人搜索失败", "Contact search failed")
        }
      }
    }
  }
}

struct MessageActionMenu: View {
  @ObservedObject var actions: MessageActions
  let message: Message
  let live: Bool
  let api: AccountControls
  let rooms: [Chat]
  let commit: CommitMessage
  @ObservedObject private var prefs = DesktopPreferences.shared
  private func t(_ zh: String, _ en: String) -> String { prefs.text(zh, en) }
  var body: some View {
    Button(t("引用回复", "Reply")) { actions.beginReply(message, live: live, inThread: false) }
    Button(t("话题回复", "Reply in thread")) { actions.beginReply(message, live: live, inThread: true) }
    Button(t("复制消息", "Copy message")) {
      NSPasteboard.general.clearContents()
      NSPasteboard.general.setString(message.body, forType: .string)
    }
    Menu(t("转发到", "Forward to")) {
      ForEach(rooms) { dest in
        Button(dest.title) {
          Task { await actions.forward(message, to: dest, live: live, api: api, commit: commit) }
        }
      }
    }.disabled(rooms.isEmpty)
    if MessageActions.canDownload(message) {
      Button(t("预览附件", "Preview attachment")) {
        Task { await actions.attachment(message, live: live, api: api, preview: true) }
      }
      Button(t("存储附件…", "Save attachment…")) {
        Task { await actions.attachment(message, live: live, api: api, preview: false) }
      }
    }
    if message.own {
      Divider()
      Button(t("撤回消息", "Recall message"), role: .destructive) {
        let a = NSAlert()
        a.messageText = t("撤回这条消息？", "Recall this message?")
        a.informativeText = String(message.body.prefix(100))
        a.addButton(withTitle: t("撤回", "Recall"))
        a.addButton(withTitle: t("取消", "Cancel"))
        if a.runModal() == .alertFirstButtonReturn {
          Task { await actions.recall(message, live: live, api: api, commit: commit) }
        }
      }
    }
  }
}
