import SwiftUI
import SupaMecAPI

struct BriefingReason: View {
  let decision: CoreDecision
  let api: CoreClient
  let english: Bool
  let close: () -> Void
  @State private var knowledge: KnowledgeReference?
  @State private var observation: String?
  private func t(_ zh:String,_ en:String)->String { english ? en : zh }
  private func back() {
    if knowledge != nil { knowledge=nil }
    else if observation != nil { observation=nil }
    else { close() }
  }
  var body: some View {
    ScrollView {
      VStack(alignment:.leading,spacing:14) {
        HStack {
          Text(knowledge != nil ? t("知识详情","Knowledge") : observation != nil ? t("业务查证","Business evidence") : t("判断依据","Reasoning")).font(Theme.font(15,.bold))
          Spacer()
          Button(action:back) {
            Image(systemName:knowledge == nil && observation == nil ? "xmark" : "chevron.backward")
              .font(.system(size:13,weight:.semibold)).frame(width:32,height:32)
          }.accessibilityLabel(t("返回","Back")).keyboardShortcut(.cancelAction)
        }
        if let knowledge { KnowledgeInspector(knowledge,api:api,english:english).id(knowledge) }
        else if let observation {
          ObservationInspector(ref:observation,subject:.decision(decision),api:api,english:english) { close() }.id(observation)
        } else {
          Text(verbatim:decision.project).font(Theme.font(17,.semibold))
          let at = Date(timeIntervalSince1970:Double(decision.asOf) / 1000)
          Text(verbatim:t("判断时间","Decision time") + " · " + at.formatted(date:.abbreviated,time:.shortened))
            .font(Theme.font(13)).foregroundStyle(Theme.muted)
          Text(verbatim:decision.reason).font(Theme.font(14)).textSelection(.enabled)
          if let ref=decision.observationRef {
            Button(t("查看当时查证","View recorded evidence")) { observation=ref }.foregroundStyle(Theme.agent)
          }
          ForEach(decision.knowledgeRefs,id:\.self) { ref in
            if let key=KnowledgeReference(ref) {
              Button { knowledge=key } label: { Text(verbatim:ref) }.foregroundStyle(Theme.agent)
            }
          }
        }
      }.padding(18).frame(maxWidth:.infinity,alignment:.leading)
    }.modifier(ReaderInspectorStyle())
  }
}
