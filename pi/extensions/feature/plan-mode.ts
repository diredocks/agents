/**
 * Plan Mode / Orchestrator Extension (Antigravity /plan + Orchestrator style).
 *
 * Pairs a larger Planner model with a faster/smaller Executor model in the
 * same conversation:
 * - Planner (read-only): explores the codebase, resolves ambiguities, writes a
 *   structured Markdown plan via `write_plan`, and reviews completed work.
 * - Executor (full tools): implements edits, runs builds/tests, and can call
 *   `escalate_to_planner` if it hits unexpected friction or failing checks.
 * - Bidirectional handoff:
 *     Planning (Planner, read-only)
 *       -> [Review overlay or auto-proceed]
 *       -> Executing (Executor, full tools + escalate_to_planner)
 *       -> [On escalation: back to Planner]
 *       -> [On completion: optional Planner review -> Done]
 *
 * Commands & shortcuts:
 * - `/plan [task]`     Enable plan mode (and optionally submit `<task>` right away)
 * - `/plan models`     Configure Planner & Executor models, thinking levels, and handoff mode
 * - `/plan on | off`   Toggle plan mode
 * - `/plan show`       Open the Markdown Plan Review overlay (`/plan-show` alias)
 * - `Ctrl+Alt+P`       Toggle plan mode
 * - `--plan`           Start pi in plan mode
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Type, type Static } from "typebox";
import type { AgentMessage, ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Model, TextContent } from "@earendil-works/pi-ai";
import {
	getAgentDir,
	getMarkdownTheme,
	type AgentToolResult,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
	type Theme,
	type ToolRenderResultOptions,
} from "@earendil-works/pi-coding-agent";
import {
	type Component,
	type Focusable,
	Key,
	Markdown,
	matchesKey,
	Text,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";

const STATE_ENTRY_TYPE = "plan-mode";
const STATUS_KEY = "plan-mode";
const WRITE_PLAN_TOOL = "write_plan";
const ESCALATE_TOOL = "escalate_to_planner";
const COMPLETE_PLAN_TOOL = "complete_plan";
const MUTATING_TOOLS = new Set<string>(["edit", "write"]);
const PLANNER_TOOLS = new Set<string>([WRITE_PLAN_TOOL, COMPLETE_PLAN_TOOL]);
const EXECUTOR_TOOLS = new Set<string>([ESCALATE_TOOL]);
const ALL_MANAGED_TOOLS = new Set<string>([WRITE_PLAN_TOOL, ESCALATE_TOOL, COMPLETE_PLAN_TOOL]);
const MAX_REVIEW_ROUNDS = 3;

const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

type OrchestratorPhase = "idle" | "planning" | "executing" | "reviewing";

interface ModelSpec {
	provider: string;
	id: string;
	thinking?: ThinkingLevel;
}

interface PlanModeConfig {
	planner?: ModelSpec;
	executor?: ModelSpec;
	autoProceed?: boolean;
	autoReview?: boolean;
}

interface PlanModeState {
	phase: OrchestratorPhase;
	planFilePath?: string;
	planTitle?: string;
	planVersion: number;
	reviewedVersion: number;
	reviewRounds: number;
	toolsBeforePlanMode?: string[];
	originalModel?: ModelSpec;
}

interface WritePlanDetails {
	title: string;
	filePath: string;
	version: number;
	lines: number;
	content: string;
}

interface EscalationRequest {
	reason: string;
	findings?: string;
}

type ReviewAction = "proceed" | "revise" | "edit" | "stay" | "exit";

const WritePlanParams = Type.Object({
	title: Type.String({ description: "Concise title for the implementation plan" }),
	content: Type.String({
		description:
			"Full Markdown implementation plan (Goal & Scope, Proposed Changes by file/component, Verification Plan)",
	}),
});

const EscalateParams = Type.Object({
	reason: Type.String({
		description: "Why execution is blocked or needs re-planning (e.g., failing check, unexpected API, design ambiguity)",
	}),
	findings: Type.Optional(
		Type.String({ description: "Relevant errors, file paths, or observations for the Planner model" }),
	),
});

const CompletePlanParams = Type.Object({
	summary: Type.String({ description: "Brief verification summary confirming the plan is complete" }),
});

/* ------------------------------------------------------------------ */
/* Read-only bash command guard                                       */
/* ------------------------------------------------------------------ */

const DESTRUCTIVE_PATTERNS = [
	/\brm\b/i,
	/\brmdir\b/i,
	/\bmv\b/i,
	/\bcp\b/i,
	/\bmkdir\b/i,
	/\btouch\b/i,
	/\bchmod\b/i,
	/\bchown\b/i,
	/\bchgrp\b/i,
	/\bln\b/i,
	/\btee\b/i,
	/\btruncate\b/i,
	/\bdd\b/i,
	/\bshred\b/i,
	/(^|[^<])>(?!>)/,
	/>>/,
	/\bnpm\s+(install|uninstall|update|ci|link|publish)/i,
	/\byarn\s+(add|remove|install|publish)/i,
	/\bpnpm\s+(add|remove|install|publish)/i,
	/\bpip\s+(install|uninstall)/i,
	/\bapt(-get)?\s+(install|remove|purge|update|upgrade)/i,
	/\bbrew\s+(install|uninstall|upgrade)/i,
	/\bgit\s+(add|commit|push|pull|merge|rebase|reset|checkout|switch|restore|branch\s+-[dDmM]|stash|cherry-pick|revert|tag|init|clone)/i,
	/\bsudo\b/i,
	/\bsu\b/i,
	/\bkill\b/i,
	/\bpkill\b/i,
	/\bkillall\b/i,
	/\breboot\b/i,
	/\bshutdown\b/i,
	/\bsystemctl\s+(start|stop|restart|enable|disable)/i,
	/\bservice\s+\S+\s+(start|stop|restart)/i,
	/\b(vim?|nano|emacs|code|subl)\b/i,
];

