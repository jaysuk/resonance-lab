/**
 * Every bit of Resonance Lab's behaviour that does not depend on which DuetWebControl (and which
 * Vue) it is running inside: task definitions, the measurement/verify orchestration, capture
 * loading, and all the chart/verdict presentation.
 *
 * This is the single source of truth shared by the DWC 3.7 (Vue 3 / Vuetify 4) and DWC 3.6
 * (Vue 2.7 / Vuetify 2) UI layers - each of those is only a template plus a ~40-line
 * `HostAdapter`. Vue 2.7 backported the Composition API, so `ref`/`computed`/`watch` behave
 * identically on both and this file compiles unchanged against either.
 *
 * Everything reached by a template is returned at the bottom; the UI destructures it in
 * `<script setup>` so template expressions keep referring to plain names.
 */
import { computed, ref, watch } from "vue";

// Subpath, not the barrel: the barrel also re-exports AboutDialog/HelpTip, which call Vue 3's
// `resolveComponent` and would break the Vue 2.7 build of this shared module.
import { buildReport, downloadReport } from "dwc-plugin-runtime/diagnostics";

import { analyzeAxisBurst, detectVerticalAxis, solveOrientation } from "../analysis/axesMap";
import { compareBelts } from "../analysis/belts";
import { checkHealth, uniqueIssues, type HealthIssue } from "../analysis/health";
import {
	alignTo, loadSavedResults, makeSavedResult, MAX_SAVED, overlayResults, storeSavedResults,
	type ResultSnapshot, type SavedResult,
} from "../analysis/savedResults";
import { downloadImageReport } from "./imageReport";
import {
	analyzeMotorHarmonics, gradeOrders, type MotorHarmonics, type MotorLevel, summarizeMotorSweep, toDisplacementUm,
} from "../analysis/motorHarmonics";
import {
	DEFAULT_TUNE_HARMONICS, estimateTuneMoves, harmonicFeasible, harmonicOrder, MAX_CORRECTION_SLOTS, orderAmplitude,
	classifyTuneCheck, pickTopHarmonics, planHarmonics, type SkippedHarmonic, surveyRepeated, SURVEY_REPEATS, TUNE_HARMONICS, type SurveyRow,
	type TuneCheckRow, verifyRegressed,
} from "../analysis/motorTunePlan";
import {
	defaultTuningSchedule, parsePhaseCorrections, tuneHarmonic,
	type HarmonicTuningResult, type PhaseCorrection, type TuningMeasurement,
} from "../analysis/motorTuning";
import {
	analyseCapture, combinedRecommendation, refitAnalysis, resample, worstCaseAnalysis, type AnalyseOptions, type CaptureAnalysis,
} from "../analysis/pipeline";
import {
	buildDiagnosticsExport, type DiagCorrection, type DiagLabel, type DiagRun, type DiagRunKind, finishRun, pushRun, recordCapture, startRun,
} from "../analysis/tuneDiagnostics";
import { analyzeTuneLeg, LockTracker, MAX_LOCK_RETAKES, type LockSummary, type LockWarning } from "../analysis/fundamentalLock";
import { MAX_FREQ } from "../analysis/recommend";
import { SHAPER_DISPLAY_NAMES, type ShaperName } from "../analysis/shapers";
import { computeSpectrogram } from "../analysis/stft";
import { buildVibrationProfile } from "../analysis/vibration";
import { cropCaptureToDuration, parseAccelCsv } from "../capture/csv";
import {
	analysisWindow, buildMotorMove, constantSpeedWindow, deriveMotorOptions, fullStepFrequency,
	maxLength, maxSpeed, maxSpeedForRate, maxTuneSpeed, type MotorMove, type MotorOption, TUNE_RATE_MARGIN,
} from "../capture/motorMoves";
import {
	accelCanAddress, beltEstimatedDurationSec, DEFAULT_PROGRAM_DIR, downloadCapture, findAccelerometers, parseAccelRateFromReport,
	resizeForActualRate, runBeltCapture, runFixedExcitation, runMotorPointCapture, runNativeCapture, runRateProbe,
	runSweepCapture, type AccelerometerRef, type MachineIO,
} from "../capture/orchestrator";
import { shaperRestoreGcode, type ShaperState } from "../capture/sweep";
import { accelForTool, findAccelModelEntry } from "../capture/tools";
import {
	applyEditPlan, configPath, findStrayTpostAccelLines, planAccelMigration, planAccelSave,
	planMotorTuneSave, planShaperSave, resolveAccelWiring, restartAfterConfigEdit, type AccelMigrationPlan, type DirectiveEditPlan, type ShaperScope,
	type StrayAccelLine,
} from "../config/machineConfig";
import { chipFromIoin, type DriverChip, IOIN_ADDRESSES, parseRegisterValue, supportsWaveformCorrection } from "../config/driverChip";
import { accelScheme } from "../config/accelScheme";
import { accelSetupHints as findAccelSetupHints } from "../config/accelBoards";
import { motorTuneSupported as motorTuneSupportedFor, usesFreePhaseCorrection } from "../config/motorTuneSupport";
import {
	activeTool, beltResult, combinedRec, findOrientationEntry, lastResult, loadOrientationRegistry,
	measurementRunning, method, motorResult, motorTuneResult, multiResults, orientationResult, profileResult,
	saveOrientationEntry, selectedAxes, selectedAxis, selectedMotor, type CaptureMethod, type MotorTuneResult, type MultiAxisResult,
	type TestPosition,
} from "../state";
// Only the pieces the logic itself drives. The rest of the update surface (updateState,
// pendingReload, the apply/check actions) is module-level reactive state the templates import
// straight from ../updateCheck, so it never needs to pass through here.
import { runUpdateCheck, setUpdateChecksEnabled, updateChecksEnabled } from "../updateCheck";
import type { HostAdapter } from "./host";

/** A shaper choice complete enough to reproduce with M593 - the id (name/freq) plus the damping
 *  ratio the fit was actually built with (see ShaperFit.dampingRatio for why that has to travel
 *  with it, not just score against it). */
export interface AppliedShaper { name: ShaperName; freq: number; dampingRatio: number }

