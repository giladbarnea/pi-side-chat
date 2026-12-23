import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
	createAgentSessionFromServices,
	sessionEntryToContextMessages,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { forwardedArgsForPane } from "./command-line.js";
import { herdrAgentName, insideHerdr, splitPane, startPi } from "./herdr.js";
import { conversationFingerprint } from "./rebase.js";
import {
	assistantText,
	backgroundInstruction,
	createChildServices,
	dispatchTask,
	lastRequest,
	parentExtensionArgs,
	parseForwardedArgs,
	reportAgentFailure,
	resolveToolOptions,
	runChildTurns,
	runFailure,
	subscribeToChildSession,
	userMessageText,
	waitForInstruction,
} from "./runner.js";
import type {
	AgentMessage,
	AgentSession,
	AttachedEntryData,
	DispatchRecordData,
	ExtensionAPI,
	ExtensionCommandContext,
	HerdrDelivery,
	LastAnswer,
	Model,
	RunningAgent,
} from "./shared.js";
import {
	ATTACHED_ENTRY_TYPE,
	DISPATCH_ENTRY_TYPE,
	failedTryMarker,
	formatModel,
	formatModelLabel,
	logSteering,
} from "./shared.js";
import { buildAgentResultMessage, reportCommandError } from "./transcript.js";
import type { UserAgentWidget } from "./widget.js";

/** A dispatch base that can never fingerprint-match a live context, so rebase stays withheld. */
export const UNKNOWN_DISPATCH_BASE = "unknown-dispatch-base";

export type DispatchBoundary = {
	/** The main-session context the child inherited at dispatch — the rebase fast-forward base. */
	base: AgentMessage[];
	/** The child's own conversation, starting at the preambled dispatch message. */
	conversation: AgentMessage[];
	/** The dispatch task, preamble stripped. */
	task: string;
};

/**
 * Split a child's resolved context at its dispatch boundary — the last user message carrying
 * a dispatch preamble, since a fork of a fork inherits its parent's boundary too. Undefined when
 * no message carries one (a /fork child, or a child whose own compaction summarized the boundary
 * away). The system messages right before that prompt are the child's own: Pi persists its prompt
 * and tool changes there on the child's first request.
 */
export function splitAtDispatchBoundary(
	messages: readonly AgentMessage[],
): DispatchBoundary | undefined {
	for (let index = messages.length - 1; index >= 0; index -= 1) {
		const task = dispatchTask(messages[index] as AgentMessage);
		if (task === undefined) continue;
		let conversationStart = index;
		while (messages[conversationStart - 1]?.role === "system") conversationStart -= 1;
		return {
			base: messages.slice(0, conversationStart),
			conversation: messages.slice(conversationStart),
			task,
		};
	}
	return undefined;
}

export type ChildSessionFileMatch = { sessionId: string; file: string };

/**
 * The session files in a directory whose id matches the query exactly or by prefix.
 * Pi names session files `<timestamp>_<session-id>.jsonl`, so matching reads names only.
 */
export function matchChildSessionFiles(
	query: string,
	sessionDirectory: string,
): ChildSessionFileMatch[] {
	const fileNames = existsSync(sessionDirectory) ? readdirSync(sessionDirectory) : [];
	return fileNames.flatMap((name) => {
		const sessionId = sessionIdFromFileName(name);
		if (sessionId === undefined || !sessionId.startsWith(query)) return [];
		return [{ sessionId, file: join(sessionDirectory, name) }];
	});
}

function sessionIdFromFileName(fileName: string): string | undefined {
	if (!fileName.endsWith(".jsonl")) return undefined;
	const separator = fileName.indexOf("_");
	if (separator === -1) return undefined;
	return fileName.slice(separator + 1, -".jsonl".length);
}

/** The dispatch record persisted in the child's file, or undefined for pre-record and /fork children. */
export function readDispatchRecord(
	childSessionManager: SessionManager,
): DispatchRecordData | undefined {
	for (const entry of childSessionManager.getEntries()) {
		if (entry.type === "custom" && entry.customType === DISPATCH_ENTRY_TYPE)
			return entry.data as DispatchRecordData | undefined;
	}
	return undefined;
}

