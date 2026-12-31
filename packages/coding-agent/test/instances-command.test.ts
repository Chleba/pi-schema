import { describe, expect, it } from "vitest";
import { formatInstancesPlain, isInstancesSubcommand, parseInstancesArgs } from "../src/cli/instances-command.ts";
import type { LiveInstance } from "../src/core/instance-registry.ts";

describe("instances-command", () => {
	it("recognizes instances and ps subcommands and parses flags", () => {
		expect(isInstancesSubcommand(["instances"])).toBe(true);
		expect(isInstancesSubcommand(["ps", "--json"])).toBe(true);
		expect(isInstancesSubcommand(["list"])).toBe(false);

		expect(parseInstancesArgs(["--json", "--active"])).toEqual({
			help: false,
			json: true,
			plain: false,
			filter: "active",
		});
		expect(parseInstancesArgs(["--plain", "--group", "project"])).toEqual({
			help: false,
			json: false,
			plain: true,
			filter: "all",
			groupMode: "project",
		});
		expect(parseInstancesArgs(["--group", "invalid"]).error).toContain("--group");
		expect(parseInstancesArgs(["--bogus"]).error).toContain("--bogus");
	});

	it("formats plain tree output grouped by tmux session", () => {
		const instances: LiveInstance[] = [
			{
				version: 1,
				pid: 3001,
				app: "pi",
				mode: "interactive",
				cwd: "/work/gateway",
				sessionId: "s1",
				sessionName: "Routing fix",
				model: { provider: "openai", id: "gpt-5.4" },
				thinkingLevel: "medium",
				state: "working",
				currentTool: "edit: src/router.ts",
				activeToolCount: 1,
				startedAt: 1000,
				stateChangedAt: 5000,
				updatedAt: 5000,
				tmux: { paneId: "%1", sessionName: "infra", windowIndex: 0, windowName: "gw", paneIndex: 1 },
			},
		];

		const output = formatInstancesPlain(instances, { now: 17_000 });
		expect(output).toContain("infra (1 working)");
		expect(output).toContain("└─ 0:1  ● working  openai/gpt-5.4 [medium]  12s");
		expect(output).toContain("edit: src/router.ts");
		expect(output).toContain("Routing fix");
	});
});
