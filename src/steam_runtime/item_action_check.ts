import {
	COMPANION_TRADEUP_RECIPES,
	CompanionCommand,
	type CompanionItem,
} from "../../vendor/types/companion/index";
import { slabStickerId } from "./gc";

// Compares what the user confirmed with what Steam reports afterwards. Each encoder calls it
// once the GC's item update arrives; a mismatch emits `item.actionMismatch` and switches that
// action off. Pure, so every rule is tested without a GC.

/** Item attributes are 32-bit floats; this absorbs their rounding and nothing a user could see. */
export const FLOAT_TOLERANCE = 1e-4;

/** items_game quality `unusual` (★): what the five-covert recipes produce. */
const QUALITY_UNUSUAL = 3;

/** items_game quality `strange` (StatTrak). */
const QUALITY_STRANGE = 9;

/**
 * What the confirmation showed, in the item's own attribute terms (the encoder maps the user's
 * placement to them, the same mapping it uses for the request).
 */
export type ConfirmedAction =
	| { cmd: CompanionCommand.ITEM_RENAME; name: string }
	| { cmd: CompanionCommand.ITEM_REMOVE_NAME }
	| {
			cmd: CompanionCommand.STICKER_APPLY;
			/** Sticker kit id the sticker item carries (`sticker slot N id`). */
			stickerId: number;
			/** The slot the item reports the sticker in. */
			slot: number;
			offsetX: number;
			offsetY: number;
			/** Degrees. */
			rotation: number;
			scale?: number;
	  }
	| {
			cmd: CompanionCommand.STICKER_SCRAPE;
			stickerId: number;
			slot: number;
			/** null: removed completely. */
			targetWear: number | null;
	  }
	| {
			cmd: CompanionCommand.KEYCHAIN_APPLY;
			keychainId: number;
			offsetX: number;
			offsetY: number;
			offsetZ: number;
	  }
	| { cmd: CompanionCommand.KEYCHAIN_REMOVE }
	/** `stickerId`: the kit going into the slab, or coming out of it. */
	| { cmd: CompanionCommand.STICKER_SLAB | CompanionCommand.STICKER_UNSLAB; stickerId: number }
	| {
			cmd: CompanionCommand.CRAFT_TRADEUP;
			recipe: number;
			inputs: ReadonlyArray<CompanionItem>;
	  };

/** What Steam reports once the action is done. */
export type ObservedOutcome =
	/** The target item after the action (under its new id if it changed); null if it is gone. */
	| { item: CompanionItem | null }
	/** Trade up: input ids still in the inventory, and the items the GC created. */
	| { remainingInputIds: ReadonlyArray<string>; created: ReadonlyArray<CompanionItem> };

export type CheckResult = { match: true } | { match: false; detail: string };

const MATCH: CheckResult = { match: true };

const mismatch = (detail: string): CheckResult => ({ match: false, detail });

const close = (expected: number, actual: number | undefined) =>
	actual !== undefined && Math.abs(expected - actual) <= FLOAT_TOLERANCE;

/** Degrees compared on the circle, so 359.99995 matches -0.00005. */
const closeAngle = (expected: number, actual: number | undefined) => {
	if (actual === undefined) return false;
	const diff = ((((expected - actual) % 360) + 540) % 360) - 180;

	return Math.abs(diff) <= FLOAT_TOLERANCE;
};

/** First field that differs, as `<prefix>.<field>`, or null. */
function firstDifference(
	prefix: string,
	checks: ReadonlyArray<readonly [string, boolean]>,
): CheckResult {
	const failed = checks.find(([, ok]) => !ok);

	return failed === undefined ? MATCH : mismatch(`${prefix}.${failed[0]}`);
}

