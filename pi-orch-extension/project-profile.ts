/**
 * Per-project presets & automatic fast static-check detection (`<cwd>/.pi/project.json`).
 *
 * Enables:
 * - Zero-config "free planning" / deterministic certify checks (`cargo check`,
 *   `tsc --noEmit`, `go vet`, `py_compile`) attached automatically to workers when
 *   no explicit `verifyCommand` is passed (opt out with `verifyCommand: "none"` or
 *   `autoVerify: false`).
 * - Per-project prompt set pinning, worker isolation override (`worktree` vs `shared-cwd`),
 *   short coding conventions injected into main & workers, and recommended skills.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";

import type { OrchWorkerIsolation } from "./config.ts";

export interface ProjectProfileFile {
	name?: string;
	promptSet?: string;
	workerIsolation?: OrchWorkerIsolation;
	autoVerify?: boolean;
	verifyCommand?: string;
	verifyByExt?: Record<string, string>;
	conventions?: string[];
	skills?: string[];
}

export interface ResolvedProjectProfile {
	exists: boolean;
	path: string;
	name: string;
	promptSet?: string;
	workerIsolation?: OrchWorkerIsolation;
	autoVerify: boolean;
	verifyCommand?: string;
	verifyByExt: Record<string, string>;
	conventions: string[];
	skills: string[];
	detectedKind: "rust" | "typescript" | "go" | "python" | "generic";
}

interface CachedProjectProfile {
	mtimeMs: number;
	raw: ProjectProfileFile;
}

const cache = new Map<string, CachedProjectProfile>();

export function getProjectProfilePath(cwd: string): string {
	return join(cwd, ".pi", "project.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function detectProjectKind(cwd: string): { kind: ResolvedProjectProfile["detectedKind"]; defaultVerify?: string } {
	if (existsSync(join(cwd, "Cargo.toml"))) {
		return { kind: "rust", defaultVerify: "cargo check --quiet" };
	}
	if (existsSync(join(cwd, "go.mod"))) {
		return { kind: "go", defaultVerify: "go vet ./..." };
	}
	if (existsSync(join(cwd, "tsconfig.json"))) {
		const localTsc = join(cwd, "node_modules", ".bin", "tsc");
		if (existsSync(localTsc)) {
			return { kind: "typescript", defaultVerify: "./node_modules/.bin/tsc --noEmit" };
		}
		return { kind: "typescript" };
	}
	if (existsSync(join(cwd, "pyproject.toml")) || existsSync(join(cwd, "setup.py"))) {
		return { kind: "python" };
	}
	return { kind: "generic" };
}

function readRawProjectProfile(filePath: string): ProjectProfileFile | undefined {
	if (!existsSync(filePath)) {
		cache.delete(filePath);
		return undefined;
	}
	try {
		const stat = statSync(filePath);
		const cached = cache.get(filePath);
		if (cached && cached.mtimeMs === stat.mtimeMs) {
			return cached.raw;
		}
		const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
		if (!isRecord(parsed)) return undefined;
		const raw = parsed as ProjectProfileFile;
		cache.set(filePath, { mtimeMs: stat.mtimeMs, raw });
		return raw;
	} catch {
		return undefined;
	}
}

/** Load `<cwd>/.pi/project.json` merged with auto-detected language defaults. */
export function loadProjectProfile(cwd: string): ResolvedProjectProfile {
	const filePath = getProjectProfilePath(cwd);
	const raw = readRawProjectProfile(filePath);
	const detected = detectProjectKind(cwd);

	const verifyByExt: Record<string, string> = {};
	if (isRecord(raw?.verifyByExt)) {
		for (const [ext, cmd] of Object.entries(raw.verifyByExt)) {
			if (typeof cmd === "string" && cmd.trim()) {
				const normalizedExt = ext.startsWith(".") ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
				verifyByExt[normalizedExt] = cmd.trim();
			}
		}
	}

	const conventions = Array.isArray(raw?.conventions)
		? raw.conventions.filter((c): c is string => typeof c === "string" && c.trim().length > 0).map((c) => c.trim())
		: [];
	const skills = Array.isArray(raw?.skills)
		? raw.skills.filter((s): s is string => typeof s === "string" && s.trim().length > 0).map((s) => s.trim())
		: [];

	const workerIsolation =
		raw?.workerIsolation === "worktree" || raw?.workerIsolation === "shared-cwd" ? raw.workerIsolation : undefined;

	const promptSet = typeof raw?.promptSet === "string" && raw.promptSet.trim() ? raw.promptSet.trim() : undefined;
	const verifyCommand =
		typeof raw?.verifyCommand === "string" && raw.verifyCommand.trim()
			? raw.verifyCommand.trim()
			: detected.defaultVerify;

	return {
		exists: raw !== undefined,
		path: filePath,
		name: typeof raw?.name === "string" && raw.name.trim() ? raw.name.trim() : basename(cwd),
		promptSet,
		workerIsolation,
		autoVerify: raw?.autoVerify ?? true,
		verifyCommand,
		verifyByExt,
		conventions,
		skills,
		detectedKind: detected.kind,
	};
}

