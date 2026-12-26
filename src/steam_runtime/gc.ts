import { create, type DescMessage, fromBinary, isFieldSet, toBinary } from "@bufbuild/protobuf";
import type { CompanionItem } from "../../vendor/types/companion/index";
import type { SteamClient } from "./cm";
import { Emitter } from "./emitter";
import {
	CMsgApplyStickerSchema,
	CMsgCasketItemSchema,
	CMsgClientHelloSchema,
	CMsgCraftItemsRequestSchema,
	CMsgClientWelcomeSchema,
	CMsgConnectionStatusSchema,
	CMsgGCClientVersionUpdatedSchema,
	CMsgGCItemCustomizationNotificationSchema,
	CMsgModifyItemStringAttrSchema,
	CMsgSOCacheSubscribedSchema,
	CMsgSOMultipleObjectsSchema,
	CMsgSOSingleObjectSchema,
	CMsgGCStorePurchaseFinalizeResponseSchema,
	CMsgGCStorePurchaseFinalizeSchema,
	CMsgGCStorePurchaseInitResponseSchema,
	CMsgGCStorePurchaseInitSchema,
	CMsgStoreGetUserDataResponseSchema,
	CMsgStoreGetUserDataSchema,
	CMsgUseItemSchema,
	type CSOEconItem,
	CSOAccountKeychainRemoveToolChargesSchema,
	CSOEconItemSchema,
} from "./proto/steam_pb";
import { DEV, trace } from "./relay";
import { decodePriceSheet, type PriceSheet } from "./store";

// A port of the slice of node-cs2 2.6.0 the companion uses (index.js, handlers.js,
// lib/request.js, language.js, constants.js), emitting the contract's CompanionItem directly.

export const CS2_APP_ID = 730;

export const GcMsg = {
	SO_Create: 21,
	SO_Update: 22,
	SO_Destroy: 23,
	SO_UpdateMultiple: 26,
	Craft: 1002,
	CraftResponse: 1003,
	NameItem: 1006,
	UseItemRequest: 1025,
	RemoveItemName: 1030,
	ApplySticker: 1086,
	ItemCustomizationNotification: 1090,
	CasketItemAdd: 1092,
	CasketItemExtract: 1093,
	CasketItemLoadContents: 1094,
	StoreGetUserData: 2500,
	StoreGetUserDataResponse: 2501,
	StorePurchaseFinalize: 2504,
	StorePurchaseFinalizeResponse: 2505,
	StorePurchaseInit: 2510,
	StorePurchaseInitResponse: 2511,
	ClientWelcome: 4004,
	ClientHello: 4006,
	ClientConnectionStatus: 4009,
	ClientVersionUpdated: 2528,
} as const;

const GC_HELLO_VERSION = 2000244;

const HELLO_INITIAL_DELAY_MS = 500;

const HELLO_BACKOFF_START_MS = 1000;

const HELLO_BACKOFF_MAX_MS = 60_000;

const CASKET_TIMEOUT_MS = 30_000;

/** How long a storage unit's items may pause after the GC calls the load done, before asking again. */
const CASKET_SETTLE_MS = 1_000;

/** Times one load asks the GC for a unit that keeps coming back short. */
const CASKET_ASKS = 3;

const SO_TYPE_ECON_ITEM = 1;

/**
 * CSOAccountKeychainRemoveToolCharges. Not in the protos; the game binary's
 * `CProtoBufSharedObject<CSOAccountKeychainRemoveToolCharges, 15>` (client_strings.txt, build
 * 2000955: `$0P@`, the same encoding that gives CSOPersonaDataPublic 2 and CSOEconCoupon 45).
 */
export const SO_TYPE_KEYCHAIN_REMOVE_CHARGES = 15;

const DEFINDEX_STORAGE_UNIT = 1201;

/** GCConnectionStatus */
const HAVE_SESSION = 0;

const NO_SESSION = 2;

/** ItemCustomizationNotification.CasketContents */
const CASKET_CONTENTS = 1012;

/** `EGCItemCustomizationNotification` values the GC answers item actions with. */
export const ItemNotification = {
	NameItem: 1006,
	RemoveItemName: 1030,
	RemoveSticker: 1053,
	ExtractSticker: 1054,
	EncapsulateSticker: 1055,
	ApplySticker: 1086,
	ApplyKeychain: 1091,
	RemoveKeychain: 1092,
} as const;

