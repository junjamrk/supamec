#!/bin/bash
set -euo pipefail

SCRIPT_DIR=$(cd "$(dirname "$0")" && pwd)
exec node --input-type=module -e '
  import { pathToFileURL } from "node:url"
  const [dir, ...args] = process.argv.slice(1)
  const { canonicalMecEnv } = await import(pathToFileURL(dir + "/../core/bootstrap/legacy-compat.ts"))
  const environment = canonicalMecEnv(process.env)
  // Let the compatibility module emit its deprecation warning before replacing this process.
  setImmediate(() => process.execve("/bin/bash", ["bash", dir + "/run-desktop.bash", ...args], environment))
' -- "$SCRIPT_DIR" "$@"