const SAFE_SEGMENT_PATTERNS = [
	/^\s*cat\b/,
	/^\s*head\b/,
	/^\s*tail\b/,
	/^\s*less\b/,
	/^\s*more\b/,
	/^\s*grep\b/,
	/^\s*find\b/,
	/^\s*ls\b/,
	/^\s*pwd\b/,
	/^\s*echo\b/,
	/^\s*printf\b/,
	/^\s*wc\b/,
	/^\s*sort\b/,
	/^\s*uniq\b/,
	/^\s*diff\b/,
	/^\s*file\b/,
	/^\s*stat\b/,
	/^\s*du\b/,
	/^\s*df\b/,
	/^\s*tree\b/,
	/^\s*which\b/,
	/^\s*whereis\b/,
	/^\s*type\b/,
	/^\s*env\b/,
	/^\s*printenv\b/,
	/^\s*uname\b/,
	/^\s*whoami\b/,
	/^\s*id\b/,
	/^\s*date\b/,
	/^\s*uptime\b/,
	/^\s*ps\b/,
	/^\s*free\b/,
	/^\s*git\s+(status|log|diff|show|branch|remote|rev-parse|describe|config\s+--get|ls-)/i,
	/^\s*npm\s+(list|ls|view|info|search|outdated|audit)/i,
	/^\s*yarn\s+(list|info|why|audit)/i,
	/^\s*node\s+(-v|--version)/i,
	/^\s*python3?\s+(-V|--version)/i,
	/^\s*jq\b/,
	/^\s*sed\s+-n/i,
	/^\s*awk\b/,
	/^\s*rg\b/,
	/^\s*fd\b/,
	/^\s*bat\b/,
	/^\s*eza\b/,
	/^\s*true\b/,
	/^\s*false\b/,
	/^\s*test\b/,
	/^\s*\[\s/,
	/^\s*xargs\b/,
	/^\s*cut\b/,
	/^\s*tr\b/,
	/^\s*basename\b/,
	/^\s*dirname\b/,
	/^\s*realpath\b/,
];

/** Split a shell command on unquoted `&&`, `||`, `;`, `|`, and newlines. */
function splitShellSegments(command: string): string[] {
	const segments: string[] = [];
	let current = "";
	let quote: "'" | '"' | undefined;
	let escaped = false;

	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		if (escaped) {
			current += ch;
			escaped = false;
			continue;
		}
		if (ch === "\\" && quote !== "'") {
			current += ch;
			escaped = true;
			continue;
		}
		if (quote) {
			if (ch === quote) quote = undefined;
			current += ch;
			continue;
		}
		if (ch === "'" || ch === '"') {
			quote = ch;
			current += ch;
			continue;
		}
		const two = command.slice(i, i + 2);
		if (two === "&&" || two === "||") {
			if (current.trim()) segments.push(current.trim());
			current = "";
			i++;
			continue;
		}
		if (ch === ";" || ch === "|" || ch === "\n") {
			if (current.trim()) segments.push(current.trim());
			current = "";
			continue;
		}
		current += ch;
	}
	if (current.trim()) segments.push(current.trim());
	return segments;
}

export function isSafeReadOnlyCommand(command: string): boolean {
	if (!command.trim()) return false;
	if (DESTRUCTIVE_PATTERNS.some((p) => p.test(command))) return false;
	const segments = splitShellSegments(command);
	if (segments.length === 0) return false;
	return segments.every((seg) => SAFE_SEGMENT_PATTERNS.some((p) => p.test(seg)));
}

/* ------------------------------------------------------------------ */
/* Plan Review Overlay Component                                      */
/* ------------------------------------------------------------------ */

class PlanReviewOverlay implements Component, Focusable {
	focused = false;
	private scrollOffset = 0;
	private cachedWidth?: number;
	private cachedBodyLines: readonly string[] = [];
	private readonly markdown: Markdown;

	constructor(
		private readonly theme: Theme,
		private readonly title: string,
		private readonly filePath: string,
		private readonly version: number,
		private readonly executorLabel: string,
		content: string,
		private readonly done: (action: ReviewAction) => void,
	) {
		this.markdown = new Markdown(content, 1, 0, getMarkdownTheme());
	}

	private getMaxViewportHeight(): number {
		const rows = process.stdout.rows || 32;
		return Math.max(10, Math.min(28, rows - 10));
	}

	private ensureRendered(innerWidth: number): readonly string[] {
		if (this.cachedWidth !== innerWidth) {
			this.cachedWidth = innerWidth;
			this.cachedBodyLines = this.markdown.render(innerWidth);
		}
		return this.cachedBodyLines;
	}

