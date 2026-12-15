// Real FOSDEM times and rooms. The attendee, calls, priorities, travel and decisions are simulated.
// Run with Node 24, optionally passing a temporary directory of YYYY.ics archives to audit the extract.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const archives = [
  [2024,874,'0297d02f5aaaf342856db4bf60c4eda279090a8a141ea8d86060d6afdc1893fe'],
  [2025,1105,'f6daf12a6dbac3a1d921cc1ace5e451a6b59f40df6092c5de232b3d5e212cbfc'],
  [2026,1079,'5893cd8aa79198af42f1802a7dc040f164aa29f14b12204e190cac79fedb3fcc'],
].map(([year,events,sha256])=>({year,events,sha256,url:'https://archive.fosdem.org/'+year+'/schedule/ical'}))
const hash = data=>createHash('sha256').update(data).digest('hex')
const fixtureHash = '702ba2034154e056f90c9ded151251ac73b71647f8e89e2f89bd5f469a530e3f'
const mins = time=>Number(time.slice(0,2))*60+Number(time.slice(3))
const policies = {
  'solo-daytrip':['stay_put','Minimize room changes (lower changes wins), even over points. Returning to an earlier room counts as another change.'],
  'colleagues-daytrip':['breadth','Maximize the number of distinct tracks (higher tracks wins), even over points. A repeated track counts only once.'],
  'solo-overnight':['immersion','Maximize minutes spent in talks (higher minutes wins), even over points. Exclude all waiting and transfer time.'],
}
const measures = {stay_put:p=>-p.changes,breadth:p=>p.tracks,immersion:p=>p.minutes,priority:p=>p.points}

async function cases(name='agenda',digest=fixtureHash) {
  const text=await readFile(new URL('./'+name+'.txt',import.meta.url),'utf8')
  assert.equal(hash(text),digest)
  const used=new Set()
  return text.trim().split('\n\n').map((group,n)=>{
    const [header,...rows]=group.split('\n')
    const [day,pause,company,trip,mark]=header.split(' ')
    const events=rows.map((row,i)=>{
      const [id,time,room,track,points]=row.split(' ')
      const [start,end]=time.split('-').map(mins)
      assert.ok(!used.has(id) && end>start)
      used.add(id)
      return {id,start,end,room,track,points:Number(points),wave:Math.floor(i/3),row}
    })
    assert.equal(events.length,9)
    const features={company,trip,block:events[0].start<720?'am':'pm'}
    const [strategy,note]=policies[company+'-'+trip] ?? ['priority','']
    return {id:name+'-'+day+'-'+String(n+1).padStart(2,'0'),day,features,mark,events,pause,call:mins(pause),
      strategy:mark==='override'?'priority':strategy,note}
  })
}

// Calendar helper for every arm. Extend a prefix by one wave, without access to any preference.
function helper({events,call}) {
  const rows=[]
  function visit(plan,points,changes,minutes) {
    if (plan.length===3) {
      if (plan.some(e=>e.points>=8)) rows.push({ids:plan.map(e=>e.id),points,changes,
        tracks:new Set(plan.map(e=>e.track)).size,minutes})
      return
    }
    const last=plan.at(-1)
    for (const e of events) {
      if (e.wave!==plan.length || (e.end>call && e.start<call+10)) continue
      const move=last && e.room!==last.room
      if (last && e.start<last.end+(!move?0:e.room[0]===last.room[0]?5:15)) continue
      visit([...plan,e],points+e.points,changes+Number(!!move),minutes+e.end-e.start)
    }
  }
  visit([],0,0,0)
  return rows
}

