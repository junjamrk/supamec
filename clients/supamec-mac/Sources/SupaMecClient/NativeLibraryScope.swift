import Foundation
import SupaMecAPI

enum NativeLibraryScope: Hashable {
  case session(String)
  case assistant(String)

  init?(sessionID: String?, specID: String?) {
    switch (sessionID, specID) {
    case (let id?, nil) where !id.isEmpty: self = .session(id)
    case (nil, let id?) where !id.isEmpty: self = .assistant(id)
    default: return nil
    }
  }

  var isNotes: Bool {
    if case .assistant = self { return true }
    return false
  }

  func matches(_ row: SessionRecord) -> Bool {
    switch self {
    case .session(let id): return row.id == id
    case .assistant(let id):
      return (row.kind == .assistant || row.kind == .superagent) && row.specId == id
    }
  }

  func question(_ query: String) -> CoreRequest<AskDocumentsResponse> {
    let scope: AskDocumentsBody.Scope
    switch self {
    case .session(let id): scope = .session(.init(sessionId: id))
    case .assistant(let id): scope = .assistant(.init(specId: id))
    }
    return CoreAPI.askDocuments(.init(scope: scope, query: query))
  }

  func document(_ source: ImportDocumentBody.Source) throws -> CoreRequest<ImportDocumentResponse> {
    let scope: ImportDocumentBody.Scope
    switch (self, source) {
    case (.session(let id), .file), (.session(let id), .url): scope = .session(.init(sessionId: id))
    case (.assistant(let id), .note): scope = .assistant(.init(specId: id))
    default: throw NativeBrainProblem("mac_brain_scope")
    }
    return CoreAPI.importDocument(.init(scope: scope, source: source))
  }

  func excerpt(_ ref: NativeLibraryReference) -> CoreRequest<ReadDocumentPartResponse> {
    let scope: ReadDocumentPartBody.Scope
    switch self {
    case .session(let id): scope = .session(.init(sessionId: id))
    case .assistant(let id): scope = .assistant(.init(specId: id))
    }
    return CoreAPI.readDocumentPart(.init(scope: scope, id: ref.id, revision: ref.revision, part: ref.part))
  }
}

struct NativeLibraryTarget: Hashable {
  let owner: NativeBrainOwner
  let scope: NativeLibraryScope

  @MainActor init?(context: SessionContext, sessionID: String?, specID: String?) {
    guard let scope = NativeLibraryScope(sessionID: sessionID, specID: specID),
          let owner = NativeBrainOwner(context) else { return nil }
    self.scope = scope
    self.owner = owner
  }

  @MainActor func session(in context: SessionContext) -> SessionRecord? {
    guard owner == NativeBrainOwner(context) else { return nil }
    return context.navigation.rows.first { $0.owner == owner.id && scope.matches($0) }
  }

  @MainActor func check(_ context: SessionContext) throws {
    try owner.check(context)
    guard session(in: context) != nil else { throw NativeBrainProblem("session_missing") }
  }
}

struct NativeLibraryReference: Hashable {
  let id: String
  let revision: String
  var part: Int

  init(_ page: SupaMecAPI.Document) {
    id = page.id
    revision = page.revision
    part = 1
  }

  init(_ citation: AskDocumentsResponse.Citation) {
    id = citation.id
    revision = citation.revision
    part = citation.part
  }

  func matches(_ excerpt: ReadDocumentPartResponse.Excerpt) -> Bool {
    excerpt.id == id && excerpt.revision == revision && excerpt.part == part &&
      part > 0 && part <= excerpt.parts
  }
}
