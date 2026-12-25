import Foundation

extension DualBrainMemoryStore {
  // MARK: - Learning Proposals

  public func fetchProposalsFromCore() async {
    guard transport.isCoreAPIConfigured else { return }
    do {
      let data = try await transport.performCoreRequest(method: "GET", segments: ["api", "proposals"])
      let result = try JSONDecoder().decode(ProposalsListResponse.self, from: data)
      proposals = result.items
      evolutionRules = result.evolutionRules
    } catch {
      // Preserve cached proposals if Core is temporarily unreachable.
    }
  }

  // MARK: - Core Memory CRUD

  public func fetchMemoryFromCore() async {
    guard transport.isCoreAPIConfigured else { return }
    do {
      let data = try await transport.performCoreRequest(method: "GET", segments: ["api", "memory"])
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
         let raw = obj["items"] ?? obj["memory"] ?? obj["records"],
         let listData = try? JSONSerialization.data(withJSONObject: raw),
         let decoded = try? JSONDecoder().decode([CoreMemoryItem].self, from: listData) {
        coreMemoryItems = decoded.filter { $0.revertedAt == nil }
        syncMemorySentencesFromCore()
      }
    } catch {
      // Preserve in-memory sentences if offline.
    }
  }

  public func syncMemorySentencesFromCore() {
    guard !coreMemoryItems.isEmpty else { return }
    var mapped: [MemorySentence] = []
    for item in coreMemoryItems {
      let sec: MemorySectionKind = {
        switch item.section.lowercased() {
        case "soul": return .style
        case "user", "identity": return .rhythm
        default: return .focus
        }
      }()
      let text = item.value.trimmingCharacters(in: .whitespacesAndNewlines)
      guard !text.isEmpty else { continue }
      mapped.append(MemorySentence(
        id: item.id,
        section: sec,
        text: text,
        source: item.origin ?? "Core /api/memory",
        updatedAt: Date()
      ))
    }
    memorySentences = mapped
    rebuildIdentityAndSoulMarkdown()
  }

  public func undoDeleteMemory() {
    guard let pending = pendingMemoryUndo else { return }
    memorySentences.insert(pending.item, at: 0)
    flashSentenceId = pending.item.id
    pendingMemoryUndo = nil
    rebuildIdentityAndSoulMarkdown()
    let section = pending.item.section == .rhythm ? "user" : (pending.item.section == .style ? "soul" : "memory")
    if transport.isCoreAPIConfigured {
      Task { @MainActor [weak self] in
        guard let self else { return }
        _ = try? await self.transport.performCoreRequest(
          method: "POST",
          segments: ["api", "memory"],
          jsonBody: ["section": section, "key": pending.item.id, "value": pending.item.text, "reason": "owner_undo_restore"]
        )
      }
    }
    onAudit?("撤销删除记忆：\(pending.item.text)")
    onToast?("已恢复该条记忆")
  }

  // MARK: - Live Pages & Skills (Pure API / In-Memory, Zero ~/.mec Disk Writes)

  public func fetchPagesFromCore() async {
    guard transport.isCoreAPIConfigured else { return }
    do {
      let data = try await transport.performCoreRequest(method: "GET", segments: ["api", "memory", "pages"])
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
         let rawPages = obj["pages"] as? [[String: Any]] {
        var loaded: [LivePage] = []
        for entry in rawPages {
          let slug = (entry["slug"] as? String) ?? (entry["id"] as? String) ?? UUID().uuidString
          let title = (entry["title"] as? String) ?? slug
          let subtitle = (entry["subtitle"] as? String) ?? ((entry["brain"] as? String) == "shared" ? "双脑共享页" : "双脑私有页")
          let summary = (entry["summary"] as? String) ?? (entry["excerpt"] as? String) ?? ""
          loaded.append(LivePage(
            id: slug,
            title: title,
            subtitle: subtitle,
            kind: .custom,
            pinned: (entry["pinned"] as? Bool) ?? false,
            autoRefresh: "Core 同步",
            updatedAt: Date(),
            summary: summary,
            sections: [],
            sourceLabel: "Core /api/memory/pages"
          ))
        }
        if !loaded.isEmpty {
          pages = loaded
        }
      }
    } catch {
      // Optional endpoint fallback: keep in-memory pages.
    }
  }
}