/**
 * Resolve the deterministic verification command for a worker task.
 * Precedence:
 * 1. Explicit `verifyCommand` on spawn (`"none"` disables verification for that task).
 * 2. Matching extension rule in `.pi/project.json` `verifyByExt`.
 * 3. `.pi/project.json` `verifyCommand` or auto-detected static check (when `autoVerify` is on).
 * 4. Python per-file `py_compile` fallback when Python paths are declared.
 */
export function resolveAutoVerifyCommand(
	cwd: string,
	paths: readonly string[] = [],
	explicitVerifyCommand?: string,
): string | undefined {
	const explicit = explicitVerifyCommand?.trim();
	if (explicit) {
		return explicit.toLowerCase() === "none" ? undefined : explicit;
	}

	const profile = loadProjectProfile(cwd);
	if (!profile.autoVerify) return undefined;

	// Extension-specific check when paths are known
	if (paths.length > 0 && Object.keys(profile.verifyByExt).length > 0) {
		for (const p of paths) {
			const ext = extname(p).toLowerCase();
			if (ext && profile.verifyByExt[ext]) {
				return profile.verifyByExt[ext];
			}
		}
	}

	if (profile.verifyCommand) {
		return profile.verifyCommand;
	}

	if (profile.detectedKind === "python") {
		const pyFiles = paths.filter((p) => p.endsWith(".py") && existsSync(join(cwd, p)));
		if (pyFiles.length > 0) {
			const quoted = pyFiles.map((p) => `'${p.replace(/'/g, "'\\''")}'`).join(" ");
			return `python3 -m py_compile ${quoted}`;
		}
	}

	return undefined;
}

/** Format `.pi/project.json` conventions and recommended skills for prompt injection. */
export function formatProjectConventionsSection(cwd: string): string {
	const profile = loadProjectProfile(cwd);
	if (profile.conventions.length === 0 && profile.skills.length === 0 && !profile.verifyCommand) {
		return "";
	}
	const lines: string[] = [`## Project Profile (${profile.name} · ${profile.detectedKind})`];
	if (profile.verifyCommand && profile.autoVerify) {
		lines.push(`- Default auto-certify check: \`${profile.verifyCommand}\` (runs automatically on workers unless overridden or \`verifyCommand: "none"\`).`);
	}
	if (profile.skills.length > 0) {
		lines.push(`- Recommended project skills: ${profile.skills.join(", ")}`);
	}
	if (profile.conventions.length > 0) {
		lines.push("- Project conventions:");
		for (const conv of profile.conventions) {
			lines.push(`  - ${conv}`);
		}
	}
	return lines.join("\n");
}

/** Create `<cwd>/.pi/project.json` pre-filled with auto-detected defaults. */
export async function scaffoldProjectProfile(
	cwd: string,
	force = false,
): Promise<{ path: string; written: boolean; profile: ProjectProfileFile }> {
	const filePath = getProjectProfilePath(cwd);
	const detected = detectProjectKind(cwd);
	const profile: ProjectProfileFile = {
		name: basename(cwd),
		autoVerify: true,
		...(detected.defaultVerify ? { verifyCommand: detected.defaultVerify } : {}),
		conventions: [],
		skills: [],
	};
	if (existsSync(filePath) && !force) {
		return { path: filePath, written: false, profile };
	}
	await mkdir(dirname(filePath), { recursive: true });
	await writeFile(filePath, `${JSON.stringify(profile, null, 2)}\n`, "utf8");
	cache.delete(filePath);
	return { path: filePath, written: true, profile };
}
