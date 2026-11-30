/**
 * Shared duration formatting for the elapsed-time, working-elapsed,
 * desktop-notify, and thinking-spinner extensions.
 *
 * Each of those grew its own formatter with a slightly different vocabulary
 * (`0.5s` vs `1s`, `2m3s` vs `2m 3s`, `1h0m` vs `1h 0m 0s`). The defaults here
 * print whole seconds with a space between fields and every field present
 * (`2m 0s`); the flags below reproduce the other three vocabularies.
 */

export interface DurationFormat {
	/** Keep tenths of a second instead of whole seconds (`5.3s`, `2m 3.4s`). */
	tenths?: boolean;
	/** Round total seconds instead of flooring them. */
	roundSeconds?: boolean;
	/** Below one second, report whole milliseconds (`420ms`) instead of `0s`. */
	milliseconds?: boolean;
	/** No space between the minutes and seconds fields (`2m3s`). */
	compact?: boolean;
	/** In the minutes branch, omit a zero seconds field (`2m` instead of `2m 0s`). */
	omitZeroSeconds?: boolean;
	/** In the hours branch, omit the seconds field entirely (`1h2m`). */
	omitHoursSeconds?: boolean;
}

/** `12s`, `2m 3s`, or `1h 2m 3s`, as shaped by the options. */
export function formatDuration(ms: number, options: DurationFormat = {}): string {
	const {
		tenths = false,
		roundSeconds = false,
		milliseconds = false,
		compact = false,
		omitZeroSeconds = false,
		omitHoursSeconds = false,
	} = options;

	if (milliseconds && ms < 1000) return `${Math.round(ms)}ms`;

	// `tenths` keeps the fractional seconds the elapsed-time footer used to show.
	const totalSeconds = tenths
		? Math.max(0, ms / 1000)
		: Math.max(0, roundSeconds ? Math.round(ms / 1000) : Math.floor(ms / 1000));
	const separator = compact ? "" : " ";

	if (totalSeconds < 60) {
		return `${tenths ? totalSeconds.toFixed(1) : totalSeconds}s`;
	}

	const minutes = Math.floor(totalSeconds / 60);
	const seconds = totalSeconds - minutes * 60;

	if (minutes < 60) {
		if (omitZeroSeconds && seconds === 0) return `${minutes}m`;
		return `${minutes}m${separator}${tenths ? seconds.toFixed(1) : seconds}s`;
	}

	const hours = Math.floor(minutes / 60);
	const restMinutes = minutes % 60;
	if (omitHoursSeconds) return `${hours}h${separator}${restMinutes}m`;
	const secondText = tenths ? seconds.toFixed(0) : `${seconds}`;
	return `${hours}h${separator}${restMinutes}m${separator}${secondText}s`;
}
