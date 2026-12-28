import { describe, expect, it } from "vitest";

import { analyzeAxisBurst, solveOrientation, type BurstResult } from "../src/analysis/axesMap";
import { analyseCapture, combinedRecommendation, refitAnalysis, worstCaseAnalysis } from "../src/analysis/pipeline";
import { estimateSmoothing, findBestShaper } from "../src/analysis/recommend";
import { SHAPERS } from "../src/analysis/shapers";
import { compareBelts } from "../src/analysis/belts";
import type { AccelCapture } from "../src/capture/csv";

const burst = (channel: string, sign: 1 | -1 = 1, extra: Partial<BurstResult> = {}): BurstResult =>
	({ channel, sign, coupling: 0.1, dc: [0, 0, 1], moved: true, strength: 1, ...extra });
const up = { channel: "Z", sign: 1 as const };

/** A second-order resonator driven by a 1 Hz/s sweep, as the accelerometer would record it. */
function resonance(f0: number, zeta: number, fs = 1344): AccelCapture {
	const sweep = 130;
	const n = Math.floor((sweep + 2) * fs);
	const x = new Float64Array(n);
	const w = 2 * Math.PI * f0;
	const dt = 1 / fs / 8;
	let y = 0;
	let v = 0;
	for (let i = 0; i < n * 8; i++) {
		const t = i * dt;
		const u = t < sweep ? 0.05 * Math.sin(2 * Math.PI * (5 * t + 0.5 * t * t)) : 0;
		v += (w * w * (u - y) - 2 * zeta * w * v) * dt;
		y += v * dt;
		if (i % 8 === 0) {
			x[i / 8] = y;
		}
	}
	return { axes: ["X"], channels: [x], samplingRate: fs, overflows: 0 };
}

describe("orientation solver refuses what it can't trust", () => {
	it("rejects a mirrored reading", () => {
		const sol = solveOrientation({ X: burst("X"), Y: burst("Y", -1) }, up);
		expect(sol.iParam).toBeNull();
		expect(sol.issues).toEqual([{ kind: "mirrored" }]);
	});

	it("rejects a horizontal move read on the vertical channel", () => {
		const sol = solveOrientation({ X: burst("Z"), Y: burst("Y") }, up);
		expect(sol.iParam).toBeNull();
		expect(sol.issues).toEqual([{ kind: "vertical", axis: "X" }]);
	});

	it("completes one unseen axis from the other move and gravity, and says so", () => {
		const sol = solveOrientation({ X: burst("X"), Y: burst("X", 1, { moved: false }) }, up);
		expect(sol.iParam).toBe("20");
		expect(sol.issues).toEqual([{ kind: "derived", axis: "Y" }]);
	});

	it("gives no answer when neither move was seen", () => {
		const still = burst("X", 1, { moved: false });
		expect(solveOrientation({ X: still, Y: still }, up).iParam).toBeNull();
	});

	it("does not see motion in sensor noise", () => {
		let seed = 1;
		const noise = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed / 0x7fffffff - 0.5) * 0.02; };
		const channels = [0, 0, 1].map((dc) => Float64Array.from({ length: 1000 }, () => dc + noise()));
		expect(analyzeAxisBurst({ axes: ["X", "Y", "Z"], channels, samplingRate: 1344, overflows: 0 }).moved).toBe(false);
	});
});

describe("damping, smoothing and search range", () => {
	it("reads a lightly damped resonance much closer to its real ratio", () => {
		const zeta = analyseCapture(resonance(40, 0.05), { minFreq: 5, maxFreq: 135 }).peaks[0].dampingRatio!;
		expect(zeta).toBeGreaterThan(0.04);
		expect(zeta).toBeLessThan(0.06);
	});

	it("keeps the coarse ratio when the finer reading is too sharp to be used", () => {
		// 0.012 reads below the plausible floor with the long window; falling back to the generic 0.1
		// would be much further from the truth than the coarse estimate.
		const analysis = analyseCapture(resonance(55, 0.012), { minFreq: 5, maxFreq: 135 });
		expect(analysis.peaks[0].dampingRatio).toBeGreaterThanOrEqual(0.02);
		expect(analysis.recommendation!.best.dampingRatio).toBeLessThan(0.05);
	});

	it("makes the corner speed matter to the smoothing penalty", () => {
		const shaper = SHAPERS[0].init(50, 0.1);
		expect(estimateSmoothing(shaper, 5000, 50)).toBeGreaterThan(estimateSmoothing(shaper, 5000, 5) * 1.5);
	});

	it("searches past 150 Hz when the band does, and says when it hits the top", () => {
		const freqs = Float64Array.from({ length: 401 }, (_, i) => i / 2);
		const psd = freqs.map((f) => Math.exp(-(((f - 190) / 3) ** 2)));
		const wide = findBestShaper(freqs, psd, { maxFreq: 180 })!.best;
		expect(wide.freq).toBeGreaterThan(150);
		expect(wide.atSearchLimit).toBe(true);
		expect(findBestShaper(freqs, psd)!.best.freq).toBeLessThanOrEqual(150);
	});
});

describe("re-fit, combined fit and test positions", () => {
	const a = () => analyseCapture(resonance(40, 0.05), { minFreq: 5, maxFreq: 135 });
	const b = () => analyseCapture(resonance(62, 0.05), { minFreq: 5, maxFreq: 135 });

	it("re-fits with a typed damping ratio, without the recording", () => {
		const again = refitAnalysis(a(), 0.15);
		expect(again.recommendation!.best.dampingRatio).toBe(0.15);
		expect(refitAnalysis(again, undefined).recommendation!.best.dampingRatio).toBeLessThan(0.07);
	});

	it("includes the measured damping ratio in the combined worst case", () => {
		const entries = [{ axis: "X", analysis: a() }, { axis: "Y", analysis: b() }];
		const best = combinedRecommendation(entries)!.best;
		const forced = combinedRecommendation(entries, { dampingRatio: 0.02 })!.best;
		expect(best.perAxis.map((p) => p.axis)).toEqual(["X", "Y"]);
		expect(forced.dampingRatio).toBe(0.02);
	});

	it("keeps both positions' resonances in the worst case", () => {
		const worst = worstCaseAnalysis([a(), b()]);
		const freqs = worst.peaks.slice(0, 2).map((p) => Math.round(p.freq));
		expect(Math.min(...freqs)).toBeLessThan(43);
		expect(Math.max(...freqs)).toBeGreaterThan(59);
	});
});

describe("belt peak pairing", () => {
	it("pairs close peaks and lists the range where one belt is stronger", () => {
		const out = compareBelts(resonance(40, 0.05), resonance(46, 0.05), 100, 15);
		expect(out.peakPairs[0].freqA).toBeCloseTo(40, -1);
		expect(out.peakPairs[0].freqB).toBeCloseTo(46, -1);
		expect(out.imbalance.map((r) => r.louder)).toContain("A");
		expect(out.imbalance.map((r) => r.louder)).toContain("B");
	});
});
