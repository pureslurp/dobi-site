/**
 * Release manifest shape, resolveVersion guards, and slice-1a pinning behavior.
 */
const { test, describe } = require("node:test");
const assert = require("node:assert");
const fs = require("fs");
const path = require("path");

const {
  loadManifest,
  lineOf,
  compareSemver,
  lineStart,
  effectiveBaseLine,
  resolveVersion,
  EDITION_IDS,
} = require("../api/_digital/releases");
const config = require("../api/_digital/digital-config");

const V151 = {
  mac: {
    r2_key: "v1.5.1/DoBi-darwin-v1.5.1.zip",
    sha256: "b4c57e0ae793db734633959edabfe8a1c6eaff3d4f67501d881b333ec61010cd",
    bytes: 10189547569,
  },
  "mac-ssd": {
    r2_key: "v1.5.1/DoBi-darwin-portable-ssd-v1.5.1.zip",
    sha256: "3d43f01b23a3933f4f4a3f3b3010ed407e4454196fdd2938ec47cfb86dc1187f",
    bytes: 10189547569,
  },
  windows: {
    r2_key: "v1.5.1/DoBi-windows-v1.5.1.zip",
    sha256: "cd0ccdfbefad2a2681647995bc7a01574743ddbdeec88b0c0ad475c4e02b25dc",
    bytes: 11798708863,
  },
  "windows-ssd": {
    r2_key: "v1.5.1/DoBi-windows-portable-ssd-v1.5.1.zip",
    sha256: "f7eab13a48ed1dae650ae1ec1a7851a7bea9ede85efe3b9a8c051804233dacaf",
    bytes: 11798708863,
  },
};

function legacyObjectKey(edition, release) {
  const keys = {
    mac: `v${release}/DoBi-darwin-v${release}.zip`,
    "mac-ssd": `v${release}/DoBi-darwin-portable-ssd-v${release}.zip`,
    windows: `v${release}/DoBi-windows-v${release}.zip`,
    "windows-ssd": `v${release}/DoBi-windows-portable-ssd-v${release}.zip`,
  };
  return keys[edition];
}

function fixtureWith160() {
  const base = loadManifest();
  return {
    ...base,
    current: "1.6.0",
    releases: [
      ...base.releases,
      {
        version: "1.6.0",
        line: "1.6",
        released_at: "2026-12-20T00:00:00Z",
        editions: {
          mac: { r2_key: "v1.6.0/DoBi-darwin-v1.6.0.zip", sha256: "a".repeat(64), bytes: 1 },
          "mac-ssd": { r2_key: "v1.6.0/DoBi-darwin-portable-ssd-v1.6.0.zip", sha256: "b".repeat(64), bytes: 1 },
          windows: { r2_key: "v1.6.0/DoBi-windows-v1.6.0.zip", sha256: "c".repeat(64), bytes: 1 },
          "windows-ssd": { r2_key: "v1.6.0/DoBi-windows-portable-ssd-v1.6.0.zip", sha256: "d".repeat(64), bytes: 1 },
        },
        upgrade_tool: { mac: null, windows: null },
      },
    ],
  };
}

function fixtureWith142(grandfatherLine = "1.5") {
  return {
    schema: 1,
    current: "1.5.1",
    grandfather_line: grandfatherLine,
    releases: [
      {
        version: "1.4.2",
        line: "1.4",
        released_at: "2026-12-01T00:00:00Z",
        editions: {
          mac: { r2_key: "v1.4.2/DoBi-darwin-v1.4.2.zip", sha256: "e".repeat(64), bytes: 1 },
          "mac-ssd": { r2_key: "v1.4.2/DoBi-darwin-portable-ssd-v1.4.2.zip", sha256: "f".repeat(64), bytes: 1 },
          windows: { r2_key: "v1.4.2/DoBi-windows-v1.4.2.zip", sha256: "0".repeat(64), bytes: 1 },
          "windows-ssd": { r2_key: "v1.4.2/DoBi-windows-portable-ssd-v1.4.2.zip", sha256: "1".repeat(64), bytes: 1 },
        },
        upgrade_tool: { mac: null, windows: null },
      },
      {
        version: "1.5.1",
        line: "1.5",
        released_at: "2026-12-14T04:41:42Z",
        editions: V151,
        upgrade_tool: { mac: null, windows: null },
      },
    ],
  };
}

