import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { OAuthCredentials, OAuthLoginCallbacks } from "@oh-my-pi/pi-ai";
import { type ExtensionAPI, type ExtensionContext, getAgentDir } from "@oh-my-pi/pi-coding-agent";
import { fetchAccounts, fetchCatalog, isJson, type Json, normalizeRoot, text } from "./cpa.ts";
import { hasIcon, installIcon, removeIcon } from "./icon.ts";
import { toModels } from "./models.ts";
import { createCatalogLookup } from "./pricing.ts";
import { createUsageProvider, PROVIDER_ID } from "./usage.ts";

const DEFAULT_ROOT = "http://127.0.0.1:8317";
/** API keys do not expire; omp requires a timestamp. */
const NEVER_EXPIRES = Date.UTC(2100, 0, 1);

function readConfig(configPath: string): Json {
	try {
		const config: unknown = JSON.parse(readFileSync(configPath, "utf8"));
		return isJson(config) ? config : {};
	} catch {
		return {};
	}
}

function updateConfig(configPath: string, change: Json): void {
	writeFileSync(configPath, `${JSON.stringify({ ...readConfig(configPath), ...change }, null, 2)}\n`);
}

function readRoot(configPath: string): string {
	try {
		return normalizeRoot(text(readConfig(configPath), "baseUrl") ?? DEFAULT_ROOT);
	} catch {
		return DEFAULT_ROOT;
	}
}

/** Print mode drops notifications, so `omp -p "/cpa-icon"` reports on stderr. */
function report(ctx: ExtensionContext, message: string, type: "info" | "warning" | "error"): void {
	if (ctx.hasUI) ctx.ui.notify(message, type);
	else process.stderr.write(`${message}\n`);
}

async function applyIcon(ctx: ExtensionContext, reset: boolean): Promise<void> {
	try {
		const modelsPath = ctx.modelRegistry.modelsConfigPath();
		if (reset) await removeIcon(modelsPath);
		else await installIcon(modelsPath);
		report(ctx, reset ? "CPA icon removed" : "CPA icon configured", "info");
	} catch (error) {
		report(ctx, `CPA icon: ${error instanceof Error ? error.message : String(error)}`, "error");
	}
}

/**
 * The management key is stored in the credential's `refresh` slot and the root in `enterpriseUrl`:
 * both reach the usage provider, while model requests only ever carry `access`.
 */
export async function login(callbacks: OAuthLoginCallbacks, currentRoot: string): Promise<OAuthCredentials> {
	const address = await callbacks.onPrompt({ message: "CPA URL", placeholder: currentRoot, allowEmpty: true });
	const root = normalizeRoot(address.trim() || currentRoot);
	const apiKey = (await callbacks.onPrompt({ message: "CPA API key", secret: true })).trim();
	if (!apiKey) throw new Error("An API key is required");
	const managementKey = (
		await callbacks.onPrompt({
			message: "CPA management key (optional, enables /usage; leave empty to skip)",
			allowEmpty: true,
			secret: true,
		})
	).trim();

	const { signal } = callbacks;
	callbacks.onProgress?.("Checking API key…");
	await fetchCatalog(fetch, root, apiKey, signal).catch(error => {
		throw new Error(`CPA API key check failed: ${error.message}`, { cause: error });
	});
	if (managementKey) {
		callbacks.onProgress?.("Checking management key…");
		await fetchAccounts(fetch, root, managementKey, signal).catch(error => {
			throw new Error(`CPA management key check failed: ${error.message}`, { cause: error });
		});
	}
	return {
		access: apiKey,
		refresh: managementKey,
		expires: NEVER_EXPIRES,
		enterpriseUrl: root,
		// Constant identity: logging in again replaces the previous login.
		accountId: PROVIDER_ID,
	};
}

export default function cpaProvider(pi: ExtensionAPI): void {
	// Holds no keys. The address is here because omp hands model discovery the API key but not the login's URL.
	const configPath = join(getAgentDir(), "omp-cpa-provider.json");
	const session: { invalidate?: () => Promise<void> } = {};
	const usage = createUsageProvider(session);
	// Discovery can finish before session_start. Republish when names or prices arrive.
	let registry: ExtensionContext["modelRegistry"] | undefined;
	let catalogReady = false;
	function publishCatalog() {
		if (!registry) {
			catalogReady = true;
			return;
		}
		catalogReady = false;
		registry.refreshProvider(PROVIDER_ID, "online").catch(error =>
			pi.logger.warn("CPA catalog refresh failed", { error: String(error) }),
		);
	}
	const catalog = createCatalogLookup(fetch, publishCatalog);
	const register = (root: string): void => {
		pi.registerProvider(PROVIDER_ID, {
			baseUrl: `${root}/v1`,
			// Every model names its own api; a completions default would make omp probe the server type with the key.
			api: "openai-responses",
			authHeader: true,
			usage,
			oauth: {
				name: "CLIProxyAPI",
				async login(callbacks) {
					const credentials = await login(callbacks, readRoot(configPath));
					const nextRoot = credentials.enterpriseUrl ?? root;
					updateConfig(configPath, { baseUrl: nextRoot });
					register(nextRoot);
					return credentials;
				},
				refreshToken: async credentials => ({ ...credentials, expires: NEVER_EXPIRES }),
				getApiKey: credentials => credentials.access,
			},
			// Read the address again: omp refreshes right after login, possibly through the previous registration.
			fetchDynamicModels: async apiKey =>
				apiKey ? toModels(await fetchCatalog(fetch, readRoot(configPath), apiKey), catalog.lookup) : [],
		});
	};
	register(readRoot(configPath));

	pi.on("session_start", (_event, ctx) => {
		registry = ctx.modelRegistry;
		if (catalogReady) publishCatalog();
		session.invalidate = () => ctx.modelRegistry.authStorage.usage.invalidate(PROVIDER_ID);
	});
	pi.on("session_shutdown", () => {
		registry = undefined;
	});

	// omp has no install hook for plugins, so the first interactive start asks instead.
	pi.on("session_start", (_event, ctx) => {
		if (!ctx.hasUI || readConfig(configPath).iconPrompted) return;
		const offerIcon = async (): Promise<void> => {
			if (await hasIcon()) return;
			const accepted = await ctx.ui.confirm(
				"Set up the CLIProxyAPI icon?",
				"Downloads the logo from GitHub and sets providerIcons.cpa in models.yml. Only Tern shows it. Run /cpa-icon to do this later.",
			);
			updateConfig(configPath, { iconPrompted: true });
			if (accepted) await applyIcon(ctx, false);
		};
		// Not awaited: an open dialog must not hold up startup.
		offerIcon().catch(error => pi.logger.warn("CPA icon prompt failed", { error: String(error) }));
	});

	pi.registerCommand("cpa-icon", {
		description: "Set the CLIProxyAPI provider icon (reset: remove it)",
		handler: async (args, ctx) => {
			const action = args.trim();
			if (action && action !== "reset") report(ctx, "Usage: /cpa-icon [reset]", "warning");
			else await applyIcon(ctx, action === "reset");
		},
	});

	pi.registerCommand("cpa-refresh", {
		description: "Reload the CLIProxyAPI model list and prices",
		handler: async (_args, ctx) => {
			catalog.clear();
			await ctx.modelRegistry.refreshProvider(PROVIDER_ID, "online");
			const count = ctx.modelRegistry.getAll().filter(model => model.provider === PROVIDER_ID).length;
			ctx.ui.notify(`CPA: ${count} models`, "info");
		},
	});
}
