import { existsSync, readdirSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";

import type { OrchRoleName } from "./config.ts";
import { resolveModelProfile } from "../pi-chleba-extensions/lib/model-profile-loader.ts";

export type OrchPromptRole = OrchRoleName | "prompt_rewriter";

export interface LoadPromptOptions {
	cwd?: string;
	model?: { provider: string; id: string };
	/** Explicit prompt set name (overrides model profile match unless `"auto"`). */
	promptSetOverride?: string;
	/** Template variables interpolated into `{{key}}` placeholders. */
	vars?: Record<string, string | number | undefined>;
}

export interface LoadedPromptResult {
	content: string;
	promptSet: string;
	sourcePath: string;
}

const EXTENSION_DIR = dirname(fileURLToPath(import.meta.url));
const BUNDLED_PROMPTS_DIR = join(EXTENSION_DIR, "prompts");
const MAX_INCLUDE_DEPTH = 6;

function roleToFileName(role: OrchPromptRole): string {
	switch (role) {
		case "smart_friend":
			return "smart-friend.md";
		case "prompt_rewriter":
			return "prompt-rewriter.md";
		default:
			return `${role}.md`;
	}
}

export function getUserPromptsRoot(): string {
	return join(getAgentDir(), "prompts");
}

export function getProjectPromptsRoot(cwd: string): string {
	return join(cwd, CONFIG_DIR_NAME, "prompts");
}

export function getOrchRolePromptPath(role: OrchPromptRole): string {
	return join(BUNDLED_PROMPTS_DIR, roleToFileName(role));
}

/** Discover all available prompt set names across user (`~/.pi/agent/prompts`) and project (`.pi/prompts`). */
export function listAvailablePromptSets(cwd?: string): string[] {
	const sets = new Set<string>();
	const roots = [getUserPromptsRoot(), ...(cwd ? [getProjectPromptsRoot(cwd)] : [])];
	for (const root of roots) {
		if (!existsSync(root)) continue;
		try {
			for (const entry of readdirSync(root, { withFileTypes: true })) {
				if (entry.isDirectory() && !entry.name.startsWith(".")) {
					sets.add(entry.name);
				}
			}
		} catch {
			// ignore unreadable dirs
		}
	}
	return [...sets].sort((a, b) => {
		if (a === "_base") return -1;
		if (b === "_base") return 1;
		return a.localeCompare(b);
	});
}

/** Resolve which prompt set name applies for the given model and optional override. */
export function resolvePromptSetName(options: Pick<LoadPromptOptions, "cwd" | "model" | "promptSetOverride"> = {}): string {
	const override = options.promptSetOverride?.trim();
	if (override && override !== "auto") {
		return override;
	}
	return resolveModelProfile(options.model, options.cwd).promptSet;
}

async function resolveIncludes(
	content: string,
	fromFile: string,
	visited: Set<string>,
	depth: number,
): Promise<string> {
	if (depth >= MAX_INCLUDE_DEPTH) return content;
	const includePattern = /\{\{include:([^}]+)\}\}/g;
	const matches = [...content.matchAll(includePattern)];
	if (matches.length === 0) return content;

	let result = content;
	for (const match of matches) {
		const rawTarget = match[1].trim();
		const targetPath = resolve(dirname(fromFile), rawTarget);
		if (visited.has(targetPath) || !existsSync(targetPath)) {
			result = result.replace(match[0], "");
			continue;
		}
		const nextVisited = new Set(visited);
		nextVisited.add(targetPath);
		const rawIncluded = await readFile(targetPath, "utf8");
		const resolvedIncluded = await resolveIncludes(rawIncluded, targetPath, nextVisited, depth + 1);
		result = result.replace(match[0], resolvedIncluded.trim());
	}
	return result;
}

function interpolateVars(content: string, vars?: Record<string, string | number | undefined>): string {
	if (!vars) return content;
	return content.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (full, key: string) => {
		const value = vars[key];
		return value !== undefined ? String(value) : full;
	});
}

/**
 * Load a role prompt with full resolution order:
 * 1. `<cwd>/.pi/prompts/<promptSet>/<role>.md`
 * 2. `~/.pi/agent/prompts/<promptSet>/<role>.md`
 * 3. `<cwd>/.pi/prompts/_base/<role>.md`
 * 4. `~/.pi/agent/prompts/_base/<role>.md`
 * 5. Extension-bundled fallback `pi-orch-extension/prompts/<role>.md`
 */
export async function loadOrchRolePromptDetailed(
	role: OrchPromptRole,
	options: LoadPromptOptions = {},
): Promise<LoadedPromptResult> {
	const fileName = roleToFileName(role);
	const promptSet = resolvePromptSetName(options);
	const candidates: Array<{ set: string; path: string }> = [];

	if (options.cwd) {
		candidates.push({ set: promptSet, path: join(getProjectPromptsRoot(options.cwd), promptSet, fileName) });
	}
	candidates.push({ set: promptSet, path: join(getUserPromptsRoot(), promptSet, fileName) });

	if (promptSet !== "_base") {
		if (options.cwd) {
			candidates.push({ set: "_base", path: join(getProjectPromptsRoot(options.cwd), "_base", fileName) });
		}
		candidates.push({ set: "_base", path: join(getUserPromptsRoot(), "_base", fileName) });
	}

	candidates.push({ set: "bundled", path: getOrchRolePromptPath(role) });

	for (const candidate of candidates) {
		if (!existsSync(candidate.path)) continue;
		const raw = await readFile(candidate.path, "utf8");
		const visited = new Set<string>([resolve(candidate.path)]);
		const expanded = await resolveIncludes(raw, candidate.path, visited, 0);
		const interpolated = interpolateVars(expanded, {
			modelId: options.model?.id ?? "unknown-model",
			promptSet,
			...options.vars,
		});
		return {
			content: interpolated.trim(),
			promptSet: candidate.set,
			sourcePath: candidate.path,
		};
	}

	throw new Error(`Failed to locate Orch ${role} prompt for promptSet="${promptSet}".`);
}

/** Backward-compatible loader returning just the resolved prompt string. */
export async function loadOrchRolePrompt(
	role: OrchPromptRole,
	options: LoadPromptOptions = {},
): Promise<string> {
	const loaded = await loadOrchRolePromptDetailed(role, options);
	return loaded.content;
}
