import { rmSync } from "node:fs";
import { resolve } from "node:path";
import { $ } from "bun";
import { TARGETS } from "./manifest";

// One ZIP per browser target: companion-chrome.zip (Load unpacked) and companion-firefox.zip
// (to be signed by Mozilla before a normal Firefox will install it).
const appDir = resolve(import.meta.dirname, "..");

for (const target of TARGETS) {
	const zip = resolve(appDir, `companion-${target}.zip`);

	rmSync(zip, { force: true });
	await $`zip -qrX ${zip} .`.cwd(resolve(appDir, "dist", target));
	console.log(`packaged ${zip}`);
}
