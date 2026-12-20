import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { GLYPHS, ORCH_WIDGET_IDS } from "./constants.ts";
import type { OrchRuntimeState } from "./runtime.ts";

export const LOADING_VERBS: Array<[string, string]> = [
	["Brewing", "Brewed"],
	["Calculating", "Calculated"],
	["Cerebrating", "Cerebrated"],
	["Churning", "Churned"],
	["Coalescing", "Coalesced"],
	["Cogitating", "Cogitated"],
	["Computing", "Computed"],
	["Conjuring", "Conjured"],
	["Considering", "Considered"],
	["Constructing", "Constructed"],
	["Contemplating", "Contemplated"],
	["Crafting", "Crafted"],
	["Crunching", "Crunched"],
	["Deliberating", "Deliberated"],
	["Determining", "Determined"],
	["Distilling", "Distilled"],
	["Effecting", "Effected"],
	["Finagling", "Finagled"],
	["Forging", "Forged"],
	["Generating", "Generated"],
	["Hatching", "Hatched"],
	["Herding", "Herded"],
	["Honking", "Honked"],
	["Hustling", "Hustled"],
	["Ideating", "Ideated"],
	["Incubating", "Incubated"],
	["Inferring", "Inferred"],
	["Manifesting", "Manifested"],
	["Marinating", "Marinated"],
	["Meandering", "Meandered"],
	["Moseying", "Moseyed"],
	["Mulling", "Mulled"],
	["Musing", "Mused"],
	["Noodling", "Noodled"],
	["Percolating", "Percolated"],
	["Philosophising", "Philosophised"],
	["Polishing", "Polished"],
	["Pondering", "Pondered"],
	["Processing", "Processed"],
	["Puttering", "Puttered"],
	["Puzzling", "Puzzled"],
	["Reticulating", "Reticulated"],
	["Ruminating", "Ruminated"],
	["Schlepping", "Schlepped"],
	["Shucking", "Shucked"],
	["Simmering", "Simmered"],
	["Sleuthing", "Sleuthed"],
	["Smooshing", "Smooshed"],
	["Spinning", "Spun"],
	["Stewing", "Stewed"],
	["Sussing", "Sussed"],
	["Synthesizing", "Synthesized"],
	["Thinking", "Thought"],
	["Tinkering", "Tinkered"],
	["Transmuting", "Transmuted"],
	["Unfurling", "Unfurled"],
	["Vibing", "Vibed"],
	["Wandering", "Wandered"],
	["Whirring", "Whirred"],
	["Whisking", "Whisked"],
	["Wibbling", "Wibbled"],
	["Wrangling", "Wrangled"],
];

export const SPINNER_FRAME_MS = 180;
export const VERB_ROTATE_MS = 2000;

export function formatElapsed(ms: number): string {
	const seconds = Math.floor(ms / 1000);
	if (seconds < 60) {
		return `${seconds}s`;
	}
	const minutes = Math.floor(seconds / 60);
	const remainingSeconds = seconds % 60;
	if (minutes < 60) {
		return remainingSeconds > 0 ? `${minutes}m ${remainingSeconds}s` : `${minutes}m`;
	}
	const hours = Math.floor(minutes / 60);
	const remainingMinutes = minutes % 60;
	return remainingMinutes > 0 ? `${hours}h ${remainingMinutes}m` : `${hours}h`;
}

export function getLoadingVerbIndex(elapsed: number, startVerbIndex: number): number {
	return (startVerbIndex + Math.floor(elapsed / VERB_ROTATE_MS)) % LOADING_VERBS.length;
}

export function renderLoadingLine(elapsed: number, startVerbIndex: number, theme: LoadingTheme): string {
	const frame = GLYPHS.spinner[Math.floor(Date.now() / SPINNER_FRAME_MS) % GLYPHS.spinner.length] ?? GLYPHS.spinner[0];
	const verbIndex = getLoadingVerbIndex(elapsed, startVerbIndex);
	const verb = LOADING_VERBS[verbIndex]?.[0] ?? LOADING_VERBS[0][0];
	return [
		theme.fg("accent", frame),
		" ",
		theme.fg("muted", `${verb}${GLYPHS.ellipsis}`),
		" ",
		theme.fg("dim", formatElapsed(elapsed)),
	].join("");
}

export function registerOrchLoadingIndicator(pi: ExtensionAPI, state: OrchRuntimeState): void {
	let activeTimer: ReturnType<typeof setInterval> | undefined;

	const stopTimer = (ctx?: ExtensionContext): void => {
		if (activeTimer) {
			clearInterval(activeTimer);
			activeTimer = undefined;
		}
		if (ctx?.hasUI) {
			ctx.ui.setWidget(ORCH_WIDGET_IDS.loadingIndicator, undefined);
			ctx.ui.setWorkingMessage();
		}
	};

	// Drive Pi's single built-in working indicator with rotating verbs + elapsed
	// time instead of mounting a duplicate second spinner widget below it.
	pi.on("turn_start", async (_event, ctx) => {
		if (!ctx.hasUI) {
			return;
		}
		stopTimer(ctx);

		const startedAt = Date.now();
		const startVerbIndex = Math.floor(Math.random() * LOADING_VERBS.length);
		const updateWorkingMessage = (): void => {
			if (state.footer.toolActive) {
				ctx.ui.setWorkingMessage();
				return;
			}
			const elapsed = Date.now() - startedAt;
			const verbIndex = getLoadingVerbIndex(elapsed, startVerbIndex);
			const verb = LOADING_VERBS[verbIndex]?.[0] ?? LOADING_VERBS[0][0];
			ctx.ui.setWorkingMessage(`${verb}${GLYPHS.ellipsis} ${formatElapsed(elapsed)}`);
		};

		updateWorkingMessage();
		activeTimer = setInterval(updateWorkingMessage, 1000);
	});

	pi.on("turn_end", async (_event, ctx) => {
		stopTimer(ctx);
	});

	pi.on("session_shutdown", async (_event, ctx) => {
		stopTimer(ctx);
	});
}

type LoadingTheme = ExtensionContext["ui"]["theme"];
