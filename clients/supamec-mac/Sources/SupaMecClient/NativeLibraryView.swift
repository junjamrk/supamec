import SupaMecAPI
import SwiftUI
import UniformTypeIdentifiers

enum NativeLibraryDrop {
  case files([URL])
  case link(URL)

  init?(_ urls: [URL]) {
    guard let first = urls.first else { return nil }
    if urls.allSatisfy(\.isFileURL) {
      self = .files(urls)
    } else if urls.count == 1, NativeLibraryFiles.publicLink(first) {
      self = .link(first)
    } else {
      return nil
    }
  }
}

@MainActor
public struct NativeLibraryView: View {
  private let context: SessionContext
  private let sessionID: String?
  private let specID: String?
  public let initialURLs: [URL]
  private var droppedLink: URL?
  @ObservedObject private var navigation: SessionNavigation
  @State private var openedFor: NativeLibraryTarget?
  @State private var handedOffURLs = false
  @Environment(\.dismiss) private var dismiss

  public init(context: SessionContext, sessionID: String?, specID: String?, initialURLs: [URL] = []) {
    self.context = context
    self.sessionID = sessionID
    self.specID = specID
    self.initialURLs = initialURLs
    _navigation = ObservedObject(wrappedValue: context.navigation)
    _openedFor = State(initialValue: NativeLibraryTarget(context: context, sessionID: sessionID, specID: specID))
  }

  init(context: SessionContext, sessionID: String, droppedLink: URL) {
    self.init(context: context, sessionID: sessionID, specID: nil)
    self.droppedLink = droppedLink
  }

  public var body: some View {
    let target = NativeLibraryTarget(context: context, sessionID: sessionID, specID: specID)
    VStack(spacing: 0) {
      if let target, target.owner == openedFor?.owner, let row = target.session(in: context) {
        NativeLibraryBrowser(
          model: NativeLibraryModel(context: context, target: target,
                                    initialURLs: !handedOffURLs && openedFor == target ? initialURLs : []),
          droppedLink: openedFor == target ? droppedLink : nil,
          title: row.kind == .brain ? sessionText("brain_title") : row.title,
          close: { dismiss() }
        )
        .id(target)
        .onAppear { handedOffURLs = true }
      } else {
        NativeBrainMessage(text: sessionText(target == nil ? "mac_brain_scope" : "session_missing")).padding()
        Button(sessionText("docs_close")) { dismiss() }.keyboardShortcut(.cancelAction)
      }
    }
    .frame(minWidth: 720, idealWidth: 900, maxWidth: 1240, minHeight: 460, idealHeight: 610, maxHeight: 960)
    .background(Color(nsColor: .windowBackgroundColor))
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("native.library")
  }
}

@MainActor
private struct NativeLibraryBrowser: View {
  @StateObject var model: NativeLibraryModel
  let droppedLink: URL?
  let title: String
  let close: () -> Void
  @State private var isFolder = false
  @State private var selecting = false
  @State private var targeted = false
  @State private var showLink = false
  @FocusState private var linkFocus: Bool

  private var notes: Bool { model.target.scope.isNotes }
  private var heading: String { sessionText(notes ? "docs_notes" : "docs_title") }

