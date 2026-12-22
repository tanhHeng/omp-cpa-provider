import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { OAuthCredentials, OAuthLoginCallbacks } from "@oh-my-pi/pi-ai";
import { type ExtensionAPI, getAgentDir } from "@oh-my-pi/pi-coding-agent";
import { fetchAccounts, fetchCatalog, normalizeRoot } from "./cpa.ts";
import { toModels } from "./models.ts";
import { cpaUsageProvider, PROVIDER_ID } from "./usage.ts";

const DEFAULT_ROOT = "http://127.0.0.1:8317";
/** API keys do not expire; omp requires a timestamp. */
const NEVER_EXPIRES = Date.UTC(2100, 0, 1);

function readRoot(configPath: string): string {
	try {
		return normalizeRoot(JSON.parse(readFileSync(configPath, "utf8")).baseUrl);
	} catch {
		return DEFAULT_ROOT;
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
	// Only the address lives here: omp hands model discovery the API key but not the login's URL.
	const configPath = join(getAgentDir(), "omp-cpa-provider.json");
	const register = (root: string): void => {
		pi.registerProvider(PROVIDER_ID, {
			baseUrl: `${root}/v1`,
			// Every model names its own api; a completions default would make omp probe the server type with the key.
			api: "openai-responses",
			authHeader: true,
			usage: cpaUsageProvider,
			oauth: {
				name: "CLIProxyAPI",
				async login(callbacks) {
					const credentials = await login(callbacks, readRoot(configPath));
					const nextRoot = credentials.enterpriseUrl ?? root;
					writeFileSync(configPath, `${JSON.stringify({ baseUrl: nextRoot }, null, 2)}\n`);
					register(nextRoot);
					return credentials;
				},
				refreshToken: async credentials => ({ ...credentials, expires: NEVER_EXPIRES }),
				getApiKey: credentials => credentials.access,
			},
			// Read the address again: omp refreshes right after login, possibly through the previous registration.
			fetchDynamicModels: async apiKey =>
				apiKey ? toModels(await fetchCatalog(fetch, readRoot(configPath), apiKey)) : [],
		});
	};
	register(readRoot(configPath));

	pi.registerCommand("cpa-refresh", {
		description: "Reload the CLIProxyAPI model list",
		handler: async (_args, ctx) => {
			await ctx.modelRegistry.refreshProvider(PROVIDER_ID, "online");
			const count = ctx.modelRegistry.getAll().filter(model => model.provider === PROVIDER_ID).length;
			ctx.ui.notify(`CPA: ${count} models`, "info");
		},
	});
}
