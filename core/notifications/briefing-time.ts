import { hostTimeZone } from '../clock.ts'
import { z } from 'zod'

const hhmm=/^(?:[01]\d|2[0-3]):[0-5]\d$/
const defaults=['09:30','14:00','19:00']
const zone=z.string().refine(name=>{try{new Intl.DateTimeFormat('en',{timeZone:name});return true}catch{return false}},'Invalid IANA time zone')
export const briefingConfig=z.object({
  times:z.array(z.string().regex(hhmm)).max(24).refine(x=>new Set(x).size===x.length,'Duplicate briefing time').default(defaults),
  timeZone:zone.default(hostTimeZone),watchProjects:z.array(z.string().trim().min(1)).default([]),
}).strict().default({})
export type BriefingSchedule=Pick<z.infer<typeof briefingConfig>,'times'|'timeZone'>

const day=86_400_000,hour=3_600_000
const formatters=new Map<string,Intl.DateTimeFormat>()
export function wallTimeFormatter(zone:string){
  let fmt=formatters.get(zone)
  if(!fmt){
    fmt=new Intl.DateTimeFormat('en-US',{timeZone:zone,calendar:'iso8601',numberingSystem:'latn',hourCycle:'h23',
      year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit'})
    if(formatters.size>=64)formatters.delete(formatters.keys().next().value!)
    formatters.set(zone,fmt)
  }
  return fmt
}
// The returned number encodes local wall fields as UTC solely for arithmetic.
function wall(at:number,fmt:Intl.DateTimeFormat){
  const p=Object.fromEntries(fmt.formatToParts(at).map(x=>[x.type,Number(x.value)]))
  return Date.UTC(p.year!,p.month!-1,p.day!,p.hour!%24,p.minute!,p.second!)
}
export function briefingSlots(now:number,settings:BriefingSchedule){
  const fmt=wallTimeFormatter(settings.timeZone)
  const start=Math.floor(wall(now,fmt)/day)*day
  const offsets=new Set<number>()
  for(let at=start-4*day;at<=start+4*day;at+=6*hour)offsets.add(wall(at,fmt)-at)
  // The greater UTC offset is the first occurrence of a repeated local minute.
  const ordered=[...offsets].sort((a,b)=>b-a)
  let latest=-Infinity,next=Infinity
  for(let shift=-2;shift<=2;shift++)for(const time of settings.times){
    const local=start+shift*day+Number(time.slice(0,2))*hour+Number(time.slice(3))*60_000
    const offset=ordered.length===1 ? ordered[0] : ordered.find(offset=>wall(local-offset,fmt)===local)
    if(offset===undefined)continue
    const first=local-offset
    if(first<=now)latest=Math.max(latest,first)
    else next=Math.min(next,first)
  }
  return {latest,next}
}
