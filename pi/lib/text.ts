/**
 * Small text normalizers shared by the transcript renderers.
 *
 * Every row that echoes model- or user-provided text has to neutralize control
 * characters: a raw ESC in a tool subject or a queued prompt would otherwise
 * recolor or corrupt the terminal.
 */

/** Control characters (C0, DEL, C1) that must never reach a transcript row. */
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;
/** The same set collapsed as runs, for single-line text. */
const CONTROL_CHARS_RUN = /[\u0000-\u001f\u007f-\u009f]+/g;
/** The same set minus tab and newline, collapsed as runs, for text that keeps its lines. */
const CONTROL_CHARS_KEEP_NEWLINE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]+/g;

/** Replace every control character, newlines included, with a space. */
export function sanitize(text: string): string {
	return text.replace(CONTROL_CHARS, " ");
}

/** Single line: collapse a run of control characters (newlines included) to one space. */
export function sanitizeLine(text: unknown): string {
	return typeof text === "string" ? text.replace(CONTROL_CHARS_RUN, " ") : "";
}

/** Keep newlines, neutralize every other control character in each line. */
export function sanitizeLines(text: string): string[] {
	return text.split(/\r?\n/).map((line) => line.replace(CONTROL_CHARS_KEEP_NEWLINE, " "));
}

/** Collapse line breaks to ` ⏎ ` so a multi-line prompt fits on one row. */
export function singleLine(text: string): string {
	return text.replace(/\s*\n\s*/g, " ⏎ ");
}
