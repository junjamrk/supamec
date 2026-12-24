import Foundation
import SupaMecAPI
import SwiftUI

/// Sovereign Brain Controls (`I1`, `I4`, `I5`):
/// - Real Memory Pause banner & Pause/Resume toggle (`POST /api/memory/pause`) with honest error surfacing.
/// - 1-Click Import Memory sheet (`POST /api/memory/import` reading `{ importedPages, importedClaims, skippedDuplicates, quarantinedL4 }`).
/// - Explicit Cascading Forget sheet (`POST /api/memory/forget` with explicit brain selection and real purge counts).
/// - Auto-Consolidated Person Page inspector sheet (`GET /api/memory/pages/work/people/<slug>` reading `page.compiledTruth`).
@MainActor
struct NativeBrainPauseControlBar: View {
  let client: CoreClient
  let onChanged: () -> Void

  @State private var paused: Bool?
  @State private var busy = false
  @State private var errorMessage: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 0) {
      if paused == true {
        HStack(spacing: 10) {
          Image(systemName: "pause.circle.fill").foregroundStyle(.orange)
          Text(sessionText("brain_pause_banner"))
            .font(.callout.weight(.semibold))
          Spacer()
          Button(sessionText("brain_resume_btn")) {
            Task { await togglePause(false) }
          }
          .buttonStyle(.borderedProminent)
          .controlSize(.small)
          .disabled(busy)
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 10)
        .background(Color.orange.opacity(0.12))
        .accessibilityIdentifier("native.brain.pauseBanner")
      } else if paused == false {
        HStack {
          Text(sessionText("brain_drop_pdf_hint"))
            .font(.caption)
            .foregroundStyle(.secondary)
          Spacer()
          Button(sessionText("brain_pause_btn")) {
            Task { await togglePause(true) }
          }
          .buttonStyle(.link)
          .font(.caption.weight(.semibold))
          .disabled(busy)
          .accessibilityIdentifier("native.brain.pauseBtn")
        }
        .padding(.horizontal, 18)
        .padding(.vertical, 6)
        .background(Color.secondary.opacity(0.04))
      }
      if let errorMessage {
        NativeBrainMessage(text: errorMessage, retry: {
          Task { await loadStatus() }
        })
        .padding(.horizontal, 18)
        .padding(.vertical, 6)
      }
    }
    .task { await loadStatus() }
  }

  private func loadStatus() async {
    do {
      let res = try await client.send(CoreRequest<JSONValue>(method: .get, path: ["api", "memory", "status"]))
      if case .bool(let flag) = res["paused"] {
        paused = flag
      } else if paused == nil {
        paused = false
      }
      errorMessage = nil
    } catch {
      errorMessage = NativeBrainProblem.message(error)
    }
  }

  private func togglePause(_ next: Bool) async {
    guard !busy else { return }
    busy = true
    defer { busy = false }
    let body: JSONValue = .object(["paused": .bool(next), "reason": .string("owner_mac_brain")])
    do {
      let res = try await client.send(
        CoreRequest<JSONValue>(method: .post, path: ["api", "memory", "pause"], body: body),
        serverMessages: true
      )
      if case .bool(let confirmed) = res["paused"] {
        paused = confirmed
      } else {
        paused = next
      }
      errorMessage = nil
      onChanged()
    } catch {
      errorMessage = NativeBrainProblem.message(error)
    }
  }
}

@MainActor
struct NativeBrainImportSheet: View {
  let client: CoreClient
  let onImported: () -> Void
  let onClose: () -> Void

