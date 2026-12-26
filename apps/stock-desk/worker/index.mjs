// Isolated per-app background worker for the Stock Desk demo; its prices are generated (`supamec.app.v2`).
// Runs inside Seatbelt `(deny default)` child process; communicates strictly via Worker SDK RPC.

const INSTRUMENTS = [
  { symbol: 'AAPL', name: 'Apple Inc.', base: 186.4 },
  { symbol: 'NVDA', name: 'NVIDIA Corp.', base: 132.8 },
  { symbol: 'MSFT', name: 'Microsoft Corp.', base: 428.5 },
  { symbol: 'TSLA', name: 'Tesla Inc.', base: 244.2 },
]

let timer = null
let ticking = false
const state = new Map()
// Serialized mutation queue so concurrent orders and alert ticks never race on storage.get/set.
let bookMutationQueue = Promise.resolve()

function withBookLock(fn) {
  const next = bookMutationQueue.then(fn)
  bookMutationQueue = next.catch(() => {})
  return next
}

function seedSeries(base) {
  const arr = []
  let p = base
  for (let i = 0; i < 16; i++) {
    p = Math.round((p + Math.sin(i * 0.7) * (base * 0.004)) * 100) / 100
    arr.push(p)
  }
  return arr
}

async function ensureBook(sdk) {
  let book = await sdk.storage.get('paper_book')
  if (!book || typeof book !== 'object') {
    book = { cash: 100_000, positions: {}, fills: [] }
    await sdk.storage.set('paper_book', book)
  }
  return book
}

/** The generated prices go on from where they were, so closing the app does not reset them. */
async function loadPrices(sdk) {
  if (state.size) return
  const last = (await sdk.storage.get('last_prices')) || {}
  for (const inst of INSTRUMENTS) {
    const history = seedSeries(Number(last[inst.symbol]) || inst.base)
    state.set(inst.symbol, { ...inst, history, price: history[history.length - 1] })
  }
}

/** Tells the page when the lines were last compared with a price, so it never claims a watch that is not running. */
async function recordCheck(sdk) {
  await sdk.storage.set('last_prices', Object.fromEntries([...state].map(([symbol, row]) => [symbol, row.price])))
  await sdk.storage.set('stop_loss_watch', { checkedAt: Date.now() })
}

async function publishTick(sdk, step = 1) {
  if (ticking) return
  ticking = true
  try {
    const quotes = []
    for (const inst of INSTRUMENTS) {
      const row = state.get(inst.symbol)
      const wave = Math.sin((Date.now() / 1000 + step) * 0.6 + inst.symbol.charCodeAt(0)) * (inst.base * 0.0025)
      const nextPrice = Math.max(1, Math.round((row.price + wave) * 100) / 100)
      row.price = nextPrice
      row.history.push(nextPrice)
      if (row.history.length > 24) row.history.shift()
      const first = row.history[0]
      quotes.push({
        symbol: row.symbol,
        name: row.name,
        price: nextPrice,
        changePct: Math.round(((nextPrice / first) - 1) * 10_000) / 100,
        high: Math.max(...row.history),
        low: Math.min(...row.history),
        history: [...row.history],
        isSyntheticFeed: true,
      })
    }
    sdk.data.publish('quotes', {
      quotes,
      isSyntheticFeed: true,
      feedNotice: '演示数据：价格由程序生成，不是真实行情',
      updatedAt: Date.now(),
    })

    // Serialize alert read-modify-write under withBookLock so concurrent set_stop_loss updates are never lost!
    await withBookLock(async () => {
      const alerts = (await sdk.storage.get('alerts')) || []
      let changed = false
      for (const alert of alerts) {
        if (alert.triggered) continue
        const quote = quotes.find((q) => q.symbol === alert.symbol)
        if (quote && quote.price <= Number(alert.stopPrice)) {
          alert.triggered = true
          alert.triggeredAt = Date.now()
          changed = true
          sdk.emitChange({
            eventName: 'stop_loss_crossed',
            summary: `${alert.symbol} 跌破止损线 $${Number(alert.stopPrice).toFixed(2)}（模拟价 $${quote.price.toFixed(2)}）`,
            status: 'new',
            ref: `stock:${alert.symbol}:stop-loss`,
            stateDelta: { symbol: alert.symbol, price: quote.price, stopPrice: alert.stopPrice, isSyntheticFeed: true },
          })
        }
      }
      if (changed) {
        await sdk.storage.set('alerts', alerts)
        sdk.data.publish('alerts', { alerts })
      }
    })
  } finally {
    ticking = false
  }
}

