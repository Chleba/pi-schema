/**
 * Typed Direct Inter-Agent Message Bus (`AgentBus`) for Orch v2.
 *
 * Enables Antigravity-CLI-style non-blocking reactive orchestration:
 * - Parent <-> child messaging (`main` <-> any sub-agent)
 * - Direct peer-to-peer messaging (`agentA` <-> `agentB`) with generous configurable
 *   caps (`maxPeerMessagesPerAgent`, default 12) + duplicate/ping-pong loop detection
 * - Burst coalescing for non-urgent arrivals destined for `main` (`wakeupCoalesceMs`,
 *   default 350ms), with immediate flush for questions and escalations
 * - Reactive main-agent wakeup via `pi.sendMessage(..., { triggerTurn: true })`
 * - Append-only audit log at `<cwd>/.pi/orch/runs/<bootId>/bus.jsonl`
 */
import { appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";

export type AgentMailKind =
	| "task"
	| "question"
	| "reply"
	| "update"
	| "steer"
	| "completed"
	| "failed"
	| "stalled"
	| "escalated";

export interface AgentMail {
	id: string;
	from: string;
	to: string;
	kind: AgentMailKind;
	body: string;
	timestamp: number;
	metadata?: {
		role?: string;
		modelId?: string;
		effort?: string;
		elapsedMs?: number;
		toolCalls?: number;
		verified?: boolean;
		filesTouched?: string[];
	};
}

export interface AgentBusOptions {
	/** Max peer-to-peer messages one agent may send (default 12). */
	maxPeerMessagesPerAgent?: number;
	/** Coalescing window (ms) for non-urgent main wakeups (default 350). */
	wakeupCoalesceMs?: number;
	/** Callback delivering a coalesced wakeup digest to the main agent session. */
	onWakeMain: (envelopes: AgentMail[], urgent: boolean) => void;
	/** Callback delivering a direct message to a named sub-agent actor. */
	onDeliverToAgent: (envelope: AgentMail) => Promise<{ delivered: boolean; reason?: string }>;
	/** Optional audit callback invoked on every sent envelope (e.g., to update live dashboard). */
	onMailLogged?: (envelope: AgentMail) => void;
	/** Optional JSONL log file path for bus persistence. */
	logFilePath?: string;
}

export interface SendMailResult {
	ok: boolean;
	id?: string;
	reason?: string;
}

const DEFAULT_MAX_PEER_MESSAGES = 12;
const DEFAULT_WAKEUP_COALESCE_MS = 350;

export class AgentBus {
	private seq = 0;
	private readonly history: AgentMail[] = [];
	private readonly peerSendCount = new Map<string, number>();
	private readonly recentSignatures = new Map<string, number>();
	private readonly pendingMainMail: AgentMail[] = [];
	private coalesceTimer: ReturnType<typeof setTimeout> | null = null;
	private disposed = false;

	private readonly maxPeerMessages: number;
	private readonly wakeupCoalesceMs: number;
	private readonly onWakeMain: AgentBusOptions["onWakeMain"];
	private readonly onDeliverToAgent: AgentBusOptions["onDeliverToAgent"];
	private readonly onMailLogged?: AgentBusOptions["onMailLogged"];
	private readonly logFilePath?: string;
	private logDirReady = false;

	constructor(options: AgentBusOptions) {
		this.maxPeerMessages = options.maxPeerMessagesPerAgent ?? DEFAULT_MAX_PEER_MESSAGES;
		this.wakeupCoalesceMs = options.wakeupCoalesceMs ?? DEFAULT_WAKEUP_COALESCE_MS;
		this.onWakeMain = options.onWakeMain;
		this.onDeliverToAgent = options.onDeliverToAgent;
		this.onMailLogged = options.onMailLogged;
		this.logFilePath = options.logFilePath;
	}

	/** Send a typed mail envelope to `"main"` or a named sibling agent. */
	async send(input: Omit<AgentMail, "id" | "timestamp">): Promise<SendMailResult> {
		if (this.disposed) {
			return { ok: false, reason: "AgentBus is shut down." };
		}

		const from = input.from.trim();
		const to = input.to.trim();
		const body = input.body.trim();
		if (!from || !to || !body) {
			return { ok: false, reason: "Mail requires non-empty from, to, and body." };
		}
		if (from === to) {
			return { ok: false, reason: `Agent "${from}" cannot message itself.` };
		}

		const isPeer = from !== "main" && to !== "main";
		if (isPeer) {
			const sent = this.peerSendCount.get(from) ?? 0;
			if (sent >= this.maxPeerMessages) {
				return {
					ok: false,
					reason: `Peer message cap reached for "${from}" (${this.maxPeerMessages} messages). Report to "main" instead.`,
				};
			}

			// Duplicate/loop detection: block identical repeated peer messages within 60s
			const sig = `${from}->${to}:${body.toLowerCase().replace(/\s+/g, " ").slice(0, 140)}`;
			const prevTime = this.recentSignatures.get(sig);
			const now = Date.now();
			if (prevTime !== undefined && now - prevTime < 60_000) {
				return {
					ok: false,
					reason: `Duplicate peer message suppressed (${from} -> ${to}). Only message again with new information.`,
				};
			}
			this.recentSignatures.set(sig, now);
			this.peerSendCount.set(from, sent + 1);
		}

		const envelope: AgentMail = {
			id: `mail-${++this.seq}`,
			from,
			to,
			kind: input.kind,
			body,
			timestamp: Date.now(),
			metadata: input.metadata,
		};

		this.history.push(envelope);
		if (this.history.length > 500) {
			this.history.splice(0, this.history.length - 500);
		}
		this.onMailLogged?.(envelope);
		void this.persistEnvelope(envelope);

		if (to === "main") {
			this.enqueueMainWakeup(envelope);
			return { ok: true, id: envelope.id };
		}

		const delivery = await this.onDeliverToAgent(envelope);
		if (!delivery.delivered) {
			return { ok: false, id: envelope.id, reason: delivery.reason ?? `Recipient "${to}" not available.` };
		}
		return { ok: true, id: envelope.id };
	}

	/** Flush any coalesced main wakeups immediately (e.g., when the last active agent finishes). */
	flushMainWakeups(): void {
		if (this.coalesceTimer) {
			clearTimeout(this.coalesceTimer);
			this.coalesceTimer = null;
		}
		if (this.pendingMainMail.length === 0 || this.disposed) return;
		const batch = this.pendingMainMail.splice(0, this.pendingMainMail.length);
		const urgent = batch.some((m) => m.kind === "question" || m.kind === "escalated");
		this.onWakeMain(batch, urgent);
	}

	/** Return recent bus history for `/orch mail` inspection or debugging. */
	getHistory(limit = 50): AgentMail[] {
		return this.history.slice(-limit);
	}

	/** Count peer messages sent by an agent. */
	getPeerCount(agentId: string): number {
		return this.peerSendCount.get(agentId) ?? 0;
	}

	dispose(): void {
		this.disposed = true;
		if (this.coalesceTimer) {
			clearTimeout(this.coalesceTimer);
			this.coalesceTimer = null;
		}
		this.pendingMainMail.length = 0;
	}

	private enqueueMainWakeup(envelope: AgentMail): void {
		this.pendingMainMail.push(envelope);
		const isUrgent = envelope.kind === "question" || envelope.kind === "escalated";
		if (isUrgent || this.wakeupCoalesceMs <= 0) {
			this.flushMainWakeups();
			return;
		}
		if (!this.coalesceTimer) {
			this.coalesceTimer = setTimeout(() => {
				this.coalesceTimer = null;
				this.flushMainWakeups();
			}, this.wakeupCoalesceMs);
		}
	}

	private async persistEnvelope(envelope: AgentMail): Promise<void> {
		if (!this.logFilePath) return;
		try {
			if (!this.logDirReady) {
				await mkdir(dirname(this.logFilePath), { recursive: true });
				this.logDirReady = true;
			}
			await appendFile(this.logFilePath, `${JSON.stringify(envelope)}\n`, "utf8");
		} catch {
			// Audit logging must never disrupt agent messaging.
		}
	}
}

export function buildBusLogPath(cwd: string, bootId: string): string {
	const safeId = bootId.replace(/[^a-zA-Z0-9._-]+/g, "-");
	return join(cwd, ".pi", "orch", "runs", safeId, "bus.jsonl");
}

/** Format a coalesced batch of AgentMail envelopes for injection into the main orchestrator turn. */
export function formatMailDigestForMain(envelopes: AgentMail[]): string {
	const header =
		envelopes.length === 1
			? `[Agent Update: ${envelopes[0].from} (${envelopes[0].kind})]`
			: `[Agent Updates: ${envelopes.length} messages arrived]`;

	const blocks = envelopes.map((mail) => {
		const meta: string[] = [];
		if (mail.metadata?.role) meta.push(mail.metadata.role);
		if (mail.metadata?.modelId) meta.push(mail.metadata.modelId);
		if (mail.metadata?.effort) meta.push(`effort=${mail.metadata.effort}`);
		if (mail.metadata?.elapsedMs !== undefined) meta.push(`${Math.round(mail.metadata.elapsedMs / 1000)}s`);
		if (mail.metadata?.toolCalls !== undefined) meta.push(`${mail.metadata.toolCalls} tools`);
		if (mail.metadata?.verified !== undefined) meta.push(mail.metadata.verified ? "verified" : "unverified");
		const metaStr = meta.length > 0 ? ` (${meta.join(" · ")})` : "";
		const filesStr =
			mail.metadata?.filesTouched && mail.metadata.filesTouched.length > 0
				? `\nFiles touched: ${mail.metadata.filesTouched.join(", ")}`
				: "";

		return `### ${mail.from} -> main [${mail.kind}]${metaStr}${filesStr}\n${mail.body}`;
	});

	const instruction = envelopes.some((m) => m.kind === "question")
		? "An active sub-agent is waiting for your reply. Briefly tell the user and answer via `agent_message` right away."
		: "Briefly report these verified outcomes to the user (1-2 lines), update `task_board` if used, and take the next step or summarize completion.";

	return [header, "", ...blocks, "", instruction].join("\n");
}