	handleInput(data: string): void {
		const viewport = this.getMaxViewportHeight();
		const maxScroll = Math.max(0, this.cachedBodyLines.length - viewport);

		if (matchesKey(data, Key.up) || data === "k") {
			this.scrollOffset = Math.max(0, this.scrollOffset - 1);
			return;
		}
		if (matchesKey(data, Key.down) || data === "j") {
			this.scrollOffset = Math.min(maxScroll, this.scrollOffset + 1);
			return;
		}
		if (matchesKey(data, Key.pageUp) || matchesKey(data, Key.ctrl("u"))) {
			this.scrollOffset = Math.max(0, this.scrollOffset - Math.max(1, Math.floor(viewport / 2)));
			return;
		}
		if (matchesKey(data, Key.pageDown) || matchesKey(data, Key.ctrl("d"))) {
			this.scrollOffset = Math.min(maxScroll, this.scrollOffset + Math.max(1, Math.floor(viewport / 2)));
			return;
		}
		if (data === "g") {
			this.scrollOffset = 0;
			return;
		}
		if (data === "G") {
			this.scrollOffset = maxScroll;
			return;
		}

		if (matchesKey(data, Key.enter) || data === "p" || data === "P") {
			this.done("proceed");
			return;
		}
		if (data === "r" || data === "R") {
			this.done("revise");
			return;
		}
		if (data === "e" || data === "E") {
			this.done("edit");
			return;
		}
		if (data === "s" || data === "S") {
			this.done("stay");
			return;
		}
		if (matchesKey(data, Key.escape) || data === "q" || data === "Q") {
			this.done("exit");
		}
	}

	invalidate(): void {
		this.cachedWidth = undefined;
		this.markdown.invalidate();
	}

	render(width: number): string[] {
		const boxWidth = Math.max(40, Math.min(width - 4, 100));
		const innerWidth = boxWidth - 4;
		const bodyLines = this.ensureRendered(innerWidth);
		const viewport = this.getMaxViewportHeight();
		const maxScroll = Math.max(0, bodyLines.length - viewport);
		this.scrollOffset = Math.min(this.scrollOffset, maxScroll);

		const visibleBody = bodyLines.slice(this.scrollOffset, this.scrollOffset + viewport);
		const padLine = (content: string): string => {
			const clipped = truncateToWidth(content, innerWidth, "");
			const pad = " ".repeat(Math.max(0, innerWidth - visibleWidth(clipped)));
			return `${this.theme.fg("border", "│")} ${clipped}${pad} ${this.theme.fg("border", "│")}`;
		};

		const headerText = `${this.theme.fg("accent", this.theme.bold(`Plan: ${this.title}`))} ${this.theme.fg("dim", `v${this.version}`)}`;
		const scrollPct = maxScroll === 0 ? "all" : `${Math.round((this.scrollOffset / maxScroll) * 100)}%`;
		const pathLine = this.theme.fg("dim", `${this.filePath} · executor: ${this.executorLabel} · ${scrollPct}`);

		const footerActions = [
			`${this.theme.fg("success", "[Enter/p]")} Proceed`,
			`${this.theme.fg("warning", "[r]")} Revise`,
			`${this.theme.fg("accent", "[e]")} Edit`,
			`${this.theme.fg("muted", "[s]")} Stay`,
			`${this.theme.fg("dim", "[Esc]")} Exit`,
		].join("  ");
		const navHint = this.theme.fg("dim", "↑/↓ j/k PgUp/PgDn scroll");

		const topBorder = this.theme.fg("border", `╭${"─".repeat(boxWidth - 2)}╮`);
		const divider = this.theme.fg("border", `├${"─".repeat(boxWidth - 2)}┤`);
		const bottomBorder = this.theme.fg("border", `╰${"─".repeat(boxWidth - 2)}╯`);

		const lines: string[] = [topBorder, padLine(headerText), padLine(pathLine), divider];
		for (const line of visibleBody) lines.push(padLine(line));
		for (let i = visibleBody.length; i < Math.min(viewport, 6); i++) lines.push(padLine(""));
		lines.push(divider, padLine(footerActions), padLine(navHint), bottomBorder);
		return lines;
	}
}

/* ------------------------------------------------------------------ */
/* Orchestrator Plan Mode Controller                                  */
/* ------------------------------------------------------------------ */

class PlanModeController {
	private state: PlanModeState = {
		phase: "idle",
		planVersion: 0,
		reviewedVersion: 0,
		reviewRounds: 0,
	};
	private pendingEscalation?: EscalationRequest;
	private pendingCompleteSummary?: string;
	private reviewInFlight = false;

	constructor(private readonly pi: ExtensionAPI) {}

	private getConfigPath(): string {
		return join(getAgentDir(), "plan-mode.json");
	}

	private loadConfig(): PlanModeConfig {
		try {
			const raw = readFileSync(this.getConfigPath(), "utf8");
			const parsed = JSON.parse(raw) as PlanModeConfig;
			return parsed && typeof parsed === "object" ? parsed : {};
		} catch {
			return {};
		}
	}

	private saveConfig(config: PlanModeConfig): void {
		mkdirSync(getAgentDir(), { recursive: true });
		writeFileSync(this.getConfigPath(), `${JSON.stringify(config, null, 2)}\n`, "utf8");
	}

	private isReadOnlyPhase(): boolean {
		return this.state.phase === "planning" || this.state.phase === "reviewing";
	}

	private formatSpec(spec?: ModelSpec): string {
		if (!spec) return "current model";
		return spec.thinking ? `${spec.id} (${spec.thinking})` : spec.id;
	}

