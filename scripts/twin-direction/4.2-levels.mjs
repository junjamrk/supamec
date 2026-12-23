import { workflow } from './4.2.mjs'

async function check(){
  const errors=[]
  for(const [level,options] of [
    ['silent_auto',{restart:true}],['auto_undo',{undo:true}],['draft',{}],['ask',{}],['observe',{}],
    ['silent_auto',{promise:true}],['silent_auto',{first:true}],['silent_auto',{downgrade:true}],
  ]) {
    try{console.log('测试等级',level,options);await workflow(level,options)}
    catch(error){console.error(error);errors.push(error)}
  }
  if(errors.length)throw new AggregateError(errors)
}
await check()
