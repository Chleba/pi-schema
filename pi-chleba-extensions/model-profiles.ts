/**
 * Unified model-profiles extension for pi-chleba.
 *
 * Replaces the old `model-params.ts` + `sampling-params.ts` pair with one live
 * config (`~/.pi/agent/model-profiles.json`, merged with `<cwd>/.pi/model-profiles.json`):
 * - Applies per-model & per-thinking-level sampling parameters (including `min_p`,
 *   `temperature`, `top_p`, `top_k`, penalties) on outgoing requests.
 * - Exposes `/profile` to inspect the active model's resolved prompt set, sampling,
 *   effort policy, and prompt-rewriter settings.
 * - Exposes `/params` as a fast CLI shortcut to view or tweak sampling params in
 *   `~/.pi/agent/model-profiles.json`.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	applyProfileSamplingToPayload,
	type EffortLevel,
	getUserModelProfilesPath,
	loadModelProfilesConfig,
	resolveEffectiveSamplingParams,
	resolveModelProfile,
	saveUserModelProfilesConfig,
} from "./lib/model-profile-loader.ts";

export default function modelProfilesExtension(pi: ExtensionAPI): void {
	pi.on("before_provider_request", (event, ctx) => {
		const model = ctx.model;
		if (!model) return;
		const profile = resolveModelProfile(model, ctx.cwd);
		const thinkingLevel = pi.getThinkingLevel() as EffortLevel | undefined;
		const effective = resolveEffectiveSamplingParams(profile, thinkingLevel);
		applyProfileSamplingToPayload(event.payload, model.api, effective);
	});

	pi.registerCommand("profile", {
		description: "Show active model's resolved profile (prompt set, sampling, effort policy, prompt rewriter)",
		handler: async (_args, ctx) => {
			const model = ctx.model;
			const profile = resolveModelProfile(model, ctx.cwd);
			const thinkingLevel = pi.getThinkingLevel() as EffortLevel | undefined;
			const effectiveSampling = resolveEffectiveSamplingParams(profile, thinkingLevel);

			const samplingEntries = Object.entries(effectiveSampling);
			const samplingLine =
				samplingEntries.length > 0
					? samplingEntries.map(([k, v]) => `${k}=${v}`).join(", ")
					: "(provider defaults)";

			const roleEffort = Object.entries(profile.effortPolicy.byRole)
				.map(([role, eff]) => `${role}=${eff}`)
				.join(", ");

			const lines = [
				`Model: ${model ? `${model.provider}/${model.id}` : "(none)"}`,
				`Profile: ${profile.profileName}`,
				`Prompt set: ${profile.promptSet}`,
				`Sampling: ${samplingLine}`,
				`Effort tiers: quick=${profile.effortPolicy.quick}, standard=${profile.effortPolicy.standard}, complex=${profile.effortPolicy.complex}`,
				`Role effort: ${roleEffort}`,
				`Prompt rewriter: mode=${profile.promptRewriter.mode}, effort=${profile.promptRewriter.rewriterEffort}, selfPrepareAgents=${profile.promptRewriter.selfPrepareAgentTasks}`,
				`Config: ${getUserModelProfilesPath()}`,
			];
			if (profile.notes) {
				lines.push(`Notes: ${profile.notes}`);
			}
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	pi.registerCommand("params", {
		description: "View or update sampling parameters (temperature, top_p, min_p, etc.) in model-profiles.json",
		getArgumentCompletions: (prefix: string) => {
			const keys = [
				"temperature",
				"top_p",
				"min_p",
				"top_k",
				"presence_penalty",
				"frequency_penalty",
				"repetition_penalty",
				"reset",
			];
			const filtered = keys.filter((k) => k.startsWith(prefix)).map((k) => ({ value: k, label: k }));
			return filtered.length > 0 ? filtered : null;
		},
		handler: async (args, ctx) => {
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const model = ctx.model;
			const profile = resolveModelProfile(model, ctx.cwd);

			if (parts.length === 0) {
				const effective = resolveEffectiveSamplingParams(profile, pi.getThinkingLevel() as EffortLevel | undefined);
				const entries = Object.entries(effective);
				const body =
					entries.length > 0 ? entries.map(([k, v]) => `  ${k}: ${v}`).join("\n") : "  (provider defaults)";
				ctx.ui.notify(
					`Sampling params for ${model?.id ?? "(none)"} [profile: ${profile.profileName}]:\n${body}\n\nConfig: ${getUserModelProfilesPath()}`,
					"info",
				);
				return;
			}

			const config = loadModelProfilesConfig();

			if (parts[0] === "reset") {
				if (parts[1] && config.profiles?.[parts[1]]) {
					delete config.profiles[parts[1]].samplingParams;
					saveUserModelProfilesConfig(config);
					ctx.ui.notify(`Cleared samplingParams for profile "${parts[1]}".`, "info");
					return;
				}
				delete config.defaultSamplingParams;
				saveUserModelProfilesConfig(config);
				ctx.ui.notify("Cleared defaultSamplingParams.", "info");
				return;
			}

			if (parts.length === 2) {
				const [key, raw] = parts;
				const parsed = Number(raw);
				if (!Number.isFinite(parsed)) {
					ctx.ui.notify(`Sampling parameter "${key}" must be a finite number (got "${raw}").`, "warning");
					return;
				}
				if (profile.profileName !== "default" && config.profiles?.[profile.profileName]) {
					config.profiles[profile.profileName].samplingParams = {
						...config.profiles[profile.profileName].samplingParams,
						[key]: parsed,
					};
					saveUserModelProfilesConfig(config);
					ctx.ui.notify(`Set ${profile.profileName}.${key} = ${parsed}`, "info");
				} else {
					config.defaultSamplingParams = { ...config.defaultSamplingParams, [key]: parsed };
					saveUserModelProfilesConfig(config);
					ctx.ui.notify(`Set default ${key} = ${parsed}`, "info");
				}
				return;
			}

			if (parts.length === 3) {
				const [profileName, key, raw] = parts;
				const parsed = Number(raw);
				if (!Number.isFinite(parsed)) {
					ctx.ui.notify(`Sampling parameter "${key}" must be a finite number (got "${raw}").`, "warning");
					return;
				}
				config.profiles = config.profiles ?? {};
				config.profiles[profileName] = config.profiles[profileName] ?? { match: [`${profileName}*`] };
				config.profiles[profileName].samplingParams = {
					...config.profiles[profileName].samplingParams,
					[key]: parsed,
				};
				saveUserModelProfilesConfig(config);
				ctx.ui.notify(`Set ${profileName}.${key} = ${parsed}`, "info");
				return;
			}

			ctx.ui.notify(
				[
					"Usage:",
					"  /params                           — show effective sampling params",
					"  /params <key> <number>            — set on active profile (or default)",
					"  /params <profile> <key> <number>  — set on named profile",
					"  /params reset [profile]           — clear default or profile sampling params",
				].join("\n"),
				"warning",
			);
		},
	});
}
