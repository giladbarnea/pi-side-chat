import { existsSync, writeFileSync } from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	type AgentSessionEvent,
	type AgentSessionServices,
	type Args,
	buildSessionContext,
	estimateTokens,
	createAgentSessionFromServices,
	createAgentSessionServices,
	createCodemodeExtension,
	createMcpExtension,
	getAgentDir,
	type InlineExtension,
	type ModelRuntime,
	parseArgs,
	resolveCliModel,
	sessionEntryToContextMessages,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
	type AgentValueValidator,
	forwardedArgsForPane,
	parseAgentCommand,
} from "./command-line.js";
import { herdrAgentName, insideHerdr, openPiInHerdr } from "./herdr.js";
import { conversationFingerprint, mainContextFingerprint } from "./rebase.js";
import { insideTmux, openPiInTmuxPane, tmuxPaneLabel } from "./tmux.js";
import type {
	AgentCommandName,
	AgentMessage,
	AgentResultMessage,
	AgentSession,
	AssistantMessage,
	ChildCompactionMessage,
	ExtensionAPI,
	ExtensionCommandContext,
	HerdrScope,
	InteractivePlace,
	LastAnswer,
	Model,
	ParsedAgentCommand,
	RebaseDelivery,
	RebasedEntryData,
	RunningAgent,
	ThinkingLevel,
} from "./shared.js";
import type { DispatchRecordData } from "./shared.js";
import {
	DISPATCH_ENTRY_TYPE,
	errorMessage,
	failedTryMarker,
	formatModel,
	formatModelLabel,
	isFailedRequest,
	logSteering,
	REBASED_ENTRY_TYPE,
	usesRichToolRenderer,
} from "./shared.js";
import {
	buildAgentResultMessage,
	formatStartNotification,
	reportCommandError,
} from "./transcript.js";
import type { UserAgentWidget } from "./widget.js";

export { parseAgentCommand };

export async function handleAgentCommand(
	pi: ExtensionAPI,
	runningAgents: Set<RunningAgent>,
	widget: UserAgentWidget,
	isShuttingDown: () => boolean,
	nextAgentNumber: () => number,
	command: AgentCommandName,
	args: string,
	ctx: ExtensionCommandContext,
): Promise<void> {
	try {
		await startUserAgent(
			pi,
			runningAgents,
			widget,
			isShuttingDown,
			nextAgentNumber,
			command,
			args,
			ctx,
		);
	} catch (error) {
		reportCommandError(ctx, error);
	}
}

async function startUserAgent(
	pi: ExtensionAPI,
	runningAgents: Set<RunningAgent>,
	widget: UserAgentWidget,
	isShuttingDown: () => boolean,
	nextAgentNumber: () => number,
	command: AgentCommandName,
	args: string,
	ctx: ExtensionCommandContext,
): Promise<void> {
	const parsed = parseAgentCommand(args, command);
	const launcher = parsed.place && PLACE_LAUNCHERS[parsed.place];
	if (launcher && !launcher.available())
		throw new Error(`/${command} ${launcher.flag} needs Pi to run ${launcher.requirement}`);
	const parsedForwardedArgs = parseForwardedArgs(parsed.forwardedArgs);
	const name = parsedForwardedArgs.name?.trim();
	if (name === "") throw new Error(`/${command} --name requires a non-empty value`);
	const modelRuntime = parentModelRuntime(ctx);
	const forwarded = resolveForwardedOptions(parsedForwardedArgs, modelRuntime);
	const selectedModel = forwarded.model ?? ctx.model;
	if (!selectedModel) throw new Error("No current model is selected; pass -m MODELNAME");
	const model = modelRuntime.getModel(selectedModel.provider, selectedModel.id) ?? selectedModel;
	const thinkingLevel = forwarded.thinkingLevel ?? pi.getThinkingLevel();
	const inheritedMessages = parsed.isolate ? [] : buildInheritedMessages(ctx);
	// A real session file from birth: the child outlives the widget row and stays resumable.
	const childSessionManager = SessionManager.create(ctx.cwd, undefined, {
		parentSession: ctx.sessionManager.getSessionFile(),
	});
	if (name !== undefined) childSessionManager.appendSessionInfo(name);
	// The dispatch record: /side-attach restores tool and resource options from it later.
	childSessionManager.appendCustomEntry(DISPATCH_ENTRY_TYPE, {
		forwardedArgs: parsed.forwardedArgs,
		task: parsed.task,
		isolate: parsed.isolate,
	} satisfies DispatchRecordData);
	const runningAgent = createRunningAgent(
		nextAgentNumber(),
		childSessionManager.getSessionId(),
		command,
		model,
		parsed,
		conversationFingerprint(inheritedMessages),
	);

	if (ctx.hasUI) {
		widget.setUI(ctx.ui);
		for (const warning of parsed.warnings) ctx.ui.notify(warning, "warning");
	}
	if (parsed.place) {
		await dispatchToPlace(
			ctx,
			widget,
			childSessionManager,
			inheritedMessages,
			model,
			thinkingLevel,
			parsed,
			parsed.place,
			runningAgent,
		);
		return;
	}

	// The pane's Pi loads its own resources; only a background child needs them here.
	const services = await createChildServices(ctx, parsed.forwardedArgs);
	runningAgents.add(runningAgent);
	logSteering(runningAgent.id, "agent-created", { command, taskLength: parsed.task.length });
	if (ctx.hasUI) {
		ctx.ui.notify(formatStartNotification(runningAgent), "info");
		widget.ensureTimer();
		widget.update();
	}

	runningAgent.finished = runAgentLifecycle(
		pi,
		isShuttingDown,
		parsed.task,
		model,
		thinkingLevel,
		forwarded,
		inheritedMessages,
		services,
		childSessionManager,
		runningAgent,
		widget,
	).finally(() => {
		logSteering(runningAgent.id, "agent-disposed", { status: runningAgent.status });
		runningAgent.session?.dispose();
		runningAgents.delete(runningAgent);
		widget.update();
	});
}

