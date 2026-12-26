import {
	COMPANION_CONTROL_CHARACTERS,
	CompanionCommand,
	type CompanionItem,
	type CompanionItemLabel,
	type CompanionRequest,
} from "../../vendor/types/companion/index";
import type { StoredAccount } from "../protocol";
import { isKitItem, isTopTier, itemName, itemRarity, stickerName } from "./item_identity";
import { affectedItemIds } from "./mutation_gate";

/** What happens to one item the action touches: used up, or kept but permanently changed. */
export type ItemFate = "consumed" | "changed";

export type ConfirmationItem = {
	id: string;
	/** What the item is, from the extension's own copy; never the site's words. */
	name: string;
	/** The extension's own facts about the item (rarity, float, pattern, name tag, stickers). */
	detail: string;
	/** The site's label, shown as the site's; its image only from an allowed host. */
	website: { name: string; image: string | null } | null;
	fate: ItemFate;
	/** False when the item is not in the extension's copy of the inventory. */
	found: boolean;
};

export type ConfirmationView = {
	command: CompanionRequest["cmd"];
	items: ReadonlyArray<ConfirmationItem>;
	/** Set when a knife, gloves or a Covert item is involved. */
	caution: string | null;
	/** The name a rename gives the item, shown on its own line, apart from the extension's words. */
	newName: string | null;
	/** What is consumed, destroyed or changed, in the user's words. */
	consequences: ReadonlyArray<string>;
	/** Set when the action cannot be approved; the page shows it instead of Approve. */
	blocked: string | null;
};

/** Hosts the site's item images come from; any other image URL is dropped. */
export const IMAGE_HOSTS: ReadonlyArray<string> = [
	"community.akamai.steamstatic.com",
	"community.cloudflare.steamstatic.com",
];

/** Text someone else wrote, unable to reorder or break the lines around it. */
const plain = (text: string) =>
	text.replace(new RegExp(COMPANION_CONTROL_CHARACTERS.source, "gu"), " ");

function allowedImage(url: string | undefined, hosts: ReadonlyArray<string>) {
	if (url === undefined || !URL.canParse(url)) return null;
	const parsed = new URL(url);

	return parsed.protocol === "https:" && hosts.includes(parsed.hostname) ? parsed.href : null;
}

/** Six decimals of a float32 wear, cut, never rounded: 0.06999999 must not read as 0.070000. */
const wearText = (wear: number) => Math.fround(wear).toFixed(20).slice(0, -14);

function itemDetail(item: CompanionItem) {
	return [
		itemRarity(item),
		item.custom_name === undefined ? null : `Name tag "${plain(item.custom_name)}"`,
		item.paint_wear === undefined ? null : `Float ${wearText(item.paint_wear)}`,
		item.paint_seed === undefined ? null : `Pattern ${item.paint_seed}`,
		item.stickers.length === 0 || isKitItem(item) ? null : `${item.stickers.length} sticker(s)`,
		item.keychains.length === 0 || isKitItem(item) ? null : "Charm attached",
	]
		.filter((part) => part !== null)
		.join(" · ");
}

const percent = (fraction: number) => `${Math.round(fraction * 1000) / 10}%`;

type ConfirmationOptions = {
	keychainRemoveCharges: number | null;
	/** The added accounts by SteamID. */
	accounts: Readonly<Partial<Record<string, StoredAccount>>>;
	imageHosts: ReadonlyArray<string>;
};

const IRREVERSIBLE = "This cannot be undone.";

/** What a trade up gives, by items_game recipe id; `checkTradeup` holds the result to the same. */
function tradeupOutcome(recipe: number) {
	if (recipe === 5) return "You get one random knife or pair of gloves from their collections.";

	if (recipe === 15) return "You get one random StatTrak knife from their collections.";

	return `You get one random ${recipe >= 10 ? "StatTrak " : ""}item of the next rarity from their collections.`;
}

/** The one sticker on anchor `slot`; none when the runtime would refuse to scrape there. */
function stickerOn(item: CompanionItem | null | undefined, slot: number) {
	const [sticker, ...others] = item?.stickers.filter((entry) => entry.slot === slot) ?? [];

	return others.length === 0 ? sticker : undefined;
}

