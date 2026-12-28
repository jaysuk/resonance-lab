import { describe, expect, it } from "vitest";

import { buildVibrationProfile } from "../src/analysis/vibration";
import { parseAccelCsv } from "../src/capture/csv";
import { runMotorPointCapture, type MachineIO } from "../src/capture/orchestrator";
import { buildMotorMove } from "../src/capture/motorMoves";

/** Capture with broadband vibration of the given amplitude. */
function noisyCapture(amp: number) {
	const lines = ["Sample,X,Y,Z"];
	let seed = 3;
	const rand = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff - 0.5; };
	for (let i = 0; i < 3000; i++) {
		lines.push(`${i},${(amp * rand()).toFixed(5)},${(amp * rand()).toFixed(5)},0.98`);
	}
	lines.push("Rate 1000 overflows 0");
	return parseAccelCsv(lines.join("\n"));
}

const model = { move: { axes: [{ letter: "X", min: 0, max: 300 }] } };
const speedMove = buildMotorMove({ motor: "X", label: "X", axes: ["X"], direction: [1], stepFactor: 1, fullStepsPerMm: 1 }, model, 120, 120);

describe("vibration profile", () => {
	it("flags the loud speed and suggests the quiet ones", () => {
		const profile = buildVibrationProfile([
			{ speed: 40, capture: noisyCapture(0.2) },
			{ speed: 80, capture: noisyCapture(0.2) },
			{ speed: 120, capture: noisyCapture(2.5) }, // resonant speed
			{ speed: 160, capture: noisyCapture(0.25) },
		]);
		expect(profile.points.map((p) => p.speed)).toEqual([40, 80, 120, 160]);
		expect(profile.problems.length).toBe(1);
		expect(profile.problems[0].speed).toBe(120);
		expect(profile.quietest[0].speed).not.toBe(120);
		expect(profile.median).toBeGreaterThan(0);
	});

	it("takes the worst direction at each speed and keeps both", () => {
		const profile = buildVibrationProfile([
			{ speed: 40, capture: noisyCapture(0.2), direction: "A" },
			{ speed: 40, capture: noisyCapture(1.0), direction: "B" },
			{ speed: 80, capture: noisyCapture(0.2), direction: "A" },
			{ speed: 80, capture: noisyCapture(0.2), direction: "B" },
		]);
		expect(profile.points.length).toBe(2);
		expect(profile.directions.map((d) => d.label)).toEqual(["A", "B"]);
		expect(profile.points[0].energy).toBeCloseTo(profile.directions[1].energies[0]);
	});

	it("groups neighbouring quiet speeds into ranges", () => {
		const profile = buildVibrationProfile([
			{ speed: 20, capture: noisyCapture(0.2) },
			{ speed: 40, capture: noisyCapture(0.2) },
			{ speed: 60, capture: noisyCapture(2.0) },
			{ speed: 80, capture: noisyCapture(0.2) },
			{ speed: 100, capture: noisyCapture(0.2) },
		]);
		expect(profile.goodRanges).toEqual([{ from: 20, to: 40 }, { from: 80, to: 100 }]);
	});

	it("speed point capture records a constant-speed pass at the right feedrate", async () => {
		const calls: Array<string> = [];
		const io: MachineIO = {
			sendCode: async (code) => { calls.push(code); return "ok"; },
			upload: async () => {},
			download: async () => "",
		};
		const run = await runMotorPointCapture(io, { accelerometer: { id: "0", label: "MB" }, move: speedMove, roundTrip: true, kind: "speed" });
		expect(calls[0]).toContain("G1 X90 F30000");
		expect(calls[1]).toContain("F7200"); // 120 mm/s
		expect(calls[1]).toContain('F"rlab-speed120-x-');
		expect(run.program.durationSec).toBeGreaterThan(0);
	});

	it("sends the activation line, THEN samples the run counter, THEN arms with P0 (not the old board.driver id)", async () => {
		// M955 P0 C"..." (RRF >= 3.7.0-rc.1) deletes and recreates the accelerometer object, resetting
		// its run counter - sampling runsBefore before activating would snapshot the wrong object's
		// count. P0 is mandatory (gb.MustSee) in both M955 and M956 under this scheme.
		const order: Array<string> = [];
		const io: MachineIO = {
			sendCode: async (code) => { order.push(`send:${code}`); return "ok"; },
			upload: async () => {},
			download: async () => "",
			accelRuns: () => { order.push("accelRuns"); return 0; },
		};
		await runMotorPointCapture(io, {
			accelerometer: { id: "121.0", label: "T0" }, move: speedMove, roundTrip: true, kind: "speed",
			activationCode: 'M955 P0 C"121.i2c.lis" I6',
		});
		expect(order[0]).toContain("G1 X"); // positioning move first
		expect(order[1]).toBe('send:M955 P0 C"121.i2c.lis" I6');
		expect(order[2]).toBe("accelRuns");
		expect(order[3]).toContain("M956 P0 ");
		expect(order[3]).not.toContain("P121.0");
	});

	it("arms with activationSlot's own slot number under the multi-accelerometer scheme (RRF >= 3.7.0-rc.1+1)", async () => {
		const order: Array<string> = [];
		const io: MachineIO = {
			sendCode: async (code) => { order.push(`send:${code}`); return "ok"; },
			upload: async () => {},
			download: async () => "",
			accelRuns: () => 0,
		};
		await runMotorPointCapture(io, {
			accelerometer: { id: "121.0", label: "T0" }, move: speedMove, roundTrip: true, kind: "speed",
			activationCode: 'M955 P5 C"121.i2c.lis" I6', activationSlot: 5,
		});
		const armLine = order.find((o) => o.includes("M956"))!;
		expect(armLine).toContain("M956 P5 ");
	});
});
