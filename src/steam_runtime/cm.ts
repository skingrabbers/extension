import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { Option, Schema } from "effect";
import { Emitter } from "./emitter";
import { gunzip, sha1Hex } from "./page_free";
import {
	type CMsgClientLogon,
	CMsgClientAccountInfoSchema,
	CMsgClientGamesPlayedSchema,
	CMsgClientHeartBeatSchema,
	CMsgClientLoggedOffSchema,
	CMsgClientLogOffSchema,
	CMsgClientLogonResponseSchema,
	CMsgClientLogonSchema,
	CMsgClientPICSProductInfoRequestSchema,
	CMsgClientPICSProductInfoResponseSchema,
	CMsgClientPlayingSessionStateSchema,
	CMsgClientWalletInfoUpdateSchema,
	CMsgGCClientSchema,
	CMsgMultiSchema,
	type CMsgProtoBufHeader,
	CMsgProtoBufHeaderSchema,
} from "./proto/steam_pb";
import { DEV, log, relayFetch, trace } from "./relay";
import { decodeMicroTxnAuthRequest, type MicroTxnAuthRequest } from "./store";

// A browser-native port of the slice of steam-user 5.3.0 the companion uses, with the options it
// ran under: webCompatibilityMode (WebSocket CMs on :443), autoRelogin off, no data directory,
// no refresh token renewal. Message ids, fields, sequencing and timeouts follow its
// components/02-connection.js, 03-messages.js, 09-logon.js, account.js, apps.js and
// gamecoordinator.js.

export const EMsg = {
	Multi: 1,
	ClientHeartBeat: 703,
	ClientLogOff: 706,
	ClientLogOnResponse: 751,
	ClientLoggedOff: 757,
	ClientAccountInfo: 768,
	ClientGamesPlayedWithDataBlob: 5410,
	ClientToGC: 5452,
	ClientFromGC: 5453,
	/** Legacy (not protobuf) message; its body is binary KeyValues. */
	ClientMicroTxnAuthRequest: 5504,
	ClientLogon: 5514,
	ClientWalletInfoUpdate: 5528,
	ClientPICSProductInfoRequest: 8903,
	ClientPICSProductInfoResponse: 8904,
	ClientPlayingSessionState: 9600,
} as const;

/** steam-user waits up to an hour for product info; one app's info is small, so less will do. */
const PICS_TIMEOUT_MS = 30_000;

type Vdf = { [key: string]: string | Vdf };

/**
 * Text KeyValues (the PICS app info buffer), as steam-user's `vdf` package reads it: quoted or
 * bare tokens, `{}` nesting, `//` comments, backslash escapes. Later duplicate keys win.
 */
export function parseVdf(text: string): Vdf {
	const tokens = text.matchAll(/"((?:\\.|[^"\\])*)"|([{}])|\/\/[^\n]*|([^\s{}"]+)/g);
	const root: Vdf = {};
	const stack: Array<Vdf> = [root];
	let key: string | null = null;

	for (const [, quoted, brace, bare] of tokens) {
		const top = stack.at(-1);

		if (top === undefined) break;

		if (brace === "{") {
			const child: Vdf = {};

			if (key !== null) top[key] = child;
			stack.push(child);
			key = null;
		} else if (brace === "}") {
			if (stack.length > 1) stack.pop();
			key = null;
		} else {
			const value =
				quoted?.replace(/\\(.)/g, (_, char: string) =>
					char === "n" ? "\n" : char === "t" ? "\t" : char,
				) ?? bare;

			// A comment token matches neither group.
			if (value === undefined) continue;

			if (key === null) key = value;
			else {
				top[key] = value;
				key = null;
			}
		}
	}

	return root;
}

const PublicBuild = Schema.Struct({
	appinfo: Schema.Struct({
		depots: Schema.Struct({
			branches: Schema.Struct({
				public: Schema.Struct({ buildid: Schema.String.check(Schema.isPattern(/^\d+$/)) }),
			}),
		}),
	}),
});

const decodePublicBuild = Schema.decodeUnknownOption(PublicBuild);