type PlaceLauncher = {
	/** The option that asks for the place, as error messages name it. */
	flag: string;
	requirement: string;
	available(): boolean;
	/** Open the place and start `pi <piArgs>` in it; resolves with the pane's label. */
	open(cwd: string, agentName: string, piArgs: readonly string[], name?: string): Promise<string>;
};

const PLACE_LAUNCHERS: Record<InteractivePlace, PlaceLauncher> = {
	"herdr pane": herdrLauncher("pane"),
	"herdr tab": herdrLauncher("tab"),
	"herdr workspace": herdrLauncher("workspace"),
	"tmux pane": {
		flag: "--tmux",
		requirement: "inside tmux",
		available: insideTmux,
		open: async (cwd, _agentName, piArgs, name) => tmuxPaneLabel(await openPiInTmuxPane(cwd, piArgs, name)),
	},
};

function herdrLauncher(scope: HerdrScope): PlaceLauncher {
	return {
		flag: "-h",
		requirement: "inside a herdr pane",
		available: insideHerdr,
		open: async (cwd, agentName, piArgs, name) =>
			`herdr ${scope} ${await openPiInHerdr(scope, cwd, agentName, piArgs, name)}`,
	};
}

/**
 * An agent born in a herdr or tmux pane: the child file is flushed here, then the pane's Pi
 * resumes it with the dispatch options as CLI flags and takes the preambled task as its first
 * prompt. Nothing runs in this process, so the widget row is a pointer at the pane from birth.
 */
async function dispatchToPlace(
	ctx: ExtensionCommandContext,
	widget: UserAgentWidget,
	childSessionManager: SessionManager,
	inheritedMessages: AgentMessage[],
	model: Model,
	thinkingLevel: ThinkingLevel,
	parsed: ParsedAgentCommand,
	place: InteractivePlace,
	runningAgent: RunningAgent,
): Promise<void> {
	const name = childSessionManager.getSessionName();
	persistMessages(childSessionManager, inheritedMessages, []);
	// Pi resumes a session with the model of whichever comes last on the path, a model_change entry
	// or an assistant message, and writes model_change itself only on its empty-session path. Record
	// both after the snapshot, or a later /side-attach or /resume takes main's last answer's model.
	childSessionManager.appendModelChange(model.provider, model.id);
	childSessionManager.appendThinkingLevelChange(thinkingLevel);
	const sessionFile = flushSessionFile(childSessionManager);
	// Explicit on the CLI too: an isolated child's file has no messages, and pi then takes the
	// flags over the file.
	const preamble = placePreamble(place, carriesDispatchPreamble(inheritedMessages));
	const paneLabel = await PLACE_LAUNCHERS[place].open(ctx.cwd, herdrAgentName(runningAgent.sessionId), [
		...parentExtensionArgs(),
		...forwardedArgsForPane(parsed.forwardedArgs),
		"--provider",
		model.provider,
		"--model",
		model.id,
		"--thinking",
		thinkingLevel,
		"--session",
		sessionFile,
		preamble + parsed.task,
	], name);
	logSteering(runningAgent.id, "agent-dispatched-to-pane", { paneLabel });
	if (!ctx.hasUI) return;
	widget.addPaneDispatch(runningAgent, paneLabel);
	ctx.ui.notify(`Started /${runningAgent.command} in ${paneLabel}`, "info");
}

/**
 * Make sure a child session file is on disk. Pi defers the file until the first assistant
 * message, so a child whose inherited context has none is still in memory only, while a Pi in
 * another pane can only resume a file that exists.
 */
export function flushSessionFile(sessionManager: SessionManager): string {
	const sessionFile = sessionManager.getSessionFile();
	if (!sessionFile) throw new Error("The child session has no file path");
	if (existsSync(sessionFile)) return sessionFile;
	const lines = [sessionManager.getHeader(), ...sessionManager.getEntries()].map(
		(entry) => `${JSON.stringify(entry)}\n`,
	);
	writeFileSync(sessionFile, lines.join(""), { flag: "wx" });
	return sessionFile;
}

function createRunningAgent(
	sequenceNumber: number,
	sessionId: string,
	command: AgentCommandName,
	model: Model,
	parsed: ParsedAgentCommand,
	dispatchBaseFingerprint: string,
): RunningAgent {
	return {
		id: `user-${sequenceNumber.toString(36)}`,
		sessionId,
		command,
		inheritedContext: !parsed.isolate,
		model: formatModel(model),
		modelLabel: formatModelLabel(model),
		task: parsed.task,
		notifyMainAgent: parsed.squash,
		dispatchBaseFingerprint,
		mainContextState: parsed.squash ? "will-squash" : "separate",
		status: "starting",
		startedAt: Date.now(),
		turnStartedAt: Date.now(),
		activeTools: new Map(),
		toolUses: 0,
		turnCount: 0,
		responseText: "",
		conversationMessages: [],
		finished: Promise.resolve(),
	};
}

function postUserAgentResult(
	pi: ExtensionAPI,
	isShuttingDown: () => boolean,
	notifyMainAgent: boolean,
	message: AgentResultMessage,
): boolean {
	if (isShuttingDown() || !notifyMainAgent) return false;
	// Steers into a streaming turn, or triggers an immediate response when idle.
	pi.sendMessage(message, { triggerTurn: true });
	return true;
}

/**
 * The rebase mechanism: fast-forward a child conversation onto the session that dispatched it.
 *
 * Delivery appends the messages to the main session file, drops a persisted breadcrumb naming
 * the child session, and asks the host to switch to that same file — the one path that rebuilds
 * both the live LLM context and the TUI transcript (see INTERNALS.md).
 */
