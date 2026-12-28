/**
 * A result as one picture - title, verdict lines and the chart - to keep beside the machine or post
 * where help is being asked for. Drawn straight onto a canvas, so it looks the same whatever theme
 * the page is in and needs nothing from the DOM's chart.
 */
import { isIsolated, type ResultSnapshot } from "../analysis/savedResults";

const WIDTH = 1400;
const MARGIN = 60;
const PLOT_HEIGHT = 560;
const LINE = 28;
const COLORS = ["#1976d2", "#f57c00", "#388e3c", "#7b1fa2", "#0097a7", "#c2185b", "#5d4037", "#455a64"];

/** Break a line of text to the page width. */
function wrap(ctx: CanvasRenderingContext2D, text: string, width: number): Array<string> {
	const out: Array<string> = [];
	let line = "";
	for (const word of text.split(/\s+/)) {
		const next = line ? `${line} ${word}` : word;
		if (line && ctx.measureText(next).width > width) {
			out.push(line);
			line = word;
		} else {
			line = next;
		}
	}
	if (line) {
		out.push(line);
	}
	return out;
}

/** A round step giving about five gridlines up to `max`. */
function niceStep(max: number): number {
	const raw = max / 5;
	const magnitude = 10 ** Math.floor(Math.log10(raw));
	return [1, 2, 5, 10].map((m) => m * magnitude).find((s) => s >= raw)!;
}

function draw(canvas: HTMLCanvasElement, snapshot: ResultSnapshot, title: string): void {
	const ctx = canvas.getContext("2d")!;
	ctx.font = "18px sans-serif";
	const notes = snapshot.notes.flatMap((n) => wrap(ctx, n, WIDTH - 2 * MARGIN));
	const top = MARGIN + 40 + notes.length * LINE + 20;
	canvas.width = WIDTH;
	canvas.height = top + PLOT_HEIGHT + 70 + snapshot.series.length * LINE + MARGIN;

	ctx.fillStyle = "#ffffff";
	ctx.fillRect(0, 0, canvas.width, canvas.height);
	ctx.fillStyle = "#111111";
	ctx.textBaseline = "alphabetic";
	ctx.font = "bold 28px sans-serif";
	ctx.fillText(title, MARGIN, MARGIN);
	ctx.font = "18px sans-serif";
	notes.forEach((n, i) => ctx.fillText(n, MARGIN, MARGIN + 36 + i * LINE));

	const left = MARGIN + 30;
	const plotWidth = WIDTH - left - MARGIN;
	const xMin = snapshot.labels[0] ?? 0;
	const xMax = snapshot.labels[snapshot.labels.length - 1] ?? 1;
	let yMax = 0;
	for (const s of snapshot.series) {
		for (const v of s.data) {
			if (Number.isFinite(v) && v > yMax) {
				yMax = v;
			}
		}
	}
	yMax = yMax > 0 ? yMax * 1.05 : 1;
	const px = (x: number) => left + ((x - xMin) / (xMax - xMin || 1)) * plotWidth;
	const py = (y: number) => top + PLOT_HEIGHT - (y / yMax) * PLOT_HEIGHT;

	ctx.strokeStyle = "#dddddd";
	ctx.fillStyle = "#555555";
	ctx.lineWidth = 1;
	ctx.font = "14px sans-serif";
	const grid = (x0: number, y0: number, x1: number, y1: number) => {
		ctx.beginPath();
		ctx.moveTo(x0, y0);
		ctx.lineTo(x1, y1);
		ctx.stroke();
	};
	const xStep = niceStep(xMax - xMin || 1);
	for (let x = Math.ceil(xMin / xStep) * xStep; x <= xMax; x += xStep) {
		grid(px(x), top, px(x), top + PLOT_HEIGHT);
		ctx.fillText(String(Number(x.toPrecision(6))), px(x) - 10, top + PLOT_HEIGHT + 20);
	}
	const yStep = niceStep(yMax);
	for (let y = 0; y <= yMax; y += yStep) {
		grid(left, py(y), left + plotWidth, py(y));
		ctx.fillText(Number(y.toPrecision(3)).toExponential(1), 8, py(y) + 4);
	}
	ctx.fillText(snapshot.xTitle, left + plotWidth / 2 - 40, top + PLOT_HEIGHT + 45);
	ctx.fillText(snapshot.yTitle, left, top - 8);

	snapshot.series.forEach((s, i) => {
		const color = COLORS[i % COLORS.length];
		ctx.strokeStyle = color;
		ctx.lineWidth = 2;
		ctx.setLineDash(s.dash ? [10, 6] : []);
		ctx.beginPath();
		let pen = false;
		s.data.forEach((v, k) => {
			if (v === null || !Number.isFinite(v)) {
				pen = false;
				return;
			}
			if (pen) {
				ctx.lineTo(px(snapshot.labels[k]), py(v));
			} else {
				ctx.moveTo(px(snapshot.labels[k]), py(v));
			}
			pen = true;
		});
		ctx.stroke();
		ctx.fillStyle = color;
		s.data.forEach((v, k) => {
			if (isIsolated(s.data, k)) {
				ctx.beginPath();
				ctx.arc(px(snapshot.labels[k]), py(v), 4, 0, 2 * Math.PI);
				ctx.fill();
			}
		});

		const y = top + PLOT_HEIGHT + 75 + i * LINE;
		grid(left, y - 5, left + 36, y - 5);
		ctx.setLineDash([]);
		ctx.fillStyle = "#111111";
		ctx.font = "16px sans-serif";
		ctx.fillText(s.label, left + 46, y);
	});
}

/** Render and download as a PNG. Rejects where the browser can't draw a canvas. */
export function downloadImageReport(snapshot: ResultSnapshot, title: string, fileName: string): Promise<void> {
	const canvas = document.createElement("canvas");
	draw(canvas, snapshot, title);
	return new Promise((resolve, reject) => {
		canvas.toBlob((blob) => {
			if (!blob) {
				reject(new Error("Could not create the image"));
				return;
			}
			const url = URL.createObjectURL(blob);
			const a = document.createElement("a");
			a.href = url;
			a.download = fileName;
			a.click();
			URL.revokeObjectURL(url);
			resolve();
		}, "image/png");
	});
}
