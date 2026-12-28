import { ref } from "vue";
import { afterEach, describe, expect, it } from "vitest";

import { analyseCapture } from "../src/analysis/pipeline";
import type { AccelCapture } from "../src/capture/csv";
import type { HostAdapter } from "../src/core/host";
import { useResonanceLab } from "../src/core/useResonanceLab";
import { lastResult, method, multiResults, selectedAxes } from "../src/state";

/** A 45 Hz ring sampled at `fs`. */
function ring(fs: number): AccelCapture {
	const x = Float64Array.from({ length: fs * 4 }, (_, i) => {
		const t = i / fs;
		return Math.exp(-8 * (t % 0.5)) * Math.sin(2 * Math.PI * 45 * t);
	});
	return { axes: ["X"], channels: [x], samplingRate: fs, overflows: 0 };
}
const axisResult = (axis: string, fs: number) => ({ axis, analysis: analyseCapture(ring(fs), { minFreq: 5, maxFreq: 135 }), capture: ring(fs) });

const axes = ["X", "Y"].map((letter) => ({ letter, min: 0, max: 300, visible: true, homed: true }));
function lab() {
	const sent: Array<string> = [];
	const model = { boards: [{ shortName: "MB6HC", accelerometer: { points: 0, runs: 0 } }], move: { axes } };
	const connected = ref(true);
	const host = {
		model: () => model, isConnected: () => connected.value, t: (key: string) => key, notify: () => {},
		sendCode: async (code: string) => { sent.push(code); return ""; },
		upload: async () => {}, download: async () => "", delete: async () => {}, makeDirectory: async () => {}, getFileList: async () => [],
	} as unknown as HostAdapter;
	return { sent, page: useResonanceLab(host) };
}

afterEach(() => {
	multiResults.value = [];
	lastResult.value = null;
	method.value = "sweep";
	selectedAxes.value = ["X"];
});

describe("results on screen", () => {
	it("lines up axes measured at different sampling rates", () => {
		const { page } = lab();
		multiResults.value = [axisResult("X", 1000), axisResult("Y", 1600)];
		const chart = page.multiChart.value!;
		for (const s of chart.series) {
			const peak = chart.labels[s.data.indexOf(Math.max(...s.data))];
			expect(Math.abs(peak - 45)).toBeLessThan(2);
		}
	});

	it("leaves nothing to save after switching task, even after verifying every axis", () => {
		const { page } = lab();
		multiResults.value = [axisResult("X", 1000), axisResult("Y", 1000)];
		page.multiVerifyResult.value = {
			shaper: { name: "mzv", freq: 45, dampingRatio: 0.1 },
			perAxis: [{ axis: "X", reduction: 0.9, labels: [10, 20], beforeData: [1, 2], afterData: [0, 0] }],
		} as unknown as typeof page.multiVerifyResult.value;
		expect(page.canSaveResult.value).toBe(true);
		page.selectTask("belts");
		expect(page.canSaveResult.value).toBe(false);
	});

	it("refuses a test position outside the machine before sweeping anything", async () => {
		const { page, sent } = lab();
		method.value = "sweep";
		page.adv.value.positionMode = "custom";
		page.adv.value.customPositions = "100,100\n400,100";
		await page.measure();
		expect(page.error.value).toContain("positions.outside");
		expect(sent.some((c) => c.includes("M956") || c.includes("M98"))).toBe(false);
	});

	it("only suggests raising End when the sweep could go higher", () => {
		const { page } = lab();
		const analysis = analyseCapture(ring(1000));
		analysis.recommendation!.best.atSearchLimit = true;
		const show = (maxFreq: number | undefined) => {
			lastResult.value = { axis: "X", when: new Date(), source: "", analysis: { ...analysis, fitOptions: { maxFreq } } };
			page.overlay.value = analysis.recommendation!.best.name;
			return page.searchLimitWarning.value;
		};
		expect(show(135)).toContain("atLimit");
		expect(show(200)).toContain("atCeiling");
		expect(show(undefined)).toContain("atCeiling");
	});
});
