// Owner side only. Print one stable signal, never a source file or credential.
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const [, , inputDir, file] = process.argv
if (!file) throw Error('Usage: node examples/local-app/owner-input.mjs LOCAL_INPUT_DIR TRUSTED_FILE.json')
const bytes = readFileSync(file)
const { subject, category } = JSON.parse(bytes.toString('utf8'))
if (bytes.length>65536 || typeof subject!=='string' || !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(subject) ||
    typeof category!=='string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,62}$/.test(category)) throw Error('Invalid local input')
const path = join(inputDir,subject+'.json')
try { writeFileSync(path,bytes,{flag:'wx',mode:0o600}) }
catch (err) { if (err.code!=='EEXIST') throw err }
const fd = openSync(path,constants.O_NOFOLLOW|constants.O_RDONLY|constants.O_NONBLOCK)
try {
  const info = fstatSync(fd)
  if (!info.isFile() || info.size!==bytes.length || !readFileSync(fd).equals(bytes)) {
    throw Error('Local input differs. Review and update it explicitly before submitting a revision.')
  }
  const revision = createHash('sha256').update(bytes).digest('hex')
  console.log(JSON.stringify({subject,revision,observedAt:info.mtime.toISOString(),title:subject,fields:{category}}))
} finally { closeSync(fd) }
