import * as childProcess from "node:child_process";
import {
	type AgentSession,
	ToolExecutionComponent,
	type ToolRenderers,
} from "@earendil-works/pi-coding-agent";
import {
	type Component,
	getKeybindings,
	Input,
	Markdown,
	type MarkdownTheme,
	matchesKey,
	sliceByColumn,
	type TUI,
	type TuiMouseEvent,
	type TuiMouseEventResult,
	truncateToWidth,
	visibleWidth,
	wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { renderAgentContextMeter } from "./context-meter.js";
import type { AgentMessage, AssistantMessage, CompletedAgent, RunningAgent, Theme } from "./shared.js";
import {
	CONFIRMATION_WINDOW_MS,
	errorMessage,
	TimedConfirmation,
	formatMs,
	formatToolUses,
	formatTurns,
	logSteering,
	mainContextLabel,
	truncatePlain,
	usesRichToolRenderer,
} from "./shared.js";
import {
	describeToolCall,
	indexToolMessages,
	renderOrphanToolResult,
	renderToolCall,
	type ToolCallPart,
	type ToolIndex,
	type ToolResultLike,
} from "./tool-render/index.js";

export type ViewableAgent = RunningAgent | CompletedAgent;
export type AgentViewerAction = "hide" | "detach";

/** What the overlay can do to its agent, provided by the widget that owns the agent. */
export type AgentViewerActions = {
	canSquashMainContext(): boolean;
	squashMainContext(): void;
	canRebaseMainContext(): boolean;
	rebaseMainContext(): void;
	rebaseBlockReason(): string | undefined;
	rebaseDetachCount(): number;
	interrupt(): void;
	/** Why h is withheld right now; undefined when the agent can open in a herdr pane. */
	herdrBlockReason(): string | undefined;
	/** Hand the session to a Pi in a new herdr pane; rejects with the reason on failure. */
	openInHerdr(): Promise<void>;
};

export type ActivityDescription = {
	text: string;
	truncation: "middle" | "tail";
};

type AssistantContentPart = Extract<AgentMessage, { role: "assistant" }>["content"][number];

const ANSI_SEQUENCE_PATTERN = "\\x1b\\[[0-?]*[ -/]*[@-~]";
const LEADING_RENDERED_WHITESPACE = new RegExp(`^((?:${ANSI_SEQUENCE_PATTERN})*)\\s+`);
const TRAILING_RENDERED_WHITESPACE = new RegExp(`\\s+((?:${ANSI_SEQUENCE_PATTERN})*)$`);
const MIDDLE_TRUNCATION_PLACEHOLDER = "…";

export function describeActivity(agent: RunningAgent): ActivityDescription {
	if (agent.status === "done-waiting-to-post")
		return { text: "done; posting result…", truncation: "tail" };
	if (agent.status === "error" || agentFailed(agent))
		return { text: `Error: ${agent.error ?? "unknown"}`, truncation: "tail" };
	if (agent.status === "idle") return { text: agent.responseText, truncation: "tail" };
	if (agent.status === "starting") return { text: "starting child session…", truncation: "tail" };
	if (!agent.latestFinalizedMessage) return { text: "", truncation: "tail" };
	return describeMessage(agent.latestFinalizedMessage);
}

function describeMessage(message: AgentMessage): ActivityDescription {
	switch (message.role) {
		case "assistant":
			return (
				message.content
					.map(describeAssistantPart)
					.filter((activity) => activity.text.trim())
					.at(-1) ?? { text: "", truncation: "tail" }
			);
		case "user":
		case "custom":
			return {
				text:
					typeof message.content === "string"
						? message.content
						: message.content
								.flatMap((part) => (part.type === "text" ? [part.text] : []))
								.join("\n"),
				truncation: "tail",
			};
		case "toolResult": {
			const toolName = `\`${message.toolName}\``;
			const output = message.content
				.flatMap((part) => (part.type === "text" ? [part.text] : []))
				.join("\n");
			return { text: output ? `${toolName}: ${output}` : toolName, truncation: "middle" };
		}
		case "bashExecution":
			return { text: message.output || message.command, truncation: "middle" };
		case "branchSummary":
		case "compactionSummary":
			return { text: message.summary, truncation: "tail" };
	}
}

function describeAssistantPart(part: AssistantContentPart): ActivityDescription {
	if (part.type === "text") return { text: part.text, truncation: "tail" };
	if (part.type === "thinking") return { text: part.thinking, truncation: "middle" };
	return { text: describeToolCall(part as ToolCallPart), truncation: "middle" };
}

/**
 * One line of activity in `color`. The raw text is cut to the width first and each kept side renders as Markdown on its own
 * (pi-simple-team#76), so markup whose partner was cut off stays literal. The omission marker is plain dim text.
 */
export function renderActivity(
	description: ActivityDescription,
	width: number,
	theme: Theme,
	color: "dim" | "error" = "dim",
): string {
	if (width <= 0) return "";
	const limit = Math.min(4096, Math.max(128, width * 4));
	const { text, truncation } = description;
	const omitted = text.length > limit;
	const headLength = truncation === "tail" ? limit : Math.ceil(limit / 2);
	const head = collapseWhitespace(omitted ? text.slice(0, headLength) : text);
	if (!omitted && visibleWidth(head) <= width) return renderMarkdownLine(head, theme, color);
	const tail = collapseWhitespace(omitted ? text.slice(Math.ceil(limit / 2) - limit) : text);
	const marker = truncation === "tail" ? "..." : MIDDLE_TRUNCATION_PLACEHOLDER;
	const room = width - visibleWidth(marker);
	if (room <= 0) return theme.fg("dim", sliceByColumn(marker, 0, width));
	const headWidth = truncation === "tail" ? room : Math.ceil(room / 2);
	const tailWidth = room - headWidth;
	return [
		renderMarkdownLine(sliceByColumn(head, 0, headWidth, true), theme, color),
		theme.fg("dim", marker),
		renderMarkdownLine(sliceByColumn(tail, visibleWidth(tail) - tailWidth, tailWidth, true), theme, color),
	].join("");
}

/** @example collapseWhitespace(" a\n\n b ") // "a b" */
function collapseWhitespace(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/** One-line Markdown in `color`, never wider than its source: a fragment whose rendering grows keeps its source. */
function renderMarkdownLine(source: string, theme: Theme, color: "dim" | "error"): string {
	const tone = (text: string) => theme.fg(color, text);
	const sourceWidth = visibleWidth(source);
	const rendered = new Markdown(source, 0, 0, previewMarkdownTheme(theme, color), { color: tone })
		.render(Math.max(1, sourceWidth))
		.map(trimRenderedLine)
		.filter((line) => visibleWidth(line) > 0)
		.join(" ");
	return visibleWidth(rendered) <= sourceWidth ? rendered : tone(source);
}

function trimRenderedLine(line: string): string {
	return line
		.replace(LEADING_RENDERED_WHITESPACE, "$1")
		.replace(TRAILING_RENDERED_WHITESPACE, "$1");
}

const VIEWER_CHROME_LINES = 6;
const VIEWER_MIN_VIEWPORT = 3;
const VIEWER_HEIGHT_PCT = 85;
const COPY_FEEDBACK_MS = 1500;

type CopyTarget = "response" | "session-id";

class OverlayToolExecution extends ToolExecutionComponent {
	private closed = false;

	override invalidate(): void {
		if (!this.closed) super.invalidate();
	}

	close(pending: boolean): void {
		this.closed = true;
		// A final render releases execution-scoped resources such as Pretty Bash’s timer.
		// This is a display-only result, never delivered to the child session.
		if (pending) this.updateResult({ content: [], isError: false });
	}
}

class RichToolRow {
	private readonly component: OverlayToolExecution;
	private readonly refreshReminderState: boolean;
	private shownArguments: ToolCallPart["arguments"];
	private argumentsComplete = false;
	private started = false;
	private settled = false;
	private partial: ToolResultLike | undefined;
	private rendered: { width: number; lines: readonly string[] } | undefined;
	private repaint: (() => void) | undefined;

	constructor(
		call: ToolCallPart,
		renderers: ToolRenderers,
		cwd: string,
		expanded: boolean,
		repaint: () => void,
		private readonly allowPlainFallback: boolean,
	) {
		this.refreshReminderState = call.name === "schedule_wake" || call.name === "schedule_reminder";
		// Pi 1.10 and 1.11 only use this TUI dependency to request a repaint. Invalidate our
		// own row and transcript caches too; otherwise timer and preview updates stay stale.
		const ui = {
			requestRender: () => {
				this.rendered = undefined;
				this.repaint?.();
			},
		} as TUI;
		this.component = new OverlayToolExecution(
			call.name,
			call.id,
			call.arguments,
			{ showImages: false, outputPad: 0 },
			renderers,
			ui,
			cwd,
		);
		this.shownArguments = call.arguments;
		if (expanded) this.component.setExpanded(expanded);
		this.repaint = repaint;
	}

	setExpanded(expanded: boolean): void {
		this.component.setExpanded(expanded);
		this.rendered = undefined;
	}

	invalidate(): void {
		this.rendered = undefined;
		this.component.invalidate();
	}

	dispose(): void {
		this.repaint = undefined;
		this.component.close(this.started && !this.settled);
	}

	/** Follow the arguments while the model writes them, as Pi's own chat does. */
	private updateArguments(call: ToolCallPart, streaming: boolean): void {
		if (this.argumentsComplete || (streaming && call.arguments === this.shownArguments)) return;
		// The frame being drawn already shows this change, so it must not request another one.
		const repaint = this.repaint;
		this.repaint = undefined;
		this.shownArguments = call.arguments;
		this.component.updateArgs(call.arguments);
		if (!streaming) this.component.setArgsComplete();
		this.argumentsComplete = !streaming;
		this.repaint = repaint;
	}

	render(
		width: number,
		call: ToolCallPart,
		streaming: boolean,
		finalResult: ToolResultLike | undefined,
		active: boolean,
		partial: ToolResultLike | undefined,
	): readonly string[] | undefined {
		this.updateArguments(call, streaming);
		if (!this.started && active && !finalResult) {
			this.started = true;
			this.component.markExecutionStarted();
		}
		if (!this.settled && (finalResult || partial !== this.partial)) {
			const result = finalResult ?? partial;
			this.component.updateResult(
				{
					content: result?.content ?? [],
					details: result?.details,
					isError: result?.isError === true,
					durationMs: result?.durationMs,
				},
				!finalResult,
			);
			this.settled = finalResult !== undefined;
			this.partial = this.settled ? undefined : partial;
			this.rendered = undefined;
		}
		// A later child message can mean a previously scheduled reminder was cancelled or delivered.
		const refreshState = this.refreshReminderState && this.settled;
		if (!refreshState && this.rendered?.width === width) return this.rendered.lines;
		let lines: readonly string[];
		try {
			lines = this.component.render(width);
		} catch (error) {
			if (!this.allowPlainFallback) throw error;
			return undefined;
		}
		if (!refreshState) this.rendered = { width, lines };
		return lines;
	}
}

/** Focus-capturing overlay that shows an agent's live or finished response. */
export class AgentViewer implements Component {
	private scrollOffset = 0;
	private autoScroll = true;
	private lastWidth = 0;
	private copied: CopyTarget | undefined;
	private copiedTimer: ReturnType<typeof setTimeout> | undefined;
	/** A transient footer notice explaining why an action did nothing. */
	private warning: string | undefined;
	private warningTimer: ReturnType<typeof setTimeout> | undefined;
	private herdrPending = false;
	/** One confirmation slot for both destructive overlay actions. */
	private readonly confirmation = new TimedConfirmation<"detach" | "rebase">(() =>
		this.tui.requestRender(),
	);
	private composer: Input | undefined;
	/** Rich tool rendering is far too costly to repeat on every widget tick. */
	private renderedContent: { key: string; lines: string[] } | undefined;
	/** Kept apart, so that a message being written redraws without the whole transcript above it. */
	private renderedStream: { above: string[]; length: number; lines: string[] } | undefined;
	/** Pi's expand action toggles the rows that installed renderers draw, as in the main transcript. */
	private toolsExpanded = false;
	/** Renderers keep state per call. Undefined: no compatible renderer, including one that failed. */
	private readonly richToolRows = new Map<string, RichToolRow | undefined>();

	constructor(
		private readonly tui: TUI,
		private readonly agent: ViewableAgent,
		private readonly theme: Theme,
		private readonly done: (result: AgentViewerAction) => void,
		private readonly actions: AgentViewerActions,
	) {}

	handleInput(data: string): void {
		if (matchesKey(data, "ctrl+x") && isLiveAgent(this.agent)) {
			this.confirmation.cancel();
			this.actions.interrupt();
			this.tui.requestRender();
			return;
		}
		if (this.composer) {
			this.confirmation.cancel();
			if (!this.scrollByNavigationKey(data)) this.composer.handleInput(data);
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "d")) {
			this.requestDetach();
			return;
		}
		if (!matchesKey(data, "r")) this.confirmation.cancel();
		if (getKeybindings().matches(data, "app.tools.expand")) {
			this.toggleToolsExpanded();
			return;
		}
		if (matchesKey(data, "escape") || matchesKey(data, "q")) {
			this.done("hide");
			return;
		}
		if (matchesKey(data, "enter") && this.canSteer()) {
			this.openComposer();
			return;
		}
		if (matchesKey(data, "c")) {
			this.copyResponse();
			return;
		}
		if (matchesKey(data, "i")) {
			this.copyToClipboard(this.agent.sessionId, "session-id");
			return;
		}
		if (matchesKey(data, "s") && this.actions.canSquashMainContext()) {
			this.actions.squashMainContext();
			this.tui.requestRender();
			return;
		}
		if (matchesKey(data, "r")) {
			if (this.actions.canRebaseMainContext()) {
				if (this.actions.rebaseDetachCount() > 0 && !this.confirmation.press("rebase")) {
					this.tui.requestRender();
					return;
				}
				// Close the overlay: the payoff is the rebased conversation now sitting in the main transcript.
				this.actions.rebaseMainContext();
				this.done("hide");
				return;
			}
			this.confirmation.cancel();
			const reason = this.actions.rebaseBlockReason();
			if (reason) {
				this.showWarning(`Can't rebase: ${reason}`);
				return;
			}
		}
		if (matchesKey(data, "h")) {
			this.requestHerdr();
			return;
		}
		if (this.scrollByNavigationKey(data)) return;
		if (matchesKey(data, "k")) this.scrollBy(-1);
		else if (matchesKey(data, "j")) this.scrollBy(1);
		else if (matchesKey(data, "home")) this.scrollBy(-Infinity);
		else if (matchesKey(data, "end")) this.scrollBy(Infinity);
	}

	/**
	 * Arrow and page keys scroll the transcript in every overlay state. The single-line steer
	 * editor has no use for them, while letters and Home/End stay with it.
	 */
	private scrollByNavigationKey(data: string): boolean {
		const viewport = this.viewportHeight();
		const step = matchesKey(data, "up")
			? -1
			: matchesKey(data, "down")
				? 1
				: matchesKey(data, "pageUp") || matchesKey(data, "shift+up")
					? -viewport
					: matchesKey(data, "pageDown") || matchesKey(data, "shift+down")
						? viewport
						: undefined;
		if (step === undefined) return false;
		this.scrollBy(step);
		return true;
	}

	/** Pi's fullscreen mode offers wheel events to the overlay under the pointer; other mouse events stay Pi's. */
	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (event.type !== "wheel" || !event.wheelDelta) return undefined;
		this.scrollBy(event.wheelDelta);
		return { handled: true };
	}

	private scrollBy(lines: number): void {
		const maxScroll = Math.max(
			0,
			this.contentLines(this.innerWidth(this.lastWidth)).length - this.viewportHeight(),
		);
		this.scrollOffset = Math.min(maxScroll, Math.max(0, this.scrollOffset + lines));
		this.autoScroll = this.scrollOffset >= maxScroll;
	}

	render(width: number): string[] {
		if (width < 6) return [];
		this.lastWidth = width;
		const th = this.theme;
		const innerW = this.innerWidth(width);
		const pad = (text: string, length: number) =>
			text + " ".repeat(Math.max(0, length - visibleWidth(text)));
		const row = (content: string) =>
			`${th.fg("border", "│")} ${truncateToWidth(pad(content, innerW), innerW)} ${th.fg("border", "│")}`;
		const hrTop = th.fg("border", `╭${"─".repeat(width - 2)}╮`);
		const hrBot = th.fg("border", `╰${"─".repeat(width - 2)}╯`);
		const hrMid = row(th.fg("dim", "─".repeat(innerW)));

		const lines: string[] = [hrTop];
		const running = isRunningAgent(this.agent);
		const live = isLiveAgent(this.agent);
		const failed = agentFailed(this.agent);
		const icon = live ? th.fg("accent", "●") : failed ? th.fg("error", "✗") : th.fg("success", "✓");
		const idle = running && this.agent.status === "idle";
		const stats: string[] = [];
		if (this.agent.turnCount > 0) stats.push(formatTurns(this.agent.turnCount));
		if (this.agent.toolUses > 0) stats.push(formatToolUses(this.agent.toolUses));
		stats.push(
			formatMs(
				running
					? (this.agent.completedAt ?? Date.now()) - this.agent.turnStartedAt
					: this.agent.durationMs,
			),
		);
		const paneLabel = running ? undefined : this.agent.paneLabel;
		const status = live
			? "running"
			: paneLabel
				? paneLabel
				: failed
					? "failed"
					: idle
						? "idle"
						: "completed";
		const metadata = [
			th.fg("dim", this.agent.modelLabel),
			renderAgentContextMeter(this.agent, th, { showPercentage: true }),
			th.fg("dim", status),
			...stats.map((stat) => th.fg("dim", stat)),
			th.fg("dim", this.agent.sessionId),
		]
			.filter(Boolean)
			.join(` ${th.fg("dim", "·")} `);
		const header = [
			icon,
			th.bold(`/${this.agent.command}`),
			th.fg("muted", truncatePlain(this.agent.task, 60)),
			th.fg("dim", "·"),
			metadata,
		]
			.filter(Boolean)
			.join(" ");
		lines.push(row(header));
		lines.push(hrMid);

		const content = this.contentLines(innerW);
		const viewport = this.viewportHeight();
		const maxScroll = Math.max(0, content.length - viewport);
		if (this.autoScroll || this.scrollOffset > maxScroll) this.scrollOffset = maxScroll;
		const visible = content.slice(this.scrollOffset, this.scrollOffset + viewport);
		for (let index = 0; index < viewport; index += 1) lines.push(row(visible[index] ?? ""));

		lines.push(hrMid);
		if (this.composer) {
			lines.push(row(this.composer.render(innerW)[0] ?? ""));
			const composeLeft = th.fg("accent", "✎ steer");
			const composeHint = th.fg("dim", "Enter send · Esc cancel");
			lines.push(
				row(
					composeLeft +
						" ".repeat(
							Math.max(1, innerW - visibleWidth(composeLeft) - visibleWidth(composeHint)),
						) +
						composeHint,
				),
			);
		} else if (this.confirmation.isArmedOn("rebase")) {
			const detachCount = this.actions.rebaseDetachCount();
			lines.push(
				row(
					th.fg(
						"warning",
						`⚠ Rebase will detach ${detachCount} other side chat session${detachCount === 1 ? "" : "s"}. r again to confirm`,
					),
				),
			);
		} else if (this.herdrPending) {
			lines.push(row(th.fg("accent", "⧉ Opening a herdr pane…")));
		} else if (this.warning) {
			lines.push(row(th.fg("warning", `⚠ ${this.warning}`)));
		} else {
			const scrollPct =
				content.length <= viewport
					? "100%"
					: `${Math.round(((this.scrollOffset + viewport) / content.length) * 100)}%`;
			const mainContext = mainContextLabel(this.agent.mainContextState);
			const footer = fitFooterSegments(
				th,
				innerW,
				[
					th.fg("dim", `${content.length} lines`),
					th.fg("dim", scrollPct),
					this.canSteer() ? th.fg("dim", "Enter steer") : "",
					this.copied === "response"
						? th.fg("success", "✓ copied")
						: this.copied === "session-id"
							? th.fg("success", "✓ copied ID")
							: th.fg("dim", "c copy · i ID"),
					th.fg("dim", "↑↓ scroll"),
					th.fg("dim", "PgUp/PgDn"),
					this.actions.canSquashMainContext() ? th.fg("dim", "s squash") : "",
					this.actions.canRebaseMainContext() ? th.fg("dim", "r rebase") : "",
					this.actions.herdrBlockReason() === undefined ? th.fg("dim", "h herdr") : "",
					isLiveAgent(this.agent) ? th.fg("dim", "Ctrl+x interrupt") : "",
					mainContext ? th.fg("dim", mainContext) : "",
					paneLabel ? th.fg("dim", paneLabel) : "",
					isLiveAgent(this.agent) ? th.fg("dim", "Esc hide") : "",
					th.fg(
						this.confirmation.isArmedOn("detach") ? "error" : "dim",
						this.confirmation.isArmedOn("detach") ? "d again to confirm" : "d detach",
					),
				].filter(Boolean),
			);
			lines.push(row(footer));
		}
		lines.push(hrBot);
		return lines;
	}

	invalidate(): void {
		this.renderedContent = undefined;
		for (const row of this.richToolRows.values()) row?.invalidate();
	}

	dispose(): void {
		this.clearToolRows();
		this.renderedContent = undefined;
	}

	private clearToolRows(): void {
		for (const row of this.richToolRows.values()) row?.dispose();
		this.richToolRows.clear();
	}

	private toggleToolsExpanded(): void {
		if (!this.canSteer()) return;
		this.toolsExpanded = !this.toolsExpanded;
		for (const row of this.richToolRows.values()) row?.setExpanded(this.toolsExpanded);
		this.requestToolRedraw();
	}

	private requestToolRedraw(): void {
		this.renderedContent = undefined;
		this.tui.requestRender();
	}

	/** Surface why a key did nothing, in the footer, for a few seconds. Memory-only, like `✓ copied`. */
	private showWarning(warning: string): void {
		this.warning = warning;
		if (this.warningTimer) clearTimeout(this.warningTimer);
		this.warningTimer = setTimeout(() => {
			this.warning = undefined;
			this.tui.requestRender();
		}, CONFIRMATION_WINDOW_MS);
		this.tui.requestRender();
	}

	private requestHerdr(): void {
		if (this.herdrPending) return;
		const reason = this.actions.herdrBlockReason();
		if (reason) {
			this.showWarning(`Can't open in herdr: ${reason}`);
			return;
		}
		this.herdrPending = true;
		this.tui.requestRender();
		this.actions.openInHerdr().then(
			// Close the overlay: the payoff is the pane now sitting beside the editor.
			() => this.done("hide"),
			(error) => {
				this.herdrPending = false;
				this.showWarning(`Can't open in herdr: ${errorMessage(error)}`);
			},
		);
	}

	private requestDetach(): void {
		if (this.confirmation.press("detach")) {
			this.done("detach");
			return;
		}
		this.tui.requestRender();
	}

	private copyResponse(): void {
		const text = agentFailed(this.agent) ? (this.agent.error ?? "") : this.agent.responseText;
		this.copyToClipboard(text, "response");
	}

	private copyToClipboard(text: string, target: CopyTarget): void {
		const child = childProcess.execFile("pbcopy", (error) => {
			if (error) return;
			this.copied = target;
			if (this.copiedTimer) clearTimeout(this.copiedTimer);
			this.tui.requestRender();
			this.copiedTimer = setTimeout(() => {
				this.copied = undefined;
				this.copiedTimer = undefined;
				this.tui.requestRender();
			}, COPY_FEEDBACK_MS);
		});
		child.stdin?.end(text);
	}

	private innerWidth(width: number): number {
		return Math.max(1, width - 4);
	}

	private viewportHeight(): number {
		const maxRows = Math.floor((this.tui.terminal.rows * VIEWER_HEIGHT_PCT) / 100);
		return Math.max(VIEWER_MIN_VIEWPORT, maxRows - VIEWER_CHROME_LINES - (this.composer ? 1 : 0));
	}

	private canSteer(): boolean {
		return isSteerableAgent(this.agent) && this.agent.session !== undefined;
	}

	private openComposer(): void {
		if (!isRunningAgent(this.agent) || !this.agent.session) {
			logSteering(this.agent.id, "composer-refused", { running: isRunningAgent(this.agent) });
			return;
		}
		const agent = this.agent;
		const session = agent.session;
		logSteering(agent.id, "composer-opened", {
			status: agent.status,
			streaming: session.isStreaming,
		});
		const input = new Input();
		input.focused = true;
		input.onSubmit = (value: string) => {
			const message = value.trim();
			this.composer = undefined;
			if (!message) {
				logSteering(agent.id, "steer-empty", {
					status: agent.status,
					streaming: session.isStreaming,
				});
				this.tui.requestRender();
				return;
			}
			this.autoScroll = true;
			logSteering(agent.id, "steer-submitted", {
				status: agent.status,
				streaming: session.isStreaming,
				messageLength: message.length,
			});
			if (agent.status === "idle") {
				agent.resume?.(message);
			} else {
				void session.steer(message).then(
					() => logSteering(agent.id, "steer-queued", { streaming: session.isStreaming }),
					(error) =>
						logSteering(agent.id, "steer-rejected", {
							error: errorMessage(error),
							streaming: session.isStreaming,
						}),
				);
			}
			this.tui.requestRender();
		};
		input.onEscape = () => {
			this.composer = undefined;
			logSteering(agent.id, "composer-cancelled", {
				status: agent.status,
				streaming: session.isStreaming,
			});
			this.tui.requestRender();
		};
		this.composer = input;
		this.tui.requestRender();
	}

	/** The transcript, and below it the message the model is writing right now. */
	private contentLines(width: number): string[] {
		const above = this.settledLines(width);
		const message = isLiveAgent(this.agent) ? this.agent.streamingMessage : undefined;
		if (!message) return above;
		const length = messageContentLength(message);
		if (this.renderedStream?.above !== above || this.renderedStream.length !== length)
			this.renderedStream = { above, length, lines: this.withStreamingMessage(above, message, width) };
		return this.renderedStream.lines;
	}

	private withStreamingMessage(above: string[], message: AssistantMessage, width: number): string[] {
		const block = this.messageLines(message, width, indexToolMessages([]));
		return block.length > 0 ? [...above, this.theme.fg("dim", "───"), ...block] : above;
	}

	private settledLines(width: number): string[] {
		const key = this.contentCacheKey(width);
		if (this.renderedContent?.key === key) return this.renderedContent.lines;
		const lines = this.buildContentLines(width);
		this.renderedContent = { key, lines };
		return lines;
	}

	/**
	 * Invalidate on anything that changes the rendered transcript.
	 *
	 * Streamed content only ever grows, so the summed length of the last message's parts is
	 * enough to notice it changing without walking the whole transcript.
	 */
	private contentCacheKey(width: number): string {
		const messages = transcriptMessages(this.agent);
		const running = isRunningAgent(this.agent);
		return [
			width,
			messages.length,
			messageContentLength(messages[messages.length - 1]),
			running ? this.agent.status : "done",
			running ? this.agent.activeTools.size : 0,
			running ? this.agent.liveToolUpdates?.revision : 0,
			running ? this.agent.responseText.length : 0,
			this.agent.error?.length ?? 0,
		].join("|");
	}

	private buildContentLines(width: number): string[] {
		if (width <= 0) return [];
		const lines = this.transcriptLines(width);
		if (isLiveAgent(this.agent)) {
			return lines.length > 0 ? lines : [this.theme.fg("dim", "(waiting for first message…)")];
		}
		if (agentFailed(this.agent)) {
			const errorLines = wrapTextWithAnsi(this.agent.error?.trim() || "Unknown error", width).map(
				(line) => this.theme.fg("error", line),
			);
			if (lines.length === 0) return errorLines;
			return [...lines, this.theme.fg("dim", "───"), ...errorLines];
		}
		if (lines.length > 0) return lines;
		const paneLabel = isRunningAgent(this.agent) ? undefined : this.agent.paneLabel;
		return [
			this.theme.fg("dim", paneLabel ? `runs in ${paneLabel}` : "(empty response)"),
		];
	}

	private transcriptLines(width: number): string[] {
		if (!this.canSteer()) this.clearToolRows();
		const messages = transcriptMessages(this.agent);
		const toolIndex = indexToolMessages(messages);
		const lines: string[] = [];
		for (const message of messages) {
			const block = this.messageLines(message, width, toolIndex);
			if (block.length === 0) continue;
			if (lines.length > 0) lines.push(this.theme.fg("dim", "───"));
			for (const line of block) lines.push(line);
		}
		// The frame clips each visible row; remeasuring the whole transcript on streamed
		// updates makes even unchanged rich rows expensive.
		return lines;
	}

	private messageLines(message: AgentMessage, width: number, toolIndex: ToolIndex): string[] {
		const th = this.theme;
		switch (message.role) {
			case "user":
			case "custom": {
				const text =
					typeof message.content === "string"
						? message.content
						: message.content
								.flatMap((part) => (part.type === "text" ? [part.text] : []))
								.join("\n");
				if (!text.trim()) return [];
				return [th.fg("accent", "[User]"), ...wrapTextWithAnsi(text.trim(), width)];
			}
			case "assistant": {
				const textLines: string[] = [];
				const toolLines: string[] = [];
				for (const part of message.content) {
					if (part.type === "text" && part.text.trim())
						textLines.push(
							...new Markdown(part.text.trim(), 0, 0, markdownThemeFromTheme(th)).render(width),
						);
					else if (part.type === "toolCall") {
						const call = part as ToolCallPart;
						const result = toolIndex.resultByCallId.get(call.id);
						const rendered =
							this.richToolLines(call, result, width) ??
							renderToolCall(call, result, width, th, this.awaitsResults(message));
						for (const line of rendered) toolLines.push(line);
					}
				}
				if (textLines.length === 0) return toolLines;
				textLines.unshift(th.bold("[Assistant]"));
				for (const line of toolLines) textLines.push(line);
				return textLines;
			}
			case "toolResult": {
				// The call renders its own result, so only an orphaned result needs a block here.
				if (toolIndex.callIds.has(message.toolCallId)) return [];
				return renderOrphanToolResult(
					message.toolName,
					{ content: message.content, details: message.details, isError: message.isError },
					width,
					th,
				);
			}
			case "bashExecution": {
				const lines = [th.fg("muted", `$ ${message.command}`)];
				const output = capTranscript(message.output);
				if (output)
					lines.push(...wrapTextWithAnsi(output, width).map((line) => th.fg("dim", line)));
				return lines;
			}
			default:
				return [];
		}
	}

	/** Whether calls in this message can still get results: the model is writing it, or nothing but results came after it. */
	private awaitsResults(message: AssistantMessage): boolean {
		if (!isLiveAgent(this.agent)) return false;
		if (message === this.agent.streamingMessage) return true;
		if (message.stopReason === "error" || message.stopReason === "aborted") return false;
		return this.agent.conversationMessages.findLast(({ role }) => role !== "toolResult") === message;
	}

	/** A live child's row, drawn by the renderer installed in its session; undefined keeps the overlay's own view. */
	private richToolLines(
		call: ToolCallPart,
		result: ToolResultLike | undefined,
		width: number,
	): readonly string[] | undefined {
		const agent = this.agent;
		if (!usesRichToolRenderer(call.name) || !isSteerableAgent(agent) || !agent.session) return undefined;
		if (!this.richToolRows.has(call.id))
			this.richToolRows.set(call.id, this.createRichToolRow(call, agent.session));
		const row = this.richToolRows.get(call.id);
		if (!row) return undefined;
		const lines = row.render(
			width,
			call,
			agent.streamingMessage?.content.some((part) => part === call) === true,
			result,
			agent.activeTools.has(call.id),
			agent.liveToolUpdates?.partialResults.get(call.id),
		);
		if (lines === undefined) {
			this.richToolRows.set(call.id, undefined);
			row.dispose();
		}
		return lines;
	}

	private createRichToolRow(call: ToolCallPart, session: AgentSession): RichToolRow | undefined {
		const definition = session.getToolDefinition(call.name);
		const allowPlainFallback = call.name !== "bash" && call.name !== "codemode";
		let renderers: ToolRenderers | undefined;
		try {
			renderers = session.extensionRunner.resolveToolRenderers(call.name, () => definition);
		} catch (error) {
			if (!allowPlainFallback) throw error;
			return undefined;
		}
		if (!renderers) return undefined;
		// Bash and Code Mode keep Side's historical view unless a resolver overrides Pi's renderer.
		if (renderers === definition && !allowPlainFallback) return undefined;
		if (!renderers.renderCall && !renderers.renderResult) return undefined;
		return new RichToolRow(
			call,
			renderers,
			session.sessionManager.getCwd(),
			this.toolsExpanded,
			() => this.requestToolRedraw(),
			allowPlainFallback,
		);
	}
}

