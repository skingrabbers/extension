import { expect, test } from "bun:test";
import { create, toBinary } from "@bufbuild/protobuf";
import type { CompanionItem } from "../vendor/types/companion/index";
import {
	SteamClient,
	type SteamError,
	decodeFrame,
	decodeGcPayload,
	encodeFrame,
	encodeGcPayload,
	JOBID_NONE,
	parseVdf,
	publicBuildId,
	unpackMulti,
} from "../src/steam_runtime/cm";
import { Emitter } from "../src/steam_runtime/emitter";
import { Cs2Gc, GcMsg, SO_TYPE_KEYCHAIN_REMOVE_CHARGES } from "../src/steam_runtime/gc";
import {
	CMsgClientWelcomeSchema,
	CMsgGCClientVersionUpdatedSchema,
	CMsgGCItemCustomizationNotificationSchema,
	CMsgProtoBufHeaderSchema,
	CMsgSOMultipleObjectsSchema,
	CMsgSOSingleObjectSchema,
	CSOAccountKeychainRemoveToolChargesSchema,
	CSOEconItemAttributeSchema,
	CSOEconItemSchema,
	type CSOEconItemAttribute,
} from "../src/steam_runtime/proto/steam_pb";

const u32 = (value: number) => {
	const bytes = new Uint8Array(4);
	new DataView(bytes.buffer).setUint32(0, value, true);

	return bytes;
};

const u64 = (value: bigint) => {
	const bytes = new Uint8Array(8);
	new DataView(bytes.buffer).setBigUint64(0, value, true);

	return bytes;
};

const concat = (...parts: Array<Uint8Array | Array<number>>) =>
	Uint8Array.from(parts.flatMap((part) => [...part]));

const STEAM_ID = 0x0102030405060708n;

test("outgoing frames carry the proto flag, header length and Steam's header bytes", () => {
	const frame = encodeFrame(
		5452,
		create(CMsgProtoBufHeaderSchema, {
			steamid: STEAM_ID,
			clientSessionid: 300,
			routingAppid: 730,
			jobidSource: JOBID_NONE,
			jobidTarget: JOBID_NONE,
		}),
		Uint8Array.of(0xaa, 0xbb),
	);

	const header = concat(
		[0x09], // steamid, fixed64
		u64(STEAM_ID),
		[0x10, 0xac, 0x02], // client_sessionid = 300
		[0x18, 0xda, 0x05], // routing_appid = 730
		[0x51], // jobid_source, fixed64
		u64(JOBID_NONE),
		[0x59], // jobid_target, fixed64
		u64(JOBID_NONE),
	);

	expect(frame).toEqual(concat(u32(5452 + 0x80000000), u32(header.length), header, [0xaa, 0xbb]));
});

test("incoming frames decode the emsg, header and body; legacy frames skip 36 bytes", () => {
	const header = concat([0x09], u64(STEAM_ID), [0x10, 0x07, 0x68, 0x01]); // eresult 1
	const proto = decodeFrame(concat(u32(751 + 0x80000000), u32(header.length), header, [1, 2, 3]));

	expect(proto.emsg).toBe(751);
	expect(proto.header?.steamid).toBe(STEAM_ID);
	expect(proto.header?.clientSessionid).toBe(7);
	expect(proto.header?.eresult).toBe(1);
	expect(proto.body).toEqual(Uint8Array.of(1, 2, 3));

	const legacy = decodeFrame(concat(u32(1234), new Uint8Array(32), [9]));
	expect(legacy).toEqual({ emsg: 1234, header: null, body: Uint8Array.of(9) });

	expect(() => decodeFrame(concat(u32(751 + 0x80000000), u32(99), [0]))).toThrow();
});

