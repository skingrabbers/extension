import {
	COMPANION_STORE_MAX_QUANTITY,
	type CompanionStoreCatalog,
} from "../../vendor/types/companion/index";
import { Option, Schema } from "effect";
import { decodeValveLzma } from "./lzma";
import { STORE_ITEMS } from "./store_items";

// CS2 store purchases: the GC's price sheet, Steam's purchase authorization request
// (k_EMsgClientMicroTxnAuthRequest, binary KeyValues) and the prices the game sends. The user
// authorizes on Steam's own page; nothing here approves a transaction.

/** steam-user 5.3.0 enums/ECurrencyCode.js: Steam's currency ids to ISO 4217 codes. */
export const CURRENCY_CODES: Readonly<Record<number, string>> = {
	1: "USD",
	2: "GBP",
	3: "EUR",
	4: "CHF",
	5: "RUB",
	6: "PLN",
	7: "BRL",
	8: "JPY",
	9: "NOK",
	10: "IDR",
	11: "MYR",
	12: "PHP",
	13: "SGD",
	14: "THB",
	15: "VND",
	16: "KRW",
	17: "TRY",
	18: "UAH",
	19: "MXN",
	20: "CAD",
	21: "AUD",
	22: "NZD",
	23: "CNY",
	24: "INR",
	25: "CLP",
	26: "PEN",
	27: "COP",
	28: "ZAR",
	29: "HKD",
	30: "TWD",
	31: "SAR",
	32: "AED",
	34: "ARS",
	35: "ILS",
	36: "BYN",
	37: "KZT",
	38: "KWD",
	39: "QAR",
	40: "CRC",
	41: "UYU",
	42: "BGN",
	43: "HRK",
	44: "CZK",
	45: "DKK",
	46: "HUF",
	47: "RON",
};

type Kv = { [key: string]: string | number | bigint | Kv };

const KvType = {
	Node: 0,
	String: 1,
	Int32: 2,
	Float32: 3,
	UInt64: 7,
	End: 8,
	Int64: 10,
	AltEnd: 11,
};

/** One binary KeyValues document from `at`: its nodes and the offset after its end marker. */
function readKv(bytes: Uint8Array, at: number): [Kv, number] {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const text = new TextDecoder();
	const out: Kv = {};

	const cString = () => {
		const end = bytes.indexOf(0, at);

		if (end === -1) throw new RangeError("unterminated KeyValues string");
		const value = text.decode(bytes.subarray(at, end));
		at = end + 1;

		return value;
	};

	for (;;) {
		if (at >= bytes.length) throw new RangeError("KeyValues document has no end");
		const type = bytes[at++];

		if (type === KvType.End || type === KvType.AltEnd) return [out, at];
		const name = cString();

		switch (type) {
			case KvType.Node: {
				const [child, next] = readKv(bytes, at);
				out[name] = child;
				at = next;
				break;
			}

			case KvType.String:
				out[name] = cString();
				break;
			case KvType.Int32:
				out[name] = view.getInt32(at, true);
				at += 4;
				break;
			case KvType.Float32:
				out[name] = view.getFloat32(at, true);
				at += 4;
				break;
			case KvType.UInt64:
				out[name] = view.getBigUint64(at, true);
				at += 8;
				break;
			case KvType.Int64:
				out[name] = view.getBigInt64(at, true);
				at += 8;
				break;
			default:
				throw new RangeError(`KeyValues type ${type} not supported`);
		}
	}
}

const Txn = Schema.Struct({
	MessageObject: Schema.Struct({
		transid: Schema.BigInt,
		orderid: Schema.BigInt,
		appid: Schema.Int,
		currency: Schema.Int,
		total: Schema.BigInt,
		lineitems: Schema.Record(
			Schema.String,
			Schema.Struct({ description: Schema.String, quantity: Schema.Int }),
		),
	}),
});

const Wallet = Schema.Struct({
	MessageObject: Schema.Struct({
		HasWallet: Schema.Int,
		nAmount: Schema.BigInt,
		eCurrencyCode: Schema.Int,
	}),
});

const decodeTxn = Schema.decodeUnknownSync(Txn);

const decodeWallet = Schema.decodeUnknownOption(Wallet);

export type MicroTxnAuthRequest = {
	orderId: string;
	transId: string;
	appId: number;
	/** ECurrencyCode of `total`. */
	currency: number;
	/** Hundredths of `currency`. */
	total: number;
	/** Line item descriptions, in order. */
	descriptions: ReadonlyArray<string>;
	/** The first line item's quantity. */
	quantity: number;
	/** The wallet as the request reports it, null without one. */
	wallet: { currency: number; balance: number } | null;
};

