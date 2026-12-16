import SwiftUI

private struct CanvasZoneRect: Identifiable {
  let id: String
  let label: String
  let rect: CGRect
}

private enum CanvasDockTarget: String, CaseIterable, Identifiable {
  case codex, claude, tomorrow, evening, ignore
  var id: String { rawValue }
  var label: String {
    switch self {
    case .codex: return "派给 Codex"
    case .claude: return "派给 Claude"
    case .tomorrow: return "推到明早 09:30"
    case .evening: return "收进晚报"
    case .ignore: return "忽略建规则"
    }
  }
}

private struct DockFrameKey: PreferenceKey {
  static var defaultValue: [CanvasDockTarget: CGRect] = [:]
  static func reduce(value: inout [CanvasDockTarget: CGRect], nextValue: () -> [CanvasDockTarget: CGRect]) {
    value.merge(nextValue(), uniquingKeysWith: { _, new in new })
  }
}

/// Pure SwiftUI interactive 2D spatial canvas nested inside Chief's Desk.
struct DeskCanvasView: View {
  @ObservedObject var desk: DeskStore
  let onOpenEpisode: (String) -> Void
  let onOpenRuleEditor: (String) -> Void

  @State private var pins: [String: CGPoint] = [:]
  @State private var dragId: String?
  @State private var dragDelta: CGSize = .zero
  @State private var hoverMergeId: String?
  @State private var hoverDock: CanvasDockTarget?
  @State private var dockFrames: [CanvasDockTarget: CGRect] = [:]
  @State private var zoom: CGFloat = 1.0
  @State private var connectMode = false
  @State private var connectFrom: String?
  @State private var activeEdge: DeskEdge?
  @State private var pendingMerge: (src: DeskEpisode, dst: DeskEpisode)?

  private let cardW: CGFloat = 244
  private let cardH: CGFloat = 138

  var body: some View {
    let layout = computeLayout()
    VStack(spacing: 0) {
      toolbar
      ZStack(alignment: .bottom) {
        ScrollView([.horizontal, .vertical]) {
          ZStack(alignment: .topLeading) {
            dotGrid(width: layout.size.width, height: layout.size.height)

            // Cluster zones
            ForEach(layout.zones) { zone in
              ZStack(alignment: .topLeading) {
                RoundedRectangle(cornerRadius: 22)
                  .fill(Color.white.opacity(0.62))
                  .overlay(RoundedRectangle(cornerRadius: 22).stroke(Color(rgb: 0xd6d3e2), style: StrokeStyle(lineWidth: 1, dash: [5, 4])))
                Text(verbatim: zone.label).font(Theme.font(12, .semibold)).foregroundStyle(Theme.muted)
                  .padding(.horizontal, 14).padding(.top, 11)
              }
              .frame(width: zone.rect.width, height: zone.rect.height)
              .position(x: zone.rect.midX, y: zone.rect.midY)
            }

            // Quadratic Bézier edges
            ForEach(desk.edges) { edge in
              if let a = liveOrigin(for: edge.from, base: layout.origins),
                 let b = liveOrigin(for: edge.to, base: layout.origins) {
                edgePath(from: a, to: b, kind: edge.kind)
              }
            }

            // Draggable episode cluster cards
            ForEach(desk.episodes) { ep in
              if let origin = liveOrigin(for: ep.id, base: layout.origins) {
                nodeCard(ep, origin: origin, baseOrigins: layout.origins)
                  .zIndex(dragId == ep.id ? 40 : 10)
              }
            }

            // Floating clickable pill labels rendered ABOVE cards so never occluded
            ForEach(desk.edges.filter { $0.kind == .dashed || $0.kind == .watch }) { edge in
              if let a = liveOrigin(for: edge.from, base: layout.origins),
                 let b = liveOrigin(for: edge.to, base: layout.origins) {
                let mid = edgeMidpoint(from: a, to: b, kind: edge.kind)
                Button {
                  if edge.kind == .dashed { activeEdge = edge }
                } label: {
                  Text(verbatim: edge.label)
                    .font(Theme.font(11.5, .semibold))
                    .foregroundStyle(edge.kind == .watch ? Theme.green : Theme.agent)
                    .padding(.horizontal, 10).padding(.vertical, 4)
                    .background(edge.kind == .watch ? Color(rgb: 0xe8f3ec) : .white, in: Capsule())
                    .overlay(Capsule().stroke(
                      edge.kind == .watch ? Theme.green : Theme.agent,
                      style: edge.kind == .dashed ? StrokeStyle(lineWidth: 1.2, dash: [4, 3]) : StrokeStyle(lineWidth: 1.2)
                    ))
                    .shadow(color: .black.opacity(0.08), radius: 6, y: 2)
                }
                .position(mid)
                .zIndex(25)
                .popover(isPresented: Binding(
                  get: { activeEdge?.id == edge.id },
                  set: { if !$0 { activeEdge = nil } }
                )) {
                  edgePopover(edge)
                }
              }
            }
          }
          .frame(width: layout.size.width * zoom, height: layout.size.height * zoom, alignment: .topLeading)
          .scaleEffect(zoom, anchor: .topLeading)
          .animation(dragId == nil ? .easeOut(duration: 0.28) : nil, value: desk.canvasAxis)
        }
        .background(Color(rgb: 0xfaf9fe))

        actionDock
          .padding(.bottom, 14)
      }
      .coordinateSpace(name: "deskCanvasRoot")
      .onPreferenceChange(DockFrameKey.self) { dockFrames = $0 }
    }
    .alert(
      L10n.text("合并为同一事项？", "Merge into One Task?"),
      isPresented: Binding(get: { pendingMerge != nil }, set: { if !$0 { pendingMerge = nil } }),
      presenting: pendingMerge
    ) { pair in
      Button("取消", role: .cancel) { pendingMerge = nil }
      Button("确认合并") {
        desk.merge(srcId: pair.src.id, into: pair.dst.id)
        pendingMerge = nil
      }
    } message: { pair in
      Text("将「\(pair.src.title)」并入「\(pair.dst.title)」（原始 Core 义务保持独立，随时可点拆分或重置）。")
    }
  }

