import { classifyModel } from "@oh-my-pi/pi-catalog/identity";
import type { ProviderModelConfig } from "@oh-my-pi/pi-coding-agent";
import { type Fetch, isJson, type Json, number } from "./cpa.ts";

type Cost = ProviderModelConfig["cost"];
type PriceCatalog = ReadonlyMap<string, Json>;
export type PriceLookup = (id: string, owner?: string) => Cost | undefined;

/** Keep only requested prices, not the entire public feed. Cache misses until an explicit refresh. */
export function createPriceLookup(fetcher: Fetch, onChange: () => void) {
	const cache = new Map<string, Cost | undefined>();
	const pending = new Map<string, { id: string; owner?: string }>();

	async function load() {
		const catalog = await fetchPrices(fetcher).catch(() => undefined);
		let changed = false;
		if (catalog?.size) {
			for (const [key, { id, owner }] of pending) {
				const cost = priceFor(catalog, id, owner);
				cache.set(key, cost);
				if (cost) changed = true;
			}
		}
		pending.clear();
		if (changed) onChange();
	}

	const lookup: PriceLookup = (id, owner) => {
		const key = JSON.stringify([id, owner]);
		if (cache.has(key)) return cache.get(key);
		const start = pending.size === 0;
		pending.set(key, { id, owner });
		if (start) void load();
		return undefined;
	};
	return { lookup, clear: () => cache.clear() };
}

// models.dev provider IDs that differ from omp's model lineage names.
const VENDORS: Record<string, string> = { gemini: "google", kimi: "moonshotai", glm: "zai", qwen: "alibaba" };

async function fetchPrices(fetcher: Fetch): Promise<PriceCatalog> {
	const providers = new Map<string, Json>();
	// This public request must never carry CPA credentials or model IDs.
	// A pending fetch can keep one-off commands alive after they print the model list.
	const response = await fetcher("https://models.dev/api.json", { signal: AbortSignal.timeout(3_000) });
	if (!response.ok) return providers;
	const payload: unknown = await response.json();
	if (isJson(payload)) {
		for (const [provider, entry] of Object.entries(payload)) {
			if (isJson(entry) && isJson(entry.models)) providers.set(provider, entry.models);
		}
	}
	return providers;
}

function readCost(model: unknown): Cost | undefined {
	if (!isJson(model) || !isJson(model.cost)) return;
	const input = number(model.cost, "input");
	const output = number(model.cost, "output");
	if (input === undefined || output === undefined || input < 0 || output < 0) return;
	return {
		input,
		output,
		cacheRead: Math.max(0, number(model.cost, "cache_read") ?? 0),
		cacheWrite: Math.max(0, number(model.cost, "cache_write") ?? 0),
	};
}

/** Never borrow a price from a similar model, even when omp can infer its capabilities. */
function priceFor(catalog: PriceCatalog, id: string, owner?: string): Cost | undefined {
	const slash = id.indexOf("/");
	if (slash !== -1) {
		const provider = catalog.get(id.slice(0, slash));
		if (provider) return readCost(provider[id.slice(slash + 1)]);
	}
	// CPA may prepend a routing namespace, e.g. team/claude-opus-4-6.
	const bare = id.slice(id.lastIndexOf("/") + 1);
	const owned = owner && catalog.get(owner);
	if (owned && Object.hasOwn(owned, id)) return readCost(owned[id]);
	const lineage = classifyModel("cpa", bare, { lenient: true }).class;
	const vendor = catalog.get(VENDORS[lineage] ?? lineage);
	if (vendor && Object.hasOwn(vendor, bare)) return readCost(vendor[bare]);

	// Without a known vendor, accept an exact ID only if providers agree on its price.
	let match: Cost | undefined;
	for (const models of catalog.values()) {
		if (!Object.hasOwn(models, id)) continue;
		const cost = readCost(models[id]);
		if (!cost) return;
		if (match && (match.input !== cost.input || match.output !== cost.output ||
			match.cacheRead !== cost.cacheRead || match.cacheWrite !== cost.cacheWrite)) return;
		match = cost;
	}
	return match;
}
