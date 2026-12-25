import { appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import type {
	AgentSession,
	buildSessionContext,
	ExtensionAPI,
	ExtensionCommandContext,
	ToolExecutionUpdateEvent,
} from "@earendil-works/pi-coding-agent";

export type { AgentSession, ExtensionAPI, ExtensionCommandContext };

export type AgentMessage = ReturnType<typeof buildSessionContext>["messages"][number];
export type AssistantMessage = Extract<AgentMessage, { role: "assistant" }>;
export type Model = NonNullable<ExtensionCommandContext["model"]>;
export type ThinkingLevel = ReturnType<ExtensionAPI["getThinkingLevel"]>;
export type Theme = ExtensionCommandContext["ui"]["theme"];
export type UIContext = ExtensionCommandContext["ui"];

export type AgentCommandName = "side" | "side-attach";

const RICH_TOOL_NAMES = new Set([
	"bash",
	"codemode",
	"team_spawn",
	"team_list",
	"team_resume",
	"team_add_teammates",
	"team_update_teammates",
	"team_remove_teammates",
	"team_reload_teammates",
	"team_send_message",
	"send_main_message",
	"team_status",
	"team_log",
	"team_shutdown",
	"schedule_reminder",
	"list_reminders",
	"cancel_reminders",
	"schedule_wake",
	"list_wakes",
	"cancel_wakes",
	"wake_when",
	"keep_cache_warm",
	"context_meter",
	"context_outline",
	"context_read",
	"edit_context",
]);

/** @example usesRichToolRenderer("team_status") // true */
export function usesRichToolRenderer(name: string): boolean {
	return RICH_TOOL_NAMES.has(name);
}
export type MainContextState = "separate" | "will-squash" | "squashed" | "rebased";
export type AgentStatus =
	| "starting"
	| "running"
	| "done-waiting-to-post"
	| "idle"
	| "posted"
	| "error";

export type HerdrScope = "pane" | "tab" | "workspace";
/** Where -h or --tmux opens a side chat instead of the background. Each place names itself in the child's preamble. */
export type InteractivePlace = `herdr ${HerdrScope}` | "tmux pane";

export type ParsedAgentCommand = {
	isolate: boolean;
	squash: boolean;
	/** -h [pane|tab|workspace] or --tmux; undefined runs the side chat in the background. */
	place: InteractivePlace | undefined;
	/** Leading pi CLI tokens (minus the extension's own options) to forward to the child, e.g. ["--thinking", "high"]. */
	forwardedArgs: string[];
	task: string;
	/** Advisory messages surfaced to the user (e.g. a recognized option was typed inside the prose body). */
	warnings: string[];
};

export type AgentEntryData = {
	content: string;
	details: AgentCommandDetails;
};

export type DetachedEntryData = {
	sessionId: string;
};

export type AttachedEntryData = {
	sessionId: string;
};

/** Persisted in the child session at dispatch: the facts attach cannot recover from messages alone. */
export type DispatchRecordData = {
	/** The pi CLI tokens the dispatch forwarded, e.g. ["--tools", "read,grep"]. */
	forwardedArgs: string[];
	/** The plain task, without the dispatch preamble. */
	task: string;
	isolate: boolean;
};

export type RebaseStats = {
	messageCount: number;
	tokenEstimate: number;
	compactionCount: number;
};

export type RebasedEntryData = {
	sessionId: string;
	/** Absent on entries persisted before stats existed. */
	stats?: RebaseStats;
};

/**
 * A child compaction captured from its compaction_end event. keptTailCount records how many
 * messages the compaction kept verbatim, so a rebase replay can restore the exact boundary.
 */
export type ChildCompactionMessage = Extract<AgentMessage, { role: "compactionSummary" }> & {
	keptTailCount?: number;
};

/**
 * Whether a message is a model request that failed, perhaps after part of an answer. Pi keeps these
 * in its history but never sends them to a model.
 *
 * @example isFailedRequest({ role: "user", content: "hello", timestamp: 0 }) // false
 */
export function isFailedRequest(message: AgentMessage): boolean {
	return message.role === "assistant" && message.stopReason === "error";
}

export type AgentResultMessage = {
	customType: string;
	content: string;
	display: boolean;
	details: AgentCommandDetails;
};

/** The last complete answer of a side chat: its result message, and how many of the chat's messages it covers. */
export type LastAnswer = { message: AgentResultMessage; messageCount: number };

export type AgentCommandDetails = {
	agentId?: string;
	command: AgentCommandName;
	mainContextState?: MainContextState;
	/** Absent on command-error cards: an error has no inherited-or-isolated notion. */
	inheritedContext?: boolean;
	model: string;
	modelLabel: string;
	task: string;
	ok: boolean;
	durationMs?: number;
	toolUses?: number;
	turnCount?: number;
	responseText?: string;
	error?: string;
};

export type RunningAgent = {
	id: string;
	/** The child's own Pi session, resumable with `/resume <sessionId>` after the agent is detached. */
	sessionId: string;
	command: AgentCommandName;
	inheritedContext: boolean;
	model: string;
	modelLabel: string;
	task: string;
	/** -s/--squash: post the result to the main agent and trigger its turn, instead of waiting quietly for the next user prompt. */
	notifyMainAgent: boolean;
	/** Fingerprint of the main context the child was dispatched from ("[]" for -i); the rebase fast-forward base. */
	dispatchBaseFingerprint: string;
	mainContextState: MainContextState;
	status: AgentStatus;
	startedAt: number;
	/** Start of the current turn — equals startedAt until the user resumes an idle agent. */
	turnStartedAt: number;
	completedAt?: number;
	activeTools: Map<string, string>;
	liveToolUpdates?: {
		revision: number;
		partialResults: Map<string, ToolExecutionUpdateEvent["partialResult"]>;
	};
	toolUses: number;
	turnCount: number;
	responseText: string;
	/** Append-only child conversation, independent from model context compaction. */
	conversationMessages: AgentMessage[];
	latestFinalizedMessage?: AgentMessage;
	/** The assistant message the model is writing right now; it joins conversationMessages once complete. */
	streamingMessage?: AssistantMessage;
	error?: string;
	session?: AgentSession;
	/** Latest completed turn's result message, or the last answer's after a failed one, deliverable to the main agent via the overlay's squash action. */
	pendingSquashMessage?: AgentResultMessage;
	/** What s and r still bring in after a later try failed. */
	lastAnswer?: LastAnswer;
	/** An instruction Pi rejected before recording it; it goes again ahead of the next one. */
	unsentInstruction?: string;
	/** Starts another turn on an idle agent; assigned while the lifecycle loop awaits the next instruction. */
	resume?: (instruction: string) => void;
	/** Ends an idle agent's lifecycle without another turn; assigned alongside resume. */
	retire?: () => void;
	finished: Promise<void>;
	/** Set when the user closes an in-flight agent from the widget — suppresses the error entry and transcript post. */
	aborted?: boolean;
	/** Set when the user interrupts only the active turn, leaving the child session alive. */
	interruptRequested?: boolean;
	/** Cancellation outcome of the current prompt, reported at session-level settlement. */
	runAborted?: boolean;
};

export type CompletedAgent = {
	id: string;
	sessionId: string;
	command: AgentCommandName;
	modelLabel: string;
	task: string;
	dispatchBaseFingerprint: string;
	mainContextState: MainContextState;
	pendingSquashMessage?: AgentResultMessage;
	lastAnswer?: LastAnswer;
	ok: boolean;
	responseText: string;
	messages: AgentMessage[];
	error?: string;
	startedAt: number;
	durationMs: number;
	toolUses: number;
	turnCount: number;
	contextPercent?: number;
	/** Where the Pi that now owns the session runs, e.g. "herdr pane w1:p3", once the agent was opened there. */
	paneLabel?: string;
};

/** The mechanism that fast-forwards a child conversation onto the main session, injected into the widget. */
export type RebaseDelivery = {
	/** Whether the main session's live context still equals this agent's dispatch base. */
	canDeliver(agent: RunningAgent | CompletedAgent): boolean;
	/** Append the processed child conversation onto the main session. */
	deliver(agent: RunningAgent | CompletedAgent, messages: AgentMessage[]): void;
};

/** A pane split for an agent, whose Pi starts only once the agent's session is free here. */
export type HerdrPane = {
	paneId: string;
	/** Start pi on the agent's session file in this pane; resolves once it is ready for input. */
	start(): Promise<void>;
};

/** The mechanism that hands an agent's session to a Pi in a new herdr pane, injected into the widget. */
export type HerdrDelivery = {
	/** Whether this Pi runs inside a herdr pane, so new panes can be split from it. */
	available(): boolean;
	/** Resolve the agent's session file and split a pane for it; rejects before splitting when there is no file. */
	split(agent: RunningAgent | CompletedAgent): Promise<HerdrPane>;
};

/** How long a confirmation stays armed, and how long a transient footer notice shows. */
export const CONFIRMATION_WINDOW_MS = 4000;

/**
 * A two-press confirmation with a timeout: the first press arms it, a repeat press on the
 * same target within the window confirms. A press on another target re-arms, cancel or
 * expiry disarms. One instance serves every confirmable action on a surface.
 */
export class TimedConfirmation<Target> {
	private armedOn: Target | undefined;
	private expiry: ReturnType<typeof setTimeout> | undefined;

	constructor(
		private readonly onExpire: () => void,
		private readonly windowMs: number = CONFIRMATION_WINDOW_MS,
	) {}

	/** One press of the action key: true means confirmed, false means armed and waiting. */
	press(target: Target): boolean {
		if (this.armedOn === target) {
			this.cancel();
			return true;
		}
		this.armedOn = target;
		if (this.expiry) clearTimeout(this.expiry);
		this.expiry = setTimeout(() => {
			this.armedOn = undefined;
			this.expiry = undefined;
			this.onExpire();
		}, this.windowMs);
		return false;
	}

	cancel(): void {
		this.armedOn = undefined;
		if (this.expiry) clearTimeout(this.expiry);
		this.expiry = undefined;
	}

	isArmedOn(target: Target): boolean {
		return this.armedOn !== undefined && this.armedOn === target;
	}
}

// Persisted in session files under the extension's former name; renaming them would orphan existing sessions.
export const MESSAGE_TYPE = "pi-user-agents";

/**
 * Side's own mark in a side chat's conversation: the try before it failed, so nothing said in it is an
 * answer. It shows nowhere and is never delivered.
 */
export function failedTryMarker(): AgentMessage {
	return { role: "custom", customType: MESSAGE_TYPE, content: "", display: false, timestamp: Date.now() };
}

export const DETACHED_ENTRY_TYPE = "pi-user-agents-detached";
export const REBASED_ENTRY_TYPE = "pi-user-agents-rebased";
export const ATTACHED_ENTRY_TYPE = "pi-user-agents-attached";
export const DISPATCH_ENTRY_TYPE = "pi-user-agents-dispatch";
export const WIDGET_KEY = "pi-side-chat";
export const STEERING_LOG_PATH = `${tmpdir()}/pi-side-chat-steer.log`;

export function logSteering(
	agentId: string,
	event: string,
	details: Record<string, unknown> = {},
): void {
	void appendFile(
		STEERING_LOG_PATH,
		`${new Date().toISOString()} ${JSON.stringify({ agentId, event, ...details })}\n`,
	).catch(() => undefined);
}
export const MAX_WIDGET_LINES = 9;
export const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export const TOOL_DISPLAY: Record<string, string> = {
	read: "reading",
	bash: "running command",
	edit: "editing",
	write: "writing",
	grep: "searching",
	find: "finding files",
	ls: "listing",
};

export function formatModel(model: Model): string {
	return `${model.provider}/${model.id}${model.name && model.name !== model.id ? ` (${model.name})` : ""}`;
}

export function formatModelLabel(model: Model): string {
	return model.name && model.name !== model.id ? model.name : model.id;
}

export function contextLabel(inheritedContext: boolean): string {
	return inheritedContext ? "inherited context" : "isolated";
}

export function mainContextLabel(state: MainContextState | undefined): string | undefined {
	if (state === "will-squash") return "will squash into context";
	if (state === "squashed") return "squashed messages into context";
	if (state === "rebased") return "rebased into context";
	return undefined;
}

/**
 * @example herdrPaneLabel("w1:p3") // "herdr pane w1:p3"
 */
export function herdrPaneLabel(paneId: string): string {
	return `herdr pane ${paneId}`;
}

export function formatTurns(turnCount: number): string {
	return `↻${turnCount}`;
}

export function formatToolUses(toolUses: number): string {
	return `${toolUses} tool use${toolUses === 1 ? "" : "s"}`;
}

export function formatMs(ms: number): string {
	if (!Number.isFinite(ms)) return "0.0s";
	if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
	const minutes = Math.floor(ms / 60_000);
	const seconds = Math.round((ms % 60_000) / 1000);
	return `${minutes}m ${seconds}s`;
}

export function truncatePlain(text: string, length: number): string {
	const line =
		text
			.split("\n")
			.find((part) => part.trim())
			?.trim() ?? "";
	if (line.length <= length) return line;
	return `${line.slice(0, Math.max(0, length - 1))}…`;
}

export function escapeAttribute(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/"/g, "&quot;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;");
}

export function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
