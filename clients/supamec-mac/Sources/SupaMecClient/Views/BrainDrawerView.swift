import SwiftUI

extension PersonalDeskConversation {
  func inspectorDrawer(_ content: DeskDrawerContent) -> some View {
    let title: String = {
      switch content {
      case .observation: return "业务查证"
      case .message: return "消息原文"
      case .knowledge: return "知识详情"
      case .ruleEditor: return "新建忽略规则"
      case .rulesManager: return "本机 Core 忽略规则"
      case .ruleDetail: return "规则详情"
      case .externalHint: return "外部系统亲办"
      case .brainEvolution: return "自进化大脑与规则"
      case .driftQuote: return "新拍板原话与口径对照"
      }
    }()

    return ScrollView {
      VStack(alignment: .leading, spacing: 14) {
        HStack {
          Text(title).font(Theme.font(15, .bold))
          Spacer()
          Button {
            if case .ruleDetail = content { drawer = .rulesManager }
            else { drawer = nil }
          } label: {
            Image(systemName: { if case .ruleDetail = content { return "chevron.backward" } else { return "xmark" } }())
              .font(.system(size: 13, weight: .semibold)).frame(width: 30, height: 30)
          }.keyboardShortcut(.cancelAction)
        }
        switch content {
        case .observation(let item, let entry, let ref):
          ObservationInspector(ref: ref, subject: .obligation(item, entry), api: desk.api, english: english) {
            drawer = nil
            await desk.refresh()
          }.id(ref)
        case .message(let item, let ref):
          LedgerMessageInspector(api: desk.api, item: item, ref: ref, english: english, row: sourceRow)
            .id(item.id + "/" + ref)
        case .knowledge(let ref):
          KnowledgeInspector(ref, api: desk.api, english: english).id(ref)
        case .ruleEditor(let itemId):
          IgnoreRuleEditor(api: desk.api, item: itemId, english: english, messageSize: 13.5) { _ in
            drawer = nil
            Task { await desk.refresh() }
          }.id(itemId)
        case .rulesManager:
          if desk.rules.isEmpty {
            Text(L10n.text("暂无已启用过滤规则。可在任意待办事项中点「以后这类少提醒…」创建。", "No active mute rules yet. Click 'Mute similar…' on any task to create one."))
              .font(Theme.font(12.5)).foregroundStyle(Theme.muted)
          } else {
            ForEach(desk.rules) { rule in
              Button {
                drawer = .ruleDetail(id: rule.id)
              } label: {
                HStack {
                  VStack(alignment: .leading, spacing: 3) {
                    Text(verbatim: rule.description).font(Theme.font(13, .semibold)).multilineTextAlignment(.leading)
                    Text(verbatim: (rule.status == "active" ? "生效中" : "已停用") + " · 已忽略 \(rule.effects) 项")
                      .font(Theme.font(11.5)).foregroundStyle(Theme.muted)
                  }
                  Spacer()
                  Image(systemName: "chevron.right").font(.system(size: 10)).foregroundStyle(Theme.muted)
                }
                .padding(11).background(.white, in: RoundedRectangle(cornerRadius: 12))
                .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.line, lineWidth: 1))
              }
            }
          }
        case .ruleDetail(let id):
          RuleDetailView(api: desk.api, id: id, english: english, messageSize: 13.5) {
            Task {
              await desk.refresh()
              if !desk.rules.contains(where: { $0.id == id }) { drawer = .rulesManager }
            }
          }.id(id)
        case .externalHint(let heading, let note):
          Text(verbatim: heading).font(Theme.font(14, .semibold))
          Text(verbatim: note).font(Theme.font(13)).foregroundStyle(Theme.muted)
            .fixedSize(horizontal: false, vertical: true)
        case .brainEvolution:
          // Surface 5: #mec-brain-drawer Evolution Rules Lifecycle
          BrainEvolutionDrawerContent(memory: superAgent.memory, desk: desk)
        case .driftQuote(let drift, let epId):
          // Surface 4: [看新拍板原话]
          VStack(alignment: .leading, spacing: 10) {
            if let topic = drift.topicKey, !topic.isEmpty {
              Badge(text: "议题 · \(topic)", foreground: Theme.agent, background: Theme.purple)
            }
            VStack(alignment: .leading, spacing: 4) {
              Text("旧草稿口径").font(Theme.font(11, .bold)).foregroundStyle(Theme.muted)
              Text(verbatim: drift.oldValue.isEmpty ? "（未标注旧值）" : drift.oldValue)
                .font(Theme.font(12.5)).foregroundStyle(Theme.muted)
                .strikethrough(!drift.oldValue.isEmpty)
            }
            .padding(10).frame(maxWidth: .infinity, alignment: .leading)
            .background(Color(rgb: 0xf7f5f2), in: RoundedRectangle(cornerRadius: 10))

            VStack(alignment: .leading, spacing: 4) {
              Text("最新拍板口径").font(Theme.font(11, .bold)).foregroundStyle(Color(rgb: 0x9a5b13))
              Text(verbatim: drift.newValue)
                .font(Theme.font(13, .semibold)).foregroundStyle(Theme.ink)
                .fixedSize(horizontal: false, vertical: true)
              if let ref = drift.newSourceRef, !ref.isEmpty {
                Text(verbatim: "来源：\(ref)").font(.system(size: 10.5, design: .monospaced)).foregroundStyle(Theme.muted)
              }
              if let decidedAt = drift.decidedAt, !decidedAt.isEmpty {
                Text(verbatim: "拍板时间：\(decidedAt)").font(.system(size: 10.5, design: .monospaced)).foregroundStyle(Theme.muted)
              }
            }
            .padding(11).frame(maxWidth: .infinity, alignment: .leading)
            .background(Color(rgb: 0xfef6e7), in: RoundedRectangle(cornerRadius: 10))
            .overlay(RoundedRectangle(cornerRadius: 10).stroke(Color(rgb: 0xe8c68e), lineWidth: 1))

            Button("一键换新口径") {
              desk.applyDriftReplacement(for: epId)
              drawer = nil
            }
            .font(Theme.font(12, .semibold)).foregroundStyle(.white)
            .frame(maxWidth: .infinity).frame(height: 32)
            .background(Theme.ink, in: Capsule())
          }
        }
      }.padding(18).frame(maxWidth: .infinity, alignment: .leading)
    }.frame(width: 340)
      .background { Color(rgb: 0xfcfaf7).shadow(color: Color(rgb: 0x18181b).opacity(0.08), radius: 16, x: -5) }
      .overlay(alignment: .leading) { Rectangle().fill(Theme.line).frame(width: 1) }
  }
}

