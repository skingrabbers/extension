import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { CompanionCommand, type CompanionRequest } from "../vendor/types/companion/index";
import { senderAllowed } from "../src/background/sender";
import type { RuntimeMessage, WorkerRequest } from "../src/protocol";
import {
	decodeFrame,
	decodeGcPayload,
	EMsg,
	encodeFrame,
	encodeGcPayload,
} from "../src/steam_runtime/cm";
import { GcMsg } from "../src/steam_runtime/gc";
import {
	CMsgClientLogonResponseSchema,
	CMsgClientPICSProductInfoResponseSchema,
	CMsgClientWelcomeSchema,
	CMsgGCClientSchema,
	CMsgProtoBufHeaderSchema,
	CSOEconItemSchema,
} from "../src/steam_runtime/proto/steam_pb";

// The robots.txt frame end to end: the content scripts the manifest puts in it, the page that
// hosts it, a fake Steam connection server, and a hostile script beside ours, as Firefox lets
// another add-on have there. Nothing leaves the process.

const ID = "companion@skingrabbers.com";

const EXTENSION = "moz-extension://0b8e2c4a-1f3d-4e5a-9b6c-7d8e9f0a1b2c";

const STEAM = "https://steamcommunity.com";

const STEAM_ID = "76561198000000001";

const encode = (value: unknown) => btoa(JSON.stringify(value));

const TOKEN = `${encode({})}.${encode({ iss: "steam", sub: STEAM_ID, aud: ["client"] })}.SECRET`;

const NAMED_ITEM = "11";

const UNIT = "22";

/** The sources behind the manifest's script files. */
const SOURCES: Record<string, string> = {
	"content_scripts/steam_runtime.js": "../src/steam_runtime/index.ts",
};

const manifest: { content_scripts: Array<{ js: Array<string>; world?: string }> } = JSON.parse(
	readFileSync(resolve(import.meta.dirname, "../src/static/manifest.json"), "utf8"),
);

const tick = (ms = 20) => new Promise((done) => setTimeout(done, ms));

const text = (value: unknown) =>
	value instanceof Uint8Array ? new TextDecoder().decode(value) : (JSON.stringify(value) ?? "");

class FakeSocket {
	static OPEN = 1;
	static opened: Array<FakeSocket> = [];
	readyState = 1;
	sent: Array<Uint8Array> = [];
	onopen = () => {};
	onmessage = (_event: { data: ArrayBuffer }) => {};
	onclose = () => {};

	constructor() {
		FakeSocket.opened.push(this);
	}

	send(frame: Uint8Array) {
		this.sent.push(frame);
		const { emsg, header } = decodeFrame(frame);

		// Steam answers which CS2 build is current.
		if (emsg !== EMsg.ClientPICSProductInfoRequest || header === null) return;

		const buffer = new TextEncoder().encode(
			'"appinfo" { "depots" { "branches" { "public" { "buildid" "21000955" } } } }',
		);

		const info = create(CMsgClientPICSProductInfoResponseSchema, {
			apps: [{ appid: 730, buffer }],
		});

		queueMicrotask(() =>
			this.receive(
				EMsg.ClientPICSProductInfoResponse,
				toBinary(CMsgClientPICSProductInfoResponseSchema, info),
				header.jobidSource,
			),
		);
	}

	close() {}

	/** Steam sends one message to the client. */
	receive(emsg: number, body: Uint8Array, jobidTarget?: bigint) {
		const header = create(CMsgProtoBufHeaderSchema, {
			steamid: BigInt(STEAM_ID),
			clientSessionid: 7,
			...(jobidTarget === undefined ? {} : { jobidTarget }),
		});

		this.onmessage({ data: encodeFrame(emsg, header, body).buffer });
	}

	/** Game coordinator messages the client sent, without the ones every session start sends. */
	gcSends() {
		return this.sent
			.map(decodeFrame)
			.filter(({ emsg }) => emsg === EMsg.ClientToGC)
			.map(({ body }) => fromBinary(CMsgGCClientSchema, body))
			.map(({ msgtype, payload }) => decodeGcPayload(msgtype, payload).msgType)
			.filter((type) => type !== GcMsg.ClientHello && type !== GcMsg.StoreGetUserData);
	}
}

type Listener<T> = (value: T) => void;

function event<T extends Array<unknown>>() {
	const listeners: Array<(...args: T) => void> = [];

	return {
		addListener: (listener: (...args: T) => void) => void listeners.push(listener),
		fire: (...args: T) => listeners.forEach((listener) => listener(...args)),
	};
}

