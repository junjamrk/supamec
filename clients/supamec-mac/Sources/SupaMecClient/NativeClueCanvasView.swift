import SupaMecAPI
import SwiftUI
import UniformTypeIdentifiers

/// Native macOS SwiftUI Causal Clue Canvas (`C5`, `C7`, `C8`, `G1`) backed by `/api/canvas`:
/// - Dashed Clue frames (Franco-Dakar Ligne Claire palette: `#264673`, `#14B8A6`, `#EAA825`, `#E04F33`).
/// - 3 semantic causal lines (`wait` solid arrow, `order` dashed arrow + reschedule confirm, `conflict` red line).
/// - Visible `"因「前件」未完成而暂缓"` & conflict/unverified hold banner with 1-click remove line.
/// - Free pan/zoom (`0.3x–2.5x`), source/project/person/readiness/`needsOwner` filters,
///   drag card into/out of Clue frame, merge Clue frames, and drag card or entire Clue frame onto Assistants.
@MainActor
struct NativeClueCanvasView: View {
  @ObservedObject var desk: DeskStore
  let store: SuperAgentStore
  @ObservedObject var navigation: SessionNavigation
  let onOpenEpisode: (String) -> Void

  @StateObject private var model = NativeClueCanvasModel()
  @State private var draggingCardId: String?
  @State private var dragDelta: CGSize = .zero
  @State private var pinchStart: CGFloat?
  @State private var confirmingReset = false
  @State private var hoveredAssistantSpec: String?
  @State private var assistantFrames: [String: CGRect] = [:]

  private struct LoadKey: Equatable {
    let owner: String?
    let changes: Int
  }

  /// Cards move and are dispatched by one gesture, measured here, outside the zoomed scene.
  private static let space = "clueCanvas"

  private static let waitColor = Color(rgb: 0x264673)     // Atlantic Cobalt
  private static let orderColor = Color(rgb: 0xeaa825)    // Savanna Ochre
  private static let conflictColor = Color(rgb: 0xe04f33) // Dakar Vermilion
  private static let frameAccents = [Color(rgb: 0x264673), Color(rgb: 0x14b8a6), Color(rgb: 0xeaa825)]