describe("committed releases.json", () => {
  test("1.5.1 edition keys, sha256, and bytes match shipped release", () => {
    const m = loadManifest();
    const r = m.releases.find((x) => x.version === "1.5.1");
    assert.ok(r);
    for (const ed of EDITION_IDS) {
      assert.deepStrictEqual(r.editions[ed], V151[ed]);
    }
  });

  test("manifest shape rules", () => {
    const m = loadManifest();
    assert.strictEqual(m.schema, 1);
    assert.ok(m.releases.some((r) => r.version === m.current));
    const versions = new Set();
    let prevReleased = "";
    for (const r of [...m.releases].sort((a, b) => compareSemver(a.version, b.version))) {
      assert.ok(!versions.has(r.version), `duplicate version ${r.version}`);
      versions.add(r.version);
      assert.strictEqual(r.line, lineOf(r.version));
      if (prevReleased) assert.ok(r.released_at >= prevReleased);
      prevReleased = r.released_at;
      for (const ed of EDITION_IDS) {
        const e = r.editions[ed];
        assert.ok(e && e.r2_key, `${r.version} missing ${ed}`);
        assert.match(e.sha256, /^[0-9a-f]{64}$/);
      }
    }
    assert.strictEqual(config.GRANDFATHER_LINE, m.grandfather_line || "1.5");
  });

  test("only 1.5.1 is shipped (no verifiable 1.4.2 or 1.5.0 hashes in repo)", () => {
    const m = loadManifest();
    assert.deepStrictEqual(m.releases.map((r) => r.version), ["1.5.1"]);
  });
});

describe("resolveVersion (slice 1a guards)", () => {
  const cfg = { grandfatherLine: "1.5", updatesLaunchedAt: null };

  test("fake 1.6.0 in manifest: 1.4.2 and 1.5.1 buyers stay on 1.5.1", () => {
    const manifest = fixtureWith160();
    for (const release of ["1.4.2", "1.5.1"]) {
      const session = { metadata: { release }, created: 1_700_000_000 };
      const baseLine = effectiveBaseLine(session, cfg);
      assert.strictEqual(baseLine, "1.5");
      const resolved = resolveVersion({
        manifest,
        edition: "windows",
        baseLine,
        updates: { state: "none" },
      });
      assert.strictEqual(resolved.ok && resolved.version, "1.5.1");
      assert.strictEqual(resolved.r2_key, V151.windows.r2_key);
    }
  });

  test("removing the 1.5 line denies a 1.5 buyer instead of serving 1.6", () => {
    const manifest = fixtureWith160();
    manifest.releases = manifest.releases.filter((r) => r.line !== "1.5");
    const session = { metadata: { release: "1.5.1" }, created: 1_800_000_000 };
    const baseLine = effectiveBaseLine(session, cfg);
    const resolved = resolveVersion({
      manifest,
      edition: "windows",
      baseLine,
      updates: { state: "none" },
    });
    assert.deepStrictEqual(resolved, { ok: false, reason: "unavailable" });
  });

  test("resolved keys match legacy objectKey for each edition (no behavior change)", () => {
    const manifest = loadManifest();
    const release = manifest.current;
    const session = { metadata: { release }, created: 1_800_000_000 };
    const baseLine = effectiveBaseLine(session, {
      grandfatherLine: config.GRANDFATHER_LINE,
      updatesLaunchedAt: config.UPDATES_LAUNCHED_AT,
    });
    for (const edition of EDITION_IDS) {
      const resolved = resolveVersion({
        manifest,
        edition,
        baseLine,
        updates: { state: "none" },
      });
      assert.strictEqual(resolved.ok && resolved.r2_key, legacyObjectKey(edition, release));
    }
  });
});

