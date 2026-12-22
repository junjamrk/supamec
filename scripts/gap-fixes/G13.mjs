import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual, parseArgs } from 'node:util'
import { plainText } from '../../core/domain.ts'
import { hasAiAvatarMarker } from '../../core/proactivity/anti-pingpong.ts'
import { formatAttentionDay } from '../../core/proactivity/attention-math.ts'
import { unansweredSpan } from '../../core/sessions/reply-context.ts'
import { MessageArchive } from '../../core/storage/message-context.ts'
import { resolveMecPaths } from '../../core/storage/paths.ts'

const labels = { quote:'引用', card:'卡片', image:'图片', edit:'编辑', backlog:'积压', missing:'缺上级', forwarded:'转发', file:'文件', system:'系统提示', empty:'缺内容' }

function reasons(row, {span, parents, missingParent, edit, backlog}) {
  const causes = new Set()
  if (backlog) causes.add('backlog')
  if (missingParent) causes.add('missing')
  const trigger = span.find(item => item.message.id === row.id)?.change
  if (edit || !isDeepStrictEqual(row.content,trigger?.content)) causes.add('edit')
  for (const change of [row,...span.map(item=>item.change),...parents]) {
    if (change.forwardedFrom) causes.add('forwarded')
    if (!change.content?.blocks.length) causes.add('empty')
    for (const block of change.content?.blocks ?? []) if (block.type !== 'text') causes.add(block.type)
  }
  return causes
}

// 两张视图仅在本次连接的内存中。让正式的未答区间查询看不到后到的上级、编辑和回复。
function snapshots(db) {
  let position = 0
  db.function('g13_position', () => position)
  db.exec(`PRAGMA temp_store=MEMORY;
    CREATE TEMP VIEW events AS SELECT rowid AS rowid, id, stream, kind, occurred_at, data
      FROM main.events WHERE rowid<=g13_position();
    CREATE TEMP VIEW message_withdrawals AS SELECT w.* FROM main.message_withdrawals w
      WHERE NOT EXISTS(SELECT 1 FROM main.events x WHERE x.stream=w.stream AND x.kind IN ('message.edited','message.recalled')
        AND x.data->>'target'=w.target AND x.rowid>g13_position())
      OR EXISTS(SELECT 1 FROM events x WHERE x.stream=w.stream AND x.kind IN ('message.edited','message.recalled')
        AND x.data->>'target'=w.target);
    PRAGMA query_only=ON; BEGIN`)
  const store = { rawDb:db, archive:new MessageArchive(db), privateArchive:()=>true }
  const rooms = db.prepare(`SELECT DISTINCT a.canonical AS stream FROM reading_items w JOIN stream_alias a ON a.alias=w.stream
    WHERE w.owner=? AND w.source=? AND w.member=? AND w.session=?`)
  return item => {
    const { owner, source, member, session, event } = item
    position = item.position
    const row = store.archive.current(event, { connector:source, sessionOwner:member })
    if (!row || row.isSelf || row.authorKind!=='human' || !row.content) return
    const text = plainText(row.content).trim()
    if (!text || hasAiAvatarMarker(text)) return
    if (item.kind==='group' && !row.content.blocks.some(b=>b.type==='text' && b.spans.some(s=>s.type==='mention' && s.ref===member))) return
    const streams = session ? rooms.all(owner,source,member,session).map(room=>room.stream) : [item.stream]
    const seed = { kind:item.kind==='dm'?'person':'group', key:[owner,source,member], source:{id:source}, streams }
    const context = unansweredSpan(store,seed)
    if (context.last?.id !== event || context.last.isSelf) return
    return reasons(row,context)
  }
}

