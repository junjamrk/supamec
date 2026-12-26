import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'

const id = z.string().regex(/^[a-f0-9]{64}$/u)
export const lineSchema = z.object({ from:id, to:id, kind:z.enum(['wait','order','conflict']) })
export type TaskLine = z.infer<typeof lineSchema>
const request = { requestId:z.string().uuid(), baseVersion:id }
export const canvasAction = z.union([
  lineSchema.extend({ ...request, action:z.enum(['link','unlink']) }).strict(),
  z.object({ ...request, action:z.enum(['detach','restore','prune']), card:id }).strict(),
])
export type CanvasAction = z.infer<typeof canvasAction>
const coordinate = z.number().finite().min(-100_000).max(100_000)
export const cardPositions = z.record(z.string().min(1).max(160), z.object({ x:coordinate, y:coordinate }).strict())
export const canvasLayout = z.object({ positions:cardPositions, reset:z.boolean().optional() }).strict()
export type SavedLine = TaskLine & { origin:'agent'|'owner'|'reply'|'removed'; event:string|null; scheduledAt:string|null; quote:string|null; changedAt:number }

export function normalized({from,to,kind}: TaskLine): TaskLine {
  return kind==='conflict' && to<from ? {from:to,to:from,kind} : {from,to,kind}
}
export function lineKey(line: TaskLine) {
  const {from,to,kind}=normalized(line)
  return kind+':'+from+':'+to
}

