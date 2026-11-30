/**
 * Plan Mode Extension (Antigravity /plan style).
 *
 * Dedicated read-only planning & review workflow before editing code:
 * - `/plan [task]` enters plan mode (and optionally submits `<task>` immediately)
 * - `/plan on | off | show` or `Ctrl+Alt+P` to toggle or inspect the plan
 * - `--plan` CLI flag to start directly in plan mode
 * - Disables mutating tools (`edit`, `write`) and gates `bash` to read-only commands
 * - Provides `write_plan` tool to author a durable Markdown Implementation Plan
 *   artifact under `<agentDir>/plans/<session>.md`
 * - Opens a scrollable Markdown Plan Review overlay on completion with:
 *   Proceed (execute), Revise (send feedback), Edit (modify Markdown), Stay, or Dismiss
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Type, type Static } from "typebox";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { TextContent } from "@earendil-works/pi-ai";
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
const MUTATING_TOOLS = new Set<string>(["edit", "write"]);

interface PlanModeState {
	enabled: boolean;
	executing: boolean;
	planFilePath?: string;
	planTitle?: string;
	planVersion: number;
	reviewedVersion: number;
	toolsBeforePlanMode?: string[];
}

interface WritePlanDetails {
	title: string;
	filePath: string;
	version: number;
	lines: number;
	content: string;
}

type ReviewAction = "proceed" | "revise" | "edit" | "stay" | "exit";

const WritePlanParams = Type.Object({
	title: Type.String({ description: "Concise title for the implementation plan" }),
	content: Type.String({
		description:
			"Full Markdown implementation plan (Goal & Scope, Proposed Changes by file/component, Verification Plan)",
	}),
});

type WritePlanInput = Static<typeof WritePlanParams>;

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
		const scrollPct =
			maxScroll === 0 ? "all" : `${Math.round((this.scrollOffset / maxScroll) * 100)}%`;
		const pathLine = this.theme.fg("dim", `${this.filePath} · ${scrollPct}`);

		const footerActions = [
			`${this.theme.fg("success", "[Enter/p]")} Proceed`,
			`${this.theme.fg("warning", "[r]")} Revise`,
			`${this.theme.fg("accent", "[e]")} Edit`,
			`${this.theme.fg("muted", "[s]")} Stay`,
			`${this.theme.fg("dim", "[Esc]")} Dismiss`,
		].join("  ");
		const navHint = this.theme.fg("dim", "↑/↓ j/k PgUp/PgDn scroll");

		const topBorder = this.theme.fg("border", `╭${"─".repeat(boxWidth - 2)}╮`);
		const divider = this.theme.fg("border", `├${"─".repeat(boxWidth - 2)}┤`);
		const bottomBorder = this.theme.fg("border", `╰${"─".repeat(boxWidth - 2)}╯`);

		const lines: string[] = [
			topBorder,
			padLine(headerText),
			padLine(pathLine),
			divider,
		];

		for (const line of visibleBody) {
			lines.push(padLine(line));
		}
		for (let i = visibleBody.length; i < Math.min(viewport, 6); i++) {
			lines.push(padLine(""));
		}

		lines.push(divider);
		lines.push(padLine(footerActions));
		lines.push(padLine(navHint));
		lines.push(bottomBorder);

		return lines;
	}
}

/* ------------------------------------------------------------------ */
/* Plan Mode Controller                                               */
/* ------------------------------------------------------------------ */

class PlanModeController {
	private state: PlanModeState = {
		enabled: false,
		executing: false,
		planVersion: 0,
		reviewedVersion: 0,
	};
	private reviewInFlight = false;

	constructor(private readonly pi: ExtensionAPI) {}

	get isEnabled(): boolean {
		return this.state.enabled;
	}

