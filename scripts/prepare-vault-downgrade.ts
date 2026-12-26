import { join } from 'node:path'
import { realpathSync } from 'node:fs'
import { vaultKeychain } from '../core/model/provider-keychain.ts'
import { HeadlessFileVault } from '../core/security/vault.ts'

if (process.argv.length !== 4 || process.argv[2] !== '--state-dir') {
  throw new Error('Stop Core, then run node scripts/prepare-vault-downgrade.ts --state-dir <directory>')
}
const dir = realpathSync(process.argv[3]!)
const keychain = vaultKeychain(dir)
if (!keychain) throw new Error('Run as the owner of the macOS keychain')
new HeadlessFileVault({ filePath: join(dir, 'vault.enc.json'), keychain }).prepareDowngrade()
console.log('The legacy key file is ready. Start the older version now.')
