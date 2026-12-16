import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import type { ServerResponse } from 'node:http'
import { it } from 'node:test'
import { InboxEvents } from '../notifications/events.ts'

class Receiver extends EventEmitter {
  frames: string[] = []
  status = 0
  destroyed = false
  writableEnded = false
  stalled = false
  writeHead(status: number) { this.status = status; return this }
  write(frame:string) { this.frames.push(frame); return !this.stalled }
  destroy() { this.destroyed = true; this.emit('close') }
  end() { this.writableEnded = true; this.emit('close') }
}

it('isolates accounts and evicts a slow reader without blocking delivery or keeping retired streams open', () => {
  const hub = new InboxEvents()
  const a = new Receiver(), b = new Receiver(), slow = new Receiver()
  const attach = (owner: string, client: Receiver) => hub.subscribe(owner,client as unknown as ServerResponse)
  try {
    attach('alpha',a); attach('beta',b); attach('alpha',slow)
    slow.stalled = true
    hub.changed('alpha'); hub.changed('alpha')
    assert.equal(a.frames.length,3)
    assert.deepEqual(b.frames,['event: ready\ndata: \n\n'])
    assert.equal(slow.frames.length,2)
    assert.equal(slow.destroyed,true)
    a.destroy()
    hub.changed('alpha')
    assert.equal(a.frames.length,3)
  } finally { hub.close() }
  assert.equal(b.writableEnded,true)
  const late = new Receiver()
  attach('beta',late)
  assert.equal(late.status,503)
  assert.deepEqual(late.frames,[])
})