  @State private var rawContent = ""
  @State private var busy = false
  @State private var statusMessage: String?
  @State private var errorMessage: String?

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      Text(sessionText("brain_import_title")).font(.title3.bold())
      TextEditor(text: $rawContent)
        .font(.body)
        .frame(minHeight: 160, idealHeight: 200)
        .padding(6)
        .background(Color(nsColor: .textBackgroundColor), in: RoundedRectangle(cornerRadius: 8))
        .overlay(RoundedRectangle(cornerRadius: 8).strokeBorder(Color.secondary.opacity(0.3)))
      if let errorMessage {
        NativeBrainMessage(text: errorMessage)
      } else if let statusMessage {
        NativeBrainMessage(text: statusMessage, failure: false)
      }
      HStack {
        Spacer()
        if busy { ProgressView().controlSize(.small) }
        Button(sessionText("brain_cancel"), action: onClose).disabled(busy)
        Button(sessionText("brain_import_submit")) {
          Task { await submitImport() }
        }
        .buttonStyle(.borderedProminent)
        .disabled(busy || rawContent.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
        .accessibilityIdentifier("native.brain.importSubmit")
      }
    }
    .padding(22)
    .frame(width: 520)
  }

  static func intValue(_ val: JSONValue?) -> Int {
    if case .number(let n) = val, n.isFinite { return Int(n) }
    if case .array(let arr) = val { return arr.count }
    return 0
  }

  private func submitImport() async {
    let trimmed = rawContent.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, !busy else { return }
    busy = true
    errorMessage = nil
    statusMessage = nil
    defer { busy = false }

    var format = "markdown"
    var payloadVal: JSONValue = .string(trimmed)
    if (trimmed.hasPrefix("{") || trimmed.hasPrefix("[")),
       let parsed = try? CoreJSON.decode(JSONValue.self, from: Data(trimmed.utf8)) {
      payloadVal = parsed
      format = trimmed.contains("\"mapping\"") || trimmed.contains("\"conversation_id\"") ? "chatgpt" : "claude"
    }

    do {
      let res = try await client.send(CoreRequest<JSONValue>(
        method: .post,
        path: ["api", "memory", "import"],
        body: JSONValue.object(["format": .string(format), "payload": payloadVal, "targetBrain": .string("auto")])
      ), timeout: 60, serverMessages: true)
      statusMessage = sessionText("brain_import_summary", [
        "pages": String(Self.intValue(res["importedPages"])),
        "claims": String(Self.intValue(res["importedClaims"])),
        "skipped": String(Self.intValue(res["skippedDuplicates"])),
        "quarantined": String(Self.intValue(res["quarantinedL4"])),
      ])
      rawContent = ""
      onImported()
    } catch {
      errorMessage = NativeBrainProblem.message(error)
    }
  }
}

@MainActor
struct NativeCascadingForgetSheet: View {
  let client: CoreClient
  let onPurged: () -> Void
  let onClose: () -> Void

  @State private var queryText = ""
  @State private var includeWork = true
  @State private var includePrivate = false
  @State private var busy = false
  @State private var statusMessage: String?
  @State private var errorMessage: String?

  private var selectedBrains: [String] {
    var list: [String] = []
    if includeWork { list.append("work") }
    if includePrivate { list.append("private") }
    return list
  }

  var body: some View {
    let trimmed = queryText.trimmingCharacters(in: .whitespacesAndNewlines)
    let canSubmit = !busy && !trimmed.isEmpty && !selectedBrains.isEmpty

    VStack(alignment: .leading, spacing: 14) {
      Text(sessionText("brain_cascade_forget_title")).font(.title3.bold())
      Text(sessionText("brain_cascade_confirm"))
        .font(.callout)
        .foregroundStyle(.secondary)

      VStack(alignment: .leading, spacing: 6) {
        Text(sessionText("brain_cascade_query_label")).font(.subheadline.weight(.medium))
        TextField(sessionText("brain_cascade_query_label"), text: $queryText)
          .textFieldStyle(.roundedBorder)
          .disabled(busy)
          .accessibilityIdentifier("native.brain.cascadeQuery")
      }

      VStack(alignment: .leading, spacing: 6) {
        Toggle(sessionText("brain_scope_work"), isOn: $includeWork)
          .toggleStyle(.checkbox)
          .disabled(busy)
        Toggle(sessionText("brain_scope_private"), isOn: $includePrivate)
          .toggleStyle(.checkbox)
          .disabled(busy)
      }

      if let errorMessage {
        NativeBrainMessage(text: errorMessage)
      } else if let statusMessage {
        NativeBrainMessage(text: statusMessage, failure: false)
      }

      HStack {
        Spacer()
        if busy { ProgressView().controlSize(.small) }
        Button(sessionText("brain_cancel"), action: onClose).disabled(busy)
        Button(sessionText("brain_cascade_submit"), role: .destructive) {
          Task { await submitCascadingForget() }
        }
        .buttonStyle(.borderedProminent)
        .tint(.red)
        .disabled(!canSubmit)
        .accessibilityIdentifier("native.brain.cascadeSubmit")
      }
    }
    .padding(22)
    .frame(width: 500)
  }

  private func submitCascadingForget() async {
    let trimmed = queryText.trimmingCharacters(in: .whitespacesAndNewlines)
    let brains = selectedBrains
    guard !trimmed.isEmpty, !brains.isEmpty, !busy else { return }
    busy = true
    errorMessage = nil
    statusMessage = nil
    defer { busy = false }

    var payload: [String: JSONValue] = [
      "brains": .array(brains.map(JSONValue.string)),
      "reason": .string("owner_cascading_forget"),
    ]
    if trimmed.hasPrefix("clm_") && !trimmed.contains(where: \.isWhitespace) {
      payload["claimId"] = .string(trimmed)
    } else {
      payload["query"] = .string(trimmed)
    }

    do {
      let res = try await client.send(CoreRequest<JSONValue>(
        method: .post,
        path: ["api", "memory", "forget"],
        body: JSONValue.object(payload)
      ), timeout: 60, serverMessages: true)
      let claims = NativeBrainImportSheet.intValue(res["purgedClaims"] ?? res["deletedClaimIds"])
      let pages = NativeBrainImportSheet.intValue(res["purgedPages"] ?? res["deletedPages"])
      let docs = NativeBrainImportSheet.intValue(res["purgedChunks"] ?? res["deletedDocChunks"])
      statusMessage = sessionText("brain_cascade_done", [
        "claims": String(claims),
        "pages": String(pages),
        "docs": String(docs),
      ])
      queryText = ""
      onPurged()
    } catch {
      errorMessage = NativeBrainProblem.message(error)
    }
  }
}

