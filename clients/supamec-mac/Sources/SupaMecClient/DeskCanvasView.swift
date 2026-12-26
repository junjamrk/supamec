import SupaMecAPI
import SwiftUI
import UniformTypeIdentifiers

private struct CanvasZoneRect: Identifiable {
  let id: String
  let label: String
  let rect: CGRect
}

/// The canvas drop bar (web renderDeskCanvas .canvas-dock): three assistants, then tomorrow, evening and ignore.
private enum CanvasDrop: Hashable {
  case assistant(String)
  case tomorrow, evening, ignore

  var identifier: String {
    switch self {
    case .assistant(let specId): return "desk.drop." + specId
    case .tomorrow: return "desk.drop.tomorrow"
    case .evening: return "desk.drop.evening"
    case .ignore: return "desk.drop.ignore"
    }
  }
}

private struct DropFrameKey: PreferenceKey {
  static var defaultValue: [CanvasDrop: CGRect] = [:]
  static func reduce(value: inout [CanvasDrop: CGRect], nextValue: () -> [CanvasDrop: CGRect]) {
    value.merge(nextValue(), uniquingKeysWith: { _, new in new })
  }
}

/// A task drawn with its session's avatar; without a person or group session, the counterpart's first character.
struct DeskEpisodeAvatar: View {
  let episode: DeskEpisode
  let size: CGFloat

  var body: some View {
    if let room = episode.room, room.kind == .person || room.kind == .group {
      NativeSessionIcon(row: room, size: size)
    } else {
      DeskAssetAvatar(assetName: nil, label: episode.person, color: Color(rgb: 0xe04f33), size: size)
    }
  }
}

/// The web's .progress-track: a filled share of the time allowed, or a pulsing bar while an assistant works.
struct DeskProgressBar: View {
  let value: Double?
  let tint: Color
  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var pulse = false

  var body: some View {
    GeometryReader { geo in
      Capsule().fill(DeskColors.control(light: 0xefeff2))
        .overlay(alignment: .leading) {
          Capsule().fill(tint)
            .frame(width: geo.size.width * CGFloat(min(1, max(0, value ?? 1))))
            .opacity(value == nil ? (pulse ? 0.35 : 0.9) : 1)
        }
    }
    .frame(height: 5)
    .onAppear {
      guard value == nil, !reduceMotion else { return }
      withAnimation(.easeInOut(duration: 0.9).repeatForever(autoreverses: true)) { pulse = true }
    }
    .accessibilityHidden(true)
  }
}

struct DeskCanvasView: View {
  static let zoomRange: ClosedRange<CGFloat> = 0.75...1.25

  @ObservedObject var desk: DeskStore
  let store: SuperAgentStore
  @ObservedObject var navigation: SessionNavigation
  @Binding var pins: [String: CGPoint]
  @Binding var zoom: CGFloat
  let onOpenEpisode: (String) -> Void
  let onOpenRuleEditor: (String) -> Void
  var onInspectEvidence: ((DeskDrawerContent) -> Void)? = nil

  @Environment(\.accessibilityReduceMotion) private var reduceMotion
  @State private var dragId: String?
  @State private var dragDelta: CGSize = .zero
  @State private var hoverDrop: CanvasDrop?
  @State private var dropFrames: [CanvasDrop: CGRect] = [:]
  @State private var pinchStart: CGFloat?
  @State private var activeEdge: DeskEdge?
  @State private var inspectingId: String?

  private let cardW: CGFloat = 244
  private let cardH: CGFloat = 150

