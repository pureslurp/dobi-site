/**
 * Release manifest resolution for /download. Pure functions only; no I/O beyond
 * loadManifest() reading the bundled JSON.
 */
const path = require("path");

const EDITION_IDS = ["mac", "mac-ssd", "windows", "windows-ssd"];

function parseSemver(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  if (!m) throw new Error(`invalid semver: ${version}`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

/** major.minor line for a full version string. */
function lineOf(version) {
  const [maj, min] = parseSemver(version);
  return `${maj}.${min}`;
}

function compareLine(a, b) {
  return compareSemver(`${a}.0`, `${b}.0`);
}

function maxLine(a, b) {
  return compareLine(a, b) >= 0 ? a : b;
}

function loadManifest() {
  return require(path.join(__dirname, "releases.json"));
}

function releasesInLine(manifest, line) {
  return (manifest.releases || []).filter((r) => r.line === line);
}

function allLines(manifest) {
  const set = new Set();
  for (const r of manifest.releases || []) set.add(r.line);
  return [...set];
}

/** Earliest released_at among releases in line L. */
function lineStart(manifest, line) {
  const inLine = releasesInLine(manifest, line);
  if (!inLine.length) return null;
  return inLine.reduce((min, r) => {
    if (min == null) return r.released_at;
    const minMs = Date.parse(min);
    const curMs = Date.parse(r.released_at);
    if (Number.isNaN(curMs)) return min;
    if (Number.isNaN(minMs) || curMs < minMs) return r.released_at;
    return min;
  }, null);
}

function latestPatch(manifest, line, edition) {
  const candidates = releasesInLine(manifest, line).filter(
    (r) => r.editions && r.editions[edition] && r.editions[edition].r2_key
  );
  if (!candidates.length) return null;
  return candidates.reduce((best, r) => (!best || compareSemver(r.version, best.version) > 0 ? r : best));
}

function highestLineWithEdition(manifest, lines, edition) {
  let pick = null;
  for (const L of lines) {
    if (!latestPatch(manifest, L, edition)) continue;
    if (!pick || compareLine(L, pick) > 0) pick = L;
  }
  return pick;
}

/**
 * @param {object} session Stripe Checkout Session (or stub with metadata + created).
 * @param {{ grandfatherLine: string, updatesLaunchedAt: string|null|undefined }} cfg
 */
function effectiveBaseLine(session, cfg) {
  const grandfatherLine = cfg.grandfatherLine;
  const meta = (session && session.metadata) || {};
  const release = meta.release;
  let purchaseLine = grandfatherLine;
  if (typeof release === "string" && /^\d+\.\d+\.\d+$/.test(release)) {
    purchaseLine = lineOf(release);
  }
  const launchedAt = cfg.updatesLaunchedAt;
  const applyGrandfather =
    launchedAt == null || launchedAt === "" || (session && session.created < Date.parse(launchedAt) / 1000);
  if (applyGrandfather) return maxLine(purchaseLine, grandfatherLine);
  return purchaseLine;
}

/**
 * @param {{ manifest: object, edition: string, baseLine: string,
 *          updates: { state: 'none'|'active'|'lapsed', paidThrough?: string } }} args
 * @returns {{ ok: true, version: string, r2_key: string, sha256: string }
 *            | { ok: false, reason: 'unavailable' }}
 */
function resolveVersion({ manifest, edition, baseLine, updates }) {
  if (!EDITION_IDS.includes(edition)) {
    return { ok: false, reason: "unavailable" };
  }
  const state = (updates && updates.state) || "none";
  let entitledLines;

  if (state === "active") {
    entitledLines = allLines(manifest);
  } else if (state === "lapsed") {
    const paidThrough = updates.paidThrough;
    const paidThroughMs = paidThrough ? Date.parse(paidThrough) : NaN;
    entitledLines = [baseLine];
    for (const L of allLines(manifest)) {
      if (L === baseLine) continue;
      const start = lineStart(manifest, L);
      const startMs = start ? Date.parse(start) : NaN;
      if (start && paidThrough && !Number.isNaN(paidThroughMs) && !Number.isNaN(startMs)
        && startMs <= paidThroughMs) {
        entitledLines.push(L);
      }
    }
  } else {
    entitledLines = [baseLine];
  }

  const pickLine = highestLineWithEdition(manifest, entitledLines, edition);
  if (!pickLine) return { ok: false, reason: "unavailable" };

  const rel = latestPatch(manifest, pickLine, edition);
  const ed = rel.editions[edition];
  return {
    ok: true,
    version: rel.version,
    r2_key: ed.r2_key,
    sha256: ed.sha256,
  };
}

module.exports = {
  loadManifest,
  lineOf,
  compareSemver,
  compareLine,
  effectiveBaseLine,
  resolveVersion,
  lineStart,
  latestPatch,
  EDITION_IDS,
};