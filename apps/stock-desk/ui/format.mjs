export function fmtPrice(value) {
  return '$' + Number(value || 0).toFixed(2)
}

export function fmtPct(value) {
  const n = Number(value || 0)
  return (n >= 0 ? '+' : '') + n.toFixed(2) + '%'
}

export function sparklinePath(history) {
  if (!Array.isArray(history) || history.length < 2) return ''
  const min = Math.min(...history)
  const max = Math.max(...history)
  const span = Math.max(0.01, max - min)
  return history
    .map((p, i) => {
      const x = (4 + (i * 212) / (history.length - 1)).toFixed(1)
      const y = (38 - ((p - min) * 32) / span).toFixed(1)
      return `${i === 0 ? 'M' : 'L'}${x} ${y}`
    })
    .join(' ')
}
