import { Schema } from "effect";

// Published with the companion extension's public source: keep it free of anything private.

// Site <-> companion extension contract, carried over `window.postMessage` to the extension's
// site content script, which relays it on a `runtime.connect` port. Item shapes mirror node-cs2's EconItem, keeping its
// snake_case names so the extension forwards them without renaming.

/** Unsigned 64-bit id (item, casket, SteamID) as a decimal string. */
// ponytail: checks digits and length only, not the u64 ceiling; add a BigInt bound if an overflowing id ever reaches us.
export const CompanionDecimalId = Schema.String.check(Schema.isPattern(/^(?:0|[1-9][0-9]{0,19})$/));

const NonNegativeInt = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));

/**
 * The most characters the game's own rename window takes. It serves name tags and storage units
 * alike (panorama popup_capability_nameable.js, `SetMaxChars(20)`).
 */
export const COMPANION_NAME_MAX_LENGTH = 20;

/** Control characters, line breaks and the characters that change text direction. */
export const COMPANION_CONTROL_CHARACTERS =
	/[\p{Cc}\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069]/u;

/** A new name for an item or a storage unit. Length counts characters, as the site's form does. */
const ItemName = Schema.String.check(
	Schema.isNonEmpty(),
	Schema.makeFilter(
		(value) =>
			[...value].length <= COMPANION_NAME_MAX_LENGTH &&
			!COMPANION_CONTROL_CHARACTERS.test(value),
		{ expected: "at most 20 characters, none of them control or text direction characters" },
	),
);

const UniqueIds = Schema.Array(CompanionDecimalId).check(Schema.isUnique());

const IsoDateString = Schema.String.check(
	Schema.makeFilter((value) => !Number.isNaN(Date.parse(value)), {
		expected: "an ISO 8601 date string",
	}),
);

export const COMPANION_PROTOCOL_VERSION = 1;

/**
 * Version of the terms a user accepts before adding a Steam account. Raise it when the consent
 * step's text or the extension's section of the site's /terms page changes in meaning: everyone is
 * asked again at their next `account.add`.
 */
export const COMPANION_TERMS_VERSION = 1;

/** items_game def index of a storage unit (casket). */
export const COMPANION_STORAGE_UNIT_DEF_INDEX = 1201;

/** Most items one storage unit holds. */
export const COMPANION_CASKET_CAPACITY = 1000;

/**
 * How long the extension waits for the GC to confirm one item of a `casket.move`. A batch can
 * take `itemIds.length` times this, so callers scale their own timeouts by it.
 */
export const COMPANION_CASKET_ITEM_TIMEOUT_MS = 15_000;

const Version = Schema.Literal(COMPANION_PROTOCOL_VERSION);

/** `runtime.connect` port name the site content script opens for each page connection. */
export const COMPANION_SITE_PORT = "skingrabbers-site";

/** Tag on every page <-> site content script `window.postMessage` envelope. */
export const COMPANION_WINDOW_TAG = "skingrabbers-companion";

/**
 * One page <-> extension envelope. The page opens a numbered port (`connect`), the content script
 * answers `connected` at once (so a missing extension shows within a moment), then both sides
 * exchange contract messages until either sends `disconnect`.
 */
export const CompanionWindowMessage = Schema.Struct({
	tag: Schema.Literal(COMPANION_WINDOW_TAG),
	to: Schema.Literals(["extension", "page"]),
	port: Schema.String.check(Schema.isMinLength(1)),
	kind: Schema.Literals(["connect", "connected", "message", "disconnect"]),
	message: Schema.optionalKey(Schema.Unknown),
});

export type CompanionWindowMessage = typeof CompanionWindowMessage.Type;

