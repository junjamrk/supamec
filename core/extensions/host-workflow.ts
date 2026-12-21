import type { SignalV1 } from '../connectors/observation-source.ts'
import type { AppGrant } from './scenario-compiler.ts'
import type { VerifiedLesson } from '../knowledge/evolution/transfer.ts'

// Injected by the trusted host only. Neither manifests nor event producers supply
// an executor, paths, test commands, expected results or a verifier.
export interface LocalWorkflowResult {
  passed:boolean
  reference:string
  version:string
  expectedDecision?:string
  lesson?:Pick<VerifiedLesson,'strategy'|'note'>
  replayed?:boolean
}

export type PrepareLocalWorkflow = (input:{
  owner:string
  inputDir:string
  grant:Readonly<AppGrant>
  signal:Readonly<SignalV1>
  eventId:string
  active:()=>boolean
}) => Promise<{
  context:unknown
  features?:VerifiedLesson['features']
  executeAndVerify:(decision:string, results:Readonly<Record<string,{body:string}>>,
    currentStrategy?:()=>string|undefined)=>Promise<LocalWorkflowResult>
}>
