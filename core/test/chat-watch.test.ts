import assert from 'node:assert/strict'
import { it } from 'node:test'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { decideWatch,type Watch } from '../watch/decide.ts'
import { VirtualClock } from '../clock.ts'
import type { FeedClient } from '../../packs/feishu/connectors/feishu/connector.ts'
import { HttpModel } from '../model/structured.ts'
import { formatRef } from '../domain.ts'
import { messageContextResponse, personalDecisionResponse, personalInboxResponse, personalLedgerResponse } from '../api/schemas.ts'
import type { ChatLine } from '../derive/chat-intake.ts'
import { loopbackClient } from './loopback.ts'
import { fixtureDocument } from './document-fixture.ts'

it('waits for a later quoted or estimated promise and keeps the signed waiting period as its lower bound',()=>{
  const watch:Watch={id:'chat-watch',owner:'alice',project:'发布 A',entity:'request',subject:'deadline',goalRef:'question',
    chatBinding:{scope:'local',version:'1',item:'id'},predicate:{kind:'elapsed',anchor:'start'},requires:{pending:true}}
  for(const [promised,estimated,due] of [[80,false,80],[81,true,81],[30,false,48]] as const) {
    const d=decideWatch(watch,{asOf:45,retryAfterMs:5,policy:{version:'test',privateEnabled:true},
      claims:[{...watch,revisionRef:'rule@1',recordedAt:0,validFrom:0,validTo:null,value:48}],
      observation:{...watch,ref:'reply',sourceMessages:['question','reply'],recordedAt:45,checkedAt:45,observedAt:45,freshUntil:90,
        closed:false,measures:{start:0,pending:true,promiseDue:promised,estimated}}},
      {kind:'change',ref:'reply',at:45})
    assert.equal(d.choice,'wait');assert.equal(d.nextCheckAt,due);assert.deepEqual(d.evidenceRefs,['question','reply'])
    if(estimated)assert.match(d.reason,/估算/u)
  }
})
