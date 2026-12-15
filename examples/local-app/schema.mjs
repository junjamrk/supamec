// Export the host's current wire schemas for other languages without copying manifest definitions.
import { zodToJsonSchema } from 'zod-to-json-schema'
import { appManifestV1 } from '../../core/extensions/app-manifest.ts'
import { eventReceipt, lookupEvent, publishEvent } from '../../core/extensions/app-events.ts'

const schemas = {manifest:appManifestV1,publish:publishEvent,receipt:lookupEvent,response:eventReceipt}
const name = process.argv[2]
if (!Object.hasOwn(schemas,name)) throw new Error('Choose manifest, publish, receipt or response')
const schema = zodToJsonSchema(schemas[name],{$refStrategy:'none'})
if (name==='publish') schema.properties.signal.properties.fields.maxProperties=64
// JSON Schema has no portable Unicode property flag. Keep Cc ranges usable in Python
// and leave the extra Cf check on manifest labels to the host.
console.log(JSON.stringify(schema,(key,value)=>key==='pattern'
  ? value.replaceAll('\\p{Cc}','\\u0000-\\u001F\\u007F-\\u009F').replaceAll('\\p{Cf}','')
  : value,2))
