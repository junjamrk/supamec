import SupaMecAPI
import SwiftUI

/// The brain's input box, as brain-ui.js `bindInput`: three suggestion chips over one field. A line that starts with
/// 记住 is remembered; a link goes to the documents panel; anything else searches the brain.
@MainActor
struct NativeBrainComposer: View {
  @ObservedObject var model: NativeBrainModel
  let sessionID: String
  @FocusState private var focused: Bool

  var body: some View {
    let person = model.data.pages?.people.first?.title ?? model.data.pages?.known.first?.title
    let expanded = focused || !model.input.isEmpty
    let radius: CGFloat = expanded ? 18 : 24
    let sendEnabled = !model.input.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !model.busy
    VStack(alignment: .leading, spacing: expanded ? 8 : 0) {
      if expanded {
        DeskFlowLayout {
          chip(sessionText("brain_remember_chip"), id: "remember") { fill(sessionText("brain_remember_chip"), sample: true) }
          if let question = person.map({ sessionText("brain_question_chip", ["name": $0]) }) {
            chip(question, id: "question") { fill(question, sample: false) }
          }
          chip(sessionText("brain_import"), id: "import") { model.context.navigation.sheet = .knowledge(sessionID) }
        }
        .padding(.top, 2)
      }
      HStack(spacing: 10) {
        Image(systemName: "magnifyingglass")
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(focused ? Theme.agent : Theme.muted)
          .accessibilityHidden(true)
        TextField(sessionText("brain_placeholder"), text: $model.input)
          .textFieldStyle(.plain).font(Theme.font(13.5)).focused($focused).help(sessionText("brain_input_help"))
          .accessibilityLabel(sessionText("brain_input_help")).accessibilityIdentifier("brain.input")
          .onSubmit(submit)
        Button(action: submit) {
          Image(systemName: "arrow.up")
            .font(.system(size: 12.5, weight: .bold))
            .foregroundStyle(sendEnabled ? Theme.surface : .white)
            .frame(width: 28, height: 28)
            .background(sendEnabled ? Theme.ink : Theme.muted.opacity(0.35), in: Circle())
        }
        .buttonStyle(.plain)
        .disabled(!sendEnabled)
        .help(sessionText("brain_send"))
        .accessibilityLabel(sessionText("brain_send"))
        .accessibilityIdentifier("brain.send")
      }
    }
    .padding(.leading, 14).padding(.trailing, 9).padding(.vertical, 8)
    .background(Theme.surface, in: RoundedRectangle(cornerRadius: radius, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: radius, style: .continuous)
      .strokeBorder(focused ? Theme.agent : Theme.line, lineWidth: focused ? 1.4 : 1))
    .shadow(color: .black.opacity(0.04), radius: 7, y: 2)
    .animation(.easeOut(duration: 0.16), value: expanded)
    .frame(maxWidth: 900)
    .padding(.horizontal, 18).padding(.vertical, 10)
    .frame(maxWidth: .infinity)
    .disabled(model.busy)
  }

  private func chip(_ title: String, id: String, action: @escaping () -> Void) -> some View {
    Button(action: action) {
      Text(title).font(.callout).fixedSize(horizontal: false, vertical: true)
        .padding(.vertical, 4).padding(.horizontal, 10)
        .background(Color.secondary.opacity(0.10), in: Capsule())
        .contentShape(Capsule())
    }
    .buttonStyle(.plain)
    .accessibilityIdentifier("brain.chip." + id)
  }

  /// Puts a chip's text in the field; for the remember chip, the sample after 记住： is selected, ready to overwrite.
  private func fill(_ text: String, sample: Bool) {
    model.input = text
    focused = true
    guard sample else { return }
    let prefix = sessionText("brain_remember_prefix")
    let rest = text.dropFirst(prefix.count).drop { $0 == ":" || $0 == "：" || $0.isWhitespace }
    let range = NSRange(location: (text.utf16.count - rest.utf16.count), length: rest.utf16.count)
    DispatchQueue.main.async {
      (NSApp.keyWindow?.firstResponder as? NSTextView)?.setSelectedRange(range)
    }
  }

