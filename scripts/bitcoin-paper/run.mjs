import {mkdtempSync,readFileSync,writeFileSync} from 'node:fs'
import {join,resolve} from 'node:path'
import {tmpdir} from 'node:os'
import {parseArgs} from 'node:util'
import {synthetic} from '../../apps/bitcoin-paper/tape.mjs'
import {readReference} from '../../apps/bitcoin-paper/reference.mjs'
import {simulate,verifyLedger} from '../../apps/bitcoin-paper/simulation.ts'

const {values} = parseArgs({options:{continuous:{type:'boolean'},output:{type:'string'},market:{type:'string'},reference:{type:'string'}}})
const dir = mkdtempSync(join(resolve(values.output ?? tmpdir()),'bitcoin-paper-'))
console.log('Paper experiment',dir)
process.env.HOME=dir
const {review} = await import('./review.mjs')
const save = (name,body)=>writeFileSync(join(dir,name),JSON.stringify(body)+'\n',{mode:0o600})
const tape = values.market ? JSON.parse(readFileSync(values.market,'utf8')) : synthetic()
const data = values.market ? 'replay' : 'synthetic'
if (!Array.isArray(tape) || tape.length!==336) throw new Error('Expected a seven-day market tape of 336 complete half hours')
save('market.json',tape)
for (const arm of ['T0','T1']) {
  const ledger=simulate(tape,arm)
  save(arm+'.json',ledger)
  console.log(arm,verifyLedger(ledger))
}
const summary = {data, ...await review(dir,values.continuous),...(values.reference ? {reference:readReference(values.reference)} : {})}
save('report.json',summary)
const ledger = arm => JSON.parse(readFileSync(join(dir,arm+'.json'),'utf8'))
const embedded = JSON.stringify({T0:ledger('T0'), T1:ledger('T1'), summary}).replaceAll('<','\\u003c')
const template = readFileSync(new URL('../../apps/bitcoin-paper/report.html',import.meta.url),'utf8')
writeFileSync(join(dir,'index.html'),template.replace('__DATA__',()=>embedded),{mode:0o600})
console.log('Reviewed',summary.core.execution,'Freshness',summary.learning)
console.log('Local report',join(dir,'index.html'))