  private var toolbar: some View {
    HStack(spacing: 10) {
      HStack(spacing: 2) {
        ForEach(DeskCanvasAxis.allCases) { axis in
          Button {
            desk.canvasAxis = axis
          } label: {
            Text(axis.label).font(Theme.font(12, desk.canvasAxis == axis ? .semibold : .regular))
              .foregroundStyle(desk.canvasAxis == axis ? Theme.ink : Theme.muted)
              .padding(.horizontal, 11).frame(height: 26)
              .background(desk.canvasAxis == axis ? .white : .clear, in: Capsule())
          }
        }
      }.padding(3).background(Color(rgb: 0xf0edea), in: Capsule())

      Spacer()

      Button {
        connectMode.toggle()
        connectFrom = nil
      } label: {
        Text(connectMode ? (connectFrom != nil ? "请点第 2 张卡（被阻塞项）" : "请点第 1 张卡（前置项）") : "+ 连线建 Watch 触发")
          .font(Theme.font(12, .semibold))
          .foregroundStyle(connectMode ? .white : Theme.ink)
          .padding(.horizontal, 12).frame(height: 28)
          .background(connectMode ? Theme.agent : .white, in: Capsule())
          .overlay(Capsule().stroke(connectMode ? .clear : Theme.line, lineWidth: 1))
      }

      HStack(spacing: 6) {
        Button("−") { zoom = max(0.75, zoom - 0.1) }.frame(width: 20)
        Text(verbatim: "\(Int((zoom * 100).rounded()))%").font(.system(size: 11.5, design: .monospaced)).frame(width: 38)
        Button("+") { zoom = min(1.25, zoom + 0.1) }.frame(width: 20)
      }
      .padding(.horizontal, 8).frame(height: 28)
      .background(Color(rgb: 0xf4f4f4), in: Capsule())

      Button("重置排布") {
        pins.removeAll()
        zoom = 1.0
      }
      .font(Theme.font(12, .medium)).padding(.horizontal, 11).frame(height: 28)
      .background(Color(rgb: 0xf4f4f4), in: Capsule())
    }
    .padding(.horizontal, 18).padding(.vertical, 9)
    .background(Color(rgb: 0xfaf9fb))
    .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
  }

  private func dotGrid(width: CGFloat, height: CGFloat) -> some View {
    Canvas { ctx, size in
      let step: CGFloat = 22
      var y: CGFloat = step / 2
      while y < size.height {
        var x: CGFloat = step / 2
        while x < size.width {
          ctx.fill(Path(ellipseIn: CGRect(x: x - 0.9, y: y - 0.9, width: 1.8, height: 1.8)), with: .color(.black.opacity(0.11)))
          x += step
        }
        y += step
      }
    }
    .frame(width: width, height: height)
    .allowsHitTesting(false)
  }

