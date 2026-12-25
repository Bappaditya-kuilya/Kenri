import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  canonicalEntriesPayload,
  canonicalSignedPayload,
  isValidBundle,
  verifyBundle,
  verifyConfiguredBundle,
  verifyPinnedBundle,
  PINNED_PUBLISHER_KEYS,
} from "../src/lib/bundle-verify.ts";

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "../../..");

function sampleRulepackYaml(id, version) {
  return [
    "schema_version: 1",
    `id: ${id}`,
    `version: ${version}`,
    "status: draft",
    "jurisdiction: IN",
    "authority: Example",
    "effective:",
    "  from: 2026-04-01",
    "  to: null",
    "review_due: 2027-04-01",
    "inputs:",
    "  - id: enrolled",
    "    type: bool",
    "    mutable: true",
    "    ask: q.enrolled",
    "criteria:",
    "  - id: enrolled",
    "    kind: require",
    "    when: enrolled",
    "    source: notif",
    "    clause: example",
    "",
  ].join("\n");
}

function makeBundle() {
  const files = {
    "rulepacks/in/example/0.1.0.yaml": "id: in.example\n",
    "rulepacks/uk/example/0.1.0.yaml": "id: uk.example\n",
  };
  const entries = {};
  for (const [path, content] of Object.entries(files)) {
    entries[path] = createHash("sha256").update(content).digest("hex");
  }
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" });
  const bundle = {
    entries,
    rulepacks: [
      { id: "in.example", version: "0.1.0" },
      { id: "uk.example", version: "0.1.0" },
    ],
    kid: "test-kid",
    public_key_pem: publicKeyPem,
    signature_hex: "",
  };
  // Mirror tools/bundle: ECDSA ASN.1 over sha256(canonical signed payload).
  const signature = sign("sha256", Buffer.from(canonicalSignedPayload(bundle)), {
    key: privateKey,
    dsaEncoding: "der",
  });
  bundle.signature_hex = signature.toString("hex");
  return { bundle, files, publicKeyPem };
}

test("valid bundle verifies end to end", async () => {
  const { bundle, files, publicKeyPem } = makeBundle();
  assert.equal(isValidBundle(bundle), true);
  const result = await verifyBundle(bundle, files, publicKeyPem);
  assert.deepEqual(result, { ok: true, errors: [] });
});

test("tampered file content fails its digest", async () => {
  const { bundle, files, publicKeyPem } = makeBundle();
  files["rulepacks/in/example/0.1.0.yaml"] = "id: tampered\n";
  const result = await verifyBundle(bundle, files, publicKeyPem);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /digest mismatch/);
});

test("tampered manifest digest fails signature and digest", async () => {
  const { bundle, files, publicKeyPem } = makeBundle();
  bundle.entries["rulepacks/in/example/0.1.0.yaml"] = "0".repeat(64);
  const result = await verifyBundle(bundle, files, publicKeyPem);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /signature verification failed/);
});

test("tampered rulepacks fail signature verification", async () => {
  const { bundle, files, publicKeyPem } = makeBundle();
  bundle.rulepacks[0].version = "9.9.9";
  const result = await verifyBundle(bundle, files, publicKeyPem);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /signature verification failed/);
});

test("tampered kid fails signature verification", async () => {
  const { bundle, files, publicKeyPem } = makeBundle();
  bundle.kid = "attacker-kid";
  const result = await verifyBundle(bundle, files, publicKeyPem);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /signature verification failed/);
});

test("tampered public_key_pem fails signature verification", async () => {
  const { bundle, files, publicKeyPem } = makeBundle();
  bundle.public_key_pem = "-----BEGIN PUBLIC KEY-----\nattacker\n-----END PUBLIC KEY-----\n";
  const result = await verifyBundle(bundle, files, publicKeyPem);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /signature verification failed/);
});

test("non-P-256 verification keys are rejected", async () => {
  const { bundle, files } = makeBundle();
  const { publicKey } = generateKeyPairSync("ec", { namedCurve: "P-384" });
  const p384Pem = publicKey.export({ type: "spki", format: "pem" });
  const result = await verifyBundle(bundle, files, p384Pem);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /P-256|signature verification error/);
});