  private func submit() {
    let input = model.input.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !input.isEmpty, !model.busy else { return }
    if let url = URL(string: input), let scheme = url.scheme?.lowercased(), ["https", "http", "file"].contains(scheme) {
      guard NativeLibraryFiles.publicLink(url) else {
        model.error = sessionText("mac_brain_https")
        return
      }
      model.present(.library(sessionID, [url]))
      return
    }
    let prefix = sessionText("brain_remember_prefix")
    let command = input.hasPrefix("/") ? String(input.dropFirst()) : input
    let rest = command.dropFirst(prefix.count)
    let separators = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: ":："))
    let boundary = !L10n.isEnglish || rest.isEmpty || rest.unicodeScalars.first.map(separators.contains) == true
    let explicit = command.lowercased().hasPrefix(prefix.lowercased()) && boundary
      && !input.hasSuffix("?") && !input.hasSuffix("？")
    if explicit {
      let text = String(rest.drop(while: { $0.isWhitespace || $0 == ":" || $0 == "：" }))
      guard !text.isEmpty, text.utf16.count <= 2_000 else {
        model.error = sessionText("brain_memory_length", ["max": "2000"])
        return
      }
      model.start(.save(.add, text))
    } else {
      model.start(.search(input))
    }
  }
}

@MainActor
struct NativeBrainMatches: View {
  let response: SearchMemoryResponse
  @Environment(\.dismiss) private var dismiss

  private var conflicts: [KbClaim] {
    var seen = Set<String>()
    return response.conflicts.flatMap { $0.claims.map(\.claim) }.filter { seen.insert($0.claimId).inserted }
  }

  private var anchors: [SearchMemoryResponse.Anchor] {
    response.anchors.filter { hit in
      if let verification = hit.verification { return verification.status == .verified || verification.status == .healed }
      return hit.anchor.verifyStatus == .verified || hit.anchor.verifyStatus == .healed
    }
  }

  var body: some View {
    let disputed = conflicts
    let ids = Set(disputed.map(\.claimId))
    let claims = response.claims.map(\.claim).filter { $0.status == .active && !ids.contains($0.claimId) }
    let code = anchors
    VStack(alignment: .leading, spacing: 0) {
      HStack {
        Label(sessionText("brain_search"), systemImage: "magnifyingglass").font(.headline)
        Spacer()
        Button(sessionText("docs_close")) { dismiss() }.keyboardShortcut(.cancelAction)
      }.padding(18)
      Divider()
      ScrollView {
        LazyVStack(alignment: .leading, spacing: 12) {
          Text(response.query).font(.title3.weight(.semibold)).textSelection(.enabled)
          if response.abstention.reason == .revokedOrSuperseded {
            Text(sessionText("brain_outdated"))
          } else if disputed.isEmpty && (response.abstention.abstain || (claims.isEmpty && response.sections.isEmpty && code.isEmpty)) {
            Text(sessionText("brain_no_matches")).foregroundStyle(.secondary)
          } else {
            if !disputed.isEmpty {
              NativeBrainMessage(text: sessionText("brain_conflict"))
              ForEach(disputed, id: \.claimId) { claim in fact(claim) }
            }
            ForEach(response.sections, id: \.self) { section in
              match(section.title, section.sectionTitle, section.sectionContent,
                    section.sourceRef.isEmpty ? section.slug : section.sourceRef)
            }
            ForEach(claims, id: \.claimId) { claim in fact(claim) }
            ForEach(code, id: \.anchor.anchorId) { hit in
              let anchor = hit.anchor
              match(hit.verification?.healedFilePath ?? anchor.filePath, anchor.symbolId ?? "", anchor.quote,
                    anchor.discourseRef.isEmpty ? anchor.repo : anchor.discourseRef)
            }
          }
        }.frame(maxWidth: .infinity, alignment: .leading).padding(18)
      }
    }
    .frame(minWidth: 520, idealWidth: 670, minHeight: 360, idealHeight: 540)
    .accessibilityIdentifier("native.brain.searchResults")
  }

  private func fact(_ claim: KbClaim) -> some View {
    match(nativeBrainSource(claim.subjectId) ?? "", claim.predicate, claim.value?.stringValue ?? claim.valueJson,
          claim.sourceRef)
  }

  private func match(_ title: String, _ subtitle: String, _ text: String, _ source: String) -> some View {
    NativeBrainCard {
      Text([title, subtitle].filter { !$0.isEmpty }.joined(separator: " · ")).font(.headline)
      Text(text).lineSpacing(3)
      if let source = nativeBrainSource(source) { Text(source).font(.caption).foregroundStyle(.secondary) }
    }.textSelection(.enabled)
  }
}
