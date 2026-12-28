/**
 * Named results kept across reloads, so "before" can still be laid over "after" a day and a belt
 * adjustment later. A saved result is just what was on screen - curves, axis titles and the verdict
 * lines - so every task can be saved and compared the same way.
 */

export interface SavedSeries {
	label: string;
	data: Array<number>;
	dash?: boolean;
}

export interface ResultSnapshot {
	/** Which task produced it - only like can sensibly be compared with like. */
	kind: string;
	xTitle: string;
	yTitle: string;
	labels: Array<number>;
	series: Array<SavedSeries>;
	/** Verdict lines, already translated. */
	notes: Array<string>;
}

export interface SavedResult extends ResultSnapshot {
	id: string;
	name: string;
	/** ISO timestamp. */
	when: string;
}

const LS_KEY = "resonanceLab.savedResults";
/** Browser storage is small; the oldest entries make way. */
export const MAX_SAVED = 30;

/** One damaged or foreign entry must not take the dialog, and every good entry, down with it. */
function isSavedResult(r: Partial<SavedResult> | null): r is SavedResult {
	return !!r && typeof r.id === "string" && Array.isArray(r.labels) && Array.isArray(r.notes)
		&& Array.isArray(r.series) && r.series.every((s) => Array.isArray(s?.data));
}

export function loadSavedResults(): Array<SavedResult> {
	try {
		const parsed: unknown = JSON.parse(localStorage.getItem(LS_KEY) ?? "[]");
		return Array.isArray(parsed) ? parsed.filter(isSavedResult) : [];
	} catch {
		return [];
	}
}

/** Returns false when the browser would not keep it (storage disabled or full). */
export function storeSavedResults(results: Array<SavedResult>): boolean {
	try {
		localStorage.setItem(LS_KEY, JSON.stringify(results));
		return true;
	} catch {
		return false;
	}
}

/** Four significant digits are beyond anything a chart can show, and a third of the storage. */
const compact = (v: number): number => (Number.isFinite(v) ? Number(v.toPrecision(4)) : NaN);

export function makeSavedResult(snapshot: ResultSnapshot, name: string, when: Date = new Date()): SavedResult {
	return {
		...snapshot,
		id: `${when.getTime()}-${Math.random().toString(36).slice(2, 7)}`,
		name,
		when: when.toISOString(),
		series: snapshot.series.map((s) => ({ ...s, data: s.data.map(compact) })),
	};
}

/** `data` (against `from`) read off at each of `to`; no value outside the measured range. */
export function alignTo(from: Array<number>, data: Array<number>, to: Array<number>): Array<number> {
	// Measured points are taken as they are: interpolating at one would lose it if its neighbour is a gap
	// (a motor sweep has one order's reading at each frequency and gaps for the rest).
	const measured = new Map<number, number>();
	from.forEach((x, i) => {
		if (!measured.has(x) && Number.isFinite(data[i])) {
			measured.set(x, data[i]);
		}
	});
	let j = 0;
	return to.map((x) => {
		const exact = measured.get(x);
		if (exact !== undefined) {
			return exact;
		}
		if (from.length === 0 || x < from[0] || x > from[from.length - 1]) {
			return NaN;
		}
		while (j < from.length - 2 && from[j + 1] < x) {
			j++;
		}
		const span = (from[j + 1] ?? from[j]) - from[j];
		const t = span > 0 ? (x - from[j]) / span : 0;
		// Saved gaps come back from JSON as null, which arithmetic would silently read as zero.
		const a = data[j] ?? NaN;
		const b = data[j + 1] ?? a;
		return a + t * (b - a);
	});
}

/** A finite point with a gap on both sides: a line has nothing to draw there, so it needs a dot. */
export function isIsolated(data: Array<number>, i: number): boolean {
	return Number.isFinite(data[i]) && !Number.isFinite(data[i - 1]) && !Number.isFinite(data[i + 1]);
}

/** Both results on one set of axes: the first solid, the second dashed. */
export function overlayResults(a: SavedResult, b: SavedResult): ResultSnapshot {
	const labels = [...new Set([...a.labels, ...b.labels])].sort((x, y) => x - y);
	const lines = (r: SavedResult, dash: boolean): Array<SavedSeries> => r.series.map((s) => ({
		label: `${r.name}: ${s.label}`, data: alignTo(r.labels, s.data, labels), dash,
	}));
	return {
		kind: a.kind,
		xTitle: a.xTitle,
		yTitle: a.yTitle,
		labels,
		series: [...lines(a, false), ...lines(b, true)],
		notes: [...a.notes.map((n) => `${a.name}: ${n}`), ...b.notes.map((n) => `${b.name}: ${n}`)],
	};
}
