import { describe, expect, test } from "bun:test";
import { CompanionCommand, type CompanionItem } from "../vendor/types/companion/index";
import {
	type CheckResult,
	checkItemAction,
	type ConfirmedAction,
	FLOAT_TOLERANCE,
} from "../src/steam_runtime/item_action_check";

const item = (fields: Partial<CompanionItem> = {}): CompanionItem => ({
	id: "100",
	def_index: 7,
	rarity: 3,
	quality: 4,
	origin: 8,
	position: 1,
	flags: 0,
	stickers: [],
	keychains: [],
	...fields,
});

const f32 = (value: number) => Math.fround(value);

const MATCH: CheckResult = { match: true };

const off = (detail: string): CheckResult => ({ match: false, detail });

describe("name tags", () => {
	const rename: ConfirmedAction = { cmd: CompanionCommand.ITEM_RENAME, name: "Pew Pew" };

	test("the name must be exactly what was confirmed", () => {
		expect(checkItemAction(rename, { item: item({ custom_name: "Pew Pew" }) })).toEqual(MATCH);
		expect(checkItemAction(rename, { item: item({ custom_name: "Pew pew" }) })).toEqual(
			off("item.custom_name"),
		);
		expect(checkItemAction(rename, { item: item() })).toEqual(off("item.custom_name"));
		expect(checkItemAction(rename, { item: null })).toEqual(off("item.missing"));
	});

	test("removal leaves no name", () => {
		const remove: ConfirmedAction = { cmd: CompanionCommand.ITEM_REMOVE_NAME };
		expect(checkItemAction(remove, { item: item() })).toEqual(MATCH);
		expect(checkItemAction(remove, { item: item({ custom_name: "x" }) })).toEqual(
			off("item.custom_name"),
		);
	});
});

describe("sticker apply", () => {
	const confirmed: ConfirmedAction = {
		cmd: CompanionCommand.STICKER_APPLY,
		stickerId: 5,
		slot: 2,
		offsetX: 0.1234,
		offsetY: -0.05,
		rotation: 30,
	};

	const sticker = {
		slot: 2,
		sticker_id: 5,
		offset_x: f32(0.1234),
		offset_y: f32(-0.05),
		rotation: f32(30),
	};

	test("float32 rounding of the confirmed placement matches", () => {
		expect(checkItemAction(confirmed, { item: item({ stickers: [sticker] }) })).toEqual(MATCH);
		expect(
			checkItemAction(confirmed, {
				item: item({ stickers: [{ ...sticker, rotation: f32(390), scale: 1, wear: 0 }] }),
			}),
		).toEqual(MATCH);
		expect(
			checkItemAction(
				{ ...confirmed, rotation: 0 },
				{ item: item({ stickers: [{ ...sticker, rotation: 359.99996 }] }) },
			),
		).toEqual(MATCH);
	});

	test("each placement field is checked, just past the tolerance", () => {
		const past = FLOAT_TOLERANCE * 2;

		for (const [change, detail] of [
			[{ sticker_id: 6 }, "sticker.sticker_id"],
			[{ offset_x: 0.1234 + past }, "sticker.offset_x"],
			[{ offset_y: -0.05 - past }, "sticker.offset_y"],
			[{ rotation: 30 + past }, "sticker.rotation"],
			[{ rotation: -30 }, "sticker.rotation"],
			[{ scale: 1.2 }, "sticker.scale"],
			[{ wear: 0.1 }, "sticker.wear"],
		] as const) {
			expect(
				checkItemAction(confirmed, {
					item: item({ stickers: [{ ...sticker, ...change }] }),
				}),
			).toEqual(off(detail));
		}
	});

	test("a sticker in another slot, or a scaled one, is checked against the confirmation", () => {
		expect(
			checkItemAction(confirmed, { item: item({ stickers: [{ ...sticker, slot: 1 }] }) }),
		).toEqual(off("sticker.missing"));
		expect(
			checkItemAction(
				{ ...confirmed, scale: 1.25 },
				{ item: item({ stickers: [{ ...sticker, scale: f32(1.25) }] }) },
			),
		).toEqual(MATCH);
		expect(
			checkItemAction({ ...confirmed, scale: 1.25 }, { item: item({ stickers: [sticker] }) }),
		).toEqual(off("sticker.scale"));
	});

	test("the item reported for another action is not an outcome", () => {
		expect(checkItemAction(confirmed, { remainingInputIds: [], created: [] })).toEqual(
			off("item.no_outcome"),
		);
	});
});

describe("sticker scrape", () => {
	const scrape: ConfirmedAction = {
		cmd: CompanionCommand.STICKER_SCRAPE,
		stickerId: 5,
		slot: 0,
		targetWear: 0.4,
	};

	test("wear lands on the target", () => {
		const worn = (wear: number) => item({ stickers: [{ slot: 0, sticker_id: 5, wear }] });
		expect(checkItemAction(scrape, { item: worn(f32(0.4)) })).toEqual(MATCH);
		expect(checkItemAction(scrape, { item: worn(0.5) })).toEqual(off("sticker.wear"));
		expect(checkItemAction(scrape, { item: item() })).toEqual(off("sticker.missing"));
	});

	test("full removal leaves the slot empty", () => {
		const remove: ConfirmedAction = { ...scrape, targetWear: null };
		expect(checkItemAction(remove, { item: item() })).toEqual(MATCH);
		expect(
			checkItemAction(remove, {
				item: item({ stickers: [{ slot: 0, sticker_id: 5, wear: 1 }] }),
			}),
		).toEqual(off("sticker.not_removed"));
	});
});

