import nacl from "tweetnacl";

// Discord signs every interaction request with Ed25519. The endpoint must
// verify it (otherwise anyone could POST fake interactions) and must answer the
// initial PING with a PONG. Verification is over (timestamp + raw body).

export function verifyInteractionSignature(rawBody: string, signature: string, timestamp: string, publicKeyHex: string): boolean {
  if (!/^[0-9a-f]{128}$/i.test(signature) || !timestamp) return false;
  try {
    return nacl.sign.detached.verify(
      new TextEncoder().encode(timestamp + rawBody),
      hexToBytes(signature),
      hexToBytes(publicKeyHex),
    );
  } catch {
    return false;
  }
}

function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0) throw new Error("odd hex length");
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
  return out;
}

// Interaction + response type constants (Discord API v10).
export const InteractionType = { PING: 1, APPLICATION_COMMAND: 2, MESSAGE_COMPONENT: 3 } as const;
export const InteractionResponseType = {
  PONG: 1,
  CHANNEL_MESSAGE_WITH_SOURCE: 4,
  DEFERRED_CHANNEL_MESSAGE_WITH_SOURCE: 5,
  UPDATE_MESSAGE: 7,
} as const;
export const EPHEMERAL = 1 << 6; // message flag: only the invoking user sees it