export function createRebaseDelivery(
	pi: ExtensionAPI,
	getSessionContext: () => ExtensionCommandContext | undefined,
): RebaseDelivery {
	return {
		canDeliver: (agent) => {
			const ctx = getSessionContext();
			return (
				ctx !== undefined &&
				mainContextFingerprint(ctx.sessionManager) === agent.dispatchBaseFingerprint
			);
		},
		deliver: (agent, messages) => {
			const ctx = getSessionContext();
			if (!ctx) throw new Error("No dispatching session context to rebase onto");
			// The runtime object behind the extension's readonly facade is the writable SessionManager.
			const sessionManager = ctx.sessionManager as unknown as SessionManager;
			// A replayed compaction's kept tail may reach back into main's existing context.
			const priorContextEntryIds = sessionManager
				.buildContextEntries()
				.flatMap((entry) =>
					sessionEntryToContextMessages(entry)
						.filter((message) => !isFailedRequest(message))
						.map(() => entry.id),
				);
			persistMessages(sessionManager, messages, priorContextEntryIds);
			pi.appendEntry<RebasedEntryData>(REBASED_ENTRY_TYPE, {
				sessionId: agent.sessionId,
				stats: {
					messageCount: messages.length,
					tokenEstimate: messages.reduce((total, message) => total + estimateTokens(message), 0),
					compactionCount: messages.filter((message) => message.role === "compactionSummary")
						.length,
				},
			});
			const sessionFile = sessionManager.getSessionFile();
			if (!sessionFile) throw new Error("The main session has no file to switch to");
			void ctx.switchSession(sessionFile).then(
				(result) => {
					if (result.cancelled && ctx.hasUI)
						ctx.ui.notify(
							"The rebase is saved to the session file, but the session switch was cancelled — /resume this session to see it",
							"warning",
						);
				},
				(error) => {
					if (ctx.hasUI)
						ctx.ui.notify(
							`The rebase is saved to the session file, but the session switch failed (${errorMessage(error)}) — /resume this session to see it`,
							"error",
						);
				},
			);
		},
	};
}

/** Session inputs derived from forwarded pi CLI options, ready to hand to the child session. */
export type ChildResourceLoaderOptions = {
	systemPrompt?: string;
	appendSystemPrompt?: string[];
	additionalExtensionPaths?: string[];
	additionalSkillPaths?: string[];
	additionalPromptTemplatePaths?: string[];
	noExtensions?: boolean;
	noSkills?: boolean;
	noPromptTemplates?: boolean;
	noThemes?: boolean;
	noContextFiles?: boolean;
	disabledBuiltinExtensions?: string[];
};

export type ChildToolOptions = {
	tools?: string[];
	excludeTools?: string[];
	noTools?: "all" | "builtin";
};

type ForwardedOptions = ChildToolOptions & {
	model?: Model;
	thinkingLevel?: ThinkingLevel;
};

/**
 * Code Mode and MCP as Pi's CLI registers them: replaceable built-ins, so the `extensions` setting,
 * `--no-mcp`, a replacing extension, and the tool options decide whether a child gets them, exactly
 * as in the CLI. MCP reads `mcp.json` from the agent directory and the trusted project, as the CLI does.
 */
const BUILTIN_EXTENSIONS: InlineExtension[] = [
	{ name: "codemode", factory: createCodemodeExtension(), replaceable: true, builtin: true },
	{ name: "mcp", factory: createMcpExtension(), replaceable: true, builtin: true },
];

/**
 * The cwd-bound services for one child session; the parent's ModelRuntime rides along (see INTERNALS).
 * Resources come from the parent's launch extension options, then the dispatch's forwarded pi options.
 */
export function createChildServices(
	ctx: ExtensionCommandContext,
	forwardedArgs: readonly string[],
): Promise<AgentSessionServices> {
	const agentDir = getAgentDir();
	const settingsManager = SettingsManager.create(ctx.cwd, agentDir, {
		projectTrusted: ctx.isProjectTrusted(),
	});
	const resourceArgs = parseForwardedArgs([...parentExtensionArgs(), ...forwardedArgs]);
	return createAgentSessionServices({
		cwd: ctx.cwd,
		agentDir,
		settingsManager,
		modelRuntime: parentModelRuntime(ctx),
		resourceLoaderOptions: {
			...buildChildResourceLoaderOptions(resourceArgs, ctx.cwd),
			extensionFactories: BUILTIN_EXTENSIONS,
		},
	});
}

/**
 * The extension options this Pi process was launched with, as pi CLI tokens. Pi keeps them out of
 * settings, so a child that loads extensions from settings alone misses the parent's `-e` extensions.
 *
 * @example parentExtensionArgs(["--mode", "rpc", "-ne", "-e", "./a.ts", "-e", "npm:b", "hi"], "/work") // ["--no-extensions", "--extension", "/work/a.ts", "--extension", "npm:b"]
 * @example parentExtensionArgs(["--no-mcp"], "/work") // ["--no-mcp"]
 */
export function parentExtensionArgs(
	launchArgs: readonly string[] = process.argv.slice(2),
	launchCwd: string = process.cwd(),
): string[] {
	const launch = parseArgs([...launchArgs]);
	const extensions = resolveResourcePaths(launch.extensions ?? [], launchCwd).flatMap((source) => [
		"--extension",
		source,
	]);
	return [
		...(launch.noExtensions ? ["--no-extensions"] : []),
		...(launch.noMcp ? ["--no-mcp"] : []),
		...extensions,
	];
}

/**
 * The parent's ModelRuntime: the extension facade wraps it as a plain property. Sharing it keeps
 * extension-registered providers (their process-global dedup guard) available to the child.
 */
