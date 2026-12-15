// Deterministic market fixture. Seeded inputs only, no quotes, accounts or credentials.
export function synthetic(count = 336, seed = 41) {
  let state = seed
  function noise() {
    state = (Math.imul(1664525,state)+1013904223)>>>0
    return state / 4294967296 - 0.5
  }
  const start = Date.parse('2026-12-08T07:00:00Z')
  let mark = 47670
  const history = []
  const tape = []
  for (let i=0; i<count; i++) {
    const now = start+i*1800000
    const at = new Date(now).toISOString()
    const recent = history.slice(-96)
    const lower = Math.min(mark-50, ...(recent.length < 10 ? [mark-300] : recent))
    const upper = Math.max(mark+50, ...(recent.length < 10 ? [mark+300] : recent))
    const kol = i%17 === 0 ? null : Math.sign(noise())
    const frame = {at,mark,lower,upper,atr:260,macro:Math.floor(1.5+3*noise())-1,
      crowd:Math.sign(noise()),news:i%6 ? 0 : Math.sign(noise()),kol,
      kolEntry:kol ? mark*(1+noise()*0.10) : null,
      kolAt:kol ? new Date(now-(i%13===0 ? 3600000 : 120000)).toISOString() : null,minutes:[]}
    history.push(mark)
    for (let m=0;m<30;m++) {
      const close = Math.round((mark+noise()*96+6*Math.sin(i/6))*100)/100
      frame.minutes.push([Math.min(mark,close)-12, Math.max(mark,close)+12, close])
      mark = close
    }
    tape.push(frame)
  }
  return tape
}