  private func edgeMidpoint(from a: CGPoint, to b: CGPoint, kind: DeskEdge.Kind) -> CGPoint {
    let p1 = CGPoint(x: a.x + cardW / 2, y: a.y + cardH / 2)
    let p2 = CGPoint(x: b.x + cardW / 2, y: b.y + cardH / 2)
    let c = CGPoint(x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 - (kind == .dashed ? 44 : 20))
    return CGPoint(x: 0.25 * p1.x + 0.5 * c.x + 0.25 * p2.x, y: 0.25 * p1.y + 0.5 * c.y + 0.25 * p2.y)
  }

  private func edgePath(from a: CGPoint, to b: CGPoint, kind: DeskEdge.Kind) -> some View {
    let p1 = CGPoint(x: a.x + cardW / 2, y: a.y + cardH / 2)
    let p2 = CGPoint(x: b.x + cardW / 2, y: b.y + cardH / 2)
    let c = CGPoint(x: (p1.x + p2.x) / 2, y: (p1.y + p2.y) / 2 - (kind == .dashed ? 44 : 20))
    let color: Color = kind == .watch ? Theme.green : kind == .dashed ? Theme.agent : Color.black.opacity(0.22)
    let style = kind == .dashed ? StrokeStyle(lineWidth: 2.2, dash: [6, 5]) : StrokeStyle(lineWidth: kind == .watch ? 2.2 : 1.5)
    return Path { path in
      path.move(to: p1)
      path.addQuadCurve(to: p2, control: c)
    }.stroke(color, style: style).allowsHitTesting(false)
  }

