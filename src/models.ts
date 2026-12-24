import { getBundledModelReferenceIndex, resolveModelReference } from "@oh-my-pi/pi-catalog/identity";
import type { ProviderModelConfig } from "@oh-my-pi/pi-coding-agent";
import { type Fetch, fetchCatalog, type Json, number, text } from "./cpa.ts";
import { fetchPrices, type PriceCatalog, priceFor } from "./pricing.ts";

const DEFAULT_CONTEXT = 128_000;
const DEFAULT_MAX_TOKENS = 32_000;
const EFFORTS = ["minimal", "low", "medium", "high", "xhigh", "max"];

type Api = NonNullable<ProviderModelConfig["api"]>;
type Thinking = NonNullable<ProviderModelConfig["thinking"]>;

/** CPA translates between protocols; the vendor's own one preserves thinking signatures and cache usage. */
export function apiFor(id: string): Api {
	const name = id.slice(id.lastIndexOf("/") + 1).toLowerCase();
	if (name.startsWith("claude-")) return "anthropic-messages";
	if (/^(gpt-|codex-|o\d)/.test(name)) return "openai-responses";
	return "openai-completions";
}

function efforts(row: Json): string[] {
	const levels = Array.isArray(row.supported_reasoning_levels) ? row.supported_reasoning_levels : [];
	const listed = new Set(levels.map(level => (typeof level === "string" ? level : (level as Json | null)?.effort)));
	return EFFORTS.filter(effort => listed.has(effort));
}

export async function fetchModels(fetcher: Fetch, root: string, apiKey: string): Promise<ProviderModelConfig[]> {
	const [rows, prices] = await Promise.all([
		fetchCatalog(fetcher, root, apiKey),
		fetchPrices(fetcher).catch(() => undefined),
	]);
	return toModels(rows, prices);
}

export function toModels(rows: readonly Json[], prices?: PriceCatalog): ProviderModelConfig[] {
	const index = getBundledModelReferenceIndex();
	const models = new Map<string, ProviderModelConfig>();
	for (const row of rows) {
		const id = text(row, "slug") ?? text(row, "id");
		if (!id || row.visibility === "hide" || models.has(id)) continue;
		const api = apiFor(id);
		// Keep omp's capability and limit inference separate from exact price matching.
		const known = resolveModelReference(id, index);
		const levels = efforts(row);
		const contextWindow = number(row, "context_window") ?? known?.contextWindow ?? DEFAULT_CONTEXT;
		const modalities = Array.isArray(row.input_modalities) ? row.input_modalities : known?.input;
		const thinking =
			api === "anthropic-messages"
				? known?.thinking
				: levels.length > 0
					? ({ mode: "effort", efforts: levels } as unknown as Thinking)
					: undefined;
		models.set(id, {
			id,
			name: text(row, "display_name") ?? known?.name ?? id,
			api,
			reasoning: levels.length > 0 || known?.reasoning === true,
			...(thinking ? { thinking } : {}),
			input: modalities?.includes("image") ? ["text", "image"] : ["text"],
			cost: (prices && priceFor(prices, id, text(row, "owned_by"))) ?? {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
			},
			contextWindow,
			maxTokens: Math.min(known?.maxTokens ?? DEFAULT_MAX_TOKENS, contextWindow),
		});
	}
	return [...models.values()];
}
