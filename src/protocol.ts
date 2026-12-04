/**
 * The device protocol as Simline for Mac speaks it: the shared schemas from
 * `@simline/protocol` (the Simline device protocol, "Device platforms" for the Mac fields).
 */
import {
  DeviceCapabilities,
  DeviceFrame,
  HelloFrame,
  InboundFrame,
  PairingClaimRequest,
  PairingClaimResponse,
  SendFrame,
  ServerFrame,
  StatusFrame
} from "@simline/protocol"
import { Schema } from "effect"

export {
  APP_VERSION_HEADER,
  AppVersionPolicy,
  CLOSE_UPDATE_REQUIRED,
  MAC_CAPABILITIES,
  MAX_BODY_LENGTH,
  MessageChannel,
  PairingCode,
  PROTOCOL_VERSION,
  SendChannel,
  type UpdateRequiredFrame,
  versionNameOf
} from "@simline/protocol"

export type MacSendFrame = typeof SendFrame.Type
export type MacHelloFrame = typeof HelloFrame.Type
export type MacInboundFrame = typeof InboundFrame.Type
export type MacPairingClaimRequest = typeof PairingClaimRequest.Type
export type Capabilities = typeof DeviceCapabilities.Type

export const StatusFrameSchema = StatusFrame
export const MacInboundFrame = InboundFrame
export const MacPairingClaimRequest = PairingClaimRequest
export type StatusFrame = typeof StatusFrame.Type

export const MacServerFrame = ServerFrame
export type MacServerFrame = typeof ServerFrame.Type
export type MacDeviceFrame = typeof DeviceFrame.Type

/** Decodes one WebSocket text frame from the server. Throws on anything invalid or unknown. */
export const decodeMacServerFrame = Schema.decodeUnknownSync(Schema.fromJsonString(ServerFrame))

/** Validates and serialises a frame for the socket. Throws if the frame is invalid. */
export const encodeMacDeviceFrame = (frame: MacDeviceFrame): string => JSON.stringify(Schema.encodeSync(DeviceFrame)(frame))

export const decodePairingClaimResponse = Schema.decodeUnknownSync(PairingClaimResponse)
export type PairingClaimResponse = typeof PairingClaimResponse.Type

/**
 * A Mac reports no SIMs (`hello.sims: []`): the iPhone's SIM isn't visible to it. The server
 * gives it one SIM, slot 0, carrier "iPhone via Mac", where the user types the iPhone's number;
 * inbound texts and `config.sims` use that slot.
 */
export const MAC_SIM_SLOT = 0
