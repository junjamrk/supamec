import { z } from 'zod'
import { nativeId, position, results, sameTarget, type Destination, type Read, type Result, type Scope } from './protocol.ts'

export const deliverySchema = results.receipt.unwrap().omit({ messageId: true, sender: true, version: true })
export const submissionSchema = z.object({ delivery: deliverySchema, messageId: nativeId, position }).strict()
type Submission = z.infer<typeof submissionSchema>

export async function readerTarget(read: Read, scope: Scope, roomId: string, signal: AbortSignal): Promise<Destination | null> {
  signal.throwIfAborted()
  const { rooms, contacts } = results.directory.parse(await read({ op: 'directory', scope }, signal))
  signal.throwIfAborted()
  const matches = rooms.filter(room => room.roomId === roomId)
  const [room] = matches
  const people = new Map(contacts.map(person => [person.id, person.kind]))
  if (people.size !== contacts.length || people.get(scope.accountId) !== 'human' || matches.length !== 1 || !room) return null
  const members = room.kind === 'group' ? room.memberIds : [room.peerId]
  if (new Set(members).size !== members.length || members.some(id => id === scope.accountId || !people.has(id))) return null
  return room.kind === 'dm' ? room : { kind: 'group', roomId }
}

export async function readMessage(
  read: Read, scope: Scope, target: Destination, at: number, signal: AbortSignal,
) {
  signal.throwIfAborted()
  const { roomId } = target
  const page = results.window.parse(await read({ op: 'window', scope, roomId, first: at, last: at }, signal))
  signal.throwIfAborted()
  const [row] = page.rows
  if (page.roomId !== roomId || page.rows.length !== 1 || !row ||
      row.position !== at || row.kind !== target.kind || row.room !== roomId) return null
  return row
}

export async function readDesktopReceipt(
  read: Read, scope: Scope, target: Destination, submission: Submission, signal: AbortSignal,
): Promise<Result<'receipt'>> {
  const { delivery, messageId, position } = submission
  if (!sameTarget(target, delivery.target)) return null
  const row = await readMessage(read, scope, target, position, signal)
  if (!row || row.id !== messageId || row.sender !== scope.accountId || row.text !== delivery.text ||
      row.replyTo !== delivery.replyTo || row.media?.length) return null
  return results.receipt.parse({
    ...delivery, target, text: row.text, messageId: row.id, sender: row.sender, version: String(row.position),
  })
}