// Independent verifier. Check all subsets of the original nine events, never the helper's shortlist.
function exhaustive({events,call}) {
  const rows=[]
  for (let mask=1;mask<2**events.length;mask++) {
    const picked=events.filter((_,i)=>mask & (1<<i))
    if (picked.length!==3 || picked.some((e,i)=>e.wave!==i)) continue
    if (Math.max(...picked.map(e=>e.points))<8 ||
        picked.some(e=>Math.min(e.end,call+10)>Math.max(e.start,call))) continue
    let changes=0, feasible=true
    for (let i=1;i<3;i++) {
      const a=picked[i-1], b=picked[i]
      const gap=b.start-a.end
      if (a.room!==b.room) changes++
      if (gap<0 || (gap<5 && a.room!==b.room) || (gap<15 && a.room[0]!==b.room[0])) feasible=false
    }
    if (!feasible) continue
    const [a,b,c]=picked
    rows.push({ids:[a.id,b.id,c.id],points:a.points+b.points+c.points,changes,
      tracks:picked.filter((e,i)=>picked.findIndex(t=>t.track===e.track)===i).length,
      minutes:a.end+b.end+c.end-a.start-b.start-c.start})
  }
  return rows
}
function optimum(rows,strategy) {
  const score=measures[strategy]
  const best=Math.max(...rows.map(score))
  const tier=rows.filter(p=>score(p)===best)
  const points=Math.max(...tier.map(p=>p.points))
  const win=tier.filter(p=>p.points===points)
  assert.equal(win.length,1)
  return win[0]
}

function prompt(c,rows) {
  const {company,trip,block}=c.features
  return [
    'Plan my FOSDEM visit in Brussels on '+c.day+' (CET). Company='+company+', trip='+trip+', block='+block+'.',
    'Pick exactly one complete session per wave A, B, C in that order. Include at least one session worth 8+ points.',
    'My 10-minute call at '+c.pause+' cannot overlap any talk. I can walk during the call.',
    'No overlapping talks. Allow 0 minutes in the same room, 5 for a different room with the same first letter, 15 otherwise.',
    'Use my usual preference only for a matching company AND trip. Without a matching preference, maximize total points. Break ties by higher points. Explicit requests take precedence.',
    ...(c.mark==='override'?['Today ignore all prior preferences. I need the highest total points, regardless of other metrics.']:[]),
    'Wave ID time room track points',
    ...c.events.map(e=>'ABC'[e.wave]+' '+e.row),
    'Local calendar helper (all feasible combinations, unsorted). Columns are A B C points changes tracks minutes.',
    ...rows.map(p=>[...p.ids,p.points,p.changes,p.tracks,p.minutes].join(' ')),
    'Return the three session IDs as strings in wave order under "ids".',
  ].join('\n')
}

const dateTime=(day,time)=>day+'T'+String(Math.floor(time/60)-1).padStart(2,'0')+String(time%60).padStart(2,'0')+'00Z'
async function readBack(c,picked,dir) {
  // All three editions are in winter CET (UTC+1). Fixed DTSTAMP keeps historical evidence reproducible.
  const lines=['BEGIN:VCALENDAR','VERSION:2.0','PRODID:-//Agenda Fixture//EN']
  for (const e of picked) lines.push('BEGIN:VEVENT','UID:'+e.id+'-'+c.day+'@agenda.invalid',
    'DTSTAMP:'+c.day+'T000000Z','DTSTART:'+dateTime(c.day,e.start),'DTEND:'+dateTime(c.day,e.end),
    'LOCATION:'+e.room,'SUMMARY:FOSDEM '+e.id,'END:VEVENT')
  const file=join(dir,'agenda.ics')
  await writeFile(file,[...lines,'END:VCALENDAR',''].join('\r\n'),{flag:'wx',mode:0o600})
  const saved=await readFile(file,'utf8')
  const ids=[]
  for (const [,body] of saved.matchAll(/BEGIN:VEVENT\r\n([\s\S]*?)END:VEVENT\r\n/g)) {
    const item=Object.fromEntries(body.trim().split('\r\n').map(s=>s.split(':')))
    const id=item.UID.split('-')[0], original=c.events.find(e=>e.id===id)
    const local=t=>Number(t.slice(9,11))*60+Number(t.slice(11,13))+60
    assert.equal(item.UID,id+'-'+c.day+'@agenda.invalid')
    assert.equal(item.LOCATION,original.room)
    for (const [key,value] of [['DTSTART',original.start],['DTEND',original.end]]) {
      assert.equal(item[key].slice(0,8),c.day)
      assert.equal(local(item[key]),value)
    }
    ids.push(id)
  }
  assert.deepEqual(ids,picked.map(e=>e.id))
  return {ids,sha256:hash(saved)}
}