	private resolveModel(ctx: ExtensionContext, spec?: ModelSpec): Model<any> | undefined {
		if (!spec) return undefined;
		return ctx.modelRegistry.find(spec.provider, spec.id);
	}

	private async switchToSpec(ctx: ExtensionContext, spec?: ModelSpec): Promise<boolean> {
		if (!spec) return true;
		const target = this.resolveModel(ctx, spec);
		if (!target) {
			ctx.ui.notify(`Model not found: ${spec.provider}/${spec.id}`, "warning");
			return false;
		}
		const ok = await this.pi.setModel(target);
		if (!ok) {
			ctx.ui.notify(`Failed to switch to ${spec.provider}/${spec.id} (check auth).`, "warning");
			return false;
		}
		if (spec.thinking) {
			this.pi.setThinkingLevel(spec.thinking);
		}
		return true;
	}

	private async pickModelSpec(
		ctx: ExtensionContext,
		roleLabel: string,
		currentSpec?: ModelSpec,
	): Promise<ModelSpec | undefined> {
		const models = ctx.modelRegistry.getAvailable();
		if (models.length === 0) {
			ctx.ui.notify("No available models configured.", "warning");
			return undefined;
		}

		const labels = models.map((m) => {
			const tag = currentSpec && m.provider === currentSpec.provider && m.id === currentSpec.id ? " (current)" : "";
			return `${m.provider}/${m.id}${tag}`;
		});
		const picked = await ctx.ui.select(`Select ${roleLabel} model:`, labels);
		if (!picked) return undefined;

		const index = labels.indexOf(picked);
		const model = models[index];
		if (!model) return undefined;

		const levelChoice = await ctx.ui.select(`Thinking level for ${model.id}:`, [
			"keep current",
			...THINKING_LEVELS,
		]);
		const thinking =
			levelChoice && levelChoice !== "keep current" ? (levelChoice as ThinkingLevel) : currentSpec?.thinking;

		return { provider: model.provider, id: model.id, thinking };
	}

	async configureModels(ctx: ExtensionContext): Promise<boolean> {
		if (!ctx.hasUI) return false;
		const config = this.loadConfig();
		const fallbackSpec: ModelSpec | undefined = ctx.model
			? { provider: ctx.model.provider, id: ctx.model.id, thinking: this.pi.getThinkingLevel() }
			: undefined;

		const planner = await this.pickModelSpec(ctx, "Planner (large model)", config.planner ?? fallbackSpec);
		if (!planner) return false;

		const executor = await this.pickModelSpec(ctx, "Executor (small/fast model)", config.executor ?? fallbackSpec);
		if (!executor) return false;

		const handoffChoice = await ctx.ui.select("Plan approval behavior:", [
			"Auto-proceed to Executor without confirmation (default)",
			"Pause and review plan before executing",
		]);
		const autoProceed = handoffChoice ? handoffChoice.startsWith("Auto-proceed") : (config.autoProceed ?? true);

		const reviewChoice = await ctx.ui.select("After Executor finishes:", [
			"Planner reviews work against plan (recommended)",
			"Finish immediately without Planner review",
		]);
		const autoReview = reviewChoice ? reviewChoice.startsWith("Planner reviews") : (config.autoReview ?? true);

		this.saveConfig({ planner, executor, autoProceed, autoReview });
		ctx.ui.notify(
			`Orchestrator saved: Planner=${planner.id} → Executor=${executor.id}`,
			"info",
		);
		return true;
	}

	private async ensureModelsConfigured(ctx: ExtensionContext): Promise<PlanModeConfig> {
		const config = this.loadConfig();
		const hasPlanner = config.planner && this.resolveModel(ctx, config.planner);
		const hasExecutor = config.executor && this.resolveModel(ctx, config.executor);
		if ((!hasPlanner || !hasExecutor) && ctx.hasUI) {
			ctx.ui.notify("Configure Planner (large) and Executor (small) models first.", "info");
			await this.configureModels(ctx);
			return this.loadConfig();
		}
		return config;
	}

	private ensurePlanFilePath(ctx: ExtensionContext): string {
		if (this.state.planFilePath) return this.state.planFilePath;
		const plansDir = join(getAgentDir(), "plans");
		mkdirSync(plansDir, { recursive: true });
		const sessionId = ctx.sessionManager.getSessionId() || `session-${Date.now()}`;
		const safeId = sessionId.replace(/[^a-zA-Z0-9_-]/g, "_");
		const filePath = join(plansDir, `${safeId}.md`);
		this.state.planFilePath = filePath;
		return filePath;
	}

	private readPlanFile(): string | undefined {
		if (!this.state.planFilePath) return undefined;
		try {
			return readFileSync(this.state.planFilePath, "utf8");
		} catch {
			return undefined;
		}
	}

	private savePlanFile(ctx: ExtensionContext, title: string, content: string): { filePath: string; lines: number } {
		const filePath = this.ensurePlanFilePath(ctx);
		const trimmed = content.trim();
		const normalized = trimmed.startsWith("# ") ? `${trimmed}\n` : `# ${title}\n\n${trimmed}\n`;
		writeFileSync(filePath, normalized, "utf8");
		this.state.planTitle = title;
		this.state.planVersion += 1;
		return { filePath, lines: normalized.split("\n").length };
	}

	private persistState(): void {
		this.pi.appendEntry(STATE_ENTRY_TYPE, { ...this.state });
	}

