/**
 * The Pi editor members that coloring and autocomplete call. Most are private, so a Pi update can remove them.
 * Each entry lists alternatives, newest first: Pi 1.11 replaced layoutText() with layoutRows().
 */
const REQUIRED_EDITOR_MEMBERS = [
	["layoutRows", "layoutText"],
	["getLines"],
	["getCursor"],
	["isShowingAutocomplete"],
	["cancelAutocomplete"],
	["tryTriggerAutocomplete"],
	["forceFileAutocomplete"],
] as const;

/**
 * Name the members this editor lacks. Check before patching anything, so a missing one never fails while typing.
 *
 * @example findMissingEditorMembers({ getLines() {} })[0] // "layoutRows"
 */
export function findMissingEditorMembers(editor: object): string[] {
	return REQUIRED_EDITOR_MEMBERS.filter((alternatives) =>
		alternatives.every((member) => typeof Reflect.get(editor, member) !== "function"),
	).map(([member]) => member);
}

/** @example describeMissingEditorMembers(["getLines"]) // "Side's colors and autocomplete don't work with this Pi version (missing: getLines). /side still works." */
export function describeMissingEditorMembers(members: readonly string[]): string {
	return `Side's colors and autocomplete don't work with this Pi version (missing: ${members.join(", ")}). /side still works.`;
}
