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

const V152 = {
  mac: {
    r2_key: "v1.5.2/DoBi-darwin-v1.5.2.zip",
    sha256: "44b21104823722b024fbf6f76fa00515db178bceebef1bf871d28afb22023943",
    bytes: 10189681721,
  },
  "mac-ssd": {
    r2_key: "v1.5.2/DoBi-darwin-portable-ssd-v1.5.2.zip",
    sha256: "bbb5e4199538835d577b23f05aa4486b7020554226324781af8f18a6773dab9d",
    bytes: 10189681721,
  },
  windows: {
    r2_key: "v1.5.2/DoBi-windows-v1.5.2.zip",
    sha256: "eb97919be4295318f5d1fddfcdea9e6e173e637328ab913096f40fa482375985",
    bytes: 11798751607,
  },
  "windows-ssd": {
    r2_key: "v1.5.2/DoBi-windows-portable-ssd-v1.5.2.zip",
    sha256: "0c55fe411110c377ddf765e6c96dec573b27f5f9efdcf459d3e18d0f761f860c",
    bytes: 11798751607,
  },
};

const V153 = {
  mac: {
    r2_key: "v1.5.3/DoBi-darwin-v1.5.3.zip",
    sha256: "05cc5b9dd239e69e8948a29fc3318f37bb8b43503661560f7ecab0461ca9dfd0",
    bytes: 10189749284,
  },
  "mac-ssd": {
    r2_key: "v1.5.3/DoBi-darwin-portable-ssd-v1.5.3.zip",
    sha256: "dd845fca55d26807eacdde9f33ab4156db89a63d440ff11d319dd6d321eba3af",
    bytes: 10189749284,
  },
  windows: {
    r2_key: "v1.5.3/DoBi-windows-v1.5.3.zip",
    sha256: "b6d28363f248b1c2fcabbf3ef66cca552186f99d22ac0988ea6c13a04a810598",
    bytes: 11798773972,
  },
  "windows-ssd": {
    r2_key: "v1.5.3/DoBi-windows-portable-ssd-v1.5.3.zip",
    sha256: "03301835a539e86df5794485d7899ea543d38de0cbb48b7afdbf545031fe2baa",
    bytes: 11798773972,
  },
};

const V160 = {
  mac: {
    r2_key: "v1.6.0/DoBi-darwin-v1.6.0.zip",
    sha256: "118a908550a5f1cdeaea7c2919940cc3e857392f1b8e722ccf80581a8b1c0443",
    bytes: 9986160826,
  },
  "mac-ssd": {
    r2_key: "v1.6.0/DoBi-darwin-portable-ssd-v1.6.0.zip",
    sha256: "88d7c1fb2b2d7136d95d9aa59df674f868784b3f7ea2892883db6f92570423da",
    bytes: 9986160826,
  },
  windows: {
    r2_key: "v1.6.0/DoBi-windows-v1.6.0.zip",
    sha256: "24e079ce5b5dc5dc849e4028adc251db8190608edf70498529cb841b88e94e78",
    bytes: 11593894373,
  },
  "windows-ssd": {
    r2_key: "v1.6.0/DoBi-windows-portable-ssd-v1.6.0.zip",
    sha256: "ec8e6581b713713fa70b5266da1f182f3b7a3cc2aa46683ed09133440a70f5f9",
    bytes: 11593894217,
  },
};

const V164 = {
  mac: {
    r2_key: "v1.6.4/DoBi-darwin-v1.6.4.zip",
    sha256: "420d85453539532748195873901c63ad9e2594b7c4b92133f0c990ed88083373",
    bytes: 9980978899,
  },
  "mac-ssd": {
    r2_key: "v1.6.4/DoBi-darwin-portable-ssd-v1.6.4.zip",
    sha256: "c2e7a03ae7af8cd5b6537b920945dae58380bdcc843d7074bbc715a47c416c23",
    bytes: 9980978899,
  },
  windows: {
    r2_key: "v1.6.4/DoBi-windows-v1.6.4.zip",
    sha256: "29fd8d7080e0b215a2d742d66320f5ce376445ad2bc6cefa8b5e0939b07e46b9",
    bytes: 11588619978,
  },
  "windows-ssd": {
    r2_key: "v1.6.4/DoBi-windows-portable-ssd-v1.6.4.zip",
    sha256: "7d97ac060a44e4fe414d747e73fa885e428fec20ccf3b06ac6df40e02eece91d",
    bytes: 11588619978,
  },
};