/**
 * k_EMsgClientMicroTxnAuthRequest (5504). The captured body is a 0x01 byte, then a `MessageObject`
 * document with the transaction (transid, orderid, appid, currency, total, lineitems, tax, …), then
 * a second `MessageObject` with the wallet (HasWallet, nAmount, eCurrencyCode, …). Throws on
 * anything else.
 */
export function decodeMicroTxnAuthRequest(body: Uint8Array): MicroTxnAuthRequest {
	const documents: Array<Kv> = [];

	for (let at = body[0] === KvType.Node ? 0 : 1; at < body.length;) {
		const [document, next] = readKv(body, at);
		documents.push(document);
		at = next;
	}

	const txn = decodeTxn(documents[0]).MessageObject;

	if (txn.total < 0n || txn.total > BigInt(Number.MAX_SAFE_INTEGER))
		throw new RangeError("MicroTxn total out of range");

	const wallet = Option.match(decodeWallet(documents[1]), {
		onNone: () => null,
		onSome: ({ MessageObject: w }) =>
			w.HasWallet === 1 ? { currency: w.eCurrencyCode, balance: Number(w.nAmount) } : null,
	});

	return {
		orderId: String(txn.orderid),
		transId: String(txn.transid),
		appId: txn.appid,
		currency: txn.currency,
		total: Number(txn.total),
		descriptions: Object.values(txn.lineitems).map((item) => item.description),
		quantity: Object.values(txn.lineitems)[0]?.quantity ?? 0,
		wallet,
	};
}

const Sheet = Schema.Struct({
	store: Schema.Struct({
		entries: Schema.Record(
			Schema.String,
			Schema.Struct({
				prices: Schema.Record(Schema.String, Schema.Union([Schema.Int, Schema.BigInt])),
			}),
		),
	}),
});

const decodeSheet = Schema.decodeUnknownSync(Sheet);

/** The price sheet's entries: items_game item name to price per ISO 4217 code, in hundredths. */
export type PriceSheet = ReadonlyMap<string, Readonly<Record<string, number>>>;

/**
 * `CMsgStoreGetUserDataResponse.price_sheet`: Valve LZMA around one binary KeyValues document,
 * `store` { `store_banner_layout`, `store_metadata`, `entries` { <item name> { `item_link`,
 * `category_tags`, `prices` { <ISO code> int32, USD as uint64 } } }, `currencies` }, as captured
 * 2026-12-19. Throws on anything else.
 */
export function decodePriceSheet(blob: Uint8Array): PriceSheet {
	const [document] = readKv(decodeValveLzma(blob), 0);

	return new Map(
		Object.entries(decodeSheet(document).store.entries).map(([name, { prices }]) => [
			name,
			Object.fromEntries(
				Object.entries(prices).flatMap(([code, price]) => {
					const value = Number(price);

					return Number.isSafeInteger(value) && value >= 0 ? [[code, value]] : [];
				}),
			),
		]),
	);
}

/**
 * What the store sells for wallet currency `currency` (an ECurrencyCode): each sheet entry with a
 * price in it and a known item. Null for a currency Steam does not list.
 */
export function storeCatalog(sheet: PriceSheet, currency: number): CompanionStoreCatalog | null {
	const code = CURRENCY_CODES[currency];

	if (code === undefined) return null;

	return {
		currency: code,
		entries: [...sheet].flatMap(([name, prices]) => {
			const item = STORE_ITEMS[name];
			const price = prices[code];

			if (item === undefined || price === undefined) return [];

			const [defIndex, grants = defIndex, kit, stattrak] = item;

			const id =
				kit === undefined
					? {}
					: grants === MUSIC_KIT
						? { music_index: kit }
						: { sticker_id: kit };

			return [
				{
					defIndex,
					grants: {
						def_index: grants,
						...id,
						...(stattrak ? { stattrak: true as const } : {}),
					},
					price,
					maxQuantity: SINGLE.has(name) ? 1 : COMPANION_STORE_MAX_QUANTITY,
				},
			];
		}),
	};
}

const MUSIC_KIT = 1314;

/**
 * Entries the game sells one at a time: its purchase bar hides the quantity for "casket" and
 * "XpShopTicket*" (and for season passes and fan tokens, which the sheet's items here are not).
 */
const SINGLE = new Set(["casket", "XpShopTicket1"]);

const GRANTS = new Map(Object.values(STORE_ITEMS).map(([buy, grants = buy]) => [buy, grants]));

/** The def index of the item a purchase of store item `defIndex` creates. */
export const storeGrant = (defIndex: number) => GRANTS.get(defIndex) ?? defIndex;
