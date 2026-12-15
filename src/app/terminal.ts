// What the terminal sends that is not typing: mouse reports and replies to
// its own queries. They arrive through the same input as keys, so every
// handler checks here before treating input as text.

const MOUSE = /^\[<(\d+);\d+;\d+[mM]$/;
// The reply to the kitty keyboard query. Some terminals answer it late.
const KEYBOARD_REPLY = /^\[\?[\d;]*u$/;

export function isTerminalReport(input: string): boolean {
	return MOUSE.test(input) || KEYBOARD_REPLY.test(input);
}

/** -1 when the wheel turns up, 1 when it turns down, 0 for any other input. */
export function wheel(input: string): -1 | 0 | 1 {
	const match = MOUSE.exec(input);
	if (!match) return 0;
	// Shift, Alt and Ctrl add 4, 8 and 16 to the button code; the wheel is 64 and 65.
	const button = Number(match[1]) & ~(4 | 8 | 16);
	return button === 64 ? -1 : button === 65 ? 1 : 0;
}

// Button reports in SGR form, so the wheel scrolls the transcript. Holding
// Shift (Option in iTerm2) still selects text the usual way.
export const MOUSE_ON = '\x1b[?1000h\x1b[?1006h';
export const MOUSE_OFF = '\x1b[?1000l\x1b[?1006l';

/** Terminals known to support the kitty keyboard protocol, which reports Shift+Enter. */
export function kittyTerminal(env = process.env): boolean {
	return (
		env['TERM'] === 'xterm-kitty' ||
		Boolean(env['KITTY_WINDOW_ID']) ||
		['WezTerm', 'ghostty'].includes(env['TERM_PROGRAM'] ?? '')
	);
}
