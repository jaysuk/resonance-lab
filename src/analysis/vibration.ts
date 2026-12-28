/**
 * Vibration profile: how much the machine vibrates at each travel speed. Constant-speed moves are
 * recorded per speed point; the per-point vibration energy curve exposes problem speed ranges
 * (motor resonances, frame modes) that show up as surface artefacts - so users can route their
 * print speeds around them.
 */
import { type AccelCapture } from "../capture/csv";
import { checkHealth, uniqueIssues, type HealthIssue } from "./health";
import { welchPsd, welchSegmentLength } from "./spectrum";

export interface SpeedPoint {
	/** Travel speed (mm/s). */
	speed: number;
	/** Mean vibration power in the analysis band (relative units). The worst direction's, if several. */
	energy: number;
}

export interface SpeedRange {
	from: number;
	to: number;
}

export interface VibrationProfile {
	points: Array<SpeedPoint>;
	/** Median energy across points (the baseline "this machine's normal"). */
	median: number;
	/** Points whose energy exceeds 2x the median, worst first - the speeds to avoid. */
	problems: Array<SpeedPoint>;
	/** Points at or below the median - safe speed suggestions. */
	quietest: Array<SpeedPoint>;
	/** Runs of neighbouring tested speeds that all stay close to the baseline or below it. */
	goodRanges: Array<SpeedRange>;
	/** Per direction (e.g. each motor on CoreXY), energies in the order of `points`. */
	directions: Array<{ label: string; energies: Array<number> }>;
	health: Array<HealthIssue>;
}

export interface SpeedEntry {
	speed: number;
	capture: AccelCapture;
	/** Which direction this pass moved in, when more than one is measured. */
	direction?: string;
}

/** A speed this much above the median still counts as fine to print at. */
const GOOD_LIMIT = 1.25;

/** Longest analysis window (s) that the capture can fill - a padded one would read low. */
function windowFor(samples: number, samplingRate: number): number {
	let size = welchSegmentLength(samplingRate);
	while (size > 64 && size > samples) {
		size /= 2;
	}
	return size / samplingRate;
}

/** Vibration energy of one capture: mean PSD over the band (5..maxFreq Hz). */
export function captureEnergy(capture: AccelCapture, maxFreq = 200): number {
	const window = windowFor(capture.channels[0]?.length ?? 0, capture.samplingRate);
	const { freqs, psdSum } = welchPsd(capture.channels, capture.samplingRate, window);
	let sum = 0;
	let n = 0;
	for (let i = 0; i < freqs.length; i++) {
		if (freqs[i] >= 5 && freqs[i] <= maxFreq) {
			sum += psdSum[i];
			n++;
		}
	}
	return n > 0 ? sum / n : 0;
}

export function buildVibrationProfile(entries: Array<SpeedEntry>, maxFreq = 200): VibrationProfile {
	const measured = entries.map((e) => ({ speed: e.speed, direction: e.direction ?? "", energy: captureEnergy(e.capture, maxFreq) }));
	const speeds = [...new Set(measured.map((m) => m.speed))].sort((a, b) => a - b);
	const points = speeds.map((speed) => ({
		speed,
		energy: measured.reduce((worst, m) => (m.speed === speed ? Math.max(worst, m.energy) : worst), 0),
	}));
	const directions = [...new Set(measured.map((m) => m.direction))].map((label) => ({
		label,
		energies: speeds.map((speed) => measured.find((m) => m.speed === speed && m.direction === label)?.energy ?? NaN),
	}));
	const sorted = points.map((p) => p.energy).sort((a, b) => a - b);
	const median = sorted.length > 0 ? sorted[Math.floor(sorted.length / 2)] : 0;
	const problems = points.filter((p) => median > 0 && p.energy > 2 * median).sort((a, b) => b.energy - a.energy);
	const quietest = points.filter((p) => p.energy <= median).sort((a, b) => a.energy - b.energy);

	const goodRanges: Array<SpeedRange> = [];
	let open: SpeedRange | null = null;
	for (const p of points) {
		if (p.energy > median * GOOD_LIMIT) {
			open = null;
		} else if (open) {
			open.to = p.speed;
		} else {
			open = { from: p.speed, to: p.speed };
			goodRanges.push(open);
		}
	}

	return {
		points, median, problems, quietest, goodRanges, directions,
		health: uniqueIssues(entries.flatMap((e) => checkHealth(e.capture))),
	};
}
