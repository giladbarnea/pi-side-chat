import { type Component, Text } from "@earendil-works/pi-tui";
import type {
	AgentCommandDetails,
	AgentEntryData,
	AgentMessage,
	AgentResultMessage,
	AttachedEntryData,
	DetachedEntryData,
	ExtensionAPI,
	ExtensionCommandContext,
	RebasedEntryData,
	RunningAgent,
} from "./shared.js";
import {
	ATTACHED_ENTRY_TYPE,
	contextLabel,
	DETACHED_ENTRY_TYPE,
	errorMessage,
	escapeAttribute,
	isFailedRequest,
	mainContextLabel,
	MESSAGE_TYPE,
	REBASED_ENTRY_TYPE,
} from "./shared.js";
import { GLYPHS } from "./tool-render/constants.js";
import { toolLabel } from "./tool-render/theme.js";

/** Show the user why a command failed, outside the main agent's context. Without a UI, Pi prints the thrown error to stderr. */
export function reportCommandError(ctx: ExtensionCommandContext, error: unknown): void {
	if (!ctx.hasUI) throw error;
	ctx.ui.notify(errorMessage(error), "error");
}

/**
 * Select the squashed role messages from a child transcript.
 *
 * @example selectSquashedMessages([{ role: "user", content: "hello", timestamp: 0 }]).length // 1
 */
type SquashedMessage = Extract<AgentMessage, { role: "user" | "assistant" }>;

export function selectSquashedMessages(messages: readonly AgentMessage[]): SquashedMessage[] {
	const selected: SquashedMessage[] = [];
	let latestAssistant: Extract<AgentMessage, { role: "assistant" }> | undefined;
	for (const message of messages) {
		if (endsWithoutAnswer(message)) latestAssistant = undefined;
		else if (message.role === "assistant" && roleMessageText(message).trim()) latestAssistant = message;
		if (message.role !== "user") continue;
		if (latestAssistant) selected.push(latestAssistant);
		latestAssistant = undefined;
		selected.push(message);
	}
	if (latestAssistant) selected.push(latestAssistant);
	return selected;
}

/** Whether a try ended here without an answer, so that nothing said earlier in it passes for one. */
function endsWithoutAnswer(message: AgentMessage): boolean {
	if (message.role === "custom") return message.customType === MESSAGE_TYPE;
	if (message.role !== "assistant") return false;
	return isFailedRequest(message) || (message.stopReason === "stop" && !roleMessageText(message).trim());
}

export function buildMessageDetails(agent: RunningAgent): AgentCommandDetails {
	return {
		agentId: agent.id,
		command: agent.command,
		mainContextState: agent.mainContextState,
		inheritedContext: agent.inheritedContext,
		model: agent.model,
		modelLabel: agent.modelLabel,
		task: agent.task,
		ok: true,
		durationMs: (agent.completedAt ?? Date.now()) - agent.turnStartedAt,
		toolUses: agent.toolUses,
		turnCount: agent.turnCount,
		responseText: agent.responseText,
	};
}

/** Build the canonical parent-session message used by immediate and late result delivery. */
export function buildAgentResultMessage(
	agent: RunningAgent,
	options: { display: boolean },
): AgentResultMessage {
	return {
		customType: MESSAGE_TYPE,
		content: formatResultMessage(agent),
		display: options.display,
		details: buildMessageDetails(agent),
	};
}

const SQUASHED_CONVERSATION_PREFACE =
	"The user has dispatched a background sub-agent with a task. The sub-agent is done. The following is the back and forth between them:";

export function formatResultMessage(agent: RunningAgent): string {
	const messages = selectSquashedMessages(agent.conversationMessages);
	const lines = [
		SQUASHED_CONVERSATION_PREFACE,
		`<user_agent model="${escapeAttribute(agent.model)}" inherited_context="${agent.inheritedContext}">`,
	];
	let firstUserMessage = true;
	for (const [index, message] of messages.entries()) {
		const tag = message.role === "user" ? "user_message" : "assistant_response";
		const content =
			message.role === "user" && firstUserMessage ? agent.task : roleMessageText(message);
		if (message.role === "user") firstUserMessage = false;
		lines.push(
			`  <${tag} i=${index + 1}>`,
			...content.split("\n").map((line) => `  ${line}`),
			`  </${tag}>`,
		);
	}
	lines.push("</user_agent>");
	return lines.join("\n");
}

function roleMessageText(message: SquashedMessage): string {
	if (typeof message.content === "string") return message.content;
	return message.content
		.flatMap((part) => (part.type === "text" ? [part.text] : []))
		.join("\n");
}

export function formatStartNotification(agent: RunningAgent): string {
	return [
		`Started /${agent.command}`,
		agent.modelLabel,
		contextLabel(agent.inheritedContext),
		mainContextLabel(agent.mainContextState),
	]
		.filter(Boolean)
		.join(" · ");
}

export function registerUserAgentRenderer(pi: ExtensionAPI): void {
	const hiddenResult: Component = { render: () => [], invalidate: () => undefined };
	pi.registerMessageRenderer<AgentCommandDetails>(MESSAGE_TYPE, (message, state, theme) => {
		const details = message.details;
		if (!details || details.agentId || details.inheritedContext !== undefined || details.ok)
			return hiddenResult;
		const [firstLine, ...rest] = details.error!.split(/\r?\n/);
		const header = `${theme.fg("error", GLYPHS.bullet)}${toolLabel(theme, `/${details.command}`)}${theme.fg("dim", GLYPHS.dot)}${theme.fg("error", firstLine!)}`;
		const shown = state.expanded ? rest.map((line) => `  ${theme.fg("error", line)}`) : [];
		return new Text([header, ...shown].join("\n"), 1, 0);
	});
	pi.registerEntryRenderer<AgentEntryData>(MESSAGE_TYPE, () => hiddenResult);
	// Pi's chat container does not pad renderer components; its own chat lines self-pad with paddingX 1.
	pi.registerEntryRenderer<DetachedEntryData>(DETACHED_ENTRY_TYPE, (entry, _state, theme) =>
		entry.data
			? new Text(theme.fg("dim", `Detached session ${entry.data.sessionId}`), 1, 0)
			: undefined,
	);
	pi.registerEntryRenderer<AttachedEntryData>(ATTACHED_ENTRY_TYPE, (entry, _state, theme) =>
		entry.data
			? new Text(theme.fg("dim", `Attached session ${entry.data.sessionId}`), 1, 0)
			: undefined,
	);
	pi.registerEntryRenderer<RebasedEntryData>(REBASED_ENTRY_TYPE, (entry, _state, theme) =>
		entry.data ? new Text(theme.fg("dim", formatRebasedLine(entry.data)), 1, 0) : undefined,
	);
}

function formatRebasedLine(data: RebasedEntryData): string {
	const base = `Rebased session ${data.sessionId} into this conversation`;
	if (!data.stats) return base;
	const parts = [
		`added ${data.stats.messageCount} message${data.stats.messageCount === 1 ? "" : "s"}`,
		`~${formatTokenCount(data.stats.tokenEstimate)} tokens`,
	];
	if (data.stats.compactionCount > 0)
		parts.push(
			`${data.stats.compactionCount} compaction event${data.stats.compactionCount === 1 ? "" : "s"}`,
		);
	return `${base} (${parts.join(", ")})`;
}

/**
 * @example formatTokenCount(135_264) // "135K"
 * @example formatTokenCount(12) // "12"
 */
function formatTokenCount(tokens: number): string {
	return tokens < 1000 ? `${tokens}` : `${Math.round(tokens / 1000)}K`;
}

