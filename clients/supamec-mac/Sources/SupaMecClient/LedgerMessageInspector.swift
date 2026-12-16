import SwiftUI
import SupaMecAPI

struct LedgerMessageInspector: View {
  let api:CoreClient
  let item:LedgerItem
  let ref:String
  let english:Bool
  let row:((SourceMessage,CGFloat)->AnyView)?
  @State private var source:SourceWindow?
  @State private var failed=false
  var body:some View {
    VStack(alignment:.leading,spacing:12){
      if let source, let message=source.items.first {
        Text(verbatim:source.title).font(Theme.font(14,.semibold))
        if let row { row(message,210) }
        else { Text(verbatim:message.name).font(Theme.font(12)); Text(verbatim:message.text).font(Theme.font(14)).textSelection(.enabled) }
      } else if failed {
        Text(english ? "Message currently unavailable" : "消息原文当前不可用").font(Theme.font(13)).foregroundStyle(Theme.muted)
      } else { ProgressView().controlSize(.small) }
    }.task(id:ref) {
      while !Task.isCancelled {
        do {
          let result:SourceWindow=try await api.request(["api","obligations",item.id,"message"],query:[URLQueryItem(name:"event",value:ref)])
          guard !Task.isCancelled else {return}
          guard result.owner==item.owner, result.related.obligations==[item.id],result.event==ref,result.focus==ref,
                result.items.count==1,result.items.first?.id==ref,result.items.first?.stream==result.stream,
                result.before==nil,result.after==nil else {throw CoreError.badResponse}
          source=result;failed=false
        } catch {
          guard !Task.isCancelled else {return}
          source=nil;failed=true
        }
        do {try await Task.sleep(nanoseconds:30_000_000_000)} catch{return}
      }
    }
  }
}