  private func nodeCard(_ ep: DeskEpisode, origin: CGPoint, baseOrigins: [String: CGPoint]) -> some View {
    let isDragging = dragId == ep.id
    let isMerge = hoverMergeId == ep.id
    let isPicked = connectFrom == ep.id
    let isPulsing = desk.pulseNodeId == ep.id
    let pinned = pins[ep.id] != nil

    return VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 6) {
        Text(verbatim: ep.stageLabel)
          .font(Theme.font(11, .semibold))
          .foregroundStyle(ep.status == .pending ? Theme.agent : ep.status == .done ? Theme.green : Theme.muted)
          .padding(.horizontal, 8).padding(.vertical, 2)
          .background(ep.status == .pending ? Theme.purple : ep.status == .done ? Color(rgb: 0xe8f3ec) : Color(rgb: 0xf4f4f4), in: Capsule())
        Spacer()
        if let job = ep.job {
          DeskAssetAvatar(assetName: job.worker.assetName, label: job.worker.name, color: Theme.agent, size: 18)
        }
        if pinned {
          Button("已钉") { pins.removeValue(forKey: ep.id) }
            .font(Theme.font(10.5)).foregroundStyle(Theme.muted)
            .padding(.horizontal, 6).padding(.vertical, 1)
            .overlay(Capsule().stroke(Theme.line, lineWidth: 1))
        }
      }
      HStack(spacing: 8) {
        DeskAssetAvatar(assetName: ep.assetIcon, label: ep.monogram, color: ep.monogramColor, size: 26)
        Text(verbatim: ep.title).font(Theme.font(13.5, .bold)).lineLimit(1)
      }
      HStack(spacing: 5) {
        ForEach(Array(ep.subBadges.prefix(2)), id: \.self) { b in
          Text(verbatim: b).font(Theme.font(10.5)).foregroundStyle(Theme.muted)
            .padding(.horizontal, 7).padding(.vertical, 2)
            .background(Color(rgb: 0xf4f4f4), in: Capsule()).lineLimit(1)
        }
      }
      GeometryReader { geo in
        ZStack(alignment: .leading) {
          Capsule().fill(Color.black.opacity(0.08))
          Capsule().fill(ep.urgency > 0.7 ? Theme.agent : Theme.green)
            .frame(width: geo.size.width * (ep.job?.status == .running ? 0.65 : ep.urgency))
        }
      }.frame(height: 4)
      HStack {
        Text(verbatim: "\(ep.person) · \(ep.ageHours)h").font(Theme.font(11.5)).foregroundStyle(Theme.muted)
        Spacer()
        Button("展开处理") { onOpenEpisode(ep.id) }
          .font(Theme.font(11.5, .semibold)).foregroundStyle(Theme.agent)
      }
    }
    .padding(13)
    .frame(width: cardW, height: cardH)
    .background(.white, in: RoundedRectangle(cornerRadius: 16))
    .overlay(RoundedRectangle(cornerRadius: 16).stroke(
      isPicked || isPulsing ? Theme.agent : isMerge ? Theme.agent : Theme.line,
      style: isMerge ? StrokeStyle(lineWidth: 2.2, dash: [5, 4]) : StrokeStyle(lineWidth: (isPicked || isPulsing) ? 2.4 : 1)
    ))
    .shadow(color: isDragging ? .black.opacity(0.16) : isPulsing ? Theme.agent.opacity(0.28) : .black.opacity(0.05), radius: isDragging ? 18 : isPulsing ? 12 : 6, y: isDragging ? 10 : 2)
    .scaleEffect(isDragging ? 1.03 : isMerge ? 1.02 : 1.0)
    .opacity(ep.status == .done && !isDragging ? 0.68 : 1.0)
    .position(x: origin.x + cardW / 2, y: origin.y + cardH / 2)
    .onTapGesture {
      guard connectMode else { return }
      if let from = connectFrom {
        if from != ep.id {
          desk.addWatch(from: from, to: ep.id, kind: .watch)
          connectMode = false
          connectFrom = nil
        }
      } else {
        connectFrom = ep.id
      }
    }
    .gesture(
      DragGesture(minimumDistance: 5, coordinateSpace: .named("deskCanvasRoot"))
        .onChanged { value in
          guard !connectMode else { return }
          dragId = ep.id
          dragDelta = CGSize(width: value.translation.width / zoom, height: value.translation.height / zoom)
          let base = pins[ep.id] ?? baseOrigins[ep.id] ?? .zero
          let cur = CGPoint(x: max(10, base.x + dragDelta.width), y: max(10, base.y + dragDelta.height))
          hoverMergeId = desk.episodes.first { other in
            guard other.id != ep.id, let o = pins[other.id] ?? baseOrigins[other.id] else { return false }
            return abs(cur.x - o.x) < 108 && abs(cur.y - o.y) < 70
          }?.id
          hoverDock = dockFrames.first { _, rect in
            rect.insetBy(dx: -8, dy: -12).contains(value.location)
          }?.key
        }
        .onEnded { value in
          guard dragId == ep.id else { return }
          let base = pins[ep.id] ?? baseOrigins[ep.id] ?? .zero
          let finalPos = CGPoint(x: max(10, base.x + value.translation.width / zoom), y: max(10, base.y + value.translation.height / zoom))
          let droppedDock = hoverDock
          let droppedMerge = hoverMergeId
          dragId = nil
          dragDelta = .zero
          hoverDock = nil
          hoverMergeId = nil

          if let dock = droppedDock {
            pins.removeValue(forKey: ep.id)
            handleDockDrop(dock, episode: ep)
            return
          }
          pins[ep.id] = finalPos
          if let dstId = droppedMerge, let dst = desk.episodes.first(where: { $0.id == dstId }) {
            pendingMerge = (ep, dst)
          }
        }
    )
  }

  private func handleDockDrop(_ dock: CanvasDockTarget, episode: DeskEpisode) {
    switch dock {
    case .codex:
      desk.dispatch(worker: .codex, episodeId: episode.id, episodeTitle: episode.title)
    case .claude:
      desk.dispatch(worker: .claude, episodeId: episode.id, episodeTitle: episode.title)
    case .tomorrow:
      Task { await desk.applyCoreSnooze(episode, choice: .tomorrow, label: "推迟至明早 09:30") }
    case .evening:
      Task { await desk.deferToEvening(episode) }
    case .ignore:
      onOpenRuleEditor(episode.primary.id)
    }
  }

  private var actionDock: some View {
    HStack(spacing: 8) {
      Text("拖卡片到此处派活或写 Core：").font(Theme.font(11.5)).foregroundStyle(Theme.muted)
      ForEach(CanvasDockTarget.allCases) { target in
        let isOver = hoverDock == target
        let style: (Color, Color) = {
          switch target {
          case .codex, .claude: return (Theme.agent, Theme.purple)
          case .tomorrow: return (Theme.green, Color(rgb: 0xe8f3ec))
          case .evening: return (Theme.ink, Color(rgb: 0xf4f4f4))
          case .ignore: return (Color(rgb: 0xc0352b), Color(rgb: 0xfdeeed))
          }
        }()
        HStack(spacing: 5) {
          if target == .codex || target == .claude {
            DeskAssetAvatar(assetName: target.rawValue, label: target.label, color: Theme.agent, size: 17)
          }
          Text(target.label).font(Theme.font(12, .semibold))
        }
        .foregroundStyle(style.0)
        .padding(.horizontal, 12).frame(height: 30)
        .background(style.1, in: Capsule())
        .scaleEffect(isOver ? 1.07 : 1.0)
        .shadow(color: isOver ? Theme.agent.opacity(0.24) : .clear, radius: 8, y: 3)
        .background(
          GeometryReader { g in
            Color.clear.preference(key: DockFrameKey.self, value: [target: g.frame(in: .named("deskCanvasRoot"))])
          }
        )
        .animation(.easeOut(duration: 0.12), value: isOver)
      }
    }
    .padding(.horizontal, 12).padding(.vertical, 8)
    .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 18))
    .overlay(RoundedRectangle(cornerRadius: 18).stroke(Theme.line, lineWidth: 1))
    .shadow(color: .black.opacity(0.09), radius: 16, y: 6)
  }

  private func edgePopover(_ edge: DeskEdge) -> some View {
    VStack(alignment: .leading, spacing: 10) {
      Text("AI 候选关联 · 可转 Watch").font(Theme.font(13, .bold))
      Text("把这条候选连线直接写成条件唤醒，前置完结后再提醒下游。")
        .font(Theme.font(12)).foregroundStyle(Theme.muted).fixedSize(horizontal: false, vertical: true)
      Button {
        desk.addWatch(from: edge.from, to: edge.to, kind: .watch)
        activeEdge = nil
      } label: {
        Text("设为 Watch 阻塞触发").font(Theme.font(12, .semibold)).foregroundStyle(.white)
          .frame(maxWidth: .infinity).frame(height: 30).background(Theme.green, in: Capsule())
      }
      HStack(spacing: 8) {
        Button {
          desk.confirmCandidateEdge(edge.id)
          activeEdge = nil
        } label: {
          Text("确认为实线").font(Theme.font(12, .semibold)).foregroundStyle(Theme.agent)
            .frame(maxWidth: .infinity).frame(height: 28).background(Theme.purple, in: Capsule())
        }
        Button {
          desk.dismissEdge(edge.id)
          activeEdge = nil
        } label: {
          Text("移除").font(Theme.font(12, .medium)).foregroundStyle(Theme.ink)
            .frame(maxWidth: .infinity).frame(height: 28).background(Color(rgb: 0xf4f4f4), in: Capsule())
        }
      }
    }.padding(14).frame(width: 268).buttonStyle(.plain)
  }

  private func liveOrigin(for id: String, base: [String: CGPoint]) -> CGPoint? {
    guard let p = pins[id] ?? base[id] else { return nil }
    if dragId == id {
      return CGPoint(x: max(10, p.x + dragDelta.width), y: max(10, p.y + dragDelta.height))
    }
    return p
  }

  private func computeLayout() -> (zones: [CanvasZoneRect], origins: [String: CGPoint], size: CGSize) {
    var keys: [String] = []
    var groups: [String: [DeskEpisode]] = [:]
    for ep in desk.episodes {
      let k: String
      switch desk.canvasAxis {
      case .project: k = ep.project
      case .person: k = ep.person
      case .stage:
        k = ep.status == .pending
          ? L10n.text("待处理 / 推进中", "To Do / In Progress")
          : ep.status == .watching
            ? L10n.text("等待对方 / 推迟 / 前置", "Waiting / Snoozed / Blocked")
            : L10n.text("已完成", "Completed")
      }
      if groups[k] == nil { keys.append(k) }
      groups[k, default: []].append(ep)
    }
    let prefix = desk.canvasAxis == .project ? "项目" : desk.canvasAxis == .person ? "协作对象" : "推进阶段"
    var zones: [CanvasZoneRect] = []
    var origins: [String: CGPoint] = [:]
    var xCursor: CGFloat = 24
    var maxH: CGFloat = 540
    for k in keys {
      let list = groups[k] ?? []
      let cols = (list.count >= 3 && keys.count <= 2) ? 2 : 1
      let w = CGFloat(cols) * 296 + 24
      let rows = max(1, Int(ceil(Double(list.count) / Double(cols))))
      let h = max(450, CGFloat(rows) * 184 + 76)
      zones.append(CanvasZoneRect(id: k, label: "\(prefix) · \(k)", rect: CGRect(x: xCursor, y: 24, width: w, height: h)))
      for (idx, ep) in list.enumerated() {
        let col = idx % cols
        let row = idx / cols
        origins[ep.id] = CGPoint(x: xCursor + 18 + CGFloat(col) * 292, y: 66 + CGFloat(row) * 180)
      }
      xCursor += w + 38
      maxH = max(maxH, h + 100)
    }
    return (zones, origins, CGSize(width: max(980, xCursor + 20), height: maxH))
  }
}
