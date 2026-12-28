import { describe, expect, it } from "vitest";

import { makeSavedResult, overlayResults, type ResultSnapshot } from "../src/analysis/savedResults";

const snapshot = (labels: Array<number>, data: Array<number>): ResultSnapshot => ({
	kind: "spectrum", xTitle: "Hz", yTitle: "v", labels, series: [{ label: "X axis", data }], notes: ["peak"],
});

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
});