function parentModelRuntime(ctx: ExtensionCommandContext): ModelRuntime {
	return (ctx.modelRegistry as unknown as { runtime: ModelRuntime }).runtime;
}

/** Parse forwarded pi CLI tokens once before model and session resolution. */
export function parseForwardedArgs(forwardedArgs: string[]): Args {
	const parsed = parseArgs(forwardedArgs);
	const errors = parsed.diagnostics.filter((diagnostic) => diagnostic.type === "error");
	if (errors.length > 0) throw new Error(errors.map((diagnostic) => diagnostic.message).join("; "));
	return parsed;
}

/**
 * Build editor value validation from the same Pi parser, model resolver, and live catalogs
 * used at submission and session creation.
 */
export function createAgentValueValidator(
	modelRuntime: ModelRuntime,
	getToolNames: () => Iterable<string>,
): AgentValueValidator {
	return (option, value, scan) => {
		if (option.completionDomain === "thinking") {
			return !parseArgs(["--thinking", value]).diagnostics.some(
				(diagnostic) => diagnostic.type === "warning",
			);
		}
		if (option.completionDomain === "provider") {
			return modelRuntime
				.getModels()
				.some((model) => model.provider.toLowerCase() === value.toLowerCase());
		}
		if (option.completionDomain === "tool") {
			const parsed = parseArgs([option.names[0]!, value]);
			if (parsed.diagnostics.some((diagnostic) => diagnostic.type === "error")) return false;
			// A --tools list of +name/-name entries names its tools after the sign.
			const requestedNames =
				option.semanticId === "tools"
					? parsed.tools?.map((entry) => entry.replace(/^[+-]/, ""))
					: parsed.excludeTools;
			const knownNames = new Set(getToolNames());
			return (requestedNames ?? []).every((name) => knownNames.has(name));
		}
		if (option.completionDomain !== "model") return true;
		const parsed = parseArgs(scan.forwardedArgs);
		try {
			resolveForwardedOptions({ ...parsed, model: value }, modelRuntime);
			return true;
		} catch {
			return false;
		}
	};
}

/**
 * Return whether a model value exactly names a live ID, canonical reference, or user alias.
 *
 * @example isExactCatalogModelReference([{ provider: "openai", id: "gpt-5" } as Model], "openai/gpt-5") // true
 */
function isExactCatalogModelReference(
	models: readonly Model[],
	value: string,
	provider: string | undefined,
): boolean {
	const normalizedValue = value.toLowerCase();
	const normalizedProvider = provider?.toLowerCase();
	const exactAliasMatch = models.some(
		(model) => model.name?.toLowerCase() === normalizedValue,
	);
	const exactReferenceMatch = models.some(
		(model) =>
			(normalizedProvider === undefined || model.provider.toLowerCase() === normalizedProvider) &&
			(model.id.toLowerCase() === normalizedValue ||
				`${model.provider}/${model.id}`.toLowerCase() === normalizedValue),
	);
	return exactAliasMatch || exactReferenceMatch;
}

/** Resolve forwarded runtime options against the child session's model runtime. */
export function resolveForwardedOptions(
	parsed: Args,
	modelRuntime: ModelRuntime,
): ForwardedOptions {
	const forwarded: ForwardedOptions = {};
	if (parsed.model) {
		if (!isExactCatalogModelReference(modelRuntime.getModels(), parsed.model, parsed.provider)) {
			const display = parsed.provider ? `${parsed.provider}/${parsed.model}` : parsed.model;
			throw new Error(`Model "${display}" not found in the live model catalog.`);
		}
		const nameMatch = modelRuntime
			.getModels()
			.find((m) => m.name?.toLowerCase() === parsed.model!.toLowerCase());
		if (nameMatch) {
			forwarded.model = nameMatch;
		} else {
			const resolved = resolveCliModel({
				cliProvider: parsed.provider,
				cliModel: parsed.model,
				cliThinking: parsed.thinking,
				modelRuntime,
			});
			if (resolved.error) throw new Error(resolved.error);
			forwarded.model = resolved.model;
			if (!parsed.thinking && resolved.thinkingLevel)
				forwarded.thinkingLevel = resolved.thinkingLevel;
		}
	}
	if (parsed.thinking) forwarded.thinkingLevel = parsed.thinking;
	return { ...forwarded, ...resolveToolOptions(parsed) };
}

/** Map parsed pi tool options onto child-session inputs; dispatch and attach share this. */
export function resolveToolOptions(parsed: Args): ChildToolOptions {
	const options: ChildToolOptions = {};
	if (parsed.noTools) options.noTools = "all";
	else if (parsed.noBuiltinTools) options.noTools = "builtin";
	if (parsed.tools) options.tools = parsed.tools;
	if (parsed.excludeTools) options.excludeTools = parsed.excludeTools;
	return options;
}

export function buildChildResourceLoaderOptions(
	parsed: Args,
	cwd: string,
): ChildResourceLoaderOptions | undefined {
	const options: ChildResourceLoaderOptions = {};
	if (parsed.systemPrompt !== undefined) options.systemPrompt = parsed.systemPrompt;
	if (parsed.appendSystemPrompt) options.appendSystemPrompt = parsed.appendSystemPrompt;
	if (parsed.extensions)
		options.additionalExtensionPaths = resolveResourcePaths(parsed.extensions, cwd);
	if (parsed.skills) options.additionalSkillPaths = resolveResourcePaths(parsed.skills, cwd);
	if (parsed.promptTemplates)
		options.additionalPromptTemplatePaths = resolveResourcePaths(parsed.promptTemplates, cwd);
	if (parsed.noExtensions) options.noExtensions = true;
	if (parsed.noSkills) options.noSkills = true;
	if (parsed.noPromptTemplates) options.noPromptTemplates = true;
	if (parsed.noThemes) options.noThemes = true;
	if (parsed.noContextFiles) options.noContextFiles = true;
	if (parsed.noMcp) options.disabledBuiltinExtensions = ["mcp"];
	return Object.keys(options).length > 0 ? options : undefined;
}

