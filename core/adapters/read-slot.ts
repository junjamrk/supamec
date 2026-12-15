/** Bound the child processes issued by the business sources in one runtime. */
export class ReadSlots {
  private active = 0
  private readonly waiting: Array<() => void> = []

  async withReadSlot<T>(read: () => Promise<T>): Promise<T> {
    if (this.active < 3) this.active++
    else {
      if (this.waiting.length >= 128) throw { kind: 'unavailable', message: 'Business source is busy' }
      await new Promise<void>(resolve => this.waiting.push(resolve))
    }
    try { return await read() }
    finally {
      const next = this.waiting.shift()
      if (next) next()
      else this.active--
    }
  }
}
