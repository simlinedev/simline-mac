/**
 * Messages stores times as an offset from the Apple epoch (2001-01-01T00:00:00Z):
 * nanoseconds since macOS 10.13, seconds before that.
 */
export const APPLE_EPOCH_MS = Date.UTC(2001, 0, 1)

/** Larger than any plausible offset in seconds (year ~5000), smaller than any in nanoseconds after 2001-01-02. */
const SECONDS_THRESHOLD = 1e11

/** chat.db `date` (ns or s, number or bigint) → Unix epoch ms. */
export const appleDateToMs = (date: number | bigint): number => {
  if (typeof date === "bigint") {
    const abs = date < 0n ? -date : date
    return abs > BigInt(SECONDS_THRESHOLD)
      ? APPLE_EPOCH_MS + Number(date / 1_000_000n) + Number(date % 1_000_000n) / 1e6
      : APPLE_EPOCH_MS + Number(date) * 1000
  }
  return Math.abs(date) > SECONDS_THRESHOLD ? APPLE_EPOCH_MS + date / 1e6 : APPLE_EPOCH_MS + date * 1000
}

/** chat.db `date` → ISO-8601 with milliseconds, as the protocol wants it. */
export const appleDateToIso = (date: number | bigint): string => new Date(Math.floor(appleDateToMs(date))).toISOString()

/** Unix epoch ms → chat.db `date` in nanoseconds (modern macOS). */
export const msToAppleNs = (ms: number): bigint => BigInt(Math.round(ms - APPLE_EPOCH_MS)) * 1_000_000n

/** Unix epoch ms → chat.db `date` in seconds (old macOS). */
export const msToAppleSeconds = (ms: number): number => Math.floor((ms - APPLE_EPOCH_MS) / 1000)
