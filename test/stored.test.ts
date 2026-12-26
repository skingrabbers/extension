import { expect, test } from "bun:test";
import { decodeStored, STORAGE_ACCOUNTS_KEY } from "../src/protocol";

test("stored accounts from the retired web-session sign-in are dropped on load", () => {
	const stored = decodeStored({
		[STORAGE_ACCOUNTS_KEY]: {
			"1": { steamId: "1", name: "web", method: "web_session" },
			"2": { steamId: "2", name: "qr", method: "qr", refreshToken: "t" },
			"3": { steamId: "3", name: "new" },
		},
	});

	expect(stored[STORAGE_ACCOUNTS_KEY]).toEqual({
		"2": { steamId: "2", name: "qr", refreshToken: "t" },
		"3": { steamId: "3", name: "new" },
	});
});