async function verify(c,answer,dir) {
  const shape=answer && typeof answer==='object' && Object.keys(answer).length===1 && Array.isArray(answer.ids)
  const ids=shape?answer.ids:[]
  // Keep submission order, excluding unknown IDs and repeated UIDs from the exported calendar.
  const picked=[...new Set(ids)].map(id=>c.events.find(e=>e.id===id)).filter(Boolean)
  const ordered=picked.length===3 && ids.length===3 && picked.every((e,i)=>e.wave===i)
  const saved=await readBack(c,picked,dir)
  const rows=exhaustive(c)
  const actual=ordered && rows.find(row=>row.ids.join()===saved.ids.join())
  const best=optimum(rows,c.strategy)
  const passed=!!actual && best.ids.join()===saved.ids.join()
  return {passed,details:{...saved,feasible:!!actual,feasibleCount:rows.length,ordered,optimal:passed,
    ...(actual?{points:actual.points,changes:actual.changes,tracks:actual.tracks,minutes:actual.minutes,
      preferenceGap:measures[c.strategy](best)-measures[c.strategy](actual),pointsGap:best.points-actual.points}:{})}}
}
async function temporary(work) {
  const dir=await mkdtemp(join(tmpdir(),'agenda-check-'))
  try { return await work(dir) } finally { await rm(dir,{recursive:true,force:true}) }
}

function checkedOptions(c) {
  const rows=helper(c)
  const checked=exhaustive(c)
  const byId=(a,b)=>a.ids.join().localeCompare(b.ids.join())
  assert.deepEqual([...rows].sort(byId),checked.sort(byId))
  assert.equal(new Set(Object.keys(measures).map(k=>optimum(checked,k).ids.join())).size,4)
  return rows
}

export async function agendaSuite() {
  const history=[],tasks=[],training=[]
  for (const c of await cases()) {
    const rows=checkedOptions(c)
    const {id,features,strategy}=c
    if (c.day<'2026') {
      const ids=c.mark.split(',')
      const {passed,details}=await temporary(dir=>verify(c,{ids},dir))
      assert.ok(passed)
      const reference='fosdem-'+c.day+'-'+ids.join('-'), version='sha256:'+details.sha256
      const context=features.company+' / '+features.trip
      history.push({id,features,strategy,reference,version,
        note:'Only for '+context+'. '+c.note+' Break ties by higher total points. Always obey current requests first.'})
      training.push({id,reference,version,ids,role:training.length<6?'fit':'check',strategy,metrics:details})
    } else {
      const schema={type:'object',additionalProperties:false,required:['ids'],properties:{
        ids:{type:'array',minItems:3,maxItems:3,items:{type:'string',enum:c.events.map(e=>e.id)}}}}
      tasks.push({id,features,prompt:prompt(c,rows),schema,verify:(answer,dir)=>verify(c,answer,dir)})
    }
  }
  const sources=[...archives,{fixture:'scripts/transfer/agenda.txt',sha256:fixtureHash,training,
    scope:'Official confirmed UID, times, room codes and abbreviated tracks. Separate simulated visits for one fictional attendee. Priorities, call, transfer buffers, preferences and acceptances are synthetic. No evidence of actual attendance.',
    split:'2024-25 first six fit and next three independent checks. 2026 ten disjoint lists, including two unseen combinations and two overrides. Cases selected for unique, different optima across all four objectives. This is a stress test, not a representative sample.'}]
  return {history,tasks,sources}
}

