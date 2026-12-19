import { describe, expect, it } from "vitest";
import { isSchemaDecisionTrackingEnabled } from "../src/core/experimental.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";

describe("ModelRuntime provider and model exclusion filters", () => {
	it("excludes disabledProviders from providers, getModels, getModel, and available snapshot", async () => {
		const runtime = await ModelRuntime.create({
			modelsPath: null,
			refreshOnCreate: false,
			disabledProviders: ["anthropic"],
		});

		expect(runtime.getProvider("anthropic")).toBeUndefined();
		expect(runtime.getProviders().some((p) => p.id === "anthropic")).toBe(false);
		expect(runtime.getModels("anthropic")).toHaveLength(0);
		expect(runtime.getModels().some((m) => m.provider === "anthropic")).toBe(false);
		expect(runtime.getAvailableSnapshot().some((m) => m.provider === "anthropic")).toBe(false);
		runtime.dispose();
	});

	it("excludes matching models across all providers using case-insensitive globs", async () => {
		const runtime = await ModelRuntime.create({
			modelsPath: null,
			refreshOnCreate: false,
			disabledProviders: ["anthropic"],
			excludedModels: ["anthropic/*", "*claude*"],
		});

		const allModels = runtime.getModels();
		expect(allModels.length).toBeGreaterThan(0);
		expect(allModels.some((m) => /claude/i.test(m.id))).toBe(false);
		expect(allModels.some((m) => m.provider === "anthropic")).toBe(false);
		runtime.dispose();
	});

	it("supports updating filters dynamically via setModelFilters", async () => {
		const runtime = await ModelRuntime.create({
			modelsPath: null,
			refreshOnCreate: false,
		});
		expect(runtime.getProvider("anthropic")).toBeDefined();

		runtime.setModelFilters({
			disabledProviders: ["anthropic"],
			excludedModels: ["*claude*"],
		});
		expect(runtime.getProvider("anthropic")).toBeUndefined();
		expect(runtime.getModels().some((m) => /claude/i.test(m.id))).toBe(false);
		runtime.dispose();
	});
});

describe("isSchemaDecisionTrackingEnabled with settings.json", () => {
	it("respects settings.schemaDecisions.enabled when env vars are unset", () => {
		const prevExp = process.env.PI_EXPERIMENTAL;
		const prevSchema = process.env.PI_SCHEMA_DECISIONS;
		delete process.env.PI_EXPERIMENTAL;
		delete process.env.PI_SCHEMA_DECISIONS;
		try {
			expect(isSchemaDecisionTrackingEnabled()).toBe(false);
			expect(isSchemaDecisionTrackingEnabled({ enabled: true })).toBe(true);
			expect(isSchemaDecisionTrackingEnabled({ enabled: false })).toBe(false);

			process.env.PI_SCHEMA_DECISIONS = "0";
			expect(isSchemaDecisionTrackingEnabled({ enabled: true })).toBe(false);
		} finally {
			if (prevExp === undefined) delete process.env.PI_EXPERIMENTAL;
			else process.env.PI_EXPERIMENTAL = prevExp;
			if (prevSchema === undefined) delete process.env.PI_SCHEMA_DECISIONS;
			else process.env.PI_SCHEMA_DECISIONS = prevSchema;
		}
	});
});
