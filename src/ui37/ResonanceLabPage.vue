<!--
  Resonance Lab - the lab page.

  Layout: a task rail on the left lists the jobs (calibrate, belt tension, vibration-vs-speed,
  orientation + a diagnostics group); the panel on the right explains the selected task, shows only
  the controls that task actually uses, then gives the rest of the space to the chart and verdict.
  Each task owns its parameters and its "what will happen" blurb, so nothing on screen is inert.
-->
<template>
	<v-container fluid class="d-flex flex-column fill-height pa-0">
		<!-- Top strip: title + global actions -->
		<div class="d-flex flex-wrap align-center ga-2 px-3 py-2">
			<v-icon size="large" class="me-1">mdi-sine-wave</v-icon>
			<span class="text-subtitle-1 font-weight-medium">{{ $t("plugins.resonanceLab.title") }}</span>
			<v-spacer />
			<v-btn variant="text" @click="savedDialog = true" prepend-icon="mdi-bookmark-multiple-outline">{{ $t("plugins.resonanceLab.saved.open") }}</v-btn>
			<v-btn variant="text" prepend-icon="mdi-folder-open-outline" :disabled="running || !isConnected" @click="openCaptureBrowser">
				{{ $t("plugins.resonanceLab.controls.captures") }}
			</v-btn>
			<v-btn variant="text" prepend-icon="mdi-file-upload-outline" :disabled="running" @click="filePicker?.click()">
				{{ $t("plugins.resonanceLab.controls.loadCsv") }}
			</v-btn>
			<v-btn icon="mdi-cog-outline" variant="text" size="small" :title="$t('plugins.resonanceLab.settings.open')" @click="settingsOpen = true" />
			<v-btn icon="mdi-help-circle-outline" variant="text" size="small" :title="$t('plugins.resonanceLab.help.open')" @click="helpDialog = true" />
			<v-btn icon="mdi-bug-outline" variant="text" size="small" :title="$t('plugins.resonanceLab.controls.diagnostics')" @click="downloadDiagnostics" />
			<v-btn icon="mdi-information-outline" variant="text" size="small" :title="$t('plugins.resonanceLab.controls.about')" @click="aboutOpen = true" />
			<input ref="filePicker" type="file" accept=".csv" class="d-none" @change="loadLocalCsv">
		</div>

		<AboutDialog v-model="aboutOpen" plugin-id="ResonanceLab" title="Resonance Lab"
			:description="aboutDescription" :model="model"
			repo="https://github.com/jaysuk/resonance-lab"
			:update-available="updateState?.updateAvailable ?? false" :latest-version="updateState?.latestVersion"
			:checking="checking" :applying="updateApplying" :pending-reload="pendingReload" :auto-check="autoCheck"
			@check-update="onCheckUpdate" @apply-update="applyUpdateNow" @toggle-auto-check="onToggleAutoCheck" />

		<!-- Plugin settings -->
		<v-dialog v-model="settingsOpen" max-width="520">
			<v-card>
				<v-card-title class="d-flex align-center">
					<v-icon class="me-2">mdi-cog-outline</v-icon>{{ $t("plugins.resonanceLab.settings.title") }}
				</v-card-title>
				<v-card-text>
					<v-text-field v-model="programDir" density="compact" variant="outlined"
								  :label="$t('plugins.resonanceLab.settings.programDir')" :placeholder="DEFAULT_PROGRAM_DIR" hide-details="auto">
						<template #append-inner><HelpTip :text="$t('plugins.resonanceLab.settings.programDirHint')" /></template>
					</v-text-field>
					<div class="text-caption text-medium-emphasis mt-2">{{ $t("plugins.resonanceLab.settings.programDirNote") }}</div>
				</v-card-text>
				<v-card-actions>
					<v-btn variant="text" @click="programDir = DEFAULT_PROGRAM_DIR">{{ $t("plugins.resonanceLab.settings.reset") }}</v-btn>
					<v-spacer />
					<v-btn color="primary" variant="tonal" @click="settingsOpen = false">{{ $t("plugins.resonanceLab.settings.done") }}</v-btn>
				</v-card-actions>
			</v-card>
		</v-dialog>
		<v-dialog v-model="confirmGcodeOpen" max-width="520">
			<v-card>
				<v-card-title class="d-flex align-center">
					<v-icon class="me-2" color="warning">mdi-alert-outline</v-icon>{{ $t("plugins.resonanceLab.confirmGcode.title") }}
				</v-card-title>
				<v-card-text>
					<div class="mb-2">{{ $t("plugins.resonanceLab.confirmGcode.body") }}</div>
					<pre class="rlab-gcode-preview">{{ adv.customMoves }}</pre>
					<v-checkbox v-model="skipGcodeConfirm" density="compact" hide-details :label="$t('plugins.resonanceLab.confirmGcode.dontAskAgain')" />
				</v-card-text>
				<v-card-actions>
					<v-btn variant="text" @click="confirmGcodeOpen = false">{{ $t("plugins.resonanceLab.confirmGcode.cancel") }}</v-btn>
					<v-spacer />
					<v-btn color="primary" variant="tonal" @click="confirmGcodeOpen = false; measure();">{{ $t("plugins.resonanceLab.confirmGcode.confirm") }}</v-btn>
				</v-card-actions>
			</v-card>
		</v-dialog>

		<!-- Save scope: which tool(s) should this apply to? Shared by two directives with materially
			 different consequences (R9): M593 is machine-wide with a coexisting default+override, so
			 "this tool only" just re-asserts it from that tool's tpost<N>.g on every pickup. M955 supports
			 only ONE active accelerometer machine-wide, so "all tools" here means "boot-time default,
			 and the only thing keeping any other accelerometer active" - never reuse M593's copy for it. -->
		<v-dialog v-model="shaperScopeDialogOpen" max-width="480">
			<v-card v-if="pendingShaperFit || pendingAccelSave">
				<v-card-title class="d-flex align-center">
					<v-icon class="me-2">mdi-content-save-outline</v-icon>
					<template v-if="pendingSaveKind === 'M955'">{{ $t("plugins.resonanceLab.config.accelScopeTitle") }}</template>
					<template v-else-if="pendingShaperFit">{{ $t("plugins.resonanceLab.config.scopeTitle", { shaper: displayName(pendingShaperFit.name), freq: pendingShaperFit.freq.toFixed(1) }) }}</template>
				</v-card-title>
				<v-card-text>
					<div class="text-body-2 text-medium-emphasis mb-3">
						{{ pendingSaveKind === "M955" ? $t("plugins.resonanceLab.config.accelScopeBody") : $t("plugins.resonanceLab.config.scopeBody") }}
					</div>
					<div class="mb-3">
						<v-btn block color="primary" variant="outlined" @click="chooseShaperScope('all')">
							{{ $t("plugins.resonanceLab.config.scopeAll") }}
						</v-btn>
						<div class="text-caption text-medium-emphasis mt-1">
							{{ pendingSaveKind === "M955" ? $t("plugins.resonanceLab.config.accelScopeAllHint") : $t("plugins.resonanceLab.config.scopeAllHint") }}
						</div>
					</div>
					<div v-if="scopeDialogHasTool">
						<v-btn block color="primary" variant="outlined" @click="chooseShaperScope('tool')">
							{{ $t("plugins.resonanceLab.config.scopeTool", { tool: scopeDialogToolLabel }) }}
						</v-btn>
						<div class="text-caption text-medium-emphasis mt-1">
							{{ pendingSaveKind === "M955"
								? $t("plugins.resonanceLab.config.accelScopeToolHint", { tool: scopeDialogToolLabel })
								: $t("plugins.resonanceLab.config.scopeToolHint", { tool: scopeDialogToolLabel }) }}
						</div>
					</div>
				</v-card-text>
				<v-card-actions>
					<v-spacer />
					<v-btn variant="text" @click="cancelShaperScope">{{ $t("plugins.resonanceLab.config.cancel") }}</v-btn>
				</v-card-actions>
			</v-card>
		</v-dialog>

		<!-- config.g / tpost<N>.g diff preview, confirm, then (for config.g) offer to restart. -->
		<v-dialog v-model="configDialogOpen" max-width="640" scrollable persistent>
			<v-card v-if="configPlan">
				<v-card-title class="d-flex align-center">
					<v-icon class="me-2">mdi-file-document-edit-outline</v-icon>
					<span class="flex-grow-1">{{ configPlan.path }}</span>
				</v-card-title>
				<v-card-text style="max-height: 55vh">
					<template v-if="!configSaved">
						<v-alert v-if="configPlan.blocked" type="error" variant="tonal" density="compact" class="mb-3">
							{{ configPlan.blocked }}
						</v-alert>
						<template v-else>
							<v-alert v-if="configPlan.appended" type="info" variant="tonal" density="compact" class="mb-2">
								{{ $t("plugins.resonanceLab.config.appendedNote", { code: configCode, file: configFileName }) }}
							</v-alert>
							<v-alert v-if="configPlan.disabledDuplicateFound" type="warning" variant="tonal" density="compact" class="mb-2">
								{{ $t("plugins.resonanceLab.config.disabledDuplicateNote", { code: configCode, file: configFileName }) }}
							</v-alert>
							<v-alert v-for="(note, i) in configNotes" :key="i" type="warning" variant="tonal" density="compact" class="mb-2">
								{{ $t("plugins.resonanceLab.config.crossFileNote", { note }) }}
							</v-alert>
							<div class="rlab-gcode-preview rlab-config-diff">
								<div v-for="(d, i) in configPlan.diff" :key="i"
									 :style="{
										 color: d.type === 'added' ? '#4caf50' : d.type === 'removed' ? '#f44336' : 'inherit',
										 textDecoration: d.type === 'removed' ? 'line-through' : 'none',
										 opacity: d.type === 'same' ? 0.55 : 1,
									 }">{{ (d.type === "added" ? "+ " : d.type === "removed" ? "- " : "  ") + d.text }}</div>
							</div>
							<div class="text-caption text-medium-emphasis mt-2">{{ $t("plugins.resonanceLab.config.backupNote") }}</div>
						</template>
						<v-alert v-if="configDialogError" type="error" variant="tonal" density="compact" class="mt-3">{{ configDialogError }}</v-alert>
					</template>
					<template v-else>
						<v-alert type="success" variant="tonal" density="compact" class="mb-3">{{ $t("plugins.resonanceLab.config.saved") }}</v-alert>
						<template v-if="configNeedsRestart">
							<div class="text-subtitle-2 mb-1">{{ $t("plugins.resonanceLab.config.restartTitle") }}</div>
							<div class="text-body-2 text-medium-emphasis mb-3">{{ $t("plugins.resonanceLab.config.restartHint") }}</div>
						</template>
					</template>
				</v-card-text>
				<v-card-actions>
					<template v-if="!configSaved">
						<v-btn variant="text" @click="closeConfigDialog">{{ $t("plugins.resonanceLab.config.cancel") }}</v-btn>
						<v-spacer />
						<v-btn v-if="!configPlan.blocked" color="primary" variant="tonal" :loading="configDialogBusy" @click="confirmConfigSave">
							{{ $t("plugins.resonanceLab.config.save") }}
						</v-btn>
					</template>
					<template v-else-if="configNeedsRestart">
						<v-btn variant="text" @click="closeConfigDialog">{{ $t("plugins.resonanceLab.config.skipRestart") }}</v-btn>
						<v-spacer />
						<v-btn variant="tonal" @click="restartAfterSave('runConfig')">{{ $t("plugins.resonanceLab.config.runConfigNow") }}</v-btn>
						<v-btn color="primary" variant="tonal" @click="restartAfterSave('reset')">{{ $t("plugins.resonanceLab.config.restartNow") }}</v-btn>
					</template>
					<template v-else>
						<v-spacer />
						<v-btn color="primary" variant="tonal" @click="closeConfigDialog">{{ $t("plugins.resonanceLab.config.close") }}</v-btn>
					</template>
				</v-card-actions>
			</v-card>
		</v-dialog>
		<!-- Consolidate stray tpost<N>.g M955 lines into config.g (multi-accelerometer firmware, R -
			 see CLAUDE.md's single-accelerometer-activation notes): every pre-existing "this tool only"
			 accelerometer save wrote a full M955 line with P0 into that tool's own tpost<N>.g, which under
			 the new multi-slot scheme silently reassigns slot 0 away from whatever config.g just set. -->
		<v-alert v-if="migrationBannerVisible" type="warning" variant="tonal" density="compact" class="mx-3 mb-2">
			<div class="d-flex align-center ga-2 flex-wrap">
				<span class="flex-grow-1">{{ $t("plugins.resonanceLab.migration.banner", { count: strayAccelLines.length }) }}</span>
				<v-btn variant="tonal" size="small" @click="openMigrationDialog">{{ $t("plugins.resonanceLab.migration.review") }}</v-btn>
				<v-btn variant="text" size="small" @click="dismissMigrationBanner">{{ $t("plugins.resonanceLab.migration.dismiss") }}</v-btn>
			</div>
		</v-alert>

		<!-- Consolidation preview: strike every stray line out of its tpost<N>.g, add each board to
			 config.g with its own slot - one diff block per affected file, same styling as the single-file
			 config.g/tpost<N>.g dialog above. -->
		<v-dialog v-model="migrationDialogOpen" max-width="640" scrollable persistent>
			<v-card v-if="migrationPlan">
				<v-card-title class="d-flex align-center">
					<v-icon class="me-2">mdi-file-document-edit-outline</v-icon>
					<span class="flex-grow-1">{{ $t("plugins.resonanceLab.migration.title") }}</span>
				</v-card-title>
				<v-card-text style="max-height: 55vh">
					<template v-if="!migrationSaved">
						<div class="text-body-2 text-medium-emphasis mb-3">
							{{ $t("plugins.resonanceLab.migration.body", { from: migrationFileNames.from.join(", "), to: migrationFileNames.to }) }}
						</div>
						<template v-for="(plan, i) in migrationPlan.removals" :key="'rm' + i">
							<div class="text-caption text-medium-emphasis mb-1">{{ plan.path }}</div>
							<div class="rlab-gcode-preview rlab-config-diff mb-3">
								<div v-for="(d, j) in plan.diff" :key="j"
									 :style="{
										 color: d.type === 'added' ? '#4caf50' : d.type === 'removed' ? '#f44336' : 'inherit',
										 textDecoration: d.type === 'removed' ? 'line-through' : 'none',
										 opacity: d.type === 'same' ? 0.55 : 1,
									 }">{{ (d.type === "added" ? "+ " : d.type === "removed" ? "- " : "  ") + d.text }}</div>
							</div>
						</template>
						<template v-for="(plan, i) in migrationPlan.additions" :key="'add' + i">
							<div class="text-caption text-medium-emphasis mb-1">{{ plan.path }}</div>
							<div class="rlab-gcode-preview rlab-config-diff mb-3">
								<div v-for="(d, j) in plan.diff" :key="j"
									 :style="{
										 color: d.type === 'added' ? '#4caf50' : d.type === 'removed' ? '#f44336' : 'inherit',
										 textDecoration: d.type === 'removed' ? 'line-through' : 'none',
										 opacity: d.type === 'same' ? 0.55 : 1,
									 }">{{ (d.type === "added" ? "+ " : d.type === "removed" ? "- " : "  ") + d.text }}</div>
							</div>
						</template>
						<div class="text-caption text-medium-emphasis mt-1">{{ $t("plugins.resonanceLab.config.backupNote") }}</div>
						<v-alert v-if="migrationDialogError" type="error" variant="tonal" density="compact" class="mt-3">{{ migrationDialogError }}</v-alert>
					</template>
					<template v-else>
						<v-alert type="success" variant="tonal" density="compact" class="mb-3">{{ $t("plugins.resonanceLab.migration.applied") }}</v-alert>
						<div class="text-subtitle-2 mb-1">{{ $t("plugins.resonanceLab.config.restartTitle") }}</div>
						<div class="text-body-2 text-medium-emphasis mb-3">{{ $t("plugins.resonanceLab.config.restartHint") }}</div>
					</template>
				</v-card-text>
				<v-card-actions>
					<template v-if="!migrationSaved">
						<v-btn variant="text" @click="closeMigrationDialog">{{ $t("plugins.resonanceLab.config.cancel") }}</v-btn>
						<v-spacer />
						<v-btn color="primary" variant="tonal" :loading="migrationDialogBusy" @click="confirmMigration">
							{{ $t("plugins.resonanceLab.migration.confirm") }}
						</v-btn>
					</template>
					<template v-else>
						<v-btn variant="text" @click="closeMigrationDialog">{{ $t("plugins.resonanceLab.config.skipRestart") }}</v-btn>
						<v-spacer />
						<v-btn variant="tonal" @click="restartAfterMigration('runConfig')">{{ $t("plugins.resonanceLab.config.runConfigNow") }}</v-btn>
						<v-btn color="primary" variant="tonal" @click="restartAfterMigration('reset')">{{ $t("plugins.resonanceLab.config.restartNow") }}</v-btn>
					</template>
				</v-card-actions>
			</v-card>
		</v-dialog>

		<v-divider />

		<div class="d-flex flex-grow-1" style="min-height: 0">
			<!-- Task rail: pick the job by what you want to achieve -->
			<v-list nav density="compact" class="d-none d-md-block flex-shrink-0 py-2 rlab-task-rail" style="width: 232px">
				<v-list-subheader>{{ $t("plugins.resonanceLab.rail.goals") }}</v-list-subheader>
				<v-list-item v-for="td in goalTasks" :key="td.id" :active="method === td.id" :disabled="running"
							 :prepend-icon="td.icon" :title="$t(`plugins.resonanceLab.tasks.${td.id}.title`)" @click="selectTask(td.id)" />
				<v-list-subheader>{{ $t("plugins.resonanceLab.rail.diagnostics") }}</v-list-subheader>
				<v-list-item v-for="td in diagTasks" :key="td.id" :active="method === td.id" :disabled="running"
							 :prepend-icon="td.icon" :title="$t(`plugins.resonanceLab.tasks.${td.id}.title`)" @click="selectTask(td.id)" />
			</v-list>
			<v-divider vertical class="d-none d-md-block" />

			<!-- Task panel -->
			<div class="flex-grow-1 d-flex flex-column pa-3 rlab-task-panel" style="min-width: 0; min-height: 0; overflow-y: auto">
				<!-- Narrow screens: the task rail would leave no room for the task itself -->
				<v-select class="d-md-none flex-grow-0 mb-3" :model-value="method" :items="taskItems" item-title="title" item-value="value"
						  density="compact" variant="outlined" hide-details :disabled="running" @update:model-value="selectTask" />

				<!-- What this task does -->
				<div class="d-flex align-center ga-2">
					<v-icon size="large">{{ activeTask.icon }}</v-icon>
					<div class="text-h6">{{ $t(`plugins.resonanceLab.tasks.${method}.title`) }}</div>
				</div>
				<div class="text-body-2 text-medium-emphasis mt-1 mb-3" style="max-width: 80ch">
					{{ $t(`plugins.resonanceLab.tasks.${method}.blurb`) }}
				</div>

				<!-- Self-update offer -->
				<v-alert v-if="pendingReload" type="success" variant="tonal" density="compact" class="mb-3">
					{{ $t("plugins.resonanceLab.update.installed") }}
					<template #append><v-btn size="small" color="success" prepend-icon="mdi-restart" @click="reload">{{ $t("plugins.resonanceLab.update.reload") }}</v-btn></template>
				</v-alert>
				<v-alert v-else-if="updateState?.scenario === 'pluginUpdate'" type="info" variant="tonal" density="compact" class="mb-3">
					{{ $t("plugins.resonanceLab.update.available", { version: updateState.latestVersion }) }}
					<template #append><v-btn size="small" color="primary" :loading="updateApplying" prepend-icon="mdi-download" @click="applyUpdateNow">{{ $t("plugins.resonanceLab.update.apply") }}</v-btn></template>
				</v-alert>

				<!-- Readiness -->
				<v-alert v-if="!isConnected" type="info" variant="tonal" density="compact" class="mb-3">
					{{ $t("plugins.resonanceLab.notConnected") }}
				</v-alert>
				<v-alert v-else-if="accelItems.length === 0" type="warning" variant="tonal" density="compact" class="mb-3">
					{{ $t("plugins.resonanceLab.accelMissing") }}
					<div v-for="hint in accelSetupHints" :key="hint.canAddress" class="mt-1">
						{{ $t("plugins.resonanceLab.accelSetupHint", { board: hint.board, address: hint.canAddress }) }}
						<code class="ml-1">{{ hint.line }}</code>
					</div>
				</v-alert>
				<v-alert v-else-if="error" type="error" variant="tonal" density="compact" class="mb-3" closable @click:close="error = ''">
					{{ error }}
				</v-alert>

				<!-- Parameters: only the controls this task actually uses -->
				<v-sheet v-if="isConnected && accelItems.length > 0" border rounded class="pa-3 mb-3">
					<div class="d-flex flex-wrap align-center ga-3">
						<v-select v-if="accelItems.length > 1" v-model="selectedAccel" :items="accelItemsForPicker" item-title="label"
								  item-disabled="wiringMissing" return-object density="compact" variant="outlined" hide-details style="min-width: 220px"
								  :label="$t('plugins.resonanceLab.controls.accelerometer')" :disabled="running">
							<template #item="{ item, props: itemProps }">
								<v-list-item v-bind="itemProps">
									<template v-if="item.wiringMissing" #append>
										<HelpTip :text="$t('plugins.resonanceLab.accel.wiringMissing')" />
									</template>
								</v-list-item>
							</template>
						</v-select>
						<div v-else-if="selectedAccel" class="text-body-2 d-flex align-center ga-1">
							<span class="text-medium-emphasis">{{ $t("plugins.resonanceLab.controls.accelerometer") }}:</span> {{ selectedAccel.label }}
							<HelpTip v-if="selectedAccelWiringMissing" :text="$t('plugins.resonanceLab.accel.wiringMissing')" />
						</div>
						<div class="d-flex align-center ga-1">
							<v-btn size="small" variant="text" prepend-icon="mdi-sine-wave" :loading="rateProbing" :disabled="!canCheckAccelRate" @click="checkAccelRate">
								{{ $t("plugins.resonanceLab.accel.checkRate") }}
							</v-btn>
							<span v-if="accelRateReadout" class="text-body-2">{{ $t("plugins.resonanceLab.accel.rateResult", { rate: accelRateReadout.measured }) }}</span>
							<HelpTip :text="$t('plugins.resonanceLab.accel.rateHelp')" />
						</div>
						<v-select v-if="method === 'sweep'" v-model="selectedAxes" :items="axisItems" multiple chips closable-chips
								  density="compact" variant="outlined" hide-details style="min-width: 170px"
								  :label="$t('plugins.resonanceLab.controls.axes')" :disabled="running" />
						<v-select v-else-if="method === 'motor' || method === 'motortune'" v-model="selectedMotor" :items="motorItems" density="compact" variant="outlined"
								  hide-details style="min-width: 140px" :label="$t('plugins.resonanceLab.controls.motor')" :disabled="running" />
						<v-select v-else-if="activeTask.usesAxis" v-model="selectedAxis" :items="axisItems" density="compact" variant="outlined"
								  hide-details style="max-width: 110px" :label="$t('plugins.resonanceLab.controls.axis')" :disabled="running" />
						<v-chip v-else size="small" variant="tonal" prepend-icon="mdi-axis-arrow">{{ taskAxisNote }}</v-chip>
						<v-text-field v-if="method !== 'axescheck'" v-model.number="adv.zHeight" type="number" density="compact" variant="outlined" clearable
									  hide-details :label="$t('plugins.resonanceLab.controls.zHeight')" placeholder="current" style="max-width: 140px" :disabled="running">
							<template #append-inner><HelpTip text="Move to this Z height (mm) before measuring. Leave blank to measure at the machine's current Z position." /></template>
						</v-text-field>
						<v-text-field v-if="activeTask.params.includes('startFreq')" v-model.number="adv.startFreq" type="number" density="compact" variant="outlined" hide-details label="Start (Hz)" style="max-width: 132px" :disabled="running"><template #append-inner><HelpTip text="Lowest frequency of the sweep, in Hz. Start a little below where you expect resonances (often 5–15 Hz)." /></template></v-text-field>
						<v-text-field v-if="activeTask.params.includes('endFreq')" v-model.number="adv.endFreq" type="number" density="compact" variant="outlined" hide-details label="End (Hz)" style="max-width: 132px" :disabled="running"><template #append-inner><HelpTip text="Highest frequency of the sweep, in Hz. Cover the range your input shaper acts on (commonly up to ~100–150 Hz)." /></template></v-text-field>
						<v-text-field v-if="activeTask.params.includes('hzPerSec')" v-model.number="adv.hzPerSec" type="number" density="compact" variant="outlined" hide-details label="Sweep (Hz/s)" style="max-width: 142px" :disabled="running"><template #append-inner><HelpTip text="How fast the sweep ramps through the frequency range, in Hz per second. Slower sweeps give cleaner data but take longer." /></template></v-text-field>
						<v-text-field v-if="activeTask.params.includes('beltStart')" v-model.number="adv.beltStart" type="number" density="compact" variant="outlined" hide-details label="Start (Hz)" style="max-width: 132px" :disabled="running"><template #append-inner><HelpTip text="Lowest frequency for the belt-tension test, in Hz." /></template></v-text-field>
						<v-text-field v-if="activeTask.params.includes('beltEnd')" v-model.number="adv.beltEnd" type="number" density="compact" variant="outlined" hide-details label="End (Hz)" style="max-width: 132px" :disabled="running"><template #append-inner><HelpTip text="Highest frequency for the belt-tension test, in Hz." /></template></v-text-field>
						<v-text-field v-if="activeTask.params.includes('beltHz')" v-model.number="adv.beltHz" type="number" density="compact" variant="outlined" hide-details label="Sweep (Hz/s)" style="max-width: 142px" :disabled="running"><template #append-inner><HelpTip text="Sweep rate for the belt-tension test, in Hz per second." /></template></v-text-field>
						<v-text-field v-if="activeTask.params.includes('exciteFreq')" v-model.number="adv.exciteFreq" type="number" density="compact" variant="outlined" hide-details label="Frequency (Hz)" style="max-width: 152px" :disabled="running"><template #append-inner><HelpTip text="Single frequency to excite the axis at, in Hz — used to dwell on a suspected resonance." /></template></v-text-field>
						<v-text-field v-if="activeTask.params.includes('exciteSeconds')" v-model.number="adv.exciteSeconds" type="number" density="compact" variant="outlined" hide-details label="Duration (s)" style="max-width: 132px" :disabled="running"><template #append-inner><HelpTip text="How long to excite at the chosen frequency, in seconds." /></template></v-text-field>
						<v-text-field v-if="activeTask.params.includes('speedMin')" v-model.number="adv.speedMin" type="number" density="compact" variant="outlined" hide-details label="Min (mm/s)" style="max-width: 132px" :disabled="running"><template #append-inner><HelpTip text="Lowest test speed, in mm/s." /></template></v-text-field>
						<v-text-field v-if="activeTask.params.includes('speedMax')" v-model.number="adv.speedMax" type="number" density="compact" variant="outlined" hide-details label="Max (mm/s)" style="max-width: 132px" :disabled="running"><template #append-inner><HelpTip text="Highest test speed, in mm/s." /></template></v-text-field>
						<v-text-field v-if="activeTask.params.includes('speedStep')" v-model.number="adv.speedStep" type="number" density="compact" variant="outlined" hide-details label="Step (mm/s)" style="max-width: 132px" :disabled="running"><template #append-inner><HelpTip text="Speed increment between test runs, in mm/s." /></template></v-text-field>
						<v-text-field v-if="activeTask.params.includes('motorSpeedMin')" v-model.number="adv.motorSpeedMin" type="number" density="compact" variant="outlined" hide-details label="Min (mm/s)" style="max-width: 132px" :disabled="running"><template #append-inner><HelpTip text="Lowest motor test speed, in mm/s." /></template></v-text-field>
						<v-text-field v-if="activeTask.params.includes('motorSpeedMax')" v-model.number="adv.motorSpeedMax" type="number" density="compact" variant="outlined" hide-details label="Max (mm/s)" style="max-width: 132px" :disabled="running"><template #append-inner><HelpTip text="Highest motor test speed, in mm/s — clamped so the full-step frequency stays below the accelerometer's Nyquist frequency." /></template></v-text-field>
						<v-text-field v-if="activeTask.params.includes('motorSpeedStep')" v-model.number="adv.motorSpeedStep" type="number" density="compact" variant="outlined" hide-details label="Step (mm/s)" style="max-width: 132px" :disabled="running"><template #append-inner><HelpTip text="Speed increment between motor test runs, in mm/s." /></template></v-text-field>
						<v-text-field v-if="activeTask.params.includes('motorLength')" v-model.number="adv.motorLength" type="number" density="compact" variant="outlined" hide-details label="Length (mm)" style="max-width: 132px" :disabled="running"><template #append-inner><HelpTip text="Length of the motor-isolating move, in mm. Longer moves reach constant speed at higher test speeds." /></template></v-text-field>
						<v-text-field v-if="activeTask.params.includes('tuneSpeed')" v-model.number="adv.tuneSpeed" type="number" density="compact" variant="outlined" hide-details label="Speed (mm/s)" style="max-width: 132px" :disabled="running"><template #append-inner><HelpTip text="Constant test speed, in mm/s, used for every probe move during the search." /></template></v-text-field>
						<v-text-field v-if="activeTask.params.includes('tuneLength')" v-model.number="adv.tuneLength" type="number" density="compact" variant="outlined" hide-details label="Length (mm)" style="max-width: 132px" :disabled="running"><template #append-inner><HelpTip text="Length of the motor-isolating move, in mm." /></template></v-text-field>
						<v-spacer />
						<v-btn v-if="needsHoming" class="mr-2" variant="outlined" prepend-icon="mdi-home" :loading="homing" :disabled="!canHome" @click="homeAll">
							{{ $t("plugins.resonanceLab.controls.homeAll") }}
						</v-btn>
						<v-btn color="primary" prepend-icon="mdi-play" :loading="running" :disabled="!canMeasure" @click="onMeasureClick">
							{{ $t("plugins.resonanceLab.controls.measure") }}
						</v-btn>
					</div>
					<v-textarea v-if="activeTask.params.includes('customMoves')" v-model="adv.customMoves" class="mt-3" density="compact" variant="outlined"
								rows="4" hide-details :label="$t('plugins.resonanceLab.controls.customMoves')" :disabled="running" />
					<div v-if="method === 'sweep'" class="d-flex flex-wrap align-center ga-3 mt-3">
						<v-select v-model="adv.positionMode" :items="positionModeItems" item-title="title" item-value="value" density="compact" variant="outlined" hide-details
								  style="max-width: 220px" :label="$t('plugins.resonanceLab.controls.positions')" :disabled="running" />
						<v-select v-for="row in axisAccelRows" :key="row.axis" :model-value="row.value" :items="accelChoices" item-title="title" item-value="value" density="compact" variant="outlined" hide-details
								  style="max-width: 260px" :label="$t('plugins.resonanceLab.controls.axisAccelerometer', { axis: row.axis })" :disabled="running"
								  @update:model-value="setAxisAccel(row.axis, $event)" />
					</div>
					<v-textarea v-if="method === 'sweep' && adv.positionMode === 'custom'" v-model="adv.customPositions" class="mt-3" density="compact" variant="outlined"
								rows="3" hide-details :label="$t('plugins.resonanceLab.controls.customPositions')" :disabled="running" />
					<v-checkbox v-if="method === 'profile' && isCoreKinematics" v-model="adv.profileMotors" density="compact" hide-details
								:label="$t('plugins.resonanceLab.controls.profileMotors')" :disabled="running" />
					<div class="text-caption text-medium-emphasis mt-2">
						{{ $t(`plugins.resonanceLab.tasks.${method}.run`) }} · {{ $t("plugins.resonanceLab.durationLabel", { dur: durationEstimate }) }}
						<template v-if="method === 'motor' && motorFreqHint"> · {{ motorFreqHint }} full-step</template>
					</div>
					<div v-if="method === 'motortune'" class="text-caption mt-1">
						<span v-if="detectingChip" class="text-medium-emphasis">{{ $t("plugins.resonanceLab.motorTune.chipDetecting") }}</span>
						<span v-else-if="detectedChip && tuneChipUnsupported" class="text-error">
							{{ $t("plugins.resonanceLab.motorTune.chipUnsupported", { chip: detectedChip.chip }) }}
						</span>
						<span v-else-if="detectedChip">{{ $t("plugins.resonanceLab.motorTune.chipDetected", { chip: detectedChip.chip, drv: selectedMotor }) }}</span>
						<span v-else class="text-medium-emphasis">{{ $t("plugins.resonanceLab.motorTune.chipUnknown") }}</span>
						<span v-if="!tunePhaseStepping && detectedChip && !tuneChipUnsupported" class="text-medium-emphasis"> · {{ $t("plugins.resonanceLab.motorTune.stepDirHint") }}</span>
					</div>
					<div v-if="method === 'motortune' && tunePhaseStepping" class="mt-2">
						<div class="d-flex align-center flex-wrap ga-2">
							<v-btn size="small" color="primary" variant="tonal" prepend-icon="mdi-chart-bar" :disabled="!canSurvey" @click="runTuneSurvey">
								{{ $t("plugins.resonanceLab.motorTune.surveyButton") }}
							</v-btn>
							<HelpTip :text="$t('plugins.resonanceLab.motorTune.surveyHint')" />
							<v-btn size="small" variant="text" prepend-icon="mdi-download" :disabled="tuneLogCount === 0 || running" @click="exportTuneDiagnostics">
								{{ $t("plugins.resonanceLab.motorTune.diagnostics.button", { n: tuneLogCount }) }}
							</v-btn>
							<HelpTip :text="$t('plugins.resonanceLab.motorTune.diagnostics.hint')" />
							<v-spacer />
							<v-checkbox v-model="tuneManual" density="compact" hide-details :disabled="running" :label="$t('plugins.resonanceLab.motorTune.manualLabel')" />
							<HelpTip :text="$t('plugins.resonanceLab.motorTune.manualHint')" />
						</div>
						<v-alert v-if="tuneManual" type="warning" variant="tonal" density="compact" class="mt-2">{{ $t("plugins.resonanceLab.motorTune.manualNote") }}</v-alert>
						<v-alert v-else-if="tuneSurveyStale" type="warning" variant="tonal" density="compact" class="mt-2">{{ $t("plugins.resonanceLab.motorTune.surveyStale") }}</v-alert>
						<v-alert v-else-if="tuneSurveyRows.length === 0" type="info" variant="tonal" density="compact" class="mt-2">{{ $t("plugins.resonanceLab.motorTune.surveyFirst") }}</v-alert>
						<v-alert v-else type="success" variant="tonal" density="compact" class="mt-2">
							{{ tuneSurveyChosen.length === 0
								? $t("plugins.resonanceLab.motorTune.surveyNone")
								: $t(tuneSurveyChosen.length < 4 ? "plugins.resonanceLab.motorTune.surveyFew" : "plugins.resonanceLab.motorTune.surveyDone",
									{ n: tuneSurveyChosen.length, list: tuneSurveyChosen.map((h) => `S${h}`).join(", ") }) }}
						</v-alert>
						<v-alert v-if="tuneSurveyUnmeasured && !tuneManual" type="info" variant="tonal" density="compact" class="mt-2">
							{{ $t("plugins.resonanceLab.motorTune.surveyUnmeasured", { n: tuneSurveyUnmeasured.count, speed: tuneSurveyUnmeasured.speed }) }}
						</v-alert>
						<v-alert v-if="tuneSurveyData && tuneSurveyData.overflows > 0 && !tuneSurveyStale" type="warning" variant="tonal" density="compact" class="mt-2">
							{{ $t("plugins.resonanceLab.overflows", { count: tuneSurveyData.overflows }) }}
						</v-alert>
						<div class="d-flex align-center flex-wrap ga-2 mt-2">
							<span class="text-caption text-medium-emphasis">{{ $t("plugins.resonanceLab.motorTune.harmonicsLabel") }}</span>
							<HelpTip :text="$t('plugins.resonanceLab.motorTune.harmonicsHint')" />
							<v-chip-group v-model="tuneSelected" multiple column>
								<span v-for="o in tuneHarmonicOptions" :key="o.harmonic" :title="o.reason">
									<v-chip :value="o.harmonic" size="small" filter variant="outlined" :disabled="running || o.disabled">{{ o.title }}</v-chip>
								</span>
							</v-chip-group>
						</div>
						<div class="text-caption" :class="tuneExcess > 0 ? 'text-error' : 'text-medium-emphasis'">
							{{ tuneExcess > 0
								? $t("plugins.resonanceLab.motorTune.tooMany", { max: 4, n: tuneExcess })
								: $t("plugins.resonanceLab.motorTune.slots", { n: tuneSelected.filter((h) => tuneHarmonicOptions[h - 1] && !tuneHarmonicOptions[h - 1].disabled).length, max: 4 }) }}
							· {{ $t("plugins.resonanceLab.motorTune.moveCount", { n: numTuneMoves }) }}
						</div>
						<div v-if="tuneNeedsPhaseMode" class="text-caption text-medium-emphasis">{{ $t("plugins.resonanceLab.motorTune.phaseModeNote") }}</div>
						<details v-if="tuneSurveyRows.length > 0" class="mt-2">
							<summary class="text-caption text-medium-emphasis" style="cursor: pointer">{{ $t("plugins.resonanceLab.motorTune.surveyTable.title") }}</summary>
							<v-table density="compact">
								<thead>
									<tr>
										<th>{{ $t("plugins.resonanceLab.motorTune.surveyTable.harmonic") }}</th>
										<th>{{ $t("plugins.resonanceLab.motorTune.surveyTable.frequency") }}</th>
										<th>{{ $t("plugins.resonanceLab.motorTune.surveyTable.amplitude") }}</th>
										<th>{{ $t("plugins.resonanceLab.motorTune.surveyTable.snr") }}</th>
										<th>{{ $t("plugins.resonanceLab.motorTune.surveyTable.scatter") }}</th>
										<th>{{ $t("plugins.resonanceLab.motorTune.surveyTable.result") }}</th>
									</tr>
								</thead>
								<tbody>
									<tr v-for="row in tuneSurveyRows" :key="row.harmonic">
										<td>S{{ row.harmonic }} · {{ row.order }}×</td>
										<template v-if="row.measurable">
											<td>{{ row.frequency.toFixed(0) }}</td>
											<td>{{ row.amplitude.toFixed(4) }}</td>
											<td>{{ row.snr === null ? "?" : Number.isFinite(row.snr) ? row.snr.toFixed(1) : "∞" }}</td>
											<td>{{ row.stdev === null || row.amplitude <= 0 ? "—" : `±${Math.round((row.stdev / row.amplitude) * 100)}%` }}</td>
										</template>
										<template v-else><td>—</td><td>—</td><td>—</td><td>—</td></template>
										<td>{{ $t(`plugins.resonanceLab.motorTune.surveyTable.${!row.measurable ? "nyquist" : tuneSurveyChosen.includes(row.harmonic) ? "chosen" : row.quiet ? "quiet" : !row.stable ? "unstable" : "slotsFull"}`) }}</td>
									</tr>
								</tbody>
							</v-table>
						</details>
					</div>
					<v-alert v-if="selectedAccelToolInactive" type="warning" variant="tonal" density="compact" class="mt-2">
						{{ $t("plugins.resonanceLab.accel.toolNotActive", { tool: selectedAccelToolInactive }) }}
					</v-alert>
				</v-sheet>

				<!-- Progress -->
				<v-alert v-if="running" type="info" variant="tonal" density="compact" class="mb-3">
					<div class="d-flex align-center ga-2">
						<v-progress-circular indeterminate size="16" width="2" />
						<span class="flex-grow-1">
							{{ $t("plugins.resonanceLab.runningTask", { task: $t(`plugins.resonanceLab.tasks.${method}.title`) }) }}
							<template v-if="method === 'belts' && beltPhase"> — {{ $t(`plugins.resonanceLab.belts.phase${beltPhase}`) }}</template>
							<template v-if="method === 'belts' && beltEstablishingTiming"> ({{ $t('plugins.resonanceLab.belts.phaseTiming') }})</template>
							<template v-if="method === 'motortune' && tuneStatus"> — {{ tuneStatus }}</template>
						</span>
						<v-btn size="small" variant="text" :disabled="cancelRequested"
							   :prepend-icon="cancelRequested ? undefined : 'mdi-stop-circle-outline'"
							   @click="cancelRequested = true">
							{{ cancelRequested ? $t("plugins.resonanceLab.cancel.cancelling") : $t("plugins.resonanceLab.cancel.button") }}
						</v-btn>
					</div>
					<div v-if="cancelRequested" class="text-caption text-medium-emphasis mt-1">
						{{ $t("plugins.resonanceLab.cancel.notice") }}
					</div>
				</v-alert>
				<template v-if="method === 'motortune' && !running">
					<v-alert v-for="(note, i) in tuneLockNotes" :key="`lock${i}`" type="warning" variant="tonal" density="compact" class="mb-3">{{ note }}</v-alert>
				</template>
				<template v-if="!loadingCapture && !running">
					<v-alert v-for="(note, i) in healthWarnings" :key="`health${i}`" type="warning" variant="tonal" density="compact" class="mb-2">{{ note }}</v-alert>
					<v-alert v-if="searchLimitWarning" type="warning" variant="tonal" density="compact" class="mb-2">{{ searchLimitWarning }}</v-alert>
					<v-alert v-for="(note, i) in positionNotes" :key="`pos${i}`" type="info" variant="tonal" density="compact" class="mb-2">{{ note }}</v-alert>
					<div v-if="canRefit || canSaveResult" class="d-flex flex-wrap align-center justify-end ga-3 mb-2">
						<template v-if="canRefit">
							<v-text-field v-model.number="adv.dampingOverride" type="number" step="0.01" density="compact" variant="outlined" hide-details clearable style="max-width: 190px"
										  :label="$t('plugins.resonanceLab.controls.dampingOverride')">
								<template #append-inner><HelpTip :text="$t('plugins.resonanceLab.controls.dampingHint')" /></template>
							</v-text-field>
							<v-btn size="small" variant="text" @click="refit" prepend-icon="mdi-calculator-variant-outline">{{ $t("plugins.resonanceLab.results.refit") }}</v-btn>
						</template>
						<template v-if="canSaveResult">
							<v-text-field v-model="saveName" density="compact" variant="outlined" hide-details style="max-width: 220px" :label="$t('plugins.resonanceLab.saved.name')" />
							<v-btn size="small" variant="tonal" @click="saveResult" prepend-icon="mdi-bookmark-plus-outline">{{ $t("plugins.resonanceLab.results.saveResult") }}</v-btn>
							<v-btn size="small" variant="text" @click="exportImage('view')" prepend-icon="mdi-image-outline">{{ $t("plugins.resonanceLab.results.image") }}</v-btn>
						</template>
					</div>
				</template>
				<!-- Loading a saved capture: prominent, replaces whatever was on screen (already cleared) -->
				<div v-if="loadingCapture" class="flex-grow-1 d-flex flex-column align-center justify-center text-medium-emphasis">
					<v-progress-circular indeterminate size="56" width="4" color="primary" class="mb-4" />
					<div class="text-h6">{{ $t("plugins.resonanceLab.captures.loading") }}</div>
				</div>

				<!-- Results: verdict + chart get all remaining space -->
				<template v-else-if="result">
					<div v-if="multiResults.length" class="mb-2">
						<v-btn size="small" variant="text" prepend-icon="mdi-arrow-left" @click="backToOverlay">
							{{ $t("plugins.resonanceLab.multi.back") }}
						</v-btn>
					</div>
					<v-alert v-if="result.analysis.overflows > 0" type="warning" variant="tonal" density="compact" class="mb-2">
						{{ $t("plugins.resonanceLab.overflows", { count: result.analysis.overflows }) }}
					</v-alert>

					<v-card v-if="verdict" variant="tonal" :color="verdict.color" class="mb-3">
						<v-card-text class="d-flex align-center flex-wrap ga-3 py-3">
							<v-icon size="large">{{ verdict.icon }}</v-icon>
							<div class="flex-grow-1">
								<div class="text-subtitle-1 font-weight-medium">{{ verdict.headline }}</div>
								<div class="text-body-2">{{ verdict.detail }}</div>
							</div>
							<v-select v-if="rec" v-model="overlay" :items="overlayItems" item-title="title" item-value="value"
									  density="compact" variant="outlined" hide-details style="max-width: 260px"
									  :label="$t('plugins.resonanceLab.results.compare')" />
							<v-btn v-if="rec" color="primary" prepend-icon="mdi-check" :loading="applying" :disabled="!isConnected" @click="applyShaper">
								{{ $t("plugins.resonanceLab.results.apply", { shaper: displayName(overlay) }) }}
							</v-btn>
							<v-btn v-if="rec" variant="tonal" prepend-icon="mdi-content-save-outline" :loading="configDialogBusy" :disabled="!isConnected" @click="saveShaper">
								{{ $t("plugins.resonanceLab.results.save") }}
							</v-btn>
							<v-btn v-if="appliedFit" variant="tonal" prepend-icon="mdi-check-decagram-outline" :loading="running" :disabled="!isConnected" @click="verify">
								{{ $t("plugins.resonanceLab.results.verify") }}
							</v-btn>
						</v-card-text>
					</v-card>

					<v-alert v-if="verifyResult" :type="verifyResult.reduction > 0.5 ? 'success' : 'warning'" variant="tonal" density="comfortable" class="mb-2">
						{{ $t("plugins.resonanceLab.results.verified", { shaper: displayName(verifyResult.shaper.name), freq: verifyResult.shaper.freq.toFixed(1), reduction: (verifyResult.reduction * 100).toFixed(0) }) }}
					</v-alert>
					<div v-if="!verifyResult && result.capture" class="d-flex flex-wrap align-center justify-end ga-3 mb-1">
						<v-checkbox v-if="chartMode === 'spectrum' && result.capture.axes.length > 1" v-model="showChannels" density="compact" hide-details
									:label="$t('plugins.resonanceLab.results.showChannels')" />
						<v-btn-toggle v-model="chartMode" density="compact" variant="outlined" mandatory>
							<v-btn value="spectrum" size="small" prepend-icon="mdi-chart-bell-curve">{{ $t("plugins.resonanceLab.results.spectrum") }}</v-btn>
							<v-btn value="spectrogram" size="small" prepend-icon="mdi-blur-linear">{{ $t("plugins.resonanceLab.results.spectrogram") }}</v-btn>
						</v-btn-toggle>
					</div>
					<div style="flex: 1 1 0; min-height: 420px">
						<SpectrogramView v-if="!verifyResult && chartMode === 'spectrogram' && spectrogram" :spec="spectrogram" />
						<LineChart v-else-if="verifyResult"
								   :labels="verifyResult.before.labels"
								   :series="[
								   	{ label: $t('plugins.resonanceLab.results.before'), data: verifyResult.before.data, color: '#2196f3' },
								   	{ label: $t('plugins.resonanceLab.results.after', { shaper: displayName(verifyResult.shaper.name), freq: verifyResult.shaper.freq.toFixed(1) }), data: verifyResult.after, color: '#4caf50' },
								   ]"
								   x-title="Frequency (Hz)" y-title="Vibration (normalised)" />
						<SpectrumChart v-else :analysis="result.analysis" :overlay-shaper="overlay"
									   :channel-labels="result.capture?.axes" :show-channels="showChannels" />
					</div>

					<div class="d-flex align-center flex-wrap ga-4 mt-2 text-caption text-medium-emphasis">
						<span>{{ $t("plugins.resonanceLab.results.source", { source: result.source }) }}</span>
						<span>{{ $t("plugins.resonanceLab.results.samples", { count: result.analysis.sampleCount, rate: result.analysis.samplingRate }) }}</span>
						<span v-for="p in result.analysis.peaks.slice(0, 3)" :key="p.freq">
							{{ $t("plugins.resonanceLab.results.peak", { freq: p.freq.toFixed(1) }) }}<template v-if="p.dampingRatio"> (ζ≈{{ p.dampingRatio.toFixed(3) }})</template>
						</span>
					</div>
				</template>

				<!-- Accelerometer orientation check result -->
				<template v-else-if="orientationResult">
					<v-card variant="tonal" :color="orientationResult.solution.iParam ? 'success' : 'warning'" class="mb-3">
						<v-card-text class="d-flex align-center flex-wrap ga-3 py-3">
							<v-icon size="large">{{ orientationResult.solution.iParam ? "mdi-axis-arrow-info" : "mdi-axis-arrow-lock" }}</v-icon>
							<div class="flex-grow-1">
								<div class="text-subtitle-1 font-weight-medium">{{ orientationResult.solution.summary.join(" · ") }}</div>
								<div v-if="orientationResult.solution.iParam" class="text-body-2">
									{{ $t("plugins.resonanceLab.orientation.suggest") }}
									<code>M955 P{{ orientationResult.accelId }} I{{ orientationResult.solution.iParam }}</code>
								</div>
								<div v-else class="text-body-2">{{ $t("plugins.resonanceLab.orientation.underdetermined") }}</div>
								<div v-for="(note, i) in orientationNotes" :key="i" class="text-caption text-warning">{{ note }}</div>
								<div v-if="orientationResult.solution.conflicts.length" class="text-caption text-warning">
									{{ $t("plugins.resonanceLab.orientation.conflict", { axes: orientationResult.solution.conflicts.join(", ") }) }}
								</div>
								<div v-if="orientationResult.coupling > 0.6" class="text-caption text-warning">
									{{ $t("plugins.resonanceLab.orientation.coupling", { pct: (orientationResult.coupling * 100).toFixed(0) }) }}
								</div>
							</div>
							<v-btn v-if="orientationResult.solution.iParam" color="primary" prepend-icon="mdi-check" :disabled="!isConnected"
								   @click="applyOrientation">
								{{ $t("plugins.resonanceLab.orientation.apply") }}
							</v-btn>
							<v-btn v-if="orientationResult.solution.iParam" variant="tonal" prepend-icon="mdi-content-save-outline"
								   :loading="configDialogBusy" :disabled="!isConnected" @click="saveOrientationToConfig">
								{{ $t("plugins.resonanceLab.orientation.save") }}
							</v-btn>
						</v-card-text>
					</v-card>
				</template>

				<!-- Belt comparison result -->
				<template v-else-if="beltResult && beltVerdict && beltChart">
					<v-card variant="tonal" :color="beltVerdict.color" class="mb-3">
						<v-card-text class="d-flex align-center ga-3 py-3">
							<v-icon size="large">{{ beltVerdict.icon }}</v-icon>
							<div>
								<div class="text-subtitle-1 font-weight-medium">{{ beltVerdict.headline }}</div>
								<div class="text-body-2">{{ beltVerdict.detail }}</div>
							</div>
						</v-card-text>
					</v-card>
					<div v-if="beltPeakRows.length" class="text-subtitle-2">{{ $t("plugins.resonanceLab.belts.peaksTitle") }}</div>
					<v-table v-if="beltPeakRows.length" density="compact" class="mb-2">
						<thead>
							<tr><th>{{ $t("plugins.resonanceLab.belts.beltA") }}</th><th>{{ $t("plugins.resonanceLab.belts.beltB") }}</th><th>{{ $t("plugins.resonanceLab.belts.gap") }}</th></tr>
						</thead>
						<tbody>
							<tr v-for="(row, i) in beltPeakRows" :key="i"><td>{{ row.a }}</td><td>{{ row.b }}</td><td>{{ row.gap }}</td></tr>
						</tbody>
					</v-table>
					<div v-for="(note, i) in beltImbalanceNotes" :key="`imb${i}`" class="text-body-2 text-medium-emphasis mb-1">{{ note }}</div>
					<div style="flex: 1 1 0; min-height: 420px">
						<LineChart :labels="beltChart.labels" :series="beltChart.series"
								   x-title="Frequency (Hz)" y-title="Vibration" />
					</div>
				</template>

				<!-- Vibration profile result -->
				<template v-else-if="profileResult && profileVerdict && profileChart">
					<v-card variant="tonal" :color="profileVerdict.color" class="mb-3">
						<v-card-text class="d-flex align-center ga-3 py-3">
							<v-icon size="large">{{ profileVerdict.icon }}</v-icon>
							<div>
								<div class="text-subtitle-1 font-weight-medium">{{ profileVerdict.headline }}</div>
								<div class="text-body-2">{{ profileVerdict.detail }}</div>
							</div>
						</v-card-text>
					</v-card>
					<div style="flex: 1 1 0; min-height: 420px">
						<LineChart :labels="profileChart.labels" :series="profileChart.series"
								   x-title="Speed (mm/s)" y-title="Vibration energy" />
					</div>
				</template>

				<!-- Motor quality result -->
				<template v-else-if="motorResult && motorVerdict && motorChart">
					<v-alert v-if="motorResult.overflows > 0" type="warning" variant="tonal" density="compact" class="mb-2">
						{{ $t("plugins.resonanceLab.overflows", { count: motorResult.overflows }) }}
					</v-alert>
					<v-card variant="tonal" :color="motorVerdict.color" class="mb-3">
						<v-card-text class="d-flex align-center ga-3 py-3">
							<v-icon size="large">{{ motorVerdict.icon }}</v-icon>
							<div>
								<div class="text-subtitle-1 font-weight-medium">{{ motorVerdict.headline }}</div>
								<div v-if="motorVerdict.detail" class="text-body-2">{{ motorVerdict.detail }}</div>
							</div>
						</v-card-text>
					</v-card>
					<div style="flex: 1 1 0; min-height: 420px">
						<LineChart :labels="motorChart.labels" :series="motorChart.series"
								   x-title="Frequency (Hz)" y-title="Displacement (um)" />
					</div>
					<v-alert v-for="(row, i) in motorFindingRows" :key="i" :type="row.color" variant="tonal" density="compact" class="mt-2 mb-0">
						{{ row.text }}
					</v-alert>
				</template>

				<!-- Motor waveform tuning result -->
				<template v-else-if="motorTuneResult && motorTuneVerdict">
					<v-card variant="tonal" :color="motorTuneVerdict.color" class="mb-3">
						<v-card-text class="d-flex align-center ga-3 py-3">
							<v-icon size="large">{{ motorTuneVerdict.icon }}</v-icon>
							<div>
								<div class="text-subtitle-1 font-weight-medium">{{ motorTuneVerdict.headline }}</div>
								<div class="text-body-2 text-medium-emphasis">
									{{ motorTuneResult.motor }} · {{ motorTuneResult.chip ?? "?" }} · {{ motorTuneResult.command }} P{{ motorTuneResult.driverId }}
									<template v-if="motorTuneResult.kept"> · {{ $t("plugins.resonanceLab.motorTune.keep") }}</template>
								</div>
							</div>
						</v-card-text>
					</v-card>
					<v-alert v-if="motorTuneResult.overflows" type="warning" variant="tonal" density="compact" class="mb-2">
						{{ $t("plugins.resonanceLab.overflows", { count: motorTuneResult.overflows }) }}
					</v-alert>
					<v-alert v-for="row in motorTuneRows" :key="row.harmonic" :type="row.type" variant="tonal" density="compact" class="mb-2">
						{{ row.text }}
					</v-alert>
					<v-alert v-if="motorTuneResult.codes.length > 0" type="info" variant="tonal" density="compact" class="mb-2">
						{{ $t(tunePhaseStepping ? "plugins.resonanceLab.motorTune.resultCodesPhaseStepping" : "plugins.resonanceLab.motorTune.resultCodes") }}
						<pre class="rlab-gcode-preview mt-1">{{ motorTuneResult.codes.join("\n") }}</pre>
					</v-alert>
					<v-alert v-if="tuneCheckVerdict" :type="tuneCheckVerdict.type" variant="tonal" density="comfortable" class="mb-2">
						<div class="font-weight-medium">{{ tuneCheckVerdict.text }}</div>
						<div v-for="(row, i) in tuneCheckRows" :key="i" class="text-body-2">{{ row.text }}</div>
					</v-alert>
					<div class="d-flex align-center ga-2 mt-2">
						<v-btn color="primary" variant="tonal" prepend-icon="mdi-content-save-check-outline" @click="keepMotorTune">
							{{ $t("plugins.resonanceLab.motorTune.keep") }}
						</v-btn>
						<v-btn variant="tonal" prepend-icon="mdi-file-document-edit-outline" :loading="configDialogBusy"
							   :disabled="!isConnected || running || motorTuneResult.codes.length === 0" @click="saveMotorTuneToConfig">
							{{ $t("plugins.resonanceLab.motorTune.saveToConfig") }}
						</v-btn>
						<v-btn variant="text" prepend-icon="mdi-undo" @click="discardMotorTune">
							{{ $t("plugins.resonanceLab.motorTune.discard") }}
						</v-btn>
						<v-spacer />
						<v-btn variant="tonal" prepend-icon="mdi-check-decagram-outline" :loading="running" :disabled="!canVerifyMotorTune" @click="verifyMotorTune">
							{{ $t("plugins.resonanceLab.motorTune.checkButton") }}
						</v-btn>
						<HelpTip :text="$t('plugins.resonanceLab.motorTune.checkHint')" />
						<v-btn variant="text" prepend-icon="mdi-download" :disabled="tuneLogCount === 0 || running" @click="exportTuneDiagnostics">
							{{ $t("plugins.resonanceLab.motorTune.diagnostics.button", { n: tuneLogCount }) }}
						</v-btn>
					</div>
				</template>

				<!-- Multi-axis calibration overlay -->
				<template v-else-if="multiResults.length && multiChart">
					<v-card v-if="combinedSummary" variant="tonal" color="primary" class="mb-2">
						<v-card-text class="d-flex align-center flex-wrap ga-3 py-3">
							<v-icon size="large">mdi-check-decagram-outline</v-icon>
							<div class="flex-grow-1">
								<div class="text-subtitle-1 font-weight-medium">
									{{ $t("plugins.resonanceLab.multi.combined", { shaper: combinedSummary.display, freq: combinedSummary.freq.toFixed(1) }) }}
								</div>
								<div class="text-body-2">
									{{ combinedSummary.agrees ? $t("plugins.resonanceLab.multi.agree") : $t("plugins.resonanceLab.multi.combinedDetail", { perAxis: combinedSummary.perAxisText }) }}
								</div>
							</div>
							<v-btn color="primary" prepend-icon="mdi-check" :loading="applying" :disabled="!isConnected" @click="applyShaperFit(combinedSummary.name, combinedSummary.freq, combinedSummary.dampingRatio)">
								{{ $t("plugins.resonanceLab.results.apply", { shaper: combinedSummary.display }) }}
							</v-btn>
							<v-btn variant="tonal" prepend-icon="mdi-content-save-outline" :loading="configDialogBusy" :disabled="!isConnected"
								   @click="saveShaperFit(combinedSummary.name, combinedSummary.freq, combinedSummary.dampingRatio)">
								{{ $t("plugins.resonanceLab.results.save") }}
							</v-btn>
							<v-btn v-if="appliedFit" variant="tonal" prepend-icon="mdi-check-decagram-outline" :loading="running" :disabled="!isConnected" @click="verifyMulti">
								{{ $t("plugins.resonanceLab.results.verify") }}
							</v-btn>
						</v-card-text>
					</v-card>
					<v-alert v-if="multiVerifyResult" type="success" variant="tonal" density="comfortable" class="mb-2">
						{{ $t("plugins.resonanceLab.multi.verified", {
							shaper: displayName(multiVerifyResult.shaper.name), freq: multiVerifyResult.shaper.freq.toFixed(1),
							perAxis: multiVerifyResult.perAxis.map((p) => `${p.axis} −${(p.reduction * 100).toFixed(0)}%`).join(" · "),
						}) }}
					</v-alert>
					<v-card variant="tonal" color="info" class="mb-3">
						<v-card-text class="py-3">
							<div class="text-subtitle-1 font-weight-medium mb-2">{{ $t("plugins.resonanceLab.multi.headline") }}</div>
							<div v-for="row in multiRows" :key="row.axis" class="d-flex align-center ga-3 py-1">
								<v-chip size="small" label variant="outlined" :style="{ borderColor: row.color, color: row.color }">{{ row.axis }}</v-chip>
								<span class="text-body-2 text-medium-emphasis">
									<template v-if="row.fit">{{ $t("plugins.resonanceLab.multi.row", { peak: row.peak, shaper: row.fit.display, freq: row.fit.freq.toFixed(1), reduction: row.fit.reduction }) }}</template>
									<template v-else>{{ $t("plugins.resonanceLab.multi.quiet", { peak: row.peak }) }}</template>
								</span>
								<v-spacer />
								<v-btn size="small" variant="text" prepend-icon="mdi-chart-bell-curve" @click="inspectAxis(row.axis)">
									{{ $t("plugins.resonanceLab.multi.inspect") }}
								</v-btn>
								<v-btn v-if="row.fit" size="small" variant="text" prepend-icon="mdi-check" :loading="applying" :disabled="!isConnected" @click="applyShaperFit(row.fit.name, row.fit.freq, row.fit.dampingRatio)">
									{{ $t("plugins.resonanceLab.results.apply", { shaper: row.fit.display }) }}
								</v-btn>
								<v-btn v-if="row.fit" icon="mdi-content-save-outline" size="small" variant="text" :loading="configDialogBusy" :disabled="!isConnected"
									   :title="$t('plugins.resonanceLab.results.save')" @click="saveShaperFit(row.fit.name, row.fit.freq, row.fit.dampingRatio)" />
							</div>
							<div class="text-caption text-medium-emphasis mt-2">{{ $t("plugins.resonanceLab.multi.note") }}</div>
						</v-card-text>
					</v-card>
					<div style="flex: 1 1 0; min-height: 420px">
						<LineChart v-if="multiVerifyChart" :labels="multiVerifyChart.labels" :series="multiVerifyChart.series"
								   x-title="Frequency (Hz)" y-title="Vibration (normalised)" />
						<LineChart v-else :labels="multiChart.labels" :series="multiChart.series"
								   x-title="Frequency (Hz)" y-title="Vibration (normalised)" />
					</div>
				</template>

				<!-- Empty state -->
				<div v-else-if="!running" class="flex-grow-1 d-flex flex-column align-center justify-center text-medium-emphasis">
					<v-icon size="64" class="mb-3">mdi-sine-wave</v-icon>
					<div class="text-body-1">{{ $t("plugins.resonanceLab.emptyState") }}</div>
					<div class="text-caption mt-1">{{ $t("plugins.resonanceLab.emptyHint") }}</div>
				</div>
			</div>
		</div>

		<v-dialog v-model="savedDialog" max-width="900" scrollable>
			<v-card>
				<v-card-title class="d-flex align-center">
					<v-icon class="me-2">mdi-bookmark-multiple-outline</v-icon>{{ $t("plugins.resonanceLab.saved.title") }}
				</v-card-title>
				<v-card-text style="max-height: 75vh">
					<div v-if="savedResults.length === 0" class="text-medium-emphasis">{{ $t("plugins.resonanceLab.saved.empty") }}</div>
					<div v-else class="text-caption text-medium-emphasis mb-2">{{ $t("plugins.resonanceLab.saved.hint") }}</div>
					<div v-for="item in savedResults" :key="item.id" class="d-flex align-center ga-2 py-1">
						<v-btn size="small" variant="text" :color="comparePicks.includes(item.id) ? 'primary' : undefined" @click="togglePick(item.id)">
							<v-icon start>{{ comparePicks.includes(item.id) ? "mdi-checkbox-marked" : "mdi-checkbox-blank-outline" }}</v-icon>{{ item.name }}
						</v-btn>
						<span class="text-caption text-medium-emphasis">{{ new Date(item.when).toLocaleString() }}</span>
						<v-spacer />
						<v-btn icon="mdi-delete-outline" variant="text" size="small" :title="$t('plugins.resonanceLab.saved.delete')" @click="deleteSaved(item.id)"></v-btn>
					</div>
					<v-alert v-if="comparisonMismatch" type="warning" variant="tonal" density="compact" class="mt-2">{{ $t("plugins.resonanceLab.saved.mismatch") }}</v-alert>
					<template v-if="comparison">
						<div style="height: 420px" class="mt-3">
							<LineChart :labels="comparison.labels" :series="comparison.series.map((s, i) => ({ ...s, color: ['#2196f3', '#ff9800', '#4caf50', '#9c27b0', '#00bcd4', '#e91e63'][i % 6] }))"
									   :x-title="comparison.xTitle" :y-title="comparison.yTitle" />
						</div>
						<div v-for="(note, i) in comparison.notes" :key="i" class="text-caption">{{ note }}</div>
					</template>
				</v-card-text>
				<v-card-actions>
					<v-btn variant="text" :disabled="!comparison" @click="exportImage('saved')" prepend-icon="mdi-image-outline">{{ $t("plugins.resonanceLab.results.image") }}</v-btn>
					<v-spacer />
					<v-btn variant="text" @click="savedDialog = false">{{ $t("plugins.resonanceLab.saved.close") }}</v-btn>
				</v-card-actions>
			</v-card>
		</v-dialog>

		<!-- Interpretation help -->
		<v-dialog v-model="helpDialog" max-width="640" scrollable>
			<v-card>
				<v-card-title class="d-flex align-center">
					<v-icon class="me-2">mdi-help-circle-outline</v-icon>{{ $t("plugins.resonanceLab.help.title") }}
				</v-card-title>
				<v-card-text style="max-height: 65vh">
					<template v-for="sec in helpSections" :key="sec">
						<div class="text-subtitle-2 mt-3">{{ $t(`plugins.resonanceLab.help.${sec}.heading`) }}</div>
						<div class="text-body-2 text-medium-emphasis">{{ $t(`plugins.resonanceLab.help.${sec}.body`) }}</div>
					</template>
				</v-card-text>
				<v-card-actions>
					<v-spacer />
					<v-btn variant="text" @click="helpDialog = false">{{ $t("plugins.resonanceLab.captures.cancel") }}</v-btn>
				</v-card-actions>
			</v-card>
		</v-dialog>

		<!-- Capture browser -->
		<v-dialog v-model="captureBrowser" max-width="640" scrollable>
			<v-card>
				<v-card-title class="d-flex align-center">
					<v-icon class="me-2">mdi-folder-open-outline</v-icon>
					{{ $t("plugins.resonanceLab.captures.title") }}
					<v-spacer />
					<v-progress-circular v-if="loadingCapture" indeterminate size="20" width="2" class="me-2" />
					<v-btn icon="mdi-refresh" variant="text" size="small" :disabled="loadingCapture" :title="$t('plugins.resonanceLab.captures.refresh')" @click="refreshRemoteCaptures" />
				</v-card-title>
				<v-card-subtitle class="text-wrap">{{ $t("plugins.resonanceLab.captures.hint") }}</v-card-subtitle>
				<v-card-text style="max-height: 60vh">
					<div v-if="loadingCapture && remoteFiles.length === 0" class="text-medium-emphasis py-6 text-center">
						<v-progress-circular indeterminate size="24" width="2" class="mb-2" /><br>
						{{ $t("plugins.resonanceLab.captures.loading") }}
					</div>
					<div v-else-if="remoteFiles.length === 0" class="text-medium-emphasis py-6 text-center">{{ $t("plugins.resonanceLab.controls.noCaptures") }}</div>
					<template v-for="g in groupedCaptures" :key="g.day">
						<div class="text-overline text-medium-emphasis mt-2">{{ g.day }}</div>
						<v-list-item v-for="f in g.items" :key="f.name" class="px-0" @click="toggleFile(f.name)">
							<template #prepend>
								<v-checkbox-btn :model-value="selectedFiles.includes(f.name)" density="compact" @click.stop="toggleFile(f.name)" />
							</template>
							<v-list-item-title class="d-flex align-center ga-2">
								<v-icon size="small">{{ captureMeta(f.kind).icon }}</v-icon>
								<span>{{ captureMeta(f.kind).label }}</span>
								<v-chip v-if="f.axis" size="x-small" label variant="tonal">{{ f.axis }}</v-chip>
							</v-list-item-title>
							<v-list-item-subtitle>
								{{ f.when.getTime() ? f.when.toLocaleTimeString() : f.name }}<template v-if="f.size"> · {{ Math.round(f.size / 1024) }} kB</template>
							</v-list-item-subtitle>
						</v-list-item>
					</template>
				</v-card-text>
				<v-card-actions>
					<span class="text-caption text-medium-emphasis ms-2">{{ $t("plugins.resonanceLab.captures.selected", { count: selectedFiles.length }) }}</span>
					<v-spacer />
					<v-btn variant="text" @click="captureBrowser = false">{{ $t("plugins.resonanceLab.captures.cancel") }}</v-btn>
					<v-btn color="primary" :disabled="selectedFiles.length === 0 || loadingCapture" prepend-icon="mdi-download" @click="loadSelectedCaptures">
						{{ $t("plugins.resonanceLab.captures.load") }}
					</v-btn>
				</v-card-actions>
			</v-card>
		</v-dialog>
	</v-container>