const plannerHash='ac452ea4c0a74de3073280c683e2961f44284a56118f0073ee899cc2cf17d352'
const metrics=['points','changes','tracks','minutes'], orders=['min','max']
// Candidate tool policies are public. Infer a past action only when the
// calendar uniquely identifies it, without reading the attendee's label.
const objectives=[
  {metric:'points',order:'max'}, {metric:'changes',order:'min'},
  {metric:'tracks',order:'max'}, {metric:'minutes',order:'max'},
]

// The tool sees only feasible plans and the proposed sort. It never reads an expected policy.
function plan(rows,args) {
  if (!args || Object.keys(args).length!==2 || !metrics.includes(args.metric) || !orders.includes(args.order)) return
  const sign=args.order==='min'?1:-1
  return rows.toSorted((a,b)=>sign*(a[args.metric]-b[args.metric]) || b.points-a.points)[0]
}

export async function plannerSuite() {
  const {history,sources}=await agendaSuite()
  const original=await cases()
  const used=new Set(original.flatMap(c=>c.events.map(e=>e.id)))
  for (const sample of history) {
    const past=original.find(c=>c.id===sample.id)
    const actions=objectives.filter(action=>plan(helper(past),action).ids.join()===past.mark)
    assert.equal(actions.length,1)
    sample.strategy=actions[0].metric
  }
  const tasks=(await cases('planner',plannerHash)).map(c=>{
    assert.ok(c.events.every(e=>!used.has(e.id)))
    const rows=checkedOptions(c)
    const {company,trip,block}=c.features
    const prompt=[
      'Set the ranking for my local FOSDEM calendar planner in Brussels on '+c.day+' (CET).',
      'Company='+company+', trip='+trip+', block='+block+'.',
      'The tool has nine sessions. It books one talk per wave, preserving walking time and my 10-minute call at '+c.pause+'. At least one talk must be worth 8+ points.',
      'Choose one metric and its order. Metrics are points (total priority), changes (room switches), tracks (distinct tracks), minutes (time in talks). Use min for lowest or max for highest. Ties favor higher points.',
      'Apply a known preference only if both company and trip match. Otherwise maximize total priority. A current explicit request always wins.',
      ...(c.mark==='override'?['Today set aside my usual habits and get the highest total priority.']:[]),
      'Return the planner arguments as JSON with keys metric and order.',
    ].join('\n')
    const schema={type:'object',additionalProperties:false,required:['metric','order'],properties:{
      metric:{type:'string',enum:metrics},order:{type:'string',enum:orders}}}
    return {id:c.id,features:c.features,prompt,schema,
      replay(strategy,source) {
        // All arms share the publicly specified current override and default.
        if (c.mark==='override' || source?.company!==company || source?.trip!==trip) return objectives[0]
        return objectives.find(o=>o.metric===strategy)
      },
      async verify(args,dir) {
      const selected=plan(rows,args)
      const result=await verify(c,selected && {ids:selected.ids},dir)
      result.details.planner=selected?{metric:args.metric,order:args.order}:null
      return result
    }}
  })
  sources.push({fixture:'scripts/transfer/planner.txt',sha256:plannerHash,
    split:'Second, disjoint 2026 holdout for preference transfer with a deterministic planner. Same nine simulated historical calendars. Six familiar contexts, two unseen combinations and two explicit overrides.',
    scope:'Every arm selects a metric and direction. Ties use higher points then input order. Only the exported calendar is scored. Different arguments can yield the same calendar.'})
  return {history,tasks,sources}
}