test("entries/rulepacks divergence is rejected", async () => {
  const { bundle, files, publicKeyPem } = makeBundle();
  bundle.rulepacks = [{ id: "in.example" }];
  const result = await verifyBundle(bundle, files, publicKeyPem);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /diverge/);
});

test("duplicate (id, version) pairs are rejected", async () => {
  const { bundle, files, publicKeyPem } = makeBundle();
  bundle.rulepacks[1] = { id: "in.example", version: "0.1.0" };
  const result = await verifyBundle(bundle, files, publicKeyPem);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /duplicate rulepack/);
});

test("same id with distinct versions is accepted", async () => {
  const files = {
    "rulepacks/in/example/0.1.0.yaml": "id: in.example\nversion: 0.1.0\n",
    "rulepacks/in/example/0.2.0.yaml": "id: in.example\nversion: 0.2.0\n",
  };
  const entries = {};
  for (const [path, content] of Object.entries(files)) {
    entries[path] = createHash("sha256").update(content).digest("hex");
  }
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" });
  const bundle = {
    entries,
    rulepacks: [
      { id: "in.example", version: "0.2.0" },
      { id: "in.example", version: "0.1.0" },
    ],
    kid: "test-kid",
    public_key_pem: publicKeyPem,
    signature_hex: "",
  };
  bundle.signature_hex = sign("sha256", Buffer.from(canonicalSignedPayload(bundle)), {
    key: privateKey,
    dsaEncoding: "der",
  }).toString("hex");
  const result = await verifyBundle(bundle, files, publicKeyPem);
  assert.deepEqual(result, { ok: true, errors: [] });
});

test("canonical entries payload still sorts keys and escapes HTML", () => {
  assert.equal(
    canonicalEntriesPayload({ "b.yaml": "2", "a.yaml": "1" }),
    '{"a.yaml":"1","b.yaml":"2"}',
  );
  assert.equal(canonicalEntriesPayload({ "a<b>.yaml": "x>y" }), '{"a\\u003cb\\u003e.yaml":"x\\u003ey"}');
});

