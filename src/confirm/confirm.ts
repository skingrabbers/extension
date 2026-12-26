import { CompanionCommand } from "../../vendor/types/companion/index";
import type { ConfirmationView } from "../background/confirmation_view";
import type { WorkerRequest } from "../protocol";

// Extension-owned confirmation for destructive commands. Only a click here approves.
const confirmationId = new URLSearchParams(location.search).get("id") ?? "";

function element<T extends HTMLElement>(id: string) {
	const found = document.getElementById(id);

	if (found === null) throw new Error(`confirm.html is missing #${id}`);

	// SAFETY: every id below names an element of the matching type in confirm.html.
	return found as T;
}

const title = element("title");

const summary = element("summary");

const list = element<HTMLUListElement>("items");

const consequences = element<HTMLUListElement>("consequences");

const newName = element("new-name");

const newNameBox = element("new-name-box");

const caution = element("caution");

const warning = element("warning");

const blocked = element("blocked");

const actions = element("actions");

const approve = element<HTMLButtonElement>("approve");

const deny = element<HTMLButtonElement>("deny");

/** What each destructive command does, in the user's words. */
const ACTIONS: Partial<Record<string, string>> = {
	[CompanionCommand.ITEM_RENAME]: "Rename an item with a name tag",
	[CompanionCommand.ITEM_REMOVE_NAME]: "Remove an item's name tag",
	[CompanionCommand.CRAFT_TRADEUP]: "Trade up these items",
	[CompanionCommand.STICKER_APPLY]: "Apply a sticker",
	[CompanionCommand.STICKER_SCRAPE]: "Scrape a sticker",
	[CompanionCommand.STICKER_SLAB]: "Seal a sticker into a slab",
	[CompanionCommand.STICKER_UNSLAB]: "Take a sticker out of its slab",
	[CompanionCommand.PATCH_APPLY]: "Apply a patch",
	[CompanionCommand.PATCH_REMOVE]: "Remove a patch",
	[CompanionCommand.KEYCHAIN_APPLY]: "Attach a charm",
	[CompanionCommand.KEYCHAIN_REMOVE]: "Detach a charm",
	[CompanionCommand.REWARD_REDEEM_FREE]: "Claim a free reward",
	[CompanionCommand.ACCOUNT_REMOVE]: "Delete a Steam account from this extension",
};

function line(className: string, text: string) {
	const node = document.createElement("div");
	node.className = className;
	node.textContent = text;

	return node;
}

/** Long enough that a click meant for something else cannot land on Approve. */
const APPROVE_DELAY_MS = 1_000;

let approvable = false;

let approveTimer: ReturnType<typeof setTimeout> | undefined;

/** Enables Approve after a full delay of the window being visible and focused, starting over each time. */
function armApprove() {
	clearTimeout(approveTimer);
	approve.disabled = true;

	if (approvable && document.visibilityState === "visible" && document.hasFocus())
		approveTimer = setTimeout(() => (approve.disabled = false), APPROVE_DELAY_MS);
}

window.addEventListener("focus", armApprove);

window.addEventListener("blur", armApprove);

document.addEventListener("visibilitychange", armApprove);

const send = (request: WorkerRequest) => chrome.runtime.sendMessage(request);

const answer = (approved: boolean) => {
	approvable = false;
	armApprove();
	deny.disabled = true;
	void send({ kind: "confirm:answer", confirmationId, approve: approved }).finally(() =>
		window.close(),
	);
};

approve.addEventListener("click", () => answer(true));

deny.addEventListener("click", () => answer(false));

// SAFETY: the worker answers confirm:get with a ConfirmationView or null.
void send({ kind: "confirm:get", confirmationId }).then((view: ConfirmationView | null) => {
	if (view === null) {
		title.textContent = "This request has expired";
		summary.textContent = "Nothing was changed. Start the action again on Skin Grabbers.";

		return;
	}

	const count = view.items.length;

	title.textContent = ACTIONS[view.command] ?? "Change items";
	summary.textContent =
		view.command === CompanionCommand.ACCOUNT_REMOVE
			? "The Skin Grabbers website asks to delete this account."
			: `Skin Grabbers asks to change ${count === 1 ? "this item" : `these ${count} items`} in your CS2 inventory.`;

	list.replaceChildren(
		...view.items.map((item) => {
			const entry = document.createElement("li");

			const fate = line(
				`item-fate ${item.fate}`,
				item.fate === "consumed" ? "Used up" : "Changed",
			);

			const detail = line("small muted", item.detail === "" ? "" : `${item.detail} · `);
			const id = document.createElement("span");
			id.className = "item-id";
			id.textContent = `ID ${item.id}`;
			detail.append(id);
			entry.append(fate, line("item-name", item.name), detail);

			if (item.website !== null) {
				const website = line("website small muted", "");

				if (item.website.image !== null) {
					const image = document.createElement("img");
					image.src = item.website.image;
					image.alt = "";
					image.referrerPolicy = "no-referrer";
					website.append(image);
				}

				website.append(
					line(
						"",
						`${item.website.image === null ? "Name" : "Picture and name"} from the website, not checked: ${item.website.name}`,
					),
				);
				entry.append(website);
			}

			return entry;
		}),
	);

	consequences.replaceChildren(
		...view.consequences.map((line) => {
			const entry = document.createElement("li");
			entry.textContent = line;

			return entry;
		}),
	);

	list.hidden = count === 0;
	newName.textContent = view.newName;
	newNameBox.hidden = view.newName === null;
	caution.textContent = view.caution;
	caution.hidden = view.caution === null;
	consequences.hidden = false;
	actions.hidden = false;

	if (view.blocked !== null) {
		blocked.textContent = view.blocked;
		blocked.hidden = false;
		approve.hidden = true;
		deny.textContent = "Close";
		deny.focus();

		return;
	}

	warning.hidden = false;
	approvable = true;
	armApprove();
	deny.focus();
});