  var body: some View {
    VStack(spacing: 0) {
      toolbar
      ZStack(alignment: .bottom) {
        if desk.episodes.isEmpty {
          Group {
            if desk.loading {
              ProgressView(sessionText("macDeskLoading"))
            } else {
              Text(sessionText("macDeskEmpty")).font(Theme.font(14)).foregroundStyle(Theme.muted)
            }
          }
          .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
          ScrollViewReader { reader in
            ScrollView([.horizontal, .vertical]) {
              board.padding(.bottom, dropInset)
            }
            .simultaneousGesture(
              MagnificationGesture()
                .onChanged { scale in
                  let start = pinchStart ?? zoom
                  pinchStart = start
                  zoom = Self.clamp(start * scale)
                }
                .onEnded { _ in pinchStart = nil }
            )
            .onAppear {
              if let id = desk.pulseNodeId { reader.scrollTo(id, anchor: .center) }
            }
            .onChange(of: desk.pulseNodeId) { id in
              if let id { reader.scrollTo(id, anchor: .center) }
            }
          }
        }
        // Drag targets must stay reachable without scrolling a second view during a drag.
        ViewThatFits(in: .horizontal) {
          dropBar(label: true)
          dropBar(label: false)
        }
        .padding(.bottom, 12)
      }
      .overlay(alignment: .topTrailing) {
        if let selected = selectedEpisode {
          canvasInspector(selected)
            .padding(.top, 12)
            .padding(.trailing, 14)
            .padding(.bottom, 76)
            .transition(.move(edge: .trailing).combined(with: .opacity))
        }
      }
      .animation(reduceMotion ? nil : .easeOut(duration: 0.18), value: selectedEpisode?.id)
      .background(DeskColors.isDark ? Theme.bg : Color(rgb: 0xfaf9fe))
      .coordinateSpace(name: "deskCanvasRoot")
      .onPreferenceChange(DropFrameKey.self) { dropFrames = $0 }
    }
  }

  private static func clamp(_ value: CGFloat) -> CGFloat {
    min(zoomRange.upperBound, max(zoomRange.lowerBound, (value * 100).rounded() / 100))
  }

  private var selectedEpisode: DeskEpisode? {
    guard let inspectingId else { return nil }
    return desk.episodes.first { $0.id == inspectingId }
  }

  private func toggleInspect(_ id: String) {
    inspectingId = inspectingId == id ? nil : id
  }

  private var board: some View {
    let layout = computeLayout()
    let zoneBorder = DeskColors.isDark ? Theme.muted.opacity(0.35) : Color(rgb: 0xd6d3e2)
    let selected = selectedEpisode
    let connectedIds: Set<String> = selected.map { sel in
      Set(desk.edges.compactMap { $0.from == sel.id ? $0.to : ($0.to == sel.id ? $0.from : nil) }).union([sel.id])
    } ?? []
    return ZStack(alignment: .topLeading) {
      dotGrid(width: layout.size.width, height: layout.size.height)
      ForEach(layout.zones) { zone in
        RoundedRectangle(cornerRadius: 22)
          .fill(Theme.surface.opacity(0.56))
          .overlay(RoundedRectangle(cornerRadius: 22).stroke(zoneBorder, style: StrokeStyle(lineWidth: 1, dash: [5, 4])))
          .overlay(alignment: .topLeading) {
            Text(verbatim: zone.label).font(Theme.font(12, .semibold)).foregroundStyle(Theme.muted)
              .lineLimit(1).padding(.horizontal, 14).padding(.top, 12)
          }
          .frame(width: zone.rect.width, height: zone.rect.height)
          .position(x: zone.rect.midX, y: zone.rect.midY)
      }

      ForEach(desk.edges) { edge in
        if let a = liveOrigin(for: edge.from, base: layout.origins),
           let b = liveOrigin(for: edge.to, base: layout.origins) {
          let touches = selected.map { edge.from == $0.id || edge.to == $0.id }
          edgePath(from: a, to: b, kind: edge.kind, highlighted: touches == true, dimmed: touches == false)
          if edge.kind != .solid {
            edgePill(edge, highlighted: touches == true, dimmed: touches == false)
              .position(edgeMidpoint(from: a, to: b, kind: edge.kind))
              .zIndex(touches == true ? 30 : 15)
          }
        }
      }

      ForEach(desk.episodes) { ep in
        if let origin = liveOrigin(for: ep.id, base: layout.origins) {
          let isSelected = selected?.id == ep.id
          let isDimmed = selected != nil && !connectedIds.contains(ep.id)
          nodeCard(ep, origin: origin, baseOrigins: layout.origins, isSelected: isSelected, isDimmed: isDimmed)
            .zIndex(dragId == ep.id ? 40 : (isSelected ? 25 : 10))
        }
      }
    }
    .frame(width: layout.size.width, height: layout.size.height, alignment: .topLeading)
    .scaleEffect(zoom, anchor: .topLeading)
    .frame(width: layout.size.width * zoom, height: layout.size.height * zoom, alignment: .topLeading)
    .animation(reduceMotion || dragId != nil ? nil : .easeOut(duration: 0.28), value: desk.canvasAxis)
  }

