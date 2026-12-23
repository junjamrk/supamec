// 只给本人手动启动。使用独立临时主目录，登录由 Agent 自己完成。
import { realpathSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { measure } from './agent-benchmark.mjs'

const [flag,command,...args]=process.argv.slice(2)
if(flag!=='--run-real' || !command || !isAbsolute(command) ||
   !/^\/(?:private\/)?tmp\/[^/]+\//u.test(realpathSync(process.env.HOME)+'/')) {
  console.error('需独立的临时 HOME 并显式指定 --run-real 和 ACP 命令绝对路径。本次没有启动程序。')
  process.exitCode=64
} else {
  const rows=await measure({pairs:5,owner:{command,args}})
  console.log('每项用量来自 Agent 单轮回执，null 表示未报告。脚本仅提交合成消息。')
  if(rows.some(row=>!row.valid)) {
    console.error('有答案与预期不同，请勿仅比较速度。')
    process.exitCode=1
  }
}
