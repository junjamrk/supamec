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
export type SavedLine = TaskLine & { origin:'agent'|'owner'|'reply'|'removed'; event:string|null; scheduledAt:string|null }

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

export class TaskLines {
  private db:DatabaseSync
  private owner:string
  constructor(db:DatabaseSync,owner:string) {
    this.db=db
    this.owner=owner
  }

  list() {
    return this.db.prepare(`SELECT predecessor AS "from",successor AS "to",kind,origin,event,scheduled_at AS scheduledAt
      FROM task_lines WHERE owner=? ORDER BY predecessor,successor,kind`).all(this.owner) as SavedLine[]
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
      CROSS JOIN artifacts_index a ON a.owner=? AND a.situation_id=j.value
      CROSS JOIN responsibility_loops r ON r.owner=a.owner AND r.entity=a.artifact_key AND r.phase<>'released'
      WHERE a.sensitivity='normal' AND (a.audience_scope GLOB 'repo:?*' OR a.audience_scope GLOB 'group:?*'
        OR a.audience_scope GLOB 'dm:?*' OR a.audience_scope GLOB 'system:?*')
      AND NOT EXISTS(SELECT 1 FROM task_detachments d WHERE d.owner=a.owner AND d.item=r.id)
      ORDER BY r.id`).all(JSON.stringify(frames), this.owner)
  }

  isDetached(item:string) {
    return Boolean(this.db.prepare('SELECT 1 FROM task_detachments WHERE owner=? AND item=?').get(this.owner,item))
  }

  detached() {
    return new Set(this.db.prepare('SELECT item FROM task_detachments WHERE owner=?').all(this.owner).map(r=>String(r.item)))
  }

  /** 从目标回到源的路径会构成等待环。时间箭头只给出先后提示。 */
  private cycle(line:TaskLine) {
    if(line.from===line.to)return true
    return line.kind==='wait' && Boolean(this.db.prepare(`WITH RECURSIVE follow(node) AS (
        VALUES(?) UNION SELECT l.successor FROM task_lines l JOIN follow ON l.predecessor=follow.node
        WHERE l.owner=? AND l.kind='wait' AND l.origin<>'removed')
      SELECT 1 FROM follow WHERE node=? LIMIT 1`).get(line.to,this.owner,line.from))
  }

  // 在同一次判断、同一个事务内落库。自动来源永远不能修改本人画过或删过的线。
  infer(edge:TaskLine,origin:'agent'|'reply',event:string,at:number) {
    const line=normalized(edge)
    if(this.cycle(line))return
    const schedule=line.kind==='order' ? this.db.prepare(`SELECT c.data->>'$.signal.dueAt' AS due
      FROM chat_signals c JOIN reading_items r ON r.scope=c.scope AND r.version=c.version AND r.event=c.anchor
      WHERE c.item=? AND r.owner=? AND r.rules IS NULL AND c.data->>'$.signal.dueAt' IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM obligation_actions a WHERE a.owner=r.owner AND a.obligation=c.item
        AND a.payload->>'action'='undo_progress' AND a.payload->>'event'=c.anchor)
      ORDER BY c.data->>'$.signal.at' DESC LIMIT 1`).get(line.from,this.owner)?.due : null
    this.db.prepare(`INSERT INTO task_lines(owner,predecessor,successor,kind,origin,event,changed_at,scheduled_at)
      VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(owner,predecessor,successor,kind) DO UPDATE SET
        origin=excluded.origin,event=excluded.event,changed_at=excluded.changed_at,
        scheduled_at=COALESCE(task_lines.scheduled_at,excluded.scheduled_at)
      WHERE task_lines.origin IN ('agent','reply') AND task_lines.changed_at<=excluded.changed_at`)
      .run(this.owner,line.from,line.to,line.kind,origin,event,at,schedule??null)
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
    const remove=this.db.prepare(`UPDATE task_lines SET origin='removed',event=NULL,scheduled_at=NULL,changed_at=?
      WHERE owner=? AND predecessor=? AND successor=? AND kind=?`)
    for(const row of this.list()){
      if(row.origin==='removed')continue
      const other=row.to===item ? row.from : row.kind==='conflict' && row.from===item ? row.to : undefined
      if(other===undefined || cards.has(other))continue
      // 编号本人看不到，错误里也不能出现。
      if(!released(other))throw new CanvasConflict(409,'另一件任务还在账本里，暂时不能清掉这条线')
      remove.run(at,this.owner,row.from,row.to,row.kind)
    }
  }

  edit(input:CanvasAction,version:string,cards:ReadonlySet<string>,at:number,
    options:{schedule?:string;verified?:boolean;released?:(item:string)=>boolean}={}) {
    if(this.replay(input.requestId,input))return
    if(version!==input.baseVersion)throw new CanvasConflict(409,'画布已更新')
    const check=(item:string)=>{if(!cards.has(item))throw new CanvasConflict(404,'未找到卡片')}
    if('card' in input) {
      check(input.card)
      if(input.action==='detach'){
        this.db.prepare('INSERT OR IGNORE INTO task_detachments(owner,item,detached_at) VALUES(?,?,?)').run(this.owner,input.card,at)
      }else if(input.action==='prune'){
        if(options.verified===false)throw new CanvasConflict(409,'来源暂时查不到，先等核实齐了再清理')
        this.prune(input.card,cards,at,options.released ?? (()=>false))
      }
      else this.db.prepare('DELETE FROM task_detachments WHERE owner=? AND item=?').run(this.owner,input.card)
    } else {
      const line=normalized(input)
      // 另一端离开账本后这条线仍然挡着后件，本人必须还能删掉它。
      if(input.action==='link'){check(line.from);check(line.to)}
      else if(!cards.has(line.from) && !cards.has(line.to))check(line.from)
      if(line.from===line.to || input.action==='link' && this.cycle(line))throw new CanvasConflict(409,'任务不能循环等待')
      this.db.prepare(`INSERT INTO task_lines(owner,predecessor,successor,kind,origin,event,changed_at,scheduled_at)
        VALUES(?,?,?,?,?,NULL,?,?) ON CONFLICT(owner,predecessor,successor,kind) DO UPDATE SET
          origin=excluded.origin,event=NULL,changed_at=excluded.changed_at,scheduled_at=excluded.scheduled_at`)
        .run(this.owner,line.from,line.to,line.kind,input.action==='link'?'owner':'removed',at,input.action==='link' && line.kind==='order' ? options.schedule??null : null)
    }
    this.record(input.requestId,input,at)
  }
}