/**
 * Rebuild an idle, steerable RunningAgent from a reopened child session and its resolved model.
 * The child's own conversation, task, latest response, failure, and rebase base all come from the
 * file; the dispatch record refines the task and context flag, and with no recognizable dispatch
 * boundary the whole context attaches and rebase stays withheld.
 */
export function buildAttachedAgent(
	sequenceNumber: number,
	childSessionManager: SessionManager,
	model: Model,
	record?: DispatchRecordData,
): RunningAgent {
	const contextMessages = childSessionManager.buildSessionContext().messages;
	// Unlike the context, the file keeps the failed and cut-off requests that Pi leaves out for the model.
	const recordedMessages = childSessionManager.getBranch().flatMap(sessionEntryToContextMessages);
	const recordedBoundary = splitAtDispatchBoundary(recordedMessages);
	// Pi can refuse the task before recording it, for example without a login. Then the file holds only what the chat inherited.
	const taskRefused = record !== undefined && recordedBoundary === undefined;
	const boundary = taskRefused
		? { base: contextMessages, conversation: [], task: record.task }
		: splitAtDispatchBoundary(contextMessages);
	const conversationMessages = structuredClone(boundary?.conversation ?? contextMessages);
	const firstUserMessage = contextMessages.find((message) => message.role === "user");
	const request = taskRefused ? undefined : lastRequest(recordedBoundary?.conversation ?? recordedMessages);
	// An aborted request is an interrupted chat, not a failed one.
	const failure = request?.stopReason === "aborted" ? undefined : runFailure(request);
	if (failure !== undefined && request && lastRequest(conversationMessages)?.timestamp !== request.timestamp)
		conversationMessages.push(structuredClone(request));
	if (failure !== undefined && request?.stopReason !== "length") conversationMessages.push(failedTryMarker());
	const responseText = request ? assistantText(request).trim() : "";
	const now = Date.now();
	const agent: RunningAgent = {
		id: `user-${sequenceNumber.toString(36)}`,
		sessionId: childSessionManager.getSessionId(),
		command: "side",
		inheritedContext: record
			? !record.isolate
			: boundary
				? boundary.base.length > 0
				: true,
		model: formatModel(model),
		modelLabel: formatModelLabel(model),
		task:
			record?.task ??
			boundary?.task ??
			(firstUserMessage === undefined ? "(no messages)" : userMessageText(firstUserMessage)),
		notifyMainAgent: false,
		dispatchBaseFingerprint: boundary
			? conversationFingerprint(boundary.base)
			: UNKNOWN_DISPATCH_BASE,
		mainContextState: "separate",
		status: "idle",
		startedAt: now,
		turnStartedAt: now,
		completedAt: now,
		activeTools: new Map(),
		toolUses: 0,
		turnCount: 0,
		responseText,
		conversationMessages,
		error: failure,
		unsentInstruction: taskRefused ? backgroundInstruction(record.task, contextMessages) : undefined,
		finished: Promise.resolve(),
	};
	agent.lastAnswer = findLastAnswer(agent);
	if (failure !== undefined) agent.pendingSquashMessage = agent.lastAnswer?.message;
	else if (responseText) agent.pendingSquashMessage = buildAgentResultMessage(agent, { display: false });
	return agent;
}

/** The last answer in a reopened conversation; a request that calls a tool is no answer. */
function findLastAnswer(agent: RunningAgent): LastAnswer | undefined {
	const index = agent.conversationMessages.findLastIndex(
		(message) => message.role === "assistant" && message.stopReason === "stop" && runFailure(message) === undefined,
	);
	if (index === -1) return undefined;
	const conversationMessages = agent.conversationMessages.slice(0, index + 1);
	const responseText = assistantText(lastRequest(conversationMessages)!).trim();
	const message = buildAgentResultMessage({ ...agent, conversationMessages, responseText }, { display: false });
	return { message, messageCount: index + 1 };
}