@MainActor
struct NativePersonPageSheet: View {
  let personTitle: String
  let personSource: String
  var preferredSlug: String? = nil
  let client: CoreClient
  let onClose: () -> Void

  @State private var markdownContent: String?
  @State private var errorMessage: String?
  @State private var loading = true

  var body: some View {
    VStack(alignment: .leading, spacing: 14) {
      HStack {
        VStack(alignment: .leading, spacing: 2) {
          Text(sessionText("brain_person_page_title")).font(.caption.weight(.semibold)).foregroundStyle(.secondary)
          Text(verbatim: personTitle).font(.title3.bold())
        }
        Spacer()
        Button(sessionText("docs_close"), action: onClose)
      }
      Divider()
      if loading {
        ProgressView().frame(maxWidth: .infinity, minHeight: 160)
      } else if let errorMessage {
        NativeBrainMessage(text: errorMessage) {
          Task { await loadPersonPage() }
        }
        .frame(maxWidth: .infinity, minHeight: 160, alignment: .topLeading)
      } else {
        ScrollView {
          Text(verbatim: markdownContent ?? sessionText("brain_no_matches"))
            .font(.body)
            .textSelection(.enabled)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(minHeight: 180, maxHeight: 380)
      }
    }
    .padding(20)
    .frame(width: 520)
    .task { await loadPersonPage() }
  }

  private static func normalizeSlugSegment(_ raw: String) -> String {
    raw.trimmingCharacters(in: .whitespacesAndNewlines)
      .lowercased()
      .replacingOccurrences(of: "[^a-z0-9_-]+", with: "-", options: .regularExpression)
      .trimmingCharacters(in: CharacterSet(charactersIn: "-"))
  }

  static func personSlug(for title: String, preferredSlug: String? = nil) -> String {
    for candidate in [preferredSlug, title].compactMap({ $0 }) {
      let trimmed = candidate.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !trimmed.isEmpty else { continue }
      if trimmed.hasPrefix("people/") {
        // Core named this page. A name in Chinese is part of the address, so it is used as it is.
        let tail = String(trimmed.dropFirst("people/".count))
        if !tail.isEmpty { return tail }
      } else if trimmed.hasPrefix("person:") {
        let tail = normalizeSlugSegment(String(trimmed.dropFirst("person:".count)))
        if !tail.isEmpty { return tail }
      }
    }
    let collapsed = normalizeSlugSegment(title)
    return collapsed.isEmpty ? "person" : collapsed
  }

  static func personPageRequest(for title: String, preferredSlug: String? = nil) -> CoreRequest<JSONValue> {
    CoreRequest<JSONValue>(
      method: .get,
      path: ["api", "memory", "pages", "work", "people", personSlug(for: title, preferredSlug: preferredSlug)]
    )
  }

  static func extractCompiledTruth(from payload: JSONValue) -> String? {
    let candidate = payload["page"]?["compiledTruth"]?.stringValue
      ?? payload["compiledTruth"]?.stringValue
      ?? payload["page"]?["markdown"]?.stringValue
      ?? payload["markdown"]?.stringValue
    guard let text = candidate?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty else {
      return nil
    }
    return text
  }

  private func loadPersonPage() async {
    loading = true
    errorMessage = nil
    defer { loading = false }
    do {
      let res = try await client.send(Self.personPageRequest(for: personTitle, preferredSlug: preferredSlug))
      if let truth = Self.extractCompiledTruth(from: res) {
        markdownContent = truth
        return
      }
    } catch CoreError.missing {
      // Consolidated person page does not exist yet; query memory search below.
    } catch {
      errorMessage = NativeBrainProblem.message(error)
      return
    }
    do {
      let search = try await client.send(CoreAPI.searchMemory(q: personTitle))
      var lines: [String] = []
      for sec in search.sections {
        lines.append("## \(sec.title)\n\(sec.sectionContent)")
      }
      for hit in search.claims where hit.claim.status == .active {
        lines.append("• \(hit.claim.predicate): \(hit.claim.valueJson)")
      }
      markdownContent = lines.isEmpty ? sessionText("brain_no_matches") : lines.joined(separator: "\n\n")
    } catch {
      errorMessage = NativeBrainProblem.message(error)
    }
  }
}