	private updateStatus(ctx: ExtensionContext): void {
		const config = this.loadConfig();
		if (this.state.phase === "planning") {
			const model = config.planner?.id ?? ctx.model?.id ?? "planner";
			const ver = this.state.planVersion > 0 ? ` v${this.state.planVersion}` : "";
			ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("warning", `⏸ plan · ${model}${ver}`));
			return;
		}
		if (this.state.phase === "executing") {
			const model = config.executor?.id ?? ctx.model?.id ?? "executor";
			ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("accent", `▶ exec · ${model}`));
			return;
		}
		if (this.state.phase === "reviewing") {
			const model = config.planner?.id ?? ctx.model?.id ?? "planner";
			ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("accent", `🔍 review · ${model}`));
			return;
		}
		ctx.ui.setStatus(STATUS_KEY, undefined);
	}

	private applyToolsForPhase(): void {
		if (this.state.toolsBeforePlanMode === undefined) {
			this.state.toolsBeforePlanMode = this.pi.getActiveTools();
		}
		const base = this.state.toolsBeforePlanMode.filter((name) => !ALL_MANAGED_TOOLS.has(name));

		if (this.isReadOnlyPhase()) {
			const readOnly = base.filter((name) => !MUTATING_TOOLS.has(name));
			const extra = this.state.phase === "reviewing" ? [...PLANNER_TOOLS] : [WRITE_PLAN_TOOL];
			this.pi.setActiveTools([...new Set([...readOnly, ...extra])]);
			return;
		}

		if (this.state.phase === "executing") {
			this.pi.setActiveTools([...new Set([...base, ...EXECUTOR_TOOLS])]);
			return;
		}

		// idle: restore original tools without orchestrator-only tools
		const restored = [...base];
		for (const tool of ["read", "bash", "edit", "write"]) {
			if (!restored.includes(tool) && this.state.toolsBeforePlanMode.includes(tool)) {
				restored.push(tool);
			}
		}
		this.pi.setActiveTools(restored);
		this.state.toolsBeforePlanMode = undefined;
	}

	async enable(ctx: ExtensionContext, notify = true): Promise<void> {
		if (this.state.phase !== "idle") return;
		const config = await this.ensureModelsConfigured(ctx);

		if (!this.state.originalModel && ctx.model) {
			this.state.originalModel = {
				provider: ctx.model.provider,
				id: ctx.model.id,
				thinking: this.pi.getThinkingLevel(),
			};
		}

		this.state.phase = "planning";
		this.state.reviewRounds = 0;
		this.pendingEscalation = undefined;
		this.pendingCompleteSummary = undefined;
		this.applyToolsForPhase();
		await this.switchToSpec(ctx, config.planner);
		this.updateStatus(ctx);
		this.persistState();

		if (notify) {
			ctx.ui.notify(
				`Plan mode active: Planner=${this.formatSpec(config.planner)}, Executor=${this.formatSpec(config.executor)}`,
				"info",
			);
		}
	}

	async disable(ctx: ExtensionContext, notify = true): Promise<void> {
		if (this.state.phase === "idle") return;
		this.state.phase = "idle";
		this.state.reviewRounds = 0;
		this.pendingEscalation = undefined;
		this.pendingCompleteSummary = undefined;
		this.applyToolsForPhase();
		await this.switchToSpec(ctx, this.state.originalModel);
		this.state.originalModel = undefined;
		this.updateStatus(ctx);
		this.persistState();
		if (notify) {
			ctx.ui.notify("Plan mode disabled. Original model & tools restored.", "info");
		}
	}

	async openPlanReview(ctx: ExtensionContext): Promise<void> {
		if (this.reviewInFlight || !ctx.hasUI) return;
		const content = this.readPlanFile();
		if (!content || !this.state.planFilePath) {
			ctx.ui.notify("No plan artifact created yet in this session.", "info");
			return;
		}

		this.reviewInFlight = true;
		try {
			const config = this.loadConfig();
			const title = this.state.planTitle || "Implementation Plan";
			const filePath = this.state.planFilePath;
			const executorLabel = this.formatSpec(config.executor);
			const action = await ctx.ui.custom<ReviewAction>(
				(_tui, theme, _kb, done) =>
					new PlanReviewOverlay(theme, title, filePath, this.state.planVersion, executorLabel, content, done),
				{ overlay: true },
			);

			if (action === "proceed") {
				await this.handoffToExecutor(ctx, title, filePath, content);
				return;
			}
			if (action === "revise") {
				const feedback = await ctx.ui.editor("Revision feedback for Planner:", "");
				if (feedback?.trim()) {
					this.pi.sendUserMessage(
						`Please revise the implementation plan (${filePath}) based on this feedback and update it via \`${WRITE_PLAN_TOOL}\`:\n\n${feedback.trim()}`,
						{ deliverAs: "followUp" },
					);
				}
				return;
			}
			if (action === "edit") {
				const edited = await ctx.ui.editor(`Edit plan (${title}):`, content);
				if (edited !== undefined && edited !== content) {
					writeFileSync(filePath, edited, "utf8");
					this.state.planVersion += 1;
					this.state.reviewedVersion = this.state.planVersion;
					this.updateStatus(ctx);
					this.persistState();
					ctx.ui.notify(`Plan updated (v${this.state.planVersion}).`, "info");
				}
				await this.openPlanReview(ctx);
				return;
			}
			if (action === "exit") {
				await this.disable(ctx, true);
			}
		} finally {
			this.reviewInFlight = false;
		}
	}

	private async handoffToExecutor(
		ctx: ExtensionContext,
		title: string,
		filePath: string,
		content: string,
	): Promise<void> {
		const config = this.loadConfig();
		this.state.phase = "executing";
		this.pendingEscalation = undefined;
		this.applyToolsForPhase();
		await this.switchToSpec(ctx, config.executor);
		this.updateStatus(ctx);
		this.persistState();

		this.pi.sendMessage(
			{
				customType: "plan-mode-execute",
				content: `**Handing off to Executor (${this.formatSpec(config.executor)}):** ${title} (\`${filePath}\`)`,
				display: true,
			},
			{ deliverAs: "followUp" },
		);
		this.pi.sendUserMessage(
			`Execute the approved implementation plan "${title}" (${filePath}).\n\nApproved Plan:\n\n${content}`,
			{ deliverAs: "followUp" },
		);
	}

	private async handoffToPlannerForEscalation(
		ctx: ExtensionContext,
		escalation: EscalationRequest,
	): Promise<void> {
		const config = this.loadConfig();
		this.state.phase = "planning";
		this.applyToolsForPhase();
		await this.switchToSpec(ctx, config.planner);
		this.updateStatus(ctx);
		this.persistState();

		const filePath = this.state.planFilePath ?? "(no plan file)";
		const findingsBlock = escalation.findings ? `\n\nFindings:\n${escalation.findings}` : "";
		this.pi.sendMessage(
			{
				customType: "plan-mode-escalate",
				content: `**Escalated back to Planner (${this.formatSpec(config.planner)}):** ${escalation.reason}`,
				display: true,
			},
			{ deliverAs: "followUp" },
		);
		this.pi.sendUserMessage(
			`The Executor escalated back to you:\n\nReason: ${escalation.reason}${findingsBlock}\n\nInspect the current state, repair or update the plan (${filePath}) via \`${WRITE_PLAN_TOOL}\`, and hand execution back.`,
			{ deliverAs: "followUp" },
		);
	}

	private async handoffToPlannerForReview(ctx: ExtensionContext): Promise<void> {
		const config = this.loadConfig();
		this.state.phase = "reviewing";
		this.state.reviewRounds += 1;
		this.applyToolsForPhase();
		await this.switchToSpec(ctx, config.planner);
		this.updateStatus(ctx);
		this.persistState();

		const filePath = this.state.planFilePath ?? "(no plan file)";
		this.pi.sendMessage(
			{
				customType: "plan-mode-review",
				content: `**Planner Review (${this.formatSpec(config.planner)}):** verifying Executor changes against plan`,
				display: true,
			},
			{ deliverAs: "followUp" },
		);
		this.pi.sendUserMessage(
			`Review the Executor's work against the plan (${filePath}). Inspect the changed files or run read-only checks. If everything satisfies the plan, call \`${COMPLETE_PLAN_TOOL}\`; if fixes are needed, update the plan with \`${WRITE_PLAN_TOOL}\`.`,
			{ deliverAs: "followUp" },
		);
	}

	register(): void {
		this.pi.registerFlag("plan", {
			description: "Start in Orchestrator plan mode (Planner + Executor)",
			type: "boolean",
			default: false,
		});

		this.pi.registerTool({
			name: WRITE_PLAN_TOOL,
			label: "Write Plan",
			description:
				"Create or update the structured Implementation Plan Markdown artifact before Executor implements changes.",
			parameters: WritePlanParams,
			execute: async (
				_toolCallId,
				params: Static<typeof WritePlanParams>,
				_signal,
				_onUpdate,
				ctx,
			): Promise<AgentToolResult<WritePlanDetails>> => {
				const { filePath, lines } = this.savePlanFile(ctx, params.title, params.content);
				this.updateStatus(ctx);
				this.persistState();
				const content = this.readPlanFile() ?? params.content;
				return {
					content: [
						{
							type: "text",
							text: `Implementation plan "${params.title}" saved to ${filePath} (v${this.state.planVersion}, ${lines} lines). Briefly summarize the plan and stop so it can be handed off to the Executor.`,
						},
					],
					details: { title: params.title, filePath, version: this.state.planVersion, lines, content },
				};
			},
			renderCall(args: unknown, theme: Theme): Component {
				const title =
					args && typeof args === "object" && typeof (args as { title?: unknown }).title === "string"
						? (args as { title: string }).title
						: "Implementation Plan";
				return new Text(
					`${theme.fg("toolTitle", theme.bold(WRITE_PLAN_TOOL))} ${theme.fg("muted", "·")} ${theme.fg("accent", title)}`,
					0,
					0,
				);
			},
			renderResult(
				result: AgentToolResult<WritePlanDetails>,
				options: ToolRenderResultOptions,
				theme: Theme,
			): Component {
				const details = result.details;
				if (!details) return new Text(theme.fg("success", "✓ Plan saved"), 0, 0);
				const summary = `${theme.fg("success", "✓")} ${theme.fg("toolOutput", details.title)} ${theme.fg("dim", `(v${details.version}, ${details.lines} lines)`)}`;
				if (!options.expanded) return new Text(summary, 0, 0);
				const preview = details.content
					.split("\n")
					.slice(0, 12)
					.map((line) => theme.fg("muted", `  ${line}`))
					.join("\n");
				return new Text(`${summary}\n${theme.fg("dim", `  ${details.filePath}`)}\n${preview}`, 0, 0);
			},
		});

		this.pi.registerTool({
			name: ESCALATE_TOOL,
			label: "Escalate to Planner",
			description:
				"Hand control back to the larger Planner model when a verification step fails repeatedly, an API behaves unexpectedly, or a design choice is unsettled.",
			parameters: EscalateParams,
			execute: async (_toolCallId, params: Static<typeof EscalateParams>) => {
				this.pendingEscalation = { reason: params.reason, findings: params.findings };
				return {
					content: [
						{
							type: "text",
							text: "Escalation recorded. Stop making further tool calls and briefly report what blocked execution.",
						},
					],
					details: this.pendingEscalation,
				};
			},
			renderCall(args: unknown, theme: Theme): Component {
				const reason =
					args && typeof args === "object" && typeof (args as { reason?: unknown }).reason === "string"
						? (args as { reason: string }).reason
						: "friction";
				return new Text(
					`${theme.fg("warning", theme.bold(ESCALATE_TOOL))} ${theme.fg("muted", "·")} ${reason}`,
					0,
					0,
				);
			},
		});

		this.pi.registerTool({
			name: COMPLETE_PLAN_TOOL,
			label: "Complete Plan",
			description: "Mark the reviewed plan execution as complete and finish the Orchestrator session.",
			parameters: CompletePlanParams,
			execute: async (_toolCallId, params: Static<typeof CompletePlanParams>) => {
				this.pendingCompleteSummary = params.summary;
				return {
					content: [{ type: "text", text: "Plan marked complete. Present your final summary to the user." }],
					details: { summary: params.summary },
				};
			},
		});

		this.pi.registerCommand("plan", {
			description: "Orchestrator plan mode: `/plan [task]`, `/plan models`, `/plan on|off|show`",
			handler: async (args: string, ctx: ExtensionCommandContext) => {
				const trimmed = args.trim();
				const lower = trimmed.toLowerCase();

				if (lower === "models" || lower === "config" || lower === "setup") {
					await this.configureModels(ctx);
					this.updateStatus(ctx);
					return;
				}
				if (lower === "on") {
					await this.enable(ctx, true);
					return;
				}
				if (lower === "off" || lower === "exit") {
					await this.disable(ctx, true);
					return;
				}
				if (lower === "show" || lower === "view" || lower === "review") {
					await this.openPlanReview(ctx);
					return;
				}
				if (trimmed.length > 0) {
					await this.enable(ctx, false);
					this.pi.sendUserMessage(trimmed);
					return;
				}

				if (this.state.phase !== "idle") {
					if (this.state.planVersion > 0 && this.isReadOnlyPhase()) {
						await this.openPlanReview(ctx);
					} else {
						await this.disable(ctx, true);
					}
				} else {
					await this.enable(ctx, true);
				}
			},
		});

		this.pi.registerCommand("plan-show", {
			description: "Open the current session's implementation plan viewer",
			handler: async (_args: string, ctx: ExtensionCommandContext) => {
				await this.openPlanReview(ctx);
			},
		});

		this.pi.registerShortcut(Key.ctrlAlt("p"), {
			description: "Toggle Orchestrator plan mode",
			handler: async (ctx) => {
				if (this.state.phase !== "idle") {
					await this.disable(ctx, true);
				} else {
					await this.enable(ctx, true);
				}
			},
		});

		this.pi.on("tool_call", async (event) => {
			if (!this.isReadOnlyPhase()) return;

			if (MUTATING_TOOLS.has(event.toolName)) {
				return {
					block: true,
					reason: `Planner phase (read-only): \`${event.toolName}\` is disabled. Propose changes in \`${WRITE_PLAN_TOOL}\` for the Executor.`,
				};
			}

			if (event.toolName === "bash") {
				const command = typeof event.input?.command === "string" ? event.input.command : "";
				if (!isSafeReadOnlyCommand(command)) {
					return {
						block: true,
						reason: `Planner phase (read-only): bash command blocked. Propose commands in \`${WRITE_PLAN_TOOL}\` or exit with /plan off.\nCommand: ${command}`,
					};
				}
			}
		});

		this.pi.on("context", async (event) => {
			if (this.state.phase !== "idle") return;
			return {
				messages: event.messages.filter((m) => {
					const msg = m as AgentMessage & { customType?: string };
					if (msg.customType === "plan-mode-context" || msg.customType === "plan-execution-context") {
						return false;
					}
					if (msg.role !== "user") return true;
					const content = msg.content;
					if (typeof content === "string") return !content.includes("[ORCHESTRATOR:");
					if (Array.isArray(content)) {
						return !content.some(
							(c) => c.type === "text" && (c as TextContent).text?.includes("[ORCHESTRATOR:"),
						);
					}
					return true;
				}),
			};
		});

		this.pi.on("before_agent_start", async (event) => {
			if (event.messageType !== "user") return;

			if (this.state.phase === "planning") {
				return {
					message: {
						customType: "plan-mode-context",
						content: `[ORCHESTRATOR: PLANNER PHASE (Read-Only)]
You are the Planner (Orchestrator) model paired with a faster Executor model.

Rules:
- Read-only phase: \`edit\` and \`write\` are disabled; \`bash\` is restricted to read-only inspection.
- If the user only asked a question or explanation that needs no code changes, answer directly without calling \`${WRITE_PLAN_TOOL}\`.
- If anything is ambiguous or involves important trade-offs, ask clarifying questions first (using \`ask_user_question\` if available, or directly in chat) and wait for the user's reply WITHOUT calling \`${WRITE_PLAN_TOOL}\` yet.
- Once requirements are clear, call \`${WRITE_PLAN_TOOL}\` with a concrete plan (it will automatically hand off to the Executor without extra confirmation):
  - **Goal & Scope**
  - **Proposed Changes** (exact files, symbols, and changes for the Executor)
  - **Verification Plan** (typechecks, tests, and escalation triggers)
- After calling \`${WRITE_PLAN_TOOL}\`, briefly summarize the plan and stop so the Executor can start immediately.`,
						display: false,
					},
				};
			}

			if (this.state.phase === "executing") {
				return {
					message: {
						customType: "plan-execution-context",
						content: `[ORCHESTRATOR: EXECUTOR PHASE]
You are the Executor model implementing the Planner's approved plan (${this.state.planFilePath ?? ""}).
Full tool access is enabled. Apply edits, run builds/tests, and verify against the plan.
If a verification step fails repeatedly, an API behaves unexpectedly, or an unsettled design choice blocks you, call \`${ESCALATE_TOOL}\` to return control to the Planner.`,
						display: false,
					},
				};
			}

			if (this.state.phase === "reviewing") {
				return {
					message: {
						customType: "plan-mode-context",
						content: `[ORCHESTRATOR: PLANNER REVIEW PHASE (Read-Only)]
Inspect the Executor's changes against the plan (${this.state.planFilePath ?? ""}) using read-only tools.
If everything satisfies the plan, call \`${COMPLETE_PLAN_TOOL}\`. If fixes are needed, update the plan via \`${WRITE_PLAN_TOOL}\` to hand back to the Executor.`,
						display: false,
					},
				};
			}
		});

		this.pi.on("agent_end", async (_event, ctx) => {
			const config = this.loadConfig();

			if (this.state.phase === "executing") {
				if (this.pendingEscalation) {
					const escalation = this.pendingEscalation;
					this.pendingEscalation = undefined;
					await this.handoffToPlannerForEscalation(ctx, escalation);
					return;
				}
				if ((config.autoReview ?? true) && this.state.reviewRounds < MAX_REVIEW_ROUNDS) {
					await this.handoffToPlannerForReview(ctx);
					return;
				}
				await this.disable(ctx, false);
				return;
			}

			if (this.state.phase === "reviewing") {
				if (this.pendingCompleteSummary !== undefined) {
					this.pendingCompleteSummary = undefined;
					await this.disable(ctx, false);
					return;
				}
				if (this.state.planVersion > this.state.reviewedVersion) {
					this.state.reviewedVersion = this.state.planVersion;
					this.persistState();
					const content = this.readPlanFile();
					if (content && this.state.planFilePath) {
						await this.handoffToExecutor(
							ctx,
							this.state.planTitle || "Implementation Plan",
							this.state.planFilePath,
							content,
						);
						return;
					}
				}
				await this.disable(ctx, false);
				return;
			}

			if (this.state.phase === "planning" && this.state.planVersion > this.state.reviewedVersion) {
				this.state.reviewedVersion = this.state.planVersion;
				this.persistState();

				if (config.autoProceed ?? true) {
					const content = this.readPlanFile();
					if (content && this.state.planFilePath) {
						await this.handoffToExecutor(
							ctx,
							this.state.planTitle || "Implementation Plan",
							this.state.planFilePath,
							content,
						);
						return;
					}
				}

				if (ctx.hasUI) {
					await this.openPlanReview(ctx);
				}
			}
		});

		this.pi.on("session_start", async (_event, ctx) => {
			if (this.pi.getFlag("plan") === true) {
				this.state.phase = "planning";
			}

			const entries = ctx.sessionManager.getEntries();
			const saved = entries
				.filter((e: { type: string; customType?: string }) => e.type === "custom" && e.customType === STATE_ENTRY_TYPE)
				.pop() as { data?: Partial<PlanModeState> } | undefined;

			if (saved?.data) {
				this.state = {
					phase: saved.data.phase ?? this.state.phase,
					planFilePath: saved.data.planFilePath,
					planTitle: saved.data.planTitle,
					planVersion: saved.data.planVersion ?? 0,
					reviewedVersion: saved.data.reviewedVersion ?? 0,
					reviewRounds: saved.data.reviewRounds ?? 0,
					toolsBeforePlanMode: saved.data.toolsBeforePlanMode,
					originalModel: saved.data.originalModel,
				};
			}

			if (this.state.phase !== "idle") {
				this.applyToolsForPhase();
				const config = this.loadConfig();
				const targetSpec = this.state.phase === "executing" ? config.executor : config.planner;
				await this.switchToSpec(ctx, targetSpec);
			} else {
				const active = this.pi.getActiveTools();
				const cleaned = active.filter((t) => !ALL_MANAGED_TOOLS.has(t));
				if (cleaned.length !== active.length) {
					this.pi.setActiveTools(cleaned);
				}
			}
			this.updateStatus(ctx);
		});
	}
}

export default function planModeExtension(pi: ExtensionAPI): void {
	new PlanModeController(pi).register();
}
