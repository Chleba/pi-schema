import type { SchemaDecisionsSettings } from "./settings-schema.ts";

const PREFER_STRICT_TOOL_SAMPLING = { type: "json_schema", strict: "prefer" } as const;

export function areExperimentalFeaturesEnabled(): boolean {
	return process.env.PI_EXPERIMENTAL === "1";
}

/**
 * Whether schema-inspired decision tracking is active.
 * Precedence:
 * 1. Explicit `PI_SCHEMA_DECISIONS=0` disables it.
 * 2. Explicit `PI_SCHEMA_DECISIONS=1` or `PI_EXPERIMENTAL=1` enables it.
 * 3. `settings.json` `schemaDecisions.enabled` enables/disables it cleanly without env vars.
 */
export function isSchemaDecisionTrackingEnabled(settings?: SchemaDecisionsSettings): boolean {
	if (process.env.PI_SCHEMA_DECISIONS === "0") return false;
	if (process.env.PI_EXPERIMENTAL === "1" || process.env.PI_SCHEMA_DECISIONS === "1") return true;
	return settings?.enabled === true;
}

export function getExperimentalToolSampling() {
	return areExperimentalFeaturesEnabled() ? PREFER_STRICT_TOOL_SAMPLING : undefined;
}
