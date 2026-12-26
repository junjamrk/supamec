import Foundation
import SupaMecAPI

@MainActor
final class NativeLibraryModel: ObservableObject {
  enum Operation: Equatable {
    case open, reload, upload([URL]), save(String), remove(String), ask(String)
  }

  struct Report {
    var imported = 0
    var parts = 0
    var skipped: [String] = []

    mutating func skip(_ path: String, _ reason: String) {
      skipped.append(path.isEmpty ? reason : sessionText("mac_brain_itemReason", ["path": path, "reason": reason]))
    }
  }

  let context: SessionContext
  let target: NativeLibraryTarget
  @Published private(set) var operation: Operation? = .open
  @Published private(set) var documents: [SupaMecAPI.Document]?
  @Published private(set) var answer: AskDocumentsResponse?
  @Published private(set) var question = ""
  @Published private(set) var progress: String?
  @Published var stopImport = false
  @Published private(set) var report: Report?
  @Published var selected: NativeLibraryReference?
  @Published var error: String?
  @Published var status: String?
  @Published var query = ""
  @Published var note = ""
  @Published var link = ""
  private var openingURLs: [URL]
  private var failedQuery: String?

  init(context: SessionContext, target: NativeLibraryTarget, initialURLs: [URL]) {
    self.context = context
    self.target = target
    openingURLs = initialURLs
  }

  var busy: Bool { operation != nil }

  func start(_ next: Operation) {
    guard !busy else { return }
    error = nil
    status = nil
    selected = nil
    answer = nil
    if case .upload = next { report = nil }
    failedQuery = nil
    operation = next
  }

  func retry() {
    start(failedQuery.map(Operation.ask) ?? .reload)
  }

  func perform(_ job: Operation) async {
    defer {
      progress = nil
      operation = nil
    }
    do {
      try target.check(context)
      switch job {
      case .open, .reload:
        try await reload()
        if !openingURLs.isEmpty {
          let urls = openingURLs
          openingURLs = []
          try await upload(urls)
        }
      case .upload(let urls):
        try await upload(urls)
      case .save(let text):
        let request = try target.scope.document(.note(.init(text: text)))
        let page = try await context.client.send(request, serverMessages: true).page
        try target.check(context)
        note = ""
        status = sessionText("docs_saved")
        selected = NativeLibraryReference(page)
        try await reload()
      case .remove(let id):
        guard let doc = documents?.first(where: { $0.id == id }) else { throw CoreError.badResponse }
        switch target.scope {
        case .assistant(let specID):
          let result = try await context.client.send(CoreAPI.removeAssistantNote(specId: specID, id: id))
          try target.check(context)
          guard result.deleted, result.id == id else { throw CoreError.badResponse }
        case .session(let sid):
          let isGlobalBrain = target.session(in: context)?.kind == .brain
          let query = isGlobalBrain ? [] : [URLQueryItem(name: "sessionId", value: sid)]
          _ = try await context.client.send(CoreRequest<JSONValue>(
            method: .delete, path: ["api", "brain", "documents", id], query: query
          ), serverMessages: true)
          try target.check(context)
        }
        documents?.removeAll { $0.id == id }
        status = sessionText("docs_removed", ["title": doc.title])
        try await reload()
        await context.refresh()
      case .ask(let text):
        let result = try await context.client.send(target.scope.question(text), timeout: 60)
        try target.check(context)
        question = text
        answer = result
      }
    } catch {
      guard !Task.isCancelled else { return }
      if case .ask(let query) = job { failedQuery = query }
      self.error = NativeBrainProblem.message(error, fallback: "docs_unavailable")
    }
  }

  private func reload() async throws {
    let pages: [SupaMecAPI.Document]
    switch target.scope {
    case .session(let id):
      pages = try await context.client.send(CoreAPI.sessionDocuments(sessionId: id)).items
    case .assistant(let id):
      pages = try await context.client.send(CoreAPI.assistantNotes(specId: id)).items
    }
    try target.check(context)
    guard Set(pages.map(\.id)).count == pages.count else { throw CoreError.badResponse }
    documents = pages
  }

  private func upload(_ urls: [URL]) async throws {
    guard !target.scope.isNotes else { throw NativeBrainProblem("mac_brain_scope") }
    progress = sessionText("mac_brain_loading")
    stopImport = false
    var result = Report()
    var paths = Set<String>()
    var count = 0
    batch: for url in urls {
      try target.check(context)
      if stopImport { break }
      if count >= NativeLibraryFiles.limit {
        result.skipped.append(sessionText("docs_too_many"))
        break
      }
      let access = url.isFileURL && url.startAccessingSecurityScopedResource()
      defer { if access { url.stopAccessingSecurityScopedResource() } }
      let files: [NativeLibraryFiles.Item]
      do {
        files = try await NativeLibraryFiles.scan(url, remaining: NativeLibraryFiles.limit - count)
      } catch {
        try target.check(context)
        result.skip(url.lastPathComponent, NativeBrainProblem.message(error, fallback: "docs_unavailable"))
        count += 1
        continue
      }
      for file in files {
        try target.check(context)
        if stopImport { break batch }
        count += 1
        if count > NativeLibraryFiles.limit {
          result.skipped.append(sessionText("docs_too_many"))
          break batch
        }
        progress = sessionText("docs_loading", ["n": String(count), "path": file.path])
        do {
          let source = try await NativeLibraryFiles.source(file)
          if stopImport { break batch }
          guard paths.insert(file.path).inserted else { throw NativeBrainProblem("mac_brain_duplicate") }
          try target.check(context)
          let request = try target.scope.document(source)
          let page = try await context.client.send(request, timeout: 60, serverMessages: true).page
          try target.check(context)
          result.imported += 1
          result.parts += page.parts
        } catch {
          try target.check(context)
          if let issue = error as? CoreError, issue.temporary || issue == .forbidden || issue == .missing {
            result.skip(file.path, NativeBrainProblem.message(error, fallback: "docs_unavailable"))
            report = result
            throw NativeBrainProblem("mac_brain_interrupted")
          }
          result.skip(file.path, NativeBrainProblem.message(error, fallback: "docs_unavailable"))
        }
      }
    }
    progress = nil
    report = result
    if stopImport { status = sessionText("mac_brain_stopped") }
    if result.imported > 0 {
      if urls.count == 1, let url = urls.first, !url.isFileURL { link = "" }
      try await reload()
      await context.refresh()
    }
  }
}