/** Resolve resource paths to absolute against the session cwd, matching how the CLI hands them to the loader. */
function resolveResourcePaths(values: string[], cwd: string): string[] {
	return values.map((value) => {
		// Package sources such as npm:<pkg> are not paths; pi resolves them itself.
		if (/^(npm|git|github|https?|ssh|builtin):/.test(value)) return value;
		if (value === "~" || value.startsWith("~/")) return path.join(os.homedir(), value.slice(1));
		return path.isAbsolute(value) ? value : path.resolve(cwd, value);
	});
}

function buildInheritedMessages(ctx: ExtensionCommandContext): AgentMessage[] {
	return structuredClone(buildSessionContext(ctx.sessionManager.getBranch()).messages);
}

async function runAgentLifecycle(
	pi: ExtensionAPI,
	isShuttingDown: () => boolean,
	task: string,
	model: Model,
	thinkingLevel: ThinkingLevel,
	forwarded: ForwardedOptions,
	inheritedMessages: AgentMessage[],
	services: AgentSessionServices,
	childSessionManager: SessionManager,
	runningAgent: RunningAgent,
	widget: UserAgentWidget,
): Promise<void> {
	let session: AgentSession | undefined;
	let unsubscribe: (() => void) | undefined;
	try {
		session = await createChildSession(
			model,
			thinkingLevel,
			forwarded,
			inheritedMessages,
			services,
			childSessionManager,
			runningAgent,
			widget,
		);
		unsubscribe = subscribeToChildSession(session, runningAgent, widget);
		const instruction = backgroundInstruction(task, inheritedMessages);
		await runChildTurns(pi, isShuttingDown, instruction, session, runningAgent, widget);
	} catch (error) {
		reportAgentFailure(runningAgent, widget, error);
	} finally {
		unsubscribe?.();
		if (session) {
			logSteering(runningAgent.id, "session-shutdown", { streaming: session.isStreaming });
			await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		}
	}
}

/** Show a failure that ended the child session's lifecycle. A failed turn does not end it: see parkFailedTurn. */
export function reportAgentFailure(
	runningAgent: RunningAgent,
	widget: UserAgentWidget,
	error: unknown,
): void {
	if (runningAgent.aborted) {
		logSteering(runningAgent.id, "agent-aborted");
		return;
	}
	recordFailure(runningAgent, error);
	widget.addFailed(runningAgent);
}

/** A failure is the user's concern: the row and the overlay show it, and s and r go back to the last good answer. */
function recordFailure(runningAgent: RunningAgent, error: unknown): void {
	const message = errorMessage(error);
	logSteering(runningAgent.id, "agent-error", { error: message });
	runningAgent.status = "error";
	runningAgent.completedAt = Date.now();
	runningAgent.error = message;
	runningAgent.mainContextState = "separate";
	runningAgent.lastAnswer = findLastAnswer(runningAgent);
	runningAgent.pendingSquashMessage = runningAgent.lastAnswer?.message;
	// Pi recorded nothing of a message it refused, so the last answer still stands. A cut-off answer is real
	// text that "continue" builds on. Anything else said during a failed try is no answer.
	const refused = runningAgent.unsentInstruction !== undefined;
	if (!refused && lastRequest(runningAgent.conversationMessages)?.stopReason !== "length")
		runningAgent.conversationMessages.push(failedTryMarker());
}

/**
 * Record a failed turn and park its agent, which stays steerable because its session is intact.
 * Resolves like waitForInstruction.
 */
async function parkFailedTurn(
	isShuttingDown: () => boolean,
	runningAgent: RunningAgent,
	widget: UserAgentWidget,
	error: unknown,
): Promise<string | undefined> {
	if (runningAgent.aborted) {
		logSteering(runningAgent.id, "agent-aborted");
		return undefined;
	}
	recordFailure(runningAgent, error);
	if (isShuttingDown()) return undefined;
	runningAgent.interruptRequested = false;
	runningAgent.status = "idle";
	widget.update();
	return waitForInstruction(runningAgent, widget);
}

/** Every background dispatch prefixes its task with this; attach recognizes it as the child's dispatch boundary. */
export const DISPATCH_PREAMBLE =
	"You are running in a forked background process now, concurrently with the main session. ";
/** A background dispatch from a session that already carries a dispatch preamble: a fork of a fork. */
export const REFORK_DISPATCH_PREAMBLE =
	"You are running in yet another forked background process now, concurrently with the main session. ";
/**
 * The -h or --tmux dispatch's preamble: that child is interactive, and the user may talk to it
 * where it runs. A pane sits beside the main session; a tab or workspace sits apart from it.
 *
 * @example placePreamble("herdr tab", false) // "You are running in a forked session now, in a herdr tab apart from the main session. The user may talk to you here. "
 */
export function placePreamble(place: InteractivePlace, forkedBefore: boolean): string {
	const fork = forkedBefore ? "yet another forked session" : "a forked session";
	const relation = place.endsWith(" pane") ? "beside" : "apart from";
	return `You are running in ${fork} now, in a ${place} ${relation} the main session. The user may talk to you here. `;
}
/** The only place preamble before tabs, workspaces and tmux: every older pane child carries it. */
export const PANE_DISPATCH_PREAMBLE = placePreamble("herdr pane", false);
const DISPATCH_PREAMBLES = [
	DISPATCH_PREAMBLE,
	REFORK_DISPATCH_PREAMBLE,
	...(Object.keys(PLACE_LAUNCHERS) as InteractivePlace[]).flatMap((place) => [
		placePreamble(place, false),
		placePreamble(place, true),
	]),
];

