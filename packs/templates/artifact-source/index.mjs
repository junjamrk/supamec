// External, read-only Source. Each JSONL row describes one immutable revision of a ticket.
import { readFile } from 'node:fs/promises'

const connectorId = 'ticket-journal'
const stream = 'ref:journal/local/conversation/tickets'
const author = 'ref:journal/local/participant/maintainer'

function create({ journalPath }) {
  if (typeof journalPath !== 'string' || !journalPath) throw Error('Configure journalPath')
  return {
    deliveryMode: 'poll',
    pollIntervalMs: 10_000,
    async me() { return { owner: author, grantVersion: 'journal-v1' } },
    async streams() { return { items: [stream], gaps: [] } },
    async resolve(alias) { return alias === stream ? stream : null },
    async status() { return { link: 'online' } },
    async probe() { return { live: 'poll', history: 'range', actions: {} } },
    async *watch() {},
    async backfill(_stream, from, to) {
      const data = await readFile(journalPath, 'utf8')
      const items = data.split(/\r?\n/u).filter(Boolean).map(line => JSON.parse(line))
        .filter(ticket => Date.parse(ticket.at) >= Date.parse(from) && Date.parse(ticket.at) <= Date.parse(to))
        .map(ticket => ({
          id: 'ref:journal/local/message/' + encodeURIComponent(ticket.revision),
          kind: 'source.observed', stream, author, occurredAt: ticket.at, isSelf: false, authorKind: 'bot',
          content: { blocks: [{ type: 'system', text: JSON.stringify(ticket) }] },
        }))
      return { items, gaps: [] }
    },
    projectPerception(change) {
      const ticket = JSON.parse(change.content.blocks[0].text)
      return {
        kind: 'artifact', artifactKey: 'ticket:' + ticket.key, artifactKind: 'ticket',
        title: ticket.title, state: ticket.state, audienceScope: 'repo:journal', authorId: author,
      }
    },
    async write() { return { state: 'unsupported' } },
    async reconcile() { return { state: 'unsupported' } },
    async revoke() {},
  }
}

export const pack = {
  id: 'ticket-journal', version: '1.0.0', displayName: 'Local ticket journal',
  connectors: [{ id: connectorId, displayName: 'Ticket revisions', kind: 'forge', create }],
}