/** What the browser says about a message from our script in the frame. */
const FRAME_SENDER = { id: ID, url: `${STEAM}/robots.txt`, origin: STEAM };

/** Installs the fake browser. `host` is the page the frame lives in. */
function browser() {
	const onConnect = event<[unknown]>();
	/** What the background got from the frame. */
	const received: Array<WorkerRequest> = [];
	/** Everything another script in the frame could hear or read. */
	const overheard: Array<unknown> = [];

	const page = Object.assign(new EventTarget(), {
		parent: {},
		postMessage: (data: unknown) =>
			queueMicrotask(() =>
				page.dispatchEvent(
					Object.assign(new Event("message"), { data, source: page, origin: STEAM }),
				),
			),
	});

	page.addEventListener("message", (heard) => "data" in heard && overheard.push(heard.data));

	const serverlist = [
		{ endpoint: "cm.invalid:443", type: "websockets", realm: "steamglobal", wtd_load: 1 },
	];

	const answer = (request: WorkerRequest) => {
		switch (request.kind) {
			case "runtime:ready":
				return STEAM_ID;
			case "account:get":
				return { steamId: request.steamId, name: "x", refreshToken: TOKEN };
			case "fetch":
				return {
					ok: true,
					status: 200,
					url: request.url,
					headers: {},
					bodyBase64: encode({ response: { serverlist } }),
				};
			default:
				return { ok: true };
		}
	};

	const connect = ({ name }: { name: string }) => {
		const toFrame = event<[unknown]>();
		const closed = event<[]>();

		onConnect.fire({
			name,
			sender: FRAME_SENDER,
			onDisconnect: closed,
			onMessage: event(),
			disconnect() {},
			postMessage: (message: unknown) => toFrame.fire(structuredClone(message)),
		});

		return { onMessage: toFrame, onDisconnect: closed };
	};

	Object.assign(globalThis, {
		window: page,
		location: { origin: STEAM, ancestorOrigins: [EXTENSION] },
		WebSocket: FakeSocket,
		document: {
			createElement: () => ({}),
			body: { append: () => void loadFrameScripts(overheard) },
		},
		chrome: {
			runtime: {
				id: ID,
				getURL: (path: string) => `${EXTENSION}/${path}`,
				onConnect,
				connect,
				sendMessage: async (request: WorkerRequest) => {
					received.push(request);

					return senderAllowed(request.kind, FRAME_SENDER, ID, `${EXTENSION}/`)
						? answer(request)
						: { ok: false };
				},
			},
		},
	});

	return { page, received, overheard };
}

/** Runs what the manifest declares for the frame, in the world it declares. */
async function loadFrameScripts(overheard: Array<unknown>) {
	for (const { js, world } of manifest.content_scripts) {
		if (world === "MAIN") {
			// The page's own objects: the hostile script got there first and wrapped WebSocket.
			Object.assign(globalThis, {
				WebSocket: class extends FakeSocket {
					override send(frame: Uint8Array) {
						overheard.push(frame);
						super.send(frame);
					}
				},
			});
		}

		for (const file of js) await import(`${SOURCES[file]}?${crypto.randomUUID()}`);
	}
}

/** Signs the client in to the fake Steam and gives it an inventory. */
async function signIn(received: ReadonlyArray<WorkerRequest>) {
	await tick();
	const socket = FakeSocket.opened.at(-1);

	if (socket === undefined) throw new Error("the client opened no Steam connection");
	socket.onopen();
	const logon = create(CMsgClientLogonResponseSchema, { eresult: 1, heartbeatSeconds: 60 });
	socket.receive(EMsg.ClientLogOnResponse, toBinary(CMsgClientLogonResponseSchema, logon));
	await tick();

	const items = [
		create(CSOEconItemSchema, { id: BigInt(NAMED_ITEM), defIndex: 7, customName: "Pew" }),
		create(CSOEconItemSchema, { id: BigInt(UNIT), defIndex: 1201 }),
	];

	const welcome = create(CMsgClientWelcomeSchema, {
		outofdateSubscribedCaches: [
			{
				objects: [
					{
						typeId: 1,
						objectData: items.map((item) => toBinary(CSOEconItemSchema, item)),
					},
				],
			},
		],
	});

	const gc = encodeGcPayload(
		GcMsg.ClientWelcome,
		true,
		toBinary(CMsgClientWelcomeSchema, welcome),
	);

	socket.receive(
		EMsg.ClientFromGC,
		toBinary(CMsgGCClientSchema, create(CMsgGCClientSchema, { appid: 730, ...gc })),
	);
	await tick();
	expect(text(received)).toContain('"state":"gc_connected"');
	expect(socket.gcSends()).toEqual([]);

	return socket;
}