export enum CompanionErrorCode {
	NOT_CONNECTED = "NOT_CONNECTED",
	NOT_LOGGED_IN = "NOT_LOGGED_IN",
	GC_UNAVAILABLE = "GC_UNAVAILABLE",
	PLAYING_ELSEWHERE = "PLAYING_ELSEWHERE",
	USER_DECLINED = "USER_DECLINED",
	RATE_LIMITED = "RATE_LIMITED",
	TIMEOUT = "TIMEOUT",
	/** node-cs2 quarantined the item key after an earlier uncertain mutation. */
	UNCERTAIN_PREVIOUS_RESULT = "UNCERTAIN_PREVIOUS_RESULT",
	INVALID_ARGS = "INVALID_ARGS",
	INTERNAL = "INTERNAL",
	/** The user switched the extension off from its popup; only `status` answers. */
	DISABLED = "DISABLED",
	/**
	 * The item action is off right now (not built yet, not approved for the current CS2 build, or
	 * switched off after a mismatch). Nothing was sent to Steam; `CompanionStatus.itemActions`
	 * lists what is on.
	 */
	ACTION_UNAVAILABLE = "ACTION_UNAVAILABLE",
	/** The GC refused to open a store order (its result code is in `message`); nothing was charged. */
	PURCHASE_REFUSED = "PURCHASE_REFUSED",
	/**
	 * `account.add` without an acceptance of the extension's `COMPANION_TERMS_VERSION`, stored or
	 * in `acceptedTerms`. Nothing was started; ask the user and send it again.
	 */
	TERMS_REQUIRED = "TERMS_REQUIRED",
}

export enum CompanionState {
	OFFLINE = "offline",
	CONNECTING = "connecting",
	LOGGED_IN = "logged_in",
	GC_CONNECTED = "gc_connected",
	PLAYING_ELSEWHERE = "playing_elsewhere",
	/** No account is connected to Steam; the user picks one with `account.connect`. */
	LOGGED_OUT = "logged_out",
	/** Switched off from the extension popup; the site cannot switch it back on. */
	DISABLED = "disabled",
}

export enum CompanionCasketDirection {
	IN = "in",
	OUT = "out",
}

/**
 * One applied sticker, from items_game's `sticker slot N …` attributes. `slot` is the slot's
 * anchor (`sticker slot N schema`, else N); `storage_slot` is N. Offsets are relative to that
 * anchor, rotation in degrees, as the game reports them.
 */
export const CompanionSticker = Schema.Struct({
	slot: NonNegativeInt,
	/** Absent from extensions older than this field. */
	storage_slot: Schema.optionalKey(NonNegativeInt),
	sticker_id: NonNegativeInt,
	wear: Schema.optionalKey(Schema.Finite),
	scale: Schema.optionalKey(Schema.Finite),
	rotation: Schema.optionalKey(Schema.Finite),
	offset_x: Schema.optionalKey(Schema.Finite),
	offset_y: Schema.optionalKey(Schema.Finite),
});

export type CompanionSticker = Schema.Schema.Type<typeof CompanionSticker>;

/**
 * An attached charm, from items_game's `keychain slot 0 …` attributes; `pattern` is its seed.
 * `wrapped_sticker` is the sticker kit sealed in a Sticker Slab (attribute 321).
 */
export const CompanionKeychain = Schema.Struct({
	slot: NonNegativeInt,
	sticker_id: NonNegativeInt,
	pattern: Schema.optionalKey(NonNegativeInt),
	wrapped_sticker: Schema.optionalKey(NonNegativeInt),
	offset_x: Schema.optionalKey(Schema.Finite),
	offset_y: Schema.optionalKey(Schema.Finite),
	offset_z: Schema.optionalKey(Schema.Finite),
});

export type CompanionKeychain = Schema.Schema.Type<typeof CompanionKeychain>;

/** Subset of node-cs2 `EconItem`. */
export const CompanionItem = Schema.Struct({
	id: CompanionDecimalId,
	def_index: NonNegativeInt,
	paint_index: Schema.optionalKey(NonNegativeInt),
	paint_seed: Schema.optionalKey(NonNegativeInt),
	paint_wear: Schema.optionalKey(Schema.Finite),
	rarity: NonNegativeInt,
	quality: NonNegativeInt,
	origin: NonNegativeInt,
	position: NonNegativeInt,
	/** The game's own bits on this copy, as it sent them: 1 and 8 mean it can never be sold or traded. */
	flags: NonNegativeInt,
	custom_name: Schema.optionalKey(Schema.String),
	casket_id: Schema.optionalKey(CompanionDecimalId),
	casket_contained_item_count: Schema.optionalKey(NonNegativeInt),
	tradable_after: Schema.optionalKey(IsoDateString),
	kill_eater_value: Schema.optionalKey(NonNegativeInt),
	kill_eater_score_type: Schema.optionalKey(NonNegativeInt),
	/** A music kit's id (attribute 166). */
	music_index: Schema.optionalKey(NonNegativeInt),
	stickers: Schema.Array(CompanionSticker),
	keychains: Schema.Array(CompanionKeychain),
});

export type CompanionItem = Schema.Schema.Type<typeof CompanionItem>;

