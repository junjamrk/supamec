import Foundation

extension DualBrainMemoryStore {
  // MARK: - Learning Proposals

  public func fetchProposalsFromCore() async {
    guard transport.isCoreAPIConfigured else { return }
    do {
      let data: Data
      do {
        data = try await transport.performCoreRequest(method: "GET", segments: ["api", "proposals"])
      } catch {
        data = try await transport.performCoreRequest(method: "GET", segments: ["api", "learnings"])
      }
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
        if let raw = obj["proposals"] ?? obj["items"] ?? obj["learnings"],
           let listData = try? JSONSerialization.data(withJSONObject: raw),
           let decoded = try? JSONDecoder().decode([LearningProposal].self, from: listData) {
          proposals = decoded
        }
        if let rawEvo = obj["evolutionRules"] ?? obj["evolution_rules"],
           let evoData = try? JSONSerialization.data(withJSONObject: rawEvo),
           let decodedEvo = try? JSONDecoder().decode([EvolutionRule].self, from: evoData) {
          evolutionRules = decodedEvo
        }
      } else if let decoded = try? JSONDecoder().decode([LearningProposal].self, from: data) {
        proposals = decoded
      }
    } catch {
      // Preserve cached proposals if Core is temporarily unreachable.
    }
  }

  @discardableResult
  public func actOnEvolutionRule(_ ruleId: String, action: String) async -> Bool {
    let cleanId = ruleId.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanAction = action.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard !cleanId.isEmpty, ["lock", "blacklist", "undo"].contains(cleanAction), transport.isCoreAPIConfigured else {
      return false
    }
    lastActionError = nil
    do {
      let data = try await transport.performCoreRequest(
        method: "POST",
        segments: ["api", "proposals", "evolution", cleanId, cleanAction],
        jsonBody: [:]
      )
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
         let raw = obj["rule"],
         let rData = try? JSONSerialization.data(withJSONObject: raw),
         let updated = try? JSONDecoder().decode(EvolutionRule.self, from: rData),
         let idx = evolutionRules.firstIndex(where: { $0.id == cleanId }) {
        evolutionRules[idx] = updated
      } else if let idx = evolutionRules.firstIndex(where: { $0.id == cleanId }) {
        switch cleanAction {
        case "lock": evolutionRules[idx].status = "owner_locked"
        case "blacklist": evolutionRules[idx].status = "tombstoned"
        default: evolutionRules[idx].status = "active"; evolutionRules[idx].tombstonedUntil = nil
        }
      }
      onAudit?("进化规则操作：\(cleanId) -> \(cleanAction)")
      onToast?(cleanAction == "lock" ? "已锁定该进化规则" : (cleanAction == "blacklist" ? "已拉黑该规则" : "已撤销规则变更"))
      return true
    } catch {
      lastActionError = "更新进化规则失败：\(error.localizedDescription)"
      onToast?("更新进化规则失败")
      return false
    }
  }

  public func actOnProposal(_ proposalId: String, action: String) async -> Bool {
    let cleanId = proposalId.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanAction = action.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanId.isEmpty, ["accept", "reject", "undo"].contains(cleanAction), transport.isCoreAPIConfigured else {
      return false
    }
    lastActionError = nil
    do {
      let data = try await transport.performCoreRequest(
        method: "POST",
        segments: ["api", "proposals", cleanId, cleanAction],
        jsonBody: [:]
      )
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
         let raw = obj["proposal"],
         let pData = try? JSONSerialization.data(withJSONObject: raw),
         let updated = try? JSONDecoder().decode(LearningProposal.self, from: pData),
         let idx = proposals.firstIndex(where: { $0.id == cleanId }) {
        proposals[idx] = updated
      } else {
        proposals.removeAll { $0.id == cleanId }
      }
      onAudit?("提案操作：\(cleanId) -> \(cleanAction)")
      onToast?(cleanAction == "accept" ? "已采纳提案" : (cleanAction == "undo" ? "已撤销提案操作" : "已忽略提案"))
      return true
    } catch {
      lastActionError = "处理提案失败：\(error.localizedDescription)"
      onToast?("处理提案失败")
      return false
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

  public func submitMemoryInput(_ raw: String) {
    let cleaned = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleaned.isEmpty else { return }
    if !transport.isCoreAPIConfigured {
      if let undoMatch = Self.matchUndoPrefix(cleaned) {
        let kw = undoMatch.trimmingCharacters(in: .whitespacesAndNewlines)
        if !kw.isEmpty, let hit = memorySentences.first(where: { $0.text.localizedCaseInsensitiveContains(kw) }) {
          deleteMemorySentence(hit.id, label: "已忘掉「\(hit.text)」")
        }
        return
      }
      _ = applyLocalMemoryInput(cleaned, offlineFallback: true)
      return
    }
    Task { @MainActor [weak self] in
      _ = await self?.submitMemoryInputAsync(raw)
    }
  }

  @discardableResult
  public func submitMemoryInputAsync(_ raw: String) async -> Bool {
    let cleaned = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleaned.isEmpty else { return false }

    if let undoMatch = Self.matchUndoPrefix(cleaned) {
      let kw = undoMatch.trimmingCharacters(in: .whitespacesAndNewlines)
      if let coreHit = coreMemoryItems.first(where: {
        $0.value.localizedCaseInsensitiveContains(kw) || $0.key.localizedCaseInsensitiveContains(kw)
      }) {
        if transport.isCoreAPIConfigured {
          do {
            _ = try await transport.performCoreRequest(method: "POST", segments: ["api", "memory", coreHit.id, "undo"], jsonBody: [:])
            coreMemoryItems.removeAll { $0.id == coreHit.id }
            memorySentences.removeAll { $0.id == coreHit.id }
            rebuildIdentityAndSoulMarkdown()
            onAudit?("已通过 Core API 撤销记忆：\(coreHit.value)")
            onToast?("已忘掉：\(coreHit.value)")
            return true
          } catch {
            lastActionError = "撤销记忆失败：\(error.localizedDescription)"
            onToast?("撤销记忆失败")
            return false
          }
        }
      }
      if !kw.isEmpty, let hit = memorySentences.first(where: { $0.text.localizedCaseInsensitiveContains(kw) }) {
        deleteMemorySentence(hit.id, label: "已忘掉「\(hit.text)」")
        return true
      }
      onToast?("没有找到包含「\(kw)」的记忆条目")
      return false
    }

    let classified = Self.classifyMemorySection(cleaned)
    guard transport.isCoreAPIConfigured else {
      _ = applyLocalMemoryInput(cleaned, offlineFallback: true)
      return false
    }

    lastActionError = nil
    do {
      let key = "fact_\(Int(Date().timeIntervalSince1970))_\(UUID().uuidString.prefix(4).lowercased())"
      let payload: [String: Any] = [
        "section": classified.core,
        "key": key,
        "value": cleaned,
        "reason": "owner_memory_input",
      ]
      let data = try await transport.performCoreRequest(method: "POST", segments: ["api", "memory"], jsonBody: payload)
      var createdId = "mem_\(UUID().uuidString.prefix(8).lowercased())"
      if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] {
        if let itemObj = (obj["record"] as? [String: Any]) ?? (obj["item"] as? [String: Any]),
           let id = itemObj["id"] as? String {
          createdId = id
        } else if let id = obj["id"] as? String {
          createdId = id
        }
      }
      let item = CoreMemoryItem(
        id: createdId,
        section: classified.core,
        project: nil,
        key: key,
        value: cleaned,
        reason: "owner_memory_input",
        origin: "owner_ui",
        revertedAt: nil
      )
      coreMemoryItems.insert(item, at: 0)
      let sentence = MemorySentence(id: createdId, section: classified.local, text: cleaned, source: "Core API", updatedAt: Date())
      memorySentences.insert(sentence, at: 0)
      flashSentenceId = createdId
      rebuildIdentityAndSoulMarkdown()
      onAudit?("已写入 Core 记忆（\(classified.core)）：\(cleaned)")
      onToast?("已写入 \(classified.local.heading) 并高亮")
      return true
    } catch {
      lastActionError = "写入 Core 记忆失败：\(error.localizedDescription)"
      onToast?("写入记忆失败")
      return false
    }
  }

  private static func matchUndoPrefix(_ text: String) -> String? {
    for prefix in ["忘掉", "忘记", "删掉", "删除记忆", "撤销记忆", "/forget "] {
      if text.hasPrefix(prefix) {
        return String(text.dropFirst(prefix.count))
      }
    }
    return nil
  }

  private static func classifyMemorySection(_ cleaned: String) -> (local: MemorySectionKind, core: String) {
    if cleaned.contains("身份") || cleaned.contains("作息") || cleaned.contains("时区") || cleaned.contains("称呼") {
      return (.rhythm, "user")
    }
    if cleaned.contains("记住") || cleaned.contains("项目") || cleaned.contains("偏好") || cleaned.contains("事实") {
      return (.focus, "user")
    }
    return (.style, "soul")
  }

  private func applyLocalMemoryInput(_ text: String, offlineFallback: Bool = false) -> Bool {
    let classified = Self.classifyMemorySection(text)
    let id = "mem_\(UUID().uuidString.prefix(8).lowercased())"
    memorySentences.insert(
      MemorySentence(
        id: id,
        section: classified.local,
        text: text,
        source: offlineFallback ? "离线暂存（未同步 Core）" : "本会话暂存",
        updatedAt: Date()
      ),
      at: 0
    )
    flashSentenceId = id
    rebuildIdentityAndSoulMarkdown()
    onToast?(offlineFallback ? "Core 离线：已暂存本会话记忆（未写磁盘）" : "已暂存")
    return !offlineFallback
  }

  public func editMemorySentence(_ id: String, text: String) {
    let clean = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !clean.isEmpty, let idx = memorySentences.firstIndex(where: { $0.id == id }) else { return }
    memorySentences[idx].text = clean
    memorySentences[idx].updatedAt = Date()
    flashSentenceId = id
    rebuildIdentityAndSoulMarkdown()

    let section = memorySentences[idx].section == .rhythm ? "user" : (memorySentences[idx].section == .style ? "soul" : "memory")
    if transport.isCoreAPIConfigured {
      Task { @MainActor [weak self] in
        guard let self else { return }
        _ = try? await self.transport.performCoreRequest(
          method: "POST",
          segments: ["api", "memory"],
          jsonBody: ["section": section, "key": id, "value": clean, "reason": "owner_edit"]
        )
      }
    }
    onAudit?("编辑记忆：\(clean)")
    onToast?("已更新并同步 Core 记忆")
  }

  public func deleteMemorySentence(_ id: String, label: String = "已忘掉该条记忆") {
    guard let idx = memorySentences.firstIndex(where: { $0.id == id }) else { return }
    let removed = memorySentences.remove(at: idx)
    coreMemoryItems.removeAll { $0.id == id }
    rebuildIdentityAndSoulMarkdown()
    pendingMemoryUndo = SuperUndoMemory(item: removed, message: label)
    onAudit?("删除记忆：\(removed.text)")
    onToast?(label)

    if transport.isCoreAPIConfigured {
      Task { @MainActor [weak self] in
        guard let self else { return }
        _ = try? await self.transport.performCoreRequest(method: "POST", segments: ["api", "memory", id, "undo"], jsonBody: [:])
      }
    }
    Task { @MainActor [weak self] in
      try? await Task.sleep(nanoseconds: 8_000_000_000)
      if self?.pendingMemoryUndo?.item.id == removed.id {
        self?.pendingMemoryUndo = nil
      }
    }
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

  public func saveRawMarkdown(fileName: String, content: String) {
    let section: String
    switch fileName {
    case "Identity.md":
      identityMarkdown = content
      section = "user"
    case "Soul.md":
      soulMarkdown = content
      section = "soul"
    default:
      memoryMarkdown = content
      section = "memory"
    }
    onAudit?("已更新 \(fileName)（Core API 同步）")
    onToast?("已保存 \(fileName)")

    if transport.isCoreAPIConfigured {
      Task { @MainActor [weak self] in
        guard let self else { return }
        _ = try? await self.transport.performCoreRequest(
          method: "POST",
          segments: ["api", "memory"],
          jsonBody: [
            "section": section,
            "key": "raw_\(fileName)",
            "value": content,
            "reason": "owner_markdown_edit",
          ]
        )
      }
    }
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

  public func toggleSkill(_ id: String) {
    guard let idx = skills.firstIndex(where: { $0.id == id }) else { return }
    skills[idx].enabled.toggle()
    onAudit?("\(skills[idx].enabled ? "启用" : "停用") Skill \(skills[idx].command)")
    onToast?(skills[idx].enabled ? "已启用 \(skills[idx].command)" : "已停用 \(skills[idx].command)")
  }

  public func saveSkillMarkdown(_ id: String, markdown: String) {
    guard let idx = skills.firstIndex(where: { $0.id == id }) else { return }
    skills[idx].markdown = markdown
    onAudit?("保存 Skill：\(skills[idx].fileName)")
    onToast?("已保存 \(skills[idx].command)")
  }

  public func createSkill(
    command: String,
    name: String,
    summary: String,
    source: String = "手动创建 · SKILL.md",
    markdown: String? = nil
  ) {
    let cleanCmd = command.hasPrefix("/") ? command : "/\(command)"
    let slug = cleanCmd.dropFirst().lowercased().replacingOccurrences(of: " ", with: "-")
    let fileName = "\(slug).md"
    let md = markdown ?? "# \(cleanCmd) · \(name)\n\n\(summary)\n"
    skills.insert(
      SuperSkill(
        id: "skill_\(UUID().uuidString.prefix(6).lowercased())",
        command: cleanCmd,
        name: name,
        summary: summary,
        enabled: true,
        usageCount: 0,
        source: source,
        fileName: fileName,
        markdown: md
      ),
      at: 0
    )
    onAudit?("新增 Skill \(cleanCmd)")
    onToast?("已新增 \(cleanCmd)")
  }

  public func deleteSkill(_ id: String) {
    guard let idx = skills.firstIndex(where: { $0.id == id }) else { return }
    let removed = skills.remove(at: idx)
    onAudit?("删除 Skill \(removed.command)")
    onToast?("已删除 \(removed.command)")
  }

  // MARK: - Live Pages & In-Memory Shared Assets (Zero ~/.mec Disk I/O)

  public var pinnedPages: [LivePage] {
    pages.filter(\.pinned)
  }

  public var totalMarkdownLines: Int {
    let combined = [identityMarkdown, soulMarkdown, memoryMarkdown].joined(separator: "\n")
    return combined.components(separatedBy: .newlines).count
  }

  public func togglePinPage(_ id: String) {
    guard let idx = pages.firstIndex(where: { $0.id == id }) else { return }
    pages[idx].pinned.toggle()
  }

  public func refreshPage(_ id: String) {
    guard let idx = pages.firstIndex(where: { $0.id == id }) else { return }
    pages[idx].updatedAt = Date()
    Task { @MainActor [weak self] in
      await self?.fetchPagesFromCore()
    }
    onToast?("已刷新「\(pages[idx].title)」")
  }

  @discardableResult
  public func createPage(title: String, prompt: String) -> LivePage? {
    let cleanTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanTitle.isEmpty else { return nil }
    let slug = "page_\(UUID().uuidString.prefix(8).lowercased())"
    let cleanPrompt = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
    let page = LivePage(
      id: slug,
      title: cleanTitle,
      subtitle: "自定义 Live Page",
      kind: .custom,
      pinned: false,
      autoRefresh: "按需同步 Core",
      updatedAt: Date(),
      summary: cleanPrompt.isEmpty ? "由 Core 记忆库自动汇总生成。" : cleanPrompt,
      sections: [LivePageSection(heading: "主题要点", bullets: [cleanPrompt.isEmpty ? cleanTitle : cleanPrompt])],
      sourceLabel: "Core /api/memory/pages"
    )
    pages.insert(page, at: 0)
    if transport.isCoreAPIConfigured {
      Task { @MainActor [weak self] in
        guard let self else { return }
        _ = try? await self.transport.performCoreRequest(
          method: "PUT",
          segments: ["api", "memory", "pages", "private", slug],
          jsonBody: ["title": cleanTitle, "markdown": "# \(cleanTitle)\n\n\(page.summary)\n"]
        )
      }
    }
    onToast?("已创建「\(cleanTitle)」")
    return page
  }

  public func deletePage(_ id: String) {
    pages.removeAll { $0.id == id }
    onToast?("已删除页面")
  }

  public func createSharedFile(name: String, folder: String, content: String) {
    let cleanName = name.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanName.isEmpty else { return }
    let cleanFolder = folder.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "inbox" : folder.trimmingCharacters(in: .whitespacesAndNewlines)
    let dataSize = Int64(Data(content.utf8).count)
    let entry = SharedFileEntry(
      id: "file_\(UUID().uuidString.prefix(8).lowercased())",
      name: cleanName,
      folder: cleanFolder,
      url: URL(fileURLWithPath: "/memory/\(cleanFolder)/\(cleanName)"),
      sizeBytes: dataSize,
      updatedAt: Date(),
      preview: String(content.prefix(400))
    )
    sharedFiles.insert(entry, at: 0)
    onToast?("已同步文件「\(cleanName)」")
  }

  public func importSharedFile(from url: URL) {
    let name = url.lastPathComponent
    let raw = (try? String(contentsOf: url, encoding: .utf8)) ?? "(二进制或不可预览文件)"
    let size = (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? Int64) ?? Int64(raw.utf8.count)
    let entry = SharedFileEntry(
      id: "file_\(UUID().uuidString.prefix(8).lowercased())",
      name: name,
      folder: "imported",
      url: url,
      sizeBytes: size,
      updatedAt: Date(),
      preview: String(raw.prefix(400))
    )
    sharedFiles.insert(entry, at: 0)
    onToast?("已导入「\(name)」")
  }

  public func deleteSharedFile(_ id: String) {
    sharedFiles.removeAll { $0.id == id }
    onToast?("已移除共享文件")
  }

  public func reloadSharedFiles() {
    Task { await fetchPagesFromCore() }
  }
}
