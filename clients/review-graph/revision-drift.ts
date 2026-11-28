/**
 * Revision-drift evidence for a served review-graph snapshot, and the one
 * wording every consumer renders it with (#1961).
 *
 * A separate module on purpose. `project-report.ts` and `module-report.ts`
 * import the builder DYNAMICALLY, to keep that large module (and its
 * tree-sitter dependencies) off their eager load path. Both still need this
 * caveat's wording synchronously, and two hand-written copies of a warning
 * sentence drift apart. This file imports nothing, so depending on it costs
 * nothing.
 */

/**
 * Bounded drift evidence: two commit ids, nothing path-shaped.
 *
 * #1961 review F3: this pair is DERIVED PER CALL, never stored. `currentHead`
 * is true only at the instant it is read. A cached copy goes stale the moment
 * HEAD moves again — it would name a commit that is no longer HEAD — and it
 * keeps claiming drift after HEAD returns to the stamped commit, when there is
 * none. Only the snapshot's own `stampedHead` is durable; it lives on the
 * workspace cache entry, and `getReviewGraphRevisionDrift` (builder.ts) pairs
 * it with a freshly resolved HEAD on every call.
 */
export interface ReviewGraphRevisionDrift {
	/** `gitStamp.headCommit` recorded when the snapshot was persisted. */
	stampedHead: string;
	/** The worktree's HEAD at the moment the drift was computed. */
	currentHead: string;
}

/**
 * The one wording for the drift caveat, so `project_report`'s trust note and
 * `module_report`'s warning cannot say different things about the same fact.
 * Short commit ids only.
 */
export function formatReviewGraphRevisionDriftNote(
	drift: ReviewGraphRevisionDrift,
): string {
	return (
		`Graph was built at commit ${drift.stampedHead.slice(0, 8)}; HEAD is now ` +
		`${drift.currentHead.slice(0, 8)}. Results below reflect the earlier ` +
		"revision — run pilens_rebuild or re-analyze to refresh."
	);
}

/**
 * Bounded CONTENT-drift evidence for a served review graph: counts only —
 * never a path list, never file contents, never a claim about bytes.
 *
 * #1961 sibling, derived per call by `getReviewGraphContentDrift`
 * (`clients/review-graph/builder.ts`). S3/#1961 review F3: NEVER stored on the
 * workspace entry. A cached copy would keep claiming drift after the files
 * moved back and would miss an edit that landed after the last read; only the
 * entry's own `fileSignatures` are durable, and the sweep re-stats them on
 * every call.
 */
export interface ReviewGraphContentDrift {
	/** Files whose on-disk `size:mtimeMs` no longer matches the entry's claim. */
	drifted: number;
	/** Files actually compared before the sweep stopped. */
	checked: number;
	/** True when the sweep hit its stat cap, so `drifted` is a LOWER bound. */
	capped: boolean;
	/** Signatures the entry CLAIMS (its `fileSignatures` size), so a capped
	 *  sweep can say how much of the graph it never compared. */
	total: number;
}

/**
 * The one wording for the content-drift caveat, for the same reason and the
 * same two consumers as the revision wording above.
 *
 * The axis is the recorded `size:mtimeMs` signature, so a TOUCH (identical
 * bytes, stat only) is drift too — the sentence therefore says "size or
 * mtime" and never claims the content changed. A capped sweep says "at least"
 * rather than reporting a false exact count.
 *
 * "this report's graph-derived sections" is deliberate: both consumers render
 * it where it is true — `project_report` in its TRAILING staleness block
 * (after every section) and `module_report` as a warning above its blocks — so
 * no "below" claim can go stale by position.
 */
export function formatReviewGraphContentDriftNote(
	drift: ReviewGraphContentDrift,
): string {
	const count = drift.capped
		? `at least ${drift.drifted} of the ${drift.checked} file signatures checked`
		: `${drift.drifted} of ${drift.checked} file signatures`;
	const bound = drift.capped
		? " (the check stopped at its stat cap, so more may have)"
		: "";
	return (
		`Graph is stale: ${count} drifted from the size or mtime recorded at ` +
		`build time${bound} — this report's graph-derived sections may not ` +
		"reflect those files; run pilens_rebuild or re-analyze to refresh."
	);
}

/**
 * The other half of the capped answer: the sweep stopped BEFORE comparing every
 * signature the graph claims, and what it did compare was clean. That is NO
 * EVIDENCE about the rest — not freshness and not staleness — so it gets its
 * own sentence instead of the `undefined` that would render exactly like a
 * fully verified clean graph (defect shape 10, "silencing as fixing").
 *
 * Deliberately contains neither "Graph is stale" nor the token `fresh`: a
 * consumer (or a reader's grep) that looks for either verdict must not match
 * this one, so "we stopped early" can never be read as either answer. The
 * remedy names the thing that actually verifies the remainder: the sweep's cap
 * is a property of this read, so repeating the read hits the same cap, while a
 * REBUILD re-records every signature and therefore verifies them.
 */
export function formatReviewGraphContentDriftUnverifiedNote(
	drift: ReviewGraphContentDrift,
): string {
	const unchecked = Math.max(0, drift.total - drift.checked);
	return (
		`Graph unverified: ${drift.checked} of the ${drift.total} recorded file ` +
		`signatures were compared and none had drifted; the other ${unchecked} ` +
		"were not compared (the check stops at its stat cap), so this report " +
		"cannot speak for them — a rebuild re-records every signature, which " +
		"verifies them."
	);
}

/**
 * The ONE decision every consumer renders from: drift when the sweep found
 * any, the unverified sentence when it capped clean, and nothing when it
 * compared every claimed signature and found none. Keeping the choice here is
 * what stops `project_report` and `module_report` from disagreeing about the
 * same fact (S5), and what keeps a capped-clean sweep from reading as fresh
 * (S4).
 */
export function reviewGraphContentDriftNote(
	drift: ReviewGraphContentDrift,
): string | undefined {
	if (drift.drifted > 0) return formatReviewGraphContentDriftNote(drift);
	if (drift.capped) return formatReviewGraphContentDriftUnverifiedNote(drift);
	return undefined;
}
