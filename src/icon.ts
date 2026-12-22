import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROVIDER_ID } from "./usage.ts";

/** Downloaded on request instead of bundled: the artwork contains a third-party mark. */
const LOGO_URL = "https://api.github.com/repos/router-for-me/Cli-Proxy-API-Management-Center/contents/logo.jpg";

/** An omp internal, loaded on use: if a release moves it, only the icon breaks and not the whole provider. */
const loadIcons = () => import("@oh-my-pi/pi-coding-agent/config/provider-icons");

export async function hasIcon(): Promise<boolean> {
	return (await loadIcons()).configuredProviderIconValue(PROVIDER_ID) !== undefined;
}

export async function removeIcon(modelsPath: string): Promise<void> {
	await (await loadIcons()).saveProviderIcon(modelsPath, PROVIDER_ID, { kind: "default" });
}

/** Sets `providerIcons.cpa` in models.yml; omp keeps the file's comments and stores a 64px copy beside it. */
export async function installIcon(modelsPath: string): Promise<void> {
	const { saveProviderIcon } = await loadIcons();
	const response = await fetch(LOGO_URL, {
		headers: { Accept: "application/vnd.github.raw", "User-Agent": "omp-cpa-provider" },
		signal: AbortSignal.timeout(15_000),
	});
	if (!response.ok) throw new Error(`logo download failed: HTTP ${response.status}`);
	const directory = await mkdtemp(join(tmpdir(), "omp-cpa-icon-"));
	try {
		const path = join(directory, "logo.jpg");
		await Bun.write(path, await response.arrayBuffer());
		await saveProviderIcon(modelsPath, PROVIDER_ID, { kind: "image", path });
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
}
