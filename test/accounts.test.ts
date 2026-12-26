import { expect, test } from "bun:test";
import { CompanionErrorCode } from "../vendor/types/companion/index";
import type { StoredAccount } from "../src/protocol";
import { removeAccount } from "../src/background/accounts";

function setup(connected: string | null, disconnects = true) {
	const steps: Array<string> = [];

	let accounts: Record<string, StoredAccount> = {
		"1": { steamId: "1", name: "Alice", refreshToken: "token-a" },
		"2": { steamId: "2", name: "Bob", refreshToken: "token-b" },
	};

	const deps = {
		connectedId: async () => connected,
		disconnect: async () => {
			steps.push("disconnect");

			if (!disconnects)
				return {
					ok: false as const,
					error: { code: CompanionErrorCode.TIMEOUT, message: "no", uncertain: false },
				};

			connected = null;

			return { ok: true as const, result: null };
		},
		editAccounts: async (edit: (next: Record<string, StoredAccount>) => void) => {
			steps.push(`edit while connected=${connected}`);
			const next = { ...accounts };
			edit(next);
			accounts = next;
		},
	};

	return { deps, steps, accounts: () => accounts };
}

test("removing the connected account disconnects first and leaves no token behind", async () => {
	const { deps, steps, accounts } = setup("1");

	expect(await removeAccount("1", deps)).toEqual({ ok: true, result: null });
	expect(steps).toEqual(["disconnect", "edit while connected=null"]);
	expect(JSON.stringify(accounts())).not.toContain("token-a");
	expect(Object.keys(accounts())).toEqual(["2"]);
});

test("removing another account leaves the session alone", async () => {
	const { deps, steps, accounts } = setup("2");

	await removeAccount("1", deps);
	expect(steps).toEqual(["edit while connected=2"]);
	expect(Object.keys(accounts())).toEqual(["2"]);
});

test("a failed disconnect keeps the account", async () => {
	const { deps, accounts } = setup("1", false);

	expect((await removeAccount("1", deps)).ok).toBe(false);
	expect(Object.keys(accounts())).toEqual(["1", "2"]);
});