test("JS verifier accepts a bundle signed by tools/bundle", async () => {
  // Keep the pack inside tools/ so manifest entry paths stay relative and
  // do not trip the bundler's ".." traversal check.
  const dir = mkdtempSync(join(repoRoot, "tools", "tmp-bundle-"));
  try {
    writeFileSync(join(dir, "pack.yaml"), sampleRulepackYaml("in.example", "0.1.0"));
    const signed = spawnSync("go", ["run", "./bundle", "-ephemeral", dir], {
      cwd: join(repoRoot, "tools"),
      encoding: "utf8",
      env: process.env,
    });
    assert.equal(signed.status, 0, signed.stderr || signed.stdout);
    const bundle = JSON.parse(signed.stdout);
    const files = {
      [Object.keys(bundle.entries)[0]]: readFileSync(join(dir, "pack.yaml")),
    };
    const result = await verifyBundle(bundle, files, bundle.public_key_pem);
    assert.equal(result.ok, true, result.errors.join("\n"));
    assert.equal(canonicalSignedPayload(bundle).includes('"kid":"ephemeral"'), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("missing entry file and malformed bundles are rejected", async () => {
  const { bundle, files, publicKeyPem } = makeBundle();
  delete files["rulepacks/uk/example/0.1.0.yaml"];
  const result = await verifyBundle(bundle, files, publicKeyPem);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /missing file/);

  assert.equal(isValidBundle(null), false);
  assert.equal(isValidBundle({ entries: {}, rulepacks: [], signature_hex: "ab" }), false);
  assert.equal(
    isValidBundle({ entries: { a: "not-a-digest" }, rulepacks: [{ id: "x" }], signature_hex: "ab" }),
    false,
  );
  const malformed = await verifyBundle({ nope: true }, {}, publicKeyPem);
  assert.equal(malformed.ok, false);
});

test("verifyConfiguredBundle skips trust without configured key and verifies when provided (#318)", async () => {
  const { bundle, files, publicKeyPem } = makeBundle();

  // Without an externally configured key, never trust bundle.public_key_pem.
  const unverified = await verifyConfiguredBundle(bundle, files, "");
  assert.deepEqual(unverified, { status: "unverified", errors: [], rulepackCount: 2 });

  // With the configured matching key, verification succeeds.
  const verified = await verifyConfiguredBundle(bundle, files, publicKeyPem);
  assert.deepEqual(verified, { status: "verified", errors: [], rulepackCount: 2 });

  // With a different configured key, verification fails even though bundle embeds its own key.
  const { publicKey: otherKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const otherPem = otherKey.export({ type: "spki", format: "pem" });
  const failed = await verifyConfiguredBundle(bundle, files, otherPem);
  assert.equal(failed.status, "failed");
  assert.match(failed.errors.join("\n"), /signature verification failed/);
});

test("verifyPinnedBundle accepts trusted KID with matching pinned key", async () => {
  const { files } = makeBundle();
  const entries = {};
  for (const [path, content] of Object.entries(files)) {
    entries[path] = createHash("sha256").update(content).digest("hex");
  }
  const { publicKey, privateKey } = (await import("node:crypto")).generateKeyPairSync("ec", {
    namedCurve: "P-256",
  });
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" });
  const bundle = {
    entries,
    rulepacks: [
      { id: "in.example", version: "0.1.0" },
      { id: "uk.example", version: "0.1.0" },
    ],
    kid: "prod-2026",
    public_key_pem: publicKeyPem,
    signature_hex: "",
  };
  bundle.signature_hex = sign("sha256", Buffer.from(canonicalSignedPayload(bundle)), {
    key: privateKey,
    dsaEncoding: "der",
  }).toString("hex");
  const pinnedKeys = { "prod-2026": publicKeyPem };
  const result = await verifyPinnedBundle(bundle, files, pinnedKeys);
  assert.equal(result.ok, true, result.errors.join("\n"));
});

test("verifyPinnedBundle rejects untrusted KID", async () => {
  const { bundle, files, publicKeyPem } = makeBundle();
  bundle.kid = "unknown-kid";
  const pinnedKeys = { "prod-2026": publicKeyPem };
  const result = await verifyPinnedBundle(bundle, files, pinnedKeys);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /untrusted|not pinned/);
});

test("verifyPinnedBundle rejects trusted KID with mismatched public key", async () => {
  const { files } = makeBundle();
  const entries = {};
  for (const [path, content] of Object.entries(files)) {
    entries[path] = createHash("sha256").update(content).digest("hex");
  }
  const { publicKey: pinnedKey } = (await import("node:crypto")).generateKeyPairSync("ec", {
    namedCurve: "P-256",
  });
  const { publicKey: attackerKey, privateKey: attackerPrivateKey } =
    (await import("node:crypto")).generateKeyPairSync("ec", { namedCurve: "P-256" });
  const pinnedPem = pinnedKey.export({ type: "spki", format: "pem" });
  const attackerPem = attackerKey.export({ type: "spki", format: "pem" });
  const bundle = {
    entries,
    rulepacks: [
      { id: "in.example", version: "0.1.0" },
      { id: "uk.example", version: "0.1.0" },
    ],
    kid: "prod-2026",
    public_key_pem: attackerPem,
    signature_hex: "",
  };
  bundle.signature_hex = sign("sha256", Buffer.from(canonicalSignedPayload(bundle)), {
    key: attackerPrivateKey,
    dsaEncoding: "der",
  }).toString("hex");
  const pinnedKeys = { "prod-2026": pinnedPem };
  const result = await verifyPinnedBundle(bundle, files, pinnedKeys);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /key mismatch|untrusted/);
});

test("verifyPinnedBundle rejects expired bundle", async () => {
  const { bundle, files, publicKeyPem } = makeBundle();
  bundle.kid = "prod-2026";
  bundle.expires_at = "2020-01-01T00:00:00Z";
  bundle.signature_hex = sign("sha256", Buffer.from(canonicalSignedPayload(bundle)), {
    key: (await import("node:crypto")).generateKeyPairSync("ec", { namedCurve: "P-256" })
      .privateKey,
    dsaEncoding: "der",
  }).toString("hex");
  const pinnedKeys = { "prod-2026": publicKeyPem };
  const result = await verifyPinnedBundle(bundle, files, pinnedKeys);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /expired/);
});

test("verifyPinnedBundle accepts non-expired bundle", async () => {
  const { files } = makeBundle();
  const entries = {};
  for (const [path, content] of Object.entries(files)) {
    entries[path] = createHash("sha256").update(content).digest("hex");
  }
  const { publicKey, privateKey } = (await import("node:crypto")).generateKeyPairSync("ec", {
    namedCurve: "P-256",
  });
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" });
  const bundle = {
    entries,
    rulepacks: [
      { id: "in.example", version: "0.1.0" },
      { id: "uk.example", version: "0.1.0" },
    ],
    kid: "prod-2026",
    public_key_pem: publicKeyPem,
    expires_at: "2030-01-01T00:00:00Z",
    signature_hex: "",
  };
  bundle.signature_hex = sign("sha256", Buffer.from(canonicalSignedPayload(bundle)), {
    key: privateKey,
    dsaEncoding: "der",
  }).toString("hex");
  const pinnedKeys = { "prod-2026": publicKeyPem };
  const result = await verifyPinnedBundle(bundle, files, pinnedKeys);
  assert.equal(result.ok, true, result.errors.join("\n"));
});

function makeSignedBundle(expiresAt) {
  const { files } = makeBundle();
  const entries = {};
  for (const [path, content] of Object.entries(files)) {
    entries[path] = createHash("sha256").update(content).digest("hex");
  }
  const { publicKey, privateKey } = generateKeyPairSync("ec", {
    namedCurve: "P-256",
  });
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" });
  const bundle = {
    entries,
    rulepacks: [
      { id: "in.example", version: "0.1.0" },
      { id: "uk.example", version: "0.1.0" },
    ],
    kid: "prod-2026",
    public_key_pem: publicKeyPem,
    ...(expiresAt ? { expires_at: expiresAt } : {}),
    signature_hex: "",
  };
  bundle.signature_hex = sign("sha256", Buffer.from(canonicalSignedPayload(bundle)), {
    key: privateKey,
    dsaEncoding: "der",
  }).toString("hex");
  return { bundle, files, publicKeyPem };
}

test("canonicalSignedPayload omits expires_at when manifest.expires_at is absent", () => {
  const manifest = {
    entries: { a: "0".repeat(64) },
    rulepacks: [{ id: "in.example", version: "0.1.0" }],
    kid: "prod-2026",
    public_key_pem: "pk",
    signature_hex: "ab",
  };
  assert.ok(!canonicalSignedPayload(manifest).includes("expires_at"));
});

test("canonicalSignedPayload includes expires_at after rulepacks when present", () => {
  const manifest = {
    entries: { a: "0".repeat(64) },
    rulepacks: [{ id: "in.example", version: "0.1.0" }],
    kid: "prod-2026",
    public_key_pem: "pk",
    expires_at: "2030-01-01T00:00:00Z",
    signature_hex: "ab",
  };
  const payload = canonicalSignedPayload(manifest);
  assert.ok(payload.includes('"expires_at":"2030-01-01T00:00:00Z"'));
  assert.ok(payload.indexOf("rulepacks") < payload.indexOf("expires_at"));
});

test("verifyPinnedBundle rejects date-only expires_at", async () => {
  const { bundle, files, publicKeyPem } = makeSignedBundle("2030-01-01");
  const pinnedKeys = { "prod-2026": publicKeyPem };
  const result = await verifyPinnedBundle(bundle, files, pinnedKeys);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /invalid expires_at/);
});

test("verifyPinnedBundle rejects impossible date expires_at", async () => {
  const { bundle, files, publicKeyPem } = makeSignedBundle("2030-02-30T00:00:00Z");
  const pinnedKeys = { "prod-2026": publicKeyPem };
  const result = await verifyPinnedBundle(bundle, files, pinnedKeys);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /invalid expires_at/);
});

test("verifyPinnedBundle rejects non-RFC3339 expires_at", async () => {
  const { bundle, files, publicKeyPem } = makeSignedBundle("not-a-date");
  const pinnedKeys = { "prod-2026": publicKeyPem };
  const result = await verifyPinnedBundle(bundle, files, pinnedKeys);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /invalid expires_at/);
});

test("verifyPinnedBundle accepts RFC3339 expires_at with numeric offset", async () => {
  const { bundle, files, publicKeyPem } = makeSignedBundle("2030-01-01T00:00:00+00:00");
  const pinnedKeys = { "prod-2026": publicKeyPem };
  const result = await verifyPinnedBundle(bundle, files, pinnedKeys);
  assert.equal(result.ok, true, result.errors.join("\n"));
});