describe("lineStart and lapsed resolveVersion", () => {
  test("lineStart compares via Date.parse for mixed ISO forms", () => {
    const d = new Date("2027-02-01T12:34:56.789Z");
    const manifest = {
      releases: [
        { version: "1.6.0", line: "1.6", released_at: d.toISOString(), editions: { mac: { r2_key: "a", sha256: "a".repeat(64) } } },
        { version: "1.6.1", line: "1.6", released_at: "2027-02-01T12:34:56Z", editions: { mac: { r2_key: "b", sha256: "b".repeat(64) } } },
      ],
    };
    assert.strictEqual(lineStart(manifest, "1.6"), "2027-02-01T12:34:56Z");
  });

  test("lineStart uses Date.parse when ISO strings disagree with lexicographic order", () => {
    const manifest = {
      releases: [
        { version: "1.6.0", line: "1.6", released_at: "2027-10-01T00:00:00Z", editions: { mac: { r2_key: "a", sha256: "a".repeat(64) } } },
        { version: "1.6.1", line: "1.6", released_at: "2027-02-01T00:00:00Z", editions: { mac: { r2_key: "b", sha256: "b".repeat(64) } } },
      ],
    };
    assert.strictEqual(lineStart(manifest, "1.6"), "2027-02-01T00:00:00Z");
  });

  test("lapsed entitlement uses time-based line start, not string sort", () => {
    const manifest = {
      current: "1.6.1",
      grandfather_line: "1.5",
      releases: [
        { version: "1.5.1", line: "1.5", released_at: "2026-12-14T04:41:42Z", editions: { mac: { r2_key: "p", sha256: "a".repeat(64) } } },
        { version: "1.6.0", line: "1.6", released_at: "2027-01-01T00:00:00Z", editions: { mac: { r2_key: "o", sha256: "c".repeat(64) } } },
        { version: "1.7.0", line: "1.7", released_at: "2027-12-01T00:00:00Z", editions: { mac: { r2_key: "n", sha256: "b".repeat(64) } } },
      ],
    };
    const r = resolveVersion({
      manifest,
      edition: "mac",
      baseLine: "1.5",
      updates: { state: "lapsed", paidThrough: "2027-03-01T00:00:00Z" },
    });
    assert.strictEqual(r.ok && r.version, "1.6.0");
  });
});

describe("grandfather_line configurable (Q1)", () => {
  test('floor "1.5": 1.4.2 purchase resolves to latest 1.5 patch', () => {
    const manifest = fixtureWith142("1.5");
    const session = { metadata: { release: "1.4.2" }, created: 1_700_000_000 };
    const baseLine = effectiveBaseLine(session, { grandfatherLine: "1.5", updatesLaunchedAt: null });
    assert.strictEqual(baseLine, "1.5");
    const resolved = resolveVersion({
      manifest,
      edition: "windows",
      baseLine,
      updates: { state: "none" },
    });
    assert.strictEqual(resolved.version, "1.5.1");
  });

  test('floor "1.4": 1.4.2 purchase resolves to 1.4.2 when present', () => {
    const manifest = fixtureWith142("1.4");
    const session = { metadata: { release: "1.4.2" }, created: 1_700_000_000 };
    const baseLine = effectiveBaseLine(session, { grandfatherLine: "1.4", updatesLaunchedAt: null });
    assert.strictEqual(baseLine, "1.4");
    const resolved = resolveVersion({
      manifest,
      edition: "windows",
      baseLine,
      updates: { state: "none" },
    });
    assert.strictEqual(resolved.version, "1.4.2");
    assert.strictEqual(resolved.r2_key, "v1.4.2/DoBi-windows-v1.4.2.zip");
  });

  test('floor "1.4" without 1.4 objects in manifest denies', () => {
    const manifest = loadManifest();
    const session = { metadata: { release: "1.4.2" }, created: 1_700_000_000 };
    const baseLine = effectiveBaseLine(session, { grandfatherLine: "1.4", updatesLaunchedAt: null });
    const resolved = resolveVersion({
      manifest,
      edition: "windows",
      baseLine,
      updates: { state: "none" },
    });
    assert.deepStrictEqual(resolved, { ok: false, reason: "unavailable" });
  });
});

describe("download.js static guard", () => {
  test("does not reference CURRENT_RELEASE", () => {
    const src = fs.readFileSync(path.join(__dirname, "../api/download.js"), "utf8");
    assert.ok(!src.includes("CURRENT_RELEASE"));
  });
});

describe("Vercel serverless function count", () => {
  test("at most 12 counted .js files directly under api/ (expected 7)", () => {
    const apiRoot = path.join(__dirname, "../api");
    const counted = [];
    for (const name of fs.readdirSync(apiRoot)) {
      if (!name.endsWith(".js")) continue;
      if (name.startsWith("_")) continue;
      counted.push(name);
    }
    assert.ok(counted.length <= 12, counted.join(", "));
    assert.strictEqual(counted.length, 7, counted.join(", "));
    assert.ok(!fs.existsSync(path.join(apiRoot, "lib")));
    assert.ok(fs.existsSync(path.join(apiRoot, "_lib")));
  });
});