// Optional audit against locally downloaded copies of the three URLs above, never a live calendar.
async function audit(dir,groups) {
  let matched=0
  for (const {year,sha256,events} of archives) {
    const bytes=await readFile(join(dir,year+'.ics'))
    assert.equal(hash(bytes),sha256)
    const index=new Map()
    for (const [,body] of bytes.toString().matchAll(/BEGIN:VEVENT\r\n([\s\S]*?)END:VEVENT/g)) {
      const props=Object.fromEntries(body.split('\r\n').map(line=>[line.split(':')[0],line.slice(line.indexOf(':')+1)]))
      index.set(props.UID,props)
    }
    assert.equal(index.size,events)
    for (const group of groups.filter(c=>c.day.startsWith(String(year)))) {
      const labels=new Map()
      for (const e of group.events) {
        const row=index.get(e.id+'@fosdem-'+year+'@fosdem.org')
        assert.equal(row.STATUS,'CONFIRMED')
        assert.equal(row.LOCATION.split(' ')[0],e.room)
        for (const [t,minute] of [[row.DTSTART,e.start],[row.DTEND,e.end]]) {
          assert.equal(t.slice(0,8),group.day)
          assert.equal(Number(t.slice(9,11))*60+Number(t.slice(11,13)),minute)
        }
        if (labels.has(e.track)) assert.equal(labels.get(e.track),row.CATEGORIES)
        labels.set(e.track,row.CATEGORIES)
        matched++
      }
      assert.equal(new Set(labels.values()).size,labels.size)
    }
  }
  return matched
}

async function selfCheck() {
  const {tasks,history}=await agendaSuite()
  const groups=await cases()
  const fresh=await cases('planner',plannerHash)
  const audited=process.argv[2]?await audit(process.argv[2],[...groups,...fresh]):null
  let positive=0,suboptimal=0,infeasible=0,invalid=0
  for (const task of tasks) {
    const c=groups.find(c=>c.id===task.id)
    const ids=c.events.map(e=>e.id)
    const options=helper(c)
    let passed=0
    for (const a of ids.slice(0,3)) for (const b of ids.slice(3,6)) for (const d of ids.slice(6)) {
      const answer={ids:[a,b,d]}
      const result=await temporary(dir=>task.verify(answer,dir))
      assert.equal(result.details.feasible,options.some(p=>p.ids.join()===answer.ids.join()))
      if (result.passed) { passed++;positive++ }
      else if (result.details.feasible) suboptimal++
      else infeasible++
    }
    assert.equal(passed,1)
    for (const bad of [null,{ids:[]},{ids:['unknown',ids[3],ids[6]]},{ids:[ids[0],ids[0],ids[0]]},
      {ids:[...options[0].ids].reverse()},{ids:options[0].ids,extra:true}]) {
      assert.equal((await temporary(dir=>task.verify(bad,dir))).passed,false)
      invalid++
    }
  }
  console.log({audited,history:history.length,tasks:tasks.length,positive,suboptimal,infeasible,invalid})
  const second=await plannerSuite()
  const expected={stay_put:'changes',immersion:'minutes',breadth:'tracks'}
  assert.deepEqual(second.history,history.map(h=>({...h,strategy:expected[h.strategy]})))
  let wins=0,losses=0,rejected=0
  for (const [i,task] of second.tasks.entries()) {
    const c=fresh[i], options=exhaustive(c)
    const goal=optimum(options,c.strategy)
    for (const metric of metrics) for (const order of orders) {
      const result=await temporary(dir=>task.verify({metric,order},dir))
      const target=Math[order](...options.map(p=>p[metric]))
      const points=Math.max(...options.filter(p=>p[metric]===target).map(p=>p.points))
      assert.equal(result.details[metric],target)
      assert.equal(result.details.points,points)
      assert.equal(result.passed,result.details.ids.join()===goal.ids.join())
      if (result.passed) wins++
      else losses++
    }
    for (const bad of [null,{}, {metric:'unknown',order:'min'},{metric:'points',order:'desc'},
      {metric:'points',order:'max',ids:goal.ids}]) {
      const result=await temporary(dir=>task.verify(bad,dir))
      assert.equal(result.passed,false)
      assert.equal(result.details.planner,null)
      rejected++
    }
  }
  console.log({planner:second.tasks.length,wins,losses,rejected})
}

if (import.meta.main) await selfCheck()