/** Whether a context already carries a dispatch preamble, so a dispatch from it is a fork of a fork. */
function carriesDispatchPreamble(messages: readonly AgentMessage[]): boolean {
	return messages.some((message) => dispatchTask(message) !== undefined);
}

/** What a background child is sent first: its task behind the preamble that fits what it inherited. */
export function backgroundInstruction(task: string, inheritedMessages: readonly AgentMessage[]): string {
	return (carriesDispatchPreamble(inheritedMessages) ? REFORK_DISPATCH_PREAMBLE : DISPATCH_PREAMBLE) + task;
}

/** The task of a user message that carries a dispatch preamble, or undefined for any other message. */
export function dispatchTask(message: AgentMessage): string | undefined {
	if (message.role !== "user") return undefined;
	const text = userMessageText(message);
	const preamble = DISPATCH_PREAMBLES.find((candidate) => text.startsWith(candidate));
	return preamble === undefined ? undefined : text.slice(preamble.length);
}

export function userMessageText(message: Extract<AgentMessage, { role: "user" }>): string {
	if (typeof message.content === "string") return message.content;
	return message.content
		.flatMap((part) => (part.type === "text" ? [part.text] : []))
		.join("\n");
}

/** Run turns on an initialized child session until it posts, retires, or shuts down. The initial instruction is sent verbatim. */
export async function runChildTurns(
	pi: ExtensionAPI,
	isShuttingDown: () => boolean,
	initialInstruction: string,
	session: AgentSession,
	runningAgent: RunningAgent,
	widget: UserAgentWidget,
): Promise<void> {
	let instruction: string | undefined = initialInstruction;
	while (instruction !== undefined) {
		try {
			return await runTurnsUntilFailure(pi, isShuttingDown, instruction, session, runningAgent, widget);
		} catch (error) {
			instruction = await parkFailedTurn(isShuttingDown, runningAgent, widget, error);
		}
	}
}

/** The turns of runChildTurns up to the first failed one, whose error it throws. */
async function runTurnsUntilFailure(
	pi: ExtensionAPI,
	isShuttingDown: () => boolean,
	initialInstruction: string,
	session: AgentSession,
	runningAgent: RunningAgent,
	widget: UserAgentWidget,
): Promise<void> {
	let instruction = initialInstruction;
	while (true) {
		if (runningAgent.aborted) return;
		const turnMessageStart = session.agent.state.messages.length;
		runningAgent.runAborted = false;
		if (!runningAgent.interruptRequested) {
			logSteering(runningAgent.id, "turn-prompt-started", {
				streaming: session.isStreaming,
				instructionLength: instruction.length,
			});
			await promptChild(session, runningAgent, instruction);
		}
		if (runningAgent.aborted) return;
		if (runningAgent.interruptRequested || runningAgent.runAborted) {
			const response = interruptedTurnResponse(
				session,
				turnMessageStart,
				runningAgent.interruptRequested ? "Interrupted by user." : "Run cancelled.",
			);
			runningAgent.interruptRequested = false;
			runningAgent.mainContextState = "separate";
			runningAgent.status = "done-waiting-to-post";
			runningAgent.completedAt = Date.now();
			runningAgent.responseText = response;
			const resultMessage = buildAgentResultMessage(runningAgent, { display: false });
			runningAgent.pendingSquashMessage = runningAgent.notifyMainAgent
				? undefined
				: resultMessage;
			if (isShuttingDown()) return;
			runningAgent.status = "idle";
			logSteering(runningAgent.id, "turn-interrupted", { turnCount: runningAgent.turnCount });
			widget.update();
			const next = await waitForInstruction(runningAgent, widget);
			if (next === undefined) return;
			instruction = next;
			continue;
		}

		const response = finalAnswer(runningAgent);
		logSteering(runningAgent.id, "turn-prompt-resolved", {
			responseLength: response.length,
			messageCount: session.agent.state.messages.length,
		});
		runningAgent.status = "done-waiting-to-post";
		runningAgent.completedAt = Date.now();
		runningAgent.responseText = response;
		const resultMessage = buildAgentResultMessage(runningAgent, { display: false });
		if (runningAgent.notifyMainAgent) {
			if (isShuttingDown()) {
				runningAgent.mainContextState = "separate";
				resultMessage.details.mainContextState = "separate";
				return;
			}
			widget.addCompleted(runningAgent, resultMessage, { squashable: false });
			const posted = postUserAgentResult(pi, isShuttingDown, true, resultMessage);
			runningAgent.status = posted ? "posted" : runningAgent.status;
			return;
		}
		runningAgent.pendingSquashMessage = resultMessage;
		if (isShuttingDown()) return;
		runningAgent.status = "idle";
		logSteering(runningAgent.id, "agent-idle", { turnCount: runningAgent.turnCount });
		widget.update();
		const next = await waitForInstruction(runningAgent, widget);
		if (next === undefined) return;
		instruction = next;
	}
}

/**
 * Send one instruction. Pi can reject a prompt before recording it, for example without a login;
 * that instruction then goes again ahead of the next one, or the chat would never learn its task.
 */
async function promptChild(
	session: AgentSession,
	runningAgent: RunningAgent,
	instruction: string,
): Promise<void> {
	const unsent = runningAgent.unsentInstruction;
	// Queued first, so it follows the unsent instruction into the same request.
	if (unsent !== undefined) await session.steer(instruction);
	runningAgent.unsentInstruction = unsent ?? instruction;
	const markSent = () => {
		runningAgent.unsentInstruction = undefined;
	};
	await session.prompt(runningAgent.unsentInstruction, { preflightResult: markSent });
	markSent();
}

