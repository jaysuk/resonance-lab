import { afterEach, describe, expect, it, vi } from "vitest";

import { isIsolated, loadSavedResults, makeSavedResult, overlayResults, type ResultSnapshot } from "../src/analysis/savedResults";

const snapshot = (labels: Array<number>, data: Array<number>): ResultSnapshot => ({
	kind: "spectrum", xTitle: "Hz", yTitle: "v", labels, series: [{ label: "X axis", data }], notes: ["peak"],
});

afterEach(() => vi.unstubAllGlobals());

describe("saved results", () => {
	it("overlays two results with different grids, without inventing values outside either range", () => {
		const before = makeSavedResult(snapshot([10, 20, 30], [1, 2, 3]), "before");
		const after = makeSavedResult(snapshot([15, 25], [10, 20]), "after");
		const both = overlayResults(before, after);
		expect(both.labels).toEqual([10, 15, 20, 25, 30]);
		expect(both.series[0]).toMatchObject({ label: "before: X axis", data: [1, 1.5, 2, 2.5, 3], dash: false });
		expect(both.series[1].data).toEqual([NaN, 10, 15, 20, NaN]);
		expect(both.series[1].dash).toBe(true);
	});

	it("keeps a gap a gap after a trip through storage", () => {
		const saved = JSON.parse(JSON.stringify(makeSavedResult(snapshot([10, 20], [NaN, 2]), "gappy")));
		expect(overlayResults(saved, saved).series[0].data[0]).toBeNaN();
	});

	it("keeps measured points that sit between gaps, as in a motor sweep", () => {
		const before = makeSavedResult(snapshot([10, 20, 30], [NaN, 2, NaN]), "before");
		const after = makeSavedResult(snapshot([10, 25, 30], [5, NaN, 7]), "after");
		const both = overlayResults(before, after);
		expect(both.labels).toEqual([10, 20, 25, 30]);
		expect(both.series[0].data).toEqual([NaN, 2, NaN, NaN]);
		expect(both.series[1].data).toEqual([5, NaN, NaN, 7]);
		expect(isIsolated(both.series[0].data, 1)).toBe(true);
		expect(isIsolated([1, 2, NaN], 1)).toBe(false);
	});

	it("skips damaged entries in storage and keeps the good ones", () => {
		const good = makeSavedResult(snapshot([10], [1]), "good");
		vi.stubGlobal("localStorage", { getItem: () => JSON.stringify([null, { id: "x" }, good]) });
		expect(loadSavedResults().map((r) => r.name)).toEqual(["good"]);
	});
});