export function fingerprint(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

export class CanvasConflict extends Error {
  readonly status:number
  constructor(status:number, message:string) {
    super(message)
    this.status=status
  }
}

/**
 * 任务之间的线只存在这一处。画布、发送闸门、幕僚的工具和简报读的都是它，事项账本的关系接口也转到这里。
 */
export class TaskLines {
  private db:DatabaseSync
  private owner:string
  constructor(db:DatabaseSync,owner:string) {
    this.db=db
    this.owner=owner
  }

  list() {
    return this.db.prepare(`SELECT predecessor AS "from",successor AS "to",kind,origin,event,
      scheduled_at AS scheduledAt,quote,changed_at AS changedAt FROM task_lines WHERE owner=? ORDER BY predecessor,successor,kind`).all(this.owner) as SavedLine[]
  }

  requires(item:string) {
    return this.db.prepare(`SELECT predecessor FROM task_lines
      WHERE owner=? AND successor=? AND kind='wait' AND origin<>'removed' ORDER BY predecessor`)
      .all(this.owner,item).map(row=>String(row.predecessor))
  }

  // 等待只约束后件。冲突双方都要留给本人处理，除非另一件已经办结。
  barriers(item:string) {
    return this.db.prepare(`SELECT predecessor AS id FROM task_lines
      WHERE owner=? AND successor=? AND kind='wait' AND origin<>'removed'
      UNION SELECT CASE WHEN predecessor=? THEN successor ELSE predecessor END FROM task_lines
      WHERE owner=? AND kind='conflict' AND (predecessor=? OR successor=?) AND origin<>'removed' ORDER BY id`)
      .all(this.owner,item,item,this.owner,item,item).map(row=>String(row.id))
  }

  /** 这几件事所在的线索。归属只看事项账本，本人拖进拖出的结果已经写在那里。 */
  framesOf(items: readonly string[]): string[] {
    return this.db.prepare(`SELECT DISTINCT clue_frame_id AS id FROM matters WHERE owner=? AND clue_frame_id IS NOT NULL
      AND matter_id IN (SELECT value FROM json_each(?)) ORDER BY id`).all(this.owner, JSON.stringify(items)).map(row => String(row.id))
  }

  /** 线索里聊天任务的原话。 */
  frameRoots(frames: readonly string[]) {
    return this.db.prepare(`SELECT DISTINCT c.scope,c.version,c.root AS event FROM matters m JOIN chat_signals c
      ON c.item=m.matter_id AND c.anchor=c.root WHERE m.owner=? AND m.clue_frame_id IN (SELECT value FROM json_each(?))`)
      .all(this.owner, JSON.stringify(frames))
  }

  /** 只按已经归组的编号找候选，不从索引取标题或摘要。 */
  frameIds(episodes: readonly string[]): string[] {
    if (!episodes.length) return []
    return this.db.prepare(`SELECT DISTINCT s.situation_id FROM json_each(?) j
      CROSS JOIN situation_episodes s ON s.episode_id=j.value AND s.owner=? ORDER BY s.situation_id`)
      .all(JSON.stringify(episodes), this.owner).map(row => String(row.situation_id))
  }

  frameRecords(frames: readonly string[]) {
    if (!frames.length) return []
    return this.db.prepare(`SELECT r.id,r.entity,r.read_id,r.revision,r.phase,a.audience_scope FROM json_each(?) j
      CROSS JOIN matters m ON m.owner=? AND m.clue_frame_id=j.value
      CROSS JOIN responsibility_loops r ON r.owner=m.owner AND r.id=m.matter_id AND r.phase<>'released'
      CROSS JOIN artifacts_index a ON a.owner=r.owner AND a.artifact_key=r.entity
      WHERE a.sensitivity='normal' AND (a.audience_scope GLOB 'repo:?*' OR a.audience_scope GLOB 'group:?*'
        OR a.audience_scope GLOB 'dm:?*' OR a.audience_scope GLOB 'system:?*')
      ORDER BY r.id`).all(JSON.stringify(frames), this.owner)
  }

  isDetached(item:string) {
    return this.detached().has(item)
  }

  /** 本人拖出来、现在不在任何线索里的卡片。 */
  detached() {
    return new Set(this.db.prepare(`SELECT item FROM task_detachments WHERE owner=? UNION
      SELECT x.item_id FROM clue_frame_exclusions x LEFT JOIN matters m ON m.owner=x.owner AND m.matter_id=x.item_id
      WHERE x.owner=? AND m.clue_frame_id IS NULL`).all(this.owner,this.owner).map(r=>String(r.item)))
  }

  /** 从目标沿等待线和先后线能回到源，就是环，任何一件都说不出该先办。 */
  private cycle(line:TaskLine) {
    if(line.from===line.to)return true
    return line.kind!=='conflict' && Boolean(this.db.prepare(`WITH RECURSIVE follow(node) AS (
        VALUES(?) UNION SELECT l.successor FROM task_lines l JOIN follow ON l.predecessor=follow.node
        WHERE l.owner=? AND l.kind<>'conflict' AND l.origin<>'removed')
      SELECT 1 FROM follow WHERE node=? LIMIT 1`).get(line.to,this.owner,line.from))
  }

  // 在同一次判断、同一个事务内落库。自动来源永远不能修改本人画过或删过的线。
  infer(edge:TaskLine,origin:'agent'|'reply',event:string,at:number,quote?:string) {
    const line=normalized(edge)
    if(this.cycle(line))return
    const schedule=line.kind==='order' ? this.db.prepare(`SELECT c.data->>'$.signal.dueAt' AS due
      FROM chat_signals c JOIN reading_items r ON r.scope=c.scope AND r.version=c.version AND r.event=c.anchor
      WHERE c.item=? AND r.owner=? AND r.rules IS NULL AND c.data->>'$.signal.dueAt' IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM obligation_actions a WHERE a.owner=r.owner AND a.obligation=c.item
        AND a.payload->>'action'='undo_progress' AND a.payload->>'event'=c.anchor)
      ORDER BY c.data->>'$.signal.at' DESC LIMIT 1`).get(line.from,this.owner)?.due : null
    this.db.prepare(`INSERT INTO task_lines(owner,predecessor,successor,kind,origin,event,changed_at,scheduled_at,quote)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(owner,predecessor,successor,kind) DO UPDATE SET
        origin=excluded.origin,event=excluded.event,changed_at=excluded.changed_at,quote=excluded.quote,
        scheduled_at=COALESCE(task_lines.scheduled_at,excluded.scheduled_at)
      WHERE task_lines.origin IN ('agent','reply') AND task_lines.changed_at<=excluded.changed_at`)
      .run(this.owner,line.from,line.to,line.kind,origin,event,at,schedule??null,quote??null)
  }

  /** 本人画线。会成环时不写，返回 false。 */
  draw(edge:TaskLine,at:number,schedule?:string) {
    const line=normalized(edge)
    if(this.cycle(line))return false
    this.put(line,'owner',at,line.kind==='order'?schedule:undefined)
    return true
  }

  /** 本人删线。留下记号，自动判断不会再画回来。 */
  erase(edge:TaskLine,at:number) {this.put(normalized(edge),'removed',at)}

  private put(line:TaskLine,origin:'owner'|'removed',at:number,schedule?:string) {
    this.db.prepare(`INSERT INTO task_lines(owner,predecessor,successor,kind,origin,event,changed_at,scheduled_at)
      VALUES(?,?,?,?,?,NULL,?,?) ON CONFLICT(owner,predecessor,successor,kind) DO UPDATE SET
        origin=excluded.origin,event=NULL,quote=NULL,changed_at=excluded.changed_at,scheduled_at=excluded.scheduled_at`)
      .run(this.owner,line.from,line.to,line.kind,origin,at,schedule??null)
  }

  /** 本人摆放卡片的位置。只影响画在哪里，不改画布版本，也就不会让别处的编辑过期。 */
  positions(): z.infer<typeof cardPositions> {
    return Object.fromEntries(this.db.prepare('SELECT item_id,x,y FROM canvas_positions WHERE owner=? ORDER BY item_id').all(this.owner)
      .map(row=>[String(row.item_id),{ x:Number(row.x), y:Number(row.y) }]))
  }

  arrange({positions,reset}: z.infer<typeof canvasLayout>) {
    if(reset)this.db.prepare('DELETE FROM canvas_positions WHERE owner=?').run(this.owner)
    const put=this.db.prepare(`INSERT INTO canvas_positions(owner,item_id,x,y) VALUES(?,?,?,?)
      ON CONFLICT(owner,item_id) DO UPDATE SET x=excluded.x,y=excluded.y`)
    for(const [item,{x,y}] of Object.entries(positions))put.run(this.owner,item,x,y)
  }

  replay(requestId:string,request:unknown) {
    const row=this.db.prepare('SELECT fingerprint FROM canvas_actions WHERE owner=? AND request_id=?').get(this.owner,requestId)
    if(!row)return false
    if(row.fingerprint!==fingerprint(request))throw new CanvasConflict(409,'这个请求已用于其他操作')
    return true
  }

  record(requestId:string,request:unknown,at:number) {
    this.db.prepare('INSERT INTO canvas_actions(owner,request_id,fingerprint,recorded_at) VALUES(?,?,?,?)')
      .run(this.owner,requestId,fingerprint(request),at)
  }

  /**
   * 另一端已经离开账本时，本人看不到那个编号，也要能一次删掉挡着这张卡的线。
   * 只动它的前件和它的冲突：它自己当前件的那条线挡的是后件，不归这张卡清。
   * 另一端只是这一次读不到、被忽略或被隐藏时一律拒绝，否则来源一恢复就提前放行。
   */
  private prune(item:string,cards:ReadonlySet<string>,at:number,released:(other:string)=>boolean) {
    for(const row of this.list()){
      if(row.origin==='removed')continue
      const other=row.to===item ? row.from : row.kind==='conflict' && row.from===item ? row.to : undefined
      if(other===undefined || cards.has(other))continue
      // 编号本人看不到，错误里也不能出现。
      if(!released(other))throw new CanvasConflict(409,'还不能确认另一件任务已经不在了，等来源连上核实后再清理')
      this.erase(row,at)
    }
  }

  edit(input:CanvasAction,version:string,cards:ReadonlySet<string>,at:number,
    options:{schedule?:string;released?:(item:string)=>boolean}={}) {
    if(this.replay(input.requestId,input))return
    if(version!==input.baseVersion)throw new CanvasConflict(409,'画布已更新')
    const check=(item:string)=>{if(!cards.has(item))throw new CanvasConflict(404,'未找到卡片')}
    if('card' in input) {
      check(input.card)
      if(input.action==='detach'){
        this.db.prepare('INSERT OR IGNORE INTO task_detachments(owner,item,detached_at) VALUES(?,?,?)').run(this.owner,input.card,at)
      }else if(input.action==='prune')this.prune(input.card,cards,at,options.released ?? (()=>false))
      else for(const [table,column] of [['task_detachments','item'],['clue_frame_exclusions','item_id']])
        this.db.prepare(`DELETE FROM ${table} WHERE owner=? AND ${column}=?`).run(this.owner,input.card)
    } else {
      const line=normalized(input)
      // 另一端离开账本后这条线仍然挡着后件，本人必须还能删掉它。
      if(input.action==='link'){check(line.from);check(line.to)}
      else if(!cards.has(line.from) && !cards.has(line.to))check(line.from)
      if(input.action==='unlink')this.erase(line,at)
      else if(!this.draw(line,at,options.schedule))throw new CanvasConflict(409,'任务不能循环等待')
    }
    this.record(input.requestId,input,at)
  }
}
