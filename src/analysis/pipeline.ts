/**
 * One call from raw capture to verdict: parse -> PSD -> normalise -> peaks -> shaper
 * recommendation. This is the seam the UI consumes; everything below it is pure and tested.
 */
import { type AccelCapture } from "../capture/csv";
import { checkHealth, uniqueIssues, type HealthIssue, type HealthOptions } from "./health";
import { estimateDampingAt, findPeaks, type ResonancePeak } from "./peaks";
import {
	findBestShaper, findBestShaperCombined, MAX_FREQ, normalizeToFrequencies, TEST_DAMPING_RATIOS,
	type CombinedRecommendationResult, type FitOptions, type RecommendationResult,
} from "./recommend";
import { welchPsd, type PsdResult } from "./spectrum";

export interface CaptureAnalysis {
	/** Raw spectral estimate (per channel + sum). */
	spectrum: PsdResult;
	/** Frequency-normalised sum PSD the recommendation ran on. */
	normalized: Float64Array;
	/** Significant resonance peaks, strongest first (with damping estimates where resolvable). */
	peaks: Array<ResonancePeak>;
	/** Shaper recommendation, or null when the spectrum is empty/flat. */
	recommendation: RecommendationResult | null;
	/** Echo of capture health for the UI. */
	samplingRate: number;
	overflows: number;
	sampleCount: number;
	/** Signs that the recording itself can't be trusted (see ./health). */
	health: Array<HealthIssue>;
	/** What the fit was run with, so it can be repeated without the recording. */
	fitOptions: AnalyseOptions;
}

export interface AnalyseOptions {
	/** Lower bound of the band peaks/fitting consider (Hz). Default: 0 (no floor). */
	minFreq?: number;
	maxFreq?: number;
	/** Overrides the measured damping ratio. */
	dampingRatio?: number;
	scv?: number;
}

/** Damping ratios outside this range are more likely a bad estimate than a real machine. */
export function isPlausibleDamping(zeta: number | undefined): zeta is number {
	return zeta !== undefined && zeta >= 0.02 && zeta <= 0.3;
}

/** The band peaks are searched in, and the peaks in it, on a normalised spectrum. */
function bandPeaks(freqs: ArrayLike<number>, normalized: ArrayLike<number>, options: AnalyseOptions): Array<ResonancePeak> {
	const minFreq = options.minFreq ?? 0;
	const maxFreq = options.maxFreq ?? MAX_FREQ;

	// Peaks are reported on the normalised curve restricted to the useful band. Peak detection is
	// relative to the curve's maximum, so a silent capture (FFT rounding dust ~1e-29) would still
	// "find" peaks - an absolute floor far below any real accelerometer noise filters that out.
	const SILENCE_FLOOR = 1e-12;
	const bandFreqs: Array<number> = [];
	const bandPsd: Array<number> = [];
	let bandMax = 0;
	for (let i = 0; i < freqs.length; i++) {
		if (freqs[i] >= minFreq && freqs[i] <= maxFreq) {
			bandFreqs.push(freqs[i]);
			bandPsd.push(normalized[i]);
			if (normalized[i] > bandMax) {
				bandMax = normalized[i];
			}
		}
	}
	return bandMax > SILENCE_FLOOR ? findPeaks(bandFreqs, bandPsd) : [];
}

/** Recordings at least this long are re-read with a longer window for their damping ratios. */
const FINE_DAMPING_MIN_SEC = 8;

/**
 * The 0.5 s analysis window is itself ~2-3 Hz wide, which reads a lightly damped resonance as far
 * more damped than it is - and that figure goes into M593. A 1 s window halves the error; where the
 * finer (noisier) curve can't resolve a peak, or reads it implausibly sharp (which the fit would throw
 * away in favour of the generic default), the coarse estimate stands.
 */
function refineDamping(capture: AccelCapture, peaks: Array<ResonancePeak>): void {
	const length = capture.channels[0]?.length ?? 0;
	if (peaks.length === 0 || length < capture.samplingRate * FINE_DAMPING_MIN_SEC) {
		return;
	}
	const fine = welchPsd(capture.channels, capture.samplingRate, 1);
	const curve = normalizeToFrequencies(fine.freqs, fine.psdSum);
	for (const peak of peaks) {
		let best = -1;
		for (let i = 1; i < curve.length - 1; i++) {
			if (Math.abs(fine.freqs[i] - peak.freq) <= 1.5 && (best < 0 || curve[i] > curve[best])) {
				best = i;
			}
		}
		const zeta = best > 0 ? estimateDampingAt(fine.freqs, curve, best) : undefined;
		if (isPlausibleDamping(zeta) && (peak.dampingRatio === undefined || zeta < peak.dampingRatio)) {
			peak.dampingRatio = zeta;
		}
	}
}

/**
 * The measured damping ratio of the dominant resonance is fed into the fit when it resolved - a
 * machine-specific ratio beats the generic default for shaper frequency selection - and is also added
 * to the worst-case test set, so the residual-vibration figure covers the machine's actual ζ and not
 * just the generic pessimistic bracket. A ratio the user typed takes its place.
 */
