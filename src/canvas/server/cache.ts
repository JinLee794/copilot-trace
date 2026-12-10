// A least-recently-used cache bounded by bytes, not entry count. Values are byte buffers whose size is known exactly
// (serialized sessions), so the budget is what they really occupy. A value larger than the per-entry limit is not
// cached at all rather than evicting everything else for it.

export interface CacheStats {
  entries: number
  bytes: number
  maxBytes: number
  hits: number
  misses: number
  evictions: number
}

export interface CacheHit<M> {
  value: Uint8Array
  meta: M
}

interface Slot<M> extends CacheHit<M> {
  /** Changes when the source changes (size and modification time), so a stale value is never served. */
  fingerprint: string
}

/** `meta` is small bookkeeping kept with each value; only the value's bytes count against the budget. */
export class ByteBudgetCache<M = undefined> {
  private readonly slots = new Map<string, Slot<M>>()
  private used = 0
  private hits = 0
  private misses = 0
  private evictions = 0
  readonly maxEntryBytes: number

  constructor(
    readonly maxBytes: number,
    maxEntryBytes = Math.floor(maxBytes / 2)
  ) {
    if (!(maxBytes > 0)) throw new RangeError('maxBytes must be positive')
    this.maxEntryBytes = Math.min(maxBytes, Math.max(1, maxEntryBytes))
  }

  get(key: string, fingerprint: string): CacheHit<M> | undefined {
    const slot = this.slots.get(key)
    if (!slot || slot.fingerprint !== fingerprint) {
      if (slot) this.drop(key, slot)
      this.misses++
      return undefined
    }
    // Re-inserting moves the key to the most recently used end.
    this.slots.delete(key)
    this.slots.set(key, slot)
    this.hits++
    return { value: slot.value, meta: slot.meta }
  }

  /** Stores `value` unless it is over the per-entry limit. Returns whether it was stored. */
  set(key: string, fingerprint: string, value: Uint8Array, meta: M): boolean {
    const previous = this.slots.get(key)
    if (previous) this.drop(key, previous)
    if (value.byteLength > this.maxEntryBytes) return false
    for (const [oldKey, slot] of this.slots) {
      if (this.used + value.byteLength <= this.maxBytes) break
      this.drop(oldKey, slot)
      this.evictions++
    }
    this.slots.set(key, { value, meta, fingerprint })
    this.used += value.byteLength
    return true
  }

  delete(key: string): void {
    const slot = this.slots.get(key)
    if (slot) this.drop(key, slot)
  }

  clear(): void {
    this.slots.clear()
    this.used = 0
  }

  stats(): CacheStats {
    return { entries: this.slots.size, bytes: this.used, maxBytes: this.maxBytes, hits: this.hits, misses: this.misses, evictions: this.evictions }
  }

  private drop(key: string, slot: Slot<M>): void {
    this.slots.delete(key)
    this.used -= slot.value.byteLength
  }
}
