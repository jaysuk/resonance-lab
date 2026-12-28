import { describe, expect, it } from "vitest";

import { checkHealth } from "../src/analysis/health";
import type { AccelCapture } from "../src/capture/csv";

function capture(fill: (i: number) => [number, number, number], n = 4000): AccelCapture {
	const channels = [new Float64Array(n), new Float64Array(n), new Float64Array(n)];
	for (let i = 0; i < n; i++) {
		fill(i).forEach((v, c) => { channels[c][i] = v; });
	}
	return { axes: ["X", "Y", "Z"], channels, samplingRate: 1000, overflows: 0 };
}

let seed = 7;
const noise = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed / 0x7fffffff - 0.5) * 0.02; };
const kinds = (c: AccelCapture, drift = true) => checkHealth(c, { checkDrift: drift }).map((i) => `${i.kind}${i.axis ?? ""}`);

describe("recording health", () => {
	it("passes a healthy vibrating recording", () => {
		expect(kinds(capture((i) => [0.5 * Math.sin(i / 3) + noise(), noise(), 1 + noise()]))).toEqual([]);
	});

	it("reports a dead channel", () => {
		expect(kinds(capture(() => [0, noise(), 1 + noise()]))).toEqual(["flatX"]);
	});

	it("reports clipping", () => {
		expect(kinds(capture((i) => [Math.max(-2, Math.min(2, 3 * Math.sin(i / 3) + noise())), noise(), 1 + noise()]))).toEqual(["clippedX"]);
	});

	it("reports gravity far from 1 g", () => {
		expect(kinds(capture(() => [noise(), noise(), 0.25 + noise()]))).toEqual(["gravity"]);
	});

	it("reports a reading that wanders, only when asked to", () => {
		const wandering = capture((i) => [0.3 * Math.sin((2 * Math.PI * i) / 4000) + noise(), noise(), 1 + 0.1 * Math.sin((2 * Math.PI * i) / 3000) + noise()]);
		expect(kinds(wandering)).toEqual(["drift"]);
		expect(kinds(wandering, false)).toEqual([]);
	});

	it("says nothing about a handful of samples, and flags non-numbers", () => {
		expect(kinds(capture(() => [0, 0, 0], 50))).toEqual([]);
		expect(kinds(capture((i) => [i === 3 ? NaN : noise(), noise(), 1]))).toEqual(["invalid"]);
	});
});
