/**
 * Is this recording fit to draw conclusions from? A loose cable, a sensor at the end of its range or
 * one that isn't bolted down still produces a perfectly well-formed file, and a confident verdict.
 * These checks look for the signatures of each, so the page can say so beside the result.
 */
import { type AccelCapture } from "../capture/csv";

export type HealthKind =
	/** A channel that never changes: unplugged, wrong wiring, or dead. */
	| "flat"
	/** A channel pinned at its end stop: the vibration was larger than the sensor's range. */
	| "clipped"
	/** At-rest magnitude far from 1 g: wrong resolution, faulty chip, or a damaged connection. */
	| "gravity"
	/** The slow (sub-2 Hz) part of the reading wandered: the sensor is moving on its mount. */
	| "drift"
	/** Rows that aren't numbers. */
	| "invalid";

export interface HealthIssue {
	kind: HealthKind;
	/** Channel concerned, for the per-channel checks. */
	axis?: string;
}

export interface HealthOptions {
	/** Only meaningful when the sensor should stay put on average (swept and fixed excitation). */
	checkDrift?: boolean;
}

/** Too few samples to judge anything (the rate probe, a test stub). */
const MIN_SAMPLES = 100;
/** Peak-to-peak (g) below which a channel is not reading at all - real sensor noise is far larger. */
const FLAT_RANGE_G = 1e-3;
/** A channel only counts as clipped when its end stop is at least this far out (g). */
const CLIP_MIN_G = 1.5;
/** Fraction of samples sitting exactly on an end stop that means clipping. */
const CLIP_FRACTION = 0.01;
const GRAVITY_TOLERANCE = 0.2;
const DRIFT_WINDOW_SEC = 0.5;
/** Spread of the window-averaged magnitude, relative to its mean, that means the sensor is shifting. */
const DRIFT_LIMIT = 0.03;

function channelIssues(data: ArrayLike<number>, axis: string): Array<HealthIssue> {
	let min = Infinity;
	let max = -Infinity;
	for (let i = 0; i < data.length; i++) {
		if (data[i] < min) {
			min = data[i];
		}
		if (data[i] > max) {
			max = data[i];
		}
	}
	if (max - min < FLAT_RANGE_G) {
		return [{ kind: "flat", axis }];
	}
	const distinct = new Set<number>();
	let atMin = 0;
	let atMax = 0;
	for (let i = 0; i < data.length; i++) {
		atMin += data[i] === min ? 1 : 0;
		atMax += data[i] === max ? 1 : 0;
		if (distinct.size <= 20) {
			distinct.add(data[i]);
		}
	}
	const limit = data.length * CLIP_FRACTION;
	const clipped = distinct.size > 20 && ((atMax >= limit && max >= CLIP_MIN_G) || (atMin >= limit && min <= -CLIP_MIN_G));
	return clipped ? [{ kind: "clipped", axis }] : [];
}

/** Magnitude of the per-window mean vector, window by window. */
function windowMagnitudes(channels: Array<ArrayLike<number>>, size: number): Array<number> {
	const out: Array<number> = [];
	for (let from = 0; from + size <= channels[0].length; from += size) {
		let squared = 0;
		for (const ch of channels) {
			let sum = 0;
			for (let i = from; i < from + size; i++) {
				sum += ch[i];
			}
			squared += (sum / size) ** 2;
		}
		out.push(Math.sqrt(squared));
	}
	return out;
}

export function checkHealth(capture: AccelCapture, options: HealthOptions = {}): Array<HealthIssue> {
	const { channels, axes, samplingRate } = capture;
	const n = channels[0]?.length ?? 0;
	if (n < MIN_SAMPLES) {
		return [];
	}
	if (channels.some((ch) => !ch.every((v) => Number.isFinite(v)))) {
		return [{ kind: "invalid" }];
	}
	const issues: Array<HealthIssue> = [];
	channels.forEach((ch, i) => issues.push(...channelIssues(ch, axes[i] ?? String(i))));

	// Gravity and drift need all three axes to form a vector.
	if (channels.length >= 3) {
		const [magnitude] = windowMagnitudes(channels, n);
		if (Math.abs(magnitude - 1) > GRAVITY_TOLERANCE) {
			issues.push({ kind: "gravity" });
		}
		const size = Math.round(samplingRate * DRIFT_WINDOW_SEC);
		if (options.checkDrift && size > 0 && n >= size * 4) {
			const windows = windowMagnitudes(channels, size);
			const mean = windows.reduce((a, b) => a + b, 0) / windows.length;
			const variance = windows.reduce((a, b) => a + (b - mean) ** 2, 0) / windows.length;
			if (mean > 0 && Math.sqrt(variance) / mean > DRIFT_LIMIT) {
				issues.push({ kind: "drift" });
			}
		}
	}
	return issues;
}

/** The same issue from several recordings, listed once. */
export function uniqueIssues(issues: Array<HealthIssue>): Array<HealthIssue> {
	const seen = new Map(issues.map((i) => [`${i.kind}|${i.axis ?? ""}`, i]));
	return [...seen.values()];
}