export const CompanionPersona = Schema.Struct({
	steamId: CompanionDecimalId,
	name: Schema.String,
});

export type CompanionPersona = Schema.Schema.Type<typeof CompanionPersona>;

/** A Steam account the user added to the extension. Its credentials never leave the extension. */
export const CompanionAccount = Schema.Struct({
	steamId: CompanionDecimalId,
	name: Schema.String,
});

export type CompanionAccount = Schema.Schema.Type<typeof CompanionAccount>;

export enum CompanionCommand {
	STATUS = "status",
	/**
	 * `status` that also counts as user activity. The inventory page sends it only while its tab
	 * is visible; without activity the extension disconnects the game client after a while.
	 */
	KEEPALIVE = "keepalive",
	/**
	 * Adds an account by Steam QR sign-in, without connecting it. The user must have accepted the
	 * terms (`COMPANION_TERMS_VERSION`), in this request or an earlier one.
	 */
	ACCOUNT_ADD = "account.add",
	/** Starts the game client for one account, disconnecting any other first. */
	ACCOUNT_CONNECT = "account.connect",
	ACCOUNT_DISCONNECT = "account.disconnect",
	/**
	 * Forgets an account and its credentials, disconnecting it first. Asked for by the site, it
	 * waits for the user's answer in an extension window.
	 */
	ACCOUNT_REMOVE = "account.remove",
	INVENTORY_GET = "inventory.get",
	CASKET_CONTENTS = "casket.contents",
	CASKET_MOVE = "casket.move",
	CASKET_RENAME = "casket.rename",
	ITEM_RENAME = "item.rename",
	ITEM_REMOVE_NAME = "item.removeName",
	CRAFT_TRADEUP = "craft.tradeup",
	STICKER_APPLY = "sticker.apply",
	STICKER_SCRAPE = "sticker.scrape",
	STICKER_SLAB = "sticker.slab",
	STICKER_UNSLAB = "sticker.unslab",
	PATCH_APPLY = "patch.apply",
	PATCH_REMOVE = "patch.remove",
	KEYCHAIN_APPLY = "keychain.apply",
	KEYCHAIN_REMOVE = "keychain.remove",
	REWARD_REDEEM_FREE = "reward.redeemFree",
	/** What the CS2 store sells this account, at the GC price sheet's prices. Reads only. */
	STORE_CATALOG = "store.catalog",
	/** Starts a CS2 store purchase; the user authorizes the payment on Steam's own page. */
	STORE_PURCHASE = "store.purchase",
	/** Completes a `store.purchase` order once the user is back from Steam's page. */
	STORE_PURCHASE_FINALIZE = "store.purchaseFinalize",
}

/**
 * Commands that change real items through a CS2 item action. Each is off until the extension's
 * gate allows it for the running CS2 build; the site shows only those in `itemActions`.
 */
export const COMPANION_ITEM_ACTIONS = [
	CompanionCommand.ITEM_RENAME,
	CompanionCommand.ITEM_REMOVE_NAME,
	CompanionCommand.STICKER_APPLY,
	CompanionCommand.STICKER_SCRAPE,
	CompanionCommand.STICKER_SLAB,
	CompanionCommand.STICKER_UNSLAB,
	CompanionCommand.KEYCHAIN_APPLY,
	CompanionCommand.KEYCHAIN_REMOVE,
	CompanionCommand.CRAFT_TRADEUP,
	CompanionCommand.STORE_PURCHASE,
	CompanionCommand.STORE_PURCHASE_FINALIZE,
] as const;

export const CompanionItemAction = Schema.Literals(COMPANION_ITEM_ACTIONS);

export type CompanionItemAction = Schema.Schema.Type<typeof CompanionItemAction>;

export const CompanionStatus = Schema.Struct({
	state: Schema.Enum(CompanionState),
	/** The connected account, while one is. */
	persona: Schema.optionalKey(CompanionPersona),
	/** Every added account; filled in by the extension's service worker. */
	accounts: Schema.optionalKey(Schema.Array(CompanionAccount)),
	/** Item actions the extension allows right now; absent or empty means none. */
	itemActions: Schema.optionalKey(Schema.Array(CompanionItemAction).check(Schema.isUnique())),
	/** Charm detachments the connected account has left, once the GC reported it. */
	keychainRemoveCharges: Schema.optionalKey(NonNegativeInt),
	/** The extension's manifest version; absent from builds that predate it (1.0.0). */
	version: Schema.optionalKey(Schema.String),
});

