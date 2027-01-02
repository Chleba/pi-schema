import { foregroundAnsi, isAppleTerminalSession, rgbColor } from "@earendil-works/pi-tui";
import { theme } from "../theme/theme.ts";

const CORAL = rgbColor(228, 138, 122);
const BLUE = rgbColor(79, 142, 179);
const YELLOW = rgbColor(234, 182, 93);
const CRUST_TOP = rgbColor(224, 122, 68);
const CRUST = rgbColor(235, 160, 82);
const CRUMB = rgbColor(246, 211, 125);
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
 * The Chleba Research emblem: a toasted loaf slice framing `π`, 10 columns wide and 4 lines tall.
 *
 *     ╭─═══─╮
 *    ╱  ───  ╲
 *    │   π   │
 *    ╰───────╯
 */
export function chlebaResearchLogoLines(): [string, string, string, string] {
	const mode = theme.getColorMode();
	const fg = (color: typeof CRUST) => foregroundAnsi(color, mode);
	const line0 = `  ${fg(CRUST)}╭─${RESET}${fg(CRUST_TOP)}═══${RESET}${fg(CRUST)}─╮${RESET} `;
	const line1 = ` ${fg(CRUST)}╱${RESET}  ${fg(CRUMB)}───${RESET}  ${fg(CRUST)}╲${RESET}`;
	const line2 = ` ${fg(CRUST)}│${RESET}   ${theme.bold(theme.fg("accent", "π"))}   ${fg(CRUST)}│${RESET}`;
	const line3 = ` ${fg(CRUST)}╰───────╯${RESET}`;
	return [line0, line1, line2, line3];
}

/**
 * Format the Chleba Research brand title line: `CHLEBA RESEARCH  vX.Y.Z`.
 */
export function chlebaResearchTitle(version: string): string {
	return `${theme.bold(theme.fg("text", "CHLEBA"))} ${theme.bold(theme.fg("accent", "RESEARCH"))}  ${theme.fg("dim", `v${version}`)}`;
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
