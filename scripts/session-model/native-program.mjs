// A command-line AppKit process uses its executable name for standard preferences.
// The system preference daemon can reuse those values across temporary HOME directories.
import { randomUUID } from 'node:crypto'
import { constants, copyFileSync, mkdirSync, symlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'

export function nativeProgram(program, home) {
  const bin = join(home, 'bin')
  mkdirSync(bin)
  const check = join(bin, 'session-check-' + randomUUID())
  copyFileSync(program, check, constants.COPYFILE_FICLONE | constants.COPYFILE_EXCL)
  symlinkSync(join(dirname(program), 'assets'), join(bin, 'assets'))
  return check
}