/** `appinfo.depots.branches.public.buildid` of one app's PICS info, or null. */
export function publicBuildId(appInfoText: string): number | null {
	return Option.match(decodePublicBuild(parseVdf(appInfoText.replace(/\0$/, ""))), {
		onNone: () => null,
		onSome: (info) => Number(info.appinfo.depots.branches.public.buildid),
	});
}

export const PROTO_MASK = 0x80000000;

export const JOBID_NONE = 0xffff_ffff_ffff_ffffn;

const EResult = {
	OK: 1,
	Fail: 2,
	NoConnection: 3,
	InvalidPassword: 5,
	ServiceUnavailable: 20,
	TryAnotherCM: 48,
	BadResponse: 76,
} as const;

const PROTOCOL_VERSION = 65580;

/** EOSType.LinuxUnknown (-203) as uint32: steam-user's getOsType() for a non-Node platform. */
const OS_LINUX_UNKNOWN = -203 >>> 0;

/** Public universe, anonymous user type, instance 0, account 0. */
const ANON_STEAM_ID = (1n << 56n) | (4n << 52n);

const CM_LIST_URL =
	"https://api.steampowered.com/ISteamDirectory/GetCMListForConnect/v0001/?format=json&cellid=0&cmtype=websockets";

const CM_LIST_TTL_MS = 300_000;

const CM_DISQUALIFY_MS = 120_000;

const CM_LIST_ATTEMPTS = 10;

const LOGON_RESPONSE_TIMEOUT_MS = 5_000;

const LOGOFF_TIMEOUT_MS = 4_000;

const CONNECT_TIMEOUT_MIN_MS = 1_000;

const CONNECT_TIMEOUT_MAX_MS = 10_000;

const RELOG_MIN_MS = 1_000;

const RELOG_MAX_MS = 60_000;

const CLOSED_DURING_LOGON_LIMIT = 5;

const CmServer = Schema.Struct({
	endpoint: Schema.String,
	type: Schema.String,
	realm: Schema.String,
	wtd_load: Schema.Number,
});

type CmServer = typeof CmServer.Type;

const decodeCmList = Schema.decodeUnknownSync(
	Schema.Struct({ response: Schema.Struct({ serverlist: Schema.Array(CmServer) }) }),
);

/** One CM frame: header plus body bytes. */
export function encodeFrame(emsg: number, header: CMsgProtoBufHeader, body: Uint8Array) {
	const head = toBinary(CMsgProtoBufHeaderSchema, header);
	const frame = new Uint8Array(8 + head.length + body.length);
	const view = new DataView(frame.buffer);
	view.setUint32(0, (emsg | PROTO_MASK) >>> 0, true);
	view.setUint32(4, head.length, true);
	frame.set(head, 8);
	frame.set(body, 8 + head.length);

	return frame;
}

/** Non-protobuf frames carry a 36-byte extended header, which nothing here reads. */
export function decodeFrame(frame: Uint8Array) {
	const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
	const raw = view.getUint32(0, true);
	const emsg = (raw & ~PROTO_MASK) >>> 0;

	if ((raw & PROTO_MASK) === 0) return { emsg, header: null, body: frame.subarray(36) };
	const length = view.getUint32(4, true);

	if (8 + length > frame.length) throw new RangeError(`header overruns ${frame.length} bytes`);

	return {
		emsg,
		header: fromBinary(CMsgProtoBufHeaderSchema, frame.subarray(8, 8 + length)),
		body: frame.subarray(8 + length),
	};
}

/** The frames inside a Multi body, gunzipped when Steam compressed them. */
export function unpackMulti(body: Uint8Array) {
	const multi = fromBinary(CMsgMultiSchema, body);
	const payload = multi.sizeUnzipped > 0 ? gunzip(multi.messageBody) : multi.messageBody;
	const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
	const frames: Array<Uint8Array> = [];

	for (let at = 0; at < payload.length;) {
		const size = view.getUint32(at, true);

		if (at + 4 + size > payload.length) throw new RangeError("multi frame overruns its body");
		frames.push(payload.subarray(at + 4, at + 4 + size));
		at += 4 + size;
	}

	return frames;
}

