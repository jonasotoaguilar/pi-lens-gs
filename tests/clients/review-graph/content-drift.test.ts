/**
 * Content drift for a served review graph (#1961 sibling).
 *
 * `getCachedReviewGraph` hydrates the persisted disk snapshot verifying ONLY
 * the worktree identity, so a graph built before uncommitted edits used to be
 * served as current with no note at all. `getReviewGraphContentDrift` supplies
 * the missing fact: a stat-only sweep over the files the entry CLAIMS
 * (`size:mtimeMs`, the `sig` axis formal/review-graph-signatures names),
 * derived per call and never stored on the entry (#1961 review F3).
 *
 * Every case drives the real builder and reads the accessor's own fact, so the
 * axis is the one the entry actually records rather than a fixture table.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FactStore } from "../../../clients/dispatch/fact-store.js";
import {
	_setReviewGraphContentDriftCapForTests,
	buildOrUpdateGraph,
	clearReviewGraphWorkspaceCache,
	flushReviewGraphPersistsForTests,
	getCachedReviewGraph,
	getReviewGraphContentDrift,
	waitForReviewGraphPersistsForTests,
} from "../../../clients/review-graph/builder.js";
import { formatReviewGraphContentDriftNote } from "../../../clients/review-graph/revision-drift.js";
import { reviewGraphContentDriftNote } from "../../../clients/review-graph/revision-drift.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../../clients/degradation-ledger.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import {
	clearLatencyLog,
	flushLatencyLog,
	getLatencyLogPath,
} from "../../../clients/latency-logger.js";
import { createTempFile, setupTestEnvironment } from "../test-utils.js";

/** A whole second, so the recorded `mtimeMs` is an exact double and a
 *  restored mtime reproduces the entry's claim byte for byte. */
const BASE_MTIME_S = 1_600_000_000;
const FILES = ["src/a.ts", "src/b.ts", "src/c.ts"];

const cleanups: Array<() => void> = [];
let previousDataDir: string | undefined;

beforeEach(() => {
	clearReviewGraphWorkspaceCache();
	// The cap's once-key is the ledger's, so each case starts with an empty
	// ledger rather than inheriting a sibling's recorded subject.
	resetDegradationLedger();
	previousDataDir = process.env.PILENS_DATA_DIR;
});

afterEach(() => {
	while (cleanups.length) cleanups.pop()?.();
	clearReviewGraphWorkspaceCache();
	_setReviewGraphContentDriftCapForTests();
	if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
	else process.env.PILENS_DATA_DIR = previousDataDir;
});

function makeEnvironment(prefix = "pi-lens-content-drift-"): string {
	const env = setupTestEnvironment(prefix);
	cleanups.push(env.cleanup);
	process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
	return env.tmpDir;
}

function writeProject(cwd: string): void {
	createTempFile(cwd, "src/a.ts", "export const a = 1;\n");
	createTempFile(cwd, "src/b.ts", "export const b = 2;\n");
	createTempFile(cwd, "src/c.ts", "export const c = 3;\n");
	for (const file of FILES) {
		fs.utimesSync(path.join(cwd, file), BASE_MTIME_S, BASE_MTIME_S);
	}
}

/** An EDIT: bytes and stat both move. */
function editFile(cwd: string, relative: string, content: string): void {
	const file = path.join(cwd, relative);
	fs.writeFileSync(file, content);
	fs.utimesSync(file, BASE_MTIME_S + 60, BASE_MTIME_S + 60);
}

/** A TOUCH: identical bytes, stat only — the axis is `sig`, so this is drift
 *  even though no content changed. */
function touchFile(cwd: string, relative: string): void {
	const file = path.join(cwd, relative);
	fs.utimesSync(file, BASE_MTIME_S + 120, BASE_MTIME_S + 120);
}

/** Move a file back to exactly the state the graph recorded. */
function restoreFile(cwd: string, relative: string, content: string): void {
	const file = path.join(cwd, relative);
	fs.writeFileSync(file, content);
	fs.utimesSync(file, BASE_MTIME_S, BASE_MTIME_S);
}