  var body: some View {
    VStack(spacing: 0) {
      filterToolbar
      ZStack(alignment: .bottom) {
        if let board = model.canvas {
          let snapshot = model.layout(for: board)
          if snapshot.origins.isEmpty {
            emptyState
          } else {
            ScrollView([.horizontal, .vertical]) {
              canvasScene(board: board, snapshot: snapshot)
                .padding(.bottom, 76)
            }
            .simultaneousGesture(
              MagnificationGesture()
                .onChanged { scale in
                  let base = pinchStart ?? model.zoom
                  pinchStart = base
                  model.zoom = model.clampZoom(base * scale)
                }
                .onEnded { _ in pinchStart = nil }
            )
          }
        } else if model.loading {
          ProgressView(sessionText("macDeskLoading")).frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
          emptyState
        }

        bottomAssistantDock
          .padding(.bottom, 12)
      }
      .overlay(alignment: .topTrailing) {
        if let board = model.canvas, let client = store.transport.client, let card = inspectingCard(in: board) {
          let matchedEpisodeId = desk.episodes.first {
            $0.id == card.id || $0.members.contains(where: { $0.id == card.id })
          }?.id
          ScrollView {
            NativeClueCanvasSheetView(
              model: model,
              board: board,
              target: .cardDetail(card),
              assistants: readyAssistants,
              client: client,
              asDrawer: true,
              onEditInList: matchedEpisodeId.map { id in { onOpenEpisode(id) } }
            ) { sessionID in
              navigation.showExecution(sessionID)
            }
          }
          .frame(width: 352)
          .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 20, style: .continuous))
          .overlay(RoundedRectangle(cornerRadius: 20, style: .continuous).stroke(Theme.line, lineWidth: 1))
          .shadow(color: .black.opacity(0.11), radius: 18, y: 6)
          .padding(.top, 12)
          .padding(.trailing, 14)
          .padding(.bottom, 68)
          .transition(.move(edge: .trailing).combined(with: .opacity))
          .accessibilityElement(children: .contain)
          .accessibilityIdentifier("canvas.inspector")
        }
      }
      .animation(.easeOut(duration: 0.18), value: inspectingCardId)
      .background(DeskColors.isDark ? Theme.bg : Color(rgb: 0xfff8f0))
      footerBar
    }
    .coordinateSpace(name: Self.space)
    .onPreferenceChange(AssistantFrames.self) { assistantFrames = $0 }
    .task(id: LoadKey(owner: navigation.chief?.owner, changes: desk.coreChanges)) {
      if let client = store.transport.client {
        await model.load(using: client, owner: navigation.chief?.owner ?? "local")
      }
    }
    .sheet(item: modalSheetBinding) { sheet in
      if let board = model.canvas, let client = store.transport.client {
        NativeClueCanvasSheetView(
          model: model,
          board: board,
          target: sheet,
          assistants: readyAssistants,
          client: client
        ) { sessionID in
          navigation.showExecution(sessionID)
        }
      }
    }
  }

  private var inspectingCardId: String? {
    if case .cardDetail(let card) = model.sheet { return card.id }
    return nil
  }

  private func inspectingCard(in board: TaskCanvas) -> TaskCanvas.Card? {
    guard case .cardDetail(let card) = model.sheet else { return nil }
    return board.cards.first(where: { $0.id == card.id }) ?? card
  }

  private var modalSheetBinding: Binding<NativeClueCanvasModel.SheetTarget?> {
    Binding(
      get: {
        if case .cardDetail = model.sheet { return nil }
        return model.sheet
      },
      set: { model.sheet = $0 }
    )
  }

  private var readyAssistants: [(id: String, title: String)] {
    navigation.assistants.filter(navigation.isReady).compactMap { row in
      row.specId.map { (id: $0, title: sessionCatalogLabel(row.title)) }
    }
  }

  private var emptyState: some View {
    VStack(spacing: 10) {
      Text(sessionText("digest_empty_todo")).font(Theme.font(14)).foregroundStyle(Theme.muted)
      if !model.sourceFilter.isEmpty || !model.projectFilter.isEmpty || !model.personFilter.isEmpty ||
          !model.readinessFilter.isEmpty || model.needsOwnerOnly {
        Button(sessionText("clue_filter_clear")) { clearFilters() }
          .buttonStyle(.bordered)
      }
    }
    .frame(maxWidth: .infinity, maxHeight: .infinity)
  }

  private func clearFilters() {
    model.sourceFilter = ""
    model.projectFilter = ""
    model.personFilter = ""
    model.readinessFilter = ""
    model.needsOwnerOnly = false
  }

  // MARK: Toolbar & Footer

  private var filterToolbar: some View {
    let cards = model.canvas?.cards ?? []
    let sources = Array(Set(cards.map(\.source))).sorted()
    let projects = Array(Set(cards.map(\.project))).sorted()
    let people = Array(Set(cards.map { model.personName(for: $0) })).sorted()
    let needsCount = model.canvas?.needsOwner.count ?? 0
    let dispatchCount = model.selectedCardIds.isEmpty
      ? (model.canvas.map { model.visibleCards(in: $0).filter { $0.readiness == .ready || $0.readiness == .waiting }.count } ?? 0)
      : model.selectedCardIds.count

    return ScrollView(.horizontal, showsIndicators: false) {
      HStack(spacing: 8) {
        Menu(model.sourceFilter.isEmpty ? sessionText("clue_filter_source") : model.sourceFilter) {
          Button(sessionText("clue_filter_all")) { model.sourceFilter = "" }
          ForEach(sources, id: \.self) { src in Button(src) { model.sourceFilter = src } }
        }
        .fixedSize()

        Menu(model.projectFilter.isEmpty ? sessionText("clue_filter_project") : model.projectFilter) {
          Button(sessionText("clue_filter_all")) { model.projectFilter = "" }
          ForEach(projects, id: \.self) { proj in Button(proj) { model.projectFilter = proj } }
        }
        .fixedSize()

        Menu(model.personFilter.isEmpty ? sessionText("clue_filter_person") : model.personFilter) {
          Button(sessionText("clue_filter_all")) { model.personFilter = "" }
          ForEach(people, id: \.self) { p in Button(p) { model.personFilter = p } }
        }
        .fixedSize()

        Menu(model.readinessFilter.isEmpty ? sessionText("clue_filter_readiness") : model.readinessFilter) {
          Button(sessionText("clue_filter_all")) { model.readinessFilter = "" }
          Button(sessionText("clue_ready")) { model.readinessFilter = "ready" }
          Button(sessionText("clue_waiting")) { model.readinessFilter = "waiting" }
          Button(sessionText("clue_moved")) { model.readinessFilter = "moved" }
          Button(sessionText("rtui_done")) { model.readinessFilter = "done" }
        }
        .fixedSize()

        Button {
          model.needsOwnerOnly.toggle()
        } label: {
          Text("⚑ \(sessionText("clue_filter_needs")) (\(needsCount))")
            .font(Theme.font(12, .semibold))
        }
        .buttonStyle(.bordered)
        .tint(model.needsOwnerOnly ? Self.conflictColor : nil)

        if !model.sourceFilter.isEmpty || !model.projectFilter.isEmpty || !model.personFilter.isEmpty ||
            !model.readinessFilter.isEmpty || model.needsOwnerOnly {
          Button(sessionText("clue_filter_clear"), action: clearFilters).buttonStyle(.link)
        }

        Spacer(minLength: 16)

        if let board = model.canvas {
          Text(sessionText("clue_frame_count", ["frames": String(board.frames.count), "cards": String(board.cards.count)]))
            .font(Theme.font(11.5)).foregroundStyle(Theme.muted)
        }

        Button(sessionText("clue_dispatch_selected", ["n": String(dispatchCount)])) {
          guard let board = model.canvas else { return }
          let ids = model.selectedCardIds.isEmpty
            ? model.visibleCards(in: board).filter { $0.readiness == .ready || $0.readiness == .waiting }.map(\.id)
            : Array(model.selectedCardIds)
          model.sheet = .dispatchPlan(cardIds: ids, preselectedAssistantId: nil)
        }
        .buttonStyle(.borderedProminent)
        .tint(Theme.ink)
        .disabled(dispatchCount == 0)
        .accessibilityIdentifier("clueCanvas.dispatchSelected")
      }
      .controlSize(.small)
      .padding(.horizontal, 16)
      .padding(.vertical, 8)
    }
    .background(Theme.surface)
    .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
  }

  private var footerBar: some View {
    HStack(spacing: 14) {
      HStack(spacing: 12) {
        Text("▭ " + sessionText("clues_canvas")).foregroundStyle(Theme.muted)
        Text("━━▶ " + sessionText("clue_kind_wait")).foregroundStyle(Self.waitColor)
        Text("╌╌▶ " + sessionText("clue_kind_order")).foregroundStyle(Self.orderColor)
        Text("━━ " + sessionText("clue_kind_conflict")).foregroundStyle(Self.conflictColor)
      }
      .font(Theme.font(11, .semibold))

      if let toast = model.toastMessage ?? model.errorMessage {
        Text(verbatim: toast)
          .font(Theme.font(11.5, .semibold))
          .foregroundStyle(model.errorMessage != nil ? Self.conflictColor : Theme.ink)
          .lineLimit(1)
      }

      Spacer(minLength: 8)

      HStack(spacing: 6) {
        Button("−") { model.zoom = model.clampZoom(model.zoom - 0.15) }
          .disabled(model.zoom <= NativeClueCanvasModel.zoomRange.lowerBound)
          .help(sessionText("clue_zoom_out"))
          .accessibilityLabel(sessionText("clue_zoom_out"))
        Button("\(Int((model.zoom * 100).rounded()))%") { model.zoom = 1.0 }
          .font(.system(size: 11, design: .monospaced))
        Button("+") { model.zoom = model.clampZoom(model.zoom + 0.15) }
          .disabled(model.zoom >= NativeClueCanvasModel.zoomRange.upperBound)
          .help(sessionText("clue_zoom_in"))
          .accessibilityLabel(sessionText("clue_zoom_in"))
        Button(sessionText("clue_reset_view")) {
          if model.pins.isEmpty { model.resetLayout() } else { confirmingReset = true }
        }
        .confirmationDialog(sessionText("clue_reset_ask"), isPresented: $confirmingReset) {
          Button(sessionText("clue_reset_zoom")) { model.zoom = 1 }
          Button(sessionText("clue_reset_all"), role: .destructive) { model.resetLayout() }
        }
      }
      .buttonStyle(.bordered)
      .controlSize(.mini)
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 7)
    .background(Theme.surface)
    .overlay(alignment: .top) { Rectangle().fill(Theme.line).frame(height: 1) }
  }

  // MARK: Scene

  private func canvasScene(board: TaskCanvas, snapshot: NativeClueCanvasModel.LayoutSnapshot) -> some View {
    let activeDrag = draggingCardId
    let incidentLines = activeDrag.flatMap { snapshot.incidentLinesByCard[$0] } ?? []
    let activeInspectId = inspectingCardId
    let connectedIds: Set<String> = activeInspectId.map { id in
      Set(snapshot.visibleLines.compactMap { $0.from == id ? $0.to : ($0.to == id ? $0.from : nil) }).union([id])
    } ?? []

    return ZStack(alignment: .topLeading) {
      Color.clear
        .contentShape(Rectangle())
        .onTapGesture {
          if activeInspectId != nil { model.sheet = nil }
        }

      // Static background grid + non-incident lines drawn in one pass; during drag only incident edges redraw.
      staticCanvasBackdrop(snapshot: snapshot, excludingCardId: activeDrag, inspectingId: activeInspectId)

      // 1. Dashed Clue Frames
      ForEach(snapshot.frames) { frame in
        clueFrameBox(board: board, frame: frame)
      }

      // 2a. Static non-incident line pills
      ForEach(Array(snapshot.visibleLines.enumerated()), id: \.offset) { _, line in
        if activeDrag == nil || (line.from != activeDrag && line.to != activeDrag),
           let a = snapshot.origins[line.from],
           let b = snapshot.origins[line.to] {
          let dimmed = activeInspectId != nil && line.from != activeInspectId && line.to != activeInspectId
          causalLinePill(line: line, from: a, to: b)
            .opacity(dimmed ? 0.22 : 1.0)
        }
      }

      // 2b. Live incident lines while dragging a card
      ForEach(Array(incidentLines.enumerated()), id: \.offset) { _, line in
        if let fromPt = liveOrigin(for: line.from, base: snapshot.origins),
           let toPt = liveOrigin(for: line.to, base: snapshot.origins) {
          liveCausalLineView(line: line, from: fromPt, to: toPt)
        }
      }

      // 3. Matter / Task Cards
      ForEach(snapshot.visibleCards, id: \.id) { card in
        if let origin = liveOrigin(for: card.id, base: snapshot.origins), let resting = snapshot.origins[card.id] {
          let isInspected = activeInspectId == card.id
          let isDimmed = activeInspectId != nil && !connectedIds.contains(card.id)
          matterCardView(
            board: board,
            card: card,
            origin: origin,
            resting: resting,
            frames: snapshot.frames,
            isInspected: isInspected,
            isDimmed: isDimmed
          )
          .zIndex(draggingCardId == card.id ? 40 : (isInspected ? 25 : 10))
        }
      }
    }
    .frame(width: snapshot.worldSize.width, height: snapshot.worldSize.height, alignment: .topLeading)
    .scaleEffect(model.zoom, anchor: .topLeading)
    .frame(width: snapshot.worldSize.width * model.zoom, height: snapshot.worldSize.height * model.zoom, alignment: .topLeading)
  }

  private func liveOrigin(for cardId: String, base: [String: CGPoint]) -> CGPoint? {
    guard let pt = base[cardId] else { return nil }
    if draggingCardId == cardId {
      return CGPoint(x: max(12, pt.x + dragDelta.width), y: max(12, pt.y + dragDelta.height))
    }
    return pt
  }

  private func staticCanvasBackdrop(
    snapshot: NativeClueCanvasModel.LayoutSnapshot,
    excludingCardId: String?,
    inspectingId: String? = nil
  ) -> some View {
    Canvas { ctx, canvasSize in
      let dot = (DeskColors.isDark ? Theme.ink : Color.black).opacity(0.09)
      let step: CGFloat = 24
      var y: CGFloat = step / 2
      while y < canvasSize.height {
        var x: CGFloat = step / 2
        while x < canvasSize.width {
          ctx.fill(Path(ellipseIn: CGRect(x: x - 1, y: y - 1, width: 2, height: 2)), with: .color(dot))
          x += step
        }
        y += step
      }

      for line in snapshot.visibleLines where line.from != excludingCardId && line.to != excludingCardId {
        guard let a = snapshot.origins[line.from], let b = snapshot.origins[line.to] else { continue }
        let lit = inspectingId != nil && (line.from == inspectingId || line.to == inspectingId)
        let dimmed = inspectingId != nil && !lit
        let (path, color, baseStyle) = Self.lineStroke(line: line, from: a, to: b)
        var style = baseStyle
        if lit { style.lineWidth = 3.2 }
        ctx.stroke(path, with: .color(color.opacity(dimmed ? 0.22 : 1.0)), style: style)
      }
    }
    .frame(width: snapshot.worldSize.width, height: snapshot.worldSize.height)
    .allowsHitTesting(false)
  }

  private static func lineEndpoints(from a: CGPoint, to b: CGPoint) -> (start: CGPoint, end: CGPoint, mid: CGPoint) {
    let w = NativeClueCanvasModel.cardWidth
    let h = NativeClueCanvasModel.cardHeight
    let start = CGPoint(x: b.x >= a.x ? a.x + w : a.x, y: a.y + h / 2)
    let end = CGPoint(x: b.x >= a.x ? b.x : b.x + w, y: b.y + h / 2)
    let midX = (start.x + end.x) / 2
    let mid = CGPoint(x: midX, y: (start.y + end.y) / 2)
    return (start, end, mid)
  }

  private static func lineStroke(line: TaskCanvas.Line, from a: CGPoint, to b: CGPoint) -> (Path, Color, StrokeStyle) {
    let (start, end, mid) = lineEndpoints(from: a, to: b)
    let color: Color
    switch line.kind {
    case .wait: color = waitColor
    case .order: color = orderColor
    case .conflict, .undocumented: color = conflictColor
    }
    let style = line.kind == .order
      ? StrokeStyle(lineWidth: 2.2, lineCap: .round, dash: [6, 4])
      : StrokeStyle(lineWidth: 2.2, lineCap: .round)
    var path = Path()
    path.move(to: start)
    path.addCurve(to: end, control1: CGPoint(x: mid.x, y: start.y), control2: CGPoint(x: mid.x, y: end.y))
    return (path, color, style)
  }

  private func clueFrameBox(board: TaskCanvas, frame: NativeClueCanvasModel.FrameLayout) -> some View {
    let accent = Self.frameAccents[frame.paletteIndex % Self.frameAccents.count]
    return ZStack(alignment: .topLeading) {
      RoundedRectangle(cornerRadius: 18)
        .fill(accent.opacity(0.045))
        .overlay(
          RoundedRectangle(cornerRadius: 18)
            .stroke(accent.opacity(0.55), style: StrokeStyle(lineWidth: 1.8, dash: [7, 5]))
        )

      HStack(spacing: 8) {
        Text(verbatim: "\(frame.title) · \(frame.cardIds.count)")
          .font(Theme.font(12, .bold))
          .foregroundStyle(Theme.ink)
          .lineLimit(1)
        Spacer(minLength: 6)
        if board.frames.count > 1 {
          Button(sessionText("clue_merge_btn")) {
            model.sheet = .mergeFrame(fromFrameId: frame.id)
          }
          .buttonStyle(.bordered)
          .controlSize(.mini)
        }
        Button(sessionText("clue_dispatch_frame")) {
          model.sheet = .dispatchPlan(cardIds: frame.cardIds, preselectedAssistantId: nil)
        }
        .buttonStyle(.borderedProminent)
        .controlSize(.mini)
        .tint(accent)
      }
      .padding(.horizontal, 12)
      .padding(.top, 9)
      .draggable("supamec-clue-frame:\(frame.id)" as String)
    }
    .frame(width: frame.rect.width, height: frame.rect.height)
    .position(x: frame.rect.midX, y: frame.rect.midY)
  }

  private func liveCausalLineView(line: TaskCanvas.Line, from a: CGPoint, to b: CGPoint) -> some View {
    let (path, color, style) = Self.lineStroke(line: line, from: a, to: b)
    return ZStack {
      path.stroke(color, style: style).allowsHitTesting(false)
      causalLinePill(line: line, from: a, to: b)
    }
  }

  private func causalLinePill(line: TaskCanvas.Line, from a: CGPoint, to b: CGPoint) -> some View {
    let (_, _, mid) = Self.lineEndpoints(from: a, to: b)
    let color: Color
    let label: String
    switch line.kind {
    case .wait:
      color = Self.waitColor
      label = sessionText("clue_kind_wait")
    case .order:
      color = Self.orderColor
      label = sessionText("clue_kind_order")
    case .conflict, .undocumented:
      color = Self.conflictColor
      label = sessionText("clue_kind_conflict")
    }
    return Button {
      model.sheet = .lineDetail(line)
    } label: {
      Text(verbatim: line.kind == .conflict ? "✕ " + label : label + " ▶")
        .font(Theme.font(10.5, .bold))
        .foregroundStyle(color)
        .padding(.horizontal, 8)
        .padding(.vertical, 3)
        .background(Theme.surface, in: Capsule())
        .overlay(Capsule().stroke(color, lineWidth: 1.3))
    }
    .buttonStyle(.plain)
    .position(mid)
    .zIndex(18)
  }

  private func matterCardView(
    board: TaskCanvas,
    card: TaskCanvas.Card,
    origin: CGPoint,
    resting: CGPoint,
    frames: [NativeClueCanvasModel.FrameLayout],
    isInspected: Bool = false,
    isDimmed: Bool = false
  ) -> some View {
    let isSelected = model.selectedCardIds.contains(card.id)
    let firstBlocker = card.waitingFor.first
    let blockerTitle = firstBlocker.flatMap { id in board.cards.first(where: { $0.id == id })?.title } ?? ""
    let resched = card.scheduleChanges.first
    let conflictLines = model.activeConflictLines(for: card.id, in: board)
    let holdReasons = model.nonWaitHoldReasons(for: card, in: board)
    let hasConflict = !conflictLines.isEmpty || (board.needsOwner.contains(card.id) && !holdReasons.isEmpty)

    let borderTint: Color = isInspected ? Theme.agent
      : hasConflict ? Self.conflictColor
      : card.readiness == .waiting ? Self.waitColor
      : isSelected ? Theme.ink
      : Theme.ink.opacity(0.65)

    let inner = cardInnerContent(
      board: board,
      card: card,
      isSelected: isSelected,
      hasConflict: hasConflict,
      firstBlocker: firstBlocker,
      blockerTitle: blockerTitle,
      conflictLine: conflictLines.first,
      holdReason: holdReasons.first,
      resched: resched
    )

    let lineW: CGFloat = (isSelected || isInspected) ? 2.4 : 1.5
    let shadowRadius: CGFloat = draggingCardId == card.id ? 12.0 : (isInspected ? 9.0 : 3.0)

    return inner
      .padding(11)
      .frame(width: NativeClueCanvasModel.cardWidth, height: NativeClueCanvasModel.cardHeight, alignment: .topLeading)
      .background(Theme.surface, in: RoundedRectangle(cornerRadius: 13))
      .overlay(RoundedRectangle(cornerRadius: 13).stroke(borderTint, lineWidth: lineW))
      .shadow(color: Color.black.opacity(isInspected ? 0.12 : 0.08), radius: shadowRadius, x: 0, y: 2)
      .gesture(cardDragGesture(card: card, resting: resting, frames: frames))
      .opacity(isDimmed ? 0.36 : (card.state == .done ? 0.6 : 1.0))
      .position(
        x: origin.x + NativeClueCanvasModel.cardWidth / 2.0,
        y: origin.y + NativeClueCanvasModel.cardHeight / 2.0
      )
      .accessibilityIdentifier("clueCanvas.card.\(card.id)")
  }

  private func assistant(at point: CGPoint) -> String? {
    assistantFrames.first { $0.value.contains(point) }?.key
  }

  /// `resting` is where the card was picked up. The drawn position already follows the pointer.
  private func cardDragGesture(
    card: TaskCanvas.Card,
    resting: CGPoint,
    frames: [NativeClueCanvasModel.FrameLayout]
  ) -> some Gesture {
    DragGesture(minimumDistance: 5, coordinateSpace: .named(Self.space))
      .onChanged { value in
        draggingCardId = card.id
        hoveredAssistantSpec = assistant(at: value.location)
        dragDelta = CGSize(width: value.translation.width / model.zoom, height: value.translation.height / model.zoom)
      }
      .onEnded { value in
        guard draggingCardId == card.id else { return }
        let finalPos = CGPoint(
          x: max(16, resting.x + value.translation.width / model.zoom),
          y: max(16, resting.y + value.translation.height / model.zoom)
        )
        draggingCardId = nil
        dragDelta = .zero
        hoveredAssistantSpec = nil
        if let assistant = assistant(at: value.location) {
          let batch = model.selectedCardIds.contains(card.id) && model.selectedCardIds.count > 1
            ? Array(model.selectedCardIds) : [card.id]
          model.sheet = .dispatchPlan(cardIds: batch, preselectedAssistantId: assistant)
          return
        }
        handleCardDrop(card: card, at: finalPos, frames: frames)
      }
  }

  @ViewBuilder
  private func cardInnerContent(
    board: TaskCanvas,
    card: TaskCanvas.Card,
    isSelected: Bool,
    hasConflict: Bool,
    firstBlocker: String?,
    blockerTitle: String,
    conflictLine: TaskCanvas.Line?,
    holdReason: String?,
    resched: TaskCanvas.Card.ScheduleChange?
  ) -> some View {
    let badgeTone: Color = hasConflict ? Self.conflictColor : (card.readiness == .waiting ? Self.waitColor : Theme.green)
    VStack(alignment: .leading, spacing: 6) {
      HStack(spacing: 6) {
        Badge(
          text: cardBadgeLabel(board: board, card: card, hasConflict: hasConflict),
          foreground: badgeTone,
          background: badgeTone.opacity(0.12)
        )
        Spacer(minLength: 4)
        if card.readiness == .ready || card.readiness == .waiting {
          Button {
            if isSelected { model.selectedCardIds.remove(card.id) }
            else { model.selectedCardIds.insert(card.id) }
          } label: {
            Image(systemName: isSelected ? "checkmark.square.fill" : "square")
              .foregroundStyle(Theme.ink)
          }
          .buttonStyle(.plain)
        }
        Button {
          model.sheet = .connect(fromId: card.id, preselectedToId: nil)
        } label: {
          Image(systemName: "plus.circle.fill")
            .foregroundStyle(Self.waitColor)
        }
        .buttonStyle(.plain)
        .help(sessionText("clue_link_btn"))
      }

      Button {
        if inspectingCardId == card.id { model.sheet = nil }
        else { model.sheet = .cardDetail(card) }
      } label: {
        Text(verbatim: card.title)
          .font(Theme.font(13, .bold))
          .foregroundStyle(Theme.ink)
          .lineLimit(2)
          .multilineTextAlignment(.leading)
          .frame(maxWidth: .infinity, alignment: .leading)
      }
      .buttonStyle(.plain)

      cardStatusStrip(
        card: card,
        firstBlocker: firstBlocker,
        blockerTitle: blockerTitle,
        conflictLine: conflictLine,
        holdReason: holdReason,
        resched: resched
      )

      HStack {
        Text(verbatim: "\(card.source) · \(card.project)")
          .font(Theme.font(10.5))
          .foregroundStyle(Theme.muted)
          .lineLimit(1)
        Spacer(minLength: 4)
        Text(verbatim: model.personName(for: card))
          .font(Theme.font(10.5, .semibold))
          .foregroundStyle(Theme.muted)
          .lineLimit(1)
      }
    }
  }

  @ViewBuilder
  private func cardStatusStrip(
    card: TaskCanvas.Card,
    firstBlocker: String?,
    blockerTitle: String,
    conflictLine: TaskCanvas.Line?,
    holdReason: String?,
    resched: TaskCanvas.Card.ScheduleChange?
  ) -> some View {
    let hasHold = (firstBlocker != nil && store.transport.client != nil) || holdReason != nil
    let hasResched = resched != nil && store.transport.client != nil
    if !hasHold && !hasResched {
      Spacer(minLength: 0)
    } else {
      VStack(alignment: .leading, spacing: 3) {
        if let firstBlocker, let client = store.transport.client {
          HStack(spacing: 4) {
            Text(verbatim: "⏸ " + sessionText("clue_hold_banner", ["title": blockerTitle]))
              .font(Theme.font(10.5, .bold))
              .foregroundStyle(Self.conflictColor)
              .lineLimit(1)
            Spacer(minLength: 2)
            Button("✕") {
              Task {
                await model.mutate(
                  ["action": .string("unlink"), "from": .string(firstBlocker), "to": .string(card.id), "kind": .string("wait")],
                  toast: sessionText("clue_line_removed"),
                  using: client
                )
              }
            }
            .buttonStyle(.plain)
            .font(Theme.font(10.5, .bold))
            .foregroundStyle(Self.conflictColor)
            .help(sessionText("clue_remove_line"))
          }
          .padding(.horizontal, 6)
          .padding(.vertical, 3)
          .background(Self.conflictColor.opacity(0.14), in: RoundedRectangle(cornerRadius: 6))
        } else if let holdReason {
          HStack(spacing: 4) {
            Text(verbatim: "⏸ " + sessionText("clue_hold_conflict", ["reason": holdReason]))
              .font(Theme.font(10.5, .bold))
              .foregroundStyle(Self.conflictColor)
              .lineLimit(1)
            Spacer(minLength: 2)
            if let conflictLine, let client = store.transport.client {
              Button("✕") {
                Task {
                  await model.mutate(
                    [
                      "action": .string("unlink"),
                      "from": .string(conflictLine.from),
                      "to": .string(conflictLine.to),
                      "kind": .string("conflict"),
                    ],
                    toast: sessionText("clue_line_removed"),
                    using: client
                  )
                }
              }
              .buttonStyle(.plain)
              .font(Theme.font(10.5, .bold))
              .foregroundStyle(Self.conflictColor)
              .help(sessionText("clue_remove_line"))
            }
          }
          .padding(.horizontal, 6)
          .padding(.vertical, 3)
          .background(Self.conflictColor.opacity(0.14), in: RoundedRectangle(cornerRadius: 6))
        }

        if let resched, let client = store.transport.client {
          HStack(spacing: 4) {
            Text(verbatim: sessionText("clue_reschedule_badge", ["date": String(resched.current.prefix(10))]))
              .font(Theme.font(10.5, .semibold))
              .foregroundStyle(Self.orderColor)
              .lineLimit(1)
            Spacer(minLength: 2)
            Button("✓") {
              Task {
                await model.mutate(
                  [
                    "action": .string("acknowledge_schedule"),
                    "from": .string(resched.from),
                    "to": .string(card.id),
                    "current": .string(resched.current),
                  ],
                  toast: sessionText("clue_reschedule_confirmed"),
                  using: client
                )
              }
            }
            .buttonStyle(.plain)
            .font(Theme.font(10.5, .bold))
            .foregroundStyle(Self.orderColor)
            .help(sessionText("clue_reschedule_confirm"))
          }
          .padding(.horizontal, 6)
          .padding(.vertical, 3)
          .background(Self.orderColor.opacity(0.16), in: RoundedRectangle(cornerRadius: 6))
        }
      }
    }
  }

  private func cardBadgeLabel(board: TaskCanvas, card: TaskCanvas.Card, hasConflict: Bool) -> String {
    if card.state == .done || card.readiness == .done { return sessionText("rtui_done") }
    if hasConflict { return sessionText("clue_conflict_tag") }
    if card.readiness == .waiting { return sessionText("clue_waiting") }
    if let work = card.work, work.undocumentedValue == nil {
      return sessionText(work == .running ? "desk_stage_working" : "desk_stage_ready")
    }
    if board.needsOwner.contains(card.id) { return sessionText("clue_filter_needs") }
    return sessionText("clue_ready")
  }

  private func handleCardDrop(card: TaskCanvas.Card, at pos: CGPoint, frames: [NativeClueCanvasModel.FrameLayout]) {
    let center = CGPoint(x: pos.x + NativeClueCanvasModel.cardWidth / 2, y: pos.y + NativeClueCanvasModel.cardHeight / 2)
    let ownFrame = frames.first { $0.cardIds.contains(card.id) }
    let targetFrame = frames.first { !$0.cardIds.contains(card.id) && $0.rect.contains(center) }

    model.savePin(pos, for: card.id)
    guard let client = store.transport.client else { return }

    if let targetFrame {
      Task {
        await model.mutate(
          ["action": .string("assign_frame"), "card": .string(card.id), "frameId": .string(targetFrame.id)],
          using: client
        )
      }
    } else if let ownFrame, !ownFrame.rect.contains(center) {
      Task {
        await model.mutate(
          ["action": .string("detach"), "card": .string(card.id), "frameId": .string(ownFrame.id)],
          toast: sessionText("clue_detached_note"),
          using: client
        )
      }
    }
  }

  private var bottomAssistantDock: some View {
    HStack(spacing: 8) {
      Text(sessionText("session_drop"))
        .font(Theme.font(11.5))
        .foregroundStyle(Theme.muted)
      ForEach(readyAssistants.prefix(4), id: \.id) { assistant in
        let isHovered = hoveredAssistantSpec == assistant.id
        HStack(spacing: 5) {
          Image(systemName: "sparkles")
          Text(verbatim: sessionText("desk_detail_send_to") + " " + assistant.title)
        }
        .font(Theme.font(12, .semibold))
        .foregroundStyle(Theme.agent)
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(isHovered ? Theme.agent.opacity(0.18) : Theme.purple, in: Capsule())
        .overlay(Capsule().stroke(Theme.ink.opacity(isHovered ? 0.9 : 0.2), lineWidth: 1.2))
        .background(GeometryReader { proxy in
          Color.clear.preference(key: AssistantFrames.self, value: [assistant.id: proxy.frame(in: .named(Self.space))])
        })
        .dropDestination(for: String.self) { items, _ in
          guard let raw = items.first, let board = model.canvas else { return false }
          if raw.hasPrefix("supamec-clue-frame:") {
            let fid = String(raw.dropFirst("supamec-clue-frame:".count))
            if let f = board.frames.first(where: { $0.id == fid }) {
              model.sheet = .dispatchPlan(cardIds: f.cards, preselectedAssistantId: assistant.id)
              return true
            }
          }
          return false
        } isTargeted: { targeted in
          hoveredAssistantSpec = targeted ? assistant.id : (hoveredAssistantSpec == assistant.id ? nil : hoveredAssistantSpec)
        }
      }
    }
    .padding(.horizontal, 14)
    .padding(.vertical, 8)
    .background(.ultraThinMaterial, in: RoundedRectangle(cornerRadius: 18))
    .overlay(RoundedRectangle(cornerRadius: 18).stroke(Theme.line, lineWidth: 1))
  }
}

/// Where each assistant chip is, so a card dragged onto one can be recognised.
private struct AssistantFrames: PreferenceKey {
  static let defaultValue: [String: CGRect] = [:]
  static func reduce(value: inout [String: CGRect], nextValue: () -> [String: CGRect]) {
    value.merge(nextValue()) { $1 }
  }
}