	get isExecuting(): boolean {
		return this.state.executing;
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
		if (this.state.enabled) {
			const suffix = this.state.planVersion > 0 ? ` (v${this.state.planVersion})` : "";
			ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("warning", `⏸ plan${suffix}`));
			return;
		}
		if (this.state.executing) {
			ctx.ui.setStatus(STATUS_KEY, ctx.ui.theme.fg("accent", "▶ plan"));
			return;
		}
		ctx.ui.setStatus(STATUS_KEY, undefined);
	}

	private applyPlanTools(): void {
		if (this.state.toolsBeforePlanMode === undefined) {
			this.state.toolsBeforePlanMode = this.pi.getActiveTools();
		}
		const base = this.state.toolsBeforePlanMode.filter((name) => !MUTATING_TOOLS.has(name));
		const next = [...new Set([...base, WRITE_PLAN_TOOL])];
		this.pi.setActiveTools(next);
	}

	private restoreNormalTools(): void {
		const saved = this.state.toolsBeforePlanMode;
		const active = saved ?? this.pi.getActiveTools();
		const restored = [...new Set(active.filter((name) => name !== WRITE_PLAN_TOOL))];
		if (saved === undefined) {
			for (const tool of ["read", "bash", "edit", "write"]) {
				if (!restored.includes(tool)) restored.push(tool);
			}
		}
		this.pi.setActiveTools(restored);
		this.state.toolsBeforePlanMode = undefined;
	}

	enable(ctx: ExtensionContext, notify = true): void {
		if (this.state.enabled) return;
		this.state.enabled = true;
		this.state.executing = false;
		this.applyPlanTools();
		this.updateStatus(ctx);
		this.persistState();
		if (notify) {
			ctx.ui.notify("Plan mode enabled (read-only exploration + write_plan).", "info");
		}
	}

	disable(ctx: ExtensionContext, notify = true): void {
		if (!this.state.enabled && !this.state.executing) return;
		this.state.enabled = false;
		this.state.executing = false;
		this.restoreNormalTools();
		this.updateStatus(ctx);
		this.persistState();
		if (notify) {
			ctx.ui.notify("Plan mode disabled. Full tool access restored.", "info");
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
			const title = this.state.planTitle || "Implementation Plan";
			const filePath = this.state.planFilePath;
			const action = await ctx.ui.custom<ReviewAction>(
				(_tui, theme, _kb, done) =>
					new PlanReviewOverlay(theme, title, filePath, this.state.planVersion, content, done),
				{ overlay: true },
			);

			if (action === "proceed") {
				this.proceedWithPlan(ctx, title, filePath, content);
				return;
			}
			if (action === "revise") {
				const feedback = await ctx.ui.editor("Revision feedback (sent to agent):", "");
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
				this.disable(ctx, true);
			}
		} finally {
			this.reviewInFlight = false;
		}
	}

	private proceedWithPlan(ctx: ExtensionContext, title: string, filePath: string, content: string): void {
		this.state.enabled = false;
		this.state.executing = true;
		this.restoreNormalTools();
		this.updateStatus(ctx);
		this.persistState();

		const execPrompt = `The implementation plan "${title}" (${filePath}) has been approved. Proceed with execution now.\n\nApproved Plan:\n\n${content}`;
		this.pi.sendMessage(
			{
				customType: "plan-mode-execute",
				content: `**Plan Approved:** ${title} (\`${filePath}\`)`,
				display: true,
			},
			{ deliverAs: "followUp" },
		);
		this.pi.sendUserMessage(execPrompt, { deliverAs: "followUp" });
	}

	register(): void {
		this.pi.registerFlag("plan", {
			description: "Start in plan mode (read-only exploration and planning)",
			type: "boolean",
			default: false,
		});

		this.pi.registerTool({
			name: WRITE_PLAN_TOOL,
			label: "Write Plan",
			description:
				"Create or update the structured Implementation Plan Markdown artifact for user review before making any code changes.",
			parameters: WritePlanParams,
			execute: async (_toolCallId, params: WritePlanInput, _signal, _onUpdate, ctx): Promise<AgentToolResult<WritePlanDetails>> => {
				const { filePath, lines } = this.savePlanFile(ctx, params.title, params.content);
				this.updateStatus(ctx);
				this.persistState();
				const content = this.readPlanFile() ?? params.content;
				return {
					content: [
						{
							type: "text",
							text: `Implementation plan "${params.title}" saved to ${filePath} (v${this.state.planVersion}, ${lines} lines). Briefly summarize the plan and wait for user review.`,
						},
					],
					details: {
						title: params.title,
						filePath,
						version: this.state.planVersion,
						lines,
						content,
					},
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
				if (!details) {
					return new Text(theme.fg("success", "✓ Plan saved"), 0, 0);
				}
				const summary = `${theme.fg("success", "✓")} ${theme.fg("toolOutput", details.title)} ${theme.fg("dim", `(v${details.version}, ${details.lines} lines)`)}`;
				if (!options.expanded) {
					return new Text(summary, 0, 0);
				}
				const preview = details.content
					.split("\n")
					.slice(0, 12)
					.map((line) => theme.fg("muted", `  ${line}`))
					.join("\n");
				return new Text(`${summary}\n${theme.fg("dim", `  ${details.filePath}`)}\n${preview}`, 0, 0);
			},
		});

		this.pi.registerCommand("plan", {
			description: "Enter/toggle plan mode or run `/plan <task>` to plan a task",
			handler: async (args: string, ctx: ExtensionCommandContext) => {
				const trimmed = args.trim();
				const lower = trimmed.toLowerCase();

				if (lower === "on") {
					this.enable(ctx, true);
					return;
				}
				if (lower === "off" || lower === "exit") {
					this.disable(ctx, true);
					return;
				}
				if (lower === "show" || lower === "view" || lower === "review") {
					await this.openPlanReview(ctx);
					return;
				}
				if (trimmed.length > 0) {
					this.enable(ctx, false);
					this.pi.sendUserMessage(trimmed);
					return;
				}

				if (this.state.enabled) {
					if (this.state.planVersion > 0) {
						await this.openPlanReview(ctx);
					} else {
						this.disable(ctx, true);
					}
				} else {
					this.enable(ctx, true);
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
			description: "Toggle plan mode",
			handler: async (ctx) => {
				if (this.state.enabled) {
					this.disable(ctx, true);
				} else {
					this.enable(ctx, true);
				}
			},
		});

		this.pi.on("tool_call", async (event) => {
			if (!this.state.enabled) return;

			if (MUTATING_TOOLS.has(event.toolName)) {
				return {
					block: true,
					reason: `Plan mode active: \`${event.toolName}\` is disabled. Describe proposed changes in \`${WRITE_PLAN_TOOL}\` instead.`,
				};
			}

			if (event.toolName === "bash") {
				const command = typeof event.input?.command === "string" ? event.input.command : "";
				if (!isSafeReadOnlyCommand(command)) {
					return {
						block: true,
						reason: `Plan mode active: bash command blocked (not read-only). Use \`${WRITE_PLAN_TOOL}\` to propose changes or disable plan mode with /plan off.\nCommand: ${command}`,
					};
				}
			}
		});

		this.pi.on("context", async (event) => {
			if (this.state.enabled) return;
			return {
				messages: event.messages.filter((m) => {
					const msg = m as AgentMessage & { customType?: string };
					if (msg.customType === "plan-mode-context") return false;
					if (msg.role !== "user") return true;
					const content = msg.content;
					if (typeof content === "string") {
						return !content.includes("[PLAN MODE ACTIVE]");
					}
					if (Array.isArray(content)) {
						return !content.some(
							(c) => c.type === "text" && (c as TextContent).text?.includes("[PLAN MODE ACTIVE]"),
						);
					}
					return true;
				}),
			};
		});

		this.pi.on("before_agent_start", async (event) => {
			if (event.messageType !== "user") return;

			if (this.state.enabled) {
				return {
					message: {
						customType: "plan-mode-context",
						content: `[PLAN MODE ACTIVE]
You are in Plan Mode — a read-only exploration and architectural planning workflow.

Restrictions:
- \`edit\` and \`write\` are disabled. Do NOT attempt to modify project files.
- \`bash\` is restricted to read-only inspection commands.

Workflow:
1. Explore the codebase using \`read\`, \`grep\`, \`find\`, \`ls\`, and read-only \`bash\`.
2. If requirements, scope, or edge cases are ambiguous, ask clarifying questions (use \`ask_user_question\` if available) before finalizing.
3. Once ready, call \`${WRITE_PLAN_TOOL}\` with a concise title and a structured Markdown implementation plan covering:
   - **Goal & Scope**
   - **Proposed Changes** (grouped by file/module, specifying files to create/modify/delete)
   - **Verification Plan** (typechecks, tests, manual checks)
4. Briefly summarize your plan in chat and wait for user review/approval.`,
						display: false,
					},
				};
			}

			if (this.state.executing && this.state.planFilePath) {
				return {
					message: {
						customType: "plan-execution-context",
						content: `[EXECUTING APPROVED PLAN]
Follow the approved implementation plan at ${this.state.planFilePath}.
Full tool access is restored. Verify your changes with tests/typechecks before finishing.`,
						display: false,
					},
				};
			}
		});

		this.pi.on("agent_end", async (_event, ctx) => {
			if (this.state.executing) {
				this.state.executing = false;
				this.updateStatus(ctx);
				this.persistState();
				return;
			}

			if (!this.state.enabled || !ctx.hasUI) return;
			if (this.state.planVersion > this.state.reviewedVersion) {
				this.state.reviewedVersion = this.state.planVersion;
				this.persistState();
				await this.openPlanReview(ctx);
			}
		});

		this.pi.on("session_start", async (_event, ctx) => {
			if (this.pi.getFlag("plan") === true) {
				this.state.enabled = true;
			}

			const entries = ctx.sessionManager.getEntries();
			const saved = entries
				.filter((e: { type: string; customType?: string }) => e.type === "custom" && e.customType === STATE_ENTRY_TYPE)
				.pop() as { data?: Partial<PlanModeState> } | undefined;

			if (saved?.data) {
				this.state = {
					enabled: saved.data.enabled ?? this.state.enabled,
					executing: saved.data.executing ?? false,
					planFilePath: saved.data.planFilePath,
					planTitle: saved.data.planTitle,
					planVersion: saved.data.planVersion ?? 0,
					reviewedVersion: saved.data.reviewedVersion ?? 0,
					toolsBeforePlanMode: saved.data.toolsBeforePlanMode,
				};
			}

			if (this.state.enabled) {
				this.applyPlanTools();
			} else {
				// Keep write_plan hidden outside plan mode so it doesn't clutter normal tool lists.
				const active = this.pi.getActiveTools();
				if (active.includes(WRITE_PLAN_TOOL)) {
					this.pi.setActiveTools(active.filter((t) => t !== WRITE_PLAN_TOOL));
				}
			}
			this.updateStatus(ctx);
		});
	}
}

export default function planModeExtension(pi: ExtensionAPI): void {
	new PlanModeController(pi).register();
}
