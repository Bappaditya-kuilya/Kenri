"use client";

import { VaultPanel } from "./vault-panel";
import { EligibilityReceiptPanel } from "./eligibility-receipt-panel";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { displayDate, type Check } from "../../../lib/programs";
import { ensureWasmEngine, evaluateWithWasm, type WasmDecision } from "../../../lib/wasm-engine";
import { collectEligibilityAnswers, type EligibilityAnswer, type EligibilityInput } from "../../../lib/eligibility-answers";
import {
  analyzeWhatIfSensitivity,
  formatSensitivityValue,
  type SensitivityItem,
  type SensitivityRulepack,
} from "../../../lib/what-if-sensitivity";
import { aggregateHousehold, type HouseholdAggregate } from "../../../lib/household";
import { Icon } from "../../ui-icon";
import { useI18n } from "../../locale-provider";

const outcomeKeys: Record<WasmDecision["outcome"], string> = {
  eligible: "checker.outcome_eligible",
  ineligible: "checker.outcome_ineligible",
  needs_info: "checker.outcome_needs_info",
  not_in_force: "checker.outcome_not_in_force",
};
const resultLabelKeys = [
  "checker.condition_not_met",
  "checker.condition_met",
  "checker.condition_unknown",
];

type Input = EligibilityInput;
type PublishedCheck = {
  rulepack: { id: string; status: string; inputs: Input[] };
  review_due: string;
};

function localDate() {
  const now = new Date();
  return [now.getFullYear(), now.getMonth() + 1, now.getDate()]
    .map((part) => String(part).padStart(2, "0")).join("-");
}