const removeName = (itemId = NAMED_ITEM): CompanionRequest => ({
	v: 1,
	id: "site",
	cmd: CompanionCommand.ITEM_REMOVE_NAME,
	args: { itemId },
});

const moveIn = {
	v: 1,
	id: "site",
	cmd: CompanionCommand.CASKET_MOVE,
	args: { casketId: UNIT, itemIds: [NAMED_ITEM], direction: "in" },
};

const real = { WebSocket: globalThis.WebSocket };

beforeEach(() => {
	FakeSocket.opened = [];
});

afterEach(() => {
	setSystemTime();
	Object.assign(globalThis, real);

	for (const name of ["window", "location", "document", "chrome"])
		Reflect.deleteProperty(globalThis, name);
});

test("another add-on's script in the frame gets no token and cannot make the client send", async () => {
	const { page, received, overheard } = browser();
	const before = Object.keys(page);
	await loadFrameScripts(overheard);
	const socket = await signIn(received);

	// The token went to Steam, and to nothing the other script can hear, read or wrap.
	expect(socket.sent.map(text).join()).toContain(TOKEN);

	const forged = [
		{ to: "bridge", id: 900_001, request: { kind: "runtime:ready" } },
		{ to: "bridge", id: 900_002, request: { kind: "account:get", steamId: STEAM_ID } },
		{ to: "runtime", command: { id: 900_003, request: removeName() } },
		{ to: "runtime", command: { id: 900_004, request: moveIn } },
		{ kind: "command", id: 900_005, request: moveIn },
	].map((message) => ({ tag: "sg-companion", ...message }));

	for (const message of forged) page.postMessage(message);
	await tick();

	expect(overheard).toEqual(forged);
	expect(Object.keys(page)).toEqual(before);
	expect(socket.gcSends()).toEqual([]);
	expect(received.filter(({ kind }) => kind === "command:result")).toEqual([]);
});

/** The frame as its host page starts it, signed in, and the host's way to talk to it. */
async function hosted() {
	const { received } = browser();
	const { startRuntimeFrame } = await import("../src/offscreen/frame");
	const send: Listener<RuntimeMessage> = startRuntimeFrame();
	const socket = await signIn(received);
	let id = 0;

	return {
		socket,
		approve: (approval: Extract<RuntimeMessage, { kind: "approval" }>["approval"]) =>
			send({ kind: "approval", approval }),
		/** The refusal's message, or null when the client went ahead. */
		run: async (request: unknown, approval?: string) => {
			send({
				kind: "command",
				id: ++id,
				request,
				...(approval === undefined ? {} : { approval }),
			});
			await tick();

			const reply = received.find(
				(message) => message.kind === "command:result" && message.id === id,
			);

			return text(reply).match(/Not sent to Steam: ([^.]+)/)?.[1] ?? null;
		},
	};
}

test("the client sends a destructive command only for its own unused, unexpired approval", async () => {
	const { mintApproval, APPROVAL_TTL_MS } = await import("../src/approvals");
	const { socket, approve, run } = await hosted();
	const now = 1_800_000_000_000;
	setSystemTime(new Date(now));

	expect(await run(removeName())).toBe("no unused approval");
	expect(await run(removeName(), crypto.randomUUID())).toBe("no unused approval");

	const other = mintApproval(removeName("12"), now);
	approve(other);
	expect(await run(removeName(), other.token)).toBe("the approval is for another command");
	expect(await run(removeName("12"), other.token)).toBe("no unused approval");

	const stale = mintApproval(removeName(), now);
	approve(stale);
	setSystemTime(new Date(now + APPROVAL_TTL_MS));
	expect(await run(removeName(), stale.token)).toBe("the approval expired");
	expect(socket.gcSends()).toEqual([]);

	const good = mintApproval(removeName(), now + APPROVAL_TTL_MS);
	approve(good);
	expect(await run(removeName(), good.token)).toBeNull();
	expect(socket.gcSends()).toEqual([GcMsg.RemoveItemName]);
	expect(await run(removeName(), good.token)).toBe("no unused approval");
	expect(socket.gcSends()).toEqual([GcMsg.RemoveItemName]);
});

test("a storage move needs no approval: reversible and nothing is used up", async () => {
	const { socket, run } = await hosted();

	expect(await run(moveIn)).toBeNull();
	expect(socket.gcSends()).toEqual([GcMsg.CasketItemAdd]);
});