function measure(db, day, timeZone, owner) {
  const atReceipt = snapshots(db)
  const midnight = Date.parse(day+'T00:00:00Z')
  const items = db.prepare(`WITH receipts AS (
      SELECT owner,event,source,member,session,received FROM reading_items
      WHERE lane='live' AND direct=1 AND rules IS NULL AND received BETWEEN $low AND $high
      UNION ALL
      SELECT j.scope->>1,e.id,j.scope->>2,j.scope->>3,NULL,round(unixepoch(e.recorded_at,'subsec')*1000)
      FROM perception_judgments j JOIN main.events e ON e.id=j.event_id
      WHERE json_valid(j.scope) AND j.scope->>0='session'
        AND e.recorded_at BETWEEN $from AND $to
        AND NOT EXISTS (SELECT 1 FROM reading_items w WHERE w.owner=j.scope->>1 AND w.member=j.scope->>3
          AND w.source=j.scope->>2 AND w.event=e.id)
        AND NOT EXISTS (SELECT 1 FROM main.message_withdrawals m WHERE m.target=e.id AND m.stream=e.stream)
    )
    SELECT w.*,e.rowid AS position,a.canonical AS stream,c.data->>'kind' AS kind FROM receipts w
    JOIN main.events e ON e.id=w.event JOIN stream_alias a ON a.alias=e.stream JOIN conversations c ON c.ref=a.canonical
    WHERE e.kind='message.created' AND ($owner IS NULL OR w.owner=$owner)
    ORDER BY w.received,e.rowid`).all({
      low:midnight-86400000, high:midnight+172800000, owner:owner??null,
      from:new Date(midnight-86400000).toISOString(), to:new Date(midnight+172800000).toISOString(),
    })
    .filter(item=>formatAttentionDay(item.received,timeZone)===day)
  if (!owner && new Set(items.map(item=>item.owner)).size>1) throw Error('当天有多位本人，请加 --owner 指定。')
  const seen = new Set()
  const counts = Object.fromEntries(Object.keys(labels).map(label=>[label,0]))
  let eligible=0, flagged=0
  for (const item of items) {
    const id = JSON.stringify([item.source,item.member,item.event])
    if (seen.has(id)) continue
    seen.add(id)
    const hits = atReceipt(item)
    if (!hits) continue
    eligible++
    if (hits.size) flagged++
    for (const key of hits) counts[key]++
  }
  return {counts,eligible,flagged,candidates:seen.size}
}

function render(type, day, zone, {counts,eligible,flagged,candidates}) {
  const ratio = n=>eligible ? (100*n/eligible).toFixed(2)+'%' : '无样本'
  return [
    '# 不可信输入复盘 · '+type+' · '+day+' · '+zone, '',
    '**有资格 '+eligible+' 条，触发 '+flagged+' 条，比例 '+ratio(flagged)+'。**', '',
    '以入库时可见的消息为准，估算单独应用这条规则时会从自动档降到请求批准的比例。实际降级次数无法从只读首跑判定。四级阅读草稿本身也要求批准。', '',
    '| 原因 | 来信数 | 占有资格来信 |','|---|---:|---:|',
    ...Object.entries(labels).map(([key,label])=>'| '+label+' | '+counts[key]+' | '+ratio(counts[key])+' |'), '',
    '按接收日取实时阅读中规则未排除的私聊和点名来信。缺阅读记录时只补有会话卡片判断回执的来信。按来源、账号和消息去重后有 '+candidates+' 条。其中 '+(candidates-eligible)+' 条非人类来信、无可读文字、回声、已非会话最新或缺可见回执，未入分母。资格指来信本身，不以模型愿意回复或账号获准发送为条件。', '',
    '检查触发消息、未答区间和同账号同会话的上级。每条来信在总数及每种原因里各算一次，多因会重叠。顶层非文本块按类型计。超过 20 条算积压。编辑包括原文找不到或触发内容不同，普通文本编辑本身不算。', '',
    '本地入库先后不能复原模型等候期间的并发变化。使用现存回执和会话归属。没有上述两种回执的来信无法确认为实时入站，未计入。撤回、断开来源、重新授权或事后合并会话都可能使样本与当时不同。', '',
  ].join('\n')
}

export function report({day,zone,owner,state,sample}) {
  if (!/^\d{4}-\d\d-\d\d$/.test(day) || new Date(day).toISOString().slice(0,10)!==day) throw Error('日期应为 YYYY-MM-DD')
  const timeZone = new Intl.DateTimeFormat('en',{timeZone:zone}).resolvedOptions().timeZone
  const db = new DatabaseSync(resolveMecPaths({stateDir:state}).dbPath,{readOnly:true,timeout:3000})
  const type = sample?'回环':'本人'
  let text
  try { text=render(type,day,timeZone,measure(db,day,timeZone,owner)) }
  finally { db.close() }
  const fingerprint=createHash('sha256').update(text).digest('hex').slice(0,20)
  const root=resolve(import.meta.dirname,'../../.audit/gap-fixes/G13',type,day,fingerprint)
  mkdirSync(root,{recursive:true,mode:0o700})
  const path=join(root,'报告.md')
  try { writeFileSync(path,text,{flag:'wx',mode:0o600}) }
  catch (error) {
    if(error.code!=='EEXIST' || readFileSync(path,'utf8')!==text) throw error
  }
  return path
}

if (import.meta.main) {
  const {values}=parseArgs({options:{
    day:{type:'string'}, zone:{type:'string'}, state:{type:'string'}, owner:{type:'string'},
    sample:{type:'boolean'}, help:{type:'boolean'},
  }})
  if(!values.day || values.help) console.log('在 G2 的只读工作日结束后运行 node scripts/gap-fixes/G13.mjs --day YYYY-MM-DD，--zone、--state、--owner 与 G2 相同。')
  else console.log(report(values))
}