/** The tool id the game sends to detach a charm: a faux id (high nibble 0xF) for def 65, "Remove Keychain Tool". */
const REMOVE_KEYCHAIN_TOOL = 0xf000000000000041n;

/** Attribute 321: the sticker kit sealed in a slab charm (and on a weapon carrying one). */
const slabStickers = new WeakMap<CompanionItem, number>();

/** The sticker kit inside a decoded slab charm; undefined for anything else. */
export const slabStickerId = (item: CompanionItem) => slabStickers.get(item);

const Attrib = {
	PaintIndex: 6,
	PaintSeed: 7,
	PaintWear: 8,
	TradableAfterDate: 75,
	KillEaterValue: 80,
	KillEaterScoreType: 81,
	CustomName: 111,
	MusicId: 166,
	StickerIdBase: 113,
	StickerWearBase: 114,
	StickerScaleBase: 115,
	StickerRotationBase: 116,
	CasketItemCount: 270,
	CasketIdLow: 272,
	CasketIdHigh: 273,
	/** `sticker slot N offset x` is 278 + 2N, `offset y` 279 + 2N. */
	StickerOffsetXBase: 278,
	StickerOffsetYBase: 279,
	StickerSchemaBase: 290,
	KeychainId: 299,
	KeychainOffsetX: 300,
	KeychainOffsetY: 301,
	KeychainOffsetZ: 302,
	KeychainSeed: 306,
	SlabStickerId: 321,
} as const;

/** Drops undefined values, so optional contract keys stay absent. */
const defined = <T extends Record<string, unknown>>(fields: T) =>
	// SAFETY: only keys whose value is undefined are removed.
	Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as {
		[K in keyof T]: Exclude<T[K], undefined>;
	};

/** node-cs2's RequestError: `code` maps to contract errors in the session. */
export class GcRequestError extends Error {
	readonly code: string;
	readonly uncertain: boolean;

	constructor(code: string, message: string, uncertain = false) {
		super(message);
		this.name = "RequestError";
		this.code = code;
		this.uncertain = uncertain;
	}
}

/** CSOEconItem to the contract item, as node-cs2's `_processSOEconItem` derives each field. */
export function decodeItem(item: CSOEconItem): CompanionItem {
	const bytes = (defIndex: number) => {
		const value = item.attribute.find(
			(attribute) => attribute.defIndex === defIndex,
		)?.valueBytes;

		return value !== undefined && value.length >= (defIndex === Attrib.CustomName ? 2 : 4)
			? new DataView(value.buffer, value.byteOffset, value.byteLength)
			: null;
	};

	const u32 = (defIndex: number) => bytes(defIndex)?.getUint32(0, true);
	const f32 = (defIndex: number) => bytes(defIndex)?.getFloat32(0, true);
	const casketLow = u32(Attrib.CasketIdLow);
	const casketHigh = u32(Attrib.CasketIdHigh);
	const nameBytes = bytes(Attrib.CustomName);

	const customName =
		item.customName !== ""
			? item.customName
			: nameBytes === null
				? undefined
				: new TextDecoder().decode(
						new Uint8Array(
							nameBytes.buffer,
							nameBytes.byteOffset + 2,
							nameBytes.byteLength - 2,
						),
					);

	const paintIndex = f32(Attrib.PaintIndex);
	const paintSeed = f32(Attrib.PaintSeed);
	const paintWear = f32(Attrib.PaintWear);
	const tradableAfter = u32(Attrib.TradableAfterDate);
	const killEaterValue = u32(Attrib.KillEaterValue);
	const killEaterScoreType = u32(Attrib.KillEaterScoreType);
	const musicIndex = u32(Attrib.MusicId);
	const stickers: Array<CompanionItem["stickers"][number]> = [];

	for (let i = 0; i <= 5; i++) {
		const stickerId = u32(Attrib.StickerIdBase + i * 4);

		if (stickerId === undefined) continue;
		// Since 2024-02-06 the "sticker slot schema" attribute names the occupied slot.
		stickers.push({
			slot: u32(Attrib.StickerSchemaBase + i) ?? i,
			storage_slot: i,
			sticker_id: stickerId,
			...defined({
				wear: f32(Attrib.StickerWearBase + i * 4),
				scale: f32(Attrib.StickerScaleBase + i * 4),
				rotation: f32(Attrib.StickerRotationBase + i * 4),
				offset_x: f32(Attrib.StickerOffsetXBase + i * 2),
				offset_y: f32(Attrib.StickerOffsetYBase + i * 2),
			}),
		});
	}

	// items_game defines keychain slot 0 only; weapons take one charm.
	const keychainId = u32(Attrib.KeychainId);

	const keychains: Array<CompanionItem["keychains"][number]> =
		keychainId === undefined
			? []
			: [
					{
						slot: 0,
						sticker_id: keychainId,
						...defined({
							pattern: u32(Attrib.KeychainSeed),
							wrapped_sticker: u32(Attrib.SlabStickerId),
							offset_x: f32(Attrib.KeychainOffsetX),
							offset_y: f32(Attrib.KeychainOffsetY),
							offset_z: f32(Attrib.KeychainOffsetZ),
						}),
					},
				];

	const decoded: CompanionItem = {
		id: String(item.id),
		def_index: item.defIndex,
		...(paintIndex === undefined ? {} : { paint_index: paintIndex }),
		...(paintSeed === undefined ? {} : { paint_seed: Math.floor(paintSeed) }),
		...(paintWear === undefined ? {} : { paint_wear: paintWear }),
		rarity: item.rarity,
		quality: item.quality,
		origin: item.origin,
		position: (item.inventory >>> 30) & 1 ? 0 : item.inventory & 0xffff,
		// Left out on the wire, it reads as the schema's default of 0: the game blocks nothing.
		flags: item.flags,
		...(customName === undefined ? {} : { custom_name: customName }),
		...(casketLow === undefined || casketHigh === undefined
			? {}
			: { casket_id: String((BigInt(casketHigh) << 32n) | BigInt(casketLow)) }),
		...(item.defIndex === DEFINDEX_STORAGE_UNIT
			? { casket_contained_item_count: u32(Attrib.CasketItemCount) ?? 0 }
			: {}),
		...(tradableAfter === undefined
			? {}
			: { tradable_after: new Date(tradableAfter * 1000).toISOString() }),
		...(killEaterValue === undefined ? {} : { kill_eater_value: killEaterValue }),
		...(killEaterScoreType === undefined ? {} : { kill_eater_score_type: killEaterScoreType }),
		...(musicIndex === undefined ? {} : { music_index: musicIndex }),
		stickers,
		keychains,
	};

	const slabSticker = u32(Attrib.SlabStickerId);

	if (slabSticker !== undefined) slabStickers.set(decoded, slabSticker);

	return decoded;
}

