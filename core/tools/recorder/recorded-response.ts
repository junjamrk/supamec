import { commandDigest,type Result } from '../../adapters/commands.ts'
import { parseRaw } from './raw.ts'

export function recordedResponse(capability:string,command:string,args:readonly string[],ranAt:string,result:Result,includeDigest:boolean){
  return {capability,command,args,ranAt,exitCode:result.exitCode,stdout:parseRaw(result.stdout),stderr:result.stderr,
    ...(includeDigest && {argvSHA256:commandDigest(command,args)})}
}