const TRANSCRIPT_OUTPUT_CAP = 500;

export function transcriptMessages(agent: ViewableAgent): AgentMessage[] {
	return isRunningAgent(agent) ? agent.conversationMessages : agent.messages;
}

/** Cheap change detector for the streaming tail of a transcript. String lengths only. */
function messageContentLength(message: AgentMessage | undefined): number {
	if (!message) return 0;
	switch (message.role) {
		case "assistant":
			return message.content.reduce(
				(total, part) =>
					total +
					(part.type === "text"
						? part.text.length
						: part.type === "thinking"
							? part.thinking.length
							: JSON.stringify(part.arguments).length),
				0,
			);
		case "toolResult":
			return message.content.reduce(
				(total, part) => total + (part.type === "text" ? part.text.length : 1),
				0,
			);
		case "bashExecution":
			return message.command.length + message.output.length;
		case "user":
		case "custom":
			// A string's characters or an array's parts. Either count moves when the content moves.
			return message.content.length;
		default:
			return message.summary.length;
	}
}

function capTranscript(text: string): string {
	const trimmed = text.trim();
	if (trimmed.length <= TRANSCRIPT_OUTPUT_CAP) return trimmed;
	return `${trimmed.slice(0, TRANSCRIPT_OUTPUT_CAP)}…`;
}