  private func axisPicker(padding: CGFloat) -> some View {
    HStack(spacing: 2) {
      ForEach(DeskCanvasAxis.allCases) { axis in
        Button {
          desk.canvasAxis = axis
        } label: {
          Text(axis.label).font(Theme.font(12, desk.canvasAxis == axis ? .semibold : .regular))
            .foregroundStyle(desk.canvasAxis == axis ? Theme.ink : Theme.muted)
            .padding(.horizontal, padding).frame(height: 26)
            .background(desk.canvasAxis == axis ? Theme.surface : .clear, in: Capsule())
        }
        .accessibilityIdentifier("canvas.axis." + axis.rawValue)
        .accessibilityAddTraits(desk.canvasAxis == axis ? .isSelected : [])
      }
    }.padding(3).background(DeskColors.switchTrack, in: Capsule())
  }

  private var toolbar: some View {
    HStack(spacing: 10) {
      ViewThatFits(in: .horizontal) {
        axisPicker(padding: 10)
        axisPicker(padding: 5)
      }
      Spacer(minLength: 0)
      HStack(spacing: 6) {
        Button("−") { zoom = Self.clamp(zoom - 0.1) }.frame(width: 20)
          .disabled(zoom <= Self.zoomRange.lowerBound)
          .accessibilityIdentifier("canvas.zoomOut")
        Text(verbatim: "\(Int((zoom * 100).rounded()))%")
          .font(.system(size: 11.5, design: .monospaced)).frame(width: 38)
        Button("+") { zoom = Self.clamp(zoom + 0.1) }.frame(width: 20)
          .disabled(zoom >= Self.zoomRange.upperBound)
          .accessibilityIdentifier("canvas.zoomIn")
      }
      .padding(.horizontal, 8).frame(height: 28)
      .background(DeskColors.control(), in: Capsule())

      Button {
        pins.removeAll()
        zoom = 1
        inspectingId = nil
      } label: {
        Text(sessionText("desk_detail_reset_layout")).font(Theme.font(12, .semibold))
          .padding(.horizontal, 11).frame(height: 28)
          .background(DeskColors.control(), in: Capsule())
      }
      .fixedSize()
      .accessibilityIdentifier("canvas.relayout")
    }
    .padding(.horizontal, 18).padding(.vertical, 9)
    .background(DeskColors.isDark ? Theme.surface : Color(rgb: 0xfaf9fb))
    .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
  }

  private func dotGrid(width: CGFloat, height: CGFloat) -> some View {
    Canvas { ctx, size in
      let dot = (DeskColors.isDark ? Theme.ink : Color.black).opacity(0.11)
      let step: CGFloat = 22
      var y: CGFloat = step / 2
      while y < size.height {
        var x: CGFloat = step / 2
        while x < size.width {
          ctx.fill(Path(ellipseIn: CGRect(x: x - 0.9, y: y - 0.9, width: 1.8, height: 1.8)), with: .color(dot))
          x += step
        }
        y += step
      }
    }
    .frame(width: width, height: height)
    .allowsHitTesting(false)
  }

  private func curve(from a: CGPoint, to b: CGPoint, kind: DeskEdge.Kind) -> (CGPoint, CGPoint, CGPoint) {
    let p1 = CGPoint(x: a.x + cardW / 2, y: a.y + 66)
    let p2 = CGPoint(x: b.x + cardW / 2, y: b.y + 66)
    let c = CGPoint(x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 - (kind == .dashed ? 42 : 18))
    return (p1, c, p2)
  }

  private func edgeMidpoint(from a: CGPoint, to b: CGPoint, kind: DeskEdge.Kind) -> CGPoint {
    let (p1, c, p2) = curve(from: a, to: b, kind: kind)
    return CGPoint(x: 0.25 * p1.x + 0.5 * c.x + 0.25 * p2.x, y: 0.25 * p1.y + 0.5 * c.y + 0.25 * p2.y)
  }

