/**
 * Shared World Model artifact (Schema P2) for Orch v2.
 *
 * Maintains a compact, bounded markdown file at `<cwd>/.pi/orch/world-model.md`
 * with three sections:
 * - `Verified Facts` — confirmed file paths, symbols, commands, and behaviors
 * - `Active Invariants` — constraints that all workers must respect
 * - `Ruled-Out Hypotheses` — failed assumptions from Schema revisions so sibling
 *   agents never repeat the same broken mental model
 *
 * Writes are serialized through an in-process mutex so concurrent agents never
 * lose updates or corrupt the file.
 */
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export type WorldModelSection = "verified_facts" | "active_invariants" | "ruled_out";

const SECTION_HEADINGS: Record<WorldModelSection, string> = {
	verified_facts: "## Verified Facts",
	active_invariants: "## Active Invariants",
	ruled_out: "## Ruled-Out Hypotheses",
};

const MAX_ENTRIES_PER_SECTION = 30;
const MAX_PROMPT_CHARS = 3500;

const writeQueues = new Map<string, Promise<void>>();

export function getWorldModelPath(cwd: string): string {
	return join(cwd, ".pi", "orch", "world-model.md");
}

function defaultWorldModelContent(): string {
	return [
		"# Shared World Model",
		"",
		SECTION_HEADINGS.verified_facts,
		"",
		SECTION_HEADINGS.active_invariants,
		"",
		SECTION_HEADINGS.ruled_out,
		"",
	].join("\n");
}

function parseSections(raw: string): Record<WorldModelSection, string[]> {
	const result: Record<WorldModelSection, string[]> = {
		verified_facts: [],
		active_invariants: [],
		ruled_out: [],
	};
	let current: WorldModelSection | undefined;
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (trimmed === SECTION_HEADINGS.verified_facts) {
			current = "verified_facts";
			continue;
		}
		if (trimmed === SECTION_HEADINGS.active_invariants) {
			current = "active_invariants";
			continue;
		}
		if (trimmed === SECTION_HEADINGS.ruled_out) {
			current = "ruled_out";
			continue;
		}
		if (current && trimmed.startsWith("- ")) {
			result[current].push(trimmed.slice(2).trim());
		}
	}
	return result;
}

function renderSections(sections: Record<WorldModelSection, string[]>): string {
	const formatList = (items: string[]): string[] =>
		items.length > 0 ? items.map((item) => `- ${item}`) : [];

	return [
		"# Shared World Model",
		"",
		SECTION_HEADINGS.verified_facts,
		...formatList(sections.verified_facts),
		"",
		SECTION_HEADINGS.active_invariants,
		...formatList(sections.active_invariants),
		"",
		SECTION_HEADINGS.ruled_out,
		...formatList(sections.ruled_out),
		"",
	].join("\n");
}

function normalizeForDedup(entry: string): string {
	return entry
		.toLowerCase()
		.replace(/^\[[^\]]+\]\s*/, "")
		.replace(/\s+/g, " ")
		.trim();
}

/** Read the current shared world model content, or empty string if absent. */
export async function readWorldModel(cwd: string): Promise<string> {
	const filePath = getWorldModelPath(cwd);
	if (!existsSync(filePath)) return "";
	try {
		return (await readFile(filePath, "utf8")).trim();
	} catch {
		return "";
	}
}

/** Append a deduplicated entry to a world-model section safely across concurrent agents. */
export async function appendWorldModelEntry(
	cwd: string,
	section: WorldModelSection,
	entry: string,
	sourceAgentId: string,
): Promise<{ path: string; added: boolean }> {
	const filePath = getWorldModelPath(cwd);
	const clean = entry.replace(/\s+/g, " ").trim().slice(0, 280);
	if (!clean) return { path: filePath, added: false };

	const previous = writeQueues.get(filePath) ?? Promise.resolve();
	let added = false;

	const next = previous
		.catch(() => {})
		.then(async () => {
			const existing = existsSync(filePath)
				? await readFile(filePath, "utf8")
				: defaultWorldModelContent();
			const sections = parseSections(existing);
			const key = normalizeForDedup(clean);
			const alreadyPresent = sections[section].some((item) => normalizeForDedup(item) === key);
			if (!alreadyPresent) {
				sections[section].push(`[${sourceAgentId}] ${clean}`);
				if (sections[section].length > MAX_ENTRIES_PER_SECTION) {
					sections[section].splice(0, sections[section].length - MAX_ENTRIES_PER_SECTION);
				}
				await mkdir(dirname(filePath), { recursive: true });
				await writeFile(filePath, renderSections(sections), "utf8");
				added = true;
			}
		});

	writeQueues.set(filePath, next);
	await next;
	return { path: filePath, added };
}

/** Format a compact prompt section for newly spawned sub-agents, or empty string if no entries exist. */
export async function formatWorldModelPromptSection(cwd: string): Promise<string> {
	const raw = await readWorldModel(cwd);
	if (!raw) return "";
	const sections = parseSections(raw);
	const total =
		sections.verified_facts.length + sections.active_invariants.length + sections.ruled_out.length;
	if (total === 0) return "";
	const clipped = raw.length > MAX_PROMPT_CHARS ? `${raw.slice(0, MAX_PROMPT_CHARS)}\n...(truncated)` : raw;
	return [
		"## Shared World Model (.pi/orch/world-model.md)",
		"Verified facts, active invariants, and ruled-out hypotheses from this session. Trust these before re-discovering or repeating ruled-out approaches:",
		"",
		clipped,
	].join("\n");
}
