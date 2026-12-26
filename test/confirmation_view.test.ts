import { expect, test } from "bun:test";
import {
	CompanionCommand,
	type CompanionItem,
	CompanionRequest,
} from "../vendor/types/companion/index";
import { Schema } from "effect";
import { buildConfirmationView, IMAGE_HOSTS } from "../src/background/confirmation_view";
import names from "../src/background/item_names.json";

const decode = Schema.decodeUnknownSync(CompanionRequest);

const request = (cmd: CompanionCommand, args: unknown, labels?: unknown) =>
	decode({ v: 1, id: "r", cmd, args, ...(labels === undefined ? {} : { labels }) });

const item = (id: string, fields: Partial<CompanionItem> = {}): CompanionItem => ({
	id,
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

const OPTIONS = { keychainRemoveCharges: null, accounts: {}, imageHosts: IMAGE_HOSTS };

const IMAGE = "https://community.akamai.steamstatic.com/economy/image/abc/360fx360f";

test("trade up lists every input as used up, with labels and allowed images only", () => {
	const ids = ["1", "2", "3", "4", "5"];

	const view = buildConfirmationView(
		request(
			CompanionCommand.CRAFT_TRADEUP,
			{ recipe: 5, itemIds: ids },
			{
				"1": { name: "AWP | Asiimov", image: IMAGE },
				"2": { name: "M4A4 | Howl", image: "https://evil.test/pixel.png" },
				"3": { name: "x", image: "http://community.akamai.steamstatic.com/a.png" },
			},
		),
		ids.map((id) => item(id, { paint_wear: 0.25, paint_seed: 12 })),
		OPTIONS,
	);

	expect(view.blocked).toBeNull();
	expect(view.items.map((entry) => [entry.id, entry.fate, entry.website])).toEqual([
		["1", "consumed", { name: "AWP | Asiimov", image: IMAGE }],
		["2", "consumed", { name: "M4A4 | Howl", image: null }],
		["3", "consumed", { name: "x", image: null }],
		["4", "consumed", null],
		["5", "consumed", null],
	]);
	expect(view.items[0]?.detail).toBe("Mil-Spec Grade · Float 0.250000 · Pattern 12");
	expect(view.consequences).toEqual([
		"All 5 items above are used up.",
		"You get one random knife or pair of gloves from their collections.",
		"This cannot be undone.",
	]);
});

test.each([
	["just under a wear edge", 0.06999999284744263, "0.069999"],
	["a decimal whose float32 is lower", 0.08, "0.079999"],
	["fewer digits than shown", 0.5, "0.500000"],
	["exponent notation", 3.1e-7, "0.000000"],
])("an item's float is cut, never rounded: %s", (_, wear, text) => {
	const view = buildConfirmationView(
		request(CompanionCommand.ITEM_RENAME, { nameTagId: "9", itemId: "4", name: "Pew" }),
		[item("9"), item("4", { paint_wear: wear })],
		OPTIONS,
	);

	expect(view.items[1]?.detail).toBe(`Mil-Spec Grade · Float ${text}`);
});

test("the item's identity comes from the extension's copy, whatever the website calls it", () => {
	const same = { paint_wear: 0.25, paint_seed: 5 };

	const view = (target: CompanionItem) =>
		buildConfirmationView(
			request(
				CompanionCommand.ITEM_REMOVE_NAME,
				{ itemId: "7" },
				{ "7": { name: "P250 | Sand Dune (Factory New)" } },
			),
			[target],
			OPTIONS,
		);

	const pistol = view(item("7", { ...same, def_index: 36, paint_index: 99, rarity: 1 }));

	const knife = view(
		item("7", {
			...same,
			def_index: 507,
			paint_index: 419,
			rarity: 6,
			quality: 3,
			kill_eater_score_type: 0,
		}),
	);

	expect(knife).not.toEqual(pistol);
	expect(pistol.items[0]).toMatchObject({
		name: "P250 | Sand Dune",
		detail: "Consumer Grade · Float 0.250000 · Pattern 5",
	});
	expect(pistol.caution).toBeNull();
	expect(knife.items[0]).toMatchObject({
		name: "★ StatTrak™ Karambit | Doppler - Phase 2",
		detail: "Covert · Float 0.250000 · Pattern 5",
		website: { name: "P250 | Sand Dune (Factory New)" },
	});
	expect(knife.caution).toContain("knife, gloves or an item of Covert rarity");
});

test("text others wrote cannot reorder or break the lines around it", () => {
	const view = buildConfirmationView(
		request(
			CompanionCommand.ITEM_REMOVE_NAME,
			{ itemId: "4" },
			{ "4": { name: "AWP\u202e\nSafe" } },
		),
		[item("4", { custom_name: "Pew\u2066" })],
		OPTIONS,
	);

	expect(view.items[0]).toMatchObject({
		detail: 'Mil-Spec Grade · Name tag "Pew "',
		website: { name: "AWP  Safe" },
	});
});

test("a bundled name cannot reorder or break the lines around it either", () => {
	const finishes: Record<string, string> = names.finishes;
	const { 282: redline } = finishes;
	finishes[282] = "Red\u202eline\n";

	try {
		const view = buildConfirmationView(
			request(CompanionCommand.ITEM_REMOVE_NAME, { itemId: "4" }),
			[item("4", { paint_index: 282 })],
			OPTIONS,
		);

		expect(view.items[0]?.name).toBe("AK-47 | Red line ");
	} finally {
		finishes[282] = redline ?? "";
	}
});

test("every kind of item an action touches is named, and an unknown one shows its number", () => {
	const describe = (fields: Partial<CompanionItem>) => {
		const view = buildConfirmationView(
			request(CompanionCommand.ITEM_REMOVE_NAME, { itemId: "7" }),
			[item("7", fields)],
			OPTIONS,
		);

		return [view.items[0]?.name, view.items[0]?.detail, view.caution !== null];
	};

	const sticker = { stickers: [{ slot: 0, sticker_id: 75 }] };

	for (const [fields, name, detail, caution] of [
		[
			{ def_index: 9, paint_index: 344, quality: 12, rarity: 6 },
			"Souvenir AWP | Dragon Lore",
			"Covert",
			true,
		],
		[
			{ def_index: 7, paint_index: 474, quality: 9, rarity: 6 },
			"StatTrak™ AK-47 | Aquamarine Revenge",
			"Covert",
			true,
		],
		[
			{ def_index: 5032, paint_index: 10053, quality: 3, rarity: 6 },
			"★ Hand Wraps | Cobalt Skulls",
			"Extraordinary",
			true,
		],
		[{ def_index: 507, quality: 3, rarity: 6 }, "★ Karambit", "Covert", true],
		[
			{ def_index: 1209, rarity: 3, ...sticker },
			"Sticker | Titan | Katowice 2014",
			"High Grade",
			false,
		],
		[
			{ def_index: 1355, rarity: 3, keychains: [{ slot: 0, sticker_id: 1 }] },
			"Charm | Lil' Ava",
			"High Grade",
			false,
		],
		[
			{
				def_index: 1355,
				rarity: 3,
				keychains: [{ slot: 0, sticker_id: 37, wrapped_sticker: 75 }],
			},
			"Sticker Slab | Titan | Katowice 2014",
			"High Grade",
			false,
		],
		[{ def_index: 1200, rarity: 1 }, "Name Tag", "", false],
		// Newer than the name list, yet still a painted item of Covert rarity.
		[
			{ def_index: 99_999, paint_index: 99_998, rarity: 6 },
			"Item type 99999 (name unknown) | finish 99998 (name unknown)",
			"Covert",
			true,
		],
	] as const) {
		expect(describe(fields)).toEqual([name, detail, caution]);
	}
});

test("trade up states what its recipe gives", () => {
	const outcome = (recipe: number, count: number) => {
		const ids = Array.from({ length: count }, (_, index) => String(index + 1));

		return buildConfirmationView(
			request(CompanionCommand.CRAFT_TRADEUP, { recipe, itemIds: ids }),
			ids.map((id) => item(id)),
			OPTIONS,
		).consequences[1];
	};

	expect(outcome(5, 5)).toBe(
		"You get one random knife or pair of gloves from their collections.",
	);
	// No gloves carry StatTrak.
	expect(outcome(15, 5)).toBe("You get one random StatTrak knife from their collections.");

	for (const recipe of [0, 1, 2, 3, 4]) {
		expect(outcome(recipe, 10)).toBe(
			"You get one random item of the next rarity from their collections.",
		);
		expect(outcome(recipe + 10, 10)).toBe(
			"You get one random StatTrak item of the next rarity from their collections.",
		);
	}
});

test("a name tag is used up and the item changed; the new name is spelled out", () => {
	const view = buildConfirmationView(
		request(CompanionCommand.ITEM_RENAME, { nameTagId: "9", itemId: "4", name: "Pew" }),
		[item("9"), item("4", { custom_name: "Old" })],
		OPTIONS,
	);

	expect(view.items.map((entry) => [entry.id, entry.fate])).toEqual([
		["9", "consumed"],
		["4", "changed"],
	]);
	expect(view.items[1]?.detail).toBe('Mil-Spec Grade · Name tag "Old"');
	expect(view.newName).toBe("Pew");
	expect(view.consequences.join(" ")).not.toContain("Pew");
	expect(view.consequences).toContain("This cannot be undone.");
});

test("sticker apply states the placement; changing only the anchor changes the view", () => {
	const view = (anchor: number) =>
		buildConfirmationView(
			request(CompanionCommand.STICKER_APPLY, {
				stickerItemId: "5",
				itemId: "4",
				slot: 1,
				anchor,
				offsetX: 0.1,
				offsetY: -0.02,
				rotation: 15,
			}),
			[item("5"), item("4")],
			OPTIONS,
		);

	expect(view(0)).not.toEqual(view(3));
	expect(view(3).items.map((entry) => entry.fate)).toEqual(["consumed", "changed"]);
	expect(view(3).consequences.slice(1, 3)).toEqual([
		"Position 4 on the item, moved 0.1000, -0.0200 from it, rotated 15.0°.",
		"It becomes sticker number 2 on the item.",
	]);
});

test("scraping names the sticker on that anchor and its wear, never one from another slot", () => {
	const view = (args: Record<string, unknown>, stickers: CompanionItem["stickers"]) =>
		buildConfirmationView(
			request(CompanionCommand.STICKER_SCRAPE, { itemId: "4", ...args }),
			[item("4", { stickers })],
			OPTIONS,
		);

	// Anchor and storage slot are crossed, so mixing them up names the wrong sticker.
	const stickers = [
		{ slot: 1, storage_slot: 0, sticker_id: 1 },
		{ slot: 0, storage_slot: 1, sticker_id: 75, wear: 0.12 },
	];

	const remove = view({ slot: 0, removeCompletely: true }, stickers);

	expect(remove.blocked).toBeNull();
	expect(remove.consequences.slice(0, 2)).toEqual([
		'The sticker "Titan | Katowice 2014" at position 1 on the item is scraped off and destroyed.',
		"Its wear is 12% now.",
	]);
	expect(view({ slot: 1, removeCompletely: true }, stickers).consequences[0]).toContain(
		'"Shooter" at position 2',
	);
	expect(view({ slot: 0, targetWear: 0.35 }, stickers).consequences[0]).toBe(
		'The sticker "Titan | Katowice 2014" at position 1 on the item is scraped from 12% to 35% wear.',
	);
	expect(
		view({ slot: 0, removeCompletely: true }, [{ slot: 0, sticker_id: 999_999 }])
			.consequences[0],
	).toContain('"no. 999999 (name unknown)"');

	for (const unclear of [[], [stickers[1]!, { slot: 0, storage_slot: 2, sticker_id: 1 }]]) {
		expect(view({ slot: 0, removeCompletely: true }, unclear).blocked).toContain(
			"empty or shared",
		);
	}
});

test("charm attach states the placement; each coordinate changes the view", () => {
	const view = (offsets: { offsetX?: number; offsetY?: number; offsetZ?: number }) =>
		buildConfirmationView(
			request(CompanionCommand.KEYCHAIN_APPLY, {
				keychainItemId: "7",
				itemId: "4",
				slot: 0,
				offsetX: -9.8021,
				offsetY: 0.5,
				offsetZ: 1.80742,
				...offsets,
			}),
			[item("7"), item("4")],
			OPTIONS,
		);

	const base = view({});

	expect(base.consequences[1]).toBe("Position -9.8021, 0.5000, 1.8074.");
	expect(view({ offsetX: -9.8 })).not.toEqual(base);
	expect(view({ offsetY: 0.6 })).not.toEqual(base);
	expect(view({ offsetZ: 1.9 })).not.toEqual(base);
});

test("charm detachment shows the charges left and is blocked at zero", () => {
	const detach = request(CompanionCommand.KEYCHAIN_REMOVE, { itemId: "4", slot: 0 });
	const items = [item("4", { keychains: [{ slot: 0, sticker_id: 36 }] })];

	const view = buildConfirmationView(detach, items, { ...OPTIONS, keychainRemoveCharges: 2 });
	expect(view.consequences[0]).toBe("One Charm Detachment is spent (you have 2).");
	expect(view.items[0]?.detail).toBe("Mil-Spec Grade · Charm attached");
	expect(view.blocked).toBeNull();

	expect(
		buildConfirmationView(detach, items, { ...OPTIONS, keychainRemoveCharges: 0 }).blocked,
	).toBe("You have no Charm Detachments left. Nothing was changed.");

	const withPack = buildConfirmationView(
		request(CompanionCommand.KEYCHAIN_REMOVE, { itemId: "4", slot: 0, packItemId: "9" }),
		[...items, item("9", { def_index: 4950 })],
		{ ...OPTIONS, keychainRemoveCharges: 0 },
	);

	expect(withPack.blocked).toBeNull();
	expect(withPack.items.map((entry) => entry.fate)).toEqual(["changed", "consumed"]);
	expect(withPack.consequences[0]).toContain("Charm Detachment Pack");
});

test("slabbing uses up the sticker and the slab; unslabbing uses up the slab charm", () => {
	const slab = buildConfirmationView(
		request(CompanionCommand.STICKER_SLAB, { stickerItemId: "5", slabItemId: "6" }),
		[item("5"), item("6")],
		OPTIONS,
	);

	expect(slab.items.map((entry) => entry.fate)).toEqual(["consumed", "consumed"]);

	const unslab = buildConfirmationView(
		request(CompanionCommand.STICKER_UNSLAB, { slabItemId: "6" }),
		[item("6")],
		OPTIONS,
	);

	expect(unslab.items.map((entry) => entry.fate)).toEqual(["consumed"]);
	expect(unslab.consequences).toContain("The slab is used up and does not return.");
});

test("an item missing from the extension's inventory blocks approval", () => {
	const view = buildConfirmationView(
		request(CompanionCommand.KEYCHAIN_APPLY, {
			keychainItemId: "7",
			itemId: "4",
			slot: 0,
			offsetX: 0,
			offsetY: 0,
			offsetZ: 0,
		}),
		[null, item("4")],
		OPTIONS,
	);

	expect(view.items[0]).toMatchObject({ found: false, detail: "Not found in your inventory" });
	expect(view.blocked).toBe("An item is not in your inventory any more. Nothing was changed.");
});
