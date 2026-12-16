/**
 * GET /download?s=<cs_...>&e=<edition>&x=<expiry>&t=<token>
 * (rewritten to /api/download in vercel.json)
 */
const { verifyLink } = require("./_digital/link-token");
const { presignR2Get } = require("./_digital/r2-presign");
const { StripeSessionEntitlements } = require("./_digital/entitlement");
const {
  LINK_TTL_DAYS, PRESIGN_TTL_SECONDS, isEdition,
  GRANDFATHER_LINE, UPDATES_LAUNCHED_AT, updatesEnabled,
} = require("./_digital/digital-config");
const releases = require("./_digital/releases");
const { effectiveBaseLine, resolveVersion, lineOf, compareLine } = releases;

const API_VERSION = "2026-03-25.dahlia";
const SUPPORT = 'Reply to your license email or <a href="/contact.html">contact us</a>';

const MESSAGES = {
  malformed: [400, "This download link isn't valid", `Please use the link from your license email. ${SUPPORT} if it still doesn't work.`],
  bad_token: [403, "This download link isn't valid", `Please use the link from your license email. ${SUPPORT} if it still doesn't work.`],
  expired: [410, "This download link has expired", `Download links last ${LINK_TTL_DAYS} days. ${SUPPORT} and we'll send a fresh link for the same license key.`],
  denied: [403, "This purchase can't be downloaded", `${SUPPORT} and we'll sort it out.`],
  unavailable: [503, "Downloads are briefly unavailable", `Please try again in a few minutes. ${SUPPORT} if it keeps happening.`],
};

function page(res, key) {
  const [status, title, body] = MESSAGES[key];
  res.statusCode = status;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex");
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>${title} — DoBi</title><link rel="stylesheet" href="/static/style.css"></head>
<body><main class="confirm"><div class="wrap"><div class="confirm-card">
<h1>${title}</h1><p class="confirm-detail">${body}</p>
<a href="/" class="btn">Back to home</a></div></div></main></body></html>`);
}

function interstitialPage(res, continueUrl, version) {
  res.statusCode = 200;
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("X-Robots-Tag", "noindex");
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Confirm download — DoBi</title><link rel="stylesheet" href="/static/style.css"></head>
<body><main class="confirm"><div class="wrap"><div class="confirm-card">
<h1>Download DoBi ${version}</h1>
<p class="confirm-detail">This version is newer than your original purchase line. Click below to start your download.</p>
<a href="${continueUrl}" class="btn">Download DoBi ${version}</a>
</div></div></main></body></html>`);
}

function queryOf(req) {
  if (req.query && typeof req.query === "object") return req.query;
  const u = new URL(req.url || "/", "http://localhost");
  return Object.fromEntries(u.searchParams.entries());
}

function upgradeMark(version, isoTime) {
  return `${version}@${isoTime}`;
}

function isBeyondBaseLine(version, baseLine) {
  return compareLine(lineOf(version), baseLine) > 0;
}

function continueDownloadUrl(link, token) {
  const params = new URLSearchParams();
  params.set("s", link.sessionId);
  params.set("e", link.edition);
  params.set("x", String(link.expiresAt));
  params.set("t", token);
  params.set("go", "1");
  return `/download?${params.toString()}`;
}

async function writeUpgradeLog(stripe, subscriptionId, version, nowDate) {
  if (!subscriptionId) return true;
  const iso = nowDate.toISOString();
  const mark = upgradeMark(version, iso);
  const sub = await stripe.subscriptions.retrieve(subscriptionId);
  const meta = { ...(sub.metadata || {}) };
  if (!meta.upgrade_downloaded) meta.upgrade_downloaded = mark;
  meta.upgrade_last = mark;
  await stripe.subscriptions.update(subscriptionId, { metadata: meta });
  return true;
}

function loadManifest() {
  return releases.loadManifest();
}