const V165 = {
  mac: {
    r2_key: "v1.6.5/DoBi-darwin-v1.6.5.zip",
    sha256: "40c17b32cf488719d631c06c6cd1e61cf934c68c9ca0a30f797674e4db2d7e44",
    bytes: 9981162595,
  },
  "mac-ssd": {
    r2_key: "v1.6.5/DoBi-darwin-portable-ssd-v1.6.5.zip",
    sha256: "02afb2a6afe75d0799691d3f76f0ec955726397cdcfaa817e072635ca59e7ef6",
    bytes: 9981162595,
  },
  windows: {
    r2_key: "v1.6.5/DoBi-windows-v1.6.5.zip",
    sha256: "bad81bab0a46e7e19a66d5941a817c8ccada1b647d6e8e8745e2b1687d936f19",
    bytes: 11588642123,
  },
  "windows-ssd": {
    r2_key: "v1.6.5/DoBi-windows-portable-ssd-v1.6.5.zip",
    sha256: "c9e562c97e81b78d051289f9d6bd33050d67c2b591fe43f50ed455e4dfa40bf2",
    bytes: 11588642123,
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
  if (base.releases.some((r) => r.version === "1.6.0")) {
    return base;
  }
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

  test("1.5.2 edition keys, sha256, and bytes match shipped release", () => {
    const m = loadManifest();
    const r = m.releases.find((x) => x.version === "1.5.2");
    assert.ok(r);
    for (const ed of EDITION_IDS) {
      assert.deepStrictEqual(r.editions[ed], V152[ed]);
    }
  });

  test("1.5.3 edition keys, sha256, and bytes match shipped release", () => {
    const m = loadManifest();
    const r = m.releases.find((x) => x.version === "1.5.3");
    assert.ok(r);
    for (const ed of EDITION_IDS) {
      assert.deepStrictEqual(r.editions[ed], V153[ed]);
    }
  });

  test("1.6.0 edition keys, sha256, and bytes match shipped release", () => {
    const m = loadManifest();
    const r = m.releases.find((x) => x.version === "1.6.0");
    assert.ok(r);
    for (const ed of EDITION_IDS) {
      assert.deepStrictEqual(r.editions[ed], V160[ed]);
    }
  });

  test("1.6.4 edition keys, sha256, and bytes match shipped release", () => {
    const m = loadManifest();
    const r = m.releases.find((x) => x.version === "1.6.4");
    assert.ok(r);
    for (const ed of EDITION_IDS) {
      assert.deepStrictEqual(r.editions[ed], V164[ed]);
    }
  });

  test("1.6.5 edition keys, sha256, and bytes match shipped release", () => {
    const m = loadManifest();
    const r = m.releases.find((x) => x.version === "1.6.5");
    assert.ok(r);
    assert.strictEqual(m.current, "1.6.5");
    for (const ed of EDITION_IDS) {
      assert.deepStrictEqual(r.editions[ed], V165[ed]);
    }
  });

  test("only 1.5.x patches and 1.6.x are shipped (no verifiable 1.4.2 or 1.5.0 hashes in repo)", () => {
    const m = loadManifest();
    assert.deepStrictEqual(m.releases.map((r) => r.version), ["1.5.1", "1.5.2", "1.5.3", "1.6.0", "1.6.4", "1.6.5"]);
  });
});

describe("resolveVersion (slice 1a guards)", () => {
  const cfg = { grandfatherLine: "1.5", updatesLaunchedAt: null };

  test("1.6.5 current: 1.4.2 and 1.5.1 buyers stay on the 1.5 line (1.5.3)", () => {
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
      assert.strictEqual(resolved.ok && resolved.version, "1.5.3");
      assert.strictEqual(resolved.r2_key, V153.windows.r2_key);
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