export function useResonanceLab(host: HostAdapter) {

	// The on-load update check runs once from index.ts at plugin-load time (not here), so it still
	// happens for an embeddable-summary-panel-only install that never opens this page.
	const reload = () => window.location.reload();


	const aboutOpen = ref(false);
	const autoCheck = ref(updateChecksEnabled());
	const aboutDescription = "Measures and tunes printer resonance / input shaping from accelerometer captures.";
	function onCheckUpdate(): void { void runUpdateCheck({ force: true, notify: true }); }
	function onToggleAutoCheck(v: boolean): void { autoCheck.value = v; setUpdateChecksEnabled(v); }

	// ── Plugin-wide settings (program-file folder) ──────────────────────────────
	const settingsOpen = ref(false);
	const LS_PROGRAM_DIR = "resonanceLab.programDir";
	function loadProgramDir(): string {
		try {
			return localStorage.getItem(LS_PROGRAM_DIR) || DEFAULT_PROGRAM_DIR;
		} catch {
			return DEFAULT_PROGRAM_DIR;
		}
	}
	const programDir = ref(loadProgramDir());
	/** The folder actually used for uploads - falls back to the default if the field is blank/whitespace. */
	const effectiveProgramDir = computed(() => programDir.value.trim() || DEFAULT_PROGRAM_DIR);
	watch(programDir, (v) => {
		try {
			localStorage.setItem(LS_PROGRAM_DIR, v);
		} catch {
			// storage disabled - not fatal, just won't persist across sessions
		}
	});
	const t = (k: string, args?: Record<string, unknown>) => host.t(k, args);

	const isConnected = computed(() => host.isConnected());
	const running = measurementRunning;
	const result = lastResult;
	const error = ref("");
	const applying = ref(false);
	const filePicker = ref<HTMLInputElement | null>(null);
	const helpDialog = ref(false);
	const helpSections = ["spectrum", "spectrogram", "belts", "profile"] as const;
	/** Which belt is currently recording, so the progress alert can name it. */
	const beltPhase = ref<"A" | "B" | null>(null);
	/** True while belt A's own recording is also establishing the real motion timing (first run at these parameters - see the belts branch of measure()). */
	const beltEstablishingTiming = ref(false);

	// ── Controls ─────────────────────────────────────────────────────────────────
	const accelItems = computed(() => findAccelerometers(host.model()));
	/** Changes only when the list itself does. `accelItems` is rebuilt whenever an accelerometer's run
	 *  counter moves, i.e. after every capture - watch this where re-running means re-reading files. */
	const accelSignature = computed(() => JSON.stringify(accelItems.value));
	const selectedAccel = ref<AccelerometerRef | null>(null);
	/** True while a "check sampling rate" probe is recording (a fraction of a second, no motion). */
	const rateProbing = ref(false);
	/** Rate read back from a probe's file trailer, per accelerometer id - the rate every analysis here is
	 *  actually computed against. Also stands in for the 1000 Hz default on RRF 3.7.0-rc.1, whose object
	 *  model has no sampling rate to read (see readAccelRate). */
	const measuredRates = ref<Record<string, { rate: number; overflows: number }>>({});
	/** SPI-accelerometer boards with nothing configured yet, each with the M955 line to add (see ../config/accelBoards.ts). */
	const accelSetupHints = computed(() => findAccelSetupHints(host.model()));
	/**
	 * True once the user has manually picked an accelerometer this session - stops the tool-follow
	 * auto-select below from overriding a deliberate choice (e.g. reviewing a different tool's data
	 * without wanting to re-measure it). Cleared when the previously-selected accelerometer vanishes
	 * from the list (disconnect/reconfigure), since re-following the mounted tool is the right
	 * default again at that point, not sticking with a pick that no longer exists.
	 */
	const userPickedAccel = ref(false);
	/** The id `autoSelectAccel` itself last set, so the watcher below can tell "I did this" from
	 *  "the user changed the picker" without the template needing to call a different setter. */
	let lastAutoAccelId: string | null = null;

	function currentToolNumber(): number {
		return (host.model() as { state?: { currentTool?: number } }).state?.currentTool ?? -1;
	}

	/**
	 * An accelerometer on a toolboard only sees the carriage while its own tool is the one picked up -
	 * on a tool-changer the tool may be parked, so a capture would measure a stationary dock. Returns the
	 * tool's label ("T1 name") when `accel` is on a toolboard (CAN address other than the mainboard's 0)
	 * whose derived tool is not the active one, else null. An accelerometer with no derivable tool, or
	 * on the mainboard, is never blocked: there is nothing to check it against.
	 */
	function inactiveToolFor(accel: AccelerometerRef | null | undefined): string | null {
		if (!accel || accel.toolNumber === undefined || accelCanAddress(accel) === 0) {
			return null;
		}
		if (currentToolNumber() === accel.toolNumber) {
			return null;
		}
		return `T${accel.toolNumber}${accel.toolName ? ` ${accel.toolName}` : ""}`;
	}

	/** Select the mounted tool's own accelerometer when one resolves; otherwise fall back to the
	 *  first configured accelerometer (matches this plugin's pre-tool-changer behaviour exactly on a
	 *  machine where no accelerometer is tied to any tool at all). */
	function autoSelectAccel(): void {
		const next = accelForTool(accelItems.value, currentToolNumber()) ?? accelItems.value[0] ?? null;
		lastAutoAccelId = next?.id ?? null;
		selectedAccel.value = next;
	}

	// Keep a real accelerometer selected, following the machine's active tool on a tool-changer -
	// unless the user has manually overridden it this session (see userPickedAccel above).
	watch(accelItems, (items) => {
		if (items.length === 0) {
			selectedAccel.value = null;
			lastAutoAccelId = null;
			return;
		}
		if (selectedAccel.value && !items.some((i) => i.id === selectedAccel.value!.id)) {
			userPickedAccel.value = false; // the picked one vanished - re-follow the mounted tool
		}
		if (!selectedAccel.value || !userPickedAccel.value) {
			autoSelectAccel();
		}
	}, { immediate: true });

	// A tool change on the physical machine should follow through to the picker too, same as the
	// list-shape watcher above - both call the same selector so they can't disagree.
	watch(currentToolNumber, () => {
		if (!userPickedAccel.value) {
			autoSelectAccel();
		}
	});

	// Distinguish a template-driven pick (the v-select's v-model) from our own autoSelectAccel calls
	// by comparing against what autoSelectAccel itself last set - and keep the per-tool session store
	// (../state.ts) following whichever accelerometer/tool is actually selected, since that's what
	// the embeddable summary panel and every result view read from.
	watch(selectedAccel, (v) => {
		if (v && v.id !== lastAutoAccelId) {
			userPickedAccel.value = true;
		}
		activeTool.value = v?.toolNumber ?? -1;
	}, { immediate: true });

	const axisItems = computed(() => {
		const axes = (host.model() as { move?: { axes?: Array<{ letter?: string; visible?: boolean }> } }).move?.axes ?? [];
		const letters = axes.filter((a) => a.visible !== false && a.letter).map((a) => a.letter!);
		return letters.length > 0 ? letters : ["X", "Y"];
	});
	// selectedAxis / selectedAxes / method live in ./state so the chosen task + axes (and the matching
	// result) persist across leaving the page. Calibration can sweep several axes and overlay them.
	type Method = CaptureMethod;

	// ── Motor-quality task ──────────────────────────────────────────────────────
	const motorOptions = computed<Array<MotorOption>>(() => deriveMotorOptions(host.model()));
	const motorItems = computed(() => motorOptions.value.map((o) => ({ title: o.label, value: o.motor })));
	const activeMotor = computed<MotorOption | null>(() =>
		motorOptions.value.find((o) => o.motor === selectedMotor.value) ?? motorOptions.value[0] ?? null);

	// Speeds planned for the motor sweep, clamped so the fundamental stays below the accelerometer's
	// Nyquist frequency (maxSpeedForRate) - the binding constraint, since harmonics above Nyquist are
	// merely dropped by analyzeMotorHarmonics and must not limit speed further.
	function plannedMotorSpeeds(sampleRate: number): Array<number> {
		const motor = activeMotor.value;
		if (!motor) {
			return [];
		}
		const cap = sampleRate > 0 ? maxSpeedForRate(motor, sampleRate) : Infinity;
		const speeds: Array<number> = [];
		const step = Math.max(1, adv.value.motorSpeedStep);
		for (let v = adv.value.motorSpeedMin; v <= adv.value.motorSpeedMax; v += step) {
			if (v > 0 && v <= cap) {
				speeds.push(v);
			}
		}
		return speeds;
	}

	/** Nominal (unclamped) sample rate used for the live UI hint - the real per-accelerometer rate is
	 *  only known once measure() reads it from the machine. */
	const motorSpeeds = computed(() => plannedMotorSpeeds(1000));

	const motorFreqHint = computed(() => {
		const motor = activeMotor.value;
		if (!motor || motorSpeeds.value.length === 0) {
			return "";
		}
		const freqs = motorSpeeds.value.map((speed) => speed * motor.stepFactor * motor.fullStepsPerMm);
		return `${Math.round(Math.min(...freqs))} – ${Math.round(Math.max(...freqs))} Hz`;
	});

	watch(motorOptions, (options) => {
		if (!options.some((o) => o.motor === selectedMotor.value)) {
			selectedMotor.value = options[0]?.motor ?? "";
		}
	}, { immediate: true });

	const LS_Z_HEIGHT = "resonanceLab.zHeight";
	function loadZHeight(): number | null {
		try {
			const raw = localStorage.getItem(LS_Z_HEIGHT);
			if (raw === null) {
				return null;
			}
			const v = Number(raw);
			return Number.isNaN(v) ? null : v;
		} catch {
			return null;
		}
	}

	const adv = ref({
		startFreq: 5, endFreq: 135, hzPerSec: 1,
		beltStart: 15, beltEnd: 95, beltHz: 2,
		exciteFreq: 40, exciteSeconds: 10,
		speedMin: 30, speedMax: 180, speedStep: 30,
		customMoves: "",
		motorSpeedMin: 20, motorSpeedMax: 120, motorSpeedStep: 25, motorLength: 100,
		tuneSpeed: 0, tuneLength: 0, // 0 = "not yet defaulted" - see the tuneSpeed/tuneLength watcher below
		/** M593 S to design with instead of the measured damping ratio; null = measured. */
		dampingOverride: null as number | null,
		/** Where to sweep from: the centre, the centre plus four quarter points, or the user's own list. */
		positionMode: "centre" as "centre" | "five" | "custom",
		customPositions: "",
		/** On CoreXY, profile each motor on its own diagonal instead of the selected axis. */
		profileMotors: true,
		/** Move to this Z (mm) before measuring; null = leave Z at whatever it currently is. */
		zHeight: loadZHeight() as number | null,
	});

	watch(() => adv.value.zHeight, (v) => {
		try {
			if (typeof v === "number" && !Number.isNaN(v)) {
				localStorage.setItem(LS_Z_HEIGHT, String(v));
			} else {
				localStorage.removeItem(LS_Z_HEIGHT);
			}
		} catch {
			// storage disabled - not fatal, just won't persist across sessions
		}
	});

	// Each task is a self-contained job: its icon, whether it uses a single axis, and exactly which
	// parameters it exposes. The panel renders only these, so no irrelevant knob is ever shown.
	interface TaskDef { id: Method; group: "goal" | "diag"; icon: string; usesAxis: boolean; params: Array<string> }
	const TASKS: ReadonlyArray<TaskDef> = [
		{ id: "sweep", group: "goal", icon: "mdi-tune-variant", usesAxis: true, params: ["startFreq", "endFreq", "hzPerSec"] },
		{ id: "belts", group: "goal", icon: "mdi-scale-balance", usesAxis: false, params: ["beltStart", "beltEnd", "beltHz"] },
		{ id: "profile", group: "goal", icon: "mdi-speedometer", usesAxis: true, params: ["speedMin", "speedMax", "speedStep"] },
		{ id: "axescheck", group: "goal", icon: "mdi-axis-arrow", usesAxis: false, params: [] },
		{ id: "motor", group: "goal", icon: "mdi-cog-outline", usesAxis: false, params: ["motorSpeedMin", "motorSpeedMax", "motorSpeedStep", "motorLength"] },
		{ id: "motortune", group: "goal", icon: "mdi-tune-vertical", usesAxis: false, params: ["tuneSpeed", "tuneLength"] },
		{ id: "excite", group: "diag", icon: "mdi-pulse", usesAxis: true, params: ["exciteFreq", "exciteSeconds"] },
		{ id: "move", group: "diag", icon: "mdi-arrow-left-right", usesAxis: true, params: [] },
		{ id: "custom", group: "diag", icon: "mdi-code-braces", usesAxis: true, params: ["customMoves"] },
	];
	// The motortune task is gated on firmware version (R2/R3) - it must not appear at all below the
	// minimum, not merely be disabled, since the machine may genuinely lack the M970.3/M569.2 waveform
	// correction command entirely below that version.
	const goalTasks = computed(() => TASKS.filter((td) =>
		td.group === "goal" && (td.id !== "motortune" || motorTuneSupported.value)));
	const diagTasks = computed(() => TASKS.filter((td) => td.group === "diag"));
	const activeTask = computed(() => TASKS.find((td) => td.id === method.value) ?? TASKS[0]);
	/** The task rail as one list, for the dropdown that replaces it on narrow screens. */
	const taskItems = computed(() => [...goalTasks.value, ...diagTasks.value].map((td) => ({
		title: t(`tasks.${td.id}.title`), value: td.id,
	})));
	const taskAxisNote = computed(() => (activeTask.value.usesAxis ? "" : t(`tasks.${method.value}.axisNote`)));

	function selectTask(id: Method): void {
		if (running.value) {
			return;
		}
		method.value = id;
		resetResults(); // a fresh task starts clean — drop the previous run's verdict and chart
		error.value = "";
	}

	/** Rough wall-clock estimate for the active task, derived from its live parameters. */
	const durationEstimate = computed(() => {
		const a = adv.value;
		let secs: number;
		switch (method.value) {
			case "sweep": secs = ((a.endFreq - a.startFreq) / Math.max(0.1, a.hzPerSec) + 6) * Math.max(1, selectedAxes.value.length)
				* Math.max(1, sweepPositions()?.length ?? 1); break;
			case "belts": {
				// Always exactly 2 physical sweeps now (belt A self-times its own recording instead of a
				// separate probe move - see the belts branch of measure()). On a cold cache, belt A may
				// run a little longer than this estimate while it establishes the real motion time.
				const perBelt = (a.beltEnd - a.beltStart) / Math.max(0.1, a.beltHz) + 8;
				secs = 2 * perBelt;
				break;
			}
			case "profile": {
				let s = 0;
				for (let v = a.speedMin; v <= a.speedMax; v += Math.max(1, a.speedStep)) {
					s += ((2 * profileLength(v)) / Math.max(1, v) + 4) * profileDirections().length;
				}
				secs = s;
				break;
			}
			case "excite": secs = a.exciteSeconds + 4; break;
			case "axescheck": secs = 10; break;
			case "motor": {
				const motor = activeMotor.value;
				secs = motor
					? motorSpeeds.value.reduce((sum, speed) => sum + constantSpeedWindow(buildMotorMove(motor, host.model(), a.motorLength, speed)).moveDuration + 4, 0)
					: 6;
				break;
			}
			case "motortune": {
				const motor = activeMotor.value;
				const moveDuration = motor ? constantSpeedWindow(buildMotorMove(motor, host.model(), a.tuneLength, a.tuneSpeed)).moveDuration : 0;
				secs = numTuneMoves.value * (2 * moveDuration + 2);
				break;
			}
			default: secs = 6; break;
		}
		const rounded = Math.max(2, Math.round(secs));
		return rounded >= 90 ? `~${Math.round(rounded / 60)} min` : `~${rounded}s`;
	});

	/** Every planned motor speed produces an analysable (non-triangular) constant-speed move. */
	const motorSpeedsUsable = computed(() => {
		const motor = activeMotor.value;
		if (!motor || motorSpeeds.value.length === 0) {
			return false;
		}
		return motorSpeeds.value.every((speed) => constantSpeedWindow(buildMotorMove(motor, host.model(), adv.value.motorLength, speed)).duration > 0);
	});

	/** Set while the selected accelerometer is on a toolboard whose tool isn't picked up (see inactiveToolFor). */
	const selectedAccelToolInactive = computed(() => inactiveToolFor(selectedAccel.value ?? accelItems.value[0]));

	const canMeasure = computed(() => isConnected.value && !running.value && !loadingCapture.value && !rateProbing.value
		&& (selectedAccel.value !== null || accelItems.value.length > 0)
		&& selectedAccelToolInactive.value === null
		&& (method.value !== "sweep" || selectedAxes.value.length > 0)
		&& (method.value !== "motor" || (activeMotor.value !== null && motorSpeedsUsable.value))
		&& (method.value !== "motortune" || (
			motorTuneSupported.value && tuneDriverId.value !== null && !tuneChipUnsupported.value && tuneSpeedUsable.value
			&& tuneHarmonicList.value.length > 0 && tuneHarmonicList.value.length <= MAX_CORRECTION_SLOTS
		)));

	// ── Measurement ──────────────────────────────────────────────────────────────
	/**
	 * The firmware's completed-sampling-run counter for an accelerometer
	 * (`sensors.accelerometers[].runs`, or `boards[].accelerometer.runs` before RRF 3.7.0-rc.2).
	 * Ticks the instant the CSV is closed — the authoritative "recording done" signal. Accel ids are
	 * "<canAddress>.0" (CAN boards) or "0" (mainboard).
	 */
	function readAccelRuns(accelId: string): number {
		return findAccelModelEntry(host.model(), parseInt(accelId, 10) || 0)?.runs ?? 0;
	}

	/** Resolve when the run counter rises above `from` (watched on the object model); reject on timeout. */
	function awaitAccelRun(accelId: string, from: number, timeoutMs: number): Promise<void> {
		return new Promise((resolve, reject) => {
			// May have already ticked between arming and now — don't miss the edge.
			if (readAccelRuns(accelId) > from) {
				resolve();
				return;
			}
			const stop = watch(() => readAccelRuns(accelId), (now) => {
				if (now > from) {
					cleanup();
					resolve();
				}
			});
			const timer = setTimeout(() => { cleanup(); reject(new Error(t("captureTimeout"))); }, timeoutMs);
			function cleanup(): void { stop(); clearTimeout(timer); }
		});
	}

	/** Machine motion status from the object model (e.g. "idle", "busy", "processing", "paused"). */
	function machineStatus(): string {
		return String((host.model() as { state?: { status?: string } }).state?.status ?? "");
	}

	/** Resolve once motion has stopped (status idle/paused/halted). Resolves on timeout — never blocks the run. */
	function awaitMotionIdle(timeoutMs: number): Promise<void> {
		const stopped = () => ["idle", "off", "halted", "paused", "pausing", "cancelling"].includes(machineStatus());
		return new Promise((resolve) => {
			if (stopped()) {
				resolve();
				return;
			}
			const stop = watch(machineStatus, () => { if (stopped()) { cleanup(); resolve(); } });
			const timer = setTimeout(() => { cleanup(); resolve(); }, timeoutMs);
			function cleanup(): void { stop(); clearTimeout(timer); }
		});
	}

	/** Resolve once motion has actually started (status left the idle set); reject after `timeoutMs`. */
	function awaitMotionBusy(timeoutMs: number): Promise<void> {
		const busy = () => !["idle", "off", "halted", "paused", "pausing", "cancelling"].includes(machineStatus());
		return new Promise((resolve, reject) => {
			if (busy()) {
				resolve();
				return;
			}
			const stop = watch(machineStatus, () => { if (busy()) { cleanup(); resolve(); } });
			const timer = setTimeout(() => { cleanup(); reject(new Error("motion never started")); }, timeoutMs);
			function cleanup(): void { stop(); clearTimeout(timer); }
		});
	}

	const io: MachineIO = {
		sendCode: async (code, quiet) => await host.sendCode(code, quiet),
		upload: async (path, content) => { await host.upload(path, content); },
		download: async (path) => await host.download(path),
		accelRuns: (accelId) => readAccelRuns(accelId),
		awaitAccelRun: (accelId, from, timeoutMs) => awaitAccelRun(accelId, from, timeoutMs),
		awaitIdle: (timeoutMs) => awaitMotionIdle(timeoutMs),
		awaitBusy: (timeoutMs) => awaitMotionBusy(timeoutMs),
		delete: async (path) => { await host.delete(path); },
		makeDirectory: async (path) => { await host.makeDirectory(path); },
	};

	// ── Accelerometer per axis ───────────────────────────────────────────────────
	// A bed-slinger wants X measured on the toolhead and Y on the bed, then one shaper fitted to both.
	/** Axis letter -> accelerometer id. An axis not listed uses the selected accelerometer. */
	const accelByAxis = ref<Record<string, string>>({});
	function setAxisAccel(axis: string, id: string): void {
		accelByAxis.value = { ...accelByAxis.value, [axis]: id };
	}
	function accelById(id: string | undefined): AccelerometerRef | undefined {
		return accelItems.value.find((a) => a.id === id);
	}
	function accelForAxis(axis: string): AccelerometerRef | undefined {
		return accelById(accelByAxis.value[axis]) ?? selectedAccel.value ?? accelItems.value[0];
	}
	const axisAccelRows = computed(() => (accelItems.value.length > 1 && selectedAxes.value.length > 0
		? selectedAxes.value.map((axis) => ({ axis, value: accelForAxis(axis)?.id ?? "" }))
		: []));
	const accelChoices = computed(() => accelItems.value.map((a) => ({ title: a.label, value: a.id })));

	// ── Test positions ───────────────────────────────────────────────────────────
	const positionModeItems = computed(() => (["centre", "five", "custom"] as const).map((value) => ({
		title: t(`positions.${value}`), value,
	})));

	/** The XY points to sweep from, or null for the plain centre (or an unusable custom list). */
	function sweepPositions(): Array<{ x: number; y: number }> | null {
		if (adv.value.positionMode === "custom") {
			const points = adv.value.customPositions.split(/[\n;]+/).map((l) => l.trim()).filter(Boolean)
				.map((l) => l.split(/[,\s]+/).map(Number));
			return points.length > 0 && points.every((p) => p.length === 2 && p.every((v) => Number.isFinite(v)))
				? points.map(([x, y]) => ({ x, y })) : null;
		}
		if (adv.value.positionMode !== "five") {
			return null;
		}
		const axes = (host.model() as { move?: { axes?: Array<{ letter?: string; min?: number; max?: number }> } }).move?.axes ?? [];
		const at = (letter: string, fraction: number): number => {
			const ax = axes.find((a) => a.letter === letter);
			return ax && typeof ax.min === "number" && typeof ax.max === "number" ? Math.round(ax.min + (ax.max - ax.min) * fraction) : 0;
		};
		return [[0.5, 0.5], [0.25, 0.25], [0.75, 0.25], [0.75, 0.75], [0.25, 0.75]].map(([x, y]) => ({ x: at("X", x), y: at("Y", y) }));
	}

	/** Every position is inside the machine - checked up front, not discovered after sweeping the first few. */
	function positionsReachable(points: Array<{ x: number; y: number }>): boolean {
		const axes = (host.model() as { move?: { axes?: Array<{ letter?: string; min?: number; max?: number }> } }).move?.axes ?? [];
		const inside = (letter: string, v: number): boolean => {
			const ax = axes.find((a) => a.letter === letter);
			return !ax || typeof ax.min !== "number" || typeof ax.max !== "number" || (v >= ax.min && v <= ax.max);
		};
		return points.every((p) => inside("X", p.x) && inside("Y", p.y));
	}

	/** What a fit is run with: the swept band, and the typed damping ratio if there is one. */
	function dampingOverride(): number | undefined {
		const z = adv.value.dampingOverride;
		return typeof z === "number" && z > 0 && z < 1 ? z : undefined;
	}
	function sweepFitOptions(): AnalyseOptions {
		return { minFreq: adv.value.startFreq, maxFreq: adv.value.endFreq, dampingRatio: dampingOverride() };
	}

	/**
	 * Sweep one axis from every test position and analyse the worst case of them. `keepShaper` is the
	 * verify pass, which must repeat exactly what the "before" measured.
	 */
	async function sweepAxis(
		accel: AccelerometerRef, axis: string, positions: Array<{ x: number; y: number }> | null,
		extra: { keepShaper?: boolean; restoreShaper?: ShaperState },
	): Promise<{ analysis: CaptureAnalysis; capture: ReturnType<typeof parseAccelCsv>; positions?: Array<TestPosition> }> {
		const activation = await resolveActivationCode(accel);
		if (!activation.ok) {
			throw new Error(error.value);
		}
		const sampleRate = await readAccelRate(accel.id);
		const analyses: Array<CaptureAnalysis> = [];
		let capture: ReturnType<typeof parseAccelCsv> | undefined;
		const measured: Array<TestPosition> = [];
		for (const pos of positions ?? [null]) {
			if (pos) {
				const feed = Math.min(axisLimits("X").maxFeedrate, axisLimits("Y").maxFeedrate);
				await sendMove(`G1 X${pos.x} Y${pos.y} F${feed} M400`);
			}
			const center = pos && axis === "X" ? pos.x : pos && axis === "Y" ? pos.y : centerOf(axis);
			const run = await raceCancellable(runSweepCapture(io, {
				accelerometer: accel, axis, center,
				startFreq: adv.value.startFreq, endFreq: adv.value.endFreq, hzPerSec: adv.value.hzPerSec,
				expectedSampleRate: sampleRate, programDir: effectiveProgramDir.value, ...axisLimits(axis), ...extra,
				activationCode: activation.code, activationSlot: activation.slot,
			}));
			const parsed = await parse(await raceCancellable(downloadCapture(io, run)), sweepFitOptions(), true);
			analyses.push(parsed.analysis);
			capture = capture ?? parsed.capture;
			if (pos) {
				measured.push({ x: pos.x, y: pos.y, peak: parsed.analysis.peaks[0]?.freq ?? null });
			}
		}
		return { analysis: worstCaseAnalysis(analyses), capture: capture!, positions: measured.length > 0 ? measured : undefined };
	}

	// ── Speed-profile directions ─────────────────────────────────────────────────
	const isCoreKinematics = computed(() => String((host.model() as { move?: { kinematics?: { name?: string } } }).move?.kinematics?.name ?? "")
		.toLowerCase().includes("core"));

	/** Pass length (mm) long enough for a usable stretch at `speed`, before the machine's own limits. */
	const profileLength = (speed: number): number => Math.max(120, speed * 1.5);

	/** Each motor's own diagonal on a core machine (when asked and derivable), else the selected axis. */
	function profileDirections(): Array<MotorOption> {
		const axis = selectedAxis.value;
		const motors = isCoreKinematics.value && adv.value.profileMotors
			? motorOptions.value.filter((o) => o.axes.length === 2 && o.axes.includes(axis)) : [];
		return motors.length > 0 ? motors
			: [{ motor: axis, label: axis, axes: [axis], direction: [1], stepFactor: 1, fullStepsPerMm: 1 }];
	}

	// ── Single-accelerometer activation (RRF >= 3.7.0-rc.1) ───────────────────────
	// M955/M956 collapsed to exactly one accelerometer active machine-wide, addressed via C rather
	// than P for board SELECTION - but P0 must still be sent explicitly, never omitted (confirmed on
	// real hardware, both boards on RC1: omitting it fails "M955: missing parameter 'P'" despite the
	// RRF changelog describing P as "zero or omitted"; the firmware still requires the token present,
	// it just ignores its value once validated <1). Reconfiguring one (M955 P0 C"...") deletes and
	// recreates the accelerometer object - which resets its orientation to identity unless resupplied
	// in the SAME command. See src/config/firmwareVersion.ts's MIN_ACCEL_FIRMWARE for the exact
	// threshold this reuses (a separate constant from motortune's own gate, even though both happen to
	// be "3.7.0-rc.1" today).
	// Which scheme the machine speaks is decided by the MAINBOARD's firmware alone (see
	// ../config/accelScheme.ts for why - M955/M956 are validated and slotted there, whatever board the
	// accelerometer is on), so these take no board argument.
	function usesNewAccelScheme(): boolean {
		return accelScheme(host.model()) !== "legacy";
	}

	/** Whether the machine speaks the multi-accelerometer scheme (RRF >= 3.7.0-rc.1+1, up to 10 independent
	 *  slots). Under it every board's own M955 line always lands in config.g regardless of scope (see
	 *  machineConfig.ts's planAccelSave), so the "this tool only / all tools" choice from the single-slot
	 *  era no longer has a real second option to offer - saveOrientationToConfig skips the dialog outright. */
	function usesMultiAccelScheme(): boolean {
		return accelScheme(host.model()) === "multi";
	}

	/** Live OM lookup for a board's CURRENT orientation/resolution/rate - used to seed the orientation
	 *  registry the first time a board is seen this session (the OM is always current; config.g/tpost
	 *  text goes stale the instant an orientation is applied at runtime only). */
	function liveAccelState(canAddress: number): { orientation: number; resolution: number; samplingRate: number; uniqueId: string | null } | null {
		const entry = findAccelModelEntry(host.model(), canAddress);
		if (!entry) {
			return null;
		}
		return {
			orientation: entry.orientation ?? 20, resolution: entry.resolution ?? 10,
			samplingRate: entry.samplingRate ?? 1000, uniqueId: entry.board?.uniqueId ?? null,
		};
	}

	/** Build a full M955 P<slot> C"..." I<n> line using an EXPLICIT orientation, bypassing the
	 *  orientation registry entirely - for axescheck's identity-neutralize/restore, which measures
	 *  against a temporary probe value (never the user's real orientation) and must not overwrite the
	 *  registry with it. Returns null when this accelerometer's wiring can't be found anywhere (R3).
	 *  `slot` is `wiring.slot` verbatim (0 on single-slot firmware, since that's the only value any
	 *  line there could legally have - see AccelWiring.slot) so the caller can also arm the matching
	 *  M956 P<slot>, never a hardcoded 0 once more than one accelerometer can be configured. */
	async function buildActivationCodeWithOrientation(accel: AccelerometerRef, orientation: string): Promise<{ code: string; slot: number } | null> {
		const wiring = await resolveAccelWiring(host, accel);
		if (!wiring) {
			return null;
		}
		// Only P, C and I: never send `S` (caps the sampling rate below what some chips, e.g. the LIS2DW,
		// can do), `Q` or `R` - the firmware defaults apply to all three.
		return { code: `M955 P${wiring.slot} C"${wiring.cSpec}" I${orientation}`, slot: wiring.slot };
	}

	/**
	 * Build the full M955 activation line for `accel` using its registry orientation, or null if it
	 * can't be activated under the new scheme (no wiring found anywhere - R3 - or never configured at
	 * all). Reissued before every single measurement, unconditionally (R2) - there is no "skip if
	 * already active" optimisation, since nothing tells this plugin whether some other code path
	 * repointed the active accelerometer since the last capture.
	 */
	async function buildActivationCode(accel: AccelerometerRef): Promise<{ code: string; slot: number } | null> {
		const canAddress = accelCanAddress(accel);
		const live = liveAccelState(canAddress);
		const registry = loadOrientationRegistry();
		let entry = findOrientationEntry(registry, canAddress, live?.uniqueId ?? null);
		if (!entry && live) {
			// First time this board is seen this session (or its uniqueId changed) - seed from the OM,
			// which is always current, rather than from config.g's possibly-stale I (R4).
			entry = {
				canAddress, uniqueId: live.uniqueId, orientation: live.orientation,
				resolution: live.resolution, samplingRate: live.samplingRate,
			};
			saveOrientationEntry(entry);
		}
		if (!entry) {
			return null; // board never configured at all - nothing to reactivate
		}
		const wiring = await resolveAccelWiring(host, accel);
		if (!wiring) {
			return null;
		}
		const code = `M955 P${wiring.slot} C"${wiring.cSpec}" I${entry.orientation}`; // never S/Q/R: firmware defaults
		return { code, slot: wiring.slot };
	}

	/**
	 * Resolve the `activationCode` to pass into a capture for `accel`, gated on the mainboard's firmware
	 * (`usesNewAccelScheme`), which is what validates the M955/M956 it will send. Sets the `wiringMissing`
	 * error and tells the caller to abort when this accelerometer needs an activation line and none
	 * could be built, rather than falling through to a P-based call that firmware would reject.
	 */
	async function resolveActivationCode(accel: AccelerometerRef): Promise<{ ok: true; code: string | undefined; slot: number | undefined } | { ok: false }> {
		const inactive = inactiveToolFor(accel);
		if (inactive) {
			error.value = t("accel.toolNotActive", { tool: inactive });
			return { ok: false };
		}
		// RRF >= 3.7.0-rc.2 reports every accelerometer's own slot in the object model, and each slot is
		// independent - nothing needs re-activating, the recorder is simply armed as `M956 P<slot>`.
		// (Reissuing `M955 C` here would even be harmful: the object model carries no `Q`, so it would
		// silently drop a custom SPI clock, and it needlessly resets the object on the board.)
		if (accel.slot !== undefined) {
			return { ok: true, code: undefined, slot: accel.slot };
		}
		if (!usesNewAccelScheme()) {
			return { ok: true, code: undefined, slot: undefined };
		}
		const built = await buildActivationCode(accel);
		if (!built) {
			error.value = t("orientation.wiringMissing");
			return { ok: false };
		}
		return { ok: true, code: built.code, slot: built.slot };
	}

	/** The accelerometer the rate check would run on - the picked one, else the first (as canMeasure does). */
	const rateCheckAccel = computed(() => selectedAccel.value ?? accelItems.value[0] ?? null);
	const canCheckAccelRate = computed(() => isConnected.value && !running.value && !loadingCapture.value && !rateProbing.value
		&& rateCheckAccel.value !== null && inactiveToolFor(rateCheckAccel.value) === null);
	/** What the rate check found for the selected accelerometer, beside what M955 is configured for (when the model says). */
	const accelRateReadout = computed(() => {
		const accel = rateCheckAccel.value;
		const measured = accel ? measuredRates.value[accel.id] : undefined;
		if (!accel || !measured) {
			return null;
		}
		const configured = findAccelModelEntry(host.model(), accelCanAddress(accel))?.samplingRate;
		return { measured: measured.rate, overflows: measured.overflows, configured: configured && configured > 0 ? configured : null };
	});

	/** Record ~100 stationary samples and read the sampling rate the firmware writes into the file. */
	async function checkAccelRate(): Promise<void> {
		const accel = rateCheckAccel.value;
		if (!accel || !canCheckAccelRate.value) {
			return;
		}
		error.value = "";
		rateProbing.value = true;
		let csvPath: string | undefined;
		try {
			const activation = await resolveActivationCode(accel);
			if (!activation.ok) {
				return;
			}
			const run = await runRateProbe(io, { accelerometer: accel, activationCode: activation.code, activationSlot: activation.slot });
			csvPath = run.csvPath;
			const cap = parseAccelCsv(await downloadCapture(io, run, 20000));
			measuredRates.value = { ...measuredRates.value, [accel.id]: { rate: Math.round(cap.samplingRate), overflows: cap.overflows } };
		} catch (e) {
			error.value = t("accel.rateCheckFailed", { reason: e instanceof Error ? e.message : String(e) });
		} finally {
			rateProbing.value = false;
			if (csvPath && io.delete) {
				try { await io.delete(csvPath); } catch { /* best-effort - the file is tiny */ }
			}
		}
	}

	// Which discovered accelerometers have no recorded wiring (new-scheme firmware only) - a SEPARATE
	// ref, not folded into the accelItems/selectedAccel/currentToolNumber watcher chain above (see
	// CLAUDE.md's note on that chain needing `{ immediate: true }` and not gaining an untested fourth
	// dependency), and not a plain `computed` because the check needs async host I/O (config.g/tpost
	// text), which a computed can't do. selectedAccel/autoSelectAccel keep reading the base `accelItems`
	// unaffected - an accelerometer with missing wiring is still selectable (R3: "shown, not hidden"),
	// just visually flagged for the template.
	const wiringMissingIds = ref<Set<string>>(new Set());
	watch(accelItems, async (items) => {
		if (items.length === 0) {
			wiringMissingIds.value = new Set();
			return;
		}
		// Vue does not await/catch an async watcher callback - an unswallowed rejection here (e.g. a
		// config.g read failing while briefly disconnected) becomes an unhandled promise rejection,
		// which fails CI outright even with every test green (see CLAUDE.md). This is best-effort
		// discovery, not a user-facing action, so a failure here should leave the existing flags alone
		// rather than surface an error the user didn't ask for.
		try {
			const missing = new Set<string>();
			for (const item of items) {
				// An object-model port (RRF >= 3.7.0-rc.2) is the wiring, so nothing can be missing.
				if (item.slot !== undefined) {
					continue;
				}
				// Wiring lookup is only meaningful once the machine speaks the new scheme.
				if (usesNewAccelScheme() && !(await resolveAccelWiring(host, item))) {
					missing.add(item.id);
				}
			}
			wiringMissingIds.value = missing;
		} catch {
			// leave wiringMissingIds as it was - a stale/absent flag is far less harmful than a crash
		}
	}, { immediate: true });

	/** accelItems augmented with `wiringMissing`, for the picker template only. */
	const accelItemsForPicker = computed<Array<AccelerometerRef>>(() => accelItems.value.map((a) => ({
		...a, wiringMissing: wiringMissingIds.value.has(a.id),
	})));
	/** For the single-accelerometer (non-select) fallback display, which reads the base `selectedAccel`
	 *  rather than `accelItemsForPicker` - avoids an inline re-lookup (and Vue-2-template optional
	 *  chaining risk) in either template. */
	const selectedAccelWiringMissing = computed(() => !!selectedAccel.value && wiringMissingIds.value.has(selectedAccel.value.id));

	/** Centre of the selected axis's travel, from the object model (fallback: current position). */
	function axisCenter(): number {
		const axes = (host.model() as { move?: { axes?: Array<{ letter?: string; min?: number; max?: number; userPosition?: number | null }> } }).move?.axes ?? [];
		const ax = axes.find((a) => a.letter === selectedAxis.value);
		if (ax && typeof ax.min === "number" && typeof ax.max === "number" && ax.max > ax.min) {
			return Math.round((ax.min + ax.max) / 2);
		}
		return ax?.userPosition ?? 0;
	}

	/** Centre of an arbitrary axis's travel (for the dual-axis belt test). */
	function centerOf(letter: string): number {
		const axes = (host.model() as { move?: { axes?: Array<{ letter?: string; min?: number; max?: number }> } }).move?.axes ?? [];
		const ax = axes.find((a) => a.letter === letter);
		return ax && typeof ax.min === "number" && typeof ax.max === "number" && ax.max > ax.min
			? Math.round((ax.min + ax.max) / 2) : 0;
	}

	/**
	 * The axis's own configured motion limits (M201 acceleration, M203 speed), so test excitation
	 * scales with what the machine can actually do instead of a fixed, conservative default - and so
	 * the "quick test move" and every other native move runs at the printer's real cruising speed.
	 * Falls back to the previous hardcoded defaults if the object model doesn't have the axis yet.
	 */
	function axisLimits(letter: string): { maxAccel: number; maxFeedrate: number } {
		const axes = (host.model() as { move?: { axes?: Array<{ letter?: string; acceleration?: number; speed?: number }> } }).move?.axes ?? [];
		const ax = axes.find((a) => a.letter === letter);
		return {
			maxAccel: ax?.acceleration && ax.acceleration > 0 ? ax.acceleration : 10000,
			maxFeedrate: ax?.speed && ax.speed > 0 ? ax.speed * 60 : 30000, // object model speed is mm/s; G-code F is mm/min
		};
	}

	/** The machine's currently-configured shaper (M593), read straight off the object model - RRF
	 * exposes move.shaping.{type,frequency,damping} directly, no G-code reply parsing needed. */
	function currentShaperState(): ShaperState {
		const s = (host.model() as { move?: { shaping?: { type?: string; frequency?: number; damping?: number } } }).move?.shaping;
		return { type: s?.type ?? "none", frequency: s?.frequency ?? 0, damping: s?.damping ?? 0 };
	}

	/**
	 * Run `fn` with input shaping disabled, restoring whatever was actually configured beforehand once
	 * it's done (even on failure/cancellation) - M593 is a persistent override, so leaving it disabled
	 * after a "quick test move" or vibration profile would silently leave the machine printing
	 * unshaped until the user noticed and reapplied one themselves.
	 */
	async function withShaperDisabled<T>(fn: () => Promise<T>): Promise<T> {
		const prev = currentShaperState();
		// Quiet both ways: M593 has no reply of its own, so anything DWC would pop up under this title is a
		// firmware message belonging to a neighbouring command (e.g. the M970.3 correction report).
		await io.sendCode('M593 P"none"', true);
		try {
			return await fn();
		} finally {
			const restore = shaperRestoreGcode(prev);
			if (restore) {
				await io.sendCode(restore, true);
			}
		}
	}

	/**
	 * Move to the user-set Z height (if any) before measuring. RRF's own M208 soft limits still apply to
	 * a normal G1 move (only G1/G0 H2 bypasses them), so an out-of-range value surfaces as a normal
	 * G-code error from sendCode rather than needing to be pre-validated here.
	 */
	async function moveToZIfSet(): Promise<void> {
		if (typeof adv.value.zHeight === "number" && !Number.isNaN(adv.value.zHeight)) {
			await sendMove(`G1 Z${adv.value.zHeight} F600 M400`);
		}
	}

	/**
	 * A positioning move, sent quiet: RRF's HTTP reply can be a stale one from an earlier query, which DWC
	 * then pops up under the move's own code as e.g. "Driver 6 waveform correction: ..." on a G1. An error
	 * reply still stops the run, like orchestrator.ts's `sendChecked`.
	 */
	async function sendMove(code: string): Promise<void> {
		const reply = await io.sendCode(code, true);
		if (/^Error:/im.test(reply)) {
			throw new Error(reply.trim());
		}
	}

	/**
	 * Axis letters this task's own test motion exercises. A single-axis test's generated program only
	 * ever moves that one axis - so if the OTHER axis started off-centre it would just stay there - and
	 * even the tested axis is only walked toward centre gradually as a side effect of the excitation
	 * oscillation (its first pulse), not moved there directly. "custom" is excluded: the user's own
	 * G-code owns its motion.
	 */
	function axesForMethod(): Array<string> {
		if (method.value === "custom") {
			return [];
		}
		if (method.value === "sweep") {
			return selectedAxes.value.length ? selectedAxes.value : [selectedAxis.value];
		}
		if (method.value === "belts" || method.value === "axescheck") {
			return ["X", "Y"];
		}
		if (method.value === "motor" || method.value === "motortune") {
			return activeMotor.value?.axes ?? [];
		}
		return [selectedAxis.value]; // excite, move, profile
	}

	/** Send every axis this measurement will exercise directly to the centre of its travel before the
	 * test's own motion starts, in one combined move (rather than relying on the test's own excitation
	 * to walk it there, which never happens at all for an axis the test doesn't touch). */
	async function moveToCenters(axes: Array<string>): Promise<void> {
		if (axes.length === 0) {
			return;
		}
		const feed = Math.min(...axes.map((a) => axisLimits(a).maxFeedrate));
		const parts = axes.map((a) => `${a}${centerOf(a)}`).join(" ");
		await sendMove(`G1 ${parts} F${feed} M400`);
	}

	// ── Cancel a running measurement ─────────────────────────────────────────────
	// RRF has no way to interrupt an in-progress M98 macro from the same G-code channel other than a
	// full M112 emergency stop (which also disables heaters/drives - checked against the firmware
	// source, see CLAUDE.md), so this can't stop the machine's CURRENT motion. What it CAN do: give up
	// waiting immediately and stop the measurement from starting any FURTHER step (the next axis, the
	// next belt, ...), since the abandoned promise is simply never awaited again once this rejects.
	class MeasurementCancelledError extends Error {
		constructor() { super("Measurement cancelled"); this.name = "MeasurementCancelledError"; }
	}
	const cancelRequested = ref(false);

	function raceCancellable<T>(promise: Promise<T>): Promise<T> {
		if (cancelRequested.value) {
			return Promise.reject(new MeasurementCancelledError());
		}
		return new Promise<T>((resolve, reject) => {
			const stop = watch(cancelRequested, (v) => {
				if (v) {
					stop();
					reject(new MeasurementCancelledError());
				}
			});
			promise.then(
				(v) => { stop(); resolve(v); },
				(e) => { stop(); reject(e); },
			);
		});
	}

	/**
	 * The real belt motion time only depends on the sweep parameters and travel centres, so a repeat
	 * belt test with the same settings can reuse a previous measurement instead of re-probing (RRF has
	 * no way to stop an in-progress M956 recording early - see PLAN.md's B4 finding - so avoiding the
	 * probe run entirely isn't possible; caching it for repeat runs is the next best thing).
	 */
	function beltMotionCacheKey(startFreq: number, endFreq: number, hzPerSec: number, centerX: number, centerY: number): string {
		return `resonanceLab.beltMotionSec.${startFreq}-${endFreq}-${hzPerSec}-${centerX}-${centerY}`;
	}
	function readCachedBeltMotionSec(key: string): number | undefined {
		try {
			const n = parseFloat(window.localStorage.getItem(key) ?? "");
			return n > 0 ? n : undefined;
		} catch {
			return undefined; // storage disabled - just means this run re-probes
		}
	}
	function writeCachedBeltMotionSec(key: string, sec: number): void {
		try {
			window.localStorage.setItem(key, sec.toFixed(2));
		} catch {
			// storage disabled - not fatal, next run just re-probes too
		}
	}

	/**
	 * Read the accelerometer's currently-configured orientation (default 20 = identity).
	 *
	 * On new-scheme firmware this reads the object model directly (`liveAccelState`) instead of
	 * querying via G-code, confirmed against RRF source (`ConfigureAccelerometer`/`StartAccelerometer`
	 * in Accelerometers.cpp - not the changelog, whose "P is zero or omitted" description turned out
	 * not to match either handler): `P` is `gb.MustSee`-mandatory and `GetLimitedUIValue`-capped to
	 * `[0, ActualMaxAccelerometers)` = `{0}` in BOTH the query and configure forms of M955, so
	 * `accelId`'s old board.driver shape (e.g. "121.0") is never a valid value to send as `P` here -
	 * and even `P0` would report on whichever board RRF's own `configs[0].boardAddress` bookkeeping
	 * currently points at (whatever was last configured with `M955 C`), not necessarily `accelId`'s
	 * own board. The object model's `boards[N].accelerometer` is populated per board independently of
	 * which one is globally active, so it answers "this board's own configured orientation" correctly
	 * regardless - the same source `buildActivationCode` already trusts for the same reason.
	 */
	async function readAccelOrientation(accelId: string): Promise<number> {
		const canAddress = parseInt(accelId, 10) || 0;
		if (usesNewAccelScheme() || findAccelModelEntry(host.model(), canAddress)?.slot !== undefined) {
			return liveAccelState(canAddress)?.orientation ?? 20;
		}
		try {
			const reply = await io.sendCode(`M955 P${accelId}`, true);
			const m = /orientation[:\s]+(\d+)/i.exec(reply);
			return m ? parseInt(m[1], 10) : 20;
		} catch {
			return 20;
		}
	}

	/**
	 * Read the accelerometer's real sample rate (Hz). The recorder is armed for a fixed sample COUNT,
	 * so this must match reality: assume too high and M956 keeps sampling long after the motion ends
	 * (machine idle while the recording finishes — the 20-30s belt-test stall). Default 1000 if
	 * unavailable. Same new-scheme-vs-legacy split as `readAccelOrientation`, for the same reason.
	 */
	async function readAccelRate(accelId: string): Promise<number> {
		const canAddress = parseInt(accelId, 10) || 0;
		if (usesNewAccelScheme() || findAccelModelEntry(host.model(), canAddress)?.slot !== undefined) {
			// The model's own rate when it reports one (rc.2); else one read back by "check sampling rate".
			const reported = findAccelModelEntry(host.model(), canAddress)?.samplingRate;
			const rate = reported ?? measuredRates.value[accelId]?.rate ?? liveAccelState(canAddress)?.samplingRate;
			return rate !== undefined && rate >= 100 && rate <= 20000 ? rate : 1000;
		}
		try {
			const reply = await io.sendCode(`M955 P${accelId}`, true);
			const rate = parseAccelRateFromReport(reply);
			return rate >= 100 && rate <= 20000 ? rate : 1000;
		} catch {
			return 1000;
		}
	}

	// ── Motor waveform tuning (motortune task) ────────────────────────────────────
	// Never hardcode a board list here (upstream's own list has already grown once and will grow
	// again) - detection is: firmware gate (visibility) + axis.phaseStep / driver mode (command choice)
	// + IOIN chip read (informative) + a runtime query-form probe (the actual capability check, in
	// measure()). See ../config/motorTuneSupport.ts for the pure parts of that.

	interface TuneModelAxis {
		letter?: string;
		phaseStep?: boolean | null;
		drivers?: Array<{ board?: number | null; driver?: number }>;
	}

	function tuneAxis(): TuneModelAxis | undefined {
		const motor = activeMotor.value;
		if (!motor) {
			return undefined;
		}
		const axes = (host.model() as { move?: { axes?: Array<TuneModelAxis> } }).move?.axes ?? [];
		return axes.find((a) => a.letter === motor.motor);
	}

	// Gate: the mainboard AND the driver's own board (which may be a CAN expansion board) must both
	// be new enough. Fails closed (R2) - missing/unparseable firmware means unsupported, never "assume
	// it's fine". This is what keeps the task off the rail entirely below MIN_TUNE_FIRMWARE (see
	// goalTasks above), not merely disabled - the command may not exist in the firmware at all.
	const motorTuneSupported = computed(() => motorTuneSupportedFor(host.model(), motorOptions.value.map((o) => o.motor)));

	// Command choice: a driver that commutates in software - an axis in phase stepping, or a driver in
	// closed / assisted-open loop (`direct` mode), which DWC's own plugin also tunes with M970.3 - takes a
	// free-phase correction (harmonics 2 & 4); anything else has only the driver's sine table (phase
	// constrained to 0/180, harmonic 4 only - coil imbalance isn't representable there). The name is
	// historical: it is bound by both page templates, which read it as "free-phase correction".
	//
	// A TMC5160/TMC2240 whose axis is still in step/dir mode qualifies too (`m970Capable`): the firmware
	// accepts M970.3 for it once phase stepping is switched on, which this task does for the length of
	// the run (see `tuneNeedsPhaseMode`). Chip detection alone never decides it - the M970.3 query probe
	// has to answer first - and DWC 3.6 has no phase stepping at all (`host.supportsPhaseStepping`).
	const m970Capable = ref(false);
	const tuneInPhaseMode = computed(() => {
		const motor = activeMotor.value;
		return motor ? usesFreePhaseCorrection(host.model(), motor.motor) : false;
	});
	const tunePhaseStepping = computed(() => tuneInPhaseMode.value || (host.supportsPhaseStepping !== false && m970Capable.value));
	/** Free-phase tuning on an axis that isn't in phase stepping yet - the run switches it on, then back off. */
	const tuneNeedsPhaseMode = computed(() => tunePhaseStepping.value && !tuneInPhaseMode.value);
	const tuneCommand = computed(() => (tunePhaseStepping.value ? "M970.3" : "M569.2"));
	const tuneConstrain = computed(() => !tunePhaseStepping.value);

	// Which electrical harmonics to tune (S values; S is full-step order S/4). Only a free-phase driver
	// can represent more than one - the sine table takes harmonic 4 alone, whatever is ticked.
	//
	// The flow is survey-first: one capture of the uncorrected motor measures all sixteen harmonics, and the
	// four strongest are the only ones offered afterwards (a driver holds at most four corrections at once).
	// Until a survey of THIS motor/speed/length exists every chip is greyed out - unless the user ticks
	// `tuneManual`, which lifts the survey restriction (never the physical limits: an order above Nyquist
	// can't be measured, and more than four can't be held).
	const tuneSelected = ref<Array<number>>([]);
	const tuneManual = ref(false);
	watch(tuneManual, (manual) => {
		if (manual && tuneSelected.value.length === 0) {
			tuneSelected.value = [...DEFAULT_TUNE_HARMONICS];
		}
	});

	interface TuneSurvey {
		/** What the survey was taken for - motor, driver, speed and length. Quiet is relative to the test speed. */
		key: string;
		rows: Array<SurveyRow>;
		/** The (up to four) harmonics worth tuning, strongest first - also the order to tune in. */
		top: Array<number>;
		sampleRate: number;
		samples: number;
		overflows: number;
		/** The fundamental each move direction locked onto, so a tune at this speed starts from an established lock. */
		lockLegs: Array<number>;
	}
	const tuneSurveyData = ref<TuneSurvey | null>(null);
	const tuneSurveyKey = computed(() => `${activeMotor.value?.motor}|${tuneDriverId.value}|${adv.value.tuneSpeed}|${adv.value.tuneLength}`);
	const tuneSurveyValid = computed(() => tuneSurveyData.value !== null && tuneSurveyData.value.key === tuneSurveyKey.value);
	/** A survey exists but the motor, speed or length changed since - it no longer describes this run. */
	const tuneSurveyStale = computed(() => tuneSurveyData.value !== null && !tuneSurveyValid.value);
	const tuneSurveyRows = computed(() => (tuneSurveyValid.value ? tuneSurveyData.value!.rows : []));
	const tuneSurveyTop = computed(() => (tuneSurveyValid.value ? tuneSurveyData.value!.top : []));

	/** Full-step frequency of the configured test move, or null while the speed/length can't describe one. */
	const tuneFullStepHz = computed<number | null>(() => {
		const motor = activeMotor.value;
		if (!motor || adv.value.tuneSpeed <= 0 || adv.value.tuneLength <= 0) {
			return null;
		}
		return fullStepFrequency(buildMotorMove(motor, host.model(), adv.value.tuneLength, adv.value.tuneSpeed));
	});

	type TuneChipReason = "nyquist" | "survey" | "notTop" | "unstable";
	// A valid survey knows the rate its capture really ran at - the same one the run-start check used - so
	// the chips agree with it. The configured rate is only the estimate before any survey exists; judging a
	// finished survey by it could grey out every chip, including the four it had just chosen.
	const tuneChipRate = computed(() => (tuneSurveyValid.value ? tuneSurveyData.value!.sampleRate : tuneNominalRate.value));
	const tuneHarmonicOptions = computed(() => TUNE_HARMONICS.map((harmonic) => {
		let reason: TuneChipReason | null = null;
		if (tuneFullStepHz.value !== null && !harmonicFeasible(harmonic, tuneFullStepHz.value, tuneChipRate.value * TUNE_RATE_MARGIN)) {
			reason = "nyquist";
		} else if (!tuneManual.value) {
			const row = tuneSurveyData.value?.rows.find((r) => r.harmonic === harmonic);
			reason = !tuneSurveyValid.value ? "survey" : tuneSurveyTop.value.includes(harmonic) ? null
				: row && row.measurable && !row.quiet && !row.stable ? "unstable" : "notTop";
		}
		return {
			harmonic, order: harmonicOrder(harmonic), title: `S${harmonic} · ${harmonicOrder(harmonic)}×`,
			disabled: reason !== null, reason: reason ? t(`motorTune.chipReason.${reason}`) : "",
		};
	}));
	const tuneHarmonicList = computed(() => (tunePhaseStepping.value
		? TUNE_HARMONICS.filter((h) => tuneSelected.value.includes(h) && !tuneHarmonicOptions.value[h - 1].disabled)
		: [4]));
	const tuneSurveyChosen = computed(() => (tunePhaseStepping.value && !tuneManual.value && tuneSurveyValid.value ? tuneSurveyTop.value : []));
	/**
	 * Survey harmonics that were never read because they sit above Nyquist at the survey's speed - not the same
	 * as quiet - with the speed (mm/s) at which S1-S8 would all be in reach. Null when nothing was out of reach.
	 */
	const tuneSurveyUnmeasured = computed<{ count: number; speed: number } | null>(() => {
		const motor = activeMotor.value;
		if (!motor || !tuneSurveyValid.value) {
			return null;
		}
		const data = tuneSurveyData.value!;
		const count = data.rows.filter((r) => !r.measurable).length;
		if (count === 0) {
			return null;
		}
		const speed = Math.floor(maxTuneSpeed([5, 6, 7, 8], motor, data.sampleRate * TUNE_RATE_MARGIN) * 10) / 10;
		return { count, speed };
	});
	/** Selected harmonics beyond what a driver can hold at once (see MAX_CORRECTION_SLOTS); 0 when the selection fits. */
	const tuneExcess = computed(() => Math.max(0, tuneHarmonicList.value.length - MAX_CORRECTION_SLOTS));
	const numTuneMoves = computed(() => estimateTuneMoves(tuneHarmonicList.value.length, tuneConstrain.value, false));

	/** DriverId -> the P parameter for M970.3/M569.2: "0" on the mainboard, "1.2" for board 1 driver 2. */
	const tuneDriverId = computed<string | null>(() => {
		const d = tuneAxis()?.drivers?.[0];
		if (!d || typeof d.driver !== "number") {
			return null;
		}
		return d.board ? `${d.board}.${d.driver}` : `${d.driver}`;
	});

	// Chip identification: informative only, never gating (the firmware check above already controls
	// visibility) - the object model carries no chip-type field at all, so this is read directly off
	// the driver via its IOIN register (see ../config/driverChip.ts, modelled on duet-tmc-tuner).
	const detectedChip = ref<DriverChip | null>(null);
	const detectingChip = ref(false);
	const tuneChipUnsupported = computed(() => detectedChip.value !== null && !supportsWaveformCorrection(detectedChip.value.family));

	// A failed read is "no value", never an exception: this runs from a watcher the moment the page opens,
	// where a rejection would surface as a popup of its own.
	async function readTuneReg(addr: number): Promise<number | null> {
		try {
			return parseRegisterValue(await io.sendCode(`M569.2 P${tuneDriverId.value} R${addr}`, true));
		} catch {
			return null;
		}
	}

	/** Whether the firmware answers a `M970.3 P<drv>` query for this driver (a query only - nothing is written). */
	async function probeM970(drv: string): Promise<boolean> {
		try {
			const reply = await io.sendCode(`M970.3 P${drv}`, true);
			return !/^Error/im.test(reply) && /waveform correction/i.test(reply);
		} catch {
			return false;
		}
	}

	/** Chip found per driver this session - re-opening the page or re-selecting a motor must not re-read registers. */
	const chipByDriver = new Map<string, DriverChip>();

	// The FIRST M569.2 register read after a page load is often stale - RRF returns a cached/empty
	// value before the driver is actually read. Retry until the VERSION byte resolves. Straight from
	// duet-tmc-tuner's detectChip(); do not remove the retry.
	async function detectChip(): Promise<DriverChip | null> {
		if (!tuneDriverId.value) {
			return null;
		}
		const known = chipByDriver.get(tuneDriverId.value);
		if (known) {
			return known;
		}
		// The TMC5160/2240 register map first - those are the chips that can carry a correction, and the
		// other read is only worth sending when this one doesn't identify the chip.
		let match: DriverChip | null = null;
		for (let attempt = 0; attempt < 4 && !match; attempt++) {
			if (attempt > 0) {
				await new Promise((resolve) => setTimeout(resolve, 200));
			}
			const spi = await readTuneReg(IOIN_ADDRESSES.spi);
			match = chipFromIoin({ spi });
			if (!match) {
				match = chipFromIoin({ uart: await readTuneReg(IOIN_ADDRESSES.uart), spi });
			}
		}
		if (match) {
			chipByDriver.set(tuneDriverId.value, match);
		}
		return match;
	}

	// Re-detect whenever the tuning task is opened or the selected motor changes - not on every page
	// load regardless of task, which would spam the G-code console with register reads for a task the
	// user isn't even looking at. Keyed on the motor's LETTER, not the `activeMotor` object itself:
	// that computed rebuilds a fresh object from the live object model, so its identity changes on
	// every model update - and a tuning run is nothing but moves, so the model updates continuously
	// throughout. Watching the object would re-fire mid-search, wiping detectedChip back to null and
	// sending a fresh round of M569.2 register-read probes interleaved with the actual tuning
	// commands, sometimes leaving the result stamped with a null chip (shows as "?") even though
	// detection had already succeeded.
	watch([method, () => activeMotor.value?.motor], async ([m, motorLetter]) => {
		if (m !== "motortune" || !motorLetter) {
			return;
		}
		detectedChip.value = null;
		m970Capable.value = false;
		if (!motorTuneSupported.value) {
			return;
		}
		detectingChip.value = true;
		try {
			detectedChip.value = await detectChip();
			// A TMC5160/2240 on an axis that isn't phase stepping yet: ask the firmware whether it takes
			// M970.3 for this driver (the real capability check - the chip only says it's worth asking).
			if (detectedChip.value && supportsWaveformCorrection(detectedChip.value.family) && !tuneInPhaseMode.value
				&& host.supportsPhaseStepping !== false && tuneDriverId.value) {
				m970Capable.value = await probeM970(tuneDriverId.value);
			}
		} catch {
			// informative only - never let it escape a watcher as an unhandled rejection (a popup of its own)
		} finally {
			detectingChip.value = false;
		}
	}, { immediate: true });

	// Aim the default speed at a ~400Hz full-step frequency: strong signal, well under Nyquist on
	// common accelerometers - but never above what the HIGHEST selected harmonic allows (order 2 sits
	// at twice the full-step frequency). Re-applied whenever the motor or the selection changes, unless
	// the user has typed their own value (anything other than the last value set here, or 0 = "not yet
	// defaulted"). {immediate:true} is required, the same as the accelerometer auto-select chain, or
	// the initial synchronous default is never observed. Keyed on the motor LETTER and the selection,
	// not `activeMotor` itself, which is rebuilt on every model poll.
	let autoTuneSpeed = 0;
	let autoTuneLength = 0;
	// The cap follows the selected accelerometer's configured rate when the object model reports one
	// (1000 Hz otherwise), so a slower accelerometer isn't handed a default its harmonics can't reach.
	const tuneNominalRate = computed(() => {
		const accel = selectedAccel.value ?? accelItems.value[0];
		const rate = accel ? findAccelModelEntry(host.model(), accelCanAddress(accel))?.samplingRate : undefined;
		return rate !== undefined && rate > 0 ? rate : 1000;
	});
	watch([() => activeMotor.value?.motor, tuneNominalRate], () => {
		const motor = activeMotor.value;
		if (!motor) {
			return;
		}
		if (adv.value.tuneSpeed === 0 || adv.value.tuneSpeed === autoTuneSpeed) {
			const cap = Math.floor(maxTuneSpeed([], motor, tuneNominalRate.value * TUNE_RATE_MARGIN) * 10) / 10;
			autoTuneSpeed = Math.min(cap, Math.round((400 / motor.fullStepsPerMm / motor.stepFactor) * 10) / 10);
			adv.value.tuneSpeed = autoTuneSpeed;
		}
		if (adv.value.tuneLength === 0 || adv.value.tuneLength === autoTuneLength) {
			autoTuneLength = Math.min(Math.round(maxLength(motor, host.model()) / 2), Math.floor(adv.value.tuneSpeed * 5));
			adv.value.tuneLength = autoTuneLength;
		}
	}, { immediate: true });

	/** The tuning move never reaches its feedrate (a triangular profile) - nothing to analyse. */
	const tuneSpeedUsable = computed(() => {
		const motor = activeMotor.value;
		if (!motor || adv.value.tuneSpeed <= 0 || adv.value.tuneLength <= 0) {
			return false;
		}
		return constantSpeedWindow(buildMotorMove(motor, host.model(), adv.value.tuneLength, adv.value.tuneSpeed)).duration > 0;
	});

	/** Live "measuring harmonic N, move M/T" status text while a tuning run is in progress. */
	const tuneStatus = ref("");
	/** Off/on comparison from the last "Verify corrections" (cleared by any fresh measurement or task change). */
	const tuneCheck = ref<{ rows: Array<TuneCheckRow>; overflows: number } | null>(null);
	/** Snapshot of the driver's corrections before this run started (from the probe reply) - R1: what
	 *  cancel/error/Discard restore to. */
	const previousCorrections = ref<Array<PhaseCorrection>>([]);

	// ── Diagnostics log ──────────────────────────────────────────────────────────
	// Every survey, tune and verify run's captures, kept in memory (a plain array - a reactive deep proxy over
	// hundreds of numbers per capture would buy nothing, the page only needs the count) and exported as JSON.
	const tuneLogRuns: Array<DiagRun> = [];
	const tuneLogCount = ref(0);

	/** The corrections live on the driver, tracked by the code that writes them so each capture can say what was applied. */
	function liveCorrections(held: ReadonlyArray<PhaseCorrection>): {
		set(harmonic: number, magnitude: number, phase: number): void;
		list(): Array<DiagCorrection>;
	} {
		const map = new Map<number, DiagCorrection>(held.map((c) => [c.harmonic, { ...c }]));
		return {
			set: (harmonic, magnitude, phase) => {
				if (magnitude > 0) {
					map.set(harmonic, { harmonic, magnitude, phase });
				} else {
					map.delete(harmonic);
				}
			},
			list: () => Array.from(map.values()).sort((a, b) => a.harmonic - b.harmonic),
		};
	}

	function beginDiagRun(
		kind: DiagRunKind, accel: AccelerometerRef, motor: MotorOption, move: MotorMove, sampleRate: number,
		extra: Record<string, unknown>,
	): DiagRun {
		const model = host.model() as {
			boards?: Array<{ canAddress?: number; shortName?: string; firmwareVersion?: string }>;
			move?: { kinematics?: { name?: string } };
		};
		const run = startRun(kind, {
			motor: motor.motor, motorLabel: motor.label, fullStepsPerMm: motor.fullStepsPerMm, stepFactor: motor.stepFactor,
			driverId: tuneDriverId.value, command: tuneCommand.value, chip: detectedChip.value?.chip ?? null,
			phaseStepping: tunePhaseStepping.value,
			kinematics: model.move?.kinematics?.name ?? null,
			accelerometer: { id: accel.id, label: accel.label, configuredRate: tuneNominalRate.value, expectedRate: sampleRate },
			boards: (model.boards ?? []).map((b) => ({ canAddress: b.canAddress ?? 0, shortName: b.shortName ?? null, firmwareVersion: b.firmwareVersion ?? null })),
			move: {
				speedMmS: move.feedrate / 60, lengthMm: move.distance, acceleration: move.acceleration,
				fullStepHz: fullStepFrequency(move), constantSpeedWindow: constantSpeedWindow(move),
			},
			previousCorrections: previousCorrections.value.map((c) => ({ ...c })),
			...extra,
		});
		pushRun(tuneLogRuns, run);
		tuneLogCount.value = tuneLogRuns.length;
		return run;
	}

	function endDiagRun(run: DiagRun, outcome: "completed" | "cancelled" | "error", error?: string, result?: unknown): void {
		finishRun(run, outcome, error);
		if (result !== undefined) {
			run.result = result;
		}
	}

	/** Save every logged run as one JSON file, for inspecting a tuning session afterwards. */
	function exportTuneDiagnostics(): void {
		try {
			const payload = buildDiagnosticsExport(tuneLogRuns, { page: "motor tuning", userAgent: typeof navigator === "undefined" ? null : navigator.userAgent });
			const blob = new Blob([JSON.stringify(payload)], { type: "application/json" });
			const url = URL.createObjectURL(blob);
			const link = document.createElement("a");
			link.href = url;
			link.download = `resonance-lab-motor-diagnostics-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
			document.body.appendChild(link);
			link.click();
			link.remove();
			setTimeout(() => URL.revokeObjectURL(url), 1000);
		} catch (e) {
			host.notify("error", t("motorTune.diagnostics.failed"), (e as Error).message || String(e));
		}
	}

	/**
	 * Restore a driver to whatever it held before a tuning run started. R1, so the identity of the
	 * driver being restored is passed in EXPLICITLY rather than re-read from `tuneCommand`/
	 * `tuneDriverId`/`tuneHarmonicList`: those are computeds over `selectedMotor`, and the motor
	 * picker is re-enabled the moment a run finishes while the result card (and its Discard button)
	 * is still on screen. Reading them live would let "Discard" write one driver's saved values into
	 * a different driver that was never tuned - the exact opposite of what Discard promises.
	 * Best-effort per harmonic: one failed write must not stop the rest, or mask the original error.
	 */
	async function restoreCorrections(cmd: string, drv: string, harmonics: Array<number>): Promise<void> {
		for (const harmonic of harmonics) {
			const previous = previousCorrections.value.find((c) => c.harmonic === harmonic);
			try {
				await io.sendCode(`${cmd} P${drv} S${harmonic} J${(previous?.magnitude ?? 0).toFixed(3)} O${(previous?.phase ?? 0).toFixed(1)}`, true);
			} catch {
				// best-effort - surfacing this would obscure whatever error caused the abort in the first place
			}
		}
	}

	/** A tuned harmonic whose final-capture amplitude exceeds what its own search measured by this much (and by a visible share of its baseline - see verifyRegressed) counts as regressed. */
	const VERIFY_REGRESSION_RATIO = 1.25;

	/** Explain, before any write, which selected harmonics can't run and what to change. */
	function tunePlanError(skipped: Array<SkippedHarmonic>, motor: MotorOption, sampleRate: number): string {
		const named = (reason: SkippedHarmonic["reason"]): string =>
			skipped.filter((s) => s.reason === reason).map((s) => `S${s.harmonic}`).join(", ");
		const parts: Array<string> = [];
		if (named("nyquist")) {
			parts.push(t("motorTune.skipNyquist", {
				list: named("nyquist"), speed: Math.floor(maxTuneSpeed(tuneHarmonicList.value, motor, sampleRate * TUNE_RATE_MARGIN) * 10) / 10,
			}));
		}
		if (named("slots")) {
			parts.push(t("motorTune.skipSlots", { list: named("slots"), max: MAX_CORRECTION_SLOTS }));
		}
		if (named("unmeasurable")) {
			parts.push(t("motorTune.skipUnknown", { list: named("unmeasurable") }));
		}
		return parts.join(" ");
	}

	/**
	 * Record a round trip (both directions matter - a rotor-fixed error component shifts by the load angle,
	 * flipping sign with direction) and analyse each leg separately, up to the highest order `evaluateHarmonics`
	 * asks for. The recording is deleted as soon as it has been read, whether or not reading it worked - a tuning
	 * run is dozens of these and they must not accumulate in 0:/sys/accelerometer/. Shared by the tuning search
	 * and by "Verify corrections".
	 */
	async function captureMotorLegs(
		accel: AccelerometerRef, m: MotorMove, sampleRate: number, activationCode: string | undefined, activationSlot: number | undefined,
		evaluateHarmonics: number, log?: { run: DiagRun; label: DiagLabel }, tracker?: LockTracker,
	): Promise<{ legs: Array<MotorHarmonics>; sampleCount: number; overflows: number }> {
		const window = constantSpeedWindow(m);
		// A capture whose fundamental lock disagrees with the run's earlier ones (see fundamentalLock.ts) is
		// taken again, up to MAX_LOCK_RETAKES times, instead of being averaged in; the last take is kept
		// regardless and the tracker reports it. Every take is logged, rejected ones marked as such.
		for (let attempt = 1; ; attempt++) {
			const run = await raceCancellable(runMotorPointCapture(io, {
				accelerometer: accel, move: m, expectedSampleRate: sampleRate, roundTrip: true, activationCode, activationSlot,
			}));
			let cap: ReturnType<typeof parseAccelCsv>;
			try {
				cap = parseAccelCsv(await raceCancellable(downloadCapture(io, run)));
			} finally {
				if (io.delete) {
					try { await io.delete(run.csvPath); } catch { /* best-effort - must not abort the run */ }
				}
			}
			const sampleCount = cap.channels[0]?.length ?? 0;
			const legs = [0, window.moveDuration].map((offset, leg) => {
				const win = analysisWindow(m, cap.samplingRate, sampleCount, offset);
				const slice = cap.channels.map((ch) => ch.slice(win.start, win.end));
				return analyzeTuneLeg(slice, cap.samplingRate, fullStepFrequency(m), evaluateHarmonics, tracker?.reference(leg));
			});
			const fundamentals = legs.map((leg) => leg.fundamental);
			const check = tracker ? tracker.check(fundamentals) : { outlier: false, deviation: 0 };
			const retake = check.outlier && attempt <= MAX_LOCK_RETAKES;
			if (log) {
				recordCapture(log.run, log.label, {
					legs, samplingRate: cap.samplingRate, sampleCount, overflows: cap.overflows,
					attempt, rejected: retake, lockDeviation: check.deviation,
				});
			}
			tracker?.record(fundamentals, { stillOutlier: check.outlier && !retake });
			if (retake) {
				tracker?.noteRetake();
				continue;
			}
			return { legs, sampleCount, overflows: cap.overflows };
		}
	}

	/** What the fundamental lock of the last survey/tune/verify run wants the user to know (empty when it was sound). */
	const tuneLockWarnings = ref<Array<LockWarning>>([]);
	const tuneLockNotes = computed(() => tuneLockWarnings.value.map((w) => (w.kind === "unsteady"
		? t("motorTune.lock.unsteady", { count: w.captures })
		: t("motorTune.lock.offNominal", { found: w.found.toFixed(1), expected: w.expected.toFixed(1), percent: w.percent.toFixed(1) }))));
	/** Publish a run's lock summary for the page and return it for the diagnostics log. */
	function reportLock(tracker: LockTracker): LockSummary {
		const summary = tracker.summary();
		tuneLockWarnings.value = summary.warnings;
		return summary;
	}

	/** Harmonics a tuning result actually adopted a correction for (the only ones with something to verify). */
	function adoptedHarmonics(r: MotorTuneResult): Array<HarmonicTuningResult> {
		return r.results.filter((res) => res.best.amplitude < res.baseline);
	}

	const canVerifyMotorTune = computed(() => {
		const r = motorTuneResult.value;
		return isConnected.value && !running.value && !loadingCapture.value && r !== null && adoptedHarmonics(r).length > 0
			&& (selectedAccel.value !== null || accelItems.value.length > 0) && selectedAccelToolInactive.value === null;
	});

	/**
	 * A/B check that the tuned corrections really are what removes the vibration: one round-trip capture with
	 * every adopted correction switched off, one with them on, compared harmonic by harmonic. Both passes run
	 * back to back in the same conditions, so it works whether the result was kept or discarded. Whatever the
	 * driver held before is put back afterwards, so a check never changes the driver's state.
	 */
	async function verifyMotorTune(): Promise<void> {
		const r = motorTuneResult.value;
		const accel = selectedAccel.value ?? accelItems.value[0];
		const motor = r ? motorOptions.value.find((o) => o.motor === r.motor) : undefined;
		if (!r || !accel || !motor || !canVerifyMotorTune.value) {
			return;
		}
		const adopted = adoptedHarmonics(r);
		const activation = await resolveActivationCode(accel);
		if (!activation.ok) {
			return;
		}
		const axesModel = (host.model() as { move?: { axes?: Array<{ letter?: string; visible?: boolean; homed?: boolean; phaseStep?: boolean | null }> } }).move?.axes ?? [];
		if (axesModel.some((a) => a.visible !== false && a.homed === false)) {
			error.value = t("notHomed");
			return;
		}
		const cmd = r.command;
		const drv = r.driverId;
		// The run switched this axis into phase stepping only if the result's own codes say so, and only an axis
		// that isn't there already may be switched back afterwards.
		const needsPhaseMode = r.codes[0] === `M970 ${r.motor}1` && axesModel.find((a) => a.letter === r.motor)?.phaseStep !== true;
		cancelRequested.value = false;
		running.value = true;
		error.value = "";
		tuneCheck.value = null;
		let held: Array<PhaseCorrection> = [];
		let restoreNeeded = false;
		let enabledPhaseMode = false;
		let live = liveCorrections([]);
		let diag: DiagRun | null = null;
		let lockTracker: LockTracker | null = null;
		tuneLockWarnings.value = [];
		const setCorrection = async (harmonic: number, magnitude: number, phase: number): Promise<void> => {
			await io.sendCode(`${cmd} P${drv} S${harmonic} J${magnitude.toFixed(3)} O${phase.toFixed(1)}`, true);
			live.set(harmonic, magnitude, phase);
		};
		try {
			const reply = await io.sendCode(`${cmd} P${drv}`, true);
			if (/^Error/im.test(reply) || !/waveform correction/i.test(reply)) {
				error.value = t("motorTune.unsupported");
				return;
			}
			held = parsePhaseCorrections(reply);
			live = liveCorrections(held);
			await moveToZIfSet();
			await moveToCenters(axesForMethod());
			const sampleRate = await readAccelRate(accel.id);
			const move = buildMotorMove(motor, host.model(), r.length ?? adv.value.tuneLength, r.speed ?? adv.value.tuneSpeed);
			const tracker = new LockTracker(fullStepFrequency(move), r.lockLegs ?? []);
			lockTracker = tracker;
			diag = beginDiagRun("verify", accel, motor, move, sampleRate, {
				previousCorrections: held.map((c) => ({ ...c })), adopted: adopted.map((res) => ({ harmonic: res.harmonic, magnitude: res.best.magnitude, phase: res.best.phase })),
			});
			const evaluateHarmonics = Math.max(1, Math.ceil(Math.max(...adopted.map((res) => harmonicOrder(res.harmonic)))));
			if (needsPhaseMode) {
				const modeReply = await io.sendCode(`M970 ${motor.motor}1`, true);
				if (/^Error/im.test(modeReply)) {
					error.value = t("motorTune.phaseModeFailed", { axis: motor.motor, reply: modeReply.trim() });
					return;
				}
				enabledPhaseMode = true;
			}
			restoreNeeded = true;
			let overflows = 0;
			const measure = async (on: boolean): Promise<Array<MotorHarmonics>> => {
				for (const res of adopted) {
					await setCorrection(res.harmonic, on ? res.best.magnitude : 0, on ? res.best.phase : 0);
				}
				tuneStatus.value = t(on ? "motorTune.statusCheckOn" : "motorTune.statusCheckOff");
				const captured = await captureMotorLegs(accel, move, sampleRate, activation.code, activation.slot, evaluateHarmonics,
					{ run: diag!, label: { kind: on ? "verify-on" : "verify-off", applied: live.list() } }, tracker);
				overflows = Math.max(overflows, captured.overflows);
				return captured.legs;
			};
			let offLegs: Array<MotorHarmonics> = [];
			let onLegs: Array<MotorHarmonics> = [];
			await withShaperDisabled(async () => {
				offLegs = await measure(false);
				onLegs = await measure(true);
			});
			const mean = (legs: Array<MotorHarmonics>, harmonic: number): number =>
				legs.reduce((sum, leg) => sum + orderAmplitude(leg, harmonic), 0) / legs.length;
			tuneCheck.value = {
				rows: adopted.map((res) => classifyTuneCheck(res.harmonic, mean(offLegs, res.harmonic), mean(onLegs, res.harmonic))),
				overflows,
			};
			endDiagRun(diag, "completed", undefined, { rows: tuneCheck.value.rows, lock: reportLock(tracker) });
		} catch (e) {
			const lock = lockTracker ? reportLock(lockTracker) : undefined;
			if (e instanceof MeasurementCancelledError) {
				host.notify("warning", t("cancel.title"), t("cancel.notification"));
				if (diag) { endDiagRun(diag, "cancelled", undefined, { lock }); }
			} else {
				error.value = (e as Error).message || String(e);
				if (diag) { endDiagRun(diag, "error", error.value, { lock }); }
			}
		} finally {
			// Put the driver back exactly as the check found it (also on cancel/error), then the axis mode.
			if (restoreNeeded) {
				for (const res of adopted) {
					const prior = held.find((c) => c.harmonic === res.harmonic);
					try { await setCorrection(res.harmonic, prior?.magnitude ?? 0, prior?.phase ?? 0); } catch { /* best-effort */ }
				}
			}
			if (enabledPhaseMode) {
				try { await io.sendCode(`M970 ${motor.motor}0`, true); } catch { /* best-effort */ }
			}
			tuneStatus.value = "";
			running.value = false;
			cancelRequested.value = false;
		}
	}

	/** One line per verified harmonic, plus a headline for the whole check. */
	const tuneCheckRows = computed(() => (tuneCheck.value?.rows ?? []).map((row) => ({
		type: (row.outcome === "better" ? "success" : row.outcome === "worse" ? "warning" : "info") as "success" | "warning" | "info",
		text: t(`motorTune.check.${row.outcome}`, {
			h: row.harmonic, off: row.off.toFixed(4), on: row.on.toFixed(4), percent: Math.abs(Math.round(row.change * 100)),
		}),
	})));
	const tuneCheckVerdict = computed<{ type: "success" | "warning" | "info"; text: string } | null>(() => {
		const rows = tuneCheck.value?.rows;
		if (!rows || rows.length === 0) {
			return null;
		}
		if (rows.some((row) => row.outcome === "worse")) {
			return { type: "warning", text: t("motorTune.check.headlineWorse") };
		}
		if (rows.some((row) => row.outcome === "better")) {
			return { type: "success", text: t("motorTune.check.headlineBetter") };
		}
		return { type: "info", text: t("motorTune.check.headlineUnchanged") };
	});

	/** Leave the just-tuned correction live (it already is - Keep only updates the record). */
	function keepMotorTune(): void {
		if (motorTuneResult.value) {
			motorTuneResult.value = { ...motorTuneResult.value, kept: true };
		}
	}

	/** Revert to the pre-tuning correction, targeting the driver the result itself records. */
	async function discardMotorTune(): Promise<void> {
		const r = motorTuneResult.value;
		if (!r) {
			return;
		}
		await restoreCorrections(r.command, r.driverId, r.written ?? r.results.map((res) => res.harmonic));
		motorTuneResult.value = { ...r, kept: false };
		host.notify("info", t("motorTune.reverted"), "");
	}

	// Custom G-code (the "custom" method) runs whatever the user typed verbatim, unlike every other
	// task's fixed, reviewed move profile - so it gets a review step first. Skippable per-session (not
	// persisted) once the user has seen it, so a repeated re-run of the same profile isn't nagged.
	const confirmGcodeOpen = ref(false);
	const skipGcodeConfirm = ref(false);

	// True while any visible axis is un-homed — the same test `measure()` guards on. Drives the "Home all"
	// button beside Measure, so a rebooted board or a motors-off machine can be homed without leaving the page.
	const needsHoming = computed(() => {
		const axes = (host.model() as { move?: { axes?: Array<{ visible?: boolean; homed?: boolean }> } }).move?.axes ?? [];
		return axes.some((a) => a.visible !== false && a.homed === false);
	});
	const homing = ref(false);
	const canHome = computed(() => isConnected.value && !running.value && !loadingCapture.value && !homing.value);

	async function homeAll(): Promise<void> {
		if (!canHome.value) {
			return;
		}
		homing.value = true;
		try {
			await host.sendCode("G28");
			if (error.value === t("notHomed")) {
				error.value = "";
			}
		} catch (e) {
			error.value = e instanceof Error ? e.message : String(e);
		} finally {
			homing.value = false;
		}
	}

	function onMeasureClick(): void {
		if (method.value === "custom" && adv.value.customMoves.trim() && !skipGcodeConfirm.value) {
			confirmGcodeOpen.value = true;
			return;
		}
		void measure();
	}

	/** Whether the survey button can run: the same preconditions as a tune, minus having harmonics chosen yet. */
	const canSurvey = computed(() => isConnected.value && !running.value && !loadingCapture.value
		&& (selectedAccel.value !== null || accelItems.value.length > 0)
		&& selectedAccelToolInactive.value === null
		&& motorTuneSupported.value && tunePhaseStepping.value && tuneDriverId.value !== null
		&& !tuneChipUnsupported.value && tuneSpeedUsable.value);

	/** Set by `runTuneSurvey` for the duration of its measure() call: the motortune branch then surveys instead of tuning. */
	let tuneSurveyMode = false;

	/** Measure all sixteen harmonics once on the uncorrected motor, and pick the four worth tuning. */
	async function runTuneSurvey(): Promise<void> {
		tuneSurveyMode = true;
		try {
			await measure();
		} finally {
			tuneSurveyMode = false;
		}
	}

	async function measure(): Promise<void> {
		const accel = selectedAccel.value ?? accelItems.value[0];
		if (!accel) {
			return;
		}
		// Computed once per measure() call (R2's "reissue before every measurement" is satisfied by
		// each capture function resending this same string before its own M956 - see orchestrator.ts's
		// activateAndSnapshotRuns - not by recomputing it per axis/per speed here). Gated on THIS
		// accelerometer's own board firmware (resolveActivationCode), not a machine-wide flag. A null
		// result means this accelerometer has no wiring recorded anywhere (R3) - fail BEFORE moving
		// anything, rather than falling through to a P-based M956 the firmware will reject.
		const activation = await resolveActivationCode(accel);
		if (!activation.ok) {
			return;
		}
		const activationCode = activation.code;
		const activationSlot = activation.slot;
		// Guard: every visible axis must be homed before we shake the machine.
		const axesModel = (host.model() as { move?: { axes?: Array<{ visible?: boolean; homed?: boolean }> } }).move?.axes ?? [];
		if (axesModel.some((a) => a.visible !== false && a.homed === false)) {
			error.value = t("notHomed");
			return;
		}
		cancelRequested.value = false;
		running.value = true;
		error.value = "";
		beltResult.value = null;
		profileResult.value = null;
		motorResult.value = null;
		motorTuneResult.value = null;
		tuneCheck.value = null;
		orientationResult.value = null;
		verifyResult.value = null;
		multiVerifyResult.value = null;
		multiResults.value = [];
		combinedRec.value = null;
		try {
			if (method.value === "belts" && !String((host.model() as { move?: { kinematics?: { name?: string } } }).move?.kinematics?.name ?? "").toLowerCase().includes("core")) {
				error.value = t("belts.notCoreXY");
				running.value = false;
				return;
			}
			if (method.value !== "axescheck") {
				await moveToZIfSet();
			}
			await moveToCenters(axesForMethod());
			// Size every recording to the accelerometer's real rate (not an assumed 1000 Hz), so M956
			// stops near the end of the motion instead of over-sampling into idle time.
			const sampleRate = await readAccelRate(accel.id);
			if (method.value === "excite") {
				const run = await raceCancellable(runFixedExcitation(io, {
					accelerometer: accel, axis: selectedAxis.value, center: axisCenter(),
					freq: adv.value.exciteFreq, seconds: adv.value.exciteSeconds, expectedSampleRate: sampleRate,
					programDir: effectiveProgramDir.value, ...axisLimits(selectedAxis.value),
					restoreShaper: currentShaperState(), activationCode, activationSlot,
				}));
				finish(await parse(await raceCancellable(downloadCapture(io, run)), undefined, true), `${selectedAxis.value} · ${adv.value.exciteFreq} Hz`);
			} else if (method.value === "axescheck") {
				// Measure the RAW mounting. Any orientation already configured in M955 makes the chip report
				// machine-aligned axes, so without this we'd solve a correction on top of the existing one —
				// e.g. re-running after applying I06 would read "already correct" and suggest the wrong value.
				// Neutralise to identity (I20) for the test, then restore whatever was configured. On
				// new-scheme firmware a bare `M955 P<id> I20` is a silent no-op (R1: I is only read inside
				// the C-seen branch) - build a full activation line pinned to I20 instead, and pass THAT
				// (not the generic per-measurement `activationCode` above, which carries the REAL
				// orientation) into every capture below, so the neutralisation survives R2's per-capture
				// reissue instead of being undone by it.
				const prevOrientation = await readAccelOrientation(accel.id);
				const configuresByC = accel.slot !== undefined || usesNewAccelScheme();
				let neutralCode: string | undefined;
				let neutralSlot: number | undefined;
				if (configuresByC) {
					const built = await buildActivationCodeWithOrientation(accel, "20");
					if (!built) {
						error.value = t("orientation.wiringMissing");
						return;
					}
					// Slots are independent from RRF 3.7.0-rc.2: the neutral orientation stays in force on its
					// own until it is restored below, so captures just arm the slot. Earlier single-slot
					// firmware must re-send it before every capture instead (see orchestrator.ts).
					neutralCode = accel.slot !== undefined ? undefined : built.code;
					neutralSlot = built.slot;
					await io.sendCode(built.code);
				} else {
					await io.sendCode(`M955 P${accel.id} I20`);
				}
				try {
					// One sharp move per horizontal axis; gravity (pre-motion DC) pins the vertical.
					const moveResults: Partial<Record<"X" | "Y", ReturnType<typeof analyzeAxisBurst>>> = {};
					let firstCapture: ReturnType<typeof parseAccelCsv> | null = null;
					for (const ax of ["X", "Y"] as const) {
						const run = await raceCancellable(runNativeCapture(io, {
							accelerometer: accel, axis: ax, center: centerOf(ax), span: 20,
							// At least a second: a fast chip fills 1000 samples before the move even starts.
							samples: Math.max(1000, Math.ceil(sampleRate)),
							activationCode: neutralCode, activationSlot: neutralSlot,
						}));
						const capture = parseAccelCsv(await raceCancellable(downloadCapture(io, run)));
						firstCapture = firstCapture ?? capture;
						moveResults[ax] = analyzeAxisBurst(capture);
					}
					const gravity = detectVerticalAxis(firstCapture!, moveResults.X!.dc);
					orientationResult.value = {
						solution: solveOrientation(moveResults, gravity), accelId: accel.id,
						coupling: Math.max(moveResults.X!.coupling, moveResults.Y!.coupling), health: checkHealth(firstCapture!),
					};
					lastResult.value = null;
				} finally {
					if (configuresByC) {
						const restoreCode = await buildActivationCodeWithOrientation(accel, String(prevOrientation));
						if (restoreCode) {
							await io.sendCode(restoreCode.code);
						}
					} else {
						await io.sendCode(`M955 P${accel.id} I${prevOrientation}`);
					}
				}
			} else if (method.value === "motor") {
				const motor = activeMotor.value;
				if (!motor) {
					error.value = t("motor.noMotor");
					return;
				}
				const results: Array<MotorHarmonics> = [];
				const speeds: Array<number> = [];
				let overflows = 0;
				const health: Array<HealthIssue> = [];
				await withShaperDisabled(async () => {
					for (const speed of plannedMotorSpeeds(sampleRate)) {
						const m = buildMotorMove(motor, host.model(), adv.value.motorLength, speed);
						const run = await raceCancellable(runMotorPointCapture(io, {
							accelerometer: accel, move: m, expectedSampleRate: sampleRate, activationCode, activationSlot,
						}));
						const cap = parseAccelCsv(await raceCancellable(downloadCapture(io, run)));
						const w = analysisWindow(m, cap.samplingRate, cap.channels[0]?.length ?? 0);
						const slice = cap.channels.map((ch) => ch.slice(w.start, w.end));
						try {
							results.push(analyzeMotorHarmonics(slice, cap.samplingRate, fullStepFrequency(m)));
							speeds.push(speed);
						} catch {
							// Above Nyquist at this speed after all (the real per-recording rate can differ
							// slightly from the sizing estimate) - skip the point, keep the rest of the sweep.
						}
						overflows = Math.max(overflows, cap.overflows);
						health.push(...checkHealth(cap));
					}
				});
				lastResult.value = null;
				if (results.length === 0) {
					error.value = t("motor.noSpeeds");
					motorResult.value = null;
				} else {
					const sweep = summarizeMotorSweep(results);
					motorResult.value = { motor: motor.motor, label: motor.label, sweep, findings: gradeOrders(sweep), speeds, overflows, health: uniqueIssues(health) };
				}
			} else if (method.value === "motortune") {
				const motor = activeMotor.value;
				const cmd = tuneCommand.value;
				const drv = tuneDriverId.value;
				if (!motor || !drv) {
					error.value = t("motorTune.unsupported");
					return;
				}

				// PROBE + SNAPSHOT (R1) - before any write. The same reply that confirms the driver actually
				// accepts this command is also the record of what to restore on cancel/error/Discard.
				const probeReply = await io.sendCode(`${cmd} P${drv}`, true);
				if (/^Error/im.test(probeReply) || !/waveform correction/i.test(probeReply)) {
					error.value = t("motorTune.unsupported");
					return;
				}
				previousCorrections.value = parsePhaseCorrections(probeReply);

				const m = buildMotorMove(motor, host.model(), adv.value.tuneLength, adv.value.tuneSpeed);

				// Fail fast, before any write. analyzeMotorHarmonics throws once the full-step frequency
				// (plus its ±5% search margin) reaches Nyquist; only the DEFAULT speed is clamped, and only
				// against a nominal rate, so a hand-typed speed can exceed the real one. Without this the
				// run would do several moves and then abort mid-search with a far less obvious error.
				const fullStepHz = fullStepFrequency(m);
				// Same margin the planner and the chips use, or a speed in the gap passes here and then finds
				// every harmonic infeasible afterwards.
				if (fullStepHz * 1.05 >= sampleRate * TUNE_RATE_MARGIN / 2) {
					error.value = t("motorTune.speedTooHigh", {
						hz: Math.round(fullStepHz),
						speed: Math.floor(maxSpeedForRate(motor, sampleRate * TUNE_RATE_MARGIN) * 10) / 10,
					});
					return;
				}

				// Which of the selected harmonics can actually run - fail fast, before any write, naming
				// what to drop: a fifth correction entry would be rejected mid-run, and an order above
				// Nyquist would read as silence and degenerate the fit.
				const surveying = tuneSurveyMode;
				const plan = surveying
					? { run: [] as Array<number>, skipped: [] as Array<SkippedHarmonic> }
					: planHarmonics({
						selected: tuneHarmonicList.value, existing: previousCorrections.value, sampleRate: sampleRate * TUNE_RATE_MARGIN, fullStepHz,
					});
				if (plan.skipped.length > 0) {
					error.value = tunePlanError(plan.skipped, motor, sampleRate);
					return;
				}
				const surveyKey = tuneSurveyKey.value;

				// Snapshot everything the restore path needs alongside cmd/drv: it must be fixed at run
				// start, not re-read from live computeds afterwards (see restoreCorrections). `harmonics`
				// is exactly the set this run may write.
				// Tuned in survey-rank order, strongest first, so a cancelled run keeps the most valuable result.
				const rankOf = (h: number): number => { const i = tuneSurveyData.value?.top.indexOf(h) ?? -1; return i < 0 ? 99 : i; };
				const harmonics = [...plan.run].sort((a, b) => rankOf(a) - rankOf(b) || a - b);
				// A survey reads every order the accelerometer can see (up to order 4 = S16); a tune only what it needs.
				const evaluateHarmonics = surveying ? 4 : Math.max(1, Math.ceil(Math.max(...harmonics.map(harmonicOrder))));
				let totalMoves = surveying ? SURVEY_REPEATS : estimateTuneMoves(harmonics.length, tuneConstrain.value, false);
				let moveCount = 0;
				const results: Array<HarmonicTuningResult> = [];
				const keptPrevious: Array<number> = [];
				let captureSamples = 0;
				let overflows = 0;
				let verification: NonNullable<MotorTuneResult["verification"]> | undefined;

				const live = liveCorrections(previousCorrections.value);
				let diag: DiagRun | null = null;
				const lockTracker = new LockTracker(fullStepHz, !surveying && tuneSurveyValid.value ? tuneSurveyData.value!.lockLegs : []);
				tuneLockWarnings.value = [];

				async function setCorrection(harmonic: number, magnitude: number, phase: number): Promise<void> {
					await io.sendCode(`${cmd} P${drv} S${harmonic} J${magnitude.toFixed(3)} O${phase.toFixed(1)}`, true);
					live.set(harmonic, magnitude, phase);
				}

				// Record a round trip (both directions matter - a rotor-fixed error component shifts by the
				// load angle, flipping sign with direction) and analyse each leg separately, up to the
				// highest order any selected harmonic needs. The fundamental is still located on order 1
				// alone, so adding higher orders never moves where the existing ones are measured. The
				// recording is deleted as soon as it has been read, whether or not reading it worked - a full run
				// is dozens of these and they must not accumulate in 0:/sys/accelerometer/.
				async function captureLegs(label: Omit<DiagLabel, "applied">): Promise<Array<MotorHarmonics>> {
					const captured = await captureMotorLegs(accel, m, sampleRate, activationCode, activationSlot, evaluateHarmonics,
						diag ? { run: diag, label: { ...label, applied: live.list() } } : undefined, lockTracker);
					captureSamples = captured.sampleCount;
					overflows = Math.max(overflows, captured.overflows);
					return captured.legs;
				}

				// Apply a candidate and measure harmonic S's order (S/4) - orderAmplitude throws rather than
				// returning 0 when that order wasn't analysed.
				async function measureOnce(harmonic: number, magnitude: number, phase: number): Promise<TuningMeasurement> {
					await setCorrection(harmonic, magnitude, phase);
					tuneStatus.value = t("motorTune.status", {
						h: harmonic, mag: magnitude.toFixed(2), phase: phase.toFixed(1), n: ++moveCount, total: totalMoves,
					});
					const legs = await captureLegs({ kind: magnitude === 0 ? "baseline" : "probe", harmonic, magnitude, phase });
					const amplitudes = legs.map((leg) => orderAmplitude(leg, harmonic)) as [number, number];
					return { harmonic, magnitude, phase, amplitude: (amplitudes[0] + amplitudes[1]) / 2, amplitudes };
				}

				// An axis still in step/dir mode ignores M970.3 corrections, so switch phase stepping on for
				// the run and back off afterwards (also on cancel/error) - the axis is left as it was found.
				let enabledPhaseMode = false;
				if (tuneNeedsPhaseMode.value) {
					const reply = await io.sendCode(`M970 ${motor.motor}1`, true);
					if (/^Error/im.test(reply)) {
						error.value = t("motorTune.phaseModeFailed", { axis: motor.motor, reply: reply.trim() });
						return;
					}
					enabledPhaseMode = true;
				}

				diag = beginDiagRun(surveying ? "survey" : "tune", accel, motor, m, sampleRate, {
					harmonics, constrainPhase: tuneConstrain.value, surveyRepeats: surveying ? SURVEY_REPEATS : undefined,
				});
				try {
					await withShaperDisabled(async () => {
						if (surveying) {
							// Read the UNCORRECTED motor: clear whatever the driver holds, capture it several times (one
							// capture cannot say how much a weak order scatters), then put every cleared entry back - a
							// survey leaves the driver exactly as it found it.
							const held = previousCorrections.value.map((c) => c.harmonic);
							for (const harmonic of held) {
								await setCorrection(harmonic, 0, 0);
							}
							try {
								const captures: Array<Array<MotorHarmonics>> = [];
								for (let i = 0; i < SURVEY_REPEATS; i++) {
									tuneStatus.value = t("motorTune.statusSurvey", { n: ++moveCount, total: totalMoves });
									captures.push(await captureLegs({ kind: "survey" }));
								}
								const rows = surveyRepeated(captures, TUNE_HARMONICS);
								const top = pickTopHarmonics(rows);
								tuneSurveyData.value = {
										key: surveyKey, rows, top, sampleRate, samples: captureSamples, overflows,
										lockLegs: lockTracker.summary().legs.map((l) => l.median),
									};
								tuneSelected.value = [...top];
							} finally {
								await restoreCorrections(cmd, drv, held);
							}
							return;
						}
						const toTune = harmonics;

						for (const harmonic of toTune) {
							const result = await tuneHarmonic(harmonic, (mag, phase) => measureOnce(harmonic, mag, phase), tuneConstrain.value, defaultTuningSchedule);
							results.push(result);
							// Leave this harmonic at its winning value before starting the next one. If nothing beat
							// the uncorrected motor, give back what the driver held before the run (the search's own
							// baseline probe cleared it) rather than leaving the harmonic switched off.
							const won = result.best.amplitude < result.baseline;
							const prior = previousCorrections.value.find((c) => c.harmonic === harmonic);
							if (won) {
								await setCorrection(harmonic, result.best.magnitude, result.best.phase);
							} else {
								await setCorrection(harmonic, prior?.magnitude ?? 0, prior?.phase ?? 0);
								if (prior) {
									keptPrevious.push(harmonic);
								}
							}
						}

						if (toTune.length > 0) {
							// Angle errors from separate harmonics add, so tuned harmonics should barely disturb
							// each other - one capture with every correction in place checks that, not assumes it.
							tuneStatus.value = t("motorTune.statusVerify", { n: ++moveCount, total: totalMoves });
							const legs = await captureLegs({ kind: "final" });
							// Only harmonics a correction was adopted for: the others are back at their previous value
							// (or off), which their search never measured, so there is nothing to compare against.
							verification = results.filter((res) => res.best.amplitude < res.baseline).map((res) => {
								const amplitude = legs.reduce((sum, leg) => sum + orderAmplitude(leg, res.harmonic), 0) / legs.length;
								return {
									harmonic: res.harmonic, amplitude, searched: res.best.amplitude,
									regressed: verifyRegressed(amplitude, res.best.amplitude, res.baseline, VERIFY_REGRESSION_RATIO),
								};
							});
							// A correction that came out worse once the others were in place is not one to keep: put
							// the harmonic back to what the driver held before the run and record it as having
							// nothing adopted, so the result, its config.g lines and "Verify corrections" all agree.
							for (const check of verification.filter((v) => v.regressed)) {
								const index = results.findIndex((res) => res.harmonic === check.harmonic);
								const prior = previousCorrections.value.find((c) => c.harmonic === check.harmonic);
								await setCorrection(check.harmonic, prior?.magnitude ?? 0, prior?.phase ?? 0);
								if (prior) {
									keptPrevious.push(check.harmonic);
								}
								const res = results[index];
								results[index] = {
									...res,
									best: { harmonic: res.harmonic, magnitude: 0, phase: 0, amplitude: res.baseline, amplitudes: [res.baseline, res.baseline] },
								};
							}
						}
					});
				} catch (e) {
					if (diag) {
						endDiagRun(diag, e instanceof MeasurementCancelledError ? "cancelled" : "error", e instanceof MeasurementCancelledError ? undefined : (e as Error).message || String(e), { lock: reportLock(lockTracker) });
					}
					await restoreCorrections(cmd, drv, harmonics); // cancel / error / disconnect (R1)
					throw e;
				} finally {
					if (enabledPhaseMode) {
						try { await io.sendCode(`M970 ${motor.motor}0`, true); } catch { /* best-effort, like the restore above */ }
					}
				}

				if (surveying) {
					endDiagRun(diag, "completed", undefined, { rows: tuneSurveyData.value?.rows, top: tuneSurveyData.value?.top, lock: reportLock(lockTracker) });
					return; // a survey leaves no tuning result, only `tuneSurveyData`
				}
				lastResult.value = null;
				const codes = results
					.filter((r) => r.best.amplitude < r.baseline)
					.map((r) => `${cmd} P${drv} S${r.harmonic} J${r.best.magnitude.toFixed(2)} O${r.best.phase.toFixed(1)}`);
				if (enabledPhaseMode && codes.length > 0) {
					codes.unshift(`M970 ${motor.motor}1`); // corrections only act in phase stepping - config.g needs it on too
				}
				endDiagRun(diag, "completed", undefined, { results, verification, keptPrevious, written: harmonics, codes, lock: reportLock(lockTracker) });
				motorTuneResult.value = {
					motor: motor.motor, label: motor.label, command: cmd, driverId: drv,
					chip: detectedChip.value?.chip ?? null, results, written: harmonics, keptPrevious, verification, overflows,
					speed: adv.value.tuneSpeed, length: adv.value.tuneLength, codes, kept: false,
						lockLegs: lockTracker.summary().legs.map((l) => l.median),
				};
			} else if (method.value === "belts") {
				// Tension matching only needs the band the belt resonances live in — a light 15–95 Hz
				// sweep at 2 Hz/s (~40s per belt), not the full calibration band. Defaults are belt-specific.
				const centerX = centerOf("X");
				const centerY = centerOf("Y");
				const limX = axisLimits("X");
				const limY = axisLimits("Y");
				const opts = {
					accelerometer: accel, centerX, centerY,
					startFreq: adv.value.beltStart, endFreq: adv.value.beltEnd, hzPerSec: adv.value.beltHz,
					expectedSampleRate: sampleRate, programDir: effectiveProgramDir.value,
					// Both axes move at once on a diagonal - use whichever is more restrictive.
					maxAccel: Math.min(limX.maxAccel, limY.maxAccel), maxFeedrate: Math.min(limX.maxFeedrate, limY.maxFeedrate),
					restoreShaper: currentShaperState(), activationCode, activationSlot,
				};
				// The CoreXY diagonal sweep finishes well before its kinematic estimate, so a count-based
				// recording over-samples into idle time if it doesn't know the real duration in advance.
				// RRF has no way to stop an in-progress M956 recording early (see the audit notes on
				// this), so rather than a separate throwaway probe move (which used to run belt A's exact
				// profile twice in a row), belt A's own recording self-times the real motion — see
				// runBeltCapture's self-sizing mode. A cached measurement from a previous run at these
				// exact parameters skips that entirely and sizes both belts precisely up front.
				const cacheKey = beltMotionCacheKey(opts.startFreq, opts.endFreq, opts.hzPerSec, centerX, centerY);
				const cachedMotionSec = readCachedBeltMotionSec(cacheKey);
				let motionSec = cachedMotionSec ?? 0;

				beltPhase.value = "A";
				let a: ReturnType<typeof parseAccelCsv>;
				if (cachedMotionSec !== undefined) {
					const samplesA = Math.min(200000, Math.ceil((cachedMotionSec + 1.5) * sampleRate));
					const runA = await raceCancellable(runBeltCapture(io, { ...opts, belt: "a", samples: samplesA }));
					a = parseAccelCsv(await raceCancellable(downloadCapture(io, runA)));
				} else {
					beltEstablishingTiming.value = true;
					const runA = await raceCancellable(runBeltCapture(io, { ...opts, belt: "a" }));
					const rawA = parseAccelCsv(await raceCancellable(downloadCapture(io, runA)));
					beltEstablishingTiming.value = false;
					if (runA.motionSec && runA.motionSec > 0) {
						motionSec = runA.motionSec;
						writeCachedBeltMotionSec(cacheKey, motionSec);
						a = cropCaptureToDuration(rawA, motionSec + 1.5);
					} else {
						// Timing signals weren't available - keep the full (oversized) capture uncropped
						// and don't cache anything, so the next run tries again.
						a = rawA;
					}
				}
				console.info("[ResonanceLab] belt A capture", {
					kinematicDurationSec: beltEstimatedDurationSec({ ...opts, belt: "a" }), motionSec,
					samplingRate: a.samplingRate, sampleCount: a.channels[0]?.length ?? 0,
				});

				// Size belt B precisely from the known motion time (falling back to self-sizing too if it
				// isn't known at all). If the firmware's real rate differs from the M955-parsed sizing
				// rate, resize using belt A's ACTUAL trailer rate instead of repeating the same over/under-record.
				const samplesB = motionSec > 0
					? resizeForActualRate(Math.min(200000, Math.ceil((motionSec + 1.5) * sampleRate)), motionSec, sampleRate, a.samplingRate)
					: undefined;

				beltPhase.value = "B";
				const runB = await raceCancellable(runBeltCapture(io, { ...opts, belt: "b", samples: samplesB }));
				const b = parseAccelCsv(await raceCancellable(downloadCapture(io, runB)));
				console.info("[ResonanceLab] belt B capture", { samplingRate: b.samplingRate, sampleCount: b.channels[0]?.length ?? 0 });

				beltPhase.value = null;
				lastResult.value = null;
				// Analyse (and chart) only the swept band, with a little margin either side.
				beltResult.value = compareBelts(a, b, adv.value.beltEnd + 10, Math.max(0, adv.value.beltStart - 5));
			} else if (method.value === "profile") {
				const entries: Array<{ speed: number; capture: ReturnType<typeof parseAccelCsv>; direction: string }> = [];
				const directions = profileDirections();
				await withShaperDisabled(async () => {
					for (let speed = adv.value.speedMin; speed <= adv.value.speedMax; speed += Math.max(1, adv.value.speedStep)) {
						for (const direction of directions) {
							if (speed > maxSpeed(direction, host.model())) {
								continue; // the axis limit would silently run it slower than its label says
							}
							const length = Math.min(profileLength(speed), Math.floor(maxLength(direction, host.model()) * 0.8));
							const move = buildMotorMove(direction, host.model(), length, speed);
							const window = constantSpeedWindow(move);
							if (window.duration <= 0) {
								continue; // never reaches this speed in the space available
							}
							const run = await raceCancellable(runMotorPointCapture(io, {
								accelerometer: accel, move, roundTrip: true, kind: "speed", expectedSampleRate: sampleRate, activationCode, activationSlot,
							}));
							const cap = parseAccelCsv(await raceCancellable(downloadCapture(io, run)));
							// Only the stretches at constant speed, out and back: the ramps and the idle time
							// around them say nothing about what this speed does.
							const count = cap.channels[0]?.length ?? 0;
							const legs = [0, window.moveDuration].map((offset) => analysisWindow(move, cap.samplingRate, count, offset));
							const channels = cap.channels.map((ch) => {
								const parts = legs.map((leg) => ch.slice(leg.start, Math.max(leg.start, leg.end)));
								const joined = new Float64Array(parts[0].length + parts[1].length);
								joined.set(parts[0]);
								joined.set(parts[1], parts[0].length);
								return joined;
							});
							entries.push({ speed, capture: { ...cap, channels }, direction: direction.label });
						}
					}
				});
				lastResult.value = null;
				if (entries.length === 0) {
					error.value = t("profile.noSpeeds");
				} else {
					profileResult.value = buildVibrationProfile(entries);
				}
			} else if (method.value === "sweep") {
				// Sweep each selected axis in turn. One axis → the rich single-axis verdict; several →
				// overlay them and list a per-axis suggestion (RRF applies one shaper machine-wide).
				const axes = selectedAxes.value.length ? selectedAxes.value : [selectedAxis.value];
				const restoreShaper = currentShaperState();
				const positions = sweepPositions();
				if (adv.value.positionMode !== "centre" && !positions) {
					error.value = t("positions.invalid");
					return;
				}
				if (positions && !positionsReachable(positions)) {
					error.value = t("positions.outside");
					return;
				}
				// Check every axis's accelerometer before the first sweep, not minutes into the run.
				for (const ax of axes) {
					if (!(await resolveActivationCode(accelForAxis(ax) ?? accel)).ok) {
						return;
					}
				}
				const collected: Array<MultiAxisResult> = [];
				for (const ax of axes) {
					const axisAccel = accelForAxis(ax) ?? accel;
					collected.push({ axis: ax, accelId: axisAccel.id, ...await sweepAxis(axisAccel, ax, positions, { restoreShaper }) });
				}
				if (collected.length === 1) {
					const only = collected[0];
					selectedAxis.value = only.axis;
					finish(only, `${only.axis} · ${t("methods.sweep")}`);
					result.value = { ...result.value!, accelId: only.accelId, positions: only.positions };
				} else {
					lastResult.value = null;
					multiResults.value = collected;
					combinedRec.value = combinedRecommendation(collected, sweepFitOptions());
				}
			} else {
				const doCapture = () => raceCancellable(runNativeCapture(io, {
					accelerometer: accel, axis: selectedAxis.value, center: axisCenter(),
					feedrate: axisLimits(selectedAxis.value).maxFeedrate,
					customMoves: method.value === "custom" && adv.value.customMoves.trim()
						? adv.value.customMoves.split("\n").map((l) => l.trim()).filter(Boolean)
						: undefined,
					activationCode, activationSlot,
				}));
				// "custom" runs the user's own G-code verbatim - it owns shaper state, same as axescheck
				// (which isn't measuring resonance at all). Only "move" gets the automatic disable/restore.
				const run = method.value === "custom" ? await doCapture() : await withShaperDisabled(doCapture);
				const csv = await raceCancellable(downloadCapture(io, run));
				finish(await parse(csv), `${selectedAxis.value} · ${t(`methods.${method.value}`)}`);
			}
		} catch (e) {
			if (e instanceof MeasurementCancelledError) {
				host.notify("warning", t("cancel.title"), t("cancel.notification"));
			} else {
				error.value = (e as Error).message || String(e);
			}
		} finally {
			running.value = false;
			cancelRequested.value = false;
			beltPhase.value = null;
			beltEstablishingTiming.value = false;
		}
	}

	// ── Verify loop & orientation ────────────────────────────────────────────────
	// orientationResult + multiResults live in ./state so results persist across leaving the page.
	const verifyResult = ref<{
		reduction: number;
		before: { labels: Array<number>; data: Array<number> };
		after: Array<number>;
		/** Which shaper/frequency the "after" recording actually ran with - snapshotted at capture time
		 * so it stays correct even if the user applies a different shaper afterward. */
		shaper: AppliedShaper;
	} | null>(null);
	const appliedFit = ref<AppliedShaper | null>(null);
	const multiVerifyResult = ref<{
		shaper: AppliedShaper;
		perAxis: Array<{ axis: string; reduction: number; labels: Array<number>; beforeData: Array<number>; afterData: Array<number> }>;
	} | null>(null);

	/**
	 * Re-sweep one axis with the shaper ACTIVE (`keepShaper`) and compare energy against `before`'s
	 * already-measured (no-shaper) spectrum, restricted to the same band the original recommendation
	 * was scored on. Uses the accelerometer and test positions the "before" used. Shared by the
	 * single-axis Verify and the multi-axis "verify all" below.
	 */
	async function verifyAxis(
		before: { axis: string; analysis: CaptureAnalysis; accelId?: string; positions?: Array<TestPosition> },
	): Promise<{ reduction: number; labels: Array<number>; beforeData: Array<number>; afterData: Array<number> }> {
		const minFreq = adv.value.startFreq;
		const maxFreq = adv.value.endFreq;
		const accel = accelById(before.accelId) ?? accelForAxis(before.axis)!;
		const after = (await sweepAxis(accel, before.axis, before.positions ?? null, { keepShaper: true })).analysis;
		const labels: Array<number> = [];
		const beforeData: Array<number> = [];
		const afterData: Array<number> = [];
		// The achieved sampling rate, and so the bins, can differ between the two recordings.
		const afterCurve = resample(after.spectrum.freqs, after.normalized, before.analysis.spectrum.freqs);
		let eBefore = 0;
		let eAfter = 0;
		for (let i = 0; i < before.analysis.spectrum.freqs.length; i++) {
			const f = before.analysis.spectrum.freqs[i];
			if (f < minFreq) {
				continue;
			}
			if (f > maxFreq) {
				break;
			}
			eBefore += before.analysis.normalized[i];
			eAfter += afterCurve[i];
			labels.push(Math.round(f * 10) / 10);
			beforeData.push(before.analysis.normalized[i]);
			afterData.push(afterCurve[i]);
		}
		return { reduction: eBefore > 0 ? 1 - eAfter / eBefore : 0, labels, beforeData, afterData };
	}

	/** Re-run the same sweep with the shaper ACTIVE and compare energy before/after. */
	async function verify(): Promise<void> {
		const before = result.value;
		const shaper = appliedFit.value;
		if (accelItems.value.length === 0 || !before || !shaper) {
			return;
		}
		cancelRequested.value = false;
		running.value = true;
		error.value = "";
		try {
			await moveToZIfSet();
			await moveToCenters([before.axis]);
			const { reduction, labels, beforeData, afterData } = await verifyAxis(before);
			verifyResult.value = { reduction, before: { labels, data: beforeData }, after: afterData, shaper };
		} catch (e) {
			if (e instanceof MeasurementCancelledError) {
				host.notify("warning", t("cancel.title"), t("cancel.notification"));
			} else {
				error.value = (e as Error).message || String(e);
			}
		} finally {
			running.value = false;
			cancelRequested.value = false;
		}
	}

	/**
	 * Re-sweep every axis from the original multi-axis run with the shaper ACTIVE and report each
	 * axis's own reduction - the single-axis Verify only ever covers whichever axis you're inspecting,
	 * this covers the whole set that was originally selected in one go.
	 */
	async function verifyMulti(): Promise<void> {
		const shaper = appliedFit.value;
		if (accelItems.value.length === 0 || !shaper || multiResults.value.length === 0) {
			return;
		}
		cancelRequested.value = false;
		running.value = true;
		error.value = "";
		try {
			await moveToZIfSet();
			const axes = multiResults.value.map((r) => r.axis);
			await moveToCenters(axes);
			const perAxis: Array<{ axis: string; reduction: number; labels: Array<number>; beforeData: Array<number>; afterData: Array<number> }> = [];
			for (const before of multiResults.value) {
				const { reduction, labels, beforeData, afterData } = await verifyAxis(before);
				perAxis.push({ axis: before.axis, reduction, labels, beforeData, afterData });
			}
			multiVerifyResult.value = { shaper, perAxis };
		} catch (e) {
			if (e instanceof MeasurementCancelledError) {
				host.notify("warning", t("cancel.title"), t("cancel.notification"));
			} else {
				error.value = (e as Error).message || String(e);
			}
		} finally {
			running.value = false;
			cancelRequested.value = false;
		}
	}
	// ── Belt / profile presentation ──────────────────────────────────────────────
	const beltChart = computed(() => {
		const r = beltResult.value;
		if (!r) {
			return null;
		}
		return {
			labels: Array.from(r.freqs).map((f) => Math.round(f * 10) / 10),
			series: [
				{ label: t("belts.beltA"), data: Array.from(r.psdA), color: "#2196f3" },
				{ label: t("belts.beltB"), data: Array.from(r.psdB), color: "#ff9800" },
			],
		};
	});
	const beltVerdict = computed(() => {
		const r = beltResult.value;
		if (!r) {
			return null;
		}
		const sim = (r.similarity * 100).toFixed(0);
		if (r.verdict === "matched") {
			return { color: "success", icon: "mdi-check-decagram", headline: t("belts.matched", { sim }), detail: t("belts.matchedDetail", { peakA: r.peakA.toFixed(1), peakB: r.peakB.toFixed(1) }) };
		}
		if (r.verdict === "tension") {
			const louder = r.energyRatio > 1 ? t("belts.beltA") : t("belts.beltB");
			const ratio = (r.energyRatio > 1 ? r.energyRatio : 1 / r.energyRatio).toFixed(2);
			return { color: "warning", icon: "mdi-scale-unbalanced", headline: t("belts.tension", { sim }), detail: t("belts.tensionDetail", { louder, ratio }) };
		}
		return { color: "error", icon: "mdi-alert-octagon-outline", headline: t("belts.mismatch", { sim }), detail: t("belts.mismatchDetail", { peakA: r.peakA.toFixed(1), peakB: r.peakB.toFixed(1) }) };
	});

	const profileChart = computed(() => {
		const p = profileResult.value;
		if (!p) {
			return null;
		}
		return {
			labels: p.points.map((pt) => pt.speed),
			series: p.directions.length > 1
				? p.directions.map((d, i) => ({ label: d.label, data: d.energies, color: i === 0 ? "#2196f3" : "#ff9800" }))
				: [{ label: t("profile.energy"), data: p.points.map((pt) => pt.energy), color: "#2196f3" }],
		};
	});
	const profileVerdict = computed(() => {
		const p = profileResult.value;
		if (!p) {
			return null;
		}
		const ranges = p.goodRanges.map((r) => (r.from === r.to ? `${r.from}` : `${r.from}–${r.to}`)).join(", ");
		const good = t("profile.goodRanges", { ranges });
		if (p.problems.length === 0) {
			return { color: "success", icon: "mdi-check-decagram", headline: t("profile.clean"), detail: `${t("profile.cleanDetail")} ${good}` };
		}
		return {
			color: "warning",
			icon: "mdi-speedometer",
			headline: t("profile.problems", { speeds: p.problems.map((x) => `${x.speed} mm/s`).join(", ") }),
			detail: good,
		};
	});

	// ── Motor quality result ─────────────────────────────────────────────────────
	const MOTOR_ORDER_COLORS = ["#2196f3", "#ff9800", "#4caf50", "#9c27b0", "#00bcd4", "#e91e63", "#795548", "#607d8b"];
	const MOTOR_LEVEL_RANK: Record<MotorLevel, number> = { low: 0, moderate: 1, high: 2 };

	function motorLevelColor(level: MotorLevel): "warning" | "info" | "success" {
		return level === "high" ? "warning" : level === "moderate" ? "info" : "success";
	}
	function motorLevelIcon(level: MotorLevel): string {
		return level === "high" ? "mdi-alert" : level === "moderate" ? "mdi-information-outline" : "mdi-check-decagram";
	}
	function motorFindingText(f: { key: string; displacementUm: number; frequency: number; ratio: number | null; level: MotorLevel }, motor: string): string {
		return t(`motor.findings.${f.key}`, {
			motor, um: f.displacementUm.toFixed(2), hz: Math.round(f.frequency),
			ratio: f.ratio !== null ? Math.round(f.ratio * 100) : "-", level: t(`motor.levels.${f.level}`),
		});
	}

	const motorChart = computed(() => {
		const r = motorResult.value;
		if (!r) {
			return null;
		}
		const sweep = r.sweep;
		return {
			labels: sweep.frequencies.map((f) => Math.round(f)),
			series: sweep.orders.map((order, orderIndex) => ({
				label: `${order}x`,
				data: sweep.amplitudes[orderIndex].map((amplitude, i) => (amplitude !== null ? toDisplacementUm(amplitude, sweep.frequencies[i]) : NaN)),
				color: MOTOR_ORDER_COLORS[orderIndex % MOTOR_ORDER_COLORS.length],
			})),
		};
	});

	/** One row per finding, for the alert list below the verdict card. */
	const motorFindingRows = computed(() => {
		const r = motorResult.value;
		if (!r) {
			return [];
		}
		return r.findings.map((f) => ({ color: motorLevelColor(f.level), icon: motorLevelIcon(f.level), text: motorFindingText(f, r.motor) }));
	});

	const motorVerdict = computed(() => {
		const r = motorResult.value;
		if (!r) {
			return null;
		}
		if (r.findings.length === 0 || r.findings.every((f) => f.level === "low")) {
			return { color: "success", icon: "mdi-check-decagram", headline: t("motor.clean"), detail: t("motor.cleanDetail") };
		}
		const worst = r.findings.reduce((w, f) => (MOTOR_LEVEL_RANK[f.level] > MOTOR_LEVEL_RANK[w.level] ? f : w));
		return { color: motorLevelColor(worst.level), icon: motorLevelIcon(worst.level), headline: motorFindingText(worst, r.motor), detail: "" };
	});

	// ── Motor waveform tuning result ──────────────────────────────────────────────
	interface MotorTuneRow { harmonic: number; text: string; improved: boolean; type: "success" | "info" | "warning" }

	const motorTuneRows = computed<Array<MotorTuneRow>>(() => {
		const r = motorTuneResult.value;
		if (!r) {
			return [];
		}
		const rows: Array<MotorTuneRow> = r.results.map((res) => {
			const improved = res.best.amplitude < res.baseline;
			const check = r.verification?.find((v) => v.harmonic === res.harmonic);
			const kept = r.keptPrevious?.includes(res.harmonic) ?? false;
			let text: string;
			if (check?.regressed) {
				// Dropped after the final check; the search's own figure lives on the verification entry.
				text = t(kept ? "motorTune.droppedKept" : "motorTune.dropped", {
					h: res.harmonic, before: res.baseline.toFixed(4), searched: check.searched.toFixed(4), after: check.amplitude.toFixed(4),
				});
			} else if (!improved) {
				const key = res.withinScatter ? "motorTune.withinScatter" : "motorTune.noImprovement";
				text = t(kept ? `${key}Kept` : key, { h: res.harmonic, spread: (res.baselineSpread ?? 0).toFixed(4) });
			} else {
				const pct = res.baseline > 0 ? Math.round((1 - res.best.amplitude / res.baseline) * 100) : 0;
				text = t("motorTune.improved", { h: res.harmonic, before: res.baseline.toFixed(4), after: res.best.amplitude.toFixed(4), pct });
				if (check) {
					text += ` ${t("motorTune.verifyOk", { after: check.amplitude.toFixed(4) })}`;
				}
			}
			return { harmonic: res.harmonic, improved, text, type: check?.regressed ? "warning" : improved ? "success" : "info" };
		});
		return rows;
	});

	const motorTuneVerdict = computed(() => {
		const r = motorTuneResult.value;
		if (!r) {
			return null;
		}
		const improvedCount = motorTuneRows.value.filter((row) => row.improved).length;
		if (improvedCount > 0) {
			return { color: "success" as const, icon: "mdi-check-decagram", headline: t("motorTune.summary", { improved: improvedCount, total: r.results.length }) };
		}
		return { color: "info" as const, icon: "mdi-information-outline", headline: t("motorTune.summaryNone") };
	});

	// ── Multi-axis calibration overlay ───────────────────────────────────────────
	const AXIS_COLORS: Record<string, string> = { X: "#2196f3", Y: "#ff9800", Z: "#4caf50", U: "#9c27b0", V: "#00bcd4", W: "#e91e63" };
	const multiChart = computed(() => {
		const rs = multiResults.value;
		if (rs.length === 0) {
			return null;
		}
		const minFreq = adv.value.startFreq;
		const maxFreq = adv.value.endFreq;
		// Common x-axis: the finest in-band grid across the runs. Axes measured on different
		// accelerometers have different sampling rates, hence different bins, so each curve is read off
		// at the grid's own frequencies rather than matched up by index.
		const grid = rs.map((r) => r.analysis.spectrum.freqs.filter((f) => f >= minFreq && f <= maxFreq))
			.reduce((finest, g) => (g.length > finest.length ? g : finest));
		return {
			labels: Array.from(grid, (f) => Math.round(f * 10) / 10),
			series: rs.map((r) => ({
				label: `${r.axis} axis`,
				data: Array.from(resample(r.analysis.spectrum.freqs, r.analysis.normalized, grid)),
				color: AXIS_COLORS[r.axis.toUpperCase()] ?? "#888888",
			})),
		};
	});
	/** Before/after overlay for every verified axis - replaces multiChart once verifyMulti has run
	 * (same "measured view swaps for a before/after view" convention as the single-axis Verify). Each
	 * axis keeps its own colour; solid = before, dashed = after, so axes stay distinguishable while
	 * before/after stays a single consistent line style across the whole chart. */
	const multiVerifyChart = computed(() => {
		const mv = multiVerifyResult.value;
		if (!mv) {
			return null;
		}
		let labels: Array<number> = [];
		for (const p of mv.perAxis) {
			if (p.labels.length > labels.length) {
				labels = p.labels;
			}
		}
		const series: Array<{ label: string; data: Array<number>; color: string; dash?: boolean }> = [];
		for (const p of mv.perAxis) {
			const color = AXIS_COLORS[p.axis.toUpperCase()] ?? "#888888";
			series.push({ label: `${p.axis} before`, data: alignTo(p.labels, p.beforeData, labels), color });
			series.push({ label: `${p.axis} after`, data: alignTo(p.labels, p.afterData, labels), color, dash: true });
		}
		return { labels, series };
	});
	const multiRows = computed(() => multiResults.value.map((r) => {
		const best = r.analysis.recommendation?.best;
		return {
			axis: r.axis,
			color: AXIS_COLORS[r.axis.toUpperCase()] ?? "#888888",
			peak: r.analysis.peaks[0]?.freq.toFixed(1) ?? "—",
			fit: best ? { name: best.name, display: SHAPER_DISPLAY_NAMES[best.name], freq: best.freq, dampingRatio: best.dampingRatio, reduction: (100 - best.vibrations * 100).toFixed(0) } : null,
		};
	}));

	/** Presentation for the "recommended for all axes" row: display name, per-axis reduction, agreement. */
	const combinedSummary = computed(() => {
		const c = combinedRec.value;
		if (!c) {
			return null;
		}
		const best = c.best;
		const perAxisText = best.perAxis.map((p) => `${p.axis} −${(100 - p.vibrations * 100).toFixed(0)}%`).join(" · ");
		// "All axes agree" when every axis's own independently-chosen best already names this shaper
		// within ~2 Hz - the combined fit is confirming, not trading one axis's resonance off another's.
		const agrees = multiResults.value.every((r) => {
			const ownBest = r.analysis.recommendation?.best;
			return ownBest !== undefined && ownBest.name === best.name && Math.abs(ownBest.freq - best.freq) <= 2;
		});
		return { name: best.name, display: SHAPER_DISPLAY_NAMES[best.name], freq: best.freq, dampingRatio: best.dampingRatio, perAxisText, agrees };
	});

	/** Open one axis of a multi-axis run in the full single-axis view (shaper compare, response, verify). */
	function inspectAxis(axis: string): void {
		const r = multiResults.value.find((m) => m.axis === axis);
		if (!r) {
			return;
		}
		selectedAxis.value = r.axis;
		result.value = {
			axis: r.axis, when: new Date(), source: t("multi.fromOverlay", { axis: r.axis }), analysis: r.analysis, capture: r.capture,
			accelId: r.accelId, positions: r.positions,
		};
		overlay.value = r.analysis.recommendation?.best.name ?? "mzv";
		chartMode.value = "spectrum";
		// appliedFit is deliberately left alone: it tracks what's actually active on the machine (RRF's
		// M593 is machine-wide), not which axis is currently in view - clearing it here used to hide the
		// Verify button after applying the combined recommendation from the overlay and then inspecting
		// an axis to look at its graph.
		verifyResult.value = null;
	}

	/** Return from a single-axis inspection to the multi-axis overlay (keeps the overlay loaded). */
	function backToOverlay(): void {
		result.value = null;
		verifyResult.value = null;
	}

	/** Hand the thread back so the page can redraw and respond before the next block of work. Not
	 *  requestAnimationFrame: that stops firing while a phone's browser is in the background. */
	const yieldToUi = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

	async function parse(csvText: string, options: AnalyseOptions = { dampingRatio: dampingOverride() }, checkDrift = false) {
		await yieldToUi();
		const capture = parseAccelCsv(csvText);
		await yieldToUi();
		return {
			capture,
			analysis: analyseCapture(capture, options, { checkDrift }),
		};
	}

	function finish(parsed: Awaited<ReturnType<typeof parse>>, source: string): void {
		result.value = { axis: selectedAxis.value, when: new Date(), source, analysis: parsed.analysis, capture: parsed.capture };
		overlay.value = parsed.analysis.recommendation?.best.name ?? "mzv";
		chartMode.value = "spectrum";
	}

	// ── Spectrogram view ─────────────────────────────────────────────────────────
	const chartMode = ref<"spectrum" | "spectrogram">("spectrum");
	/** Overlay each raw captured channel (X/Y/Z as recorded) on the spectrum chart, alongside the
	 *  combined curve the recommendation actually runs on - the CSV always carries all axes even though
	 *  only one was deliberately excited, and seeing the others helps spot cross-axis coupling. */
	const showChannels = ref(false);
	const spectrogram = computed(() => {
		const r = result.value;
		if (!r?.capture || chartMode.value !== "spectrogram") {
			return null;
		}
		// Prefer the channel matching the tested axis; fall back to the first.
		const idx = Math.max(0, r.capture.axes.findIndex((a) => a.toUpperCase() === r.axis.toUpperCase()));
		return computeSpectrogram(r.capture.channels[idx], r.capture.samplingRate);
	});

	// ── Remote capture browser (0:/sys/accelerometer) ───────────────────────────
	const CAPTURE_DIR = "0:/sys/accelerometer";
	const captureBrowser = ref(false);
	const selectedFiles = ref<Array<string>>([]);
	/** True while the capture list is being fetched, or a selected capture is being downloaded/parsed. */
	const loadingCapture = ref(false);

	interface RemoteCapture { name: string; kind: string; axis: string; when: Date; size: number }
	const remoteFiles = ref<Array<RemoteCapture>>([]);

	/** Our captures are named rlab-<kind>-<axis>-<YYYYMMDDHHMMSS>.csv; parse that for grouping + labels. */
	function parseCaptureName(name: string, size: number): RemoteCapture {
		const m = /^rlab-(belta|beltb|sweep|move|fix\d+|speed\d+|motor[a-z]\d+)-([a-z]+)-(\d{14})\.csv$/i.exec(name);
		if (!m) {
			return { name, kind: "other", axis: "", when: new Date(0), size };
		}
		const s = m[3];
		const when = new Date(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8), +s.slice(8, 10), +s.slice(10, 12), +s.slice(12, 14));
		return { name, kind: m[1].toLowerCase(), axis: m[2].toUpperCase(), when, size };
	}

	/** Display label + icon for a capture kind. */
	function captureMeta(kind: string): { label: string; icon: string } {
		if (kind === "belta") { return { label: t("captures.kinds.belta"), icon: "mdi-scale-balance" }; }
		if (kind === "beltb") { return { label: t("captures.kinds.beltb"), icon: "mdi-scale-balance" }; }
		if (kind === "sweep") { return { label: t("captures.kinds.sweep"), icon: "mdi-tune-variant" }; }
		if (kind === "move") { return { label: t("captures.kinds.move"), icon: "mdi-arrow-left-right" }; }
		if (kind.startsWith("fix")) { return { label: t("captures.kinds.excite"), icon: "mdi-pulse" }; }
		if (kind.startsWith("speed")) { return { label: t("captures.kinds.speed"), icon: "mdi-speedometer" }; }
		if (kind.startsWith("motor")) { return { label: t("captures.kinds.motor"), icon: "mdi-cog-outline" }; }
		return { label: t("captures.kinds.other"), icon: "mdi-file-delimited-outline" };
	}

	async function refreshRemoteCaptures(): Promise<void> {
		loadingCapture.value = true;
		try {
			const files = await host.getFileList(CAPTURE_DIR);
			remoteFiles.value = files
				.filter((f) => !f.isDirectory && f.name.toLowerCase().endsWith(".csv"))
				.map((f) => parseCaptureName(f.name, f.size ?? 0))
				.sort((a, b) => b.when.getTime() - a.when.getTime() || a.name.localeCompare(b.name));
			selectedFiles.value = [];
		} catch {
			remoteFiles.value = [];
		} finally {
			loadingCapture.value = false;
		}
	}

	/** Group captures by calendar day for the browser (newest first). */
	const groupedCaptures = computed(() => {
		const groups: Array<{ day: string; items: Array<RemoteCapture> }> = [];
		for (const f of remoteFiles.value) {
			const day = f.when.getTime() === 0 ? t("captures.unknownDay") : f.when.toLocaleDateString();
			let g = groups.find((x) => x.day === day);
			if (!g) {
				g = { day, items: [] };
				groups.push(g);
			}
			g.items.push(f);
		}
		return groups;
	});

	function openCaptureBrowser(): void {
		captureBrowser.value = true;
		void refreshRemoteCaptures();
	}

	const downloadRemote = (name: string) => io.download(`${CAPTURE_DIR}/${name}`);

	function toggleFile(name: string): void {
		const i = selectedFiles.value.indexOf(name);
		if (i >= 0) {
			selectedFiles.value.splice(i, 1);
		} else {
			selectedFiles.value.push(name);
		}
	}

	/** Drop every result on screen. All of them: a leftover one would be shown, or saved, in place of the next. */
	function resetResults(): void {
		lastResult.value = null;
		beltResult.value = null;
		profileResult.value = null;
		motorResult.value = null;
		motorTuneResult.value = null;
		tuneCheck.value = null;
		orientationResult.value = null;
		verifyResult.value = null;
		multiVerifyResult.value = null;
		multiResults.value = [];
		combinedRec.value = null;
	}

	/**
	 * Load the checked captures, choosing the view from what was selected: a Belt A + Belt B pair →
	 * tension comparison; several calibration sweeps → multi-axis overlay; anything else → the rich
	 * single-capture view.
	 */
	async function loadSelectedCaptures(): Promise<void> {
		const picks = remoteFiles.value.filter((f) => selectedFiles.value.includes(f.name));
		if (picks.length === 0) {
			return;
		}
		const hasBelt = picks.some((p) => p.kind === "belta" || p.kind === "beltb");
		const beltA = picks.find((p) => p.kind === "belta");
		const beltB = picks.find((p) => p.kind === "beltb");
		if (hasBelt && (!beltA || !beltB)) {
			error.value = t("captures.needBeltPair"); // invalid selection: keep the dialog open
			return;
		}
		captureBrowser.value = false; // selection is valid — dismiss the dialog right away
		error.value = "";
		loadingCapture.value = true;
		resetResults(); // clear whatever was on screen immediately, so stale data never lingers behind the loading state
		try {
			if (beltA && beltB) {
				const [ca, cb] = await Promise.all([downloadRemote(beltA.name), downloadRemote(beltB.name)]);
				beltResult.value = compareBelts(parseAccelCsv(ca), parseAccelCsv(cb), 150, 5);
				return;
			}
			const sweeps = picks.filter((p) => p.kind === "sweep");
			if (sweeps.length > 1) {
				const collected: Array<{ axis: string } & Awaited<ReturnType<typeof parse>>> = [];
				for (const s of sweeps) {
					collected.push({ axis: s.axis, ...await parse(await downloadRemote(s.name), sweepFitOptions(), true) });
				}
				multiResults.value = collected.map((c) => ({ axis: c.axis, analysis: c.analysis, capture: c.capture }));
				combinedRec.value = combinedRecommendation(multiResults.value, sweepFitOptions());
				return;
			}
			const one = picks[0];
			// A diagonal pass is named after both its axes ("XY"), which is not an axis that can be selected.
			if (axisItems.value.includes(one.axis)) {
				selectedAxis.value = one.axis;
			}
			// The CSV itself carries no record of what sweep range captured it - the current Start/End
			// (Hz) controls are the best available approximation, so only apply them for a sweep capture.
			const options = one.kind === "sweep" ? sweepFitOptions() : { dampingRatio: dampingOverride() };
			finish(await parse(await downloadRemote(one.name), options, one.kind === "sweep" || one.kind.startsWith("fix")), one.name);
		} catch (e) {
			error.value = (e as Error).message || String(e);
		} finally {
			loadingCapture.value = false;
		}
	}

	async function loadLocalCsv(ev: Event): Promise<void> {
		const file = (ev.target as HTMLInputElement).files?.[0];
		if (!file) {
			return;
		}
		try {
			const parsed = await parse(await file.text());
			resetResults();
			finish(parsed, file.name);
			error.value = "";
		} catch (e) {
			error.value = (e as Error).message || String(e);
		} finally {
			(ev.target as HTMLInputElement).value = "";
		}
	}

	// ── Verdict ──────────────────────────────────────────────────────────────────
	const rec = computed(() => result.value?.analysis.recommendation ?? null);
	const overlay = ref<ShaperName>("mzv");
	const overlayItems = computed(() => (rec.value?.allShapers ?? []).map((s) => ({
		title: `${SHAPER_DISPLAY_NAMES[s.name]} @ ${s.freq.toFixed(1)} Hz — ${(100 - s.vibrations * 100).toFixed(0)}%`,
		value: s.name,
	})));
	const displayName = (n: ShaperName) => SHAPER_DISPLAY_NAMES[n];

	const verdict = computed(() => {
		const a = result.value?.analysis;
		if (!a) {
			return null;
		}
		if (!rec.value) {
			return { color: "success", icon: "mdi-check-decagram", headline: t("results.quiet"), detail: t("results.quietDetail") };
		}
		const fit = rec.value.allShapers.find((s) => s.name === overlay.value) ?? rec.value.best;
		const reduction = (100 - fit.vibrations * 100).toFixed(0);
		return {
			color: "info",
			icon: "mdi-lightbulb-on-outline",
			headline: t("results.headline", { shaper: SHAPER_DISPLAY_NAMES[fit.name], freq: fit.freq.toFixed(1), reduction }),
			detail: t("results.detail", { peak: a.peaks[0]?.freq.toFixed(1) ?? "?" }),
		};
	});

	// ── Re-fit, warnings ─────────────────────────────────────────────────────────
	const canRefit = computed(() => !running.value && (result.value !== null || multiResults.value.length > 0));

	/** Fit the spectra on screen again with the typed damping ratio (blank = measured). Nothing moves. */
	function refit(): void {
		const zeta = dampingOverride();
		if (result.value) {
			result.value = { ...result.value, analysis: refitAnalysis(result.value.analysis, zeta) };
			overlay.value = result.value.analysis.recommendation?.best.name ?? "mzv";
		}
		if (multiResults.value.length > 0) {
			multiResults.value = multiResults.value.map((r) => ({ ...r, analysis: refitAnalysis(r.analysis, zeta) }));
			combinedRec.value = combinedRecommendation(multiResults.value, multiResults.value[0].analysis.fitOptions);
		}
	}

	/** The shaper on screen sits at the top of the searched range, so a better one may lie above it. */
	const searchLimitWarning = computed(() => {
		const fit = result.value
			? rec.value?.allShapers.find((s) => s.name === overlay.value) ?? rec.value?.best
			: combinedRec.value?.best;
		if (!fit?.atSearchLimit) {
			return "";
		}
		// Only a sweep that stopped short of the highest frequency ever searched can be extended.
		const swept = (result.value ?? multiResults.value[0])?.analysis.fitOptions.maxFreq;
		return t(swept !== undefined && swept < MAX_FREQ ? "results.atLimit" : "results.atCeiling", { hz: Math.round(fit.freq) });
	});

	/** Recording problems behind whatever result is on screen. */
	const healthWarnings = computed(() => {
		const text = (issues: Array<HealthIssue> | undefined, where: string): Array<string> => (issues ?? []).map((i) => {
			const message = t(`health.${i.kind}`, { axis: i.axis ?? "" });
			return where ? `${where}: ${message}` : message;
		});
		if (result.value) {
			return text(result.value.analysis.health, "");
		}
		if (multiResults.value.length > 0) {
			return multiResults.value.flatMap((r) => text(r.analysis.health, t("health.axisRun", { axis: r.axis })));
		}
		if (beltResult.value) {
			return beltResult.value.health.flatMap((i) => text([i], t(`belts.belt${i.belt}`)));
		}
		return [
			...text(orientationResult.value?.health, ""),
			...text(profileResult.value?.health, ""),
			...text(motorResult.value?.health, ""),
		];
	});

	const orientationNotes = computed(() => (orientationResult.value?.solution.issues ?? [])
		.map((i) => t(`orientation.issue.${i.kind}`, { axis: i.axis ?? "" })));

	/** Where each test position resonated, for a result that is the worst case of several. */
	const positionNotes = computed(() => {
		const list = (positions: Array<TestPosition> | undefined, axis: string): Array<string> => (positions ? [t("positions.summary", {
			axis, list: positions.map((p) => `(${p.x}, ${p.y}) ${p.peak === null ? "–" : `${p.peak.toFixed(1)} Hz`}`).join(" · "),
		})] : []);
		return result.value ? list(result.value.positions, result.value.axis)
			: multiResults.value.flatMap((r) => list(r.positions, r.axis));
	});

	/** The belt comparison as a table: matched peaks and their gap, and the lopsided ranges. */
	const beltPeakRows = computed(() => (beltResult.value?.peakPairs ?? []).map((p) => ({
		a: p.freqA === null ? "–" : `${p.freqA.toFixed(1)} Hz`,
		b: p.freqB === null ? "–" : `${p.freqB.toFixed(1)} Hz`,
		gap: p.freqA !== null && p.freqB !== null ? `${Math.abs(p.freqA - p.freqB).toFixed(1)} Hz` : t("belts.unpaired"),
	})));
	const beltImbalanceNotes = computed(() => (beltResult.value?.imbalance ?? []).map((r) => t("belts.imbalance", {
		from: Math.round(r.from), to: Math.round(r.to), belt: t(`belts.belt${r.louder}`),
		ratio: r.ratio > 10 ? ">10" : r.ratio.toFixed(1),
	})));

	// ── Saved results ────────────────────────────────────────────────────────────
	const savedResults = ref<Array<SavedResult>>(loadSavedResults());
	const savedDialog = ref(false);
	const saveName = ref("");
	const comparePicks = ref<Array<string>>([]);

	/** What is on screen, in the shape that can be saved, compared and drawn. Null when there's no chart. */
	function snapshotOfView(): ResultSnapshot | null {
		const hz = "Frequency (Hz)";
		const spectrum = (labels: Array<number>, series: ResultSnapshot["series"], notes: Array<string>): ResultSnapshot => ({
			kind: "spectrum", xTitle: hz, yTitle: "Vibration (normalised)", labels, series, notes,
		});
		if (verifyResult.value) {
			const v = verifyResult.value;
			return spectrum(v.before.labels,
				[{ label: t("results.before"), data: v.before.data }, { label: t("results.after", { shaper: SHAPER_DISPLAY_NAMES[v.shaper.name], freq: v.shaper.freq.toFixed(1) }), data: v.after }],
				[t("results.verified", { shaper: SHAPER_DISPLAY_NAMES[v.shaper.name], freq: v.shaper.freq.toFixed(1), reduction: (v.reduction * 100).toFixed(0) })]);
		}
		if (result.value) {
			const { analysis, axis } = result.value;
			const { minFreq = 0, maxFreq = 200 } = analysis.fitOptions;
			const bins = Array.from(analysis.spectrum.freqs.keys()).filter((i) => analysis.spectrum.freqs[i] >= minFreq && analysis.spectrum.freqs[i] <= maxFreq);
			return spectrum(bins.map((i) => Math.round(analysis.spectrum.freqs[i] * 10) / 10),
				[{ label: t("health.axisRun", { axis }), data: bins.map((i) => analysis.normalized[i]) }],
				verdict.value ? [verdict.value.headline, verdict.value.detail] : []);
		}
		if (multiVerifyChart.value || multiChart.value) {
			const chart = multiVerifyChart.value ?? multiChart.value!;
			const c = combinedSummary.value;
			const v = multiVerifyResult.value;
			const notes = c ? [t("multi.combined", { shaper: c.display, freq: c.freq.toFixed(1) })] : [];
			if (v) {
				notes.push(t("multi.verified", {
					shaper: SHAPER_DISPLAY_NAMES[v.shaper.name], freq: v.shaper.freq.toFixed(1),
					perAxis: v.perAxis.map((p) => `${p.axis} −${(p.reduction * 100).toFixed(0)}%`).join(" · "),
				}));
			}
			return spectrum(chart.labels, chart.series, notes);
		}
		if (beltChart.value && beltVerdict.value) {
			return { kind: "belts", xTitle: hz, yTitle: "Vibration", ...beltChart.value, notes: [beltVerdict.value.headline, beltVerdict.value.detail, ...beltImbalanceNotes.value] };
		}
		if (profileChart.value && profileVerdict.value) {
			return { kind: "profile", xTitle: "Speed (mm/s)", yTitle: "Vibration energy", ...profileChart.value, notes: [profileVerdict.value.headline, profileVerdict.value.detail] };
		}
		if (motorChart.value && motorVerdict.value) {
			return { kind: "motor", xTitle: hz, yTitle: "Displacement (um)", ...motorChart.value, notes: [motorVerdict.value.headline, ...motorFindingRows.value.map((r) => r.text)] };
		}
		return null;
	}
	const canSaveResult = computed(() => !running.value && snapshotOfView() !== null);

	/** Returns false (after saying so) when the browser would not keep them. */
	function keepResults(next: Array<SavedResult>): boolean {
		savedResults.value = next;
		comparePicks.value = comparePicks.value.filter((id) => next.some((r) => r.id === id));
		const stored = storeSavedResults(next);
		if (!stored) {
			host.notify("warning", "Resonance Lab", t("saved.storageFailed"));
		}
		return stored;
	}
	function saveResult(): void {
		const snapshot = snapshotOfView();
		if (!snapshot) {
			return;
		}
		const name = saveName.value.trim() || `${t(`tasks.${method.value}.title`)} ${new Date().toLocaleString()}`;
		const stored = keepResults([makeSavedResult(snapshot, name), ...savedResults.value].slice(0, MAX_SAVED));
		saveName.value = "";
		if (stored) {
			host.notify("success", "Resonance Lab", t("saved.stored", { name }));
		}
	}
	function deleteSaved(id: string): void {
		keepResults(savedResults.value.filter((r) => r.id !== id));
	}
	/** Pick up to two; a third pick drops the older one. */
	function togglePick(id: string): void {
		comparePicks.value = comparePicks.value.includes(id)
			? comparePicks.value.filter((p) => p !== id)
			: [...comparePicks.value, id].slice(-2);
	}
	const pickedResults = computed(() => comparePicks.value
		.map((id) => savedResults.value.find((r) => r.id === id)).filter((r): r is SavedResult => !!r));
	const comparisonMismatch = computed(() => pickedResults.value.length === 2 && pickedResults.value[0].kind !== pickedResults.value[1].kind);
	const comparison = computed<ResultSnapshot | null>(() => {
		const [a, b] = pickedResults.value;
		if (!a || comparisonMismatch.value) {
			return null;
		}
		return b ? overlayResults(a, b) : a;
	});

	async function exportImage(source: "view" | "saved"): Promise<void> {
		const snapshot = source === "saved" ? comparison.value : snapshotOfView();
		if (!snapshot) {
			return;
		}
		const title = source === "saved" ? pickedResults.value.map((r) => r.name).join(" / ") : t(`tasks.${method.value}.title`);
		try {
			await downloadImageReport(snapshot, `Resonance Lab · ${title}`, `resonance-lab-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.png`);
		} catch (e) {
			host.notify("error", "Resonance Lab", (e as Error).message || String(e));
		}
	}

	function downloadDiagnostics(): void {
		const r = result.value;
		const state: Record<string, unknown> = { method: method.value };
		// Only one of these is populated at a time in normal use, but a diagnostics report should
		// reflect whatever is actually on screen rather than assuming the single-axis shape.
		if (r) {
			state.singleAxis = {
				axis: r.axis, source: r.source, when: r.when.toISOString(),
				samplingRate: r.analysis.samplingRate, overflows: r.analysis.overflows,
				sampleCount: r.analysis.sampleCount,
				peaks: r.analysis.peaks.slice(0, 5),
				// Strip the per-bin response array - the report only needs the verdict numbers.
				best: r.analysis.recommendation
					? (({ name, freq, vibrations, smoothing }) => ({ name, freq, vibrations, smoothing }))(r.analysis.recommendation.best)
					: null,
			};
		}
		if (multiResults.value.length) {
			state.multiAxis = {
				axes: multiResults.value.map((m) => ({
					axis: m.axis, samplingRate: m.analysis.samplingRate, overflows: m.analysis.overflows,
					sampleCount: m.analysis.sampleCount, peaks: m.analysis.peaks.slice(0, 5),
				})),
				combined: combinedRec.value
					? (({ name, freq, vibrations, perAxis }) => ({ name, freq, vibrations, perAxis }))(combinedRec.value.best)
					: null,
			};
		}
		if (beltResult.value) {
			const b = beltResult.value;
			state.belts = { similarity: b.similarity, energyRatio: b.energyRatio, peakA: b.peakA, peakB: b.peakB, verdict: b.verdict };
		}
		if (profileResult.value) {
			const p = profileResult.value;
			state.profile = { median: p.median, problems: p.problems, quietest: p.quietest };
		}
		if (orientationResult.value) {
			const o = orientationResult.value;
			state.orientation = { iParam: o.solution.iParam, faces: o.solution.faces, conflicts: o.solution.conflicts, issues: o.solution.issues, coupling: o.coupling };
		}
		if (verifyResult.value) {
			state.verify = { reduction: verifyResult.value.reduction };
		}
		downloadReport(buildReport({
			pluginId: "ResonanceLab",
			model: host.model(),
			state,
		}));
	}

	async function applyOrientation(): Promise<void> {
		const o = orientationResult.value;
		if (!o?.solution.iParam) {
			return;
		}
		const canAddress = parseInt(o.accelId, 10) || 0;
		const accel = accelItems.value.find((a) => a.id === o.accelId);
		if (accel?.slot !== undefined || usesNewAccelScheme()) {
			// A bare `M955 P<id> I<n>` is a silent no-op here (R1: I is only read inside the C-seen
			// branch) - build a full activation line with the just-solved orientation instead.
			const code = accel ? await buildActivationCodeWithOrientation(accel, o.solution.iParam) : null;
			if (!code) {
				error.value = t("orientation.wiringMissing");
				return;
			}
			await host.sendCode(code.code);
			if (accel?.slot === undefined) {
				// Persist to the registry, not just apply at runtime - config.g's own I goes stale the
				// instant this runs, so this is what makes the NEXT reactivation of this board (the very
				// next capture, per R2) pick up the orientation just solved here, rather than a stale one.
				// (Not needed from RRF 3.7.0-rc.2, where the object model always reports the live value.)
				const live = liveAccelState(canAddress);
				saveOrientationEntry({
					canAddress, uniqueId: live?.uniqueId ?? null, orientation: parseInt(o.solution.iParam, 10),
					resolution: live?.resolution, samplingRate: live?.samplingRate,
				});
			}
		} else {
			await host.sendCode(`M955 P${o.accelId} I${o.solution.iParam}`); // unchanged legacy path
		}
		host.notify("success", "Resonance Lab", t("orientation.applied", { i: o.solution.iParam }));
	}

	/** Apply a specific shaper as the machine-wide M593 (RRF has no per-axis shaping). Sends the
	 *  damping ratio too (S) - RRF falls back to its own firmware default without it, which is not
	 *  necessarily the ratio this fit was actually built and scored against. */
	async function applyShaperFit(name: ShaperName, freq: number, dampingRatio: number): Promise<void> {
		applying.value = true;
		try {
			await host.sendCode(`M593 P"${name}" F${freq.toFixed(1)} S${dampingRatio.toFixed(2)}`);
			appliedFit.value = { name, freq, dampingRatio };
			host.notify("success", "Resonance Lab", t("results.applied", { shaper: SHAPER_DISPLAY_NAMES[name], freq: freq.toFixed(1) }));
		} catch (e) {
			host.notify("error", "Resonance Lab", (e as Error).message || String(e));
		}
		finally {
			applying.value = false;
		}
	}

	async function applyShaper(): Promise<void> {
		const fit = rec.value?.allShapers.find((s) => s.name === overlay.value) ?? rec.value?.best;
		if (fit) {
			await applyShaperFit(fit.name, fit.freq, fit.dampingRatio);
		}
	}

	// ── Persisting to config.g ────────────────────────────────────────────────────
	// M593/M955 applied at runtime (above) are lost on the next reboot - these write the same
	// settings into config.g (or a tool's tpost<N>.g for a shaper meant for that tool only) instead,
	// via machineConfig.ts's read/diff/backup/write. Both the shaper-scope choice and the
	// diff-preview/confirm step share one dialog's worth of state, since only one can be open at a
	// time and the templates only need to bind to it, not duplicate this flow.
	const shaperScopeDialogOpen = ref(false);
	const pendingShaperFit = ref<AppliedShaper | null>(null);
	/** Mutually exclusive with pendingShaperFit - whichever save flow is active clears the other's
	 *  pending state up front (see saveShaperFit/saveOrientationToConfig), so chooseShaperScope always
	 *  has exactly one to resolve regardless of which flow was used last. */
	const pendingAccelSave = ref<{ accel: AccelerometerRef; orientation: string } | null>(null);
	/** For the scope dialog's copy while it's open (R9: config.g and tpost<N>.g carry materially
	 *  different consequences for M955 than for M593 - "don't reuse 'all tools' copy verbatim"). */
	const pendingSaveKind = computed<"M955" | "M593" | null>(() => (
		pendingAccelSave.value ? "M955" : pendingShaperFit.value ? "M593" : null
	));
	const configDialogOpen = ref(false);
	const configDialogBusy = ref(false);
	const configDialogError = ref("");
	const configPlan = ref<DirectiveEditPlan | null>(null);
	const configNotes = ref<Array<string>>([]);
	/** True while the open plan persists a motor-tune result - a confirmed save then also counts as Keep. */
	const configIsMotorTune = ref(false);
	/** Which directive the current plan edits - the two callers (orientation/shaper) know this up
	 *  front, so the dialog doesn't need to re-derive it by sniffing `configPlan`. */
	const configCode = ref<string>("M593");
	/** Just the filename ("config.g", "tpost0.g") for the dialog's notes, without the full path. */
	const configFileName = computed(() => configPlan.value?.path.split("/").pop() ?? "");
	/** True once `confirmConfigSave` has actually written the file - switches the dialog from
	 *  "review this diff" to "saved; restart to apply?" without needing a second dialog. */
	const configSaved = ref(false);
	/** tpost<N>.g takes effect on its own at the next tool change; only a config.g edit needs a
	 *  restart (or a re-run) before RRF picks it up. */
	const configNeedsRestart = computed(() => configPlan.value?.path === configPath(host));
	/** Every tool number this machine actually has an accelerometer tied to, for the "which tpost<N>.g
	 *  else sets M593" cross-check in planShaperSave. */
	const allToolNumbers = computed(() => [...new Set(
		accelItems.value.map((a) => a.toolNumber).filter((n): n is number => n !== undefined),
	)]);
	const isToolChanger = computed(() => allToolNumbers.value.length > 0);
	/** Label for the scope dialog's "this tool only" option, e.g. "T0 Dragon" - falls back to a bare
	 *  number if the active tool has no configured name. */
	const activeToolLabel = computed(() => {
		const accel = accelItems.value.find((a) => a.toolNumber === activeTool.value);
		return accel ? `T${accel.toolNumber}${accel.toolName ? ` ${accel.toolName}` : ""}` : `T${activeTool.value}`;
	});
	/**
	 * The scope dialog's "this tool only" option means something different per directive: for a
	 * shaper (M593) it's always the currently MOUNTED tool (a shaper save is about what's active now).
	 * For an accelerometer (M955) it's the tool THAT ACCELEROMETER belongs to, which may not be the
	 * tool currently mounted at all (you can save T1's accelerometer while T0 is on the machine) - so
	 * this can't reuse activeTool/activeToolLabel directly.
	 */
	const scopeDialogHasTool = computed(() => (
		pendingSaveKind.value === "M955" ? (pendingAccelSave.value?.accel.toolNumber ?? -1) >= 0 : activeTool.value >= 0
	));
	const scopeDialogToolLabel = computed(() => {
		if (pendingSaveKind.value !== "M955") {
			return activeToolLabel.value;
		}
		const accel = pendingAccelSave.value?.accel;
		return accel?.toolNumber !== undefined ? `T${accel.toolNumber}${accel.toolName ? ` ${accel.toolName}` : ""}` : "";
	});

	async function previewConfigSave(
		code: string, build: () => Promise<{ plan: DirectiveEditPlan; notes: Array<string> }>, motorTune = false,
	): Promise<void> {
		configDialogBusy.value = true;
		configDialogError.value = "";
		try {
			const { plan, notes } = await build();
			configCode.value = code;
			configIsMotorTune.value = motorTune;
			configPlan.value = plan;
			configNotes.value = notes;
			configSaved.value = false;
			configDialogOpen.value = true;
		} catch (e) {
			host.notify("error", "Resonance Lab", (e as Error).message || String(e));
		} finally {
			configDialogBusy.value = false;
		}
	}

	/**
	 * Preview persisting the just-checked accelerometer orientation (and, on new-scheme firmware, its
	 * wiring) so it survives a reboot. Always asks where when more than one accelerometer exists on
	 * new-scheme firmware (R9) - never inferred from toolNumber or any other guess at machine type.
	 * Below that (legacy firmware, or a single-accelerometer machine where the choice is real but
	 * trivial) goes straight to config.g, same as before this feature existed.
	 */
	async function saveOrientationToConfig(): Promise<void> {
		const o = orientationResult.value;
		if (!o?.solution.iParam) {
			return;
		}
		const accel = accelItems.value.find((a) => a.id === o.accelId);
		if (!accel) {
			return; // board vanished from the OM since the orientation ran
		}
		pendingShaperFit.value = null; // mutually exclusive with a shaper save - see chooseShaperScope
		pendingAccelSave.value = { accel, orientation: o.solution.iParam };
		// Multi-accelerometer firmware always saves to config.g regardless of scope (each board gets
		// its own independent slot there - see planAccelSave) - the "this tool only" option from the
		// single-slot era isn't a real second choice any more, so the dialog is never opened for this
		// branch at all, not merely defaulted through it.
		if (accel.slot !== undefined || !usesNewAccelScheme() || usesMultiAccelScheme() || accelItems.value.length <= 1) {
			await chooseShaperScope("all");
			return;
		}
		shaperScopeDialogOpen.value = true;
	}

	/** Entry point for the scope-choice dialog - skipped (defaulting straight to "all") on a machine
	 *  with no tool-changer accelerometer at all, so a single-accelerometer setup sees one dialog
	 *  (the diff preview), not two. */
	async function saveShaperFit(name: ShaperName, freq: number, dampingRatio: number): Promise<void> {
		pendingAccelSave.value = null; // mutually exclusive with an accel save - see chooseShaperScope
		pendingShaperFit.value = { name, freq, dampingRatio };
		if (!isToolChanger.value) {
			await chooseShaperScope("all");
			return;
		}
		shaperScopeDialogOpen.value = true;
	}

	async function saveShaper(): Promise<void> {
		const fit = rec.value?.allShapers.find((s) => s.name === overlay.value) ?? rec.value?.best;
		if (fit) {
			await saveShaperFit(fit.name, fit.freq, fit.dampingRatio);
		}
	}

	/**
	 * Preview writing the kept motor-tune corrections into config.g (the lines the result lists). Goes
	 * straight to the diff - there is no tool scope to choose, a driver's correction belongs to the
	 * machine. Saving counts as keeping the result.
	 */
	async function saveMotorTuneToConfig(): Promise<void> {
		const r = motorTuneResult.value;
		if (!r || r.codes.length === 0) {
			return;
		}
		pendingShaperFit.value = null;
		pendingAccelSave.value = null;
		await previewConfigSave(r.command, async () => ({ plan: await planMotorTuneSave(host, r.codes), notes: [] }), true);
	}

	function cancelShaperScope(): void {
		shaperScopeDialogOpen.value = false;
		pendingShaperFit.value = null;
		pendingAccelSave.value = null;
	}

	/** Resolve the scope choice into a preview - "all" edits config.g, "tool" edits the active tool's
	 *  own tpost<N>.g, creating it if it doesn't exist yet. Checks the accelerometer save first: the
	 *  two flows are mutually exclusive (each clears the other's pending state before opening this
	 *  dialog), so at most one of these is ever actually set. */
	async function chooseShaperScope(scope: ShaperScope): Promise<void> {
		shaperScopeDialogOpen.value = false;
		const accelSave = pendingAccelSave.value;
		if (accelSave) {
			await previewConfigSave("M955", () => planAccelSave(host, accelSave.accel, scope, accelSave.orientation));
			return;
		}
		const fit = pendingShaperFit.value;
		if (!fit) {
			return;
		}
		const gcodeLine = `M593 P"${fit.name}" F${fit.freq.toFixed(1)} S${fit.dampingRatio.toFixed(2)}`;
		const toolNumber = scope === "tool" ? activeTool.value : null;
		await previewConfigSave("M593", () => planShaperSave(host, scope, toolNumber, gcodeLine, allToolNumbers.value));
	}

	/** Write the previewed plan. Leaves the dialog open afterward (switched to "saved" mode via
	 *  `configSaved`) so a config.g edit can immediately offer to restart/re-run it. */
	async function confirmConfigSave(): Promise<void> {
		if (!configPlan.value) {
			return;
		}
		configDialogBusy.value = true;
		configDialogError.value = "";
		try {
			await applyEditPlan(host, configPlan.value);
			configSaved.value = true;
			if (configIsMotorTune.value) {
				keepMotorTune();
			}
			host.notify("success", "Resonance Lab", t("config.saved"));
		} catch (e) {
			configDialogError.value = (e as Error).message || String(e);
		} finally {
			configDialogBusy.value = false;
		}
	}

	async function restartAfterSave(mode: "reset" | "runConfig"): Promise<void> {
		await restartAfterConfigEdit(host, mode);
		closeConfigDialog();
	}

	function closeConfigDialog(): void {
		configDialogOpen.value = false;
		configPlan.value = null;
		configNotes.value = [];
		configSaved.value = false;
		configDialogError.value = "";
	}

	// ── Consolidating stray tpost<N>.g M955 lines back into config.g (multi-accelerometer firmware) ──
	// Every pre-existing "this tool only" accelerometer save (from before multi-slot firmware existed)
	// wrote a full M955 line into that tool's own tpost<N>.g, and P could only ever be 0 back then - so
	// on a machine upgraded to RRF >= 3.7.0-rc.1+1, picking up ANY such tool resends "P0", silently
	// reassigning slot 0 away from whatever config.g just assigned there (no error, just silently wrong
	// axis data on the next capture). This offers to strike those lines out of tpost<N>.g and fold each
	// board's wiring into config.g instead, where it belongs under the new scheme.
	const strayAccelLines = ref<Array<StrayAccelLine>>([]);
	const migrationBannerDismissed = ref(false);
	const migrationBannerVisible = computed(() => strayAccelLines.value.length > 0 && !migrationBannerDismissed.value);
	function dismissMigrationBanner(): void {
		migrationBannerDismissed.value = true;
	}

	// Separate watcher, same reasoning as wiringMissingIds above: async host I/O, best-effort, and not
	// folded into the accelItems/selectedAccel/currentToolNumber chain that needs `{ immediate: true }`
	// for a different reason (see CLAUDE.md). Only worth checking on a tool-changer, and only once at
	// least one board is actually running multi-accelerometer firmware - below that, a tpost<N>.g M955
	// line is exactly how "this tool only" is SUPPOSED to work (single-slot scheme), not a hazard.
	watch(accelSignature, async () => {
		const items = accelItems.value;
		if (items.length === 0 || allToolNumbers.value.length === 0) {
			strayAccelLines.value = [];
			return;
		}
		const anyMultiAccel = usesMultiAccelScheme();
		if (!anyMultiAccel) {
			strayAccelLines.value = [];
			return;
		}
		try {
			strayAccelLines.value = await findStrayTpostAccelLines(host, allToolNumbers.value);
		} catch {
			// best-effort discovery only - leave the existing list alone rather than surface an error
		}
	}, { immediate: true });

	const migrationDialogOpen = ref(false);
	const migrationDialogBusy = ref(false);
	const migrationDialogError = ref("");
	const migrationPlan = ref<AccelMigrationPlan | null>(null);
	/** True once `confirmMigration` has actually written every file - switches the dialog from "review
	 *  this diff" to "done", mirroring configSaved above. */
	const migrationSaved = ref(false);
	/** Just the filenames, for the dialog's summary line - e.g. "tpost0.g, tpost2.g -> config.g". */
	const migrationFileNames = computed(() => ({
		from: migrationPlan.value?.removals.map((p) => p.path.split("/").pop() ?? "") ?? [],
		to: configPath(host).split("/").pop() ?? "",
	}));

	async function openMigrationDialog(): Promise<void> {
		migrationDialogBusy.value = true;
		migrationDialogError.value = "";
		migrationSaved.value = false;
		try {
			// Boards the object model already gives a slot keep it (RRF >= 3.7.0-rc.2), so migrating never
			// renumbers a machine that is running fine - only boards RRF hasn't placed get a fresh one.
			const runningSlots = new Map<number, number>();
			for (const item of accelItems.value) {
				if (item.slot !== undefined) {
					runningSlots.set(accelCanAddress(item), item.slot);
				}
			}
			migrationPlan.value = await planAccelMigration(host, strayAccelLines.value, runningSlots);
			migrationDialogOpen.value = true;
		} catch (e) {
			host.notify("error", "Resonance Lab", (e as Error).message || String(e));
		} finally {
			migrationDialogBusy.value = false;
		}
	}

	/** Write every removal, then every addition - removals first, so a crash partway through never
	 *  leaves a board deleted from tpost<N>.g AND missing from config.g at the same time. */
	async function confirmMigration(): Promise<void> {
		const plan = migrationPlan.value;
		if (!plan) {
			return;
		}
		migrationDialogBusy.value = true;
		migrationDialogError.value = "";
		try {
			for (const removal of plan.removals) {
				await applyEditPlan(host, removal);
			}
			for (const addition of plan.additions) {
				await applyEditPlan(host, addition);
			}
			migrationSaved.value = true;
			strayAccelLines.value = [];
			migrationBannerDismissed.value = true;
			host.notify("success", "Resonance Lab", t("migration.applied"));
		} catch (e) {
			migrationDialogError.value = (e as Error).message || String(e);
		} finally {
			migrationDialogBusy.value = false;
		}
	}

	async function restartAfterMigration(mode: "reset" | "runConfig"): Promise<void> {
		await restartAfterConfigEdit(host, mode);
		closeMigrationDialog();
	}

	function closeMigrationDialog(): void {
		migrationDialogOpen.value = false;
		migrationPlan.value = null;
		migrationSaved.value = false;
		migrationDialogError.value = "";
	}

	/** The object model as a computed, for child components that take it as a prop (the About
	 *  dialog). Templates cannot call `host.model()` directly - they never see `host`. */
	const model = computed(() => host.model());

	return {
		model,
		accelByAxis,
		setAxisAccel,
		axisAccelRows,
		accelChoices,
		positionModeItems,
		isCoreKinematics,
		canRefit,
		refit,
		searchLimitWarning,
		healthWarnings,
		orientationNotes,
		positionNotes,
		beltPeakRows,
		beltImbalanceNotes,
		savedResults,
		savedDialog,
		saveName,
		comparePicks,
		togglePick,
		saveResult,
		canSaveResult,
		deleteSaved,
		comparison,
		comparisonMismatch,
		exportImage,
		reload,
		aboutOpen,
		autoCheck,
		aboutDescription,
		onCheckUpdate,
		onToggleAutoCheck,
		settingsOpen,
		programDir,
		t,
		isConnected,
		running,
		result,
		error,
		applying,
		filePicker,
		helpDialog,
		helpSections,
		beltPhase,
		beltEstablishingTiming,
		accelItems,
		accelSetupHints,
		accelItemsForPicker,
		selectedAccelWiringMissing,
		selectedAccelToolInactive,
		selectedAccel,
		rateProbing,
		canCheckAccelRate,
		accelRateReadout,
		checkAccelRate,
		axisItems,
		motorItems,
		motorFreqHint,
		adv,
		goalTasks,
		diagTasks,
		taskItems,
		activeTask,
		taskAxisNote,
		selectTask,
		durationEstimate,
		canMeasure,
		cancelRequested,
		confirmGcodeOpen,
		skipGcodeConfirm,
		onMeasureClick,
		needsHoming,
		homing,
		canHome,
		homeAll,
		measure,
		verifyResult,
		appliedFit,
		multiVerifyResult,
		verify,
		verifyMulti,
		beltChart,
		beltVerdict,
		profileChart,
		profileVerdict,
		motorChart,
		motorVerdict,
		motorFindingRows,
		tunePhaseStepping,
		tuneSelected,
		tuneManual,
		tuneSurveyData,
		tuneSurveyRows,
		tuneSurveyStale,
		tuneSurveyChosen,
		tuneSurveyUnmeasured,
		canSurvey,
		runTuneSurvey,
		tuneLogCount,
		exportTuneDiagnostics,
		tuneHarmonicOptions,
		numTuneMoves,
		tuneExcess,
		tuneNeedsPhaseMode,
		tuneChipUnsupported,
		detectedChip,
		detectingChip,
		tuneStatus,
		tuneLockNotes,
		tuneCheckRows,
		tuneCheckVerdict,
		canVerifyMotorTune,
		verifyMotorTune,
		motorTuneRows,
		motorTuneVerdict,
		keepMotorTune,
		discardMotorTune,
		multiChart,
		multiVerifyChart,
		multiRows,
		combinedSummary,
		inspectAxis,
		backToOverlay,
		chartMode,
		showChannels,
		spectrogram,
		captureBrowser,
		selectedFiles,
		loadingCapture,
		remoteFiles,
		captureMeta,
		refreshRemoteCaptures,
		groupedCaptures,
		openCaptureBrowser,
		toggleFile,
		loadSelectedCaptures,
		loadLocalCsv,
		rec,
		overlay,
		overlayItems,
		displayName,
		verdict,
		downloadDiagnostics,
		applyOrientation,
		applyShaperFit,
		applyShaper,
		shaperScopeDialogOpen,
		pendingShaperFit,
		pendingAccelSave,
		pendingSaveKind,
		scopeDialogHasTool,
		scopeDialogToolLabel,
		configDialogOpen,
		configDialogBusy,
		configDialogError,
		configPlan,
		configNotes,
		configSaved,
		configNeedsRestart,
		configCode,
		configFileName,
		activeTool,
		activeToolLabel,
		saveOrientationToConfig,
		saveMotorTuneToConfig,
		saveShaperFit,
		saveShaper,
		cancelShaperScope,
		chooseShaperScope,
		confirmConfigSave,
		restartAfterSave,
		closeConfigDialog,
		migrationBannerVisible,
		dismissMigrationBanner,
		strayAccelLines,
		migrationDialogOpen,
		migrationDialogBusy,
		migrationDialogError,
		migrationPlan,
		migrationSaved,
		migrationFileNames,
		openMigrationDialog,
		confirmMigration,
		restartAfterMigration,
		closeMigrationDialog,
	};
}