export type CompanionStatus = Schema.Schema.Type<typeof CompanionStatus>;

const NoArgs = Schema.Struct({});

const NoResult = Schema.Null;

const Items = Schema.Struct({ items: Schema.Array(CompanionItem) });

/** Ids node-cs2 resolves for items a mutation created or replaced, or `casket.move` moved. */
const ItemIds = Schema.Struct({ itemIds: Schema.Array(CompanionDecimalId) });

const SlotOnItem = Schema.Struct({ itemId: CompanionDecimalId, slot: NonNegativeInt });

/** The target item's id once the action is done; Steam may give the item a new id. */
const ItemIdAfter = Schema.Struct({ itemId: CompanionDecimalId });

/** items_game `game_info.max_num_stickers`. */
export const COMPANION_STICKER_SLOTS = 5;

const StickerSlot = Schema.Int.check(
	Schema.isBetween({ minimum: 0, maximum: COMPANION_STICKER_SLOTS - 1 }),
);

/** A sticker's wear (scrape) as a fraction: 0 untouched, 1 fully scraped but still applied. */
const StickerWear = Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 1 }));

/** Trade-up recipes from items_game `recipes`: input count per recipe id. */
export const COMPANION_TRADEUP_RECIPES = {
	/** 10 weapons of one rarity (consumer to classified) to one of the next rarity. */
	tenToNext: [0, 1, 2, 3, 4],
	/** StatTrak equivalents of `tenToNext`. */
	tenToNextStatTrak: [10, 11, 12, 13, 14],
	/** 5 covert weapons to a knife or gloves. */
	fiveCovert: [5],
	/** 5 StatTrak covert weapons to a StatTrak knife (no gloves carry StatTrak). */
	fiveCovertStatTrak: [15],
} as const;

const tradeup = (recipes: ReadonlyArray<number>, count: number) =>
	Schema.Struct({
		recipe: Schema.Literals(recipes),
		itemIds: UniqueIds.check(Schema.isMinLength(count), Schema.isMaxLength(count)),
	});

const Currency = Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/));

/** The game's store quantity dropdown lists 1 to 20 (panorama popup_inspect_purchase-bar.xml). */
export const COMPANION_STORE_MAX_QUANTITY = 20;

const StoreQuantity = Schema.Int.check(
	Schema.isBetween({ minimum: 1, maximum: COMPANION_STORE_MAX_QUANTITY }),
);

/** One item the CS2 store sells, from the GC's price sheet. */
export const CompanionStoreEntry = Schema.Struct({
	/** The def index `store.purchase` takes: the item's own, or its store coupon's. */
	defIndex: NonNegativeInt,
	/**
	 * What the purchase puts in the inventory, as an item reads: `def_index`, plus the sticker kit
	 * in `stickers[0]` for a sticker, `music_index` for a music kit, quality 9 for StatTrak.
	 */
	grants: Schema.Struct({
		def_index: NonNegativeInt,
		sticker_id: Schema.optionalKey(NonNegativeInt),
		music_index: Schema.optionalKey(NonNegativeInt),
		stattrak: Schema.optionalKey(Schema.Literal(true)),
	}),
	/** The sheet's price in hundredths of the catalog's currency. */
	price: NonNegativeInt,
	/** How many one order may buy: 1 where the game offers no quantity, else the game's maximum. */
	maxQuantity: StoreQuantity,
});

export type CompanionStoreEntry = Schema.Schema.Type<typeof CompanionStoreEntry>;

export const CompanionStoreCatalog = Schema.Struct({
	/** ISO 4217 code of the account's wallet currency. */
	currency: Currency,
	entries: Schema.Array(CompanionStoreEntry),
});

export type CompanionStoreCatalog = Schema.Schema.Type<typeof CompanionStoreCatalog>;

/** An open store order, as Steam's purchase authorization request reported it. */
export const CompanionPurchaseOrder = Schema.Struct({
	/** The GC's order (txn) id; `store.purchaseFinalize` takes it. */
	orderId: CompanionDecimalId,
	/** Steam's transaction id; the authorization page is `checkout/approvetxn/<transId>/`. */
	transId: CompanionDecimalId,
	/** Steam's line item text, such as "Name Tag". */
	description: Schema.String,
	/** Steam's line item quantity. */
	quantity: StoreQuantity,
	/** What Steam will charge for all of them, in hundredths of `currency` (Steam uses two decimals for every currency). */
	total: NonNegativeInt,
	/** ISO 4217 code of the account's wallet currency. */
	currency: Currency,
	/** The wallet balance in the same unit, when Steam reported one in that currency. */
	walletBalance: Schema.optionalKey(NonNegativeInt),
});