/**
 * The GC payload inside ClientToGC: a protobuf header, or the 18-byte legacy one. `jobId` is the
 * source job id; the GC ignores a store purchase finalize without one (tested live 2026-12-19).
 */
export function encodeGcPayload(
	msgType: number,
	protobuf: boolean,
	body: Uint8Array,
	jobId = JOBID_NONE,
) {
	if (!protobuf) {
		const payload = new Uint8Array(18 + body.length);
		const view = new DataView(payload.buffer);
		view.setUint16(0, 1, true);
		view.setBigUint64(2, JOBID_NONE, true);
		view.setBigUint64(10, jobId, true);
		payload.set(body, 18);

		return { msgtype: msgType, payload };
	}

	const head = toBinary(
		CMsgProtoBufHeaderSchema,
		create(CMsgProtoBufHeaderSchema, { jobidSource: jobId }),
	);

	const payload = new Uint8Array(8 + head.length + body.length);
	const view = new DataView(payload.buffer);
	const msgtype = (msgType | PROTO_MASK) >>> 0;
	view.setUint32(0, msgtype, true);
	view.setInt32(4, head.length, true);
	payload.set(head, 8);
	payload.set(body, 8 + head.length);

	return { msgtype, payload };
}

export function decodeGcPayload(msgtype: number, payload: Uint8Array) {
	const msgType = (msgtype & ~PROTO_MASK) >>> 0;

	if ((msgtype & PROTO_MASK) === 0) return { msgType, body: payload.subarray(18) };

	const length = new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getInt32(
		4,
		true,
	);

	return { msgType, body: payload.subarray(8 + length) };
}

export class SteamError extends Error {
	readonly eresult: number | undefined;

	constructor(message: string, eresult?: number) {
		super(message);
		this.eresult = eresult;
	}
}

export type LogOnDetails = { refreshToken: string } | { anonymous: true };

const decodeJwtPayload = Schema.decodeUnknownSync(
	Schema.Struct({
		sub: Schema.String,
		iss: Schema.optionalKey(Schema.String),
		// Upstream calls `.includes("client")` on either form.
		aud: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
	}),
);

/**
 * A Steam JWT's claims; no signature check, which only Steam can do. Failures carry a fixed
 * message: decode errors would quote claims such as `ip_subject` into the Diagnostics log.
 */
export function jwtPayload(token: string) {
	const parts = token.split(".");

	try {
		if (parts.length !== 3 || parts[1] === undefined) throw new Error();

		return decodeJwtPayload(JSON.parse(atob(parts[1].replace(/-/g, "+").replace(/_/g, "/"))));
	} catch {
		throw new Error("Invalid JWT");
	}
}

/** The SteamID a refresh token belongs to, after steam-user's checks for a client token. */
function refreshTokenSteamId(token: string) {
	const decoded = jwtPayload(token);

	if (decoded.iss !== "steam") throw new Error("refreshToken is not a Steam refresh token");

	if (!(decoded.aud ?? []).includes("client")) {
		throw new Error("This refreshToken is not valid for logging in to the Steam client");
	}

	return decoded.sub;
}

/** steam-user's AccountNameGenerated machine ID: a binary KV of three SHA-1 hex digests. */
export function machineId(identifier: string) {
	const [bb3, ff2, b33] = ["BB3", "FF2", "3B3"].map((key) =>
		sha1Hex(`SteamUser Hash ${key} ${identifier}`),
	);

	return new TextEncoder().encode(
		`\0MessageObject\0\x01BB3\0${bb3}\0\x01FF2\0${ff2}\0\x013B3\0${b33}\0\x08\x08`,
	);
}

