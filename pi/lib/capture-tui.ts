/**
 * Zero-height "capture" widget.
 *
 * Pi has no public accessor for the `TUI` instance, so most interactive
 * extensions register a widget whose only purpose is to receive it from the
 * `setWidget` factory. The component then renders nothing. Five extensions
 * repeated that boilerplate verbatim; this is the single copy.
 */

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";

/** The widget handed to `captureTui` callers; it renders no rows. */
export interface TuiCapture extends Component {
	dispose?(): void;
}

/** A component that renders nothing; it only exists to hold the TUI. */
function emptyCapture(): TuiCapture {
	return { render: () => [], invalidate() {} };
}

/**
 * Register a zero-height widget below the editor that hands the live `TUI` to
 * `onTui` whenever pi (re)builds the widget.
 *
 * Below-editor placement avoids the blank leading spacer that above-editor
 * widgets add. `customize` may attach a `dispose` hook or a render callback to
 * the widget before it is installed, which is how the callers hook their own
 * teardown and re-scan logic into the widget lifecycle.
 */
export function captureTui(
	ctx: ExtensionContext,
	key: string,
	onTui: (tui: TUI) => void,
	customize?: (widget: TuiCapture) => TuiCapture,
): void {
	ctx.ui.setWidget(
		key,
		(tui) => {
			onTui(tui);
			const widget = emptyCapture();
			return customize ? customize(widget) : widget;
		},
		{ placement: "belowEditor" },
	);
}
