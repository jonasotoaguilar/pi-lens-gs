/**
 * Content drift must reach `module_report`, not only `project_report`
 * (#1961 sibling, S2/S5).
 *
 * Both tools read through `getCachedReviewGraph`, whose tier-3 path hydrates
 * the persisted disk snapshot verifying ONLY the worktree identity — a graph
 * built before uncommitted edits. Resolving that read means SERVING the
 * snapshot; leaving it silent is what made the earlier behaviour wrong. The
 * caveat therefore travels with the same shared wording `project_report`
 * renders, from the same producer (`getReviewGraphContentDrift`).
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FactStore } from "../../clients/dispatch/fact-store.js";
import { getProjectDataDir } from "../../clients/file-utils.js";
import {
	moduleReport,
	renderCompactModuleReport,
} from "../../clients/module-report.js";
import { resetDegradationLedger } from "../../clients/degradation-ledger.js";
import {
	_setReviewGraphContentDriftCapForTests,
	buildOrUpdateGraph,
	clearReviewGraphWorkspaceCache,
	flushReviewGraphPersistsForTests,
	getCachedReviewGraph,
	waitForReviewGraphPersistsForTests,
} from "../../clients/review-graph/builder.js";
import { removeTempDirSync } from "./test-utils.js";

const dirs: string[] = [];
let previousDataDir: string | undefined;

/** Every fixture mtime is a FIXED whole second, so the recorded
 *  `size:mtimeMs` claim depends on these constants and never on the clock the
 *  test happens to run at. A drift case is then one `utimesSync` to another
 *  constant — no sleeping for the filesystem's timestamp granularity. */
const PROJECT_MTIME_S = 1_600_000_000;
const TOUCHED_MTIME_S = PROJECT_MTIME_S + 5;

/** A two-file project so the report has real graph-derived sections. */
function makeProject(): { root: string; target: string } {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-mr-content-"));
	dirs.push(root);
	fs.mkdirSync(path.join(root, "src"), { recursive: true });
	const target = path.join(root, "src", "hub.ts");
	fs.writeFileSync(target, "export function hubFn() {\n\treturn 1;\n}\n");
	fs.writeFileSync(
		path.join(root, "src", "consumer.ts"),
		"import { hubFn } from './hub';\nexport const used = hubFn();\n",
	);
	for (const file of ["src/hub.ts", "src/consumer.ts"]) {
		fs.utimesSync(path.join(root, file), PROJECT_MTIME_S, PROJECT_MTIME_S);
	}
	return { root, target };
}

/** Build, persist, and drop the memory entry so the next read hydrates the
 *  disk snapshot (the cross-process blind read). */
async function persistSnapshot(root: string): Promise<void> {
	await buildOrUpdateGraph(root, [], new FactStore());
	flushReviewGraphPersistsForTests();
	// The builder's own drain seam, not a raw timer wait: it resolves once the
	// in-flight persist requests have settled, so the file check below is a
	// statement about a completed write rather than a race with one.
	await waitForReviewGraphPersistsForTests();
	const snapshot = path.join(
		getProjectDataDir(root),
		"cache",
		"review-graph.json.gz",
	);
	expect(fs.existsSync(snapshot), `no persisted snapshot at ${snapshot}`).toBe(
		true,
	);
	clearReviewGraphWorkspaceCache();
}

beforeEach(() => {
	clearReviewGraphWorkspaceCache();
	resetDegradationLedger();
	previousDataDir = process.env.PILENS_DATA_DIR;
});

afterEach(() => {
	clearReviewGraphWorkspaceCache();
	_setReviewGraphContentDriftCapForTests();
	if (previousDataDir === undefined) delete process.env.PILENS_DATA_DIR;
	else process.env.PILENS_DATA_DIR = previousDataDir;
	for (const dir of dirs.splice(0)) removeTempDirSync(dir);
});

describe("module_report content drift (#1961 sibling)", () => {
	it("warns that the served graph's files moved on since the build", async () => {
		const { root, target } = makeProject();
		process.env.PILENS_DATA_DIR = path.join(root, "data");
		await persistSnapshot(root);

		// A touch: identical bytes, `size:mtimeMs` moved. The served graph is a
		// pre-touch graph and the report must say so.
		fs.utimesSync(target, TOUCHED_MTIME_S, TOUCHED_MTIME_S);

		const report = await moduleReport(target, root);
		expect(getCachedReviewGraph(root)).toBeDefined();
		const warning = report.warnings?.find((w) => w.includes("size or mtime"));
		expect(warning).toBeDefined();
		expect(warning).toContain("Graph is stale:");
		expect(warning).toContain("1 of 2 file signatures drifted");
	});

	it("emits no content-drift warning when the snapshot matches the files on disk", async () => {
		const { root, target } = makeProject();
		process.env.PILENS_DATA_DIR = path.join(root, "data");
		await persistSnapshot(root);

		const report = await moduleReport(target, root);
		expect(getCachedReviewGraph(root)).toBeDefined();
		expect(report.warnings?.some((w) => w.includes("size or mtime"))).not.toBe(
			true,
		);
	});

	it("renders the drift note as a WARNING and never under a fresh header", async () => {
		// F1: the header token and the note answer the same question, so a served
		// drift can never sit under `[fresh]`. The sentence is the SAME one
		// project_report renders (one producer), prefixed `WARNING: ` by this cell.
		const { root, target } = makeProject();
		process.env.PILENS_DATA_DIR = path.join(root, "data");
		await persistSnapshot(root);

		fs.utimesSync(target, TOUCHED_MTIME_S, TOUCHED_MTIME_S);

		const report = await moduleReport(target, root);
		const note = report.warnings?.find((w) => w.startsWith("Graph is stale:"));
		expect(note, "module_report emitted no drift note").toBeDefined();
		expect(report.staleness).toBe("stale");

		const text = renderCompactModuleReport(report);
		const header = text.split("\n")[0] ?? "";
		expect(text).toContain(`WARNING: ${note}`);
		expect(header).not.toContain("[fresh]");
		expect(header).toContain("[stale]");
	});

	it("warns that the served snapshot is unverified when the sweep capped clean", async () => {
		// S4, state 3 on module_report's surface: the sweep stopped early and
		// found nothing in the prefix, so the snapshot is neither verified fresh
		// nor known stale. Silence here would be the same defect the change fixes.
		const { root, target } = makeProject();
		process.env.PILENS_DATA_DIR = path.join(root, "data");
		await persistSnapshot(root);

		_setReviewGraphContentDriftCapForTests(1);
		const report = await moduleReport(target, root);
		const warning = report.warnings?.find((w) => w.includes("not compared"));
		expect(
			warning,
			"module_report said nothing about the capped sweep",
		).toBeDefined();
		expect(warning).toContain("1 of");
		expect(warning).not.toContain("Graph is stale");
	});
});