function fitOptionsFor(peak: ResonancePeak | undefined, options: AnalyseOptions): FitOptions {
	const measured = peak?.dampingRatio;
	const zeta = options.dampingRatio ?? (isPlausibleDamping(measured) ? measured : undefined);
	return {
		...options,
		dampingRatio: zeta,
		testDampingRatios: zeta !== undefined ? Array.from(new Set([...TEST_DAMPING_RATIOS, zeta])) : undefined,
	};
}

export function analyseCapture(capture: AccelCapture, options: AnalyseOptions = {}, health: HealthOptions = {}): CaptureAnalysis {
	const spectrum = welchPsd(capture.channels, capture.samplingRate);
	const normalized = normalizeToFrequencies(spectrum.freqs, spectrum.psdSum);
	const peaks = bandPeaks(spectrum.freqs, normalized, options);
	refineDamping(capture, peaks);

	return {
		spectrum,
		normalized,
		peaks,
		recommendation: peaks.length > 0 ? findBestShaper(spectrum.freqs, normalized, fitOptionsFor(peaks[0], options)) : null,
		samplingRate: capture.samplingRate,
		overflows: capture.overflows,
		sampleCount: capture.channels[0]?.length ?? 0,
		health: checkHealth(capture, health),
		fitOptions: options,
	};
}

/** Fit again with a different damping ratio (undefined = back to the measured one). No recording needed. */
export function refitAnalysis(analysis: CaptureAnalysis, dampingRatio: number | undefined): CaptureAnalysis {
	const fitOptions = { ...analysis.fitOptions, dampingRatio };
	return {
		...analysis,
		fitOptions,
		recommendation: analysis.peaks.length > 0
			? findBestShaper(analysis.spectrum.freqs, analysis.normalized, fitOptionsFor(analysis.peaks[0], fitOptions))
			: null,
	};
}

/**
 * One shaper for several spectra at once (axes, or axes on different accelerometers), worst case
 * governing. Null unless at least two have a resonance. The strongest measured peak's damping ratio
 * is the one used.
 */
export function combinedRecommendation(
	entries: Array<{ axis: string; analysis: CaptureAnalysis }>, options: AnalyseOptions = {},
): CombinedRecommendationResult | null {
	const withPeaks = entries.filter((e) => e.analysis.recommendation);
	if (withPeaks.length < 2) {
		return null;
	}
	let strongest: ResonancePeak | undefined;
	for (const e of withPeaks) {
		const p = e.analysis.peaks[0];
		if (p && (!strongest || p.power > strongest.power)) {
			strongest = p;
		}
	}
	return findBestShaperCombined(
		withPeaks.map((e) => ({ axis: e.axis, freqBins: e.analysis.spectrum.freqs, psd: e.analysis.normalized })),
		fitOptionsFor(strongest, options),
	);
}

/** `values` (on `from`) read off at each of `to`, linearly. Rates differ slightly between recordings. */
export function resample(from: Float64Array, values: Float64Array, to: Float64Array): Float64Array {
	let j = 0;
	return to.map((x) => {
		while (j < from.length - 2 && from[j + 1] < x) {
			j++;
		}
		const t = from[j + 1] > from[j] ? Math.min(1, Math.max(0, (x - from[j]) / (from[j + 1] - from[j]))) : 0;
		return values[j] + t * ((values[j + 1] ?? values[j]) - values[j]);
	});
}

/**
 * The worst case of several recordings of the same axis (different test positions): at every
 * frequency, the most vibration any of them showed, fitted as one spectrum.
 */
export function worstCaseAnalysis(analyses: Array<CaptureAnalysis>): CaptureAnalysis {
	const [first] = analyses;
	if (analyses.length === 1) {
		return first;
	}
	const freqs = first.spectrum.freqs;
	const envelope = (pick: (a: CaptureAnalysis) => Float64Array | undefined): Float64Array => {
		const curves = analyses.map((a) => {
			const curve = pick(a) ?? new Float64Array(a.spectrum.freqs.length);
			return resample(a.spectrum.freqs, curve, freqs);
		});
		return freqs.map((_, i) => curves.reduce((worst, c) => Math.max(worst, c[i]), 0));
	};
	const normalized = envelope((a) => a.normalized);
	const spectrum: PsdResult = {
		freqs,
		psd: first.spectrum.psd.map((_, c) => envelope((a) => a.spectrum.psd[c])),
		psdSum: envelope((a) => a.spectrum.psdSum),
	};
	const peaks = bandPeaks(freqs, normalized, first.fitOptions);
	// Read the damping off the single recording with the strongest resonance: on the envelope, a peak
	// that shifts between positions looks broader than any one of them.
	const strongest = analyses.reduce<ResonancePeak | undefined>((best, a) => (
		a.peaks[0] && (!best || a.peaks[0].power > best.power) ? a.peaks[0] : best), undefined);
	if (peaks[0]) {
		peaks[0].dampingRatio = strongest?.dampingRatio;
	}
	return {
		spectrum,
		normalized,
		peaks,
		recommendation: peaks.length > 0 ? findBestShaper(freqs, normalized, fitOptionsFor(peaks[0], first.fitOptions)) : null,
		samplingRate: first.samplingRate,
		overflows: analyses.reduce((sum, a) => sum + a.overflows, 0),
		sampleCount: analyses.reduce((sum, a) => sum + a.sampleCount, 0),
		health: uniqueIssues(analyses.flatMap((a) => a.health)),
		fitOptions: first.fitOptions,
	};
}