function interruptedTurnResponse(session: AgentSession, turnMessageStart: number, reason: string): string {
	const assistantMessages = session.agent.state.messages
		.slice(turnMessageStart)
		.filter((message) => message.role === "assistant");
	const lastAssistantMessage = assistantMessages.at(-1);
	const partialResponse = lastAssistantMessage ? assistantText(lastAssistantMessage).trim() : "";
	if (!partialResponse) return reason;
	return `${reason}\n\n${partialResponse}`;
}

async function createChildSession(
	model: Model,
	thinkingLevel: ThinkingLevel,
	forwarded: ForwardedOptions,
	inheritedMessages: AgentMessage[],
	services: AgentSessionServices,
	childSessionManager: SessionManager,
	runningAgent: RunningAgent,
	widget: UserAgentWidget,
): Promise<AgentSession> {
	// Built while the session is still empty: that is the only path on which pi records the
	// model and thinking level, and without those entries a resumed child falls back to defaults.
	const { session } = await createAgentSessionFromServices({
		services,
		sessionManager: childSessionManager,
		model,
		thinkingLevel,
		tools: forwarded.tools,
		excludeTools: forwarded.excludeTools,
		noTools: forwarded.noTools,
	});

	runningAgent.session = session;
	runningAgent.status = "running";
	logSteering(runningAgent.id, "session-created", { streaming: session.isStreaming });
	if (runningAgent.aborted) void session.abort();
	widget.update();

	await session.bindExtensions({ mode: "print" });
	logSteering(runningAgent.id, "session-bound", { streaming: session.isStreaming });
	if (inheritedMessages.length > 0) {
		persistMessages(childSessionManager, inheritedMessages, []);
		// Again, after the snapshot: until the child answers, Pi would resume it with the model of main's last answer.
		childSessionManager.appendModelChange(model.provider, model.id);
		session.agent.state.messages = inheritedMessages;
		logSteering(runningAgent.id, "context-inherited", { messageCount: inheritedMessages.length });
	}
	return session;
}

/**
 * Mirror a message stream into a session file, each role through its own append method.
 * Seeds a child with its inherited snapshot (leading summary), and replays a rebase onto the
 * main session. A compaction with a keptTailCount maps its kept-tail boundary onto this file's
 * own entry ids, so the rebuilt context keeps the same messages verbatim the child kept — the
 * tail may reach back into the pre-replay context, whose per-message ids arrive as
 * priorContextEntryIds (empty when seeding a child).
 */
export function persistMessages(
	sessionManager: SessionManager,
	messages: readonly AgentMessage[],
	priorContextEntryIds: readonly string[],
): void {
	// One id per context message, prior context first; every appended entry projects to one message.
	const entryIdsPerMessage: string[] = [...priorContextEntryIds];
	for (const message of messages) {
		if (message.role === "compactionSummary") {
			const keptTailCount = (message as ChildCompactionMessage).keptTailCount ?? 0;
			const firstKeptEntryId =
				keptTailCount > 0 ? (entryIdsPerMessage[entryIdsPerMessage.length - keptTailCount] ?? "") : "";
			entryIdsPerMessage.push(
				sessionManager.appendCompaction(message.summary, firstKeptEntryId, message.tokensBefore),
			);
		} else if (message.role === "branchSummary")
			entryIdsPerMessage.push(
				sessionManager.branchWithSummary(sessionManager.getLeafId(), message.summary),
			);
		else if (message.role === "custom")
			entryIdsPerMessage.push(
				sessionManager.appendCustomMessageEntry(
					message.customType,
					message.content,
					message.display,
					message.details,
				),
			);
		else entryIdsPerMessage.push(sessionManager.appendMessage(message));
	}
}

/** Parks an idle agent until the user resumes it with another instruction (resolves with it) or retires it (resolves undefined). */
export function waitForInstruction(
	agent: RunningAgent,
	widget: { update(): void },
): Promise<string | undefined> {
	return new Promise((resolve) => {
		const settle = (instruction: string | undefined) => {
			agent.resume = undefined;
			agent.retire = undefined;
			resolve(instruction);
		};
		agent.resume = (instruction) => {
			logSteering(agent.id, "agent-resumed", { instructionLength: instruction.length });
			agent.mainContextState = agent.notifyMainAgent ? "will-squash" : "separate";
			agent.status = "running";
			agent.turnStartedAt = Date.now();
			agent.completedAt = undefined;
			agent.error = undefined;
			settle(instruction);
			widget.update();
		};
		agent.retire = () => {
			logSteering(agent.id, "agent-retired", { status: agent.status });
			settle(undefined);
		};
	});
}