/**
 * The attached agent's lifecycle: bind the child's extensions, park until the user steers or
 * retires it, then run turns exactly like a dispatched child. Every failure — the bind's
 * included — settles through the shared error path, and the end shuts the child's extensions
 * down.
 */
export async function runAttachedTurns(
	pi: ExtensionAPI,
	isShuttingDown: () => boolean,
	session: AgentSession,
	runningAgent: RunningAgent,
	widget: UserAgentWidget,
): Promise<void> {
	let unsubscribe: (() => void) | undefined;
	try {
		await session.bindExtensions({ mode: "print" });
		unsubscribe = subscribeToChildSession(session, runningAgent, widget);
		// The user can detach during the extension bind, before this lifecycle parks.
		if (runningAgent.aborted) return;
		const instruction = await waitForInstruction(runningAgent, widget);
		if (instruction !== undefined)
			await runChildTurns(pi, isShuttingDown, instruction, session, runningAgent, widget);
	} catch (error) {
		reportAgentFailure(runningAgent, widget, error);
	} finally {
		unsubscribe?.();
		logSteering(runningAgent.id, "session-shutdown", { streaming: session.isStreaming });
		await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
	}
}

export async function handleAttachCommand(
	pi: ExtensionAPI,
	runningAgents: Set<RunningAgent>,
	widget: UserAgentWidget,
	isShuttingDown: () => boolean,
	nextAgentNumber: () => number,
	args: string,
	ctx: ExtensionCommandContext,
): Promise<void> {
	try {
		await attachUserAgent(pi, runningAgents, widget, isShuttingDown, nextAgentNumber, args, ctx);
	} catch (error) {
		reportCommandError(ctx, error);
	}
}

/**
 * Reattach a detached child session as a live, parked agent row. Idempotent for a session
 * that already has a row; errors for anything that is not a child session of this session.
 * Both success states end by offering to open the agent's overlay.
 */