export type CompanionPurchaseOrder = Schema.Schema.Type<typeof CompanionPurchaseOrder>;

/**
 * Args and result per command. Responses carry no `cmd`, so the site decodes a
 * result with the schema of the command it sent under that `id`.
 */
export const COMPANION_COMMAND_SCHEMAS = {
	[CompanionCommand.STATUS]: { args: NoArgs, result: CompanionStatus },
	[CompanionCommand.KEEPALIVE]: { args: NoArgs, result: CompanionStatus },
	[CompanionCommand.ACCOUNT_ADD]: {
		args: Schema.Struct({
			/** The terms version the user just agreed to; the extension stores it. */
			acceptedTerms: Schema.optionalKey(NonNegativeInt),
		}),
		result: NoResult,
	},
	[CompanionCommand.ACCOUNT_CONNECT]: {
		args: Schema.Struct({ steamId: CompanionDecimalId }),
		result: NoResult,
	},
	[CompanionCommand.ACCOUNT_DISCONNECT]: { args: NoArgs, result: NoResult },
	[CompanionCommand.ACCOUNT_REMOVE]: {
		args: Schema.Struct({ steamId: CompanionDecimalId }),
		result: NoResult,
	},
	[CompanionCommand.INVENTORY_GET]: { args: NoArgs, result: Items },
	[CompanionCommand.CASKET_CONTENTS]: {
		args: Schema.Struct({ casketId: CompanionDecimalId }),
		result: Items,
	},
	[CompanionCommand.CASKET_MOVE]: {
		args: Schema.Struct({
			casketId: CompanionDecimalId,
			itemIds: UniqueIds.check(Schema.isMinLength(1)),
			direction: Schema.Enum(CompanionCasketDirection),
		}),
		/** The ids moved, in order. */
		result: ItemIds,
	},
	[CompanionCommand.CASKET_RENAME]: {
		args: Schema.Struct({
			casketId: CompanionDecimalId,
			name: ItemName,
		}),
		result: NoResult,
	},
	/** Uses a name tag on an item. */
	[CompanionCommand.ITEM_RENAME]: {
		args: Schema.Struct({
			nameTagId: CompanionDecimalId,
			itemId: CompanionDecimalId,
			name: ItemName,
		}),
		result: ItemIdAfter,
	},
	/** Removes an item's name tag; the name is gone for good. */
	[CompanionCommand.ITEM_REMOVE_NAME]: {
		args: Schema.Struct({ itemId: CompanionDecimalId }),
		result: ItemIdAfter,
	},
	/** `recipe` is the items_game recipe id; its input count is checked here. */
	[CompanionCommand.CRAFT_TRADEUP]: {
		args: Schema.Union([
			tradeup(COMPANION_TRADEUP_RECIPES.tenToNext, 10),
			tradeup(COMPANION_TRADEUP_RECIPES.tenToNextStatTrak, 10),
			tradeup(COMPANION_TRADEUP_RECIPES.fiveCovert, 5),
			tradeup(COMPANION_TRADEUP_RECIPES.fiveCovertStatTrak, 5),
		]),
		/** Ids of the items the trade up created. */
		result: ItemIds,
	},
	/**
	 * Places a sticker as the user positioned it in the viewer, sent as the game sends it:
	 * `anchor` is the sticker markup index (the viewer's `schema`; the item then reports it as
	 * the sticker's `slot`), `offsetX`/`offsetY` the viewer's UV offsets from that anchor,
	 * `rotation` degrees as the viewer's wheel sets it. `slot` is the storage slot the GC fills
	 * (`sticker slot N`), which is the item's sticker count. The game sends no scale; the
	 * extension refuses one.
	 */
	[CompanionCommand.STICKER_APPLY]: {
		args: Schema.Struct({
			stickerItemId: CompanionDecimalId,
			itemId: CompanionDecimalId,
			slot: StickerSlot,
			anchor: NonNegativeInt,
			offsetX: Schema.Finite,
			offsetY: Schema.Finite,
			rotation: Schema.Finite,
			scale: Schema.optionalKey(Schema.Finite.check(Schema.isGreaterThan(0))),
		}),
		result: ItemIdAfter,
	},
	/**
	 * Scrapes the sticker whose `slot` (anchor, as `CompanionSticker.slot`) is `slot` to
	 * `targetWear` (more worn than now, whole percent steps, below 1), or with `removeCompletely`
	 * destroys it.
	 */
	[CompanionCommand.STICKER_SCRAPE]: {
		args: Schema.Union([
			Schema.Struct({
				itemId: CompanionDecimalId,
				slot: StickerSlot,
				targetWear: StickerWear,
			}),
			Schema.Struct({
				itemId: CompanionDecimalId,
				slot: StickerSlot,
				removeCompletely: Schema.Literal(true),
			}),
		]),
		result: ItemIdAfter,
	},
	/** Seals a sticker into an empty Sticker Slab; both become one charm, the result `itemId`. */
	[CompanionCommand.STICKER_SLAB]: {
		args: Schema.Struct({ stickerItemId: CompanionDecimalId, slabItemId: CompanionDecimalId }),
		result: ItemIdAfter,
	},
	/**
	 * Takes the sticker out of a slab charm (`slabItemId`, the charm `sticker.slab` made). The
	 * slab is used up; the sticker returns as the result `itemId`. No charm detachment is spent.
	 */
	[CompanionCommand.STICKER_UNSLAB]: {
		args: Schema.Struct({ slabItemId: CompanionDecimalId }),
		result: ItemIdAfter,
	},
	[CompanionCommand.PATCH_APPLY]: {
		args: Schema.Struct({
			patchItemId: CompanionDecimalId,
			itemId: CompanionDecimalId,
			slot: NonNegativeInt,
		}),
		result: ItemIds,
	},
	[CompanionCommand.PATCH_REMOVE]: { args: SlotOnItem, result: ItemIds },
	/**
	 * Attaches a charm where the user hung it in the viewer; weapons take one charm, in slot 0.
	 * Offsets are the viewer's mount point on the weapon.
	 */
	[CompanionCommand.KEYCHAIN_APPLY]: {
		args: Schema.Struct({
			keychainItemId: CompanionDecimalId,
			itemId: CompanionDecimalId,
			slot: Schema.Literal(0),
			offsetX: Schema.Finite,
			offsetY: Schema.Finite,
			offsetZ: Schema.Finite,
		}),
		result: ItemIdAfter,
	},
	/**
	 * Detaches a charm back to the inventory, spending one charm detachment charge. With none
	 * left, `packItemId` names the Charm Detachment Pack to open first (it gives 3).
	 */
	[CompanionCommand.KEYCHAIN_REMOVE]: {
		args: Schema.Struct({
			itemId: CompanionDecimalId,
			slot: Schema.Literal(0),
			packItemId: Schema.optionalKey(CompanionDecimalId),
		}),
		result: ItemIdAfter,
	},
	[CompanionCommand.STORE_CATALOG]: { args: NoArgs, result: CompanionStoreCatalog },
	/**
	 * Opens a store order for `quantity` of one catalog entry (`defIndex` as `store.catalog` lists
	 * it, up to its `maxQuantity`); nothing is charged until the user authorizes it on Steam.
	 */
	[CompanionCommand.STORE_PURCHASE]: {
		args: Schema.Struct({ defIndex: NonNegativeInt, quantity: StoreQuantity }),
		result: CompanionPurchaseOrder,
	},
	/**
	 * Completes an order this extension opened, with the `defIndex` and `quantity` it was opened
	 * with. `itemIds` are the new items. `purchased: false` with the GC's `result` code when Steam
	 * has no authorization for it (cancelled on Steam's page, or not yet authorized).
	 */
	[CompanionCommand.STORE_PURCHASE_FINALIZE]: {
		args: Schema.Struct({
			orderId: CompanionDecimalId,
			defIndex: NonNegativeInt,
			quantity: StoreQuantity,
		}),
		result: Schema.Union([
			Schema.Struct({
				purchased: Schema.Literal(true),
				itemIds: UniqueIds.check(Schema.isMinLength(1)),
			}),
			Schema.Struct({ purchased: Schema.Literal(false), result: Schema.Int }),
		]),
	},
	// Mirrors node-cs2 `redeemFreeReward(generationTime, redeemableBalance, items)`.
	[CompanionCommand.REWARD_REDEEM_FREE]: {
		args: Schema.Struct({
			generationTime: NonNegativeInt,
			redeemableBalance: NonNegativeInt,
			items: Schema.Array(NonNegativeInt).check(Schema.isMinLength(1)),
		}),
		result: ItemIds,
	},
} as const satisfies Record<CompanionCommand, { args: Schema.Top; result: Schema.Top }>;

