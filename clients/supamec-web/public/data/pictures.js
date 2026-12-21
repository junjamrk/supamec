/**
 * Pictures the clients ship (clients/supamec-mac/Resources/assets, served at /assets/<name>.png). Core may name any
 * picture an assistant's spec declares; a name not listed here is never requested. `npm run session:resources -- --check`
 * keeps this list equal to the folder.
 */
export const PICTURES = new Set([
  'chart', 'chatgpt', 'claude', 'codex', 'find-people', 'group-hiring', 'group-launch', 'group-news', 'group-pair',
  'group-q4', 'group-seed', 'hermes', 'invite-friends', 'manus', 'me', 'supamec', 'unplugged', 'wordmark', 'wordmark-dark',
])
