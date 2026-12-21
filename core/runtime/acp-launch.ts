import { basename, sep } from 'node:path'
import { z } from 'zod'

const packageRunner = /^(?:npx|npm|pnpm|pnpx|yarn|bun|bunx|uv|uvx|pipx|corepack)(?:-cli)?(?:\.(?:exe|cmd|bat|c?js|mjs))?$/iu

export function isProgramCommand(command: string): boolean {
  const file = basename(command)
  return (command.includes(sep) || /^[\w+-][\w.+-]*$/u.test(command))
    && !/[\0\n\r]/u.test(command) && !command.endsWith(sep)
    && file !== '.' && file !== '..' && !packageRunner.test(file)
}

// Only owner-specified launches belong in config. Detected programs stay in memory.
export const acpLaunchSchema = z.object({
  name: z.string().trim().regex(/^[a-z0-9][a-z0-9_-]*$/u),
  command: z.string().trim().refine(isProgramCommand, 'Expected a local executable name or path'),
  args: z.array(z.string()).default([]),
  env: z.record(z.string(), z.string()).default({}),
  mode: z.string().trim().min(1).optional(),
}).strict()

export type AcpLaunchConfig = z.input<typeof acpLaunchSchema>
