import assert from "node:assert/strict";
import {
	CustomEditor,
	type ExtensionAPI,
	type ExtensionContext,
	type KeybindingsManager as PiKeybindingsManager,
	type RegisteredCommand,
} from "@earendil-works/pi-coding-agent";
import {
	type AutocompleteProvider,
	CombinedAutocompleteProvider,
	type EditorComponent,
	type EditorTheme,
	KeybindingsManager,
	type SlashCommand,
	type TUI,
	TUI_KEYBINDINGS,
} from "@earendil-works/pi-tui";
import userAgent from "../index.ts";

export type HarnessModel = { provider: string; id: string; name?: string };
export type HarnessTool = { name: string; description: string };
export type HarnessCommand = {
	name: string;
	description?: string;
	source: "extension" | "prompt" | "skill";
	sourceInfo: { path: string };
};

export type EditorHarness = {
	editor: EditorComponent & {
		getCursor(): { line: number; col: number };
		isShowingAutocomplete(): boolean;
	};
	moveCursorLeft(count: number): void;
	/** What Pi's transcript shows after a start: the resumed session's messages and any warnings, in order. */
	transcript: readonly string[];
	press(data: string): void;
	render(): string;
	renderRaw(width?: number): string;
	type(text: string): void;
	waitForAutocomplete(): Promise<void>;
	waitForAutocompleteToRemainHidden(): Promise<void>;
	waitForRender(predicate: (rendered: string) => boolean): Promise<void>;
};

export type EditorHarnessOptions = {
	/** Theme foreground painter observed by the coloring layer; defaults to identity. */
	themeFg?: (color: string, text: string) => string;
	/** Members Pi's editor lacks, as after an update that renamed them: Pi itself still works. */
	missingEditorMembers?: readonly string[];
	/** The extension to start; defaults to the copy already loaded in this process. */
	extension?: typeof userAgent;
	/** How long another extension, loaded after Side, keeps Pi waiting in its session_start handler. */
	laterExtensionStartMilliseconds?: number;
	/** Replace the session as soon as Pi has drawn it, before any timer runs. */
	replaceSessionAtOnce?: boolean;
};