test("Multi bodies split into frames, gunzipped when size_unzipped is set", () => {
	const first = Uint8Array.of(1, 2, 3);
	const second = Uint8Array.of(4);
	const packed = concat(u32(first.length), first, u32(second.length), second);

	const multi = (sizeUnzipped: number, body: Uint8Array) =>
		concat(
			sizeUnzipped > 0 ? [0x08, sizeUnzipped] : [],
			[0x12, body.length], // message_body; every test body is under 128 bytes
			body,
		);

	expect(unpackMulti(multi(0, packed))).toEqual([first, second]);
	expect(unpackMulti(multi(packed.length, Bun.gzipSync(packed)))).toEqual([first, second]);
	expect(() => unpackMulti(multi(0, concat(u32(50), [1])))).toThrow();
});

test("GC payloads: proto header for proto messages, 18-byte header for legacy ones", () => {
	const proto = encodeGcPayload(1094, true, Uint8Array.of(7));
	expect(proto.msgtype).toBe(1094 + 0x80000000);
	// header: jobid_source (field 10, fixed64) only
	expect(proto.payload).toEqual(
		concat(u32(1094 + 0x80000000), u32(9), [0x51], u64(JOBID_NONE), [7]),
	);

	const legacy = encodeGcPayload(1006, false, Uint8Array.of(7));
	expect(legacy).toEqual({
		msgtype: 1006,
		payload: concat([1, 0], u64(JOBID_NONE), u64(JOBID_NONE), [7]),
	});

	expect(decodeGcPayload(proto.msgtype, proto.payload)).toEqual({
		msgType: 1094,
		body: Uint8Array.of(7),
	});
	expect(decodeGcPayload(1006, legacy.payload)).toEqual({
		msgType: 1006,
		body: Uint8Array.of(7),
	});
});

class FakeSteam extends Emitter<{
	receivedFromGC: (appId: number, msgType: number, body: Uint8Array) => void;
	appLaunched: (appId: number) => void;
	appQuit: (appId: number) => void;
	disconnected: (eresult: number, message: string) => void;
	error: (error: Error) => void;
}> {
	sent: Array<{ msgType: number; body: Uint8Array }> = [];
	connected = true;

	sendToGC(_appId: number, msgType: number, _protobuf: boolean, body: Uint8Array) {
		this.sent.push({ msgType, body });

		return this.connected;
	}

	gc(msgType: number, body: Uint8Array) {
		this.emit("receivedFromGC", 730, msgType, body);
	}

	drop() {
		this.emit("disconnected", 3, "NoConnection");
	}
}

function setupGc() {
	const steam = new FakeSteam();
	// SAFETY: Cs2Gc only subscribes to the events FakeSteam emits and calls sendToGC.
	const gc = new Cs2Gc(steam as unknown as Pick<SteamClient, "on" | "sendToGC">);
	const log: Array<string> = [];
	gc.on("itemAcquired", (item) => log.push(`acquired ${item.id}`));
	gc.on("itemChanged", (before, after) =>
		log.push(`changed ${after.id} ${before.custom_name ?? "-"}>${after.custom_name ?? "-"}`),
	);
	gc.on("itemRemoved", (item) => log.push(`removed ${item.id}`));

	return { steam, gc, log };
}

const attr = (defIndex: number, valueBytes: Uint8Array) =>
	create(CSOEconItemAttributeSchema, { defIndex, valueBytes });

const f32 = (value: number) => {
	const bytes = new Uint8Array(4);
	new DataView(bytes.buffer).setFloat32(0, value, true);

	return bytes;
};

const itemBytes = (id: bigint, attribute: Array<CSOEconItemAttribute> = [], customName = "") =>
	toBinary(
		CSOEconItemSchema,
		create(CSOEconItemSchema, {
			id,
			defIndex: 7,
			inventory: 3,
			quality: 4,
			origin: 8,
			rarity: 5,
			customName,
			attribute,
		}),
	);

const welcome = (version: bigint, objectData: Array<Uint8Array>) =>
	toBinary(
		CMsgClientWelcomeSchema,
		create(CMsgClientWelcomeSchema, {
			outofdateSubscribedCaches: [{ version, objects: [{ typeId: 1, objectData }] }],
		}),
	);

