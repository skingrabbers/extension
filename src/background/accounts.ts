import type { RuntimeResult, StoredAccount } from "../protocol";

/** Forgets an account and its refresh token, stopping its game client first if it is the live one. */
export async function removeAccount(
	steamId: string,
	deps: {
		connectedId: () => Promise<string | null>;
		disconnect: () => Promise<RuntimeResult>;
		editAccounts: (edit: (accounts: Record<string, StoredAccount>) => void) => Promise<void>;
	},
): Promise<RuntimeResult> {
	if ((await deps.connectedId()) === steamId) {
		const stopped = await deps.disconnect();

		if (!stopped.ok) return stopped;
	}

	await deps.editAccounts((accounts) => {
		delete accounts[steamId];
	});

	return { ok: true, result: null };
}
