import { z } from 'zod'
import { defineConnectorManifest } from '../../core/sdk/index.ts'

const larkxConfig = z.object({
  enabled: z.boolean().optional(),
  larkx: z.object({
    enabled: z.boolean().optional(),
    account: z.string().describe('LarkAgentX account id, "default" for the main account').optional(),
    home: z.string().describe('LarkAgentX data directory, default ~/.larkx').optional(),
    python: z.string().describe('Python interpreter with LarkAgentX installed').optional(),
    region: z.enum(['feishu', 'lark']).optional(),
    userId: z.string().optional(),
    roomIds: z.union([z.literal('all'), z.array(z.string())]).optional(),
  }).strict().optional(),
}).strict()

export const feishuConnectorManifest = defineConnectorManifest({
  id: 'feishu',
  packId: 'feishu',
  packScope: 'dedicated',
  sourceIds: ['feishu-read'],
  name: 'Feishu / Lark',
  platform: 'feishu',
  summary: 'Reads all your Feishu conversations with live push as your own account, through LarkAgentX running locally.',
  access: {
    reads: ['Messages, replies, threads and recalls in every conversation your account can see', 'Chat titles and sender names'],
    writes: ['Messages you approve one by one, only when allowLarkxAutoSend is enabled'],
    writeGate: 'owner_approval',
  },
  auth: {
    method: 'local_bridge',
    steps: [
      { id: 'install-larkx', title: 'Install LarkAgentX',
        detail: 'Clone LarkAgentX, create a virtualenv and install it with pip install -e . SupaMec does not ship or copy it.',
        url: 'https://github.com/cv-cat/LarkAgentX' },
      { id: 'login', title: 'Sign in with your Feishu app',
        detail: 'Run lark auth qr and scan the code. Credentials stay in ~/.larkx on this Mac.' },
      { id: 'configure', title: 'Point SupaMec at it',
        detail: 'Set connectors.feishu.larkx.python to the virtualenv interpreter, then enable the connector and restart Core.' },
    ],
    secrets: [],
  },
  capabilities: {
    live: 'push', history: 'range', initialHistoryDays: 14, actions: [],
    nativeThreads: true, edits: false, deletions: true,
  },
  config: larkxConfig,
  privacy: {
    stores: ['Message text, authors, timestamps, thread ids and attachment keys in the local private archive'],
    location: 'This Mac only; LarkAgentX keeps its own login under ~/.larkx',
    deletion: 'Disconnect disables the connector. Run lark auth logout and delete ~/.larkx to remove the LarkAgentX login. It also erases every archived message, derived memory, clue and open loop that only this source contributed.',
    network: ['Feishu web endpoints contacted by LarkAgentX as your account'],
  },
  risks: [
    'LarkAgentX uses an unofficial, unlicensed web protocol published for research. Using it may violate the Feishu terms of service and the account can be rate limited or banned.',
    'Enterprise tenant accounts belong to the employer. Confirm you may use them this way. The official lark-cli path avoids this risk.',
    'The bridge never marks messages read and never reacts.',
  ],
})
