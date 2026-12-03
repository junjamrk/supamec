export interface DocumentExcerpt { heading:string, text:string, startLine:number, endLine:number }
export type Agreement =
  | {kind:'agreement',value:string,excerpt:DocumentExcerpt}
  | {kind:'absent'|'ambiguous'}
export interface DocumentChoice { label:string, value:string }

/** As in Spy's heading index, source line numbers are one-based and refer to a specific immutable document. */
export function readAgreement(markdown:string,heading:string,field:string,choices?:readonly DocumentChoice[]):Agreement {
  const lines=markdown.split(/\r\n|\n|\r/u)
  let selected=false, sections=0, uncertain=false, removed=false, comment=false, htmlTag='', quoted=false
  let fence:{char:string,length:number} | undefined
  let found:Extract<Agreement,{kind:'agreement'}> | undefined
  const escaped=field.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')
  const assignment=new RegExp('^(?:[-*+]\\s+)?'+escaped+'\\s*(?:[：:]|为)\\s*(.+?)\\s*[。.]?$','u')
  for (const [index,line] of lines.entries()) {
    if (fence) {
      const end=/^ {0,3}(`+|~+)[ \t]*$/.exec(line)?.[1]
      if (end?.[0]===fence.char && end.length>=fence.length) fence=undefined
      continue
    }
    if (comment || line.includes('<!--')) {
      const opening=line.lastIndexOf('<!--'), closing=line.lastIndexOf('-->')
      comment=opening>=closing && (comment || opening>=0)
      if (selected && line.trim() && !/^\s*<!--.*-->\s*$/.test(line)) uncertain=true
      continue
    }
    if (htmlTag) {
      if (line.toLowerCase().includes('</'+htmlTag+'>')) htmlTag=''
      continue
    }
    if (/^ {0,3}</.test(line)) {
      const tag=/^ {0,3}<([a-z][a-z0-9-]*)\b/i.exec(line)?.[1]?.toLowerCase()
      if (tag && !line.toLowerCase().includes('</'+tag+'>') && !line.trimEnd().endsWith('/>')) htmlTag=tag
      if (selected) uncertain=true
      continue
    }
    const block=/^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1]
    if (block) { fence={char:block[0]!,length:block.length}; continue }
    if (/^ {0,3}>/.test(line)) { quoted=true; continue }
    if (!line.trim()) { quoted=false; continue }
    const title=/^( {0,3})(#{1,6})(?:[ \t]+(.*)|$)/.exec(line)
    if (title) {
      selected=!title[1] && (title[3] ?? '').replace(/[ \t]+#+[ \t]*$/,'').trim()===heading
      if (selected) sections++
      quoted=false
      continue
    }
    if (!selected || quoted) continue
    if (/^(?: {4}|\t)/.test(line)) {
      // Indented text following a list item can qualify that same clause.
      if (found && lines[index-1]?.trim()) uncertain=true
      continue
    }
    const match=assignment.exec(line.trimEnd())
    if (!match) { uncertain=true; continue }
    const token=match[1]!.trim()
    if (['取消','已撤销'].includes(token)) {
      if (removed || found) uncertain=true
      removed=true
      continue
    }
    let value:string | undefined
    if (choices) {
      const values=choices.filter(choice=>choice.label===token)
      if (values.length===1) value=values[0]!.value
    } else {
      const hours=/^([1-9]\d{0,9})\s*小时$/u.exec(token)
      if (hours) {
        const duration=BigInt(hours[1]!)*3_600_000n
        if (duration<=BigInt(Number.MAX_SAFE_INTEGER)) value=String(duration)
      }
    }
    if (!value || found || removed || line.length>4096) { uncertain=true; continue }
    found={kind:'agreement',value,excerpt:{heading,text:line,startLine:index+1,endLine:index+1}}
  }
  if (sections>1 || uncertain || fence || comment || htmlTag) return {kind:'ambiguous'}
  return found ?? {kind:'absent'}
}
