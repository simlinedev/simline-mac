import { Data, Schema } from "effect"
import {
  decodePairingClaimResponse,
  type MacPairingClaimRequest,
  MacPairingClaimRequest as MacPairingClaimRequestSchema,
  PairingCode,
  type PairingClaimResponse
} from "./protocol.js"

export const DEFAULT_API_BASE = "https://api.simline.dev"

export class PairingFailed extends Data.TaggedError("PairingFailed")<{
  readonly reason: "invalid_code" | "unknown_code" | "expired" | "rate_limited" | "rejected" | "network" | "server"
  readonly message: string
}> {}

const isPairingCode = Schema.is(PairingCode)

/** Accepts "kq74xm", "KQ7 4XM", "KQ7-4XM" or the QR link https://simline.dev/pair/KQ74XM. */
export const normalizePairingCode = (input: string): string | null => {
  const fromLink = /\/pair\/([A-Za-z0-9]+)\/?$/.exec(input.trim())?.[1]
  const code = (fromLink ?? input).replace(/[\s-]/g, "").toUpperCase()
  return isPairingCode(code) ? code : null
}

const encodeClaim = Schema.encodeSync(MacPairingClaimRequestSchema)

/** `POST /v1/pairing/claim` (the Simline device protocol "Pairing"). */
export const claimPairingCode = async (
  apiBase: string,
  claim: MacPairingClaimRequest,
  fetchImpl: typeof fetch = fetch
): Promise<PairingClaimResponse> => {
  let response: Response
  try {
    response = await fetchImpl(`${apiBase.replace(/\/+$/, "")}/v1/pairing/claim`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(encodeClaim(claim)),
      signal: AbortSignal.timeout(20_000)
    })
  } catch (e) {
    throw new PairingFailed({ reason: "network", message: `Couldn't reach ${apiBase} (${e instanceof Error ? e.message : String(e)}).` })
  }
  switch (response.status) {
    case 200:
      break
    case 404:
      throw new PairingFailed({ reason: "unknown_code", message: "That pairing code wasn't found. Check it and try again." })
    case 410:
      throw new PairingFailed({ reason: "expired", message: "That pairing code has expired or was already used. Create a new one in the dashboard." })
    case 429:
      throw new PairingFailed({ reason: "rate_limited", message: "Too many pairing attempts. Wait a few minutes and try again." })
    default: {
      const detail = (await response.text().catch(() => "")).slice(0, 300)
      throw new PairingFailed({
        reason: response.status >= 500 ? "server" : "rejected",
        message: `The server refused the pairing (HTTP ${response.status})${detail ? `: ${detail}` : "."}`
      })
    }
  }
  try {
    return decodePairingClaimResponse(await response.json())
  } catch {
    throw new PairingFailed({ reason: "server", message: "The server sent an unexpected pairing response." })
  }
}
