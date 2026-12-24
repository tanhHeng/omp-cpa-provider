import { classifyModel } from "@oh-my-pi/pi-catalog/identity";
import type { ProviderModelConfig } from "@oh-my-pi/pi-coding-agent";
import { type Fetch, isJson, type Json, number, text } from "./cpa.ts";

type Cost = ProviderModelConfig["cost"];
type Catalog = ReadonlyMap<string, Json>;
type Metadata = { name: string | undefined; cost: Cost | undefined };
export type CatalogLookup = (id: string, owner?: string) => Metadata | undefined;

/** Keep only requested metadata. Cache misses until an explicit refresh. */
export function createCatalogLookup(fetcher: Fetch, onChange: () => void) {
	const cache = new Map<string, Metadata | undefined>();
	const pending = new Map<string, { id: string; owner?: string }>();

	async function load() {
		const catalog = await fetchModelsDev(fetcher).catch(() => undefined);
		let changed = false;
		if (catalog?.size) {
			for (const [key, { id, owner }] of pending) {
				const metadata = metadataFor(catalog, id, owner);
				cache.set(key, metadata);
				if (metadata) changed = true;
			}
		}
		pending.clear();
		if (changed) onChange();
	}

	const lookup: CatalogLookup = (id, owner) => {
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

async function fetchModelsDev(fetcher: Fetch): Promise<Catalog> {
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

function readCost(model: Json): Cost | undefined {
	if (!isJson(model.cost)) return;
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

function readMetadata(model: unknown): Metadata | undefined {
	if (!isJson(model)) return;
	const name = text(model, "name");
	const cost = readCost(model);
	return name || cost ? { name, cost } : undefined;
}

function metadataFor(catalog: Catalog, id: string, owner?: string): Metadata | undefined {
	const slash = id.indexOf("/");
	if (slash !== -1) {
		const provider = catalog.get(id.slice(0, slash));
		if (provider) return readMetadata(provider[id.slice(slash + 1)]);
	}
	// CPA may prepend a routing namespace, e.g. team/claude-opus-4-6.
	const bare = id.slice(id.lastIndexOf("/") + 1);
	const owned = owner && catalog.get(owner);
	if (owned && Object.hasOwn(owned, id)) return readMetadata(owned[id]);
	const lineage = classifyModel("cpa", bare, { lenient: true }).class;
	const vendor = catalog.get(VENDORS[lineage] ?? lineage);
	if (vendor && Object.hasOwn(vendor, bare)) return readMetadata(vendor[bare]);

	// Providers must agree independently on each field for an unqualified ID.
	let match: Metadata | undefined;
	for (const models of catalog.values()) {
		if (!Object.hasOwn(models, id)) continue;
		const entry = readMetadata(models[id]);
		if (!entry) return;
		if (!match) {
			match = entry;
			continue;
		}
		if (match.name !== entry.name) match.name = undefined;
		const { cost } = entry;
		if (match.cost && (!cost || match.cost.input !== cost.input || match.cost.output !== cost.output ||
			match.cost.cacheRead !== cost.cacheRead || match.cost.cacheWrite !== cost.cacheWrite)) {
			match.cost = undefined;
		}
		if (!match.name && !match.cost) return;
	}
	return match;
}