/** How a storage unit load went: counts and times, nothing that identifies. */
export type CasketLoadReport = {
	/** What the unit says it holds. */
	reported: number;
	/** Its items held when the load ended. */
	received: number;
	/** Items of this unit dropped because a newer message about them came first. */
	stale: number;
	/** Items that did not decode while it loaded, whichever unit they were in. */
	unreadable: number;
	/** Stored items the GC took back since the last report, kept here: see `#applySO`. */
	unloaded: number;
	asks: number;
	/** From the first request to the GC's first answer; null when none came. */
	notifiedMs: number | null;
	totalMs: number;
};

type GcEvents = {
	connectedToGC: () => void;
	disconnectedFromGC: (reason: number) => void;
	itemAcquired: (item: CompanionItem) => void;
	itemChanged: (before: CompanionItem, after: CompanionItem) => void;
	itemRemoved: (item: CompanionItem) => void;
	itemCustomizationNotification: (itemIds: ReadonlyArray<string>, request: number) => void;
	/** `CMsgClientWelcome.version`, whatever the GC puts there; logged, not yet relied on. */
	welcomeVersion: (version: number) => void;
	/** The GC announced a new game version (`k_EMsgGCClientVersionUpdated`). */
	clientVersionUpdated: (version: number) => void;
	keychainRemoveChargesChanged: (charges: number) => void;
	/** A storage unit load that asked the GC ended, complete or not. */
	casketLoadEnded: (report: CasketLoadReport) => void;
	/** k_EMsgGCCraftResponse: the recipe and the items it created; -1 and none for anything else. */
	craftResponse: (recipe: number, itemIds: ReadonlyArray<string>) => void;
	/** k_EMsgGCStorePurchaseInitResponse: `result` 1 and the order id on success. */
	storePurchaseInit: (result: number, orderId: string) => void;
	/** k_EMsgGCStorePurchaseFinalizeResponse: `result` 1 and the created ids on success. */
	storePurchaseFinalize: (result: number, itemIds: ReadonlyArray<string>) => void;
	/** k_EMsgGCStoreGetUserDataResponse decoded; `priceSheet` holds it too. */
	priceSheet: (sheet: PriceSheet) => void;
};