export function checkItemAction(
	confirmed: ConfirmedAction,
	observed: ObservedOutcome,
): CheckResult {
	if (confirmed.cmd === CompanionCommand.CRAFT_TRADEUP) {
		if (!("created" in observed)) return mismatch("tradeup.no_outcome");

		return checkTradeup(confirmed, observed);
	}

	if (!("item" in observed)) return mismatch("item.no_outcome");
	const { item } = observed;

	if (item === null) return mismatch("item.missing");

	switch (confirmed.cmd) {
		case CompanionCommand.ITEM_RENAME:
			return item.custom_name === confirmed.name ? MATCH : mismatch("item.custom_name");
		case CompanionCommand.ITEM_REMOVE_NAME:
			return item.custom_name === undefined ? MATCH : mismatch("item.custom_name");
		case CompanionCommand.STICKER_APPLY: {
			const sticker = item.stickers.find((entry) => entry.slot === confirmed.slot);

			if (sticker === undefined) return mismatch("sticker.missing");

			return firstDifference("sticker", [
				["sticker_id", sticker.sticker_id === confirmed.stickerId],
				["offset_x", close(confirmed.offsetX, sticker.offset_x ?? 0)],
				["offset_y", close(confirmed.offsetY, sticker.offset_y ?? 0)],
				["rotation", closeAngle(confirmed.rotation, sticker.rotation ?? 0)],
				// An unscaled sticker may carry no scale attribute.
				["scale", close(confirmed.scale ?? 1, sticker.scale ?? 1)],
				// A fresh sticker is unscraped.
				["wear", close(0, sticker.wear ?? 0)],
			]);
		}

		case CompanionCommand.STICKER_SCRAPE: {
			const sticker = item.stickers.find((entry) => entry.slot === confirmed.slot);

			if (confirmed.targetWear === null) {
				return sticker === undefined ? MATCH : mismatch("sticker.not_removed");
			}

			if (sticker === undefined) return mismatch("sticker.missing");

			return firstDifference("sticker", [
				["sticker_id", sticker.sticker_id === confirmed.stickerId],
				["wear", close(confirmed.targetWear, sticker.wear ?? 0)],
			]);
		}

		case CompanionCommand.KEYCHAIN_APPLY: {
			const [keychain, ...extra] = item.keychains;

			if (keychain === undefined) return mismatch("keychain.missing");

			if (extra.length > 0) return mismatch("keychain.count");

			// The pattern (seed) is the GC's choice, not the user's.
			return firstDifference("keychain", [
				["sticker_id", keychain.sticker_id === confirmed.keychainId],
				["offset_x", close(confirmed.offsetX, keychain.offset_x ?? 0)],
				["offset_y", close(confirmed.offsetY, keychain.offset_y ?? 0)],
				["offset_z", close(confirmed.offsetZ, keychain.offset_z ?? 0)],
			]);
		}

		case CompanionCommand.KEYCHAIN_REMOVE:
			return item.keychains.length === 0 ? MATCH : mismatch("keychain.not_removed");
		// The result is the slab charm, carrying the kit in attribute 321.
		case CompanionCommand.STICKER_SLAB:
			return slabStickerId(item) === confirmed.stickerId
				? MATCH
				: mismatch("slab.sticker_id");
		// The result is a plain sticker item of the same kit.
		case CompanionCommand.STICKER_UNSLAB:
			return item.keychains.length === 0 &&
				item.stickers.length === 1 &&
				item.stickers[0]?.sticker_id === confirmed.stickerId
				? MATCH
				: mismatch("unslab.sticker_id");
	}
}

/**
 * Inputs gone, exactly one new item, with the rarity and quality the recipe gives. Which skin
 * comes out is random by design, so nothing finer is checked.
 */
function checkTradeup(
	confirmed: Extract<ConfirmedAction, { cmd: CompanionCommand.CRAFT_TRADEUP }>,
	observed: Extract<ObservedOutcome, { created: unknown }>,
): CheckResult {
	if (observed.remainingInputIds.length > 0) return mismatch("tradeup.inputs_remain");
	const [output, ...extra] = observed.created;

	if (output === undefined || extra.length > 0) return mismatch("tradeup.output_count");
	const recipe = confirmed.recipe;
	const statTrak = recipe >= 10;
	const toKnife = recipe === 5 || recipe === 15;

	const known = Object.values(COMPANION_TRADEUP_RECIPES).some((ids) =>
		ids.some((id: number) => id === recipe),
	);

	if (!known) return mismatch("tradeup.recipe");

	if (toKnife) {
		if (output.quality !== QUALITY_UNUSUAL) return mismatch("tradeup.output_quality");

		return (output.kill_eater_score_type !== undefined) === statTrak
			? MATCH
			: mismatch("tradeup.output_stattrak");
	}

	const rarity = confirmed.inputs[0]?.rarity;

	if (rarity === undefined || confirmed.inputs.some((input) => input.rarity !== rarity)) {
		return mismatch("tradeup.inputs_rarity");
	}

	if (output.rarity !== rarity + 1) return mismatch("tradeup.output_rarity");

	return (output.quality === QUALITY_STRANGE) === statTrak
		? MATCH
		: mismatch("tradeup.output_stattrak");
}
