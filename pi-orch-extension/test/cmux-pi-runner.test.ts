import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { buildPiCommand, waitForResultFile } from "../cmux-pi-runner.ts";

// buildPiCommand only reads role/model config for the command line, so a minimal fixture is enough.
const REQUEST = {
	role: "worker",
	label: "test",
	prompt: "task",
	cwd: "/tmp/some-cwd",
	configState: { merged: { roles: { worker: { provider: "test", model: "test-model" } } } },
} as unknown as Parameters<typeof buildPiCommand>[0];

let runDirCounter = 0;
const createdDirs: string[] = [];

afterAll(async () => {
	await Promise.all(createdDirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

async function makeRunDir(): Promise<string> {
	runDirCounter += 1;
	const dir = join(tmpdir(), `orch-pi-runner-test-${process.pid}-${runDirCounter}`);
	await mkdir(dir, { recursive: true });
	createdDirs.push(dir);
	return dir;
}

describe("buildPiCommand", () => {
	it("appends the exit-code marker write after the pi command line", () => {
		const exitCodeFile = join("/tmp", "run", "exit-code");
		const command = buildPiCommand(REQUEST, join("/tmp", "run", "prompt.md"), exitCodeFile);
		expect(command).toContain(`; printf '%s' "$?" > '${exitCodeFile}'`);
		expect(command.endsWith("\n")).toBe(true);
		expect(command).toContain("'pi' ");
	});
});

describe("waitForResultFile", () => {
	it("returns the trimmed result file content when present", async () => {
		const runDir = await makeRunDir();
		const resultFile = join(runDir, "result.md");
		await writeFile(resultFile, "  final answer  \n");
		const output = await waitForResultFile(resultFile, join(runDir, "exit-code"), 5000, undefined, async () => {});
		expect(output).toBe("final answer");
	});

	it("fails fast when the exit-code marker appears without a result file", async () => {
		const runDir = await makeRunDir();
		await writeFile(join(runDir, "exit-code"), "1");
		let onAbortCalled = false;
		await expect(
			waitForResultFile(join(runDir, "result.md"), join(runDir, "exit-code"), 5000, undefined, async () => {
				onAbortCalled = true;
			}),
		).rejects.toThrow(/exited \(code 1\) without writing a result file/);
		expect(onAbortCalled).toBe(false);
	});

	it("treats an empty marker as a death signal", async () => {
		const runDir = await makeRunDir();
		await writeFile(join(runDir, "exit-code"), "\n");
		await expect(
			waitForResultFile(join(runDir, "result.md"), join(runDir, "exit-code"), 5000, undefined, async () => {}),
		).rejects.toThrow(/exited \(code \?\) without writing a result file/);
	});

	it("aborts via the signal when nothing appears", async () => {
		const runDir = await makeRunDir();
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 50);
		await expect(
			waitForResultFile(join(runDir, "result.md"), join(runDir, "exit-code"), 60_000, controller.signal, async () => {}),
		).rejects.toThrow("Visible CMUX Pi sub-agent aborted.");
	});

	it("times out when neither result nor marker appears", async () => {
		const runDir = await makeRunDir();
		await expect(
			waitForResultFile(join(runDir, "result.md"), join(runDir, "exit-code"), 0, undefined, async () => {}),
		).rejects.toThrow(/did not write result file within 0s/);
	});
});
