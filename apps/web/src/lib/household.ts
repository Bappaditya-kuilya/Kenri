export type HouseholdMemberDecision = {
  memberId: string;
  decision: {
    outcome: "eligible" | "ineligible" | "needs_info" | "not_in_force";
  };
};

const OUTCOME_RANK: Record<string, number> = {
  eligible: 3,
  needs_info: 2,
  ineligible: 1,
  not_in_force: 0,
};

export type HouseholdAggregate = {
  memberCount: number;
  byMember: Record<string, string>;
  anyEligible: boolean;
  allEligible: boolean;
  householdOutcome:
    | "eligible"
    | "ineligible"
    | "needs_info"
    | "not_in_force"
    | null;
};

/**
 * Aggregates per-member WASM decisions into a household-level view.
 * Pure function: no DOM, no WASM, no network. Fully testable with Node.
 */
export function aggregateHousehold(
  members: HouseholdMemberDecision[],
): HouseholdAggregate {
  const byMember: Record<string, string> = {};
  let anyEligible = false;
  let allEligible = members.length > 0;
  let best: { outcome: string; rank: number } | null = null;

  for (const { memberId, decision } of members) {
    byMember[memberId] = decision.outcome;
    if (decision.outcome === "eligible") anyEligible = true;
    else allEligible = false;

    const rank = OUTCOME_RANK[decision.outcome] ?? 0;
    if (!best || rank > best.rank) {
      best = { outcome: decision.outcome, rank };
    }
  }

  return {
    memberCount: members.length,
    byMember,
    anyEligible,
    allEligible,
    householdOutcome: best ? (best.outcome as HouseholdAggregate["householdOutcome"]) : null,
  };
}