/**
 * Fate per affected item and what the action does, per command. "Position" is always the anchor
 * on the item; the storage slot is only ever "sticker number", so the two cannot be mixed up.
 */
function describe(
	request: CompanionRequest,
	items: ReadonlyArray<CompanionItem | null>,
	{ keychainRemoveCharges, accounts }: ConfirmationOptions,
): { fates: ReadonlyArray<ItemFate>; consequences: ReadonlyArray<string> } {
	const CONSUMED = "consumed";
	const CHANGED = "changed";

	switch (request.cmd) {
		case CompanionCommand.ITEM_RENAME:
			return {
				fates: [CONSUMED, CHANGED],
				consequences: [
					"The name tag is used up.",
					"The item gets the new name shown above.",
					"Removing the name later does not give the name tag back.",
					IRREVERSIBLE,
				],
			};
		case CompanionCommand.ITEM_REMOVE_NAME:
			return {
				fates: [CHANGED],
				consequences: [
					"The item's name is removed for good.",
					"The name tag used for it is not returned.",
					IRREVERSIBLE,
				],
			};
		case CompanionCommand.STICKER_APPLY: {
			const { slot, anchor, offsetX, offsetY, rotation, scale } = request.args;

			return {
				fates: [CONSUMED, CHANGED],
				consequences: [
					"The sticker is used up and stuck to the item.",
					`Position ${anchor + 1} on the item, moved ${offsetX.toFixed(4)}, ${offsetY.toFixed(4)} from it, rotated ${rotation.toFixed(1)}°${scale === undefined ? "" : `, size ${scale.toFixed(2)}×`}.`,
					`It becomes sticker number ${slot + 1} on the item.`,
					"It can only come off by scraping, which destroys it.",
					IRREVERSIBLE,
				],
			};
		}

		case CompanionCommand.STICKER_SCRAPE: {
			const { slot } = request.args;
			const sticker = stickerOn(items[0], slot);
			const position = `at position ${slot + 1} on the item`;

			// Blocked below: there is no single sticker to name.
			if (sticker === undefined)
				return { fates: [CHANGED], consequences: [`There is no sticker ${position}.`] };

			const name = plain(stickerName(sticker.sticker_id));
			const wear = percent(sticker.wear ?? 0);

			return {
				fates: [CHANGED],
				consequences:
					"removeCompletely" in request.args
						? [
								`The sticker "${name}" ${position} is scraped off and destroyed.`,
								`Its wear is ${wear} now.`,
								"It does not return to your inventory.",
								IRREVERSIBLE,
							]
						: [
								`The sticker "${name}" ${position} is scraped from ${wear} to ${percent(request.args.targetWear)} wear.`,
								"Wear only goes up; the sticker never looks newer again.",
								IRREVERSIBLE,
							],
			};
		}

		case CompanionCommand.STICKER_SLAB:
			return {
				fates: [CONSUMED, CONSUMED],
				consequences: [
					"The sticker is sealed into the Sticker Slab; together they become one charm.",
					"Taking the sticker out again uses up the slab.",
					IRREVERSIBLE,
				],
			};
		case CompanionCommand.STICKER_UNSLAB:
			return {
				fates: [CONSUMED],
				consequences: [
					"The sticker comes out and returns to your inventory as a sticker.",
					"The slab is used up and does not return.",
					IRREVERSIBLE,
				],
			};
		case CompanionCommand.KEYCHAIN_APPLY: {
			const { offsetX, offsetY, offsetZ } = request.args;

			return {
				fates: [CONSUMED, CHANGED],
				consequences: [
					"The charm is attached to the item and leaves your inventory.",
					`Position ${offsetX.toFixed(4)}, ${offsetY.toFixed(4)}, ${offsetZ.toFixed(4)}.`,
					"Detaching it later costs one Charm Detachment.",
					IRREVERSIBLE,
				],
			};
		}

		case CompanionCommand.KEYCHAIN_REMOVE:
			return {
				fates: [CHANGED, CONSUMED],
				consequences: [
					...(request.args.packItemId === undefined
						? []
						: [
								"The Charm Detachment Pack above is opened first: it becomes 3 Charm Detachments.",
							]),
					`One Charm Detachment is spent${keychainRemoveCharges === null ? "" : ` (you have ${keychainRemoveCharges})`}.`,
					"The charm returns to your inventory.",
					"The spent Charm Detachment cannot be recovered.",
				],
			};
		case CompanionCommand.CRAFT_TRADEUP: {
			const { recipe, itemIds } = request.args;

			return {
				fates: itemIds.map(() => CONSUMED),
				consequences: [
					`All ${itemIds.length} items above are used up.`,
					tradeupOutcome(recipe),
					IRREVERSIBLE,
				],
			};
		}

		case CompanionCommand.ACCOUNT_REMOVE: {
			const { steamId } = request.args;
			const name = accounts[steamId]?.name ?? "";

			return {
				fates: [],
				consequences: [
					`Steam account: ${name === "" ? "" : `${plain(name)}, `}SteamID ${steamId}.`,
					"Its Steam sign-in is removed from this browser. If it is connected, it disconnects first.",
					"To use the account here again, you have to scan a new QR code.",
					"Deleting does not cancel the sign-in at Steam. If you think someone copied it, deauthorise all devices in your Steam Guard settings.",
				],
			};
		}

		default:
			return {
				fates: affectedItemIds(request).map(() => CHANGED),
				consequences: [IRREVERSIBLE],
			};
	}
}