/**
 * Extension-side gate. `destructive` commands consume or permanently alter an
 * item and need an extension-rendered confirmation.
 */
export const COMPANION_COMMANDS = {
	[CompanionCommand.STATUS]: { mutates: false, destructive: false },
	[CompanionCommand.KEEPALIVE]: { mutates: false, destructive: false },
	[CompanionCommand.ACCOUNT_ADD]: { mutates: false, destructive: false },
	[CompanionCommand.ACCOUNT_CONNECT]: { mutates: false, destructive: false },
	[CompanionCommand.ACCOUNT_DISCONNECT]: { mutates: false, destructive: false },
	[CompanionCommand.ACCOUNT_REMOVE]: { mutates: false, destructive: false },
	[CompanionCommand.INVENTORY_GET]: { mutates: false, destructive: false },
	[CompanionCommand.CASKET_CONTENTS]: { mutates: false, destructive: false },
	[CompanionCommand.CASKET_MOVE]: { mutates: true, destructive: false },
	[CompanionCommand.CASKET_RENAME]: { mutates: true, destructive: false },
	[CompanionCommand.ITEM_RENAME]: { mutates: true, destructive: true },
	[CompanionCommand.ITEM_REMOVE_NAME]: { mutates: true, destructive: true },
	[CompanionCommand.CRAFT_TRADEUP]: { mutates: true, destructive: true },
	[CompanionCommand.STICKER_APPLY]: { mutates: true, destructive: true },
	[CompanionCommand.STICKER_SCRAPE]: { mutates: true, destructive: true },
	[CompanionCommand.STICKER_SLAB]: { mutates: true, destructive: true },
	// Uses up the slab; the sticker comes back alone.
	[CompanionCommand.STICKER_UNSLAB]: { mutates: true, destructive: true },
	[CompanionCommand.PATCH_APPLY]: { mutates: true, destructive: true },
	[CompanionCommand.PATCH_REMOVE]: { mutates: true, destructive: true },
	[CompanionCommand.KEYCHAIN_APPLY]: { mutates: true, destructive: true },
	// Spends a paid charm detachment charge.
	[CompanionCommand.KEYCHAIN_REMOVE]: { mutates: true, destructive: true },
	[CompanionCommand.REWARD_REDEEM_FREE]: { mutates: true, destructive: true },
	[CompanionCommand.STORE_CATALOG]: { mutates: false, destructive: false },
	// Steam's own page authorizes the payment; the extension never approves one itself.
	[CompanionCommand.STORE_PURCHASE]: { mutates: true, destructive: false },
	[CompanionCommand.STORE_PURCHASE_FINALIZE]: { mutates: true, destructive: false },
} as const satisfies Record<CompanionCommand, { mutates: boolean; destructive: boolean }>;

