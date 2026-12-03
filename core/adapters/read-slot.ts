let active=0
const waiting:Array<()=>void>=[]

/** Bound the combined child processes issued by installed business sources. */
export async function withReadSlot<T>(read:()=>Promise<T>):Promise<T> {
  if (active<3) active++
  else {
    if (waiting.length>=128) throw {kind:'unavailable',message:'Business source is busy'}
    await new Promise<void>(resolve=>waiting.push(resolve))
  }
  try { return await read() }
  finally {
    const next=waiting.shift()
    if (next) next()
    else active--
  }
}
