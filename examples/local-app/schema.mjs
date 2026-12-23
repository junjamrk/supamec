// Export the host's current wire schemas for other languages without copying manifest definitions.
import { zodToJsonSchema } from 'zod-to-json-schema'
import { appSurfaces, catalogScenarioSchema } from '../../core/extensions/scenario-manifest.ts'
import { eventReceipt, lookupEvent, publishEvent } from '../../core/extensions/app-events.ts'

const schemas = {manifest:catalogScenarioSchema,publish:publishEvent,receipt:lookupEvent,response:eventReceipt}
const name = process.argv[2]
if (!Object.hasOwn(schemas,name)) throw new Error('Choose manifest, publish, receipt or response')
const schema = zodToJsonSchema(schemas[name],{$refStrategy:'none'})
if (name==='manifest') {
  // zod-to-json-schema emits the whole union and omits catalog refinements.
  schema.anyOf = schema.anyOf.filter(branch => branch.properties.trust.const !== 'trusted-worker')
  for (const {properties:p} of schema.anyOf) {
    p.id = p.assistants.items.properties.id
    p.sources.required = Object.keys(p.sources.properties)
    const {reads,brings} = p.sources.properties
    for (const list of [reads,brings,p.tools.properties.mcp,p.skills,p.automations]) list.maxItems = 0
    if (p.trust.const==='data') p.actions.maxItems = 0
    p.sessions.minItems = p.sessions.maxItems = 1
    const session = p.sessions.items.properties
    session.kind = {const:'app'}
    session.unit = {const:'per-installation'}
    if (p.trust.const==='sandboxed-ui') {
      const pattern = '^ui://' + p.id.pattern.slice(1,-1) + '/index\\.html$'
      session.surface = p.ui.properties.resource = {type:'string',pattern}
    } else {
      session.surface = {type:'string',enum:appSurfaces}
    }
  }
}
if (name==='publish') schema.properties.signal.properties.fields.maxProperties=64
// JSON Schema has no portable Unicode property flag. Keep Cc ranges usable in Python
// and leave the extra Cf check on manifest labels to the host.
console.log(JSON.stringify(schema,(key,value)=>key==='pattern'
  ? value.replaceAll('\\p{Cc}','\\u0000-\\u001F\\u007F-\\u009F').replaceAll('\\p{Cf}','')
  : value,2))