const single = (version: bigint, data: Uint8Array) =>
	toBinary(
		CMsgSOSingleObjectSchema,
		create(CMsgSOSingleObjectSchema, { typeId: 1, objectData: data, version }),
	);

test("welcome decodes the inventory into contract items", () => {
	const { steam, gc } = setupGc();
	let connected = 0;
	gc.on("connectedToGC", () => connected++);

	steam.gc(
		GcMsg.ClientWelcome,
		welcome(10n, [
			itemBytes(18446744073709551615n, [
				attr(272, u32(0x0000_0002)), // casket id low
				attr(273, u32(0x0000_0001)), // casket id high
				attr(111, concat([0, 0], new TextEncoder().encode("Ünit"))),
				attr(6, f32(44)),
				attr(7, f32(661.9)),
				attr(8, f32(0.25)),
				attr(75, u32(1_700_000_000)),
				attr(113, u32(5)), // sticker 0 id
				attr(114, f32(0.5)), // sticker 0 wear
				attr(290, u32(3)), // sticker 0 occupies slot 3
				attr(117, u32(6)), // sticker 1 id, no wear, slot 1
			]),
			Uint8Array.of(0xff), // undecodable: skipped
			itemBytes(1201n, [], "kept"),
		]),
	);

	expect(connected).toBe(1);
	expect(gc.haveGCSession).toBe(true);
	expect(gc.inventory).toEqual([
		{
			id: "18446744073709551615",
			def_index: 7,
			paint_index: 44,
			paint_seed: 661,
			paint_wear: 0.25,
			rarity: 5,
			quality: 4,
			origin: 8,
			position: 3,
			flags: 0,
			custom_name: "Ünit",
			casket_id: String(0x1_0000_0002),
			tradable_after: "2023-11-14T22:13:20.000Z",
			stickers: [
				{ slot: 3, storage_slot: 0, sticker_id: 5, wear: 0.5 },
				{ slot: 1, storage_slot: 1, sticker_id: 6 },
			],
			keychains: [],
		},
		{
			id: "1201",
			def_index: 7,
			rarity: 5,
			quality: 4,
			origin: 8,
			position: 3,
			flags: 0,
			custom_name: "kept",
			stickers: [],
			keychains: [],
		},
	] satisfies Array<CompanionItem>);
});

test("stickers carry placement; a charm decodes from keychain slot 0", () => {
	const { steam, gc } = setupGc();

	steam.gc(
		GcMsg.ClientWelcome,
		welcome(1n, [
			itemBytes(1n, [
				attr(117, u32(5)), // sticker slot 1 id
				attr(118, f32(0.25)), // wear
				attr(119, f32(1.5)), // scale
				attr(120, f32(-30)), // rotation
				attr(280, f32(0.125)), // slot 1 offset x
				attr(281, f32(-0.0625)), // slot 1 offset y
				attr(291, u32(4)), // slot 1 schema
				attr(299, u32(36)), // keychain slot 0 id
				attr(300, f32(2.5)),
				attr(301, f32(-1)),
				attr(302, f32(0.5)),
				attr(306, u32(77_777)), // seed
			]),
		]),
	);

	expect(gc.inventory[0]?.stickers).toEqual([
		{
			slot: 4,
			storage_slot: 1,
			sticker_id: 5,
			wear: 0.25,
			scale: 1.5,
			rotation: -30,
			offset_x: 0.125,
			offset_y: -0.0625,
		},
	]);
	expect(gc.inventory[0]?.keychains).toEqual([
		{ slot: 0, sticker_id: 36, pattern: 77_777, offset_x: 2.5, offset_y: -1, offset_z: 0.5 },
	]);
});