type GcTransport = Pick<SteamClient, "on" | "sendToGC">;

/** The CS2 game coordinator session: inventory cache, caskets and renames. */
export class Cs2Gc extends Emitter<GcEvents> {
	haveGCSession = false;
	/** The inventory by item id, so each of a storage unit's thousand items lands without a search. */
	#items = new Map<string, CompanionItem>();
	/** Charm detachments left on the account; null until the GC sends the object. */
	keychainRemoveCharges: number | null = null;
	/** The store's price sheet, once the GC sent one this client could read. */
	priceSheet: PriceSheet | null = null;
	readonly #steam: GcTransport;
	#inCs2 = false;
	#helloTimer: ReturnType<typeof setTimeout> | null = null;
	#helloMs = 0;
	#snapshotVersion: bigint | null = null;
	#versions = new Map<string, bigint>();
	#pending = new Set<(code: string) => void>();
	/** Storage units loading now, by id. */
	#inFlight = new Map<string, Promise<Array<CompanionItem>>>();
	/** Storage units asked for since the last welcome: their items are never stale by the snapshot. */
	#asked = new Set<string>();
	/** What the loads in flight lost: stale items by unit, and items that did not decode. */
	#stale = new Map<string, number>();
	#unreadable = 0;
	#unloaded = 0;
	/** Items asked out of their unit: only these may leave it by an SO_Destroy. */
	#extracting = new Set<string>();

	constructor(steam: GcTransport) {
		super();
		this.#steam = steam;

		steam.on("receivedFromGC", (appId, msgType, body) => {
			if (appId !== CS2_APP_ID) return;

			try {
				this.#handle(msgType, body);
			} catch {
				if (DEV) trace(`GC ${msgType} decode failed (${body.length} bytes)`);
			}
		});

		steam.on("appLaunched", (appId) => {
			if (this.#inCs2 || appId !== CS2_APP_ID) return;
			this.#inCs2 = true;

			if (!this.haveGCSession) this.#connect();
		});

		steam.on("appQuit", (appId) => {
			if (this.#inCs2 && appId === CS2_APP_ID) this.#appQuit(false);
		});

		steam.on("disconnected", () => this.#appQuit(true));
		steam.on("error", () => this.#appQuit(true));
	}

	addToCasket(casketId: string, itemId: string) {
		this.#sendCasket(GcMsg.CasketItemAdd, casketId, itemId);
	}

	removeFromCasket(casketId: string, itemId: string) {
		this.#extracting.add(itemId);
		this.#sendCasket(GcMsg.CasketItemExtract, casketId, itemId);
	}

	// Item actions, each byte for byte as the game sends it (test/fixtures/gc). Each returns
	// whether the message reached Steam.

	/** A name tag on an item; with tool id "0", a storage unit's name. */
	nameItem(nameTagId: string, itemId: string, name: string) {
		return this.#send(GcMsg.NameItem, CMsgModifyItemStringAttrSchema, {
			toolItemId: BigInt(nameTagId),
			subjectItemId: BigInt(itemId),
			attrValue: name,
		});
	}

	removeItemName(itemId: string) {
		return this.#send(GcMsg.RemoveItemName, CMsgModifyItemStringAttrSchema, {
			subjectItemId: BigInt(itemId),
		});
	}