</template>

<script setup lang="ts">
// The DWC 3.7 (Vue 3 / Vuetify 4) view. All behaviour lives in the shared composable - this file is
// the Vuetify 4 template plus the Pinia host wiring, and its 3.6 sibling is the same template
// rewritten for Vuetify 2. Keep them in step: a change here almost always needs one there too.
import { createHost } from "./host";
import { useResonanceLab } from "../core/useResonanceLab";
import { DEFAULT_PROGRAM_DIR } from "../capture/orchestrator";
import {
	beltResult, method, motorResult, motorTuneResult, multiResults, orientationResult, profileResult,
	selectedAxes, selectedAxis, selectedMotor,
} from "../state";
import { applyUpdateNow, applying as updateApplying, checking, pendingReload, updateState } from "../updateCheck";
import { AboutDialog, HelpTip } from "dwc-plugin-runtime";
import LineChart from "./components/LineChart.vue";
import SpectrogramView from "./components/SpectrogramView.vue";
import SpectrumChart from "./components/SpectrumChart.vue";

const {
	reload,
	aboutOpen,
	autoCheck,
	aboutDescription,
	onCheckUpdate,
	onToggleAutoCheck,
	settingsOpen,
	programDir,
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
	accelItemsForPicker,
	selectedAccelWiringMissing,
	selectedAccelToolInactive,
	accelSetupHints,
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
	model,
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
} = useResonanceLab(createHost());
</script>

