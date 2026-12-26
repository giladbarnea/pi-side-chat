import * as childProcess from "node:child_process";
import {
	isKeyRelease,
	matchesKey,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import {
	AgentViewer,
	type AgentViewerAction,
	type AgentViewerActions,
	agentFailed,
	describeActivity,
	isLiveAgent,
	isRunningAgent,
	renderActivity,
	transcriptMessages,
	type ViewableAgent,
} from "./agent-viewer.js";
import { renderAgentContextMeter } from "./context-meter.js";
import { selectRebaseMessages } from "./rebase.js";
import type {
	AgentMessage,
	AgentResultMessage,
	CompletedAgent,
	HerdrDelivery,
	RebaseDelivery,
	RunningAgent,
	Theme,
	UIContext,
} from "./shared.js";
import {
	CONFIRMATION_WINDOW_MS,
	contextLabel,
	errorMessage,
	formatMs,
	TimedConfirmation,
	formatToolUses,
	formatTurns,
	herdrPaneLabel,
	logSteering,
	mainContextLabel,
	MAX_WIDGET_LINES,
	SPINNER,
	truncatePlain,
	WIDGET_KEY,
} from "./shared.js";

type UserAgentWidgetEntry =
	| { kind: "running"; startedAt: number; agent: RunningAgent }
	| { kind: "completed"; startedAt: number; agent: CompletedAgent };

type CachedActivityPreview = {
	source: AgentMessage | string | undefined;
	status: RunningAgent["status"] | boolean;
	paneLabel: string | undefined;
	error: string | undefined;
	width: number;
	theme: Theme;
	text: string;
};

type CopyTarget = "response" | "session-id";

const COPY_FEEDBACK_MS = 1500;

export class UserAgentWidget {
	private ui: UIContext | undefined;
	private frame = 0;
	private interval: ReturnType<typeof setInterval> | undefined;
	private widgetRegistered = false;
	private tui: { requestRender(): void } | undefined;
	private inputUnsub: (() => void) | undefined;
	private active = false;
	private selectedIndex = 0;
	private viewerOpen = false;
	private copied: { agentId: string; target: CopyTarget } | undefined;
	private copiedTimer: ReturnType<typeof setTimeout> | undefined;
	/** A transient per-row notice explaining why an action did nothing. */
	private warning: { agentId: string; text: string } | undefined;
	private warningTimer: ReturnType<typeof setTimeout> | undefined;
	/** The agent whose herdr pane is being opened right now. */
	private herdrPending: string | undefined;
	private activityPreviews = new WeakMap<ViewableAgent, CachedActivityPreview>();
	/** One confirmation slot for both destructive selected-row actions. */
	private readonly confirmation = new TimedConfirmation<string>(() => this.update());
	private readonly completedAgents: CompletedAgent[] = [];

	constructor(
		private readonly runningAgents: Set<RunningAgent>,
		private readonly sendSquashedResult: (message: AgentResultMessage) => void,
		private readonly announceDetached: (sessionId: string) => void,
		private readonly rebaseDelivery: RebaseDelivery,
		private readonly herdrDelivery: HerdrDelivery,
	) {}

	setUI(ui: UIContext): void {
		if (ui === this.ui) return;
		this.inputUnsub?.();
		this.ui = ui;
		this.activityPreviews = new WeakMap();
		this.widgetRegistered = false;
		this.tui = undefined;
		this.confirmation.cancel();
		this.inputUnsub = ui.onTerminalInput((data) => this.handleKey(data));
	}

	addCompleted(
		agent: RunningAgent,
		resultMessage: AgentResultMessage,
		options: { squashable: boolean },
	): void {
		this.snapshot(agent, {
			ok: !agentFailed(agent),
			pendingSquashMessage: options.squashable ? resultMessage : undefined,
		});
	}

	/** The row for an agent whose failure left no session to continue: it shows the error, and nothing squashes. */
	addFailed(agent: RunningAgent): void {
		this.snapshot(agent, { ok: false });
	}

	/** The row for an agent dispatched straight into a herdr or tmux pane: nothing ran here, so nothing squashes. */
	addPaneDispatch(agent: RunningAgent, paneLabel: string): void {
		this.snapshot(agent, { ok: true, paneLabel });
	}

	private snapshot(
		agent: RunningAgent,
		outcome: { ok: boolean; pendingSquashMessage?: AgentResultMessage; paneLabel?: string },
	): CompletedAgent {
		const completed: CompletedAgent = {
			id: agent.id,
			sessionId: agent.sessionId,
			command: agent.command,
			modelLabel: agent.modelLabel,
			task: agent.task,
			dispatchBaseFingerprint: agent.dispatchBaseFingerprint,
			mainContextState: agent.mainContextState,
			pendingSquashMessage: outcome.pendingSquashMessage,
			lastAnswer: agent.lastAnswer,
			ok: outcome.ok,
			responseText: agent.responseText,
			messages: structuredClone(transcriptMessages(agent)),
			error: agent.error,
			startedAt: agent.startedAt,
			durationMs: (agent.completedAt ?? Date.now()) - agent.turnStartedAt,
			toolUses: agent.toolUses,
			turnCount: agent.turnCount,
			contextPercent: agent.session?.getContextUsage()?.percent ?? undefined,
			paneLabel: outcome.paneLabel,
		};
		this.completedAgents.push(completed);
		this.update();
		return completed;
	}

	ensureTimer(): void {
		const active = [...this.runningAgents].some(isLiveAgent);
		if (!active && this.interval) {
			clearInterval(this.interval);
			this.interval = undefined;
		}
		if (!this.ui || !active || this.interval) return;
		this.interval = setInterval(() => this.update(), 200);
	}

	update(): void {
		if (!this.ui) return;
		this.ensureTimer();
		const entries = this.entries();
		if (entries.length === 0) {
			this.clear();
			return;
		}

		this.frame += 1;
		this.clampSelection();
		if (!this.widgetRegistered) {
			this.ui.setWidget(
				WIDGET_KEY,
				(tui, theme) => {
					this.tui = tui;
					return {
						render: (width: number) => this.renderWidget(width, theme),
						invalidate: () => {
							this.activityPreviews = new WeakMap();
						},
					};
				},
				{ placement: "belowEditor" },
			);
			this.widgetRegistered = true;
			return;
		}
		this.tui?.requestRender();
	}

	dispose(): void {
		if (this.interval) {
			clearInterval(this.interval);
			this.interval = undefined;
		}
		this.inputUnsub?.();
		this.inputUnsub = undefined;
		if (this.ui) this.ui.setWidget(WIDGET_KEY, undefined);
		this.ui = undefined;
		this.widgetRegistered = false;
		this.tui = undefined;
		this.active = false;
		this.activityPreviews = new WeakMap();
		this.confirmation.cancel();
	}

	private clear(): void {
		if (this.widgetRegistered) {
			this.ui?.setWidget(WIDGET_KEY, undefined);
			this.widgetRegistered = false;
			this.tui = undefined;
		}
		if (this.interval) {
			clearInterval(this.interval);
			this.interval = undefined;
		}
		this.active = false;
		this.selectedIndex = 0;
		this.confirmation.cancel();
	}

	private runningAgentsForWidget(): RunningAgent[] {
		return [...this.runningAgents]
			.filter(
				(agent) =>
					agent.status === "starting" || agent.status === "running" || agent.status === "idle",
			)
			.sort((left, right) => left.startedAt - right.startedAt);
	}

	private completedAgentsForWidget(): CompletedAgent[] {
		return [...this.completedAgents].sort((left, right) => left.startedAt - right.startedAt);
	}

	private entries(): UserAgentWidgetEntry[] {
		return [
			...this.runningAgentsForWidget().map(
				(agent): UserAgentWidgetEntry => ({ kind: "running", startedAt: agent.startedAt, agent }),
			),
			...this.completedAgentsForWidget().map(
				(agent): UserAgentWidgetEntry => ({ kind: "completed", startedAt: agent.startedAt, agent }),
			),
		].sort((left, right) => left.startedAt - right.startedAt);
	}

	private handleKey(data: string): { consume?: boolean; data?: string } | undefined {
		if (!this.ui || isKeyRelease(data) || this.viewerOpen) return undefined;
		const entries = this.entries();
		if (entries.length === 0) return undefined;

		if (!this.active) {
			const isActivator = matchesKey(data, "down") || matchesKey(data, "left");
			if (isActivator && this.ui.getEditorText() === "") {
				this.active = true;
				this.selectedIndex = 0;
				this.update();
				return { consume: true };
			}
			return undefined;
		}

		if (matchesKey(data, "down")) {
			this.confirmation.cancel();
			this.selectedIndex = Math.min(entries.length - 1, this.selectedIndex + 1);
			this.update();
			return { consume: true };
		}
		if (matchesKey(data, "up")) {
			this.confirmation.cancel();
			if (this.selectedIndex === 0) {
				this.deactivate();
				return { consume: true };
			}
			this.selectedIndex -= 1;
			this.update();
			return { consume: true };
		}
		if (matchesKey(data, "escape")) {
			this.deactivate();
			return { consume: true };
		}

		const selected = entries[this.selectedIndex];
		if (!matchesKey(data, "d") && !matchesKey(data, "r")) this.confirmation.cancel();
		if (
			matchesKey(data, "ctrl+x") &&
			selected?.kind === "running" &&
			isLiveAgent(selected.agent)
		) {
			this.interruptRunning(selected.agent);
			return { consume: true };
		}
		if (matchesKey(data, "enter")) {
			if (selected) this.openSelected(selected.agent);
			return { consume: true };
		}
		if (matchesKey(data, "c") && selected) {
			const text = agentFailed(selected.agent)
				? (selected.agent.error ?? "")
				: selected.agent.responseText;
			this.copyToClipboard(selected.agent.id, text, "response");
			return { consume: true };
		}
		if (matchesKey(data, "i") && selected) {
			this.copyToClipboard(selected.agent.id, selected.agent.sessionId, "session-id");
			return { consume: true };
		}
		if (matchesKey(data, "s")) {
			if (selected && this.canSquashMainContext(selected.agent.id))
				this.squashMainContext(selected.agent.id);
			return { consume: true };
		}
		if (matchesKey(data, "r")) {
			this.requestRebase(selected);
			return { consume: true };
		}
		if (matchesKey(data, "h")) {
			if (selected) this.requestHerdr(selected.agent.id);
			return { consume: true };
		}
		if (matchesKey(data, "d") && selected) {
			if (!this.confirmDetach(selected.agent)) return { consume: true };
			if (selected.kind === "running") this.closeRunning(selected.agent);
			else this.dismissCompleted(selected.agent);
			return { consume: true };
		}

		this.deactivate();
		return undefined;
	}

	private confirmDetach(target: ViewableAgent): boolean {
		const confirmed = this.confirmation.press(`detach:${target.id}`);
		if (!confirmed) this.update();
		return confirmed;
	}

	private requestRebase(selected: UserAgentWidgetEntry | undefined): void {
		if (!selected) return;
		const agentId = selected.agent.id;
		const reason = this.rebaseBlockReason(agentId);
		if (reason) {
			this.confirmation.cancel();
			this.showWarning(agentId, `Can't rebase: ${reason}`);
			return;
		}
		if (!this.deliverableAgent(agentId)) {
			this.confirmation.cancel();
			return;
		}
		if (
			this.rebaseDetachCount(agentId) > 0 &&
			!this.confirmation.press(`rebase:${agentId}`)
		) {
			this.update();
			return;
		}
		this.rebaseMainContext(agentId);
	}

	private requestHerdr(agentId: string): void {
		this.openInHerdr(agentId).catch((error) =>
			this.showWarning(agentId, `Can't open in herdr: ${errorMessage(error)}`),
		);
	}

	/** Hand the agent's session to a Pi in a new herdr pane, then return focus to the editor. */
	async openInHerdr(agentId: string): Promise<void> {
		const reason = this.herdrBlockReason(agentId);
		if (reason) throw new Error(reason);
		this.herdrPending = agentId;
		this.update();
		try {
			// The pane comes first: a herdr failure here leaves the agent untouched. Pi starts in it
			// only after the session is free here, so the file has one writer at a time.
			const target = this.idleAgent(agentId) ?? this.completedAgents.find((agent) => agent.id === agentId);
			if (!target) throw new Error("the side chat has no row anymore");
			const pane = await this.herdrDelivery.split(target);
			const snapshot = await this.releaseForHerdr(agentId);
			await pane.start();
			snapshot.paneLabel = herdrPaneLabel(pane.paneId);
			logSteering(agentId, "opened-in-herdr", { paneId: pane.paneId });
		} finally {
			this.herdrPending = undefined;
			this.update();
		}
		this.deactivate();
	}

	/** Why the agent cannot open in a herdr pane right now; undefined when it can. */
	private herdrBlockReason(agentId: string): string | undefined {
		if (!this.herdrDelivery.available()) return "Pi is not running inside a herdr pane";
		if (this.herdrPending === agentId) return "a herdr pane is already opening";
		const completed = this.completedAgents.find((agent) => agent.id === agentId);
		if (completed?.paneLabel) return `already in ${completed.paneLabel}`;
		if (!completed && !this.idleAgent(agentId)) return "the side chat is mid-turn (Ctrl+x interrupts it)";
		return undefined;
	}

	/** End the agent's life here and keep its row as a snapshot; resolves once its session is disposed. */
	private async releaseForHerdr(agentId: string): Promise<CompletedAgent> {
		const idleAgent = this.idleAgent(agentId);
		if (idleAgent) {
			idleAgent.status = "posted";
			this.retireRunning(idleAgent);
			this.snapshot(idleAgent, { ok: !agentFailed(idleAgent), pendingSquashMessage: idleAgent.pendingSquashMessage });
		}
		// The lifecycle disposes the child session asynchronously; another Pi may open the file only after that.
		await [...this.runningAgents].find((agent) => agent.id === agentId)?.finished;
		return this.completedAgents.find((agent) => agent.id === agentId)!;
	}

	private copyToClipboard(agentId: string, text: string, target: CopyTarget): void {
		const child = childProcess.execFile("pbcopy", (error) => {
			if (error) return;
			this.copied = { agentId, target };
			if (this.copiedTimer) clearTimeout(this.copiedTimer);
			this.update();
			this.copiedTimer = setTimeout(() => {
				this.copied = undefined;
				this.copiedTimer = undefined;
				this.update();
			}, COPY_FEEDBACK_MS);
		});
		child.stdin?.end(text);
	}

	private showWarning(agentId: string, text: string): void {
		this.warning = { agentId, text };
		if (this.warningTimer) clearTimeout(this.warningTimer);
		this.warningTimer = setTimeout(() => {
			this.warning = undefined;
			this.warningTimer = undefined;
			this.update();
		}, CONFIRMATION_WINDOW_MS);
		this.update();
	}

	private deactivate(): void {
		this.active = false;
		this.selectedIndex = 0;
		this.confirmation.cancel();
		this.update();
	}

	/** Session ids with a live row or completed card, matched by exact id or prefix. */
	matchAttachedSessionIds(query: string): string[] {
		return this.entries()
			.map((entry) => entry.agent.sessionId)
			.filter((sessionId) => sessionId.startsWith(query));
	}

	/** Open the overlay of the row holding this session, as if the user selected it. */
	openViewer(sessionId: string): boolean {
		const entry = this.entries().find((candidate) => candidate.agent.sessionId === sessionId);
		if (!entry) return false;
		this.openSelected(entry.agent);
		return true;
	}

	private clampSelection(): void {
		const total = this.entries().length;
		if (total === 0) {
			this.active = false;
			this.selectedIndex = 0;
			return;
		}
		this.selectedIndex = Math.min(Math.max(0, this.selectedIndex), total - 1);
	}

	private openSelected(agent: ViewableAgent): void {
		if (!this.ui) return;
		const ui = this.ui;
		this.viewerOpen = true;
		void ui
			.custom<AgentViewerAction>(
				(tui, theme, _keybindings, done) =>
					new AgentViewer(tui, agent, theme, done, this.viewerActions(agent)),
				{ overlay: true, overlayOptions: { anchor: "center", width: "90%", maxHeight: "85%" } },
			)
			.then(
				(action) => this.onViewerClosed(agent, action),
				() => this.onViewerClosed(agent, "hide"),
			);
	}

	private viewerActions(agent: ViewableAgent): AgentViewerActions {
		return {
			canSquashMainContext: () => this.canSquashMainContext(agent.id),
			squashMainContext: () => this.squashMainContext(agent.id),
			canRebaseMainContext: () => this.canRebaseMainContext(agent.id),
			rebaseMainContext: () => this.rebaseMainContext(agent.id),
			rebaseBlockReason: () => this.rebaseBlockReason(agent.id),
			rebaseDetachCount: () => this.rebaseDetachCount(agent.id),
			interrupt: () => {
				if (isRunningAgent(agent)) this.interruptRunning(agent);
			},
			herdrBlockReason: () => this.herdrBlockReason(agent.id),
			openInHerdr: () => this.openInHerdr(agent.id),
		};
	}

	/** Detaching ends the live session and leaves its session file on disk, untouched. */
	private closeRunning(agent: RunningAgent): void {
		this.retireRunning(agent);
		this.announceDetached(agent.sessionId);
		this.update();
	}

	/** End a live agent's session here; its row and any breadcrumb are the caller's business. */
	private retireRunning(agent: RunningAgent): void {
		agent.aborted = true;
		void agent.session?.abort();
		agent.retire?.();
	}

	private interruptRunning(agent: RunningAgent): void {
		agent.interruptRequested = true;
		void agent.session?.abort();
		this.update();
	}

	private idleAgent(agentId: string): RunningAgent | undefined {
		return [...this.runningAgents].find((agent) => agent.id === agentId && agent.status === "idle");
	}

	private canSquashMainContext(agentId: string): boolean {
		return this.deliverableAgent(agentId) !== undefined;
	}

	confirmMainContextSquash(agentId: string): boolean {
		const agents = [
			...[...this.runningAgents].filter((candidate) => candidate.id === agentId),
			...this.completedAgents.filter((candidate) => candidate.id === agentId),
		].filter((candidate) => candidate.mainContextState === "will-squash");
		if (agents.length === 0) return false;
		for (const agent of agents) agent.mainContextState = "squashed";
		this.update();
		return true;
	}

	private squashMainContext(agentId: string): void {
		const idleAgent = this.idleAgent(agentId);
		if (idleAgent) {
			this.squashIdleAgent(idleAgent);
			return;
		}
		const completedAgent = this.completedAgents.find((agent) => agent.id === agentId);
		const message = completedAgent?.pendingSquashMessage;
		if (!completedAgent || !message) return;

		completedAgent.pendingSquashMessage = undefined;
		completedAgent.mainContextState = "will-squash";
		message.details.mainContextState = "will-squash";
		this.sendSquashedResult(message);
		logSteering(agentId, "squashed-main-context", { display: message.display });
		this.update();
	}

	/** An agent whose latest turn result is still deliverable: idle live, or completed and squashable. */
	private deliverableAgent(agentId: string): RunningAgent | CompletedAgent | undefined {
		const idleAgent = this.idleAgent(agentId);
		if (idleAgent?.pendingSquashMessage) return idleAgent;
		return this.completedAgents.find(
			(agent) => agent.id === agentId && agent.pendingSquashMessage !== undefined,
		);
	}

	private canRebaseMainContext(agentId: string): boolean {
		return this.deliverableAgent(agentId) !== undefined && this.rebaseBlockReason(agentId) === undefined;
	}

	/** How many other agent sessions the rebase cascade would detach. */
	private rebaseDetachCount(agentId: string): number {
		return (
			[...this.runningAgents].filter((agent) => agent.id !== agentId).length +
			this.completedAgents.filter((agent) => agent.id !== agentId).length
		);
	}

	/** Why a deliverable result cannot rebase right now; undefined when it can, or when nothing is deliverable. */
	private rebaseBlockReason(agentId: string): string | undefined {
		const agent = this.deliverableAgent(agentId);
		if (!agent) return undefined;
		// The session switch tears the extension runtime down, which would abort a mid-turn sibling.
		if ([...this.runningAgents].some(isLiveAgent)) return "another side chat is mid-turn";
		if (!this.rebaseDelivery.canDeliver(agent))
			return "the main session has drifted since dispatch";
		return undefined;
	}

	/** Fast-forward the raw child conversation onto the main session, then retire the agent. */
	private rebaseMainContext(agentId: string): void {
		if (!this.canRebaseMainContext(agentId)) return;
		const agent = this.deliverableAgent(agentId);
		if (!agent) return;
		// The reload will not preserve live rows; give every sibling its resumable-session breadcrumb.
		for (const other of [...this.runningAgents]) if (other !== agent) this.closeRunning(other);
		for (const other of [...this.completedAgents]) if (other !== agent) this.removeCompleted(other);
		const message = agent.pendingSquashMessage;
		// After a failed try, only the conversation up to the last good answer goes in.
		const messages = transcriptMessages(agent).slice(0, agentFailed(agent) ? agent.lastAnswer?.messageCount : undefined);
		this.rebaseDelivery.deliver(agent, selectRebaseMessages(agent.task, structuredClone(messages)));
		agent.pendingSquashMessage = undefined;
		agent.mainContextState = "rebased";
		if (isRunningAgent(agent)) {
			agent.status = "posted";
			if (message) this.addCompleted(agent, message, { squashable: false });
			agent.retire?.();
		}
		logSteering(agentId, "rebased-main-context");
		this.update();
	}

	/** Squashing is one of the two terminal actions on a live idle agent: deliver the result, snapshot it, retire the session. */
	private squashIdleAgent(agent: RunningAgent): void {
		const message = agent.pendingSquashMessage;
		if (!message) return;
		agent.pendingSquashMessage = undefined;
		agent.mainContextState = "will-squash";
		message.details.mainContextState = "will-squash";
		agent.status = "posted";
		this.addCompleted(agent, message, { squashable: false });
		this.sendSquashedResult(message);
		agent.retire?.();
		logSteering(agent.id, "squashed-main-context", { display: message.display, live: true });
		this.update();
	}

	private onViewerClosed(agent: ViewableAgent, action: AgentViewerAction): void {
		this.viewerOpen = false;
		if (action === "detach" && isRunningAgent(agent) && this.runningAgents.has(agent)) {
			this.closeRunning(agent);
			return;
		}
		const completedAgent = this.completedAgents.find((candidate) => candidate.id === agent.id);
		if (action === "detach" && completedAgent) this.removeCompleted(completedAgent);
		else this.update();
	}

	private dismissCompleted(agent: CompletedAgent): void {
		this.removeCompleted(agent);
	}

	private removeCompleted(agent: CompletedAgent): void {
		const index = this.completedAgents.indexOf(agent);
		if (index >= 0) this.completedAgents.splice(index, 1);
		this.announceDetached(agent.sessionId);
		const total = this.entries().length;
		if (total === 0) {
			this.deactivate();
			return;
		}
		this.selectedIndex = Math.min(this.selectedIndex, total - 1);
		this.update();
	}

	private renderWidget(width: number, theme: Theme): string[] {
		const entries = this.entries();
		if (entries.length === 0) return [];

		const anyRunning = entries.some(
			(entry) => entry.kind === "running" && isLiveAgent(entry.agent),
		);
		const anyError = entries.some((entry) => agentFailed(entry.agent));
		const headingColor = anyRunning ? "accent" : anyError ? "error" : "success";
		const headingGlyph = anyRunning ? "●" : anyError ? "✗" : "✓";
		const lines = [
			truncateToWidth(
				`${theme.fg(headingColor, headingGlyph)} ${theme.fg(headingColor, "Side chats")}`,
				width,
			),
		];
		if (!this.active) {
			lines.push(truncateToWidth(`  ${theme.fg("dim", "←/↓ select side chat")}`, width));
		} else {
			const selected = entries[this.selectedIndex];
			const confirmingDetach =
				selected !== undefined &&
				this.confirmation.isArmedOn(`detach:${selected.agent.id}`);
			const confirmingRebase =
				selected !== undefined &&
				this.confirmation.isArmedOn(`rebase:${selected.agent.id}`);
			if (confirmingRebase && selected) {
				const detachCount = this.rebaseDetachCount(selected.agent.id);
				lines.push(
					truncateToWidth(
						`  ${theme.fg(
							"warning",
							`⚠ Rebase will detach ${detachCount} other side chat session${detachCount === 1 ? "" : "s"}. r again to confirm`,
						)}`,
						width,
					),
				);
			} else if (selected && this.herdrPending === selected.agent.id) {
				lines.push(truncateToWidth(`  ${theme.fg("accent", "⧉ Opening a herdr pane…")}`, width));
			} else if (selected && this.warning?.agentId === selected.agent.id) {
				lines.push(truncateToWidth(`  ${theme.fg("warning", `⚠ ${this.warning.text}`)}`, width));
			} else {
				const segments = [theme.fg("accent", "↑↓ select"), theme.fg("accent", "Enter view")];
				if (!confirmingDetach)
					segments.push(
						this.copied?.agentId === selected?.agent.id &&
							this.copied.target === "response"
							? theme.fg("success", "✓ copied")
							: theme.fg("accent", "c copy"),
						this.copied?.agentId === selected?.agent.id &&
							this.copied.target === "session-id"
							? theme.fg("success", "✓ copied ID")
							: theme.fg("accent", "i ID"),
					);
				if (!confirmingDetach && selected && this.canSquashMainContext(selected.agent.id))
					segments.push(theme.fg("accent", "s squash"));
				if (!confirmingDetach && selected && this.canRebaseMainContext(selected.agent.id))
					segments.push(theme.fg("accent", "r rebase"));
				if (!confirmingDetach && selected && this.herdrBlockReason(selected.agent.id) === undefined)
					segments.push(theme.fg("accent", "h herdr"));
				if (
					!confirmingDetach &&
					selected?.kind === "running" &&
					isLiveAgent(selected.agent)
				)
					segments.push(theme.fg("accent", "Ctrl+x interrupt"));
				segments.push(
					theme.fg(
						confirmingDetach ? "error" : "accent",
						confirmingDetach ? "d again to confirm" : "d detach",
					),
					theme.fg("accent", "Esc back"),
				);
				lines.push(
					truncateToWidth(`  ${segments.join(theme.fg("accent", " · "))}`, width),
				);
			}
		}

		const maxEntries = Math.max(1, Math.floor((MAX_WIDGET_LINES - lines.length) / 2));
		const start = this.active
			? clampWindowStart(this.selectedIndex, maxEntries, entries.length)
			: 0;
		const renderedEntries = entries.slice(start, start + maxEntries);
		for (const [visibleIndex, entry] of renderedEntries.entries()) {
			const entryIndex = start + visibleIndex;
			const isLastVisible = entryIndex === entries.length - 1;
			const connector = isLastVisible ? "└─" : "├─";
			const indent = isLastVisible ? "  " : "│ ";
			const selected = this.active && entryIndex === this.selectedIndex;
			lines.push(...this.renderAgentEntry(entry.agent, connector, indent, selected, width, theme));
		}

		const hidden = entries.slice(start + renderedEntries.length);
		if (hidden.length > 0) {
			const failedCount = hidden.filter((entry) => agentFailed(entry.agent)).length;
			const failed = failedCount > 0 ? `${theme.fg("dim", " · ")}${theme.fg("error", `✗ ${failedCount} failed`)}` : "";
			lines.push(
				truncateToWidth(
					`${theme.fg("dim", "└─")} ${theme.fg("dim", `+${hidden.length} more`)}${failed}`,
					width,
				),
			);
		}
		return lines.slice(0, MAX_WIDGET_LINES);
	}

	private renderAgentEntry(
		agent: ViewableAgent,
		connector: string,
		indent: string,
		selected: boolean,
		width: number,
		theme: Theme,
	): string[] {
		const running = isRunningAgent(agent);
		const inFlight = isLiveAgent(agent);
		const paneLabel = running ? undefined : agent.paneLabel;
		const ok = !agentFailed(agent);
		const status = inFlight
			? "running"
			: paneLabel
				? paneLabel
				: !ok
					? "failed"
					: running
						? "idle"
						: "completed";
		const marker = selected ? theme.fg("accent", "⏺") : theme.fg("dim", "◯");
		const icon = inFlight
			? theme.fg("accent", SPINNER[this.frame % SPINNER.length])
			: paneLabel
				? theme.fg("muted", "⧉")
				: !ok
					? theme.fg("error", "✗")
					: running
						? theme.fg("muted", "◉")
						: theme.fg("success", "✓");
		const parts = [agent.modelLabel, status];
		if (inFlight) parts.push(contextLabel(agent.inheritedContext));
		const mainContext = mainContextLabel(agent.mainContextState);
		if (mainContext) parts.push(mainContext);
		if (agent.turnCount > 0) parts.push(formatTurns(agent.turnCount));
		if (agent.toolUses > 0) parts.push(formatToolUses(agent.toolUses));
		// An agent born in a pane never ran here; a duration would be noise.
		if (!paneLabel || agent.turnCount > 0)
			parts.push(
				formatMs(
					running ? (agent.completedAt ?? Date.now()) - agent.turnStartedAt : agent.durationMs,
				),
			);

		const header = [
			theme.fg("dim", connector),
			marker,
			icon,
			theme.bold(`/${agent.command}`),
			selected ? theme.fg("dim", `ID ${agent.sessionId.slice(0, 13)}`) : "",
			renderAgentContextMeter(agent, theme),
			theme.fg("muted", truncatePlain(agent.task, 52)),
			theme.fg("dim", "·"),
			theme.fg("dim", parts.join(" · ")),
		]
			.filter(Boolean)
			.join(" ");
		const activityPrefix = `${indent}   ⎿  `;
		const activityWidth = Math.max(0, width - visibleWidth(activityPrefix));
		const preview = this.renderActivityPreview(agent, ok, activityWidth, theme);
		const activity = `${theme.fg("dim", indent)}   ${theme.fg("dim", "⎿  ")}${preview}`;
		return [truncateToWidth(header, width), truncateToWidth(activity, width)];
	}

	private renderActivityPreview(agent: ViewableAgent, ok: boolean, width: number, theme: Theme): string {
		const running = isRunningAgent(agent);
		const source = isLiveAgent(agent) ? agent.latestFinalizedMessage : agent.responseText;
		const status = running ? agent.status : agent.ok;
		const paneLabel = running ? undefined : agent.paneLabel;
		const cached = this.activityPreviews.get(agent);
		if (
			cached && cached.source === source && cached.status === status &&
			cached.paneLabel === paneLabel &&
			cached.error === agent.error && cached.width === width && cached.theme === theme
		) return cached.text;
		const description = running
			? describeActivity(agent)
			: {
					text: !agent.ok
						? `Error: ${agent.error ?? "unknown"}`
						: agent.responseText || (paneLabel ? `runs in ${paneLabel}` : ""),
					truncation: "tail" as const,
				};
		const text = renderActivity(description, width, theme, ok ? "dim" : "error");
		this.activityPreviews.set(agent, {
			source,
			status,
			paneLabel,
			error: agent.error,
			width,
			theme,
			text,
		});
		return text;
	}
}

function clampWindowStart(selected: number, visibleCount: number, total: number): number {
	if (total <= visibleCount) return 0;
	const half = Math.floor(visibleCount / 2);
	return Math.min(Math.max(0, selected - half), total - visibleCount);
}