	/** `anchor` is the sticker markup index; offsets are UV units from it, rotation degrees. */
	applySticker(
		stickerItemId: string,
		itemId: string,
		anchor: number,
		rotation: number,
		offsetX: number,
		offsetY: number,
	) {
		return this.#send(GcMsg.ApplySticker, CMsgApplyStickerSchema, {
			stickerItemId: BigInt(stickerItemId),
			itemItemId: BigInt(itemId),
			stickerSlot: anchor,
			stickerRotation: rotation,
			stickerOffsetX: offsetX,
			stickerOffsetY: offsetY,
		});
	}

	/**
	 * `storageSlot` is N in `sticker slot N`. `currentWear` undefined: the sticker has no wear
	 * attribute yet (the game sends -1). `targetWear` null: remove it, sent as wear 1, target 1.
	 */
	scrapeSticker(
		itemId: string,
		storageSlot: number,
		currentWear: number | undefined,
		targetWear: number | null,
	) {
		return this.#send(GcMsg.ApplySticker, CMsgApplyStickerSchema, {
			itemItemId: BigInt(itemId),
			stickerSlot: storageSlot,
			stickerWear: targetWear === null ? 1 : (currentWear ?? -1),
			stickerWearTarget: targetWear ?? 1,
		});
	}

	/** Offsets are the mount point in weapon model space (Source units). */
	applyKeychain(keychainItemId: string, itemId: string, x: number, y: number, z: number) {
		return this.#send(GcMsg.ApplySticker, CMsgApplyStickerSchema, {
			stickerItemId: BigInt(keychainItemId),
			itemItemId: BigInt(itemId),
			stickerOffsetX: x,
			stickerOffsetY: y,
			stickerOffsetZ: z,
		});
	}

	/** Seals a sticker into an empty Sticker Slab; the GC sends only the two ids. */
	slabSticker(stickerItemId: string, slabItemId: string) {
		return this.#send(GcMsg.ApplySticker, CMsgApplyStickerSchema, {
			stickerItemId: BigInt(stickerItemId),
			itemItemId: BigInt(slabItemId),
		});
	}

	/**
	 * The faux Remove Keychain Tool on `itemId`: detaches a weapon's charm (spending one charm
	 * detachment charge), or takes the sticker out of a slab charm (spending none).
	 */
	removeKeychain(itemId: string) {
		return this.#send(GcMsg.ApplySticker, CMsgApplyStickerSchema, {
			stickerItemId: REMOVE_KEYCHAIN_TOOL,
			itemItemId: BigInt(itemId),
		});
	}

	/** A trade up: `itemIds` in the order the user added them. */
	craft(recipe: number, itemIds: ReadonlyArray<string>) {
		return this.#send(GcMsg.Craft, CMsgCraftItemsRequestSchema, {
			recipeDef: recipe,
			craftItems: itemIds.map(BigInt),
		});
	}

	/** Uses an item; the game sends it for a Charm Detachment Pack, which becomes charges. */
	useItem(itemId: string) {
		return this.#send(GcMsg.UseItemRequest, CMsgUseItemSchema, { itemId: BigInt(itemId) });
	}

	/**
	 * Opens a store order for `quantity` of item `defIndex` at `cost` hundredths of the wallet
	 * currency for the line (the capture's two capsules sent 198 at 99 each). Steam then asks the
	 * user to authorize it (k_EMsgClientMicroTxnAuthRequest).
	 */
	purchaseInit(defIndex: number, quantity: number, cost: number) {
		return this.#send(
			GcMsg.StorePurchaseInit,
			CMsgGCStorePurchaseInitSchema,
			{
				country: "",
				language: 0,
				currency: 0,
				lineItems: [
					{
						itemDefId: defIndex,
						quantity,
						costInLocalCurrency: BigInt(cost),
						supplementalData: 0n,
					},
				],
			},
			true,
		);
	}

	/**
	 * Asks for the store's price sheet, as the game does after each welcome: currency 0, no
	 * sheet version, no job id. Reads only.
	 */
	requestPriceSheet() {
		return this.#send(GcMsg.StoreGetUserData, CMsgStoreGetUserDataSchema, { currency: 0 });
	}

	/** Completes an order the user authorized on Steam. Ignored by the GC without a job id. */
	purchaseFinalize(orderId: string) {
		return this.#send(
			GcMsg.StorePurchaseFinalize,
			CMsgGCStorePurchaseFinalizeSchema,
			{ txnId: BigInt(orderId) },
			true,
		);
	}

	#send<Desc extends DescMessage>(
		msgType: number,
		schema: Desc,
		init: Parameters<typeof create<Desc>>[1],
		withJob = false,
	) {
		return this.#steam.sendToGC(
			CS2_APP_ID,
			msgType,
			true,
			toBinary(schema, create(schema, init)),
			withJob,
		);
	}

	/** A copy in the order the GC sent the items; only this class changes the inventory. */
	get inventory(): Array<CompanionItem> {
		return [...this.#items.values()];
	}

	/**
	 * Loads a storage unit into `inventory` and resolves with what it holds. The GC's notification
	 * alone does not end it: items still missing are waited for, then asked for again, up to
	 * `CASKET_ASKS` times. A unit that stays short resolves with the items that came, so callers
	 * compare with its count. Reads only, so a failed load may be asked for again.
	 */
	getCasketContents(casketId: string): Promise<Array<CompanionItem>> {
		if (!this.#items.has(casketId)) {
			return Promise.reject(new Error(`No casket matching ID ${casketId} was found`));
		}

		const held = () => this.inventory.filter((item) => item.casket_id === casketId);
		// Read each time: the count follows items moved while the unit loads.
		const reported = () => this.#items.get(casketId)?.casket_contained_item_count ?? 0;

		if (reported() === 0) return Promise.resolve([]);

		if (held().length === reported()) return Promise.resolve(held());
		const inFlight = this.#inFlight.get(casketId);

		if (inFlight !== undefined) return inFlight;

		const startedAt = Date.now();
		const unreadableBefore = this.#unreadable;
		let settled = false;
		let asks = 0;
		let notifiedMs: number | null = null;
		let settling: ReturnType<typeof setTimeout> | undefined;

		const request = new Promise<Array<CompanionItem>>((resolve, reject) => {
			const finish = (error: GcRequestError | null) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				clearTimeout(settling);
				this.removeListener("itemCustomizationNotification", listener);
				this.#pending.delete(cancel);
				this.#inFlight.delete(casketId);
				const items = held();

				this.emit("casketLoadEnded", {
					reported: reported(),
					received: items.length,
					stale: this.#stale.get(casketId) ?? 0,
					unreadable: this.#unreadable - unreadableBefore,
					unloaded: this.#unloaded,
					asks,
					notifiedMs,
					totalMs: Date.now() - startedAt,
				});
				this.#unloaded = 0;
				this.#stale.delete(casketId);

				if (error === null) resolve(items);
				else reject(error);
			};

			const cancel = (code: string) =>
				finish(new GcRequestError(code, `Request ${code.toLowerCase()}`));

			const ask = () => {
				asks++;
				this.#asked.add(casketId);

				if (!this.#sendCasket(GcMsg.CasketItemLoadContents, casketId, casketId))
					cancel("NOT_CONNECTED");
			};

			/** Waits while items keep coming; once they pause, asks again or gives up. */
			const settle = (before: number) => {
				clearTimeout(settling);
				settling = setTimeout(() => {
					const now = held().length;

					if (now >= reported()) finish(null);
					else if (now > before) settle(now);
					else if (asks < CASKET_ASKS) ask();
					else finish(null);
				}, CASKET_SETTLE_MS);
			};

			const listener = (ids: ReadonlyArray<string>, type: number) => {
				if (ids[0] !== casketId || type !== CASKET_CONTENTS) return;
				notifiedMs ??= Date.now() - startedAt;
				const count = held().length;

				if (count >= reported()) return finish(null);
				settle(count);
			};

			const timer = setTimeout(() => {
				finish(
					held().length > 0
						? null
						: new GcRequestError("TIMEOUT", "Loading casket contents timed out"),
				);
			}, CASKET_TIMEOUT_MS);

			this.on("itemCustomizationNotification", listener);
			this.#pending.add(cancel);
			ask();
		});

		// A send that fails synchronously has already settled; nothing is left to share.
		if (!settled) this.#inFlight.set(casketId, request);

		return request;
	}

	#sendCasket(msgType: number, casketId: string, itemId: string) {
		return this.#send(msgType, CMsgCasketItemSchema, {
			casketItemId: BigInt(casketId),
			itemItemId: BigInt(itemId),
		});
	}

	#connect() {
		if (!this.#inCs2 || this.#helloTimer !== null) return;

		const sendHello = () => {
			if (!this.#inCs2 || this.haveGCSession) {
				this.#helloTimer = null;

				return;
			}

			this.#steam.sendToGC(
				CS2_APP_ID,
				GcMsg.ClientHello,
				true,
				toBinary(
					CMsgClientHelloSchema,
					create(CMsgClientHelloSchema, {
						version: GC_HELLO_VERSION,
						clientSessionNeed: 0,
						clientLauncher: 0,
						steamLauncher: 0,
					}),
				),
			);
			this.#helloMs = Math.min(
				HELLO_BACKOFF_MAX_MS,
				(this.#helloMs || HELLO_BACKOFF_START_MS) * 2,
			);
			this.#helloTimer = setTimeout(sendHello, this.#helloMs);
		};

		this.#helloTimer = setTimeout(sendHello, HELLO_INITIAL_DELAY_MS);
	}

	#appQuit(emitDisconnect: boolean) {
		if (this.#helloTimer !== null) clearTimeout(this.#helloTimer);
		this.#helloTimer = null;
		this.#cancelPending("DISCONNECTED");

		if (this.haveGCSession && emitDisconnect) this.emit("disconnectedFromGC", NO_SESSION);
		this.#inCs2 = false;
		this.haveGCSession = false;
	}

	#cancelPending(code: string) {
		for (const cancel of Array.from(this.#pending)) cancel(code);
	}

	#handle(msgType: number, body: Uint8Array) {
		switch (msgType) {
			case GcMsg.ClientWelcome:
				return this.#welcome(body);
			case GcMsg.ClientVersionUpdated:
				return this.emit(
					"clientVersionUpdated",
					fromBinary(CMsgGCClientVersionUpdatedSchema, body).clientVersion,
				);
			case GcMsg.CraftResponse: {
				// Success (capture 2026-12-19): raw i16 recipe, u32 0, u16 count, u64 ids. Anything else,
				// such as CS2Interface's refusal recipe 0xFFFF with no ids, is reported as recipe -1.
				const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
				const count = body.byteLength >= 8 ? view.getUint16(6, true) : 0;

				if (
					count === 0 ||
					body.byteLength !== 8 + 8 * count ||
					view.getUint32(2, true) !== 0
				)
					return this.emit("craftResponse", -1, []);

				const ids = Array.from({ length: count }, (_, i) =>
					String(view.getBigUint64(8 + 8 * i, true)),
				);

				return this.emit("craftResponse", view.getInt16(0, true), ids);
			}

			case GcMsg.StorePurchaseInitResponse: {
				const { result, txnId } = fromBinary(CMsgGCStorePurchaseInitResponseSchema, body);

				return this.emit("storePurchaseInit", result, String(txnId));
			}

			case GcMsg.StorePurchaseFinalizeResponse: {
				const { result, itemIds } = fromBinary(
					CMsgGCStorePurchaseFinalizeResponseSchema,
					body,
				);

				return this.emit("storePurchaseFinalize", result, itemIds.map(String));
			}

			case GcMsg.StoreGetUserDataResponse: {
				const { result, priceSheet } = fromBinary(CMsgStoreGetUserDataResponseSchema, body);

				if (result !== 1) return;
				this.priceSheet = decodePriceSheet(priceSheet);

				return this.emit("priceSheet", this.priceSheet);
			}

			case GcMsg.ClientConnectionStatus: {
				const { status } = fromBinary(CMsgConnectionStatusSchema, body);

				if (status !== HAVE_SESSION && this.haveGCSession) {
					this.#cancelPending("DISCONNECTED");
					this.emit("disconnectedFromGC", status);
					this.haveGCSession = false;
					this.#connect();
				}

				return;
			}

			case GcMsg.ItemCustomizationNotification: {
				const notification = fromBinary(CMsgGCItemCustomizationNotificationSchema, body);

				if (notification.itemId.length === 0 || notification.request === 0) return;
				this.emit(
					"itemCustomizationNotification",
					notification.itemId.map(String),
					notification.request,
				);

				return;
			}

			case GcMsg.SO_Create:
			case GcMsg.SO_Update:
			case GcMsg.SO_Destroy: {
				const so = fromBinary(CMsgSOSingleObjectSchema, body);

				const version = isFieldSet(so, CMsgSOSingleObjectSchema.field.version)
					? so.version
					: null;

				return this.#applySO(msgType, so.typeId, so.objectData, version);
			}

			case GcMsg.SO_UpdateMultiple: {
				const multiple = fromBinary(CMsgSOMultipleObjectsSchema, body);

				const version = isFieldSet(multiple, CMsgSOMultipleObjectsSchema.field.version)
					? multiple.version
					: null;

				for (const object of multiple.objectsModified) {
					try {
						this.#applySO(GcMsg.SO_Update, object.typeId, object.objectData, version);
					} catch {
						// One unreadable object must not cost the rest of the batch.
						if (DEV) trace(`GC ${msgType} object decode failed`);
					}
				}
			}
		}
	}

	#welcome(body: Uint8Array) {
		const welcome = fromBinary(CMsgClientWelcomeSchema, body);
		const cache = welcome.outofdateSubscribedCaches[0];
		this.emit("welcomeVersion", welcome.version);
		// A new cache starts without any unit's items; a load still waiting asks again.
		this.#asked = new Set(this.#inFlight.keys());
		this.#extracting.clear();
		// Account-wide: a new session starts unknown until its cache carries the object.
		this.keychainRemoveCharges = null;

		for (const objects of cache?.objects ?? []) {
			if (objects.typeId === SO_TYPE_KEYCHAIN_REMOVE_CHARGES) {
				for (const data of objects.objectData) this.#applyCharges(data);
			}

			if (objects.typeId !== SO_TYPE_ECON_ITEM) continue;
			const items = new Map<string, CompanionItem>();

			for (const data of objects.objectData) {
				try {
					const item = decodeItem(fromBinary(CSOEconItemSchema, data));
					items.set(item.id, item);
				} catch {
					if (DEV) trace(`GC inventory item decode failed (${data.length} bytes)`);
				}
			}

			this.#items = items;

			const version =
				cache !== undefined && isFieldSet(cache, CMsgSOCacheSubscribedSchema.field.version)
					? cache.version
					: null;

			this.#snapshotVersion = version;
			this.#versions = new Map(
				version === null ? [] : Array.from(items.keys(), (id) => [id, version]),
			);
		}

		this.haveGCSession = true;

		if (this.#helloTimer !== null) clearTimeout(this.#helloTimer);
		this.#helloTimer = null;
		this.#helloMs = HELLO_BACKOFF_START_MS;
		this.emit("connectedToGC");
		this.requestPriceSheet();
	}

	/**
	 * Drops stale and replayed updates, so a destroyed item stays gone. node-cs2's
	 * `_acceptSOVersion` also drops everything at or below the snapshot's version. The snapshot
	 * holds no stored items, though, so it says nothing about those of a unit asked for since:
	 * for them only an earlier message about the same item counts.
	 */
	#acceptVersion(id: string, version: bigint | null, casketId: string | undefined) {
		if (version === null) return true;

		const previous = this.#versions.get(id);

		if (previous !== undefined && version <= previous) return false;

		if (
			this.#snapshotVersion !== null &&
			version <= this.#snapshotVersion &&
			(casketId === undefined || !this.#asked.has(casketId))
		)
			return false;
		this.#versions.set(id, version);

		return true;
	}

	#applyCharges(data: Uint8Array) {
		const { charges } = fromBinary(CSOAccountKeychainRemoveToolChargesSchema, data);

		if (charges === this.keychainRemoveCharges) return;
		this.keychainRemoveCharges = charges;
		this.emit("keychainRemoveChargesChanged", charges);
	}

	#applySO(msgType: number, typeId: number, data: Uint8Array, version: bigint | null) {
		if (typeId === SO_TYPE_KEYCHAIN_REMOVE_CHARGES) {
			// A destroyed counter object means none left.
			if (msgType === GcMsg.SO_Destroy) {
				if (this.keychainRemoveCharges !== 0) {
					this.keychainRemoveCharges = 0;
					this.emit("keychainRemoveChargesChanged", 0);
				}
			} else this.#applyCharges(data);

			return;
		}

		if (typeId !== SO_TYPE_ECON_ITEM) return;
		let raw: CSOEconItem;
		let item: CompanionItem;

		try {
			raw = fromBinary(CSOEconItemSchema, data);
			item = decodeItem(raw);
		} catch (error) {
			this.#unreadable++;

			throw error;
		}

		if (raw.id === 0n) return;
		const { id, casket_id: casketId } = item;
		const before = this.#items.get(id);

		if (!this.#acceptVersion(id, version, casketId)) {
			// An item already in its unit is only being sent again.
			if (
				casketId !== undefined &&
				this.#inFlight.has(casketId) &&
				before?.casket_id !== casketId
			)
				this.#stale.set(casketId, (this.#stale.get(casketId) ?? 0) + 1);

			return;
		}

		const wasExtracting = this.#extracting.delete(id);

		if (msgType === GcMsg.SO_Destroy) {
			// The GC lets go of a unit's items after loading them. They are still in the unit, which
			// only an extract changes, so they stay here.
			if (before?.casket_id !== undefined && !wasExtracting) {
				this.#unloaded++;

				return;
			}

			this.#items.delete(id);

			if (before !== undefined) this.emit("itemRemoved", before);

			return;
		}

		// SO_Create for a known item falls through to the update path.
		if (before === undefined) {
			this.#items.set(id, item);
			this.emit("itemAcquired", item);

			return;
		}

		// node-cs2 deep-compares its raw decode; the contract fields are what anyone observes.
		if (JSON.stringify(before) === JSON.stringify(item)) return;
		this.#items.set(id, item);
		this.emit("itemChanged", before, item);
	}
}
