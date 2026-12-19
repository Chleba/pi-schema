/**
 * Syncs pi's light/dark theme with the active Omarchy theme.
 *
 * Omarchy light themes include:
 *   ~/.config/omarchy/current/theme/light.mode
 *
 * Defaults to the high-contrast `chleba-dark` / `chleba-light` themes
 * (override via PI_OMARCHY_DARK_THEME / PI_OMARCHY_LIGHT_THEME).
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const home = process.env.HOME ?? "";
const lightModePath = join(home, ".config/omarchy/current/theme/light.mode");

function omarchyPiTheme(): string {
	const lightTheme = process.env.PI_OMARCHY_LIGHT_THEME?.trim() || "chleba-light";
	const darkTheme = process.env.PI_OMARCHY_DARK_THEME?.trim() || "chleba-dark";
	return existsSync(lightModePath) ? lightTheme : darkTheme;
}

export default function (pi: ExtensionAPI) {
	let intervalId: ReturnType<typeof setInterval> | null = null;

	pi.on("session_start", (_event, ctx) => {
		let currentTheme = omarchyPiTheme();
		ctx.ui.setTheme(currentTheme);

		intervalId = setInterval(() => {
			const nextTheme = omarchyPiTheme();
			if (nextTheme !== currentTheme) {
				currentTheme = nextTheme;
				ctx.ui.setTheme(currentTheme);
			}
		}, 2000);
	});

	pi.on("session_shutdown", () => {
		if (intervalId) {
			clearInterval(intervalId);
			intervalId = null;
		}
	});
}