async function build(cwd: string): Promise<void> {
	await buildOrUpdateGraph(cwd, [], new FactStore());
}

/** The ledger's single once-per-subject record for the capped sweep. */
const capGroup = () =>
	getDegradationSummary().find(
		(group) => group.kind === "review-graph-content-drift-capped",
	);

describe("getReviewGraphContentDrift", () => {
	it("reports nothing while every claimed file still matches its signature", async () => {
		const cwd = makeEnvironment();
		writeProject(cwd);
		await build(cwd);

		expect(getCachedReviewGraph(cwd)).toBeDefined();
		expect(getReviewGraphContentDrift(cwd)).toBeUndefined();
	});

	it("counts one edited file against every file it checked", async () => {
		const cwd = makeEnvironment();
		writeProject(cwd);
		await build(cwd);

		editFile(cwd, "src/b.ts", "export const b = 22;\n");

		const drift = getReviewGraphContentDrift(cwd);
		expect(drift).toEqual({ drifted: 1, checked: 3, capped: false, total: 3 });
	});

	it("reports a stat-only touch as drift without claiming content changed", async () => {
		const cwd = makeEnvironment();
		writeProject(cwd);
		await build(cwd);

		touchFile(cwd, "src/a.ts");

		const drift = getReviewGraphContentDrift(cwd);
		expect(drift).toEqual({ drifted: 1, checked: 3, capped: false, total: 3 });
		const note = formatReviewGraphContentDriftNote(drift!);
		// The axis is `sig`: the wording must say so and must not assert that
		// the file's content differs — a touch leaves every byte in place.
		expect(note).toContain("size or mtime");
		expect(note).not.toMatch(/content (changed|differs)/i);
	});

	it("stops at its stat cap and reports the count as a lower bound", async () => {
		const cwd = makeEnvironment();
		writeProject(cwd);
		await build(cwd);
		for (const file of FILES) editFile(cwd, file, `${file} // edited\n`);

		_setReviewGraphContentDriftCapForTests(1);
		const drift = getReviewGraphContentDrift(cwd);
		expect(drift).toEqual({ drifted: 1, checked: 1, capped: true, total: 3 });
		expect(formatReviewGraphContentDriftNote(drift!)).toContain(
			"at least 1 of the 1 file signatures checked",
		);

		// The bound is an observable degradation, once per workspace: the ledger's
		// once-per-subject record carries the checked count and the cap, and a
		// second render does not add another one.
		expect(capGroup()?.count).toBe(1);
		expect(capGroup()?.latestReasons).toEqual([
			{
				subject: normalizeMapKey(cwd),
				reason: "stopped at the 1-stat cap after checking 1 file signature(s)",
			},
		]);
		getReviewGraphContentDrift(cwd);
		expect(capGroup()?.count).toBe(1);
	});

	it("reports a capped sweep with a clean checked prefix as unverified, never as fresh", async () => {
		// S4, state 3: the sweep compared only `checked` of the `total` signatures
		// the entry claims. A clean prefix is NO EVIDENCE about the rest, so a fact
		// must exist and its sentence must neither call the graph stale nor call it
		// fresh (defect shape 10: silencing as fixing).
		const cwd = makeEnvironment();
		writeProject(cwd);
		await build(cwd);

		_setReviewGraphContentDriftCapForTests(2);
		const drift = getReviewGraphContentDrift(cwd);
		expect(drift).toEqual({ drifted: 0, checked: 2, capped: true, total: 3 });

		const note = reviewGraphContentDriftNote(drift!);
		expect(note, "a capped clean sweep must still render a fact").toBeDefined();
		expect(note).not.toContain("Graph is stale");
		expect(note).toContain("2 of the 3 recorded file signatures");
		expect(note).toContain("not compared");
		expect(note!.startsWith("Graph unverified:")).toBe(true);
		// The cap is recorded in this state too: the sweep really did stop early.
		expect(capGroup()?.count).toBe(1);
		getReviewGraphContentDrift(cwd);
		expect(capGroup()?.count).toBe(1);
	});

	it("counts a removed file as drift and never reads as capped at an exact population", async () => {
		// A deletion is drift on the `sig` axis: the entry claims a stat the path
		// no longer has (`sourceSignatureEntry` answers "missing"). With the cap
		// equal to the claimed population the loop exhausts rather than stopping,
		// so this stays the fully-checked answer and records no cap.
		const cwd = makeEnvironment();
		writeProject(cwd);
		await build(cwd);

		_setReviewGraphContentDriftCapForTests(3);
		fs.unlinkSync(path.join(cwd, "src", "b.ts"));

		const drift = getReviewGraphContentDrift(cwd);
		expect(drift).toEqual({ drifted: 1, checked: 3, capped: false, total: 3 });
		expect(capGroup()).toBeUndefined();
	});

	it("writes the capped sweep to the durable degradation row", async () => {
		// The in-memory tally is not the record a monitor reads. The ledger's
		// durable row is a `degradation_ledger` phase in the latency stream, and
		// only `PI_LENS_TEST_MODE=0` lets the real sink write.
		const cwd = makeEnvironment();
		writeProject(cwd);
		await build(cwd);
		_setReviewGraphContentDriftCapForTests(2);

		const previousMode = process.env.PI_LENS_TEST_MODE;
		process.env.PI_LENS_TEST_MODE = "0";
		try {
			clearLatencyLog();
			await flushLatencyLog();
			getReviewGraphContentDrift(cwd);
			await flushLatencyLog();
		} finally {
			if (previousMode === undefined) delete process.env.PI_LENS_TEST_MODE;
			else process.env.PI_LENS_TEST_MODE = previousMode;
		}

		const rows = fs
			.readFileSync(getLatencyLogPath(), "utf-8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line) as Record<string, unknown>)
			.filter(
				(row) =>
					(row.metadata as Record<string, unknown> | undefined)?.kind ===
					"review-graph-content-drift-capped",
			);
		expect(rows).toHaveLength(1);
		expect(rows[0].filePath).toBe(normalizeMapKey(cwd));
		// The latency sink renders every metadata value as text, so the durable
		// row carries the counts as strings; the in-memory tally keeps numbers.
		expect(rows[0].metadata).toMatchObject({ checked: "2", cap: "2" });
	});

	it("clears by itself when the files move back to what the graph recorded", async () => {
		const cwd = makeEnvironment();
		writeProject(cwd);
		await build(cwd);

		editFile(cwd, "src/a.ts", "export const a = 11;\n");
		expect(getReviewGraphContentDrift(cwd)?.drifted).toBe(1);

		restoreFile(cwd, "src/a.ts", "export const a = 1;\n");

		// Derived per call, never cached on the entry: the pre-fix defect kept
		// claiming drift after it was resolved (#1961 review F3).
		expect(getReviewGraphContentDrift(cwd)).toBeUndefined();
	});

	it("clears when a rebuild lands", async () => {
		const cwd = makeEnvironment();
		writeProject(cwd);
		await build(cwd);

		editFile(cwd, "src/c.ts", "export const c = 33;\n");
		expect(getReviewGraphContentDrift(cwd)?.drifted).toBe(1);

		await build(cwd);

		expect(getReviewGraphContentDrift(cwd)).toBeUndefined();
	});

	it("sees drift on a graph hydrated from the persisted snapshot", async () => {
		const cwd = makeEnvironment();
		writeProject(cwd);
		await build(cwd);
		flushReviewGraphPersistsForTests();
		await waitForReviewGraphPersistsForTests();

		// Another process: nothing in this process's memory, so the next read
		// takes the blind disk-snapshot path (getCachedReviewGraph tier 3).
		clearReviewGraphWorkspaceCache();
		editFile(cwd, "src/a.ts", "export const a = 111;\n");

		expect(getCachedReviewGraph(cwd)).toBeDefined();
		expect(getReviewGraphContentDrift(cwd)).toEqual({
			drifted: 1,
			checked: 3,
			capped: false,
			total: 3,
		});
	});
});
