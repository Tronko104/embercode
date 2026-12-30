import test from "node:test"
import assert from "node:assert/strict"
import crypto from "node:crypto"
import { createDpopProof, decodeDpopProof, dpopHtu, generateDpopKey, isDpopJwk } from "../plugin/dpop.mjs"

test("generated DPoP key is a P-256 private JWK", async () => {
  const jwk = await generateDpopKey()
  assert.equal(isDpopJwk(jwk), true)
  assert.equal(jwk.kty, "EC")
  assert.equal(jwk.crv, "P-256")
  assert.equal(isDpopJwk({ ...jwk, d: undefined }), false)
})

test("DPoP proof has correct header, claims and verifiable ES256 signature", async () => {
  const jwk = await generateDpopKey()
  const url = "https://api.freecode.sh/api/workspace/inference/v1/messages?x=1"
  const accessToken = "access-token-123"
  const proof = await createDpopProof({ privateJwk: jwk, method: "post", url, accessToken })
  const parts = proof.split(".")
  assert.equal(parts.length, 3)
  const decoded = decodeDpopProof(proof)
  assert.equal(decoded.header.typ, "dpop+jwt")
  assert.equal(decoded.header.alg, "ES256")
  assert.deepEqual(decoded.header.jwk, { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y })
  assert.equal(decoded.payload.htm, "POST")
  assert.equal(decoded.payload.htu, "https://api.freecode.sh/api/workspace/inference/v1/messages")
  assert.equal(decoded.payload.htu, dpopHtu(url))
  assert.ok(Number.isInteger(decoded.payload.iat))
  assert.ok(decoded.payload.jti)
  const expectedAth = crypto.createHash("sha256").update(accessToken, "utf8").digest("base64url")
  assert.equal(decoded.payload.ath, expectedAth)

  const publicKey = crypto.createPublicKey({ key: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y }, format: "jwk" })
  const valid = crypto.verify(
    "sha256",
    Buffer.from(`${parts[0]}.${parts[1]}`),
    { key: publicKey, dsaEncoding: "ieee-p1363" },
    Buffer.from(parts[2], "base64url"),
  )
  assert.equal(valid, true)
})

test("DPoP proof omits ath when no access token is passed and includes optional nonce", async () => {
  const jwk = await generateDpopKey()
  const proof = await createDpopProof({
    privateJwk: jwk,
    method: "POST",
    url: "https://auth.freecode.sh/api/auth/oauth2/token",
    nonce: "n-123",
  })
  const { payload } = decodeDpopProof(proof)
  assert.equal(payload.ath, undefined)
  assert.equal(payload.nonce, "n-123")
})
