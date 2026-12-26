import { create, fromBinary, toBinary } from "@bufbuild/protobuf";
import { jwtPayload, SteamError } from "./cm";
import { Emitter } from "./emitter";
import {
	CAuthentication_BeginAuthSessionViaQR_RequestSchema,
	CAuthentication_BeginAuthSessionViaQR_ResponseSchema,
	CAuthentication_PollAuthSessionStatus_RequestSchema,
	CAuthentication_PollAuthSessionStatus_ResponseSchema,
} from "./proto/steam_pb";
import { DEV, relayFetch, toBase64, trace } from "./relay";

// A port of steam-session 1.9.4's LoginSession.startWithQR for EAuthTokenPlatformType.SteamClient,
// over its WebApiTransport (HTTPS to api.steampowered.com) rather than a CM socket.

/**
 * steam-session's getSpoofedHostname(): "DESKTOP-" plus seven letters from the SHA-1 of the host
 * name, which in the old offscreen frame was always steamcommunity.com.
 */
const DEVICE_FRIENDLY_NAME = "DESKTOP-IDCLWJC";

/** EAuthTokenPlatformType.SteamClient */
const PLATFORM_STEAM_CLIENT = 1;

/** EOSType.Win11 */
const OS_WIN11 = 20;

/** EAuthSessionGuardType */
const Guard = {
	None: 1,
	EmailCode: 2,
	DeviceCode: 3,
	DeviceConfirmation: 4,
	EmailConfirmation: 5,
	MachineToken: 6,
} as const;

/** One IAuthenticationService call: protobuf bytes in, protobuf bytes out. */
async function callAuth(method: string, body: Uint8Array): Promise<Uint8Array> {
	if (DEV) trace(`auth send ${method} (${body.length} bytes)`);

	const response = await relayFetch({
		method: "POST",
		url: `https://api.steampowered.com/IAuthenticationService/${method}/v1/`,
		headers: { accept: "application/json, text/plain, */*" },
		...(body.length > 0 ? { form: { input_protobuf_encoded: toBase64(body) } } : {}),
	});

	if (response.status < 200 || response.status >= 300) {
		throw new Error(`WebAPI error ${response.status}`);
	}

	const eresult = Number(response.headers["x-eresult"]);

	if (DEV) trace(`auth recv ${method} eresult ${eresult} (${response.body.length} bytes)`);

	if (eresult !== 1) {
		throw new SteamError(response.headers["x-error_message"] ?? `EResult ${eresult}`, eresult);
	}

	return response.body;
}

type QrEvents = {
	authenticated: () => void;
	timeout: () => void;
	error: (error: Error) => void;
};

/** One QR sign-in attempt; create a new one per attempt. */
export class QrLogin extends Emitter<QrEvents> {
	loginTimeout = 30_000;
	refreshToken = "";
	steamID: string | null = null;
	#canceled = false;
	#pollTimer: ReturnType<typeof setTimeout> | undefined;
	#pollingStartedAt = 0;
	#clientId = 0n;
	#requestId: Uint8Array = new Uint8Array();
	#interval = 0;

	async startWithQR(): Promise<{ qrChallengeUrl?: string }> {
		const request = create(CAuthentication_BeginAuthSessionViaQR_RequestSchema, {
			deviceDetails: {
				deviceFriendlyName: DEVICE_FRIENDLY_NAME,
				platformType: PLATFORM_STEAM_CLIENT,
				osType: OS_WIN11,
				gamingDeviceType: 1,
			},
		});

		const start = fromBinary(
			CAuthentication_BeginAuthSessionViaQR_ResponseSchema,
			await callAuth(
				"BeginAuthSessionViaQR",
				toBinary(CAuthentication_BeginAuthSessionViaQR_RequestSchema, request),
			),
		);

		this.#clientId = start.clientId;
		this.#requestId = start.requestId;
		this.#interval = start.interval;
		let actions = 0;

		for (const { confirmationType } of start.allowedConfirmations) {
			switch (confirmationType) {
				case Guard.None:
					setTimeout(() => void this.#poll());

					return {};
				case Guard.EmailCode:
				case Guard.DeviceCode:
					// steam-session first tries a code it was given; this flow never has one.
					actions++;
					break;
				case Guard.DeviceConfirmation:
				case Guard.EmailConfirmation:
					actions++;
					setTimeout(() => void this.#poll());
					break;
				case Guard.MachineToken:
					break;
				default:
					throw new Error(`Unknown auth session guard type ${confirmationType}`);
			}
		}

		if (actions === 0) {
			throw new Error(
				"Login requires action, but we can't tell what kind of action is required",
			);
		}

		return start.challengeUrl === "" ? {} : { qrChallengeUrl: start.challengeUrl };
	}

	cancelLoginAttempt() {
		this.#canceled = true;
		clearTimeout(this.#pollTimer);
	}

	async #poll() {
		if (this.#canceled) return;
		clearTimeout(this.#pollTimer);

		if (this.#pollingStartedAt === 0) this.#pollingStartedAt = Date.now();

		if (Date.now() - this.#pollingStartedAt >= this.loginTimeout) {
			this.emit("timeout");
			this.cancelLoginAttempt();

			return;
		}

		let response;

		try {
			const request = create(CAuthentication_PollAuthSessionStatus_RequestSchema, {
				clientId: this.#clientId,
				requestId: this.#requestId,
			});

			response = fromBinary(
				CAuthentication_PollAuthSessionStatus_ResponseSchema,
				await callAuth(
					"PollAuthSessionStatus",
					toBinary(CAuthentication_PollAuthSessionStatus_RequestSchema, request),
				),
			);
		} catch (error) {
			if (!this.#canceled) {
				this.emit("error", error instanceof Error ? error : new Error(String(error)));
				this.cancelLoginAttempt();
			}

			return;
		}

		if (response.newClientId !== 0n) this.#clientId = response.newClientId;

		if (response.refreshToken !== "") {
			this.cancelLoginAttempt();

			try {
				this.steamID = jwtPayload(response.refreshToken).sub;
			} catch (error) {
				this.emit("error", new Error(`unreadable refresh token: ${String(error)}`));

				return;
			}

			this.refreshToken = response.refreshToken;
			this.emit("authenticated");
		} else if (!this.#canceled) {
			this.#pollTimer = setTimeout(() => void this.#poll(), this.#interval * 1000);
		}
	}
}