test("charm detachment charges come from their SO; welcome and version updates are reported", () => {
	const { steam, gc } = setupGc();
	const seen: Array<string> = [];
	gc.on("keychainRemoveChargesChanged", (charges) => seen.push(`charges ${charges}`));
	gc.on("welcomeVersion", (version) => seen.push(`welcome ${version}`));
	gc.on("clientVersionUpdated", (version) => seen.push(`updated ${version}`));

	const charges = (value: number) =>
		toBinary(
			CSOAccountKeychainRemoveToolChargesSchema,
			create(CSOAccountKeychainRemoveToolChargesSchema, { charges: value }),
		);

	steam.gc(
		GcMsg.ClientWelcome,
		toBinary(
			CMsgClientWelcomeSchema,
			create(CMsgClientWelcomeSchema, {
				version: 2000955,
				outofdateSubscribedCaches: [
					{
						version: 1n,
						objects: [
							{ typeId: 1, objectData: [itemBytes(1n)] },
							{ typeId: SO_TYPE_KEYCHAIN_REMOVE_CHARGES, objectData: [charges(3)] },
						],
					},
				],
			}),
		),
	);
	expect(gc.keychainRemoveCharges).toBe(3);

	const so = (msgType: number, data: Uint8Array) =>
		steam.gc(
			msgType,
			toBinary(
				CMsgSOSingleObjectSchema,
				create(CMsgSOSingleObjectSchema, {
					typeId: SO_TYPE_KEYCHAIN_REMOVE_CHARGES,
					objectData: data,
					version: 2n,
				}),
			),
		);

	so(GcMsg.SO_Update, charges(2));
	so(GcMsg.SO_Update, charges(2));
	so(GcMsg.SO_Destroy, charges(2));
	steam.gc(
		GcMsg.ClientVersionUpdated,
		toBinary(
			CMsgGCClientVersionUpdatedSchema,
			create(CMsgGCClientVersionUpdatedSchema, { clientVersion: 2000960 }),
		),
	);

	expect(seen).toEqual([
		"welcome 2000955",
		"charges 3",
		"charges 2",
		"charges 0",
		"updated 2000960",
	]);
	expect(gc.inventory.map((item) => item.id)).toEqual(["1"]);
});

test("SO messages apply in version order and ignore stale or replayed ones", () => {
	const { steam, gc, log } = setupGc();
	steam.gc(GcMsg.ClientWelcome, welcome(10n, [itemBytes(1n)]));

	steam.gc(GcMsg.SO_Update, single(10n, itemBytes(1n, [], "old snapshot"))); // ≤ snapshot
	steam.gc(GcMsg.SO_Update, single(11n, itemBytes(1n, [], "a")));
	steam.gc(GcMsg.SO_Update, single(11n, itemBytes(1n, [], "replay")));
	steam.gc(GcMsg.SO_Update, single(12n, itemBytes(1n, [], "a"))); // no visible change
	steam.gc(GcMsg.SO_Create, single(13n, itemBytes(1n, [], "b"))); // known id: an update
	steam.gc(GcMsg.SO_Create, single(14n, itemBytes(2n)));
	steam.gc(GcMsg.SO_Destroy, single(15n, itemBytes(2n)));
	steam.gc(GcMsg.SO_Create, single(14n, itemBytes(2n))); // must not resurrect
	steam.gc(
		GcMsg.SO_UpdateMultiple,
		toBinary(
			CMsgSOMultipleObjectsSchema,
			create(CMsgSOMultipleObjectsSchema, {
				version: 20n,
				objectsModified: [
					{ typeId: 1, objectData: itemBytes(1n, [], "c") },
					{ typeId: 1, objectData: itemBytes(3n) },
				],
			}),
		),
	);

	expect(log).toEqual([
		"changed 1 ->a",
		"changed 1 a>b",
		"acquired 2",
		"removed 2",
		"changed 1 b>c",
		"acquired 3",
	]);
	expect(gc.inventory.map((item) => item.id)).toEqual(["1", "3"]);
});

