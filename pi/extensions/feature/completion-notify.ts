/**
 * Completion notify extension.
 *
 * Rings the terminal bell when a full Pi run settles (agent_settled, i.e. no
 * automatic retry, compaction, or queued work will continue), so a terminal
 * sitting in a background tab flashes and its taskbar entry demands attention
 * when the agent is waiting for input.
 *
 * BEL (`\x07`) written straight to stdout is the whole notification: Alacritty,
 * Konsole, and VTE flash the window for it, terminals with a silent bell ignore
 * it, and no subprocess or config file is involved. OSC 9/99/777 notification
 * escapes were tried first and dropped by terminals without support (Alacritty,
 * Konsole, VS Code, Terminal.app), so a run ended with no visible feedback.
 *
 * Commands:
 *   /notify            show current state
 *   /notify on|off     enable / disable for this session
 *
 * Environment:
 *   PI_NOTIFY=0   start disabled (takes precedence over /notify on)
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

/** Ring the terminal bell; a closed or non-writable stdout cannot flash. */
function ringBell(): void {
	try {
		process.stdout.write("\x07");
	} catch {
		// Ignore: nothing to notify into.
	}
}

export default function (pi: ExtensionAPI) {
	// The environment variable only seeds the default; /notify overrides it for the session.
	let enabled = process.env.PI_NOTIFY !== "0";

	pi.on("agent_settled", (_event, ctx) => {
		// A BEL would corrupt JSON/RPC stdout, so only the interactive TUI rings.
		if (!enabled || ctx.mode !== "tui") return;
		ringBell();
	});

	pi.registerCommand("notify", {
		description: "Completion notification: /notify [on|off]",
		handler: async (args, ctx) => {
			const arg = args.trim().toLowerCase();

			if (!arg) {
				ctx.ui.notify(`Completion notifications: ${enabled ? "on" : "off"}`, "info");
				return;
			}

			if (arg === "on" || arg === "off") {
				enabled = arg === "on";
				ctx.ui.notify(`Completion notifications ${enabled ? "enabled" : "disabled"}`, "info");
				return;
			}

			ctx.ui.notify("Usage: /notify [on|off]", "warning");
		},
	});
}