async function buildLogon(
	details: LogOnDetails,
): Promise<{ steamId: bigint; message: CMsgClientLogon }> {
	if ("anonymous" in details) {
		return {
			steamId: ANON_STEAM_ID,
			message: create(CMsgClientLogonSchema, {
				protocolVersion: PROTOCOL_VERSION,
				shouldRememberPassword: false,
				obfuscatedPrivateIp: { ip: { case: "v4", value: 0 } },
				supportsRateLimitResponse: false,
				machineName: "",
				clientLanguage: "",
				clientOsType: OS_LINUX_UNKNOWN,
				anonUserTargetAccountName: "anonymous",
				chatMode: 2,
			}),
		};
	}

	const steamId = refreshTokenSteamId(details.refreshToken);

	return {
		steamId: BigInt(steamId),
		message: create(CMsgClientLogonSchema, {
			protocolVersion: PROTOCOL_VERSION,
			shouldRememberPassword: true,
			obfuscatedPrivateIp: { ip: { case: "v4", value: 0 } },
			supportsRateLimitResponse: true,
			machineName: "",
			clientLanguage: "english",
			clientOsType: OS_LINUX_UNKNOWN,
			chatMode: 2,
			accessToken: details.refreshToken,
			machineId: machineId(steamId),
		}),
	};
}

type Timeout = ReturnType<typeof setTimeout>;

type ClientEvents = {
	loggedOn: () => void;
	accountInfo: (name: string) => void;
	playingState: (blocked: boolean, playingApp: number) => void;
	disconnected: (eresult: number, message: string) => void;
	error: (error: SteamError) => void;
	appLaunched: (appId: number) => void;
	appQuit: (appId: number) => void;
	receivedFromGC: (appId: number, msgType: number, body: Uint8Array) => void;
	/** Steam asks to authorize a store purchase; null when its KeyValues did not decode. */
	microTxnAuthRequest: (request: MicroTxnAuthRequest | null) => void;
};

/** The account's Steam wallet: balance in hundredths of `currency` (an ECurrencyCode). */
export type SteamWallet = { hasWallet: boolean; currency: number; balance: number };

