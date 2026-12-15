import SwiftUI

extension PersonalDeskConversation {
  func smartQueueCard(ep: DeskEpisode, rank: Int, allPending: [DeskEpisode]) -> some View {
    let active = ep.id == desk.selectedId
    let fading = desk.fadingOutIds.contains(ep.id)
    let intel = DeskProjection.intel(for: ep, allPending: allPending, mode: desk.sortMode, frozen: desk.frozen)
    let toneColors: (Color, Color) = {
      switch intel.tone {
      case .purple: return (Theme.agent, Theme.purple)
      case .green: return (Theme.green, Color(rgb: 0xe6f7f4))
      case .warn: return (Color(rgb: 0x9a5b13), Color(rgb: 0xfef6e7))
      case .neutral: return (Theme.muted, Color(rgb: 0xf4f4f4))
      }
    }()

    return VStack(alignment: .leading, spacing: 7) {
      HStack(spacing: 6) {
        Text(verbatim: String(format: "%02d", rank))
          .font(.system(size: 11.5, weight: .bold, design: .monospaced)).foregroundStyle(Theme.muted)
        Text(verbatim: intel.signal)
          .font(Theme.font(11.5, .semibold)).foregroundStyle(toneColors.0)
          .padding(.horizontal, 8).padding(.vertical, 2)
          .background(toneColors.1, in: Capsule()).lineLimit(1)
        Spacer(minLength: 4)
        Text(verbatim: ep.person).font(Theme.font(11.5)).foregroundStyle(Theme.muted).lineLimit(1)
      }
      Text(verbatim: ep.title).font(Theme.font(14, .bold)).lineLimit(2)

      // Surface 3: Verifier / Slow-Source Convergence Badge + Drift indicator
      if let badgeLabel = DeskSurfaceBadgeFormatter.verificationLabel(ep.verificationBadge) {
        let slowLabel = DeskSurfaceBadgeFormatter.slowSourceBadge(ep.slowSourceLabel)
        DeskFlowLayout(spacing: 5, lineSpacing: 4) {
          Badge(text: badgeLabel, foreground: ep.verificationBadge == "unverified" || ep.verificationBadge == "slow_tail_converged" ? Color(rgb: 0x9a5b13) : Theme.green, background: ep.verificationBadge == "unverified" || ep.verificationBadge == "slow_tail_converged" ? Color(rgb: 0xfef6e7) : Color(rgb: 0xe6f7f4))
          if let slowLabel {
            Badge(text: slowLabel, foreground: Color(rgb: 0x9a5b13), background: Color(rgb: 0xfef6e7))
          }
          if ep.driftWarning != nil {
            Badge(text: "新口径待确认", foreground: Color(rgb: 0x9a5b13), background: Color(rgb: 0xfef5e1))
          }
        }
      } else if DeskSurfaceBadgeFormatter.slowSourceBadge(ep.slowSourceLabel) != nil || ep.driftWarning != nil {
        DeskFlowLayout(spacing: 5, lineSpacing: 4) {
          if let slowLabel = DeskSurfaceBadgeFormatter.slowSourceBadge(ep.slowSourceLabel) {
            Badge(text: slowLabel, foreground: Color(rgb: 0x9a5b13), background: Color(rgb: 0xfef6e7))
          }
          if ep.driftWarning != nil {
            Badge(text: "新口径待确认", foreground: Color(rgb: 0x9a5b13), background: Color(rgb: 0xfef5e1))
          }
        }
      }

      Text(verbatim: intel.why).font(Theme.font(12)).foregroundStyle(Theme.muted).fixedSize(horizontal: false, vertical: true)
      if ep.job?.status == .running {
        ProgressView().controlSize(.small).frame(maxWidth: .infinity, alignment: .leading)
      }
      HStack {
        Button {
          handleQuickAction(intel.quickAction, episode: ep)
        } label: {
          HStack(spacing: 5) {
            if case .dispatch(let w) = intel.quickAction {
              DeskAssetAvatar(assetName: w.assetName, label: w.name, color: Theme.agent, size: 15)
            }
            Text(verbatim: intel.quickLabel).font(Theme.font(11.5, .semibold))
          }
          .padding(.horizontal, 10).frame(height: 25)
          .foregroundStyle(intel.quickAction == .approve ? (desk.frozen ? Theme.muted : .white) : (isDispatch(intel.quickAction) ? Theme.agent : Theme.ink))
          .background(intel.quickAction == .approve ? (desk.frozen ? Color(rgb: 0xf0f0f2) : Theme.ink) : .white, in: Capsule())
          .overlay(Capsule().stroke(intel.quickAction == .approve ? .clear : (isDispatch(intel.quickAction) ? Theme.agent.opacity(0.32) : Theme.line), lineWidth: 1))
        }.disabled(intel.quickAction == .approve && desk.frozen)
        Spacer()
        Text(verbatim: "\(ep.ageHours)h").font(.system(size: 11.5, design: .monospaced)).foregroundStyle(Theme.muted)
      }
    }
    .padding(12)
    .background(active ? Color(rgb: 0xfdece8) : .white, in: RoundedRectangle(cornerRadius: 16))
    .overlay(RoundedRectangle(cornerRadius: 16).stroke(active ? Theme.agent : Theme.line, lineWidth: active ? 1.3 : 1))
    .shadow(color: active ? Theme.agent.opacity(0.08) : .clear, radius: 8, y: 2)
    .opacity(fading ? 0 : 1)
    .scaleEffect(fading ? 0.96 : 1)
    .animation(.easeOut(duration: 0.4), value: fading)
    .contentShape(RoundedRectangle(cornerRadius: 16))
    .onTapGesture { desk.selectedId = ep.id }
    .onDrag {
      NSItemProvider(object: "\(SuperAgentStore.dragEpisodePrefix)\(ep.id)" as NSString)
    }
  }

  private func isDispatch(_ a: DeskCardIntel.QuickAction) -> Bool {
    if case .dispatch = a { return true }
    return false
  }

  private func handleQuickAction(_ action: DeskCardIntel.QuickAction, episode: DeskEpisode) {
    switch action {
    case .dispatch(let w):
      desk.selectedId = episode.id
      desk.dispatch(worker: w, episodeId: episode.id, episodeTitle: episode.title)
    case .openWorker(let w):
      onOpenWorker?(w)
    case .approve:
      desk.selectedId = episode.id
      desk.startApproveBuffer(for: episode)
    case .watchPrerequisite(let fromId):
      desk.addWatch(from: fromId, to: episode.id, kind: .watch)
    }
  }

  func deskWaitingCardRow(_ card: DeskApiCard) -> some View {
    let matchedEp = desk.episodes.first {
      $0.primary.id == card.id
        || $0.members.contains(where: { $0.id == card.id })
        || (card.entityKey != nil && $0.primary.entityKey == card.entityKey)
    }
    let active = matchedEp != nil && matchedEp?.id == desk.selectedId
    let isUnverified = card.isAnsweredUnverified

    return Button {
      if let matchedEp { desk.selectedId = matchedEp.id }
    } label: {
      VStack(alignment: .leading, spacing: 4) {
        HStack(spacing: 6) {
          Text(verbatim: card.title).font(Theme.font(12, .semibold)).lineLimit(1)
          Spacer(minLength: 4)
          Text(verbatim: isUnverified ? "图片/截图回复·待核验" : "等对方")
            .font(Theme.font(10.5, .semibold))
            .foregroundStyle(isUnverified ? Color(rgb: 0x9a5b13) : Theme.muted)
            .padding(.horizontal, 7).padding(.vertical, 2)
            .background(isUnverified ? Color(rgb: 0xfef6e7) : Color(rgb: 0xf4f4f4), in: Capsule())
        }
        if let reason = card.reason, !reason.isEmpty {
          Text(verbatim: reason).font(Theme.font(11)).foregroundStyle(Theme.muted).lineLimit(1)
        } else if let ref = card.unverifiedReplyRef, !ref.isEmpty {
          Text(verbatim: "回图引用：\(ref)").font(.system(size: 10.5, design: .monospaced)).foregroundStyle(Color(rgb: 0x9a5b13)).lineLimit(1)
        }
      }
      .padding(.horizontal, 8).padding(.vertical, 6)
      .background(active ? Color(rgb: 0xfdece8) : (isUnverified ? Color(rgb: 0xfffcf5) : Color.clear), in: RoundedRectangle(cornerRadius: 10))
      .overlay(RoundedRectangle(cornerRadius: 10).stroke(active ? Theme.agent : (isUnverified ? Color(rgb: 0xe8c68e) : .clear), lineWidth: 1))
      .contentShape(Rectangle())
    }
  }

  func compactQueueRow(_ ep: DeskEpisode) -> some View {
    let active = ep.id == desk.selectedId
    return Button {
      desk.selectedId = ep.id
    } label: {
      HStack(spacing: 8) {
        VStack(alignment: .leading, spacing: 2) {
          Text(verbatim: ep.title).font(Theme.font(12, .semibold)).lineLimit(1)
          Text(verbatim: ep.tag).font(Theme.font(11)).foregroundStyle(Theme.muted).lineLimit(1)
        }
        Spacer(minLength: 4)
        Text(verbatim: ep.isAnsweredUnverified ? "图片回复·待核验" : ep.stageLabel)
          .font(Theme.font(10.5, .semibold))
          .foregroundStyle(ep.isAnsweredUnverified ? Color(rgb: 0x9a5b13) : (ep.status == .done ? Theme.green : Theme.muted))
          .padding(.horizontal, 7).padding(.vertical, 2)
          .background(ep.isAnsweredUnverified ? Color(rgb: 0xfef6e7) : (ep.status == .done ? Color(rgb: 0xe6f7f4) : Color(rgb: 0xf4f4f4)), in: Capsule())
      }
      .padding(.horizontal, 8).padding(.vertical, 6)
      .background(active ? Color(rgb: 0xfdece8) : Color.clear, in: RoundedRectangle(cornerRadius: 10))
      .overlay(RoundedRectangle(cornerRadius: 10).stroke(active ? Theme.agent : .clear, lineWidth: 1))
      .contentShape(Rectangle())
    }
  }

  func neutralPill(_ text: String) -> some View {
    Text(verbatim: text).font(Theme.font(11.5)).foregroundStyle(Theme.muted)
      .padding(.horizontal, 8).padding(.vertical, 2)
      .background(Color(rgb: 0xf4f4f4), in: Capsule())
  }
}
