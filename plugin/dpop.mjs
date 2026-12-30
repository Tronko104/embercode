// EmberCode — DPoP (RFC 9449) helpers for FreeCode.
// ES256 proofs signed with a P-256 key stored in the FreeCode account entry.

import crypto from "node:crypto"

function b64url(input) {
  let buf
  if (Buffer.isBuffer(input)) buf = input
  else if (input instanceof Uint8Array) buf = Buffer.from(input.buffer, input.byteOffset, input.byteLength)
  else if (input instanceof ArrayBuffer) buf = Buffer.from(new Uint8Array(input))
  else buf = Buffer.from(String(input), "utf8")
  return buf.toString("base64url")
}

export function isDpopJwk(jwk) {
  return Boolean(
    jwk &&
      jwk.kty === "EC" &&
      jwk.crv === "P-256" &&
      typeof jwk.x === "string" &&
      jwk.x.length > 10 &&
      typeof jwk.y === "string" &&
      jwk.y.length > 10 &&
      typeof jwk.d === "string" &&
      jwk.d.length > 10,
  )
}

export async function generateDpopKey() {
  const pair = await globalThis.crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])
  const jwk = await globalThis.crypto.subtle.exportKey("jwk", pair.privateKey)
  return { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y, d: jwk.d, key_ops: ["sign"], ext: true }
}

export function dpopHtu(url) {
  const u = new URL(url)
  return `${u.origin}${u.pathname}`
}

export async function createDpopProof({ privateJwk, method, url, accessToken, nonce }) {
  if (!isDpopJwk(privateJwk)) throw new Error("DPoP private JWK is missing or invalid")
  const publicJwk = { kty: privateJwk.kty, crv: privateJwk.crv, x: privateJwk.x, y: privateJwk.y }
  const header = b64url(JSON.stringify({ typ: "dpop+jwt", alg: "ES256", jwk: publicJwk }))
  const payload = {
    htm: String(method || "GET").toUpperCase(),
    htu: dpopHtu(url),
    iat: Math.floor(Date.now() / 1000),
    jti: crypto.randomUUID(),
  }
  if (accessToken) payload.ath = crypto.createHash("sha256").update(String(accessToken), "utf8").digest("base64url")
  if (nonce) payload.nonce = String(nonce)
  const body = b64url(JSON.stringify(payload))
  const signingInput = `${header}.${body}`
  const key = await globalThis.crypto.subtle.importKey(
    "jwk",
    { kty: privateJwk.kty, crv: privateJwk.crv, x: privateJwk.x, y: privateJwk.y, d: privateJwk.d },
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  )
  const signature = await globalThis.crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, new TextEncoder().encode(signingInput))
  return `${signingInput}.${b64url(new Uint8Array(signature))}`
}

export function decodeDpopProof(proof) {
  try {
    const [h, p] = String(proof).split(".")
    return {
      header: JSON.parse(Buffer.from(h, "base64url").toString("utf8")),
      payload: JSON.parse(Buffer.from(p, "base64url").toString("utf8")),
    }
  } catch {
    return null
  }
}
