/**
 * Capped exponential backoff with "equal jitter" (same as the Android app): each delay is
 * between half and all of `min(maxMs, baseMs * 2^attempt)`.
 */
export class Backoff {
  attempt = 0

  constructor(
    private readonly baseMs = 1_000,
    private readonly maxMs = 60_000,
    private readonly random: (() => number) | null = Math.random
  ) {}

  ceilingMs(): number {
    return Math.min(this.maxMs, this.baseMs * 2 ** Math.min(this.attempt, 20))
  }

  next(): number {
    const ceiling = this.ceilingMs()
    this.attempt++
    if (!this.random) return ceiling
    const half = Math.floor(ceiling / 2)
    return half + Math.floor(this.random() * (ceiling - half + 1))
  }

  reset(): void {
    this.attempt = 0
  }
}