/** Why the action cannot be approved, or null. */
function blockedReason(
	request: CompanionRequest,
	items: ReadonlyArray<CompanionItem | null>,
	{ keychainRemoveCharges, accounts }: ConfirmationOptions,
) {
	if (affectedItemIds(request).some((_, index) => (items[index] ?? null) === null))
		return "An item is not in your inventory any more. Nothing was changed.";

	switch (request.cmd) {
		case CompanionCommand.KEYCHAIN_REMOVE:
			return (keychainRemoveCharges ?? 0) === 0 && request.args.packItemId === undefined
				? "You have no Charm Detachments left. Nothing was changed."
				: null;
		case CompanionCommand.STICKER_SCRAPE:
			return stickerOn(items[0], request.args.slot) === undefined
				? "This sticker cannot be scraped: its position on the item is empty or shared. Nothing was changed."
				: null;
		case CompanionCommand.ACCOUNT_REMOVE:
			return accounts[request.args.steamId] === undefined
				? "This account is not in the extension. Nothing was changed."
				: null;
		default:
			return null;
	}
}

/**
 * The confirmation page's content, built from the extension's own copy of each item (`items`,
 * null when it has none), with the site's labels marked as the site's. Missing items block approval.
 */
export function buildConfirmationView(
	request: CompanionRequest,
	items: ReadonlyArray<CompanionItem | null>,
	options: ConfirmationOptions,
): ConfirmationView {
	const ids = affectedItemIds(request);
	const { fates, consequences } = describe(request, items, options);
	const labels: Partial<Record<string, CompanionItemLabel>> = request.labels ?? {};

	const viewItems = ids.map((id, index): ConfirmationItem => {
		const item = items[index] ?? null;
		const label = labels[id];

		return {
			id,
			name: item === null ? "Unknown item" : plain(itemName(item)),
			detail: item === null ? "Not found in your inventory" : itemDetail(item),
			website:
				label === undefined
					? null
					: {
							name: plain(label.name),
							image: allowedImage(label.image, options.imageHosts),
						},
			fate: fates[index] ?? "changed",
			found: item !== null,
		};
	});

	const blocked = blockedReason(request, items, options);

	const caution = items.some((item) => item !== null && isTopTier(item))
		? "This involves a knife, gloves or an item of Covert rarity or higher. Check every item above before you approve."
		: null;

	return {
		command: request.cmd,
		items: viewItems,
		caution,
		newName: request.cmd === CompanionCommand.ITEM_RENAME ? request.args.name : null,
		consequences,
		blocked,
	};
}