/**
 * The site's display name and image for one item, shown on the extension's confirmation beside
 * the extension's own data for that item. Display only: never used to pick or check items.
 */
export const CompanionItemLabel = Schema.Struct({
	name: Schema.String.check(Schema.isMaxLength(200)),
	/** An https image URL; the extension shows it only from hosts it allows. */
	image: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2000))),
});

export type CompanionItemLabel = Schema.Schema.Type<typeof CompanionItemLabel>;

function request<const K extends CompanionCommand>(cmd: K) {
	// Annotated: inferred, the indexed access widens to every command's args in emitted .d.ts.
	const args: (typeof COMPANION_COMMAND_SCHEMAS)[K]["args"] = COMPANION_COMMAND_SCHEMAS[cmd].args;

	return Schema.Struct({
		v: Version,
		id: Schema.String.check(Schema.isNonEmpty()),
		cmd: Schema.Literal(cmd),
		args,
		/** Labels for the items a destructive command touches, by item id. */
		labels: Schema.optionalKey(Schema.Record(CompanionDecimalId, CompanionItemLabel)),
	});
}

export const CompanionRequest = Schema.Union([
	request(CompanionCommand.STATUS),
	request(CompanionCommand.KEEPALIVE),
	request(CompanionCommand.ACCOUNT_ADD),
	request(CompanionCommand.ACCOUNT_CONNECT),
	request(CompanionCommand.ACCOUNT_DISCONNECT),
	request(CompanionCommand.ACCOUNT_REMOVE),
	request(CompanionCommand.INVENTORY_GET),
	request(CompanionCommand.CASKET_CONTENTS),
	request(CompanionCommand.CASKET_MOVE),
	request(CompanionCommand.CASKET_RENAME),
	request(CompanionCommand.ITEM_RENAME),
	request(CompanionCommand.ITEM_REMOVE_NAME),
	request(CompanionCommand.CRAFT_TRADEUP),
	request(CompanionCommand.STICKER_APPLY),
	request(CompanionCommand.STICKER_SCRAPE),
	request(CompanionCommand.STICKER_SLAB),
	request(CompanionCommand.STICKER_UNSLAB),
	request(CompanionCommand.PATCH_APPLY),
	request(CompanionCommand.PATCH_REMOVE),
	request(CompanionCommand.KEYCHAIN_APPLY),
	request(CompanionCommand.KEYCHAIN_REMOVE),
	request(CompanionCommand.REWARD_REDEEM_FREE),
	request(CompanionCommand.STORE_CATALOG),
	request(CompanionCommand.STORE_PURCHASE),
	request(CompanionCommand.STORE_PURCHASE_FINALIZE),
]);

