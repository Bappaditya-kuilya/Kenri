import test from "node:test";
import assert from "node:assert/strict";
import { aggregateHousehold } from "../src/lib/household.ts";

const decision = (outcome, missing = []) => ({
  scheme_id: "test.scheme",
  version: "1.0",
  status: "published",
  as_of: "2026-01-01",
  outcome,
  missing_inputs: missing,
  criteria: [],
  assurance: "self_declared",
  rulepack_digest: "a".repeat(64),
  decision_digest: "b".repeat(64),
});

test("aggregateHousehold returns count and per-member outcomes", () => {
  const result = aggregateHousehold([
    { memberId: "a", decision: decision("eligible") },
    { memberId: "b", decision: decision("ineligible") },
    { memberId: "c", decision: decision("needs_info") },
  ]);
  assert.equal(result.memberCount, 3);
  assert.deepEqual(result.byMember, {
    a: "eligible",
    b: "ineligible",
    c: "needs_info",
  });
});

test("anyEligible true when at least one member eligible", () => {
  assert.equal(
    aggregateHousehold([
      { memberId: "a", decision: decision("ineligible") },
      { memberId: "b", decision: decision("eligible") },
    ]).anyEligible,
    true,
  );
});

test("anyEligible false when no member eligible", () => {
  assert.equal(
    aggregateHousehold([
      { memberId: "a", decision: decision("ineligible") },
      { memberId: "b", decision: decision("needs_info") },
    ]).anyEligible,
    false,
  );
});

test("allEligible true only when every member eligible", () => {
  assert.equal(
    aggregateHousehold([
      { memberId: "a", decision: decision("eligible") },
      { memberId: "b", decision: decision("eligible") },
    ]).allEligible,
    true,
  );
  assert.equal(
    aggregateHousehold([
      { memberId: "a", decision: decision("eligible") },
      { memberId: "b", decision: decision("ineligible") },
    ]).allEligible,
    false,
  );
});

test("empty household returns zeros and false flags", () => {
  const result = aggregateHousehold([]);
  assert.equal(result.memberCount, 0);
  assert.equal(result.anyEligible, false);
  assert.equal(result.allEligible, false);
  assert.deepEqual(result.byMember, {});
});

test("household outcome prefers eligible over ineligible over needs_info", () => {
  assert.equal(
    aggregateHousehold([
      { memberId: "a", decision: decision("needs_info") },
      { memberId: "b", decision: decision("ineligible") },
    ]).householdOutcome,
    "needs_info",
  );
  assert.equal(
    aggregateHousehold([
      { memberId: "a", decision: decision("ineligible") },
      { memberId: "b", decision: decision("eligible") },
    ]).householdOutcome,
    "eligible",
  );
});