export function isRunningAgent(agent: ViewableAgent): agent is RunningAgent {
	return "status" in agent;
}

export function isLiveAgent(agent: ViewableAgent): agent is RunningAgent {
	return isRunningAgent(agent) && (agent.status === "starting" || agent.status === "running");
}

function isSteerableAgent(agent: ViewableAgent): agent is RunningAgent {
	return isLiveAgent(agent) || (isRunningAgent(agent) && agent.status === "idle");
}

export function agentFailed(agent: ViewableAgent): boolean {
	return agent.error !== undefined || (!isRunningAgent(agent) && !agent.ok);
}

function previewMarkdownTheme(theme: Theme, color: "dim" | "error"): MarkdownTheme {
	const tone = (text: string) => theme.fg(color, text);
	return {
		heading: (text) => theme.bold(tone(text)),
		link: (text) => theme.underline(tone(text)),
		linkUrl: tone,
		code: (text) => theme.fg("mdCode", text),
		codeBlock: tone,
		codeBlockBorder: tone,
		quote: tone,
		quoteBorder: tone,
		hr: tone,
		listBullet: tone,
		bold: (text) => theme.bold(text),
		italic: (text) => theme.italic(text),
		underline: (text) => theme.underline(text),
		strikethrough: (text) => theme.strikethrough(text),
	};
}

