/**
 * AWS SigV4 query-string presigning for a GET, as used by Cloudflare R2's
 * S3 API (region "auto"). Pure computation: no SDK, no network.
 * https://developers.cloudflare.com/r2/api/s3/presigned-urls/ (max 7 days)
 */
const crypto = require("crypto");

const MAX_EXPIRES = 7 * 24 * 60 * 60;

function hmac(key, data) {
  return crypto.createHmac("sha256", key).update(data).digest();
}

function sha256Hex(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

/** RFC 3986 encoding as SigV4 requires. */
function uriEncode(str, encodeSlash = true) {
  return Array.from(Buffer.from(String(str), "utf8"))
    .map((b) => {
      const c = String.fromCharCode(b);
      if (/[A-Za-z0-9\-._~]/.test(c)) return c;
      if (c === "/" && !encodeSlash) return c;
      return "%" + b.toString(16).toUpperCase().padStart(2, "0");
    })
    .join("");
}

function amzDate(date) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
}

/**
 * Generic presigner (tested against AWS's published example).
 * @returns {string} https URL
 */
function presignUrl({
  host, path, accessKeyId, secretAccessKey, region, service = "s3",
  expiresIn, now = new Date(), extraQuery = {}, method = "GET",
}) {
  if (!host || !path || !accessKeyId || !secretAccessKey || !region) {
    throw new Error("presignUrl: missing parameter");
  }
  const expires = Math.trunc(expiresIn);
  if (!(expires >= 1 && expires <= MAX_EXPIRES)) {
    throw new Error("presignUrl: expiresIn must be 1..604800 seconds");
  }
  const datetime = amzDate(now);
  const date = datetime.slice(0, 8);
  const scope = `${date}/${region}/${service}/aws4_request`;
  const query = {
    ...extraQuery,
    "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
    "X-Amz-Credential": `${accessKeyId}/${scope}`,
    "X-Amz-Date": datetime,
    "X-Amz-Expires": String(expires),
    "X-Amz-SignedHeaders": "host",
  };
  const canonicalQuery = Object.keys(query)
    .sort()
    .map((k) => `${uriEncode(k)}=${uriEncode(query[k])}`)
    .join("&");
  const canonicalUri = uriEncode(path, false);
  const canonicalRequest = [
    method, canonicalUri, canonicalQuery, `host:${host}\n`, "host", "UNSIGNED-PAYLOAD",
  ].join("\n");
  const stringToSign = [
    "AWS4-HMAC-SHA256", datetime, scope, sha256Hex(canonicalRequest),
  ].join("\n");
  const kDate = hmac(`AWS4${secretAccessKey}`, date);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, "aws4_request");
  const signature = hmac(kSigning, stringToSign).toString("hex");
  return `https://${host}${canonicalUri}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

/** Presigned GET for an object in an R2 bucket (path-style). */
function presignR2Get({
  accountId, accessKeyId, secretAccessKey, bucket, key, expiresIn,
  now, downloadName,
}) {
  if (!accountId || !bucket || !key) throw new Error("presignR2Get: missing parameter");
  const extraQuery = {};
  if (downloadName) {
    extraQuery["response-content-disposition"] = `attachment; filename="${downloadName}"`;
  }
  return presignUrl({
    host: `${accountId}.r2.cloudflarestorage.com`,
    path: `/${bucket}/${key}`,
    accessKeyId, secretAccessKey, region: "auto", expiresIn, now, extraQuery,
  });
}

module.exports = { presignUrl, presignR2Get, uriEncode, MAX_EXPIRES };