export type CompanionRequest = Schema.Schema.Type<typeof CompanionRequest>;

export const CompanionError = Schema.Struct({
	code: Schema.Enum(CompanionErrorCode),
	message: Schema.String,
	/** A mutation was sent but its outcome is unknown (node-cs2 `RequestError.uncertain`). Never retry; reconcile from inventory. */
	uncertain: Schema.Boolean,
	/** Items a batch mutation (`casket.move`) finished before it stopped. */
	completedItemIds: Schema.optionalKey(Schema.Array(CompanionDecimalId)),
});

export type CompanionError = Schema.Schema.Type<typeof CompanionError>;

export const CompanionResponse = Schema.Union([
	Schema.Struct({
		v: Version,
		id: Schema.String,
		ok: Schema.Literal(true),
		result: Schema.Unknown,
	}),
	Schema.Struct({
		v: Version,
		id: Schema.String,
		ok: Schema.Literal(false),
		error: CompanionError,
	}),
]);

export type CompanionResponse = Schema.Schema.Type<typeof CompanionResponse>;

export enum CompanionEventName {
	STATUS_CHANGED = "status.changed",
	QR_CHALLENGE = "qr.challenge",
	ITEM_ACQUIRED = "item.acquired",
	ITEM_CHANGED = "item.changed",
	ITEM_REMOVED = "item.removed",
	/**
	 * Steam's result of an item action differed from what the user confirmed. The extension
	 * switches that action off until its next gate check allows it again.
	 */
	ITEM_ACTION_MISMATCH = "item.actionMismatch",
	/**
	 * Items of a storage unit received so far while its first load runs, sent every few dozen
	 * items. Pages that do not know it drop it; older extensions never send it.
	 */
	CASKET_PROGRESS = "casket.progress",
}

function event<const K extends CompanionEventName, S extends Schema.Top>(name: K, data: S) {
	return Schema.Struct({ v: Version, event: Schema.Literal(name), data });
}

export const CompanionEvent = Schema.Union([
	event(CompanionEventName.STATUS_CHANGED, CompanionStatus),
	/** null once the QR sign-in ends: approved, expired or cancelled. */
	event(CompanionEventName.QR_CHALLENGE, Schema.Struct({ url: Schema.NullOr(Schema.String) })),
	event(CompanionEventName.ITEM_ACQUIRED, Schema.Struct({ item: CompanionItem })),
	event(
		CompanionEventName.ITEM_CHANGED,
		Schema.Struct({ before: CompanionItem, after: CompanionItem }),
	),
	event(CompanionEventName.ITEM_REMOVED, Schema.Struct({ itemId: CompanionDecimalId })),
	event(
		CompanionEventName.ITEM_ACTION_MISMATCH,
		Schema.Struct({
			cmd: CompanionItemAction,
			/** Machine-readable reason, such as `sticker.offset_x` or `item.missing`. */
			detail: Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_.:-]{0,63}$/)),
		}),
	),
	event(
		CompanionEventName.CASKET_PROGRESS,
		Schema.Struct({
			casketId: CompanionDecimalId,
			loaded: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
		}),
	),
]);

export type CompanionEvent = Schema.Schema.Type<typeof CompanionEvent>;
