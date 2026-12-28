/**
 * Belt comparison for CoreXY-style machines: excite each belt with the same diagonal sweep, then
 * compare the two spectra. Well-matched belts produce near-identical curves; a tension imbalance
 * shifts/scales one curve while keeping its shape; a mechanical fault (bad bearing, rubbing path)
 * changes the shape itself.
 */
import { parseAccelCsv, type AccelCapture } from "../capture/csv";
import { checkHealth, type HealthIssue } from "./health";
import { findPeaks, type ResonancePeak } from "./peaks";
import { welchPsd } from "./spectrum";

export type BeltVerdict = "matched" | "tension" | "mismatch";

export interface BeltComparison {
	freqs: Float64Array;
	psdA: Float64Array;
	psdB: Float64Array;
	/** Shape similarity of the two spectra (Pearson correlation, 0..1 clamped). */
	similarity: number;
	/** Total vibration energy ratio A/B (1 = balanced; far from 1 = tension imbalance). */
	energyRatio: number;
	peakA: number;
	peakB: number;
	verdict: BeltVerdict;
	/** Main peaks of the two belts matched up by frequency; one side is null for a peak only one belt has. */
	peakPairs: Array<BeltPeakPair>;
	/** Frequency ranges where one belt vibrates far more than the other. */
	imbalance: Array<BeltImbalance>;
	/** Recording problems, per belt. */
	health: Array<HealthIssue & { belt: "A" | "B" }>;
}

export interface BeltPeakPair {
	freqA: number | null;
	freqB: number | null;
}

export interface BeltImbalance {
	from: number;
	to: number;
	louder: "A" | "B";
	/** Power of the louder belt over the other, across the range. */
	ratio: number;
}

/** Peaks further apart than this (Hz) are not the same resonance. */
const PAIR_LIMIT_HZ = 10;
const IMBALANCE_WINDOW_HZ = 5;

/** Match each belt's main peaks, closest pairs first, so one outlier can't steal another's partner. */
function pairPeaks(a: Array<ResonancePeak>, b: Array<ResonancePeak>): Array<BeltPeakPair> {
	const candidates = a.flatMap((pa) => b.map((pb) => ({ pa, pb, gap: Math.abs(pa.freq - pb.freq) })))
		.filter((c) => c.gap <= PAIR_LIMIT_HZ)
		.sort((x, y) => x.gap - y.gap);
	const used = new Set<ResonancePeak>();
	const pairs: Array<BeltPeakPair> = [];
	for (const c of candidates) {
		if (!used.has(c.pa) && !used.has(c.pb)) {
			used.add(c.pa).add(c.pb);
			pairs.push({ freqA: c.pa.freq, freqB: c.pb.freq });
		}
	}
	pairs.push(...a.filter((p) => !used.has(p)).map((p) => ({ freqA: p.freq, freqB: null })));
	pairs.push(...b.filter((p) => !used.has(p)).map((p) => ({ freqA: null, freqB: p.freq })));
	return pairs.sort((x, y) => (x.freqA ?? x.freqB!) - (y.freqA ?? y.freqB!));
}

/** Windows where one belt carries at least twice the other's power, merged into ranges. */
function findImbalance(freqs: Float64Array, a: Float64Array, b: Float64Array, n: number): Array<BeltImbalance> {
	const windows: Array<{ from: number; to: number; a: number; b: number }> = [];
	for (let i = 0; i < n; i++) {
		let w = windows[windows.length - 1];
		if (!w || freqs[i] >= w.from + IMBALANCE_WINDOW_HZ) {
			w = { from: freqs[i], to: freqs[i], a: 0, b: 0 };
			windows.push(w);
		}
		w.to = freqs[i];
		w.a += a[i];
		w.b += b[i];
	}
	// Ignore windows with next to nothing in them: a ratio of two noise floors means nothing.
	const floor = windows.reduce((max, w) => Math.max(max, w.a, w.b), 0) * 0.05;
	const ranges: Array<{ from: number; to: number; louder: "A" | "B"; a: number; b: number }> = [];
	let previous = -2;
	windows.forEach((w, i) => {
		if (Math.max(w.a, w.b) <= floor || Math.max(w.a, w.b) < 2 * Math.min(w.a, w.b)) {
			return;
		}
		const louder = w.a > w.b ? "A" : "B";
		const last = ranges[ranges.length - 1];
		if (last && previous === i - 1 && last.louder === louder) {
			last.to = w.to;
			last.a += w.a;
			last.b += w.b;
		} else {
			ranges.push({ from: w.from, to: w.to, louder, a: w.a, b: w.b });
		}
		previous = i;
	});
	return ranges.map((r) => ({
		from: r.from, to: r.to, louder: r.louder,
		ratio: r.louder === "A" ? r.a / Math.max(r.b, 1e-30) : r.b / Math.max(r.a, 1e-30),
	}));
}

function bandOf(capture: AccelCapture, minFreq: number, maxFreq: number): { freqs: Float64Array; psd: Float64Array } {
	const { freqs, psdSum } = welchPsd(capture.channels, capture.samplingRate);
	let lo = 0;
	while (lo < freqs.length && freqs[lo] < minFreq) {
		lo++;
	}
	let hi = lo;
	while (hi < freqs.length && freqs[hi] <= maxFreq) {
		hi++;
	}
	return { freqs: freqs.slice(lo, hi), psd: psdSum.slice(lo, hi) };
}