async function attachUserAgent(
	pi: ExtensionAPI,
	runningAgents: Set<RunningAgent>,
	widget: UserAgentWidget,
	isShuttingDown: () => boolean,
	nextAgentNumber: () => number,
	args: string,
	ctx: ExtensionCommandContext,
): Promise<void> {
	const query = args.trim();
	if (!query || /\s/.test(query)) throw new Error("Usage: /side-attach <child-session-id>");
	if (ctx.hasUI) widget.setUI(ctx.ui);

	// One resolution over the whole universe — attached rows and files on disk together — so a
	// prefix unique among rows cannot mask an ambiguity with a detached session, and a live row
	// whose file is not written yet still resolves. Dispatch creates children in pi's default
	// session directory for the cwd; that is where the files are.
	const attachedIds = widget.matchAttachedSessionIds(query);
	const childSessionDirectory = SessionManager.create(ctx.cwd).getSessionDir();
	const fileMatches = matchChildSessionFiles(query, childSessionDirectory);
	const matchedSessionIds = [
		...new Set([...attachedIds, ...fileMatches.map((match) => match.sessionId)]),
	];
	if (matchedSessionIds.length === 0) throw new Error(`No side chat session matches "${query}"`);
	if (matchedSessionIds.length > 1)
		throw new Error(`"${query}" matches ${matchedSessionIds.length} sessions; use more characters`);
	const sessionId = matchedSessionIds[0]!;

	if (attachedIds.includes(sessionId)) {
		await confirmViewAgent(ctx, widget, sessionId, "Side chat already attached");
		return;
	}

	const mainSessionFile = ctx.sessionManager.getSessionFile();
	if (!mainSessionFile)
		throw new Error("This session has no file; only a persisted session can attach side chats");
	const childSessionFile = fileMatches.find((match) => match.sessionId === sessionId)!.file;
	const childSessionManager = SessionManager.open(childSessionFile);
	if (childSessionManager.getHeader()?.parentSession !== mainSessionFile)
		throw new Error(
			`Session ${childSessionManager.getSessionId()} is not a child session of this session`,
		);

	// The record replays through the same projections dispatch uses; a record-less child (an old
	// dispatch, or a /fork) restores pi defaults.
	const record = readDispatchRecord(childSessionManager);
	const dispatchArgs = parseForwardedArgs(record?.forwardedArgs ?? []);
	const services = await createChildServices(ctx, record?.forwardedArgs ?? []);
	// A non-empty session manager takes pi's resume path: messages, model, and thinking level
	// are restored from the child's own file; tools and resources come from the dispatch record.
	const { session, modelFallbackMessage } = await createAgentSessionFromServices({
		services,
		sessionManager: childSessionManager,
		...resolveToolOptions(dispatchArgs),
	});
	const model = session.agent.state.model as Model | undefined;
	if (!model) {
		session.dispose();
		throw new Error(modelFallbackMessage ?? "No model is available for the attached session");
	}
	if (modelFallbackMessage && ctx.hasUI) ctx.ui.notify(modelFallbackMessage, "warning");

	const runningAgent = buildAttachedAgent(
		nextAgentNumber(),
		childSessionManager,
		model,
		record,
	);
	runningAgent.session = session;
	runningAgents.add(runningAgent);
	logSteering(runningAgent.id, "agent-attached", { sessionId: runningAgent.sessionId });
	if (ctx.hasUI) {
		widget.ensureTimer();
		widget.update();
	}
	// No awaits between the add above and this assignment: every later failure settles inside
	// the lifecycle, so the row can never outlive its own removal hook.
	runningAgent.finished = runAttachedTurns(
		pi,
		isShuttingDown,
		session,
		runningAgent,
		widget,
	).finally(() => {
		logSteering(runningAgent.id, "agent-disposed", { status: runningAgent.status });
		runningAgent.session?.dispose();
		runningAgents.delete(runningAgent);
		widget.update();
	});
	// The detach breadcrumb's counterpart: after a reload the transcript still tells the truth.
	pi.appendEntry<AttachedEntryData>(ATTACHED_ENTRY_TYPE, { sessionId: runningAgent.sessionId });
	if (runningAgent.aborted) return;
	await confirmViewAgent(ctx, widget, runningAgent.sessionId, "Side chat attached");
}

/**
 * The herdr mechanism: attach a child session to a Pi in a new herdr pane instead of to this
 * process. The pane's Pi resumes the child's file with this Pi's launch extension options and the
 * dispatch record's options as CLI flags (see `forwardedArgsForPane`); the model and thinking level
 * come from the file, as on any resume. The file is resolved before the pane is split, so an agent
 * without one costs no pane.
 */
export function createHerdrDelivery(
	getSessionContext: () => ExtensionCommandContext | undefined,
): HerdrDelivery {
	return {
		available: insideHerdr,
		split: async (agent) => {
			const ctx = getSessionContext();
			if (!ctx) throw new Error("no dispatching session context");
			const childSessionDirectory = SessionManager.create(ctx.cwd).getSessionDir();
			const file = matchChildSessionFiles(agent.sessionId, childSessionDirectory).find(
				(match) => match.sessionId === agent.sessionId,
			)?.file;
			if (!file) throw new Error("the side chat has no session file yet (it has not answered)");
			const record = readDispatchRecord(SessionManager.open(file));
			const piArgs = [
				...parentExtensionArgs(),
				...forwardedArgsForPane(record?.forwardedArgs ?? []),
				"--session",
				file,
			];
			const paneId = await splitPane(ctx.cwd);
			return { paneId, start: () => startPi(paneId, herdrAgentName(agent.sessionId), piArgs) };
		},
	};
}

/** The follow-up both success states share: offer to open the agent's overlay. */
async function confirmViewAgent(
	ctx: ExtensionCommandContext,
	widget: UserAgentWidget,
	sessionId: string,
	title: string,
): Promise<void> {
	if (!ctx.hasUI) return;
	const view = await ctx.ui.confirm(title, "View side chat?");
	if (view) widget.openViewer(sessionId);
}