test("a casket load resolves on its notification; a failed one may be asked for again", async () => {
	const { steam, gc } = setupGc();
	// Two storage units (def_index 1201) each claiming one stored item.

	const unit = (id: bigint) =>
		toBinary(
			CSOEconItemSchema,
			create(CSOEconItemSchema, { id, defIndex: 1201, attribute: [attr(270, u32(1))] }),
		);

	steam.gc(GcMsg.ClientWelcome, welcome(1n, [unit(100n), unit(200n)]));
	// The game asks for the store's price sheet after every welcome, and so do we.
	expect(steam.sent.splice(0).map(({ msgType }) => msgType)).toEqual([GcMsg.StoreGetUserData]);

	const loading = gc.getCasketContents("100");
	expect(steam.sent.map(({ msgType }) => msgType)).toEqual([GcMsg.CasketItemLoadContents]);
	steam.gc(GcMsg.SO_Create, single(2n, itemBytes(5n, [attr(272, u32(100)), attr(273, u32(0))])));
	steam.gc(
		GcMsg.ItemCustomizationNotification,
		toBinary(
			CMsgGCItemCustomizationNotificationSchema,
			create(CMsgGCItemCustomizationNotificationSchema, { itemId: [100n], request: 1012 }),
		),
	);
	expect((await loading).map((item) => item.id)).toEqual(["5"]);

	// Not logged on: nothing reached the GC, so the next call may send.
	steam.connected = false;
	await expect(gc.getCasketContents("200")).rejects.toMatchObject({ code: "NOT_CONNECTED" });
	steam.connected = true;
	const unanswered = gc.getCasketContents("200");
	expect(steam.sent).toHaveLength(3);

	// A load only reads, so one that was never answered may be sent again.
	steam.drop();
	await expect(unanswered).rejects.toMatchObject({ code: "DISCONNECTED" });
	const again = gc.getCasketContents("200");
	expect(steam.sent).toHaveLength(4);
	steam.drop();
	await expect(again).rejects.toMatchObject({ code: "DISCONNECTED" });
});

test("a malformed stored refresh token fails as refused credentials without connecting", async () => {
	const posted: Array<unknown> = [];
	// The runtime logs through the background; capture instead.
	Object.assign(globalThis, {
		chrome: { runtime: { sendMessage: async (message: unknown) => posted.push(message) } },
	});
	const client = new SteamClient();
	const failed = new Promise<SteamError>((resolve) => client.on("error", resolve));
	const token = `x.${btoa(JSON.stringify({ sub: "1", ip_subject: "203.0.113.9" }))}`;

	client.logOn({ refreshToken: token });

	expect((await failed).eresult).toBe(5);
	expect(client.steamID).toBeNull();
	// Only the log line went out: no CM list fetch, and no token claims in the log.
	expect(posted).toHaveLength(1);
	expect(JSON.stringify(posted)).not.toContain("203.0.113.9");
});

test("a new logon forgets the previous account's profile name", async () => {
	Object.assign(globalThis, {
		chrome: { runtime: { sendMessage: async () => null } },
	});
	const client = new SteamClient();
	client.accountInfo = { name: "previous account" };
	const failed = new Promise((resolve) => client.on("error", resolve));

	client.logOn({
		refreshToken: `x.${btoa(JSON.stringify({ sub: "1", ip_subject: "203.0.113.9" }))}`,
	});
	await failed;

	expect(client.accountInfo).toBeNull();
});

test("PICS app info: the public branch build id, or null", () => {
	const info = `"appinfo"
{
	"appid"		"730"
	// a comment
	"depots"
	{
		"branches"
		{
			"public"
			{
				"buildid"		"21000955"
				"description"	"say \\"hi\\" {}"
			}
			"beta" { "buildid" "1" }
		}
	}
}
\0`;

	expect(publicBuildId(info)).toBe(21_000_955);
	expect(parseVdf(info)).toMatchObject({
		appinfo: { depots: { branches: { public: { description: 'say "hi" {}' } } } },
	});
	expect(publicBuildId(`"appinfo" { "depots" { } }`)).toBeNull();
	expect(publicBuildId("")).toBeNull();
});