describe("charms", () => {
	const attach: ConfirmedAction = {
		cmd: CompanionCommand.KEYCHAIN_APPLY,
		keychainId: 36,
		offsetX: 2.5,
		offsetY: -1,
		offsetZ: 0.25,
	};

	const charm = {
		slot: 0,
		sticker_id: 36,
		pattern: 1234,
		offset_x: 2.5,
		offset_y: -1,
		offset_z: 0.25,
	};

	test("the charm and its mount point match; the seed is the GC's", () => {
		expect(checkItemAction(attach, { item: item({ keychains: [charm] }) })).toEqual(MATCH);
		expect(
			checkItemAction(attach, { item: item({ keychains: [{ ...charm, offset_z: 0.3 }] }) }),
		).toEqual(off("keychain.offset_z"));
		expect(
			checkItemAction(attach, { item: item({ keychains: [{ ...charm, sticker_id: 37 }] }) }),
		).toEqual(off("keychain.sticker_id"));
		expect(checkItemAction(attach, { item: item() })).toEqual(off("keychain.missing"));
	});

	test("detaching leaves none", () => {
		const detach: ConfirmedAction = { cmd: CompanionCommand.KEYCHAIN_REMOVE };
		expect(checkItemAction(detach, { item: item() })).toEqual(MATCH);
		expect(checkItemAction(detach, { item: item({ keychains: [charm] }) })).toEqual(
			off("keychain.not_removed"),
		);
	});
});

describe("trade up", () => {
	const inputs = (count: number, fields: Partial<CompanionItem> = {}) =>
		Array.from({ length: count }, (_, index) => item({ id: String(index + 1), ...fields }));

	const tenToNext: ConfirmedAction = {
		cmd: CompanionCommand.CRAFT_TRADEUP,
		recipe: 2,
		inputs: inputs(10),
	};

	test("inputs consumed and one item of the next rarity created", () => {
		expect(
			checkItemAction(tenToNext, { remainingInputIds: [], created: [item({ rarity: 4 })] }),
		).toEqual(MATCH);
		expect(
			checkItemAction(tenToNext, {
				remainingInputIds: ["3"],
				created: [item({ rarity: 4 })],
			}),
		).toEqual(off("tradeup.inputs_remain"));
		expect(checkItemAction(tenToNext, { remainingInputIds: [], created: [] })).toEqual(
			off("tradeup.output_count"),
		);
		expect(
			checkItemAction(tenToNext, {
				remainingInputIds: [],
				created: [item({ rarity: 4 }), item({ rarity: 4 })],
			}),
		).toEqual(off("tradeup.output_count"));
		expect(
			checkItemAction(tenToNext, { remainingInputIds: [], created: [item({ rarity: 3 })] }),
		).toEqual(off("tradeup.output_rarity"));
		expect(checkItemAction(tenToNext, { item: null })).toEqual(off("tradeup.no_outcome"));
	});

	test("StatTrak recipes give StatTrak; mixed input rarities never match", () => {
		const statTrak: ConfirmedAction = {
			cmd: CompanionCommand.CRAFT_TRADEUP,
			recipe: 12,
			inputs: inputs(10, { quality: 9 }),
		};

		expect(
			checkItemAction(statTrak, {
				remainingInputIds: [],
				created: [item({ rarity: 4, quality: 9 })],
			}),
		).toEqual(MATCH);
		expect(
			checkItemAction(statTrak, { remainingInputIds: [], created: [item({ rarity: 4 })] }),
		).toEqual(off("tradeup.output_stattrak"));
		expect(
			checkItemAction(
				{ ...tenToNext, inputs: [...inputs(9), item({ rarity: 4 })] },
				{ remainingInputIds: [], created: [item({ rarity: 4 })] },
			),
		).toEqual(off("tradeup.inputs_rarity"));
	});

	test("five coverts give a ★ item, StatTrak for recipe 15", () => {
		const covert = (recipe: number): ConfirmedAction => ({
			cmd: CompanionCommand.CRAFT_TRADEUP,
			recipe,
			inputs: inputs(5, { rarity: 6 }),
		});

		const knife = item({ rarity: 6, quality: 3 });

		const stKnife = item({
			rarity: 6,
			quality: 3,
			kill_eater_score_type: 0,
			kill_eater_value: 0,
		});

		expect(checkItemAction(covert(5), { remainingInputIds: [], created: [knife] })).toEqual(
			MATCH,
		);
		expect(checkItemAction(covert(15), { remainingInputIds: [], created: [stKnife] })).toEqual(
			MATCH,
		);
		expect(checkItemAction(covert(5), { remainingInputIds: [], created: [stKnife] })).toEqual(
			off("tradeup.output_stattrak"),
		);
		expect(
			checkItemAction(covert(5), { remainingInputIds: [], created: [item({ rarity: 7 })] }),
		).toEqual(off("tradeup.output_quality"));
		expect(checkItemAction(covert(7), { remainingInputIds: [], created: [knife] })).toEqual(
			off("tradeup.recipe"),
		);
	});
});
