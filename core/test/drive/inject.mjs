export const inject = (command, rows = [], advance = 0) => command('traffic ' +
  Buffer.from(JSON.stringify({ rows, advance })).toString('base64url'))