/** Linear resample of (xs, ys) onto the target xs grid. */
function resample(xs: Float64Array, ys: Float64Array, target: Float64Array): Float64Array {
	const out = new Float64Array(target.length);
	let j = 0;
	for (let i = 0; i < target.length; i++) {
		const x = target[i];
		while (j < xs.length - 2 && xs[j + 1] < x) {
			j++;
		}
		const x0 = xs[j];
		const x1 = xs[j + 1] ?? x0;
		const t = x1 > x0 ? Math.min(1, Math.max(0, (x - x0) / (x1 - x0))) : 0;
		out[i] = ys[j] + t * ((ys[j + 1] ?? ys[j]) - ys[j]);
	}
	return out;
}

export function compareBelts(a: AccelCapture, b: AccelCapture, maxFreq = 200, minFreq = 0): BeltComparison {
	// Restrict to the (caller-supplied) swept band first, mainly so the chart doesn't stretch across
	// empty spectrum outside it - the hump-only restriction below handles shape-similarity accuracy.
	const A = bandOf(a, minFreq, maxFreq);
	const Braw = bandOf(b, minFreq, maxFreq);
	const psdB = a.samplingRate === b.samplingRate ? Braw.psd : resample(Braw.freqs, Braw.psd, A.freqs);
	const n = Math.min(A.psd.length, psdB.length);

	// The requested band (minFreq/maxFreq, chart margin included) is usually wider than where either
	// belt actually responds - both curves sit flat near zero before the sweep excites the machine's
	// resonances and after it passes them. Correlating that flat, near-identical silence alongside the
	// real hump inflates the shape-similarity score without saying anything about how well the belts
	// actually match, so restrict the correlation to the hump itself: wherever EITHER belt clears 5%
	// of the combined peak (same "significant" threshold `findPeaks` uses), from its first crossing to
	// its last. energyRatio and the reported peaks still use the full requested band unchanged.
	let combinedMax = 0;
	for (let i = 0; i < n; i++) {
		const c = A.psd[i] + psdB[i];
		if (c > combinedMax) {
			combinedMax = c;
		}
	}
	const humpFloor = combinedMax * 0.05;
	let humpLo = 0;
	let humpHi = n - 1;
	if (combinedMax > 0) {
		while (humpLo < n && A.psd[humpLo] + psdB[humpLo] < humpFloor) {
			humpLo++;
		}
		while (humpHi > humpLo && A.psd[humpHi] + psdB[humpHi] < humpFloor) {
			humpHi--;
		}
	}

	// Pearson correlation = shape similarity independent of overall amplitude, computed over the hump only.
	let ma = 0;
	let mb = 0;
	for (let i = humpLo; i <= humpHi; i++) {
		ma += A.psd[i];
		mb += psdB[i];
	}
	const humpN = humpHi - humpLo + 1;
	ma /= humpN;
	mb /= humpN;
	let cov = 0;
	let va = 0;
	let vb = 0;
	for (let i = humpLo; i <= humpHi; i++) {
		const da = A.psd[i] - ma;
		const db = psdB[i] - mb;
		cov += da * db;
		va += da * da;
		vb += db * db;
	}
	const similarity = va > 0 && vb > 0 ? Math.max(0, cov / Math.sqrt(va * vb)) : 0;

	// energyRatio deliberately still uses the FULL requested band (not just the hump): it's a simple
	// mean ratio, not a correlation, so the near-zero region outside the hump barely moves it either
	// way - and keeping it on the full band means a shifted/narrowed hump on one belt (a real fault)
	// still shows up as an amplitude imbalance rather than being cropped away with the silence.
	let fullMa = 0;
	let fullMb = 0;
	for (let i = 0; i < n; i++) {
		fullMa += A.psd[i];
		fullMb += psdB[i];
	}
	fullMa /= n;
	fullMb /= n;
	const energyRatio = fullMb > 0 ? fullMa / fullMb : 1;

	const peaksA = findPeaks(A.freqs, A.psd);
	const peaksB = findPeaks(A.freqs, psdB);
	const peakA = peaksA[0]?.freq ?? 0;
	const peakB = peaksB[0]?.freq ?? 0;

	// A high shape correlation already implies the peaks line up; an extra single-dominant-peak
	// proximity gate is brittle on multi-peak plateaus (the two belts can pick different sub-peaks
	// of the same shared ridge) and would wrongly demote a clearly-matched pair to "tension".
	const balanced = energyRatio >= 0.7 && energyRatio <= 1.4;
	const verdict: BeltVerdict = similarity >= 0.8 && balanced
		? "matched"
		: similarity >= 0.6
			? "tension"
			: "mismatch";

	const main = (peaks: Array<ResonancePeak>) => peaks.filter((p) => p.relative >= 0.1).slice(0, 5);
	const health = ([["A", a], ["B", b]] as const).flatMap(([belt, capture]) => (
		checkHealth(capture, { checkDrift: true }).map((issue) => ({ ...issue, belt }))));

	return {
		freqs: A.freqs, psdA: A.psd, psdB, similarity, energyRatio, peakA, peakB, verdict,
		peakPairs: pairPeaks(main(peaksA), main(peaksB)),
		imbalance: findImbalance(A.freqs, A.psd, psdB, n),
		health,
	};
}

/** Convenience: compare straight from two capture CSV texts. */
export function compareBeltCsvs(csvA: string, csvB: string, maxFreq = 200, minFreq = 0): BeltComparison {
	return compareBelts(parseAccelCsv(csvA), parseAccelCsv(csvB), maxFreq, minFreq);
}