<style scoped>
/* The task panel is a scrolling flex column. Vuetify's alerts, sheets and cards are overflow:hidden, so
   as flex items they shrink to fit instead of letting the panel scroll - clipping a long result
   (the last lines of a code list, the bottom of an error banner). Keep every direct child at its own
   height. Inline `flex: 1 1 0` on the chart wrappers still wins over this. */
.rlab-task-panel > * {
	flex-shrink: 0;
}
/* ...and Vuetify 4's `.v-alert` ships `flex: 1 1` (basis 0, grow 1), so in this column every alert is
   handed an equal slice of the free space instead of its content height - a stack of results came out
   as identical short boxes with the tallest one cropped (centred, so the top AND bottom were lost).
   Size alerts to their content. */
.rlab-task-panel > .v-alert,
.rlab-task-panel > .v-banner {
	flex: 0 0 auto;
}

/* Task-rail item titles were being truncated with an ellipsis ("Accelerometer orien...") - the
   longest labels don't fit Vuetify's default single-line, nowrap-and-ellipsis title even at the
   rail's 220px width. Let them wrap onto a second line instead, so any future/longer label degrades
   gracefully rather than clipping. */
.rlab-task-rail :deep(.v-list-item-title) {
	white-space: normal;
	line-height: 1.25;
}

.rlab-gcode-preview {
	white-space: pre-wrap;
	word-break: break-word;
	background: rgba(128, 128, 128, 0.12);
	border-radius: 4px;
	padding: 8px 10px;
	font-size: 0.8125rem;
	max-height: 220px;
	overflow-y: auto;
	font-family: monospace;
}
/* The config.g/tpost<N>.g diff can be a whole file's worth of mostly-unchanged lines - taller than
   the plain custom-G-code preview above, which is only ever a handful of user-typed lines. */
.rlab-config-diff {
	max-height: 320px;
}
</style>