export function EligibilityCheck({ vaultId, program, check, inlineRulepack }: { vaultId?: string } & {
  program: string;
  check: Check;
  inlineRulepack?: Record<string, unknown>;
}) {
  const { t } = useI18n();
  const [published, setPublished] = useState<PublishedCheck>();
  const [loadError, setLoadError] = useState(false);
  const [decision, setDecision] = useState<WasmDecision>();
  const [evaluationError, setEvaluationError] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [answered, setAnswered] = useState(0);
  const [originalAnswers, setOriginalAnswers] = useState<Record<string, EligibilityAnswer> | null>(null);
  const [hypotheticalActive, setHypotheticalActive] = useState(false);
  const [sensitivityItems, setSensitivityItems] = useState<SensitivityItem[]>([]);
  const [whatIfError, setWhatIfError] = useState(false);
  const resultHeading = useRef<HTMLHeadingElement>(null);

  // Household members: each member answers the same rulepack inputs; decisions
  // are evaluated per member and aggregated client-side. Defaults to a single
  // member so existing single-person checkers are unchanged.
  const [members, setMembers] = useState<string[]>(["primary"]);
  const [memberDecisions, setMemberDecisions] = useState<Record<string, WasmDecision>>({});
  const [householdAggregate, setHouseholdAggregate] = useState<HouseholdAggregate | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    Promise.all([
      inlineRulepack
        ? Promise.resolve(null)
        : fetch("/checks.json", { signal: controller.signal }).then((response) => {
          if (!response.ok) throw new Error("Could not load checks");
          return response.json();
        }),
      ensureWasmEngine(),
    ]).then(([manifest, engineReady]) => {
      if (controller.signal.aborted) return;
      const inlineMeta = inlineRulepack as { provenance?: { review_by?: unknown }; review_by?: unknown } | undefined;
      const inlineReviewDue = typeof inlineMeta?.provenance?.review_by === "string"
        ? inlineMeta.provenance.review_by
        : typeof inlineMeta?.review_by === "string"
          ? inlineMeta.review_by
          : "2099-12-31";
      const current: PublishedCheck | undefined = inlineRulepack
        ? {
          rulepack: inlineRulepack as PublishedCheck["rulepack"],
          review_due: inlineReviewDue,
        }
        : (manifest?.[program] as PublishedCheck | undefined);
      if (!engineReady || current?.rulepack?.id !== check.id || !/^\d{4}-\d{2}-\d{2}$/.test(current.review_due) ||
          !Array.isArray(current.rulepack.inputs) || current.rulepack.inputs.some(({ id }) => !Object.hasOwn(check.questions, id))) {
        throw new Error("Could not load the selected checker");
      }
      setPublished(current);
    }).catch(() => {
      if (!controller.signal.aborted) setLoadError(true);
    });
    return () => controller.abort("cleanup");
  }, [program, check.id, inlineRulepack, check.questions, attempt]);

  const formRef = useRef<HTMLFormElement>(null);

  useEffect(() => {
    if (decision) resultHeading.current?.focus();
  }, [decision]);

  const expired = published !== undefined && localDate() > published.review_due;

  function clearResult() {
    setDecision(undefined);
    setEvaluationError(false);
    setSensitivityItems([]);
    setWhatIfError(false);
    setHypotheticalActive(false);
    setMemberDecisions({});
    setHouseholdAggregate(null);
  }

  function addMember() {
    setMembers((prev) => [...prev, `member-${prev.length + 1}`]);
  }

  function removeMember(memberId: string) {
    if (members.length <= 1) return;
    setMembers((prev) => prev.filter((m) => m !== memberId));
    setMemberDecisions((prev) => {
      const { [memberId]: _removed, ...rest } = prev;
      return rest;
    });
  }

  function collectMemberAnswers(form: FormData, memberId: string): Record<string, EligibilityAnswer> {
    return collectEligibilityAnswers(
      published!.rulepack.inputs,
      (id) => form.get(`${memberId}-${id}`),
      check.questions,
    );
  }

  function evaluateHousehold(form: FormData) {
    const today = localDate();
    const nextDecisions: Record<string, WasmDecision> = {};
    for (const memberId of members) {
      const answers = collectMemberAnswers(form, memberId);
      const result = evaluateWithWasm(published!.rulepack, answers, today);
      if (!result || !Object.hasOwn(outcomeKeys, result.outcome)) throw new Error("Invalid outcome");
      nextDecisions[memberId] = result;
    }
    setMemberDecisions(nextDecisions);
    setHouseholdAggregate(
      aggregateHousehold(
        Object.entries(nextDecisions).map(([memberId, decision]) => ({ memberId, decision })),
      ),
    );
    return nextDecisions;
  }

  function applyAnswerToForm(form: HTMLFormElement, id: string, value: EligibilityAnswer | undefined) {
    const field = form.elements.namedItem(id);
    if (!field) return;
    if (field instanceof RadioNodeList) {
      const target = value === true ? "yes" : value === false ? "no" : "";
      for (const el of Array.from(field)) {
        if (el instanceof HTMLInputElement) el.checked = el.value === target;
      }
      return;
    }
    if (field instanceof HTMLInputElement) {
      field.value = value === undefined ? "" : String(value);
    }
  }

  function runWhatIfEvaluation(baseAnswers: Record<string, EligibilityAnswer>, baseDecision: WasmDecision, today: string) {
    if (!published || typeof window.kenriEvaluate !== "function") {
      setSensitivityItems([]);
      return;
    }
    try {
      const items = analyzeWhatIfSensitivity({
        rulepack: published.rulepack as SensitivityRulepack,
        questions: check.questions,
        answers: baseAnswers,
        baselineDecision: baseDecision,
        asOf: today,
        evaluate: window.kenriEvaluate,
      });
      setSensitivityItems(items);
      setWhatIfError(false);
    } catch {
      setSensitivityItems([]);
      setWhatIfError(true);
    }
  }

  function tryWhatIfValue(item: SensitivityItem) {
    const form = formRef.current;
    const today = localDate();
    if (!form || !published || typeof window.kenriEvaluate !== "function" || today > published.review_due) {
      setWhatIfError(true);
      return;
    }
    try {
      const currentAnswers = originalAnswers ?? collectEligibilityAnswers(
        published.rulepack.inputs,
        (id) => new FormData(form).get(id),
        check.questions,
      );
      if (!originalAnswers) setOriginalAnswers(currentAnswers);
      const nextAnswers: Record<string, EligibilityAnswer> = {
        ...currentAnswers,
        [item.inputId]: item.suggestedValue,
      };
      const result = evaluateWithWasm(published.rulepack, nextAnswers, today);
      if (!result || !Object.hasOwn(outcomeKeys, result.outcome)) {
        setWhatIfError(true);
        return;
      }
      applyAnswerToForm(form, item.inputId, item.suggestedValue);
      setAnswered([...new FormData(form).values()].filter(Boolean).length);
      setHypotheticalActive(true);
      setDecision(result);
      runWhatIfEvaluation(nextAnswers, result, today);
    } catch {
      setWhatIfError(true);
    }
  }

  function resetToOriginalAnswers() {
    const form = formRef.current;
    const today = localDate();
    if (!form || !published || !originalAnswers) return;
    for (const { id } of published.rulepack.inputs) {
      applyAnswerToForm(form, id, originalAnswers[id]);
    }
    setAnswered([...new FormData(form).values()].filter(Boolean).length);
    setHypotheticalActive(false);
    setWhatIfError(false);
    const result = evaluateWithWasm(published.rulepack, originalAnswers, today);
    if (result && Object.hasOwn(outcomeKeys, result.outcome)) {
      setDecision(result);
      runWhatIfEvaluation(originalAnswers, result, today);
    }
  }

  function updateAnswers(event: FormEvent<HTMLFormElement>) {
    clearResult();
    setOriginalAnswers(null);
    setAnswered([...new FormData(event.currentTarget).values()].filter(Boolean).length);
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    clearResult();

    const today = localDate();
    if (!published || !window.kenriEvaluate || today > published.review_due) {
      setEvaluationError(true);
      return;
    }

    const form = new FormData(event.currentTarget);
    try {
      const nextDecisions = evaluateHousehold(form);
      const first = nextDecisions[members[0]];
      setOriginalAnswers(collectMemberAnswers(form, members[0]));
      setHypotheticalActive(false);
      setDecision(first);
      setAnswered(members.length > 1 ? members.length : [...form.values()].filter(Boolean).length);
      runWhatIfEvaluation(collectMemberAnswers(form, members[0]), first, today);
    } catch {
      setEvaluationError(true);
    }
  }

  return (
    <div>
      <form ref={formRef} className="panel checker" onSubmit={submit} onChange={updateAnswers} onReset={() => { clearResult(); setAnswered(0); }}>
        <header className="checker-header">
          <div>
            <h2>{t("checker.heading")}</h2>
            <p className="muted"><Icon name="shield" /> {t("checker.privacy_note")}</p>
          </div>
          {published?.rulepack.status === "draft" && <span className="tag">{t("checker.draft_badge")}</span>}
        </header>
        {published && !expired && (
          <div className="completion">
            {members.length > 1
              ? <label htmlFor="household-progress">{members.length} household members evaluated</label>
              : <label htmlFor="answer-progress">{answered} of {published.rulepack.inputs.length} answered</label>}
            {members.length > 1 ? (
              <progress id="household-progress" max={members.length} value={Object.keys(memberDecisions).length} />
            ) : (
              <progress id="answer-progress" max={published.rulepack.inputs.length} value={answered} />
            )}
          </div>
        )}
        <div className="household-roster">
          <h4>{members.length === 1 ? "Single member" : "Household members"}</h4>
          <div className="roster-actions">
            {members.map((memberId) => (
              <div key={memberId} className="roster-member">
                <span>{memberId}</span>
                {members.length > 1 && (
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => removeMember(memberId)}
                    aria-label={`Remove ${memberId}`}
                  >
                    Remove
                  </button>
                )}
              </div>
            ))}
            <button type="button" className="secondary" onClick={addMember}>Add household member</button>
          </div>
        </div>
        <fieldset className="question-list" disabled={!published || expired}>
          {members.map((memberId) => (
            <section key={memberId} className="member-panel">
              <h5>{memberId}</h5>
              {published?.rulepack.inputs.map(({ id, type, currency }) => {
                const question = check.questions[id];
                if (!question) return null;
                const hintId = `hint-${memberId}-${id}`;
                if (type === "int" || type === "money") return (
                  <label className="question numeric-question" key={`${memberId}-${id}`}>
                    {question.label}{type === "money" ? (currency ? ` (${currency}, whole units)` : " (whole units)") : ""}
                    {question.hint && <small id={hintId}>{question.hint}</small>}
                    <input
                      name={`${memberId}-${id}`}
                      type="number"
                      min={question.min}
                      max={question.max}
                      step="1"
                      inputMode="numeric"
                      autoComplete="off"
                      aria-describedby={hintId}
                      placeholder={type === "money" ? "Enter amount" : "Enter number"}
                    />
                  </label>
                );
                if (type === "date") return (
                  <label className="question numeric-question" key={`${memberId}-${id}`}>
                    {question.label}
                    {question.hint && <small id={hintId}>{question.hint}</small>}
                    <input name={`${memberId}-${id}`} type="date" autoComplete="off" aria-describedby={hintId} />
                  </label>
                );
                if (type !== "bool") return null;
                return (
                  <fieldset className="question" key={`${memberId}-${id}`} aria-describedby={hintId}>
                    <legend>{question.label}</legend>
                    {question.hint && <small id={hintId}>{question.hint}</small>}
                    <div className="answer-options">
                      {[["yes", t("checker.yes")], ["no", t("checker.no")], ["", t("checker.not_sure")]].map(([value, label]) => (
                        <label key={`${memberId}-${value || "unknown"}`}><input type="radio" name={`${memberId}-${id}`} value={value} /><span>{label}</span></label>
                      ))}
                    </div>
                  </fieldset>
                );
              })}
            </section>
          ))}
          <p className="form-hint">{t("checker.optional_hint")}</p>
          <div className="actions">
            <button className="primary" type="submit">{t("checker.submit")} <Icon name="arrow" /></button>
            <button className="secondary" type="reset">{t("checker.clear")}</button>
          </div>
        </fieldset>
        {loadError && <div className="checker-message" role="alert"><p>{t("checker.load_error")}</p><button type="button" className="secondary" onClick={() => { setLoadError(false); setAttempt((value) => value + 1); }}>{t("checker.retry")}</button></div>}
        {expired && <p className="checker-message" role="status">{t("checker.expired")}</p>}
        {!published && !loadError && <p className="checker-message" role="status">{t("checker.loading")}</p>}
        {evaluationError && <p className="checker-message" role="alert">{t("checker.eval_error")}</p>}
      </form>

      {members.map((memberId) => (
        <VaultPanel
          key={memberId}
          formRef={formRef}
          checkId={`${vaultId ?? program}:${check.id}`}
          memberId={memberId}
          inputIds={published?.rulepack.inputs.map(({ id }) => id) ?? []}
          ready={Boolean(published) && !expired}
          onRestore={(count) => { clearResult(); setAnswered(count); }}
        />
      ))}

      <section aria-live="polite" aria-atomic="true">
        {decision && (
          <div className="panel result" data-outcome={decision.outcome}>
            <p className="eyebrow">{hypotheticalActive ? t("checker.hypothetical_eyebrow") : t("checker.result_eyebrow")}</p>
            <h2 ref={resultHeading} tabIndex={-1}>{t(outcomeKeys[decision.outcome])}</h2>
            {hypotheticalActive && (
              <p className="checker-message" role="status">
                Viewing a hypothetical change evaluated locally in your browser.
                {" "}<button type="button" className="secondary" onClick={resetToOriginalAnswers}>Reset to original answers</button>
              </p>
            )}
            {decision.criteria?.length > 0 && (
              <ul className="criteria">
                {decision.criteria.map((item) => <li key={item.id}><strong>{t(resultLabelKeys[item.result])}</strong>{check.criteria[item.id] ?? item.id}</li>)}
              </ul>
            )}
            {decision.missing_inputs?.length > 0 && (
              <div className="missing-answers"><h3>{t("checker.missing_heading")}</h3><ul>{decision.missing_inputs.map((id) => <li key={id}>{check.questions[id]?.label ?? id}</li>)}</ul></div>
            )}
            <p>{t("checker.final_decision_note")}</p>
            <p className="source-date">Rule {decision.version} · {decision.status} · {displayDate(decision.as_of)}</p>
          </div>
        )}
        {members.length > 1 && householdAggregate && (
          <section className="panel" aria-label="Household aggregate">
            <h3>Household result</h3>
            <p><strong>Outcome:</strong> {householdAggregate.householdOutcome}</p>
            <p>
              {members.length} members ·{" "}
              {householdAggregate.anyEligible ? "at least one eligible" : "none eligible"} ·{" "}
              {householdAggregate.allEligible ? "all eligible" : "not all eligible"}
            </p>
            <ul>
              {Object.entries(householdAggregate.byMember).map(([memberId, outcome]) => (
                <li key={memberId}>{memberId}: {outcome}</li>
              ))}
            </ul>
          </section>
        )}
      </section>
      {decision && (
        <section className="panel" aria-label="What-If sensitivity explorer">
          <header className="checker-header">
            <div>
              <h3>What-If sensitivity explorer</h3>
              <p className="muted">Deterministic local counterfactual checks using kenri.wasm. Nothing leaves this device.</p>
            </div>
            {hypotheticalActive && (
              <button type="button" className="secondary" onClick={resetToOriginalAnswers}>
                Reset to original answers
              </button>
            )}
          </header>
          {whatIfError && <p className="checker-message" role="alert">Could not run a hypothetical comparison for this rule.</p>}
          {!whatIfError && sensitivityItems.length === 0 && (
            <p className="muted">No numeric or boolean threshold adjustments were detected for this rulepack.</p>
          )}
          {sensitivityItems.length > 0 && (
            <ul className="criteria" aria-label="Boundary sensitivity scenarios">
              {sensitivityItems.map((item) => (
                <li key={item.inputId}>
                  <strong>{item.changesOutcome ? "Changes outcome" : "No outcome change"}</strong>
                  <div>
                    <p>{item.label}</p>
                    <p className="muted">
                      Current: {formatSensitivityValue(item.currentValue, item.type, item.currency)}
                      {" · "}If changed to: {formatSensitivityValue(item.suggestedValue, item.type, item.currency)}
                      {item.thresholdHint ? ` · ${item.thresholdHint}` : ""}
                    </p>
                    <p className="muted">
                      Result if changed: {t(outcomeKeys[item.counterfactualOutcome])}
                    </p>
                  </div>
                  <button
                    type="button"
                    className="secondary"
                    onClick={() => tryWhatIfValue(item)}
                    aria-label={`Try hypothetical value ${formatSensitivityValue(item.suggestedValue, item.type, item.currency)} for ${item.label}`}
                  >
                    Try this value
                  </button>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}
      {decision && <EligibilityReceiptPanel key={`${decision.scheme_id}:${decision.decision_digest}`} decision={decision} />}
    </div>
  );
}
