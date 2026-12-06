/**
 * The server's record of the bitmaps a client is caching for one connection (API 1.16).
 *
 * Ported from Companion's `SatelliteBitmapCache` (companion/lib/Service/Satellite/SatelliteBitmapCache.ts),
 * and kept behaviourally identical, because the protocol depends on both ends agreeing exactly: the
 * server decides what the client stores and what it evicts, so this record *is* what the client holds,
 * and a reference to a bitmap in here never misses. The client is told to store a bitmap when it is
 * first sent, and to evict whatever this record evicts to make room.
 *
 * Each entry is assumed to cost its size as RGBA, until the client reports what it really costs with
 * `BITMAP-COST`.
 */
export class BitmapCache {
	/**
	 * The cost of each bitmap the client holds, from least to most recently used. A Map keeps insertion
	 * order and setting an existing key keeps its place, so using a bitmap is a delete and re-insert,
	 * while changing its cost is not.
	 */
	readonly #costs = new Map<string, number>()

	#budgetBytes: number
	#usedBytes = 0

	constructor(budgetBytes: number) {
		this.#budgetBytes = budgetBytes
	}

	get budgetBytes(): number {
		return this.#budgetBytes
	}

	get usedBytes(): number {
		return this.#usedBytes
	}

	get entryCount(): number {
		return this.#costs.size
	}

	has(id: string): boolean {
		return this.#costs.has(id)
	}

	/**
	 * Use a bitmap the client has, marking it as the most recently used.
	 * @returns Whether the client has the bitmap
	 */
	reference(id: string): boolean {
		const cost = this.#costs.get(id)
		if (cost === undefined) return false

		this.#costs.delete(id)
		this.#costs.set(id, cost)
		return true
	}

	/**
	 * Record that the client is being sent a bitmap to store.
	 * @returns The ids the client must evict before storing it, or null if the bitmap is too large to store at all
	 */
	store(id: string, width: number, height: number): string[] | null {
		const cost = width * height * 4
		if (cost <= 0 || cost > this.#budgetBytes) return null

		const existing = this.#costs.get(id)
		if (existing !== undefined) {
			this.#usedBytes -= existing
			this.#costs.delete(id)
		}

		// As the most recently used, it is never evicted to make room for itself.
		this.#costs.set(id, cost)
		this.#usedBytes += cost

		return this.#evictToFit()
	}

	/**
	 * Record what a bitmap really costs the client to store.
	 *
	 * Not a use of the bitmap, so it doesn't change which are evicted first: a higher cost that takes the
	 * total over budget can evict this very bitmap. One that costs more than the whole budget can never
	 * fit, so it alone is evicted.
	 * @returns The ids the client must evict, if the total is now over budget
	 */
	setCost(id: string, bytes: number): string[] {
		const previous = this.#costs.get(id)
		if (previous === undefined) return []

		if (bytes > this.#budgetBytes) {
			this.#costs.delete(id)
			this.#usedBytes -= previous
			return [id]
		}

		this.#costs.set(id, bytes)
		this.#usedBytes += bytes - previous

		return this.#evictToFit()
	}

	/**
	 * Change the budget, evicting the least recently used bitmaps until the total fits.
	 * @returns The ids the client must evict
	 */
	resize(budgetBytes: number): string[] {
		this.#budgetBytes = budgetBytes
		return this.#evictToFit()
	}

	#evictToFit(): string[] {
		const evicted: string[] = []
		for (const [id, cost] of this.#costs) {
			// A budget of 0 empties the cache, even of any bitmaps reported to cost nothing.
			if (this.#usedBytes <= this.#budgetBytes && this.#budgetBytes > 0) break

			this.#costs.delete(id)
			this.#usedBytes -= cost
			evicted.push(id)
		}
		return evicted
	}
}
