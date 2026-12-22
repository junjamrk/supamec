import assert from 'node:assert/strict'
import { globSync, readFileSync } from 'node:fs'
import { inspectBoundaries } from '../../core/test/architecture-boundaries.ts'

const files = globSync('scripts/{session-model,connect-reading}/**/*.{ts,mjs,js}').sort()
assert.ok(files.length > 0)
const failures = files.flatMap(file => inspectBoundaries(file, readFileSync(file, 'utf8')))
console.log('检查脚本', files.length, '个，违反模块边界', failures.length, '处')
for (const issue of failures) console.log(issue)
assert.equal(failures.length, 0)