export function subscribeToChildSession(
	session: AgentSession,
	runningAgent: RunningAgent,
	widget: UserAgentWidget,
): () => void {
	return session.subscribe((event: AgentSessionEvent) => {
		if (event.type === "compaction_end" && !event.aborted && event.result) {
			// Compaction never emits message events; capture it here or the rebase stream misses it.
			// Pi repeats the request that was too long or cut off, and leaves the first try out of its context.
			if (event.willRetry) {
				const repeated = lastRequest(runningAgent.conversationMessages);
				runningAgent.conversationMessages = runningAgent.conversationMessages.filter((message) => message !== repeated);
			}
			// At this instant the live context is exactly [summary, kept tail], so the tail is countable.
			// A rebase leaves failed requests out, so they don't count.
			const keptTailCount = session.agent.state.messages.slice(1).filter((message) => !isFailedRequest(message)).length;
			const compactionMessage: ChildCompactionMessage = {
				role: "compactionSummary",
				summary: event.result.summary,
				tokensBefore: event.result.tokensBefore,
				timestamp: Date.now(),
				keptTailCount,
			};
			runningAgent.conversationMessages.push(compactionMessage);
			logSteering(runningAgent.id, "child-compacted", { keptTailCount });
		}
		if (event.type === "agent_start")
			logSteering(runningAgent.id, "child-agent-started", { streaming: session.isStreaming });
		if (event.type === "agent_end")
			logSteering(runningAgent.id, "child-agent-ended", {
				streaming: session.isStreaming,
				messageCount: event.messages.length,
			});
		if (event.type === "agent_settled") {
			runningAgent.runAborted = event.aborted;
			logSteering(runningAgent.id, "child-agent-settled", { streaming: session.isStreaming, aborted: event.aborted });
		}
		if (event.type === "turn_start")
			logSteering(runningAgent.id, "turn-started", { streaming: session.isStreaming });
		if (event.type === "turn_end")
			logSteering(runningAgent.id, "turn-ended", { streaming: session.isStreaming });
		if (event.type === "message_start")
			logSteering(runningAgent.id, "message-started", {
				role: event.message.role,
				streaming: session.isStreaming,
			});
		const finalizedMessageUpdate =
			event.type === "message_update" && event.assistantMessageEvent.type.endsWith("_end");
		if (event.type === "message_update" && event.message.role === "assistant")
			runningAgent.streamingMessage = event.message;
		if (event.type === "message_end") {
			runningAgent.streamingMessage = undefined;
			runningAgent.conversationMessages.push(structuredClone(event.message));
		}
		if (finalizedMessageUpdate || event.type === "message_end")
			runningAgent.latestFinalizedMessage = structuredClone(event.message);
		if (
			finalizedMessageUpdate &&
			event.message.role === "assistant" &&
			event.assistantMessageEvent.type === "text_end"
		) {
			runningAgent.responseText = assistantText(event.message);
		}
		if (event.type === "message_end" && event.message.role === "assistant")
			runningAgent.responseText = assistantText(event.message);
		if (event.type === "tool_execution_start") {
			runningAgent.activeTools.set(event.toolCallId, event.toolName);
		}
		if (event.type === "tool_execution_update" && usesRichToolRenderer(event.toolName)) {
			const updates = runningAgent.liveToolUpdates ??= { revision: 0, partialResults: new Map() };
			updates.partialResults.set(event.toolCallId, event.partialResult);
			updates.revision += 1;
		}
		if (event.type === "tool_execution_end") {
			runningAgent.liveToolUpdates?.partialResults.delete(event.toolCallId);
			runningAgent.activeTools.delete(event.toolCallId);
			runningAgent.toolUses += 1;
		}
		if (event.type === "turn_end") {
			runningAgent.turnCount += 1;
		}
		if (event.type === "message_update" && !finalizedMessageUpdate) return;
		widget.update();
	});
}

export function assistantText(message: AssistantMessage): string {
	return message.content
		.filter((part) => part.type === "text")
		.map((part) => part.text)
		.join("\n");
}

export function lastRequest(messages: readonly AgentMessage[]): AssistantMessage | undefined {
	return messages.findLast((message): message is AssistantMessage => message.role === "assistant");
}

/**
 * Why a run that ended with this request has no complete answer; undefined when it has one. The one
 * place that decides whether a side chat succeeded, live or attached.
 */
export function runFailure(request: AssistantMessage | undefined): string | undefined {
	if (!request) return "Side chat finished without an assistant message";
	if (request.stopReason === "length") return "Response was truncated before completion.";
	if (request.stopReason !== "stop" && request.stopReason !== "toolUse")
		return request.errorMessage ?? `Side chat ${request.stopReason}`;
	return assistantText(request).trim() ? undefined : "Side chat returned no text response";
}

/**
 * What s and r still bring in after a failure, live or attached: the conversation up to the last
 * complete answer, also when the failure came later in the same run.
 */
export function findLastAnswer(agent: RunningAgent): LastAnswer | undefined {
	const messages = agent.conversationMessages;
	const index = messages.findLastIndex((_message, candidate) => isAnswer(messages, candidate));
	if (index === -1) return undefined;
	const messageCount = nextStep(messages, index);
	const answered = {
		...agent,
		conversationMessages: messages.slice(0, messageCount),
		responseText: assistantText(messages[index] as AssistantMessage).trim(),
	};
	return { message: buildAgentResultMessage(answered, { display: false }), messageCount };
}

/**
 * Whether the message is a complete answer, not something said beside a tool call before more work.
 * A tool can end a run too. Then nothing follows its result, or a user message that is newer than
 * the result; one sent during the tool call is older.
 */
function isAnswer(messages: readonly AgentMessage[], index: number): boolean {
	const message = messages[index]!;
	if (message.role !== "assistant" || runFailure(message) !== undefined) return false;
	if (message.stopReason === "stop") return true;
	const nextIndex = nextStep(messages, index);
	const next = messages[nextIndex];
	if (next === undefined) return true;
	// Pi stamps its own system message when it sends the user's, so that one is newer.
	const between = messages.slice(index + 1, nextIndex).filter((candidate) => candidate.role !== "system");
	return next.role === "user" && between.every((candidate) => candidate.timestamp < next.timestamp);
}

/** The index of the user message or model request that follows this message, or the end. */
function nextStep(messages: readonly AgentMessage[], index: number): number {
	const next = messages.findIndex(
		(message, candidate) => candidate > index && (message.role === "user" || message.role === "assistant"),
	);
	return next === -1 ? messages.length : next;
}

/**
 * The answer that ended the run; throws when it failed. Reads the chat's own messages, not the model's
 * context: Pi takes failed and cut-off requests out of that one, which leaves an older answer last,
 * perhaps the main agent's.
 */
function finalAnswer(runningAgent: RunningAgent): string {
	const request = lastRequest(runningAgent.conversationMessages);
	const failure = runFailure(request);
	if (failure !== undefined) throw new Error(failure);
	return assistantText(request!).trim();
}
