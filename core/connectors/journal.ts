import { constants } from 'node:fs'
import { open } from 'node:fs/promises'

const maxBytes = 16 * 1024 * 1024

// Capture one bounded prefix from the open descriptor. Never follow a journal symlink.
export async function readJournalSnapshot(path: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || stat.size > maxBytes) throw new Error('Expected bounded journal')
    const data = Buffer.alloc(stat.size)
    let offset = 0
    while (offset < data.length) {
      const {bytesRead} = await file.read(data,offset,data.length-offset,offset)
      if (!bytesRead) throw new Error('Incomplete journal')
      offset += bytesRead
    }
    return new TextDecoder('utf-8',{fatal:true}).decode(data).split(/\r?\n/u)
  } finally { await file.close() }
}
