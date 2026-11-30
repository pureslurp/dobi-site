/**
 * Signed download links minted by the PythonAnywhere webhook
 * (server/stripe_fulfill.py in pureslurp/DoBi). Both sides must agree:
 *
 *   token = base64url(HMAC-SHA256(DOWNLOAD_LINK_SECRET, "v1|<s>|<e>|<x>"))
 *   s = Checkout Session id, e = edition, x = expiry (unix seconds)
 */
const crypto = require("crypto");

const VERSION = "v1";

function linkToken(secret, sessionId, edition, expiresAt) {
  const msg = `${VERSION}|${sessionId}|${edition}|${Math.trunc(Number(expiresAt))}`;
  return crypto.createHmac("sha256", secret).update(msg).digest("base64url");
}

/**
 * Check a link's query params. Returns {ok:true, sessionId, edition, expiresAt}
 * or {ok:false, reason: "malformed"|"bad_token"|"expired"}.
 * The token is checked before expiry, so "expired" is only reported for
 * genuine links.
 */
function verifyLink(query, secret, nowSeconds = Math.floor(Date.now() / 1000)) {
  const s = typeof query.s === "string" ? query.s : "";
  const e = typeof query.e === "string" ? query.e : "";
  const x = typeof query.x === "string" ? query.x : String(query.x || "");
  const t = typeof query.t === "string" ? query.t : "";
  if (!secret || !/^cs_[A-Za-z0-9_]+$/.test(s) || !e || !/^\d{1,12}$/.test(x) || !t) {
    return { ok: false, reason: "malformed" };
  }
  const expected = Buffer.from(linkToken(secret, s, e, x));
  const given = Buffer.from(t);
  if (expected.length !== given.length || !crypto.timingSafeEqual(expected, given)) {
    return { ok: false, reason: "bad_token" };
  }
  const expiresAt = Number(x);
  if (nowSeconds > expiresAt) {
    return { ok: false, reason: "expired", sessionId: s, edition: e, expiresAt };
  }
  return { ok: true, sessionId: s, edition: e, expiresAt };
}

module.exports = { linkToken, verifyLink };
