import type { CompanionItem } from "../../vendor/types/companion/index";
import names from "./item_names.json";

// What an item is, from the extension's own copy of it and a bundled name list. Nothing here
// comes from the website.
// ponytail: names are as old as the last `bun run names`; a newer item shows its number.

type Names = Readonly<Partial<Record<string, string>>>;

const { weapons, gloves, tools, finishes, stickers, charms }: Record<keyof typeof names, Names> =
	names;

export const STICKER_DEF_INDEX = 1209;

/** A charm, or a Sticker Slab with a sticker sealed in it. */
export const CHARM_DEF_INDEX = 1355;

const QUALITY_STAR = 3;

const QUALITY_STATTRAK = 9;

const QUALITY_SOUVENIR = 12;

const RARITY_COVERT = 6;

const WEAPON_RARITIES: Names = {
	1: "Consumer Grade",
	2: "Industrial Grade",
	3: "Mil-Spec Grade",
	4: "Restricted",
	5: "Classified",
	6: "Covert",
	7: "Contraband",
};

/** Stickers, charms and gloves name the same rarity numbers differently. */
const OTHER_RARITIES: Names = {
	3: "High Grade",
	4: "Remarkable",
	5: "Exotic",
	6: "Extraordinary",
	7: "Contraband",
};

export const stickerName = (id: number) => stickers[id] ?? `no. ${id} (name unknown)`;

/** A sticker or charm: the kit it holds is the item, not something applied to it. */
export const isKitItem = ({ def_index }: CompanionItem) =>
	def_index === STICKER_DEF_INDEX || def_index === CHARM_DEF_INDEX;

const isGloves = ({ def_index }: CompanionItem) => gloves[def_index] !== undefined;

/** Painted counts too: a weapon newer than the name list still has a finish. */
const isWeapon = (item: CompanionItem) =>
	!isGloves(item) && (weapons[item.def_index] !== undefined || (item.paint_index ?? 0) > 0);

function kitName({ def_index, stickers: [sticker], keychains: [charm] }: CompanionItem) {
	if (def_index === STICKER_DEF_INDEX)
		return `Sticker | ${sticker === undefined ? "unknown" : stickerName(sticker.sticker_id)}`;

	if (charm === undefined) return "Charm | unknown";

	return charm.wrapped_sticker === undefined
		? `Charm | ${charms[charm.sticker_id] ?? `no. ${charm.sticker_id} (name unknown)`}`
		: `Sticker Slab | ${stickerName(charm.wrapped_sticker)}`;
}

/** The item's name as the game builds it, such as "★ StatTrak™ Karambit | Doppler - Phase 2". */
export function itemName(item: CompanionItem): string {
	if (isKitItem(item)) return kitName(item);

	const { def_index, paint_index = 0, quality } = item;

	// ★ StatTrak knives keep the ★ quality; their kill counter is what marks them.
	const statTrak =
		quality === QUALITY_STATTRAK ||
		item.kill_eater_score_type !== undefined ||
		item.kill_eater_value !== undefined;

	const base =
		weapons[def_index] ??
		gloves[def_index] ??
		tools[def_index] ??
		`Item type ${def_index} (name unknown)`;

	const finish =
		paint_index === 0
			? ""
			: ` | ${finishes[paint_index] ?? `finish ${paint_index} (name unknown)`}`;

	return `${quality === QUALITY_STAR ? "★ " : ""}${statTrak ? "StatTrak™ " : ""}${quality === QUALITY_SOUVENIR ? "Souvenir " : ""}${base}${finish}`;
}

/** The rarity's name; null for tools and other items the game shows without one. */
export function itemRarity(item: CompanionItem): string | null {
	const rarities = isWeapon(item)
		? WEAPON_RARITIES
		: isGloves(item) || isKitItem(item)
			? OTHER_RARITIES
			: null;

	return rarities?.[item.rarity] ?? null;
}

/** A knife, gloves or a weapon of at least Covert rarity. */
export const isTopTier = (item: CompanionItem) =>
	item.quality === QUALITY_STAR ||
	isGloves(item) ||
	(isWeapon(item) && item.rarity >= RARITY_COVERT);
