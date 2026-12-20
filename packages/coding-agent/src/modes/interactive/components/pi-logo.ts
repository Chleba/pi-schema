import { foregroundAnsi, isAppleTerminalSession, rgbColor } from "@earendil-works/pi-tui";
import { theme } from "../theme/theme.ts";

const CORAL = rgbColor(228, 138, 122);
const BLUE = rgbColor(79, 142, 179);
const YELLOW = rgbColor(234, 182, 93);
const RESET = "\x1b[0m";

/**
 * The breadPi logo: a piece of toast, 5 columns wide and 2 lines tall, in plain ASCII:
 *
 *   .-=-.   crust, in coral
 *   |___|   body and bottom edge, in blue and yellow
 *
 * The brand colors stay fixed across themes; they follow the terminal's color mode.
 */
export function piLogoLines(): [string, string] {
	const mode = theme.getColorMode();
	const fg = (color: typeof CORAL) => foregroundAnsi(color, mode);
	const top = `${fg(CORAL)}.-=-.${RESET}`;
	const bottom = `${fg(BLUE)}|${RESET}${fg(YELLOW)}___${RESET}${fg(BLUE)}|${RESET}`;
	return [top, bottom];
}

/**
 * Whether the terminal renders the toast logo correctly. Apple Terminal draws gaps between rows and
 * misaligns the ASCII art, so it gets the text wordmark instead.
 */
export function supportsPiLogo(): boolean {
	return !isAppleTerminalSession();
}

/** Plain-ASCII fallback for the logo: a small piece of toast crust in the logo's coral. */
export function piWordmark(): string {
	const mode = theme.getColorMode();
	return `${foregroundAnsi(CORAL, mode)}.-=-.${RESET}`;
}
