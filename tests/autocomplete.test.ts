import { describe, test } from "bun:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseAgentCommand } from "../command-line.ts";
import { createEditorHarness, outsideMultiplexers } from "./editor-harness.ts";
import { insideFakeHerdrPane } from "./herdr-fake.ts";
import { insideFakeTmuxPane } from "./tmux-fake.ts";

function testInsideHerdr(name: string, run: () => Promise<void>): void {
	test(name, () => insideFakeHerdrPane("w1:p1", run));
}

describe("agent command editor autocomplete", () => {
	test("typing /side - visibly opens the option menu without Tab", async () => {
		const harness = await createEditorHarness();

		harness.type("/side -");
		await harness.waitForAutocomplete();
		const rendered = harness.render();

		assert.match(
			rendered,
			/-m <model>/,
			`Expected the visible menu to contain -m <model>.\nRendered editor:\n${rendered}`,
		);
		assert.match(
			rendered,
			/--model <model>/,
			`Expected the visible menu to contain --model <model>.\nRendered editor:\n${rendered}`,
		);
	});

	test("rapid repeated dash triggers settle on the current non-empty option menu", async () => {
		const harness = await createEditorHarness();

		harness.type("/side -");
		for (let attempt = 0; attempt < 10; attempt += 1) {
			harness.press("\x7f");
			harness.type("-");
		}
		await harness.waitForAutocomplete();
		const rendered = harness.render();

		assert.equal(
			harness.editor.getText(),
			"/side -",
			`Expected rapid edits to retain the current input. Got: ${harness.editor.getText()}`,
		);
		assert.match(
			rendered,
			/-m <model>/,
			`Expected the settled menu to contain model completion.\nRendered editor:\n${rendered}`,
		);
	});

	test("outside a multiplexer, Tab never completes its launch flags or Herdr places", () => outsideMultiplexers(async () => {
		const harness = await createEditorHarness();
		for (const line of ["/side -h", "/side --her", "/side --tmu", "/side -h wo", "/side --herdr ta"]) {
			harness.editor.setText(line);
			harness.press("\t");
			await harness.waitForAutocompleteToRemainHidden();
			assert.equal(harness.editor.getText(), line, `Tab must not complete ${line}`);
		}
	}));

	test("inside tmux, Tab still completes --tmux", () => insideFakeTmuxPane("%7", async () => {
		const harness = await createEditorHarness();
		harness.editor.setText("/side --tmu");
		harness.press("\t");
		await harness.waitForRender((rendered) => rendered.includes("/side --tmux "));
		assert.equal(harness.editor.getText(), "/side --tmux ");
	}));

	for (const option of ["-h", "--herdr"]) {
		testInsideHerdr(`${option} shows its optional places in the option menu (#25)`, async () => {
			const harness = await createEditorHarness();
			harness.type(`/side ${option}`);
			await harness.waitForRender((rendered) => rendered.includes("Open the side chat"));
			assert.ok(
				harness.render().includes(`${option} [pane|tab|workspace]`),
				`Expected ${option} to show optional places.\nRendered editor:\n${harness.render()}`,
			);
		});

		for (const [key, data] of [["Tab", "\t"], ["Enter", "\r"]]) {
			testInsideHerdr(`${key} accepts ${option} and opens its places with pane selected (#25)`, async () => {
				const harness = await createEditorHarness();
				const submitted: string[] = [];
				harness.editor.onSubmit = (text) => submitted.push(text);
				harness.type(`/side ${option}`);
				await harness.waitForRender((rendered) => rendered.includes("Open the side chat"));
				harness.press(data);
				assert.equal(harness.editor.getText(), `/side ${option} `);
				await harness.waitForRender((rendered) => /→\s+pane\s*\n\s+tab\s*\n\s+workspace/.test(rendered));
				harness.press(data);
				assert.equal(harness.editor.getText(), `/side ${option} pane `);
				assert.equal(harness.editor.getCursor().col, `/side ${option} pane `.length);
				assert.deepEqual(submitted, [], "Accepting an option and its default must not submit");
				await harness.waitForAutocompleteToRemainHidden();
			});
		}

		testInsideHerdr(`Tab on a hidden unique ${option} result also chains the place menu (#25)`, async () => {
			const harness = await createEditorHarness();
			harness.editor.setText(`/side ${option}`);
			assert.equal(harness.editor.isShowingAutocomplete(), false);
			harness.press("\t");
			await harness.waitForRender((rendered) => /→\s+pane\s*\n\s+tab\s*\n\s+workspace/.test(rendered));
			assert.equal(harness.editor.getText(), `/side ${option} `);
		});

		for (const [place, downPresses] of [["pane", 0], ["tab", 1], ["workspace", 2]] as const) {
			testInsideHerdr(`${option} accepts ${place} before an existing task without replacing the task (#25)`, async () => {
				const harness = await createEditorHarness();
				const suffix = " audit the migration";
				harness.type(`/side ${option}${suffix}`);
				harness.moveCursorLeft(suffix.length);
				harness.press("\t");
				await harness.waitForRender((rendered) => /→\s+pane\s*\n\s+tab\s*\n\s+workspace/.test(rendered));
				for (let step = 0; step < downPresses; step += 1) harness.press("\x1b[B");
				harness.press("\r");
				assert.equal(harness.editor.getText(), `/side ${option} ${place}${suffix}`);
				assert.equal(harness.editor.getCursor().col, `/side ${option} ${place} `.length);
				assert.equal(parseAgentCommand(harness.editor.getText().slice(6), "side").place, `herdr ${place}`);
				await harness.waitForAutocompleteToRemainHidden();
			});
		}

		testInsideHerdr(`${option} can skip its place and submit a task with the pane default (#25)`, async () => {
			const harness = await createEditorHarness();
			const submitted: string[] = [];
			harness.editor.onSubmit = (text) => submitted.push(text);
			harness.type(`/side ${option}`);
			await harness.waitForRender((rendered) => rendered.includes("Open the side chat"));
			harness.press("\t");
			await harness.waitForRender((rendered) => /→\s+pane\s*\n\s+tab\s*\n\s+workspace/.test(rendered));
			harness.press("\x1b");
			harness.type("-i audit the migration");
			await harness.waitForAutocompleteToRemainHidden();
			harness.press("\r");
			assert.deepEqual(submitted, [`/side ${option} -i audit the migration`]);
			assert.equal(parseAgentCommand(submitted[0]!.slice(6), "side").place, "herdr pane");
			assert.equal(parseAgentCommand(submitted[0]!.slice(6), "side").isolate, true);
		});

		testInsideHerdr(`${option} filters a typed place prefix without reopening after prose (#25)`, async () => {
			const harness = await createEditorHarness();
			harness.type(`/side ${option} wo`);
			harness.press("\t");
			await harness.waitForRender((rendered) => rendered.includes(`/side ${option} workspace `));
			harness.type("audit -");
			await harness.waitForAutocompleteToRemainHidden();
			assert.equal(harness.editor.getText(), `/side ${option} workspace audit -`);
		});
	}

	test("offers and accepts both squash option spellings", async () => {
		for (const squashOption of ["-s", "--squash"]) {
			const harness = await createEditorHarness();
			harness.type(`/side ${squashOption}`);
			await harness.waitForRender((rendered) => rendered.includes("Squash the completed result"));
			harness.press("\t");

			assert.equal(
				harness.editor.getText(),
				`/side ${squashOption} `,
				`Expected autocomplete to accept ${squashOption}`,
			);
		}
	});

	test("task prose, quoted dashes, and escaped dashes never reopen option autocomplete", async () => {
		for (const text of ["/side explain -", '/side "-"', "/side \\-"]) {
			const harness = await createEditorHarness();
			harness.type(text);
			await harness.waitForAutocompleteToRemainHidden();

			assert.equal(
				harness.editor.isShowingAutocomplete(),
				false,
				`Expected no option menu for ${JSON.stringify(text)}.`,
			);
		}
	});

	test("blocked options remain absent while an effective option with the same prefix is visible", async () => {
		const harness = await createEditorHarness();

		harness.type("/side --ex");
		await harness.waitForRender((rendered) => rendered.includes("--exclude-tools <tools>"));
		const rendered = harness.render();

		assert.doesNotMatch(
			rendered,
			/--export/,
			`Expected blocked --export to remain absent.\nRendered editor:\n${rendered}`,
		);
	});

	test("--theme is absent while --no-themes remains completable", async () => {
		const unsupportedHarness = await createEditorHarness();
		unsupportedHarness.type("/side --the");
		await unsupportedHarness.waitForAutocompleteToRemainHidden();
		assert.equal(
			unsupportedHarness.editor.isShowingAutocomplete(),
			false,
			`Expected no completion for unsupported --theme.\nRendered editor:\n${unsupportedHarness.render()}`,
		);

		const supportedHarness = await createEditorHarness();
		supportedHarness.type("/side --no-th");
		await supportedHarness.waitForRender((rendered) => rendered.includes("--no-themes"));
		assert.match(
			supportedHarness.render(),
			/--no-themes/,
			"Expected --no-themes to remain available",
		);
	});

	test("mid-line completion replaces only the active fragment and preserves the task suffix", async () => {
		const harness = await createEditorHarness();
		const suffix = " explain it";

		harness.type(`/side --thi${suffix}`);
		harness.moveCursorLeft(suffix.length);
		harness.press("\t");
		await harness.waitForRender((rendered) => rendered.includes("/side --thinking explain it"));
		assert.equal(
			harness.editor.getText(),
			"/side --thinking explain it",
			"Expected Tab to replace the active option fragment",
		);
		await harness.waitForRender((rendered) => rendered.includes("off"));
		harness.press("\t");

		const expected = "/side --thinking off explain it";
		assert.equal(
			harness.editor.getText(),
			expected,
			`Expected mid-line completion to preserve the suffix. Got: ${harness.editor.getText()}`,
		);
		assert.equal(
			harness.editor.getCursor().col,
			"/side --thinking off ".length,
			"Expected the cursor before the preserved suffix",
		);
	});

	test("the cursor inside the prompt keeps the menu closed, so Enter submits the line unchanged", async () => {
		const prompt = "explain it";
		const expectClosedThenSubmit = async (
			harness: Awaited<ReturnType<typeof createEditorHarness>>,
			expected: string,
		): Promise<void> => {
			const submitted: string[] = [];
			harness.editor.onSubmit = (text) => submitted.push(text);
			await new Promise<void>((resolve) => setTimeout(resolve, 20));
			await harness.waitForAutocompleteToRemainHidden();
			harness.press("\x1b[C");
			await harness.waitForAutocompleteToRemainHidden();
			harness.press("\r");
			assert.deepEqual(submitted, [expected], "Expected Enter to submit the unchanged line");
		};

		const typedOption = await createEditorHarness();
		typedOption.type(`/side ${prompt}`);
		typedOption.moveCursorLeft(prompt.length);
		typedOption.type("-i ");
		await expectClosedThenSubmit(typedOption, `/side -i ${prompt}`);

		const acceptedOption = await createEditorHarness();
		acceptedOption.type(`/side ${prompt}`);
		acceptedOption.moveCursorLeft(prompt.length + 1);
		acceptedOption.type(" -i");
		await acceptedOption.waitForRender((rendered) => rendered.includes("Start without"));
		acceptedOption.press("\r");
		assert.equal(acceptedOption.editor.getCursor().col, "/side -i ".length);
		await expectClosedThenSubmit(acceptedOption, `/side -i ${prompt}`);

		const acceptedValue = await createEditorHarness();
		acceptedValue.type(`/side --thi ${prompt}`);
		acceptedValue.moveCursorLeft(prompt.length + 1);
		acceptedValue.press("\t");
		await acceptedValue.waitForRender((rendered) => rendered.includes("off"));
		acceptedValue.press("\r");
		assert.equal(acceptedValue.editor.getCursor().col, "/side --thinking off ".length);
		await expectClosedThenSubmit(acceptedValue, `/side --thinking off ${prompt}`);

		const editedPrompt = await createEditorHarness();
		editedPrompt.type(`/side -i x${prompt}`);
		editedPrompt.moveCursorLeft(prompt.length);
		editedPrompt.press("\x7f");
		await expectClosedThenSubmit(editedPrompt, `/side -i ${prompt}`);
	});

	for (const [key, input] of [
		["Alt+F", "\x1bf"],
		["Ctrl+Right", "\x1b[1;5C"],
		["End", "\x1b[F"],
	]) {
		test(`${key} closes an option menu when jumping into prose, so Enter submits unchanged`, async () => {
			const harness = await createEditorHarness();
			const submitted: string[] = [];
			harness.editor.onSubmit = (text) => submitted.push(text);
			harness.type("/side  explain it");
			harness.moveCursorLeft(" explain it".length);
			harness.type("--t");
			await harness.waitForRender((rendered) => rendered.includes("--thinking <level>"));
			assert.equal(harness.editor.getCursor().col, "/side --t".length);

			harness.press(input);
			assert.ok(harness.editor.getCursor().col > "/side --t ".length);
			const menuAfterJump = harness.editor.isShowingAutocomplete();
			harness.press("\r");

			assert.deepEqual(
				{ menuAfterJump, submitted, remainingText: harness.editor.getText() },
				{ menuAfterJump: false, submitted: ["/side --t explain it"], remainingText: "" },
				`Expected ${key} to dismiss the stale option menu before immediate Enter`,
			);
			await harness.waitForAutocompleteToRemainHidden();
		});
	}

	test("End within an option keeps completion and value chaining available", async () => {
		const harness = await createEditorHarness();
		const submitted: string[] = [];
		harness.editor.onSubmit = (text) => submitted.push(text);
		harness.type("/side --thi");
		await harness.waitForRender((rendered) => rendered.includes("--thinking <level>"));
		harness.moveCursorLeft(1);
		harness.press("\x1b[F");
		harness.press("\r");
		assert.equal(harness.editor.getText(), "/side --thinking ");
		await harness.waitForRender((rendered) => rendered.includes("off"));
		harness.press("\r");
		assert.equal(harness.editor.getText(), "/side --thinking off ");
		assert.deepEqual(submitted, [], "Expected Enter to accept the option and value, not submit");
	});

	test("End leaves native file completion in the prompt available", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "pi-user-agents-prompt-file-"));
		try {
			await writeFile(join(cwd, "fixture.ts"), "export {};\n");
			await writeFile(join(cwd, "fixture.txt"), "Fixture\n");
			const harness = await createEditorHarness(cwd);
			const submitted: string[] = [];
			harness.editor.onSubmit = (text) => submitted.push(text);
			harness.type("/side explain ./fix");
			harness.press("\t");
			await harness.waitForRender((rendered) => rendered.includes("fixture.ts"));
			harness.moveCursorLeft(1);
			harness.press("\x1b[F");
			harness.press("\r");
			assert.equal(harness.editor.getText(), "/side explain ./fixture.ts");
			assert.deepEqual(submitted, [], "Expected native file completion, not submission");
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	});

	test("accepting --thinking chains into its value menu and completes with one trailing space", async () => {
		const harness = await createEditorHarness();

		harness.type("/side --thi");
		await harness.waitForRender(
			(rendered) => rendered.includes("--thinking <level>") && !rendered.includes("-m <model>"),
		);
		harness.press("\t");
		assert.equal(
			harness.editor.getText(),
			"/side --thinking ",
			`Expected the option edit before value chaining. Got: ${harness.editor.getText()}`,
		);

		await harness.waitForAutocomplete();
		await harness.waitForRender((rendered) => rendered.includes("high"));
		harness.type("high");
		await harness.waitForRender(
			(rendered) => rendered.includes("high") && !rendered.includes("off"),
		);
		harness.press("\t");

		const expected = "/side --thinking high ";
		assert.equal(
			harness.editor.getText(),
			expected,
			`Expected one trailing space after the thinking value. Got: ${harness.editor.getText()}`,
		);
		assert.equal(
			harness.editor.getCursor().col,
			expected.length,
			`Expected the cursor after the trailing space. Got: ${harness.editor.getCursor().col}`,
		);
	});

	test("Enter accepts an enumerable option and value without submitting the command", async () => {
		const harness = await createEditorHarness();

		harness.type("/side --thi");
		await harness.waitForRender((rendered) => rendered.includes("--thinking <level>"));
		harness.press("\r");
		await harness.waitForRender((rendered) => rendered.includes("off"));
		harness.press("\r");

		const expected = "/side --thinking off ";
		assert.equal(
			harness.editor.getText(),
			expected,
			`Expected Enter to accept without submitting. Got: ${harness.editor.getText()}`,
		);
		assert.equal(
			harness.editor.getCursor().col,
			expected.length,
			"Expected the cursor after the trailing separator",
		);
		assert.equal(
			harness.editor.isShowingAutocomplete(),
			false,
			"Expected the value menu to close after acceptance",
		);
	});

	test("a model option chains into the live model catalog and inserts its canonical reference", async () => {
		const harness = await createEditorHarness(process.cwd(), [
			{ provider: "openai-codex", id: "gpt-5.6-sol", name: "gpt56s" },
		]);

		harness.type("/side -m");
		await harness.waitForRender(
			(rendered) => rendered.includes("-m <model>") && !rendered.includes("--model <model>"),
		);
		harness.press("\t");
		assert.equal(
			harness.editor.getText(),
			"/side -m ",
			`Expected the model option edit before chaining. Got: ${harness.editor.getText()}`,
		);

		await harness.waitForRender((rendered) => rendered.includes("openai-codex/gpt-5.6-sol"));
		harness.press("\t");
		const expected = "/side -m openai-codex/gpt-5.6-sol ";
		assert.equal(
			harness.editor.getText(),
			expected,
			`Expected the canonical live model reference. Got: ${harness.editor.getText()}`,
		);
		assert.equal(
			harness.editor.getCursor().col,
			expected.length,
			"Expected the model cursor after one trailing separator",
		);
	});

	test("scoped models lead the unfiltered model menu", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "pi-user-agents-scoped-models-"));
		try {
			await mkdir(join(cwd, ".pi"));
			await writeFile(
				join(cwd, ".pi", "settings.json"),
				JSON.stringify({ enabledModels: ["gpt56s"] }),
			);
			const harness = await createEditorHarness(cwd, [
				{ provider: "anthropic", id: "claude-opus-4-8", name: "opus" },
				{ provider: "openai-codex", id: "gpt-5.6-sol", name: "gpt56s" },
			]);

			harness.type("/side -m");
			await harness.waitForRender((rendered) => rendered.includes("-m <model>"));
			harness.press("\t");
			await harness.waitForRender(
				(rendered) =>
					rendered.includes("anthropic/claude-opus-4-8") &&
					rendered.includes("openai-codex/gpt-5.6-sol") &&
					rendered.includes("gpt56s"),
			);
			harness.press("\t");

			assert.equal(
				harness.editor.getText(),
				"/side -m openai-codex/gpt-5.6-sol ",
				"Expected the first unfiltered model completion to use the configured scope order",
			);
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	});

	test("scoped models stay ahead of a stronger unscoped fuzzy match while typing (#21)", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "pi-user-agents-fuzzy-models-"));
		try {
			await mkdir(join(cwd, ".pi"));
			await writeFile(
				join(cwd, ".pi", "settings.json"),
				JSON.stringify({ enabledModels: ["long-scoped/gpt"] }),
			);
			const harness = await createEditorHarness(cwd, [
				{ provider: "gpt", id: "other" },
				{ provider: "long-scoped", id: "gpt" },
			]);

			harness.type("/side -m");
			await harness.waitForRender((rendered) => rendered.includes("-m <model>"));
			harness.press("\t");
			harness.type("gpt");
			await harness.waitForRender(
				(rendered) => rendered.includes("gpt/other") && rendered.includes("long-scoped/gpt"),
			);
			const rendered = harness.render();
			assert.ok(
				rendered.indexOf("long-scoped/gpt") < rendered.indexOf("gpt/other"),
				`Expected the scoped model to keep its lead after the user types a query.\nRendered editor:\n${rendered}`,
			);
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	});

	test("using either model alias suppresses both spellings from the next option menu", async () => {
		for (const modelOption of ["-m", "--model"]) {
			const harness = await createEditorHarness(process.cwd(), [
				{ provider: "openai-codex", id: "gpt-5.6-sol" },
			]);
			harness.type(`/side ${modelOption}`);
			await harness.waitForRender((rendered) => rendered.includes(`${modelOption} <model>`));
			harness.press("\t");
			await harness.waitForRender((rendered) => rendered.includes("openai-codex/gpt-5.6-sol"));
			harness.press("\t");
			harness.type("-");
			await harness.waitForAutocomplete();

			const rendered = harness.render();
			assert.doesNotMatch(
				rendered,
				/-m <model>/,
				`Expected ${modelOption} to suppress -m.\nRendered editor:\n${rendered}`,
			);
			assert.doesNotMatch(
				rendered,
				/--model <model>/,
				`Expected ${modelOption} to suppress --model.\nRendered editor:\n${rendered}`,
			);
		}
	});

	test("both tool options complete from the live catalog without inserting a separator", async () => {
		for (const option of ["--tools", "--exclude-tools"]) {
			const harness = await createEditorHarness(process.cwd(), [], [
				{ name: "grep", description: "Search file contents" },
				{ name: "read", description: "Read a file" },
			]);

			harness.type(`/side ${option} `);
			await harness.waitForRender(
				(rendered) => rendered.includes("grep") && rendered.includes("read"),
			);
			harness.type("gr");
			await harness.waitForRender(
				(rendered) => rendered.includes("grep") && !rendered.includes("read"),
			);
			harness.press("\t");

			const expected = `/side ${option} grep`;
			assert.equal(
				harness.editor.getText(),
				expected,
				`Expected ${option} to insert the selected tool without a space or comma. Got: ${harness.editor.getText()}`,
			);
			assert.equal(
				harness.editor.getCursor().col,
				expected.length,
				`Expected ${option} cursor immediately after the selected tool`,
			);
			assert.equal(
				harness.editor.isShowingAutocomplete(),
				false,
				`Expected ${option} menu to close after accepting the selected tool`,
			);
			harness.type(" ");
			await harness.waitForAutocompleteToRemainHidden();
			assert.equal(
				harness.editor.getText(),
				`${expected} `,
				`Expected ${option} to leave the normal finishing space to the user`,
			);
		}
	});

	test("a typed comma immediately opens the next tool segment without selected tools", async () => {
		for (const option of ["--tools", "--exclude-tools"]) {
			const harness = await createEditorHarness(process.cwd(), [], [
				{ name: "grep", description: "Search file contents" },
				{ name: "read", description: "Read a file" },
			]);
			harness.type(`/side ${option} gr`);
			await harness.waitForRender((rendered) => rendered.includes("Search file contents"));
			harness.press("\t");
			harness.type(",");
			await harness.waitForAutocomplete();

			const nextSegmentMenu = harness.render();
			assert.match(
				nextSegmentMenu,
				/\n[→ ]+read\s+Read a file/,
				`Expected ${option} comma to offer an unselected tool.\nRendered editor:\n${nextSegmentMenu}`,
			);
			assert.doesNotMatch(
				nextSegmentMenu,
				/\n[→ ]+grep\s+Search file contents/,
				`Expected ${option} comma to exclude the selected tool.\nRendered editor:\n${nextSegmentMenu}`,
			);

			harness.type("re");
			harness.press("\t");
			const expected = `/side ${option} grep,read`;
			assert.equal(
				harness.editor.getText(),
				expected,
				`Expected ${option} to preserve the prior comma segment. Got: ${harness.editor.getText()}`,
			);
			assert.equal(
				harness.editor.getCursor().col,
				expected.length,
				`Expected ${option} cursor immediately after the next tool`,
			);
			assert.equal(
				harness.editor.isShowingAutocomplete(),
				false,
				`Expected ${option} menu to close after accepting the next tool`,
			);
		}
	});

	test("--tools completes the name after a +/- sign and keeps the sign", async () => {
		const harness = await createEditorHarness(process.cwd(), [], [
			{ name: "grep", description: "Search file contents" },
			{ name: "read", description: "Read a file" },
		]);
		harness.type("/side --tools +gr");
		await harness.waitForRender((rendered) => rendered.includes("Search file contents"));
		harness.press("\t");
		assert.equal(
			harness.editor.getText(),
			"/side --tools +grep",
			`Expected the + sign to survive completion. Got: ${harness.editor.getText()}`,
		);

		harness.type(",-");
		await harness.waitForRender((rendered) => rendered.includes("Read a file"));
		const nextSegmentMenu = harness.render();
		assert.doesNotMatch(
			nextSegmentMenu,
			/\n[→ ]+grep\s+Search file contents/,
			`Expected the signed tool to count as selected.\nRendered editor:\n${nextSegmentMenu}`,
		);
		harness.type("re");
		harness.press("\t");
		assert.equal(
			harness.editor.getText(),
			"/side --tools +grep,-read",
			`Expected the - sign to survive completion. Got: ${harness.editor.getText()}`,
		);
	});

	test("a live tool added after editor setup completes only the active middle segment", async () => {
		const tools = [
			{ name: "grep", description: "Search file contents" },
			{ name: "read", description: "Read a file" },
		];
		const harness = await createEditorHarness(process.cwd(), [], tools);
		tools.push({ name: "write", description: "Write a file" });
		const suffix = ",read";
		harness.type(`/side --tools grep,wr${suffix}`);
		harness.moveCursorLeft(suffix.length);
		harness.press("\t");
		await harness.waitForRender((rendered) => rendered.includes("grep,write,read"));

		const expected = "/side --tools grep,write,read";
		assert.equal(
			harness.editor.getText(),
			expected,
			`Expected live completion to preserve both neighboring segments. Got: ${harness.editor.getText()}`,
		);
		assert.equal(
			harness.editor.getCursor().col,
			"/side --tools grep,write".length,
			"Expected the cursor immediately after the completed middle segment",
		);
	});

	test("--provider chains into the unique providers from the live model catalog", async () => {
		const harness = await createEditorHarness(process.cwd(), [
			{ provider: "openai-codex", id: "gpt-5.6-sol" },
			{ provider: "openai-codex", id: "gpt-5.5" },
			{ provider: "anthropic", id: "claude-opus-4-8" },
		]);

		harness.type("/side --prov");
		await harness.waitForRender(
			(rendered) =>
				rendered.includes("--provider <provider>") && !rendered.includes("--prompt-template"),
		);
		harness.press("\t");
		await harness.waitForRender(
			(rendered) => rendered.includes("openai-codex") && rendered.includes("anthropic"),
		);
		harness.type("openai");
		await harness.waitForRender(
			(rendered) => rendered.includes("openai-codex") && !rendered.includes("anthropic"),
		);
		harness.press("\t");

		const expected = "/side --provider openai-codex ";
		assert.equal(
			harness.editor.getText(),
			expected,
			`Expected the selected live provider plus one separator. Got: ${harness.editor.getText()}`,
		);
		assert.equal(
			harness.editor.getCursor().col,
			expected.length,
			"Expected the provider cursor after one trailing separator",
		);
	});

	test("--provider scopes the live model menu for both model option spellings", async () => {
		const models = [
			{ provider: "openai-codex", id: "gpt-5.6-sol" },
			{ provider: "anthropic", id: "claude-opus-4-8" },
		];

		for (const modelOption of ["-m", "--model"]) {
			const harness = await createEditorHarness(process.cwd(), models);
			harness.type(`/side --provider openai-codex ${modelOption}`);
			await harness.waitForRender((rendered) => rendered.includes(`${modelOption} <model>`));
			harness.press("\t");
			await harness.waitForRender((rendered) => rendered.includes("openai-codex/gpt-5.6-sol"));

			const rendered = harness.render();
			assert.doesNotMatch(
				rendered,
				/anthropic\/claude-opus-4-8/,
				`Expected --provider to scope the ${modelOption} live model menu.\nRendered editor:\n${rendered}`,
			);
		}
	});

	test("a free-form option creates a guarded quoted slot without a fake value menu", async () => {
		const harness = await createEditorHarness();

		harness.type("/side --sys");
		await harness.waitForRender(
			(rendered) =>
				rendered.includes("--system-prompt <text>") && !rendered.includes("--append-system-prompt"),
		);
		harness.press("\t");

		assert.equal(
			harness.editor.getText(),
			'/side --system-prompt "" ',
			`Expected a guarded free-form slot. Got: ${harness.editor.getText()}`,
		);
		assert.equal(
			harness.editor.getCursor().col,
			'/side --system-prompt "'.length,
			"Expected the cursor between the guarded quotes",
		);
		assert.equal(
			harness.editor.isShowingAutocomplete(),
			false,
			"Expected no synthetic picker for a free-form value",
		);

		harness.type("be terse");
		assert.equal(
			harness.editor.getText(),
			'/side --system-prompt "be terse" ',
			"Expected typed text to remain inside the guarded quotes",
		);
	});

	test("installed skill and prompt shortcuts insert their public source paths beside filesystem fallback", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "pi-user-agents-resource-shortcuts-"));
		try {
			await mkdir(join(cwd, "installed-skill"));
			const skillPath = join(cwd, "installed-skill", "SKILL.md");
			const promptPath = join(cwd, "installed-prompt.md");
			await writeFile(skillPath, "---\nname: deploy\n---\n");
			await writeFile(promptPath, "Deploy prompt\n");
			const extensionPath = join(cwd, "installed-extension.ts");
			await writeFile(extensionPath, "export default () => undefined;\n");
			await writeFile(join(cwd, "manual-resource.txt"), "Filesystem fallback\n");
			const resourceCommands = [
				{
					name: "skill:deploy",
					description: "Deploy skill",
					source: "skill" as const,
					sourceInfo: { path: skillPath },
				},
				{
					name: "deploy-prompt",
					description: "Deploy prompt",
					source: "prompt" as const,
					sourceInfo: { path: promptPath },
				},
				{
					name: "extension-command",
					description: "Extension command",
					source: "extension" as const,
					sourceInfo: { path: extensionPath },
				},
			];

			for (const { option, shortcut, unrelated, expectedPath } of [
				{
					option: "--skill",
					shortcut: "skill:deploy",
					unrelated: "deploy-prompt",
					expectedPath: skillPath,
				},
				{
					option: "--prompt-template",
					shortcut: "deploy-prompt",
					unrelated: "skill:deploy",
					expectedPath: promptPath,
				},
			]) {
				const harness = await createEditorHarness(cwd, [], [], resourceCommands);
				harness.type(`/side ${option} `);
				await harness.waitForRender(
					(rendered) => rendered.includes(shortcut) && rendered.includes("manual-resource.txt"),
				);
				const rendered = harness.render();
				assert.doesNotMatch(
					rendered,
					new RegExp(`\\n[→ ]+${unrelated.replace(":", "\\:")}\\s`),
					`Expected ${option} to omit shortcuts from the other resource domain.\nRendered editor:\n${rendered}`,
				);
				assert.doesNotMatch(
					rendered,
					/\n[→ ]+extension-command\s/,
					`Expected ${option} to omit extension commands.\nRendered editor:\n${rendered}`,
				);

				harness.press("\t");
				const expected = `/side ${option} ${expectedPath} `;
				assert.equal(
					harness.editor.getText(),
					expected,
					`Expected ${option} shortcut to insert sourceInfo.path. Got: ${harness.editor.getText()}`,
				);
				assert.equal(
					harness.editor.getCursor().col,
					expected.length,
					`Expected ${option} shortcut cursor after one trailing separator`,
				);
			}

			const extensionHarness = await createEditorHarness(cwd, [], [], resourceCommands);
			extensionHarness.type("/side --extension ");
			await extensionHarness.waitForRender((rendered) => rendered.includes("installed-extension.ts"));
			assert.doesNotMatch(
				extensionHarness.render(),
				/\n[→ ]+extension-command\s/,
				`Expected --extension to remain filesystem-only.\nRendered editor:\n${extensionHarness.render()}`,
			);
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	});

	test("a named shortcut replaces a guarded fragment with one quoted source path", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "pi-user-agents-guarded-shortcut-"));
		try {
			await mkdir(join(cwd, "installed skills"));
			const skillPath = join(cwd, "installed skills", "SKILL.md");
			await writeFile(skillPath, "---\nname: deploy\n---\n");
			const harness = await createEditorHarness(cwd, [], [], [
				{
					name: "skill:deploy",
					description: "Deploy skill",
					source: "skill",
					sourceInfo: { path: skillPath },
				},
			]);

			harness.type("/side --ski");
			await harness.waitForRender((rendered) => rendered.includes("--skill <path>"));
			harness.press("\t");
			await harness.waitForRender((rendered) => rendered.includes("skill:deploy"));
			harness.type("deploy");
			await harness.waitForRender(
				(rendered) => rendered.includes("skill:deploy") && !rendered.includes("installed skills/"),
			);
			harness.press("\t");

			const expected = `/side --skill "${skillPath}" `;
			assert.equal(
				harness.editor.getText(),
				expected,
				`Expected the guarded shortcut to insert one quoted source path. Got: ${harness.editor.getText()}`,
			);
			assert.equal(
				harness.editor.getCursor().col,
				expected.length,
				"Expected the guarded shortcut cursor after the outer separator",
			);
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	});

	test("manually typing every path option eagerly opens native filesystem completion", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "pi-user-agents-path-options-"));
		try {
			await writeFile(join(cwd, "extension-fixture.ts"), "export default () => undefined;\n");
			await mkdir(join(cwd, "skill-fixture"));
			await writeFile(join(cwd, "skill-fixture", "SKILL.md"), "---\nname: fixture\n---\n");
			await writeFile(join(cwd, "prompt-fixture.md"), "Prompt fixture\n");

			for (const { option, fixture } of [
				{ option: "-e", fixture: "extension-fixture.ts" },
				{ option: "--extension", fixture: "extension-fixture.ts" },
				{ option: "--skill", fixture: "skill-fixture/" },
				{ option: "--prompt-template", fixture: "prompt-fixture.md" },
			]) {
				const harness = await createEditorHarness(cwd);
				harness.type(`/side ${option} `);
				await harness.waitForRender((rendered) => rendered.includes(fixture));

				assert.equal(
					harness.editor.isShowingAutocomplete(),
					true,
					`Expected manually typed ${option} and its value boundary to open filesystem completion.\nRendered editor:\n${harness.render()}`,
				);
			}
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	});

	test("path completion traverses inside guarded quotes and finishes after the outer space", async () => {
		const cwd = await mkdtemp(join(tmpdir(), "pi-user-agents-autocomplete-"));
		try {
			await mkdir(join(cwd, "skill-fixture"));
			await writeFile(join(cwd, "skill-fixture", "SKILL.md"), "---\nname: fixture\n---\n");
			const harness = await createEditorHarness(cwd);

			harness.type("/side --ski");
			await harness.waitForRender(
				(rendered) => rendered.includes("--skill <path>") && !rendered.includes("-m <model>"),
			);
			harness.press("\t");
			assert.equal(
				harness.editor.getText(),
				'/side --skill "" ',
				`Expected a guarded path slot. Got: ${harness.editor.getText()}`,
			);
			assert.equal(
				harness.editor.getCursor().col,
				'/side --skill "'.length,
				"Expected the cursor inside the guarded path slot",
			);

			await harness.waitForRender((rendered) => rendered.includes("skill-fixture/"));
			harness.press("\t");
			assert.equal(
				harness.editor.getText(),
				'/side --skill "skill-fixture/" ',
				`Expected directory traversal to preserve the guarded slot. Got: ${harness.editor.getText()}`,
			);
			assert.equal(
				harness.editor.getCursor().col,
				'/side --skill "skill-fixture/'.length,
				"Expected the directory cursor before the closing quote",
			);

			await harness.waitForRender((rendered) => rendered.includes("SKILL.md"));
			harness.press("\t");
			const expected = '/side --skill "skill-fixture/SKILL.md" ';
			assert.equal(
				harness.editor.getText(),
				expected,
				`Expected the completed quoted path plus one separator. Got: ${harness.editor.getText()}`,
			);
			assert.equal(
				harness.editor.getCursor().col,
				expected.length,
				"Expected the completed-file cursor after the outer separator",
			);
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	});
});