export async function start(sdk) {
  const book = await withBookLock(() => ensureBook(sdk))
  sdk.data.publish('portfolio', book)
  let tick = 1
  await loadPrices(sdk)
  await publishTick(sdk, tick++)
  await recordCheck(sdk)
  timer = setInterval(() => {
    void publishTick(sdk, tick++).catch((err) => {
      process.stderr.write(`[stock-desk] publishTick failed: ${err?.message || err}\n`)
    })
  }, 500)
  timer.unref?.()
}

/** The host calls this every minute, and wakes the app for it when the app is closed. */
export async function onPoll(sourceId, sdk) {
  if (sourceId === 'stop_loss_watch') {
    await loadPrices(sdk)
    await publishTick(sdk)
    await recordCheck(sdk)
  }
  return { items: [] }
}

export async function stop() {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
}

export async function onAction(actionId, args, sdk, meta) {
  if (actionId === 'set_stop_loss') {
    const symbol = String(args.symbol || 'AAPL').toUpperCase()
    const stopPrice = Number(args.stopPrice)
    if (!Number.isFinite(stopPrice) || stopPrice <= 0) {
      return { ok: false, error: 'stopPrice must be a positive number' }
    }
    return withBookLock(async () => {
      // The same line saved again replaces the one that is waiting.
      const alerts = ((await sdk.storage.get('alerts')) || [])
        .filter((a) => a.triggered || a.symbol !== symbol || Number(a.stopPrice) !== stopPrice)
      const entry = { symbol, stopPrice, note: String(args.note || ''), triggered: false, createdAt: Date.now() }
      alerts.unshift(entry)
      await sdk.storage.set('alerts', alerts.slice(0, 50))
      const current = state.get(symbol)
      if (current && current.price <= stopPrice) {
        entry.triggered = true
        await sdk.storage.set('alerts', alerts.slice(0, 50))
        sdk.emitChange({
          eventName: 'stop_loss_crossed',
          summary: `${symbol} 跌破止损线 $${stopPrice.toFixed(2)}（模拟价 $${current.price.toFixed(2)}）`,
          status: 'new',
          ref: `stock:${symbol}:stop-loss`,
          stateDelta: { symbol, price: current.price, stopPrice, isSyntheticFeed: true },
        })
      }
      sdk.data.publish('alerts', { alerts: alerts.slice(0, 50) })
      return { ok: true, alert: entry }
    })
  }

  if (actionId === 'place_live_order') {
    const symbol = String(args.symbol || '').toUpperCase()
    const side = String(args.side || '').toLowerCase()
    const quantity = Math.trunc(Number(args.quantity))
    const price = Number(args.limitPrice)
    if (!symbol || !['buy', 'sell'].includes(side) || !Number.isFinite(quantity) || quantity < 1 || !Number.isFinite(price) || price <= 0) {
      return { ok: false, error: 'Invalid live order parameters' }
    }
    const notional = Math.round(quantity * price * 100) / 100
    if (meta?.authorizedAmount !== undefined && notional > Number(meta.authorizedAmount) + 0.005) {
      return { ok: false, error: `Live order notional ($${notional.toFixed(2)}) exceeds gate-authorized amount` }
    }
    // Honest handoff: never fabricate a live brokerage execution fill when no real broker connector is bound!
    const handoff = {
      ok: true,
      mode: 'broker_handoff_pending',
      executedAtBroker: false,
      symbol,
      side,
      quantity,
      limitPrice: price,
      notional,
      approvedByOwner: Boolean(meta?.approvedByOwner),
      note: 'Approved via OutboundGate; no live brokerage connector is bound — execute manually or attach a broker connector.',
      recordedAt: Date.now(),
    }
    sdk.emitChange({
      eventName: 'live_order_approved_for_handoff',
      summary: `实盘订单已过人工闸门待券商执行: ${side.toUpperCase()} ${quantity} ${symbol} @ $${price.toFixed(2)}`,
      status: 'progressed',
      stateDelta: handoff,
    })
    return handoff
  }

  if (actionId === 'place_paper_order' || actionId === 'close_position') {
    return withBookLock(async () => {
      const book = await ensureBook(sdk)
      const symbol = String(args.symbol || '').toUpperCase()
      if (!symbol) return { ok: false, error: 'Missing symbol' }
      const price = Number(args.limitPrice)
      if (!Number.isFinite(price) || price <= 0) return { ok: false, error: 'Invalid limitPrice' }

      const side = actionId === 'close_position' ? 'sell' : String(args.side || 'buy').toLowerCase()
      const existing = book.positions[symbol] || { quantity: 0, avgPrice: price }

      let fillQty
      let fillNotional
      if (side === 'buy') {
        const requested = Math.trunc(Number(args.quantity || 0))
        if (!Number.isFinite(requested) || requested < 1) return { ok: false, error: 'Buy quantity must be >= 1' }
        const cost = Math.round(requested * price * 100) / 100
        if (meta?.authorizedAmount !== undefined && cost > Number(meta.authorizedAmount) + 0.005) {
          return { ok: false, error: `Paper order notional ($${cost.toFixed(2)}) exceeds gate-authorized amount` }
        }
        if (cost > book.cash) {
          return { ok: false, error: `Insufficient paper cash ($${book.cash.toFixed(2)} < $${cost.toFixed(2)})` }
        }
        book.cash = Math.round((book.cash - cost) * 100) / 100
        const nextQty = existing.quantity + requested
        const nextAvg = ((existing.quantity * existing.avgPrice) + cost) / nextQty
        book.positions[symbol] = { quantity: nextQty, avgPrice: Math.round(nextAvg * 100) / 100 }
        fillQty = requested
        fillNotional = cost
      } else if (side === 'sell') {
        if (existing.quantity <= 0) {
          return { ok: false, error: `No open paper position to sell for ${symbol}` }
        }
        const requested = actionId === 'close_position' && args.quantity === undefined
          ? existing.quantity
          : Math.trunc(Number(args.quantity || 0))
        if (!Number.isFinite(requested) || requested < 1) return { ok: false, error: 'Sell quantity must be >= 1' }
        fillQty = Math.min(requested, existing.quantity)
        fillNotional = Math.round(fillQty * price * 100) / 100
        if (meta?.authorizedAmount !== undefined && fillNotional > Number(meta.authorizedAmount) + 0.005) {
          return { ok: false, error: `Sell notional ($${fillNotional.toFixed(2)}) exceeds gate-authorized amount` }
        }
        book.cash = Math.round((book.cash + fillNotional) * 100) / 100
        const rem = existing.quantity - fillQty
        if (rem === 0) delete book.positions[symbol]
        else book.positions[symbol] = { ...existing, quantity: rem }
      } else {
        return { ok: false, error: `Invalid side '${side}'` }
      }

      const fill = {
        id: `paper_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
        symbol,
        side,
        quantity: fillQty,
        price,
        notional: fillNotional,
        simulatedPaper: true,
        caller: meta?.caller || 'unknown',
        at: Date.now(),
      }
      book.fills.unshift(fill)
      book.fills = book.fills.slice(0, 100)
      await sdk.storage.set('paper_book', book)
      sdk.data.publish('portfolio', book)
      sdk.emitChange({
        eventName: 'paper_order_filled',
        summary: `模拟盘成交: ${side.toUpperCase()} ${fillQty} ${symbol} @ $${price.toFixed(2)}`,
        status: 'resolved',
        stateDelta: fill,
      })
      return { ok: true, fill, cash: book.cash, position: book.positions[symbol] ?? null }
    })
  }

  return { ok: false, error: `Unknown action: ${actionId}` }
}