function markdownThemeFromTheme(theme: Theme): MarkdownTheme {
	return {
		heading: (text) => theme.fg("mdHeading", text),
		link: (text) => theme.fg("mdLink", text),
		linkUrl: (text) => theme.fg("mdLinkUrl", text),
		code: (text) => theme.fg("mdCode", text),
		codeBlock: (text) => theme.fg("mdCodeBlock", text),
		codeBlockBorder: (text) => theme.fg("mdCodeBlockBorder", text),
		quote: (text) => theme.fg("mdQuote", text),
		quoteBorder: (text) => theme.fg("mdQuoteBorder", text),
		hr: (text) => theme.fg("mdHr", text),
		listBullet: (text) => theme.fg("mdListBullet", text),
		bold: (text) => theme.bold(text),
		italic: (text) => theme.italic(text),
		underline: (text) => theme.underline(text),
		strikethrough: (text) => theme.strikethrough(text),
	};
}

function fitFooterSegments(theme: Theme, width: number, segments: string[]): string {
	const separator = ` ${theme.fg("dim", "·")} `;
	let start = 0;
	while (start < segments.length - 1) {
		const candidate = segments.slice(start).join(separator);
		if (visibleWidth(candidate) <= width) return candidate;
		start += 1;
	}
	return truncateToWidth(segments.at(-1) ?? "", width);
}
