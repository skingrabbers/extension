import {
	cpSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import { buildManifest, TARGETS } from "./manifest";

// tsdown bundles once into dist/chrome; every target is that bundle plus the static files, and
// only its manifest.json differs.
const staticDir = resolve(import.meta.dirname, "../src/static");

const distDir = resolve(import.meta.dirname, "../dist");

const bundleDir = resolve(distDir, "chrome");

cpSync(staticDir, bundleDir, { recursive: true });

renameIifeOutputs(bundleDir);

const base = JSON.parse(readFileSync(resolve(staticDir, "manifest.json"), "utf8"));

const version = JSON.parse(
	readFileSync(resolve(import.meta.dirname, "../package.json"), "utf8"),
).version;

for (const target of TARGETS) {
	const targetDir = resolve(distDir, target);

	if (targetDir !== bundleDir) {
		rmSync(targetDir, { recursive: true, force: true });
		cpSync(bundleDir, targetDir, { recursive: true });
	}

	const manifest = buildManifest(base, {
		version,
		isDev: process.env.SG_COMPANION_DEV === "1",
		target,
	});

	writeFileSync(resolve(targetDir, "manifest.json"), `${JSON.stringify(manifest, null, "\t")}\n`);
}

console.log(`Static assets copied to dist/{${TARGETS.join(",")}}`);

function renameIifeOutputs(dir: string) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const fullPath = resolve(dir, entry.name);

		if (entry.isDirectory()) {
			renameIifeOutputs(fullPath);
			continue;
		}

		if (!entry.isFile() || !entry.name.endsWith(".iife.js")) continue;

		const targetPath = fullPath.replace(/\.iife\.js$/, ".js");

		if (statSync(fullPath).isFile()) {
			renameSync(fullPath, targetPath);
		}
	}
}