struct BrainEvolutionDrawerContent: View {
  @ObservedObject var memory: DualBrainMemoryStore
  @ObservedObject var desk: DeskStore

  private var rules: [EvolutionRule] {
    desk.evolutionRules.isEmpty ? memory.evolutionRules : desk.evolutionRules
  }

  var body: some View {
    VStack(alignment: .leading, spacing: 10) {
      Text("SupaMec 会从你的拍板、改稿与纠偏中沉淀习惯规则，经试用期验证后升格或由你锁定 / 拉黑。")
        .font(Theme.font(12)).foregroundStyle(Theme.muted)
        .fixedSize(horizontal: false, vertical: true)

      if rules.isEmpty {
        Text("暂无自进化规则记录。日常对话或改稿纠偏后，规则会在此显示试用期与采纳率。")
          .font(Theme.font(12)).foregroundStyle(Theme.muted)
          .padding(12).frame(maxWidth: .infinity, alignment: .leading)
          .background(.white, in: RoundedRectangle(cornerRadius: 12))
          .overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.line, lineWidth: 1))
      } else {
        ForEach(rules) { rule in
          EvolutionRuleRowCard(rule: rule) { action in
            Task {
              let ok = await desk.actOnEvolutionRule(id: rule.id, action: action)
              if !ok { _ = await memory.actOnEvolutionRule(rule.id, action: action) }
            }
          }
        }
      }
    }
  }
}
