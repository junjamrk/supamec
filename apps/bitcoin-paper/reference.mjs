import {DatabaseSync} from 'node:sqlite'
import {resolve} from 'node:path'
import {copyFileSync,existsSync,mkdtempSync,rmSync,statSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {interval} from './simulation.ts'

// The historical observer and its v4 successor use different strategies and capital pools.
// Read a quiescent snapshot in an isolated directory so SQLite never writes a sidecar at the source.
export function readReference(path) {
  const dir = mkdtempSync(resolve(tmpdir(),'paper-snapshot-'))
  const file = resolve(dir,'snapshot.sqlite')
  let db
  try {
    const info = statSync(path)
    if (!info.isFile() || existsSync(path+'-wal') || existsSync(path+'-journal')) throw new Error('Supply a closed SQLite snapshot')
    copyFileSync(path,file)
    const after = statSync(path)
    if (after.size!==info.size || after.mtimeMs!==info.mtimeMs || existsSync(path+'-wal') || existsSync(path+'-journal')) {
      throw new Error('Source changed, supply a stable snapshot')
    }
    db = new DatabaseSync(file,{readOnly:true})
    const campaigns = []
    for (const prefix of ['paper','paper_v4']) {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(prefix+'_campaign')) continue
      const campaign = db.prepare('SELECT campaign_id,started_at_utc,target_end_utc,initial_capital_usdt FROM '+prefix+'_campaign LIMIT 1').get()
      if (!campaign) continue
      const source = db.prepare('SELECT tick_no,timestamp_utc,total_equity_usdt,btc_price FROM '+prefix+'_ticks_30m WHERE campaign_id=? ORDER BY timestamp_utc').all(campaign.campaign_id)
      const rows = source.map(row=>({tick:row.tick_no, at:row.timestamp_utc, equity:row.total_equity_usdt, mark:row.btc_price}))
      const start=Date.parse(campaign.started_at_utc), end=Date.parse(campaign.target_end_utc)
      const expected=Math.ceil((end-start)/interval)
      const covered=new Set(rows.map(row=>Math.floor((Date.parse(row.at)-start)/interval)).filter(n=>n>=0 && n<expected)).size
      const trades = db.prepare('SELECT direction,status,filled_at_utc,closed_at_utc,entry_price FROM '+prefix+
        "_positions WHERE campaign_id=? AND symbol='BTCUSDT' AND length(filled_at_utc)>0 ORDER BY filled_at_utc").all(campaign.campaign_id)
      campaigns.push({version:prefix,initial:campaign.initial_capital_usdt,rows,trades,expected,covered,
        afterWindow:rows.filter(r=>Date.parse(r.at)>=end).length})
    }
    if (!campaigns.length) throw new Error('No supported historical paper campaign')
    return campaigns
  } finally {db?.close();rmSync(dir,{recursive:true,force:true})}
}