export async function outsideMultiplexers(run: () => Promise<void>): Promise<void> {
	const variables = ["HERDR_ENV", "TMUX", "TMUX_PANE"] as const;
	const previous = variables.map((name) => [name, process.env[name]] as const);
	for (const name of variables) delete process.env[name];
	try {
		await run();
	} finally {
		for (const [name, value] of previous) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
}

export const RESUMED_MESSAGES = "The resumed session's messages";

type SessionStartHandler = (
	event: { type: "session_start"; reason: "startup" },
	ctx: ExtensionContext,
) => Promise<void> | void;
type AutocompleteProviderFactory = (current: AutocompleteProvider) => AutocompleteProvider;
type EditorFactory = NonNullable<ReturnType<ExtensionContext["ui"]["getEditorComponent"]>>;

const ANSI_SEQUENCE = /\x1b\[[0-?]*[ -/]*[@-~]/g;

export async function createEditorHarness(
	cwd: string = process.cwd(),
	models: readonly HarnessModel[] = [],
	tools: readonly HarnessTool[] = [],
	resourceCommands: readonly HarnessCommand[] = [],
	options: EditorHarnessOptions = {},
): Promise<EditorHarness> {
	const commands: SlashCommand[] = [];
	const sessionStartHandlers: SessionStartHandler[] = [];
	const resourcesDiscoverHandlers: (() => unknown)[] = [];
	const sessionShutdownHandlers: (() => unknown)[] = [];
	const autocompleteProviderFactories: AutocompleteProviderFactory[] = [];
	const transcript: string[] = [];
	let sessionReplaced = false;
	const missingMembers = new Set<PropertyKey>(options.missingEditorMembers);
	/** Pi's own editor behind the hidden members, so a test can still see its menu. */
	let completeEditor: CustomEditor | undefined;
	let editorFactory: EditorFactory | undefined =
		missingMembers.size === 0
			? undefined
			: (tui, theme, keybindings) => {
					completeEditor = new CustomEditor(tui, theme, keybindings);
					return hideMembers(completeEditor, missingMembers);
				};
	let editor: EditorComponent | undefined;

	const pi = {
		on(event: string, handler: unknown): void {
			if (event === "session_start") sessionStartHandlers.push(handler as SessionStartHandler);
			if (event === "resources_discover") resourcesDiscoverHandlers.push(handler as () => unknown);
			if (event === "session_shutdown") sessionShutdownHandlers.push(handler as () => unknown);
		},
		registerCommand(name: string, options: Omit<RegisteredCommand, "name" | "sourceInfo">): void {
			commands.push({
				name,
				description: options.description,
				getArgumentCompletions: options.getArgumentCompletions,
			});
		},
		registerMessageRenderer(): void {},
		registerEntryRenderer(): void {},
		getAllTools: () => tools,
		getCommands: () => resourceCommands,
	} as unknown as ExtensionAPI;

	(options.extension ?? userAgent)(pi);

	const tui = {
		terminal: { columns: 120, rows: 40 },
		requestRender(): void {},
	} as unknown as TUI;
	const editorTheme: EditorTheme = {
		borderColor: (text) => text,
		selectList: {
			selectedPrefix: (text) => text,
			selectedText: (text) => text,
			description: (text) => text,
			scrollInfo: (text) => text,
			noMatch: (text) => text,
		},
	};
	const keybindings = new KeybindingsManager(
		TUI_KEYBINDINGS,
	) as unknown as PiKeybindingsManager;
	/** Pi rebuilds the completion chain when a provider is added and once more after every start handler. */
	const rebuildAutocompleteProvider = (): AutocompleteProvider =>
		autocompleteProviderFactories.reduce(
			(current, factory) => factory(current),
			new CombinedAutocompleteProvider(commands, cwd),
		);

	const ui = {
		addAutocompleteProvider(factory: AutocompleteProviderFactory): void {
			autocompleteProviderFactories.push(factory);
			rebuildAutocompleteProvider();
		},
		getEditorComponent(): EditorFactory | undefined {
			return editorFactory;
		},
		setEditorComponent(factory: EditorFactory | undefined): void {
			editorFactory = factory;
			editor = factory?.(tui, editorTheme, keybindings);
		},
		getEditorText(): string {
			return editor?.getText() ?? "";
		},
		notify(message: string, type?: string): void {
			assert.equal(type, "warning");
			transcript.push(message);
		},
		theme: {
			fg: options.themeFg ?? ((_color: string, text: string) => text),
		},
	} as unknown as ExtensionContext["ui"];
	const modelRuntime = {
		getModels: () => models,
		hasConfiguredAuth: () => true,
	};
	const context = {
		cwd,
		hasUI: true,
		mode: "tui",
		modelRegistry: {
			getAll: () => models,
			getAvailable: async () => models,
			runtime: modelRuntime,
		},
		get ui() {
			if (sessionReplaced) throw new Error("This extension ctx is stale after session replacement");
			return ui;
		},
	} as unknown as ExtensionContext;

	for (const handler of sessionStartHandlers) {
		await handler({ type: "session_start", reason: "startup" }, context);
	}

	if (options.laterExtensionStartMilliseconds !== undefined) await Bun.sleep(options.laterExtensionStartMilliseconds);
	for (const handler of resourcesDiscoverHandlers) await handler();
	const provider = rebuildAutocompleteProvider();
	editor ??= new CustomEditor(tui, editorTheme, keybindings);
	editor.setAutocompleteProvider?.(provider);
	// Pi awaits a few finished promises here, then draws the resumed session's messages.
	for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
	transcript.push(RESUMED_MESSAGES);
	if (options.replaceSessionAtOnce) {
		for (const handler of sessionShutdownHandlers) await handler();
		sessionReplaced = true;
	}
	await Bun.sleep(5);
	const runtimeEditor = editor as EditorHarness["editor"];
	const isMenuOpen = (): boolean => (completeEditor ?? runtimeEditor).isShowingAutocomplete();

	// Pi 1.2 defers cursor styling to the TUI; keep component assertions independent of that step.
	const renderRaw = (width: number): string =>
		runtimeEditor
			.render(width)
			.join("\n")
			.replaceAll("\x1b_pi:fc\x07", "\x1b[7m")
			.replaceAll("\x1b_pi:/fc\x07", "\x1b[0m");
	const render = () => renderRaw(100).replace(ANSI_SEQUENCE, "");
	return {
		editor: runtimeEditor,
		moveCursorLeft(count: number): void {
			for (let step = 0; step < count; step += 1) runtimeEditor.handleInput("\x1b[D");
		},
		transcript,
		press(data: string): void {
			runtimeEditor.handleInput(data);
		},
		render,
		renderRaw(width = 100): string {
			return renderRaw(width);
		},
		type(text: string): void {
			for (const character of text) runtimeEditor.handleInput(character);
		},
		async waitForAutocomplete(): Promise<void> {
			await waitUntil(isMenuOpen, 500);
		},
		async waitForAutocompleteToRemainHidden(): Promise<void> {
			const deadline = Date.now() + 50;
			while (Date.now() < deadline) {
				if (isMenuOpen())
					throw new Error(`Expected autocomplete to remain hidden.\nRendered editor:\n${render()}`);
				await new Promise<void>((resolve) => setTimeout(resolve, 5));
			}
		},
		async waitForRender(predicate: (rendered: string) => boolean): Promise<void> {
			await waitUntil(() => predicate(render()), 500);
		},
	};
}

/** An editor that works as before while outsiders no longer find the hidden members. */
function hideMembers<T extends object>(editor: T, hidden: ReadonlySet<PropertyKey>): T {
	return new Proxy(editor, {
		get(target, member) {
			if (hidden.has(member)) return undefined;
			const value = Reflect.get(target, member, target);
			return typeof value === "function" ? value.bind(target) : value;
		},
	});
}

async function waitUntil(condition: () => boolean, timeoutMilliseconds: number): Promise<void> {
	const deadline = Date.now() + timeoutMilliseconds;
	while (!condition()) {
		if (Date.now() >= deadline)
			throw new Error(`Autocomplete did not become visible within ${timeoutMilliseconds}ms`);
		await new Promise<void>((resolve) => setTimeout(resolve, 5));
	}
}