/** One Steam client connection: logon, heartbeat, games played and GC routing. */
export class SteamClient extends Emitter<ClientEvents> {
	/** Set once a CM accepts the logon; null while connecting and after logoff. */
	steamID: string | null = null;
	accountInfo: { name: string } | null = null;
	/** From k_EMsgClientWalletInfoUpdate, which Steam sends after logon; null until then. */
	wallet: SteamWallet | null = null;
	#tempSteamId: bigint | null = null;
	#sessionId = 0;
	#logon: CMsgClientLogon | null = null;
	#socket: WebSocket | null = null;
	#lastCm: CmServer | null = null;
	#connecting = false;
	#loggingOff = false;
	/** Bumped whenever a connection attempt ends, so an in-flight await can tell it is stale. */
	#generation = 0;
	#connectTimeoutMs = CONNECT_TIMEOUT_MIN_MS;
	#cmList: { at: number; servers: ReadonlyArray<CmServer> } | null = null;
	#cmListAttempts = 0;
	#disqualified = new Map<string, number>();
	#playing: Array<number> = [];
	#incoming: Promise<void> = Promise.resolve();
	#timers: Record<"connect" | "logonResponse" | "retry" | "heartbeat", Timeout | undefined> = {
		connect: undefined,
		logonResponse: undefined,
		retry: undefined,
		heartbeat: undefined,
	};
	#closedDuringLogon = 0;
	#relog: { lastMs: number; timer: Timeout | undefined } = { lastMs: 0, timer: undefined };
	/** Pending CM jobs by their source job id; steam-user's `_jobs`. */
	#jobs = new Map<bigint, (body: Uint8Array) => void>();
	#lastJobId = 0n;

	/** Starts a logon; the outcome arrives as `loggedOn` or `error`. */
	logOn(details: LogOnDetails) {
		// steam-user also defers a tick, so a logOn from an error handler sees steamID cleared.
		queueMicrotask(() => void this.#start(details));
	}

	/** Logs off gracefully; `disconnected` follows. Also abandons a logon in progress. */
	logOff() {
		this.#disconnect(false);
	}

	gamesPlayed(apps: ReadonlyArray<number>) {
		this.#send(
			EMsg.ClientGamesPlayedWithDataBlob,
			toBinary(
				CMsgClientGamesPlayedSchema,
				create(CMsgClientGamesPlayedSchema, {
					gamesPlayed: apps.map((app) => ({ gameId: BigInt(app) })),
				}),
			),
		);

		for (const app of apps) if (!this.#playing.includes(app)) this.emit("appLaunched", app);

		for (const app of this.#playing) if (!apps.includes(app)) this.emit("appQuit", app);
		this.#playing = [...apps];
	}

	/** False when not logged on, like node-cs2's `_send`. `withJob` sends a fresh source job id. */
	sendToGC(appId: number, msgType: number, protobuf: boolean, body: Uint8Array, withJob = false) {
		if (this.steamID === null) return false;

		const { msgtype, payload } = encodeGcPayload(
			msgType,
			protobuf,
			body,
			withJob ? ++this.#lastJobId : JOBID_NONE,
		);

		if (DEV) trace(`GC send ${msgType} (${body.length} bytes)`);
		this.#send(
			EMsg.ClientToGC,
			toBinary(
				CMsgGCClientSchema,
				create(CMsgGCClientSchema, { appid: appId, msgtype, payload }),
			),
			appId,
		);

		return true;
	}

	/**
	 * The public branch build id of an app from Steam's PICS product info (steam-user
	 * `getProductInfo`, read-only). Null when not logged on, unknown, or no answer in time.
	 */
	getPublicBuildId(appId: number): Promise<number | null> {
		if (this.steamID === null) return Promise.resolve(null);
		const jobId = ++this.#lastJobId;

		return new Promise((resolve) => {
			let build: number | null = null;

			const finish = () => {
				clearTimeout(timer);
				this.#jobs.delete(jobId);
				resolve(build);
			};

			const timer = setTimeout(finish, PICS_TIMEOUT_MS);

			// Steam may split one answer over several responses; the last has no response_pending.
			this.#jobs.set(jobId, (body) => {
				const response = fromBinary(CMsgClientPICSProductInfoResponseSchema, body);

				for (const app of response.apps) {
					if (app.appid === appId)
						build = publicBuildId(new TextDecoder().decode(app.buffer));
				}

				if (!response.responsePending) finish();
			});

			this.#send(
				EMsg.ClientPICSProductInfoRequest,
				toBinary(
					CMsgClientPICSProductInfoRequestSchema,
					create(CMsgClientPICSProductInfoRequestSchema, { apps: [{ appid: appId }] }),
				),
				undefined,
				jobId,
			);
		});
	}

	async #start(details: LogOnDetails) {
		if (this.steamID !== null || this.#connecting) {
			log("error", "logOn while already logged on or connecting");

			return;
		}

		this.#cancelReconnectTimers();
		this.#initProperties();
		this.#closedDuringLogon = 0;
		this.#connecting = true;
		this.#loggingOff = false;
		const generation = this.#generation;

		try {
			const { steamId, message } = await buildLogon(details);

			if (generation !== this.#generation) return;
			this.#tempSteamId = steamId;
			this.#logon = message;
		} catch (error) {
			// steam-user throws here. Report it as a refused token so the session revokes it and
			// the user adds the account again. Every message here is fixed text, never claims.
			this.#connecting = false;
			log("error", `logOn: ${error instanceof Error ? error.message : "failed"}`);
			queueMicrotask(() =>
				this.emit(
					"error",
					new SteamError("Invalid refresh token", EResult.InvalidPassword),
				),
			);

			return;
		}

		void this.#connect();
	}

	/** A queued relog with the same logon details (steam-user `logOn(true)`). */
	#relogNow() {
		if (this.steamID !== null || this.#connecting || this.#logon === null) return;
		this.#cancelReconnectTimers();
		this.#initProperties();
		this.#connecting = true;
		void this.#connect();
	}

	#initProperties() {
		this.#generation++;
		this.#sessionId = 0;
		this.wallet = null;
		// The next account's ClientAccountInfo refills it; until then no profile name beats a stale one.
		this.accountInfo = null;
		this.#playing = [];
		this.#cmListAttempts = 0;
	}

	async #connect() {
		const generation = this.#generation;
		let servers: ReadonlyArray<CmServer>;

		try {
			servers = await this.#servers();
		} catch (error) {
			if (generation !== this.#generation) return;

			if (++this.#cmListAttempts >= CM_LIST_ATTEMPTS) {
				this.#cleanupClosed();
				this.emit("error", new SteamError(String(error)));
			} else {
				this.#timers.retry = setTimeout(() => void this.#connect(), 1000);
			}

			return;
		}

		if (generation !== this.#generation) return;
		const now = Date.now();

		let candidates = servers.filter(
			(server) =>
				server.realm === "steamglobal" &&
				server.type === "websockets" &&
				server.endpoint.endsWith(":443"),
		);

		if (candidates.length === 0) {
			this.#cleanupClosed();
			this.emit("error", new SteamError("No Steam servers available"));

			return;
		}

		const usable = candidates.filter(
			(server) => (this.#disqualified.get(server.endpoint) ?? 0) <= now,
		);

		if (usable.length === 0) this.#disqualified.clear();
		else candidates = usable;
		const best = [...candidates].sort((a, b) => a.wtd_load - b.wtd_load).slice(0, 5);
		const server = best[Math.floor(Math.random() * best.length)];

		if (server !== undefined) this.#open(server);
	}

	async #servers() {
		if (this.#cmList !== null && Date.now() - this.#cmList.at < CM_LIST_TTL_MS) {
			return this.#cmList.servers;
		}

		const response = await relayFetch({ method: "GET", url: CM_LIST_URL, headers: {} });

		if (response.status !== 200) throw new Error(`HTTP error ${response.status}`);

		const servers = decodeCmList(JSON.parse(new TextDecoder().decode(response.body))).response
			.serverlist;

		this.#cmList = { at: Date.now(), servers };

		return servers;
	}

	#open(server: CmServer) {
		this.#lastCm = server;
		const socket = new WebSocket(`wss://${server.endpoint}/cmsocket/`);
		socket.binaryType = "arraybuffer";
		this.#socket = socket;

		this.#timers.connect = setTimeout(() => {
			if (socket !== this.#socket) return;
			this.#socket = null;
			socket.close();
			this.#connectTimeoutMs = Math.min(this.#connectTimeoutMs * 2, CONNECT_TIMEOUT_MAX_MS);
			void this.#connect();
		}, this.#connectTimeoutMs);

		socket.onopen = () => {
			if (socket !== this.#socket) return;
			clearTimeout(this.#timers.connect);
			this.#sendLogOn();
		};

		socket.onmessage = (event: MessageEvent<ArrayBuffer>) =>
			// The clone is ours; in Firefox `event.data` is the page's, slow to read and unsliceable.
			this.#enqueue(socket, () =>
				this.#handleNetMessage(new Uint8Array(structuredClone(event.data))),
			);
		// An error is always followed by close.
		socket.onclose = () => this.#enqueue(socket, () => this.#handleConnectionClose());
	}

	/** Handles frames strictly in arrival order, including those gunzipped from a Multi. */
	#enqueue(socket: WebSocket, run: () => void | Promise<void>) {
		this.#incoming = this.#incoming
			.then(() => (socket === this.#socket ? run() : undefined))
			.catch((error: unknown) => log("error", `CM message handling: ${String(error)}`));
	}

	#sendLogOn() {
		if (this.#logon === null) return;

		// Steam sometimes never answers a logon.
		this.#timers.logonResponse = setTimeout(() => {
			this.#disconnect(true);
			this.#enqueueRelog();
		}, LOGON_RESPONSE_TIMEOUT_MS);

		this.#send(EMsg.ClientLogon, toBinary(CMsgClientLogonSchema, this.#logon));
	}

	#send(emsg: number, body: Uint8Array, routingAppid?: number, jobidSource = JOBID_NONE) {
		const steamId = this.steamID === null ? this.#tempSteamId : BigInt(this.steamID);
		const socket = this.#socket;

		if (steamId === null || socket?.readyState !== WebSocket.OPEN) return;

		if (this.steamID === null && emsg !== EMsg.ClientLogon) return;

		const header = create(CMsgProtoBufHeaderSchema, {
			steamid: steamId,
			clientSessionid: this.#sessionId,
			jobidSource,
			jobidTarget: JOBID_NONE,
			...(routingAppid === undefined ? {} : { routingAppid }),
		});

		if (DEV) trace(`CM send ${emsg} (${body.length} bytes)`);
		socket.send(encodeFrame(emsg, header, body));
	}

	async #handleNetMessage(bytes: Uint8Array): Promise<void> {
		let frame: ReturnType<typeof decodeFrame>;

		try {
			frame = decodeFrame(bytes);
		} catch {
			if (DEV) trace(`CM frame decode failed (${bytes.length} bytes)`);

			return;
		}

		const { emsg, header, body } = frame;

		if (DEV && emsg !== EMsg.Multi) trace(`CM recv ${emsg} (${body.length} bytes)`);

		if (header !== null && header.steamid !== 0n && header.clientSessionid !== 0) {
			this.#sessionId = header.clientSessionid;
			this.steamID = String(header.steamid);
		}

		try {
			await this.#route(emsg, body, header);
		} catch {
			if (DEV) trace(`CM ${emsg} decode failed (${body.length} bytes)`);
		}
	}

	async #route(emsg: number, body: Uint8Array, header: CMsgProtoBufHeader | null) {
		switch (emsg) {
			case EMsg.Multi: {
				const frames = unpackMulti(body);

				if (DEV) trace(`CM recv multi of ${frames.length} (${body.length} bytes)`);

				for (const frame of frames) await this.#handleNetMessage(frame);

				return;
			}

			case EMsg.ClientLogOnResponse:
				return this.#handleLogOnResponse(body);
			case EMsg.ClientLoggedOff: {
				const { eresult } = fromBinary(CMsgClientLoggedOffSchema, body);

				return this.#handleLogOff(eresult, `EResult ${eresult}`);
			}

			case EMsg.ClientAccountInfo: {
				const name = fromBinary(CMsgClientAccountInfoSchema, body).personaName;

				// Steam sends it twice on logon; steam-user collapses identical repeats.
				if (this.accountInfo?.name === name) return;
				this.accountInfo = { name };
				this.emit("accountInfo", name);

				return;
			}

			case EMsg.ClientPlayingSessionState: {
				const state = fromBinary(CMsgClientPlayingSessionStateSchema, body);
				this.emit("playingState", state.playingBlocked, state.playingApp);

				return;
			}

			case EMsg.ClientPICSProductInfoResponse:
				if (header !== null) this.#jobs.get(header.jobidTarget)?.(body);

				return;
			case EMsg.ClientWalletInfoUpdate: {
				const update = fromBinary(CMsgClientWalletInfoUpdateSchema, body);

				this.wallet = {
					hasWallet: update.hasWallet,
					currency: update.currency,
					balance: update.balance64 === 0n ? update.balance : Number(update.balance64),
				};

				return;
			}

			case EMsg.ClientMicroTxnAuthRequest: {
				let request: MicroTxnAuthRequest | null = null;

				try {
					request = decodeMicroTxnAuthRequest(body);
				} catch {
					if (DEV) trace(`CM ${emsg} KeyValues decode failed (${body.length} bytes)`);
				}

				this.emit("microTxnAuthRequest", request);

				return;
			}

			case EMsg.ClientFromGC: {
				const gc = fromBinary(CMsgGCClientSchema, body);
				const { msgType, body: payload } = decodeGcPayload(gc.msgtype, gc.payload);

				if (DEV) trace(`GC recv ${msgType} (${payload.length} bytes)`);
				this.emit("receivedFromGC", gc.appid, msgType, payload);

				return;
			}
		}
	}

	#handleLogOnResponse(body: Uint8Array) {
		const response = fromBinary(CMsgClientLogonResponseSchema, body);
		this.#connecting = false;
		clearTimeout(this.#timers.logonResponse);

		switch (response.eresult) {
			case EResult.OK: {
				this.#relog.lastMs = 0;
				this.#closedDuringLogon = 0;
				this.#connectTimeoutMs = CONNECT_TIMEOUT_MIN_MS;

				if (this.steamID === null && response.clientSuppliedSteamid !== 0n) {
					this.steamID = String(response.clientSuppliedSteamid);
				}

				if (this.steamID === null) {
					this.#disconnect(true);
					this.emit("error", new SteamError("BadResponse", EResult.BadResponse));

					return;
				}

				this.emit("loggedOn");
				this.#timers.heartbeat = setInterval(
					() =>
						this.#send(
							EMsg.ClientHeartBeat,
							toBinary(CMsgClientHeartBeatSchema, create(CMsgClientHeartBeatSchema)),
						),
					Math.max(response.heartbeatSeconds, 1) * 1000,
				);

				return;
			}

			case EResult.Fail:
			case EResult.ServiceUnavailable:
			case EResult.TryAnotherCM:
				this.#disconnect(true);
				this.#enqueueRelog();

				return;
			default:
				// steam-user prompts for a Steam Guard code on 63/85/88; tokens never need one.
				this.#relog.lastMs = 0;
				this.#disconnect(true);
				this.emit("error", new SteamError(`EResult ${response.eresult}`, response.eresult));
		}
	}

	/** steam-user's `_handleLogOff` with autoRelogin off: fatal unless we asked to log off. */
	#handleLogOff(eresult: number, message: string) {
		this.#initProperties();
		this.#relog.lastMs = 0;
		clearInterval(this.#timers.heartbeat);

		if (!this.#loggingOff) {
			this.#disconnect(true);
			this.emit("error", new SteamError(message, eresult));

			return;
		}

		if (this.steamID !== null) this.emit("disconnected", eresult, message);
		this.#disconnect(true);
		this.#loggingOff = false;
		this.steamID = null;
	}

	#handleConnectionClose() {
		if (this.#loggingOff) {
			this.#handleLogOff(EResult.NoConnection, "Logged off");

			return;
		}

		const wasLoggedOn = this.steamID !== null;
		this.#socket = null;
		this.#cleanupClosed();

		if (wasLoggedOn) {
			this.#handleLogOff(EResult.NoConnection, "NoConnection");

			return;
		}

		// Closed while logging on. steam-user disqualifies the CM for two minutes and means to
		// reconnect, but its retry bails on the closed flag it just set; this retries through
		// its own logon backoff instead, so a CM that keeps refusing is not hammered.
		if (this.#lastCm !== null) {
			this.#disqualified.set(this.#lastCm.endpoint, Date.now() + CM_DISQUALIFY_MS);
		}

		// Past a few tries, hand over to the session's OFFLINE state and its own backoff.
		if (++this.#closedDuringLogon >= CLOSED_DURING_LOGON_LIMIT) {
			this.emit("error", new SteamError("Connection closed during logon"));

			return;
		}

		this.#enqueueRelog();
	}

	#enqueueRelog() {
		clearTimeout(this.#relog.timer);
		const delay = Math.min(Math.max(this.#relog.lastMs * 2, RELOG_MIN_MS), RELOG_MAX_MS);
		this.#relog.lastMs = delay;
		this.#relog.timer = setTimeout(() => this.#relogNow(), delay);
	}

	#cancelReconnectTimers() {
		clearTimeout(this.#relog.timer);
		clearTimeout(this.#timers.retry);
	}

	#cleanupClosed() {
		this.#generation++;
		this.#connecting = false;
		this.#loggingOff = false;
		this.#cancelReconnectTimers();
		// steam-user leaves these running, so a logOff inside the logon window relogs later.
		clearTimeout(this.#timers.connect);
		clearTimeout(this.#timers.logonResponse);
		clearInterval(this.#timers.heartbeat);
	}

	#endConnection() {
		const socket = this.#socket;
		this.#socket = null;
		socket?.close();
	}

	#disconnect(suppressLogoff: boolean) {
		if (this.steamID === null || suppressLogoff) {
			this.#endConnection();
			this.steamID = null;
			this.#cleanupClosed();

			return;
		}

		this.#loggingOff = true;
		this.#send(
			EMsg.ClientLogOff,
			toBinary(CMsgClientLogOffSchema, create(CMsgClientLogOffSchema)),
		);

		const timer = setTimeout(() => {
			this.emit("disconnected", 0, "Logged off");
			this.#loggingOff = false;
			this.#endConnection();
			this.steamID = null;
			this.#cleanupClosed();
		}, LOGOFF_TIMEOUT_MS);

		this.once("disconnected", () => {
			clearTimeout(timer);
			this.steamID = null;
			this.#cleanupClosed();
		});
	}
}
