import { describe, test } from "bun:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import type userAgent from "../index.ts";
import { createEditorHarness, type EditorHarnessOptions, RESUMED_MESSAGES } from "./editor-harness.ts";

const REPOSITORY = join(import.meta.dir, "..");

/** Load Side's modules again, as a Pi start or /reload does. */
async function loadSide(): Promise<typeof userAgent> {
	for (const path of Object.keys(require.cache))
		if (path.startsWith(REPOSITORY) && !path.includes("node_modules")) delete require.cache[path];
	return (await import("../index.ts")).default;
}

async function countNotices(options: EditorHarnessOptions): Promise<number> {
	const { transcript } = await createEditorHarness(undefined, [], [], [], {
		missingEditorMembers: ["cancelAutocomplete"],
		...options,
	});
	return transcript.filter((line) => line !== RESUMED_MESSAGES).length;
}

const themeFg = (color: string, text: string): string => `<${color}>${text}</${color}>`;

describe("Pi's editor lacks a member that coloring or autocomplete needs", () => {
	for (const { missing, named } of [
		{ missing: ["layoutRows", "layoutText"], named: "layoutRows" },
		{ missing: ["getLines"], named: "getLines" },
		{ missing: ["getCursor"], named: "getCursor" },
		{ missing: ["isShowingAutocomplete"], named: "isShowingAutocomplete" },
		{ missing: ["cancelAutocomplete"], named: "cancelAutocomplete" },
		{ missing: ["tryTriggerAutocomplete"], named: "tryTriggerAutocomplete" },
		{ missing: ["forceFileAutocomplete"], named: "forceFileAutocomplete" },
		{
			missing: ["cancelAutocomplete", "layoutRows", "layoutText"],
			named: "layoutRows, cancelAutocomplete",
		},
	]) {
		test(`without ${missing.join(", ")}, typing works, both features are off, and one notice says why`, async () => {
			const harness = await createEditorHarness(undefined, [], [], [], {
				extension: await loadSide(),
				missingEditorMembers: missing,
				themeFg,
			});
			const submitted: string[] = [];
			harness.editor.onSubmit = (text) => submitted.push(text);

			harness.type("/side --skill ./notes --th");
			await harness.waitForAutocompleteToRemainHidden();
			assert.ok(
				!harness.renderRaw().includes("<accent>"),
				`Expected an uncolored prompt.\nRendered:\n${harness.renderRaw()}`,
			);
			harness.type("inking high fix it");
			harness.press("\r");

			assert.deepEqual(submitted, ["/side --skill ./notes --thinking high fix it"]);
			assert.deepEqual(harness.transcript, [
				RESUMED_MESSAGES,
				`Side's colors and autocomplete don't work with this Pi version (missing: ${named}). /side still works.`,
			]);
		});
	}

	test("a new session does not repeat the notice; loading Side again does", async () => {
		const extension = await loadSide();
		assert.equal(await countNotices({ extension }), 1, "The first session after a load shows the notice");
		assert.equal(await countNotices({ extension }), 0, "/new keeps the loaded Side, so it stays silent");
		assert.equal(await countNotices({ extension: await loadSide() }), 1, "/reload loads Side again");
	});

	test("the notice stays below the resumed messages when a later extension is slow to start", async () => {
		const { transcript } = await createEditorHarness(undefined, [], [], [], {
			extension: await loadSide(),
			laterExtensionStartMilliseconds: 50,
			missingEditorMembers: ["cancelAutocomplete"],
		});
		assert.equal(transcript.length, 2, `Expected the messages and one notice. Got: ${transcript}`);
		assert.equal(transcript[0], RESUMED_MESSAGES);
	});

	test("a session replaced before its notice shows leaves the notice to the next session", async () => {
		const extension = await loadSide();
		assert.equal(await countNotices({ extension, replaceSessionAtOnce: true }), 0);
		assert.equal(await countNotices({ extension }), 1);
	});

	test("a complete editor shows no notice", async () => {
		const harness = await createEditorHarness(undefined, [], [], [], { extension: await loadSide(), themeFg });
		harness.type("/side -");
		await harness.waitForAutocomplete();
		assert.ok(harness.renderRaw().includes("<accent>/side</accent>"));
		assert.deepEqual(harness.transcript, [RESUMED_MESSAGES]);
	});
});