  var body: some View {
    let operation = model.operation
    VStack(spacing: 0) {
      HStack(spacing: 12) {
        Image(systemName: notes ? "note.text" : "books.vertical").font(.title2).foregroundStyle(.tint)
          .accessibilityHidden(true)
        VStack(alignment: .leading, spacing: 2) {
          Text(heading).font(.title3.weight(.semibold)).accessibilityAddTraits(.isHeader)
          Text(title).font(.subheadline).foregroundStyle(.secondary).lineLimit(1).help(title)
        }
        Spacer()
        if model.busy { ProgressView().controlSize(.small).accessibilityLabel(sessionText("mac_brain_loading")) }
        Button { model.start(.reload) } label: {
          Label(sessionText("computer_refresh"), systemImage: "arrow.clockwise").labelStyle(.iconOnly)
        }
        .help(sessionText("computer_refresh")).disabled(model.busy)
        Button(sessionText("docs_close"), action: close).keyboardShortcut(.cancelAction)
          .accessibilityIdentifier("native.library.close")
      }
      .padding(16)
      Divider()
      if let error = model.error {
        NativeBrainMessage(text: error, retry: model.retry).padding(10)
      }
      HStack(spacing: 0) {
        ScrollView {
          LazyVStack(alignment: .leading, spacing: 10) {
            Text(sessionText(notes ? "docs_private" : "docs_drop"))
              .font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
            if notes { noteForm } else { fileForm }
            if let status = model.status { NativeBrainMessage(text: status, failure: false).accessibilityIdentifier("native.library.status") }
            if let progress = model.progress {
              HStack {
                Text(progress).font(.caption).lineLimit(3).truncationMode(.middle)
                Spacer()
                Button(sessionText("docs_cancel")) { model.stopImport = true }
                  .controlSize(.small).disabled(model.stopImport)
              }
            }
            if let report = model.report { importReport(report) }
            Divider().padding(.vertical, 2)
            documents
          }
          .padding(16)
        }
        .frame(minWidth: 256, idealWidth: 296, maxWidth: 326)
        Divider()
        VStack(spacing: 0) {
          askForm.padding(16)
          Divider()
          reader
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(Color(nsColor: .textBackgroundColor))
      }
    }
    .overlay {
      if targeted && !notes && !model.busy {
        ZStack {
          Color.accentColor.opacity(0.10)
          RoundedRectangle(cornerRadius: 12).strokeBorder(Color.accentColor, lineWidth: 2).padding(6)
          Label(sessionText("docs_drop_here", ["name": title]), systemImage: "square.and.arrow.down")
            .font(.headline).padding().background(.regularMaterial, in: RoundedRectangle(cornerRadius: 12))
        }.allowsHitTesting(false)
      }
    }
    .dropDestination(for: URL.self) { urls, _ in
      guard !notes, !model.busy, !model.context.desk.privacyMasked,
            model.target.session(in: model.context) != nil, let drop = NativeLibraryDrop(urls) else { return false }
      switch drop {
      case .files(let files): model.start(.upload(files))
      case .link(let link): stageLink(link)
      }
      return true
    } isTargeted: { targeted = $0 }
    .fileImporter(isPresented: $selecting, allowedContentTypes: isFolder ? [.folder] : [.data],
                  allowsMultipleSelection: true) { result in
      switch result {
      case .success(let urls):
        if !urls.isEmpty { model.start(.upload(urls)) }
      case .failure:
        model.error = sessionText("docs_unavailable")
      }
    }
    .task(id: operation) {
      if let operation { await model.perform(operation) }
      // Staged once the panel has loaded: the form is disabled while busy, which would drop the field's focus.
      if operation == .open, let droppedLink { stageLink(droppedLink) }
    }
  }

  private var fileForm: some View {
    VStack(alignment: .leading, spacing: 10) {
      HStack {
        Button { isFolder = false; selecting = true } label: {
          Label(sessionText("docs_files"), systemImage: "doc")
        }.accessibilityIdentifier("native.library.files")
        Button { isFolder = true; selecting = true } label: {
          Label(sessionText("docs_folder"), systemImage: "folder")
        }.accessibilityIdentifier("native.library.folder")
      }
      Button {
        showLink.toggle()
        linkFocus = showLink
      } label: {
        Label(sessionText("docs_link"), systemImage: "link")
      }.buttonStyle(.link)
      if showLink {
        TextField(sessionText("docs_link"), text: $model.link)
          .textFieldStyle(.roundedBorder).focused($linkFocus).onSubmit(importLink)
          .onAppear { linkFocus = true }
          .accessibilityIdentifier("native.library.url")
        Text(sessionText("mac_brain_https")).font(.caption).foregroundStyle(.secondary)
        Button(sessionText("docs_import"), action: importLink)
          .disabled(model.link.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
      }
    }
    .controlSize(.small)
    .disabled(model.busy)
  }

  private func stageLink(_ url: URL) {
    model.link = url.absoluteString
    showLink = true
  }

  private func importLink() {
    guard !model.busy, !model.context.desk.privacyMasked else { return }
    let value = model.link.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let url = URL(string: value), NativeLibraryFiles.publicLink(url) else {
      model.error = sessionText("mac_brain_https")
      return
    }
    model.start(.upload([url]))
  }

  private var noteForm: some View {
    let text = model.note.trimmingCharacters(in: .whitespacesAndNewlines)
    return VStack(alignment: .leading, spacing: 8) {
      TextField(sessionText("docs_write"), text: $model.note, axis: .vertical)
        .lineLimit(3...9).textFieldStyle(.roundedBorder).accessibilityIdentifier("native.library.note")
      if text.utf16.count > 100_000 {
        Text(sessionText("brain_memory_length", ["max": "100000"])).font(.caption).foregroundStyle(.red)
      }
      Button(sessionText("docs_save")) { model.start(.save(text)) }
        .accessibilityIdentifier("native.library.save")
        .disabled(text.isEmpty || text.utf16.count > 100_000)
        .buttonStyle(.borderedProminent)
    }.disabled(model.busy)
  }

  private func importReport(_ report: NativeLibraryModel.Report) -> some View {
    VStack(alignment: .leading, spacing: 6) {
      Text(sessionText("docs_uploaded", ["completed": String(report.imported), "chunks": String(report.parts)]))
        .font(.callout.weight(.medium))
      if !report.skipped.isEmpty {
        DisclosureGroup(sessionText("docs_skipped", ["n": String(report.skipped.count)])) {
          ForEach(report.skipped.indices, id: \.self) { index in
            Text(report.skipped[index]).font(.caption).textSelection(.enabled)
              .frame(maxWidth: .infinity, alignment: .leading).padding(.top, 4)
          }
        }
      }
    }
    .accessibilityIdentifier("native.library.report")
  }

  @ViewBuilder private var documents: some View {
    if let documents = model.documents {
      if documents.isEmpty {
        Text(sessionText("docs_empty_list")).foregroundStyle(.secondary).padding(.vertical, 8)
      }
      ForEach(documents, id: \.id) { page in
        let current = page.id == model.selected?.id && page.revision == model.selected?.revision
        HStack(alignment: .center, spacing: 8) {
          Button { model.selected = NativeLibraryReference(page) } label: {
            VStack(alignment: .leading, spacing: 4) {
              Text(page.title).font(.body.weight(.medium)).lineLimit(2)
              Text(page.path).font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.middle)
              Text(sessionText("docs_parts", ["n": String(page.parts)]))
                .font(.caption.weight(.medium)).foregroundStyle(.secondary)
            }
            .frame(maxWidth: .infinity, alignment: .leading).padding(10)
            .background(current ? Color.accentColor.opacity(0.14) : Color.secondary.opacity(0.06),
                        in: RoundedRectangle(cornerRadius: 9))
            .contentShape(Rectangle())
          }
          .buttonStyle(.plain).help(page.path).disabled(model.busy)
          .accessibilityAddTraits(current ? .isSelected : [])
          .accessibilityIdentifier("native.library.page." + page.id)
          if notes {
            Button(sessionText("docs_remove")) { model.start(.remove(page.id)) }
              .buttonStyle(.link).disabled(model.busy)
              .accessibilityLabel(sessionText("docs_remove") + " " + page.title)
              .accessibilityIdentifier("native.library.remove." + page.id)
          }
        }
      }
    }
  }

  private var askForm: some View {
    let text = model.query.trimmingCharacters(in: .whitespacesAndNewlines)
    let valid = !text.isEmpty && text.utf16.count <= 2_000
    return VStack(alignment: .leading) {
      HStack {
        TextField(sessionText("docs_query"), text: $model.query)
          .textFieldStyle(.roundedBorder)
          .onSubmit { if valid { model.start(.ask(text)) } }
          .accessibilityIdentifier("native.library.query")
        Button(sessionText("docs_ask")) { model.start(.ask(text)) }
          .buttonStyle(.borderedProminent).disabled(!valid)
          .accessibilityIdentifier("native.library.ask")
      }
      if text.utf16.count > 2_000 {
        Text(sessionText("brain_memory_length", ["max": "2000"])).font(.caption).foregroundStyle(.red)
      }
    }.disabled(model.busy)
  }

  private var reader: some View {
    ScrollViewReader { proxy in
      ScrollView {
        VStack(alignment: .leading, spacing: 14) {
          if let result = model.answer {
            answer(result)
          }
          if let ref = model.selected {
            NativeLibraryExcerpt(context: model.context, target: model.target, reference: ref,
                                 select: { model.selected = $0 })
              .id(ref)
          } else if model.answer == nil {
            VStack(spacing: 12) {
              Image(systemName: "text.book.closed").font(.largeTitle).accessibilityHidden(true)
              Text(sessionText(model.busy ? "mac_brain_loading" : "mac_brain_chooseSource"))
                .multilineTextAlignment(.center)
            }
            .foregroundStyle(.secondary)
            .frame(maxWidth: .infinity)
            .padding(.top, 90)
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading).padding(18)
      }
      .onChange(of: model.selected) { ref in
        if let ref { proxy.scrollTo(ref, anchor: .top) }
      }
    }
  }

  @ViewBuilder private func answer(_ result: AskDocumentsResponse) -> some View {
    Text(model.question).font(.headline).textSelection(.enabled)
    if let answer = result.answer, !answer.isEmpty, !result.citations.isEmpty {
      Text(answer).lineSpacing(3).textSelection(.enabled).accessibilityIdentifier("native.library.answer")
      ForEach(result.citations.indices, id: \.self) { index in
        let citation = result.citations[index]
        let lines = sessionText("docs_line", ["first": String(citation.startLine), "last": String(citation.endLine)])
        Button {
          model.selected = NativeLibraryReference(citation)
        } label: {
          Label(sessionText("mac_brain_citation", ["n": String(index + 1), "path": citation.path, "lines": lines]),
                systemImage: "link")
            .multilineTextAlignment(.leading).fixedSize(horizontal: false, vertical: true)
        }
        .buttonStyle(.link).accessibilityIdentifier("native.library.citation." + String(index))
      }
    } else {
      Text(sessionText("docs_no_answer")).foregroundStyle(.secondary)
    }
  }
}