  private static let watchColor = Color(rgb: 0x0f766e)
  private static let dashedColor = Color(rgb: 0xe04f33)

  private func edgePath(from a: CGPoint, to b: CGPoint, kind: DeskEdge.Kind,
                        highlighted: Bool = false, dimmed: Bool = false) -> some View {
    let (p1, c, p2) = curve(from: a, to: b, kind: kind)
    let solid = (DeskColors.isDark ? Theme.ink : Color(rgb: 0x18181b)).opacity(0.22)
    let baseColor = kind == .watch ? Self.watchColor : kind == .dashed ? Self.dashedColor : solid
    let color = highlighted ? Theme.agent : baseColor
    let width: CGFloat = highlighted ? 3 : (kind == .solid ? 1.5 : 2.4)
    let style = kind == .dashed ? StrokeStyle(lineWidth: width, dash: [6, 5]) : StrokeStyle(lineWidth: width)
    return Path { path in
      path.move(to: p1)
      path.addQuadCurve(to: p2, control: c)
    }
    .stroke(color, style: style)
    .opacity(dimmed ? 0.22 : 1)
    .allowsHitTesting(false)
  }

  /// Text pills on dashed and watch edges; a dashed one explains why the two tasks are linked (web openEdgePop).
  private func edgePill(_ edge: DeskEdge, highlighted: Bool = false, dimmed: Bool = false) -> some View {
    let tint = highlighted ? Theme.agent : (edge.kind == .watch ? Self.watchColor : Theme.agent)
    return Button { if edge.kind == .dashed { activeEdge = edge } } label: {
      Text(verbatim: edge.label).font(Theme.font(11, .semibold)).foregroundStyle(tint).lineLimit(1)
        .padding(.horizontal, 8).padding(.vertical, 3)
        .background(Theme.surface, in: Capsule())
        .overlay(Capsule().stroke(tint, style: StrokeStyle(lineWidth: highlighted ? 1.8 : 1.25, dash: edge.kind == .dashed ? [3, 2] : [])))
    }
    .opacity(dimmed ? 0.22 : 1)
    .fixedSize()
    .popover(isPresented: Binding(
      get: { activeEdge?.id == edge.id },
      set: { if !$0 { activeEdge = nil } }
    )) {
      VStack(alignment: .leading, spacing: 6) {
        Text(verbatim: edge.label).font(Theme.font(13, .bold))
        Text(sessionText(edge.id.hasPrefix("clue") ? "desk_edge_clue_note" : "desk_edge_project_note"))
          .font(Theme.font(12)).foregroundStyle(Theme.muted).fixedSize(horizontal: false, vertical: true)
      }
      .padding(14).frame(width: 268, alignment: .leading)
    }
  }

  private func assistant(_ specId: String) -> SessionRecord? {
    navigation.assistants.first { $0.specId == specId }
  }