function makeHandler({ Stripe, presign = presignR2Get, now = () => new Date(), entitlementsFor, manifestLoader } = {}) {
  const getManifest = manifestLoader || loadManifest;
  const makeEntitlements = entitlementsFor || ((secret) =>
    new StripeSessionEntitlements(new Stripe(secret, { apiVersion: API_VERSION })));

  return async function handler(req, res) {
    if (req.method !== "GET" && req.method !== "HEAD") {
      res.statusCode = 405;
      res.setHeader("Allow", "GET, HEAD");
      return res.end();
    }
    const env = process.env;
    if (env.DOWNLOAD_DRY_RUN === "1" && env.VERCEL_ENV === "production") {
      return page(res, "unavailable");
    }

    const secret = env.DOWNLOAD_LINK_SECRET;
    if (!secret) return page(res, "unavailable");

    const nowDate = now();
    const q = queryOf(req);
    const link = verifyLink(q, secret, Math.floor(nowDate.getTime() / 1000));
    if (!link.ok) return page(res, link.reason);
    if (!isEdition(link.edition)) return page(res, "malformed");

    const stripeKey = env.STRIPE_SECRET_KEY;
    const r2 = {
      accountId: env.R2_ACCOUNT_ID,
      accessKeyId: env.R2_ACCESS_KEY_ID,
      secretAccessKey: env.R2_SECRET_ACCESS_KEY,
      bucket: env.R2_BUCKET,
    };
    if (!stripeKey || Object.values(r2).some((v) => !v)) return page(res, "unavailable");

    let verdict;
    try {
      verdict = await makeEntitlements(stripeKey).check({
        subject: { type: "checkout_session", id: link.sessionId },
        asset: { kind: "base", edition: link.edition },
      });
    } catch (err) {
      console.error("download: entitlement check failed -", err && err.message);
      return page(res, "unavailable");
    }
    if (!verdict.allowed) {
      console.warn("download: denied", link.sessionId, link.edition, verdict.reason);
      return page(res, "denied");
    }

    const manifest = getManifest();
    const flagOn = updatesEnabled();
    const baseLine = flagOn && verdict.baseLine
      ? verdict.baseLine
      : effectiveBaseLine(verdict.session, {
        grandfatherLine: GRANDFATHER_LINE,
        updatesLaunchedAt: UPDATES_LAUNCHED_AT,
      });
    const updates = flagOn && verdict.updates ? verdict.updates : { state: "none" };
    const resolved = resolveVersion({
      manifest,
      edition: link.edition,
      baseLine,
      updates,
    });
    if (!resolved.ok) {
      console.warn("download: unavailable", link.sessionId, link.edition, baseLine);
      return page(res, "unavailable");
    }

    if (env.DOWNLOAD_DRY_RUN === "1") {
      res.statusCode = 200;
      res.setHeader("Content-Type", "application/json");
      res.setHeader("Cache-Control", "no-store");
      res.end(JSON.stringify({
        version: resolved.version,
        baseLine,
        updates,
        r2_key: resolved.r2_key,
      }));
      return;
    }

    const beyond = flagOn && isBeyondBaseLine(resolved.version, baseLine);
    const go = q.go === "1" || q.go === 1;
    const isHead = req.method === "HEAD";

    if (beyond) {
      if (isHead) {
        res.statusCode = 200;
        res.setHeader("Cache-Control", "no-store");
        return res.end();
      }
      if (!go) {
        const token = typeof q.t === "string" ? q.t : "";
        return interstitialPage(res, continueDownloadUrl(link, token), resolved.version);
      }
      if (flagOn && verdict.subscriptionId) {
        try {
          const stripe = new Stripe(stripeKey, { apiVersion: API_VERSION });
          await writeUpgradeLog(stripe, verdict.subscriptionId, resolved.version, nowDate);
        } catch (err) {
          console.error("download: upgrade log failed -", err && err.message);
          return page(res, "unavailable");
        }
      } else if (flagOn) {
        return page(res, "unavailable");
      }
    }

    const key = resolved.r2_key;
    const url = presign({
      ...r2,
      key,
      expiresIn: PRESIGN_TTL_SECONDS,
      now: nowDate,
      downloadName: key.split("/").pop(),
    });
    res.statusCode = 302;
    res.setHeader("Location", url);
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Referrer-Policy", "no-referrer");
    return res.end();
  };
}

module.exports = makeHandler({ Stripe: require("stripe") });
module.exports.makeHandler = makeHandler;
module.exports.isBeyondBaseLine = isBeyondBaseLine;
module.exports.writeUpgradeLog = writeUpgradeLog;
module.exports.upgradeMark = upgradeMark;
module.exports.continueDownloadUrl = continueDownloadUrl;