  private func nodeCard(_ ep: DeskEpisode, origin: CGPoint, baseOrigins: [String: CGPoint],
                        isSelected: Bool = false, isDimmed: Bool = false) -> some View {
    let isDragging = dragId == ep.id
    let isPulsing = desk.pulseNodeId == ep.id
    let tint = ep.status == .pending ? Theme.agent : ep.status == .done ? Theme.green : Theme.muted
    let running = ep.job?.status == .running
    return VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 4) {
        Text(verbatim: ep.stageLabel)
          .font(Theme.font(11, .semibold)).foregroundStyle(tint).lineLimit(1)
          .padding(.horizontal, 8).padding(.vertical, 3)
          .background(tint.opacity(0.10), in: Capsule())
        Spacer(minLength: 4)
        if let job = ep.job, let row = assistant(job.agent) {
          NativeSessionIcon(row: row, size: 18).help(sessionCatalogLabel(row.title))
        }
        if pins[ep.id] != nil {
          Button(sessionText("desk_detail_pinned")) { pins.removeValue(forKey: ep.id) }
            .font(Theme.font(10.5, .semibold)).foregroundStyle(Theme.muted)
            .help(sessionText("desk_detail_unpin"))
        }
        // SwiftUI cannot move a card on the canvas and drag it to the Dock with one gesture, so the Dock drag
        // starts from this handle.
        Image(systemName: "hand.draw").font(.system(size: 11, weight: .semibold))
          .foregroundStyle(Theme.agent).frame(width: 24, height: 20)
          .background(Theme.purple, in: Capsule())
          .contentShape(Capsule())
          .deskEpisodeDrag(ep)
          .help(sessionText("rtui_drag_hint"))
          .accessibilityLabel(sessionText("rtui_drag_hint"))
      }
      HStack(spacing: 8) {
        DeskEpisodeAvatar(episode: ep, size: 26)
        Text(verbatim: ep.title).font(Theme.font(13.5, .bold)).lineLimit(1)
      }
      .padding(.top, 8)
      HStack(spacing: 4) {
        ForEach(Array(ep.subBadges.prefix(2).enumerated()), id: \.offset) { _, badge in
          Text(verbatim: badge).font(Theme.font(10.5)).foregroundStyle(Theme.muted)
            .padding(.horizontal, 7).padding(.vertical, 2)
            .background(DeskColors.control(), in: Capsule()).lineLimit(1)
        }
      }
      .padding(.top, 7)
      DeskProgressBar(value: running ? nil : ep.urgency, tint: running || ep.urgency > 0.7 ? Theme.agent : Theme.green)
        .padding(.top, 10)
      HStack {
        Text(verbatim: "\(ep.person) · \(ep.ageHours)h").font(Theme.font(11.5)).foregroundStyle(Theme.muted).lineLimit(1)
        Spacer(minLength: 4)
        Button(sessionText("desk_detail_open_task")) { toggleInspect(ep.id) }
          .font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.agent)
      }
      .padding(.top, 7)
    }
    .padding(13)
    .frame(width: cardW, height: cardH, alignment: .topLeading)
    .background(Theme.surface, in: RoundedRectangle(cornerRadius: 16))
    .overlay(RoundedRectangle(cornerRadius: 16).stroke(isSelected || isPulsing ? Theme.agent : Theme.line,
                                                       lineWidth: isSelected ? 2 : (isPulsing ? 2.4 : 1)))
    .shadow(color: .black.opacity(isDragging ? 0.14 : (isSelected ? 0.08 : 0.04)),
            radius: isDragging ? 18 : (isSelected ? 10 : 4), y: isDragging ? 9 : 2)
    .contentShape(RoundedRectangle(cornerRadius: 16))
    .onTapGesture { toggleInspect(ep.id) }
    .gesture(moveCard(ep, origins: baseOrigins))
    .scaleEffect(reduceMotion ? 1 : isDragging ? 1.025 : 1)
    .opacity(desk.fadingOutIds.contains(ep.id) ? 0 : isDimmed ? 0.42 : (ep.status == .done && !isDragging ? 0.66 : 1))
    .accessibilityElement(children: .contain)
    .accessibilityLabel(ep.title)
    .accessibilityIdentifier("canvas.node." + ep.id)
    .id(ep.id)
    .position(x: origin.x + cardW / 2, y: origin.y + cardH / 2)
  }

  private func canvasInspector(_ selected: DeskEpisode) -> some View {
    let tint = selected.status == .pending ? Theme.agent : selected.status == .done ? Theme.green : Theme.muted
    let receiptKey = navigation.rows.lazy.compactMap { $0.taskReceiptKey(for: selected) }.first
    let hasReply = receiptKey == nil && desk.episodeReply(for: selected) != nil
    let canSend = hasReply && !desk.episodeReplyBusy && desk.currentRedLineApproval == nil &&
      desk.pendingUndo == nil && desk.pause != .paused
    let sendLabel = receiptKey.map { sessionText($0) } ??
      (hasReply ? sessionText("btn_confirm_send_short") :
        sessionText(desk.pause == .paused ? "btn_stopped" : "desk_action_unavailable"))
    let draftText = selected.plainDraftText.trimmingCharacters(in: .whitespacesAndNewlines)

    return VStack(alignment: .leading, spacing: 0) {
      HStack(spacing: 6) {
        Text(verbatim: selected.stageLabel)
          .font(Theme.font(11, .semibold)).foregroundStyle(tint).lineLimit(1)
          .padding(.horizontal, 8).padding(.vertical, 3)
          .background(tint.opacity(0.12), in: Capsule())
        Spacer(minLength: 4)
        Button(L10n.text("在列表中编辑 ->", "Edit in list ->")) {
          onOpenEpisode(selected.id)
        }
        .font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.agent)
        .accessibilityIdentifier("canvas.inspector.edit")
        Button(L10n.text("收起", "Close")) {
          inspectingId = nil
        }
        .font(Theme.font(11.5, .medium)).foregroundStyle(Theme.muted)
        .padding(.horizontal, 8).frame(height: 24)
        .background(DeskColors.control(), in: Capsule())
        .accessibilityIdentifier("canvas.inspector.close")
      }
      .padding(.horizontal, 14).padding(.top, 13).padding(.bottom, 10)

      Divider()

      ScrollView {
        VStack(alignment: .leading, spacing: 11) {
          VStack(alignment: .leading, spacing: 4) {
            Text(verbatim: selected.title).font(Theme.font(15.5, .bold)).fixedSize(horizontal: false, vertical: true)
            Text(verbatim: "\(selected.person) · \(selected.ageHours)h")
              .font(Theme.font(12)).foregroundStyle(Theme.muted)
          }

          if let stale = selected.staleReason {
            Label(stale, systemImage: "exclamationmark.triangle")
              .font(Theme.font(11.5, .medium)).foregroundStyle(DeskColors.warning)
              .fixedSize(horizontal: false, vertical: true)
              .padding(10).frame(maxWidth: .infinity, alignment: .leading)
              .background(DeskColors.warningBackground, in: RoundedRectangle(cornerRadius: 11, style: .continuous))
          }

          if !selected.wiki.isEmpty {
            VStack(alignment: .leading, spacing: 7) {
              Text(sessionText("desk_detail_context")).font(Theme.font(11.5, .bold)).foregroundStyle(Theme.muted)
              ForEach(Array(selected.wiki.enumerated()), id: \.element.id) { idx, line in
                DeskFlowLayout(spacing: 5, lineSpacing: 4) {
                  Text(verbatim: line.text).font(Theme.font(12.5)).fixedSize(horizontal: false, vertical: true)
                  if let item = line.item, let entry = line.entry, let obs = line.observationRef {
                    Button("[\(idx + 1)] \(line.refLabel)") {
                      onInspectEvidence?(.observation(item: item, entry: entry, ref: obs))
                    }.modifier(DeskRefButtonStyle())
                  } else if let item = line.item, let msg = line.messageRef {
                    Button("[\(idx + 1)] \(line.refLabel)") {
                      onInspectEvidence?(.message(item: item, ref: msg))
                    }.modifier(DeskRefButtonStyle())
                  } else {
                    Text(verbatim: "[\(idx + 1)] \(line.refLabel)").modifier(DeskRefButtonStyle())
                  }
                }
              }
            }
            .padding(11).frame(maxWidth: .infinity, alignment: .leading)
            .background(DeskColors.inset.opacity(0.8), in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(Theme.line, lineWidth: 0.8))
          }

          if !draftText.isEmpty {
            VStack(alignment: .leading, spacing: 5) {
              HStack {
                Text(sessionText("conv_draft")).font(Theme.font(11.5, .bold))
                Spacer(minLength: 4)
                Text(verbatim: selected.targetLabel).font(Theme.font(11)).foregroundStyle(Theme.muted).lineLimit(1)
              }
              Text(verbatim: draftText).font(Theme.font(12.5)).lineSpacing(3)
                .textSelection(.enabled)
                .fixedSize(horizontal: false, vertical: true)
            }
            .padding(11).frame(maxWidth: .infinity, alignment: .leading)
            .background(Theme.surface, in: RoundedRectangle(cornerRadius: 12, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: 12, style: .continuous).stroke(Theme.line, lineWidth: 1))
          }
        }
        .padding(14)
      }

      if selected.status == .pending {
        Divider()
        HStack(spacing: 8) {
          if let helper = navigation.suggestedAssistant, let spec = helper.specId {
            Button {
              store.requestDispatch(specId: spec, episodeId: selected.id)
            } label: {
              HStack(spacing: 5) {
                NativeSessionIcon(row: helper, size: 16)
                Text(verbatim: sessionText("desk_detail_ask_suggested", ["name": sessionCatalogLabel(helper.title)]))
                  .lineLimit(1)
              }
              .font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.agent)
              .padding(.horizontal, 10).frame(height: 30)
              .background(Theme.purple, in: Capsule())
            }
          }
          Spacer(minLength: 4)
          Button {
            desk.startApproveBuffer(for: selected)
          } label: {
            Text(verbatim: sendLabel)
              .font(Theme.font(11.5, .semibold))
              .foregroundStyle(canSend ? Theme.surface : Theme.muted)
              .padding(.horizontal, 13).frame(height: 30)
              .background(canSend ? Theme.ink : DeskColors.control(light: 0xf0f0f2), in: Capsule())
          }
          .disabled(!canSend)
          .accessibilityIdentifier("canvas.inspector.send")
        }
        .padding(.horizontal, 14).padding(.vertical, 10)
      }
    }
    .frame(width: 352)
    .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
    .overlay(RoundedRectangle(cornerRadius: 20, style: .continuous).stroke(Theme.line, lineWidth: 1))
    .shadow(color: .black.opacity(0.11), radius: 18, y: 6)
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("canvas.inspector")
  }

  private func perform(_ drop: CanvasDrop, on ep: DeskEpisode) {
    pins.removeValue(forKey: ep.id)
    switch drop {
    case .assistant(let specId):
      store.requestDispatch(specId: specId, episodeId: ep.id)
    case .tomorrow:
      Task { await desk.applyCoreSnooze(ep, choice: .tomorrow, label: sessionText("session_tomorrow")) }
    case .evening:
      Task { await desk.applyCoreSnooze(ep, choice: .evening, label: sessionText("session_evening")) }
    case .ignore:
      onOpenRuleEditor(ep.primary.id)
    }
  }

  private func moveCard(_ ep: DeskEpisode, origins: [String: CGPoint]) -> some Gesture {
    DragGesture(minimumDistance: 5, coordinateSpace: .named("deskCanvasRoot"))
      .onChanged { value in
        dragId = ep.id
        dragDelta = CGSize(width: value.translation.width / zoom, height: value.translation.height / zoom)
        hoverDrop = dropFrames.first { $0.value.insetBy(dx: -8, dy: -12).contains(value.location) }?.key
      }
      .onEnded { value in
        guard dragId == ep.id else { return }
        defer {
          dragId = nil
          dragDelta = .zero
          hoverDrop = nil
        }
        if let drop = hoverDrop {
          perform(drop, on: ep)
        } else if let start = pins[ep.id] ?? origins[ep.id] {
          pins[ep.id] = CGPoint(x: max(10, start.x + value.translation.width / zoom),
                               y: max(10, start.y + value.translation.height / zoom))
        }
      }
  }

  private var dropInset: CGFloat {
    let slots = dropFrames.values.reduce(CGRect.null) { $0.union($1) }
    return max(64, slots.height + 36)
  }

  private func dropBar(label: Bool) -> some View {
    let assistants = navigation.assistants.prefix(3).compactMap { row in row.specId.map { (row, $0) } }
    let layout = label ? AnyLayout(HStackLayout(spacing: 8)) : AnyLayout(DeskFlowLayout(spacing: 8))
    return layout {
      if label {
        Text(sessionText("session_drop")).font(Theme.font(11.5)).foregroundStyle(Theme.muted).lineLimit(1).fixedSize()
      }
      ForEach(assistants, id: \.1) { row, specId in
        dropSlot(.assistant(specId), tint: Theme.agent, background: Theme.purple) {
          HStack(spacing: 5) {
            NativeSessionIcon(row: row, size: 17)
            Text(verbatim: sessionText("desk_detail_send_to") + " " + sessionCatalogLabel(row.title))
          }
        }
      }
      dropSlot(.tomorrow, tint: Theme.green, background: DeskColors.successBackground()) {
        Text(sessionText("session_tomorrow"))
      }
      dropSlot(.evening, tint: Theme.ink, background: DeskColors.control()) {
        Text(sessionText("session_evening"))
      }
      dropSlot(.ignore, tint: DeskColors.danger, background: DeskColors.danger.opacity(0.1)) {
        Text(sessionText("session_ignore"))
      }
    }
    .padding(.horizontal, 12).padding(.vertical, 8)
    .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 18))
    .shadow(color: .black.opacity(0.09), radius: 16, y: 6)
    .padding(.horizontal, 12)
  }

  private func dropSlot<Label: View>(_ drop: CanvasDrop, tint: Color, background: Color,
                                     @ViewBuilder label: () -> Label) -> some View {
    let hovered = hoverDrop == drop
    return label()
      .font(Theme.font(12, .semibold)).foregroundStyle(tint).lineLimit(1).fixedSize()
      .padding(.horizontal, 12).padding(.vertical, 6)
      .background(background, in: Capsule())
      .shadow(color: Theme.agent.opacity(hovered ? 0.22 : 0), radius: 10, y: 4)
      .scaleEffect(hovered && !reduceMotion ? 1.06 : 1)
      .offset(y: hovered && !reduceMotion ? -4 : 0)
      .animation(reduceMotion ? nil : .easeOut(duration: 0.12), value: hovered)
      .background(GeometryReader { geo in
        Color.clear.preference(key: DropFrameKey.self, value: [drop: geo.frame(in: .named("deskCanvasRoot"))])
      })
      .onDrop(of: [UTType.plainText], isTargeted: nil) { providers in
        guard let provider = providers.first else { return false }
        _ = provider.loadObject(ofClass: NSString.self) { object, _ in
          guard let raw = object as? String, let id = SuperAgentStore.parseDraggedEpisodeId(raw) else { return }
          Task { @MainActor in
            if let ep = desk.episodes.first(where: { $0.id == id }) { perform(drop, on: ep) }
          }
        }
        return true
      }
      .accessibilityElement(children: .combine)
      .accessibilityIdentifier(drop.identifier)
  }

  private func liveOrigin(for id: String, base: [String: CGPoint]) -> CGPoint? {
    guard let p = pins[id] ?? base[id] else { return nil }
    if dragId == id {
      return CGPoint(x: max(10, p.x + dragDelta.width), y: max(10, p.y + dragDelta.height))
    }
    return p
  }

  /// web computeCanvasLayout
  private func computeLayout() -> (zones: [CanvasZoneRect], origins: [String: CGPoint], size: CGSize) {
    var keys: [String] = []
    var groups: [String: [DeskEpisode]] = [:]
    for ep in desk.episodes {
      let k: String
      switch desk.canvasAxis {
      case .project: k = ep.project
      case .person: k = ep.person
      case .stage:
        switch ep.status {
        case .pending: k = sessionText("desk_detail_pending_zone")
        case .watching: k = sessionText("desk_detail_waiting_zone")
        case .done: k = sessionText("rtui_done")
        }
      }
      if groups[k] == nil { keys.append(k) }
      groups[k, default: []].append(ep)
    }
    var zones: [CanvasZoneRect] = []
    var origins: [String: CGPoint] = [:]
    var xCursor: CGFloat = 24
    var height: CGFloat = 540
    for k in keys {
      let list = groups[k] ?? []
      let cols = list.count >= 3 && keys.count <= 2 ? 2 : 1
      let w = CGFloat(cols) * 296 + 24
      let rows = Int(ceil(Double(list.count) / Double(cols)))
      let h = max(460, CGFloat(rows) * 186 + 78)
      zones.append(CanvasZoneRect(id: k, label: desk.canvasAxis.zoneTitle + " · " + k,
                                  rect: CGRect(x: xCursor, y: 24, width: w, height: h)))
      for (idx, ep) in list.enumerated() {
        origins[ep.id] = CGPoint(x: xCursor + 18 + CGFloat(idx % cols) * 292, y: 68 + CGFloat(idx / cols) * 182)
      }
      xCursor += w + 38
      height = max(height, h + 64)
    }
    var width = max(980, xCursor + 20)
    for (id, point) in pins where origins[id] != nil {
      width = max(width, point.x + cardW + 20)
      height = max(height, point.y + cardH + 20)
    }
    return (zones, origins, CGSize(width: width, height: height))
  }
}
