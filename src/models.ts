import { resolveCatalogPolicy } from "@oh-my-pi/pi-catalog/compat/catalog-policy";
import { getBundledModelReferenceIndex, resolveModelReference } from "@oh-my-pi/pi-catalog/identity";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { CatalogPolicyInputs, Model } from "@oh-my-pi/pi-catalog/types";
import type { ProviderModelConfig } from "@oh-my-pi/pi-coding-agent";
import { type Json, number, text } from "./cpa.ts";
import type { CatalogLookup } from "./pricing.ts";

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

/** Vendors whose catalog rules cover the ids sent over their protocol, whichever provider the reference is from. */
const VENDORS: Partial<Record<Api, string>> = { "anthropic-messages": "anthropic", "openai-responses": "openai" };

/**
 * omp looks these up by provider, so its rules never match `cpa` and its defaults rewrite cached history:
 * only the 5 newest images are sent, and a 1-hour cache counts as expired after 5 minutes.
 * `ProviderModelConfig` lacks both fields, but omp reads them.
 */
function vendorLimits(known: CatalogPolicyInputs | undefined, api: Api) {
	if (!known) return {};
	const { imageCountBudget, promptCache } = resolveCatalogPolicy({ ...known, provider: VENDORS[api] ?? known.provider });
	return { imageCountBudget, promptCache };
}

// Aliases and namespaced ids can route to backends such as Antigravity that drop Claude control messages.
function anthropicCompat(id: string, own: Model<"anthropic-messages"> | undefined): Pick<ProviderModelConfig, "compat"> {
	if (own?.id !== id || !own.compat) return {};
	const { compat } = own;
	return {
		compat: {
			supportsPerMessageEffort: compat.supportsPerMessageEffort,
			supportsMidConversationSystem: compat.supportsMidConversationSystem,
			supportsMidConversationToolChanges: compat.supportsMidConversationToolChanges,
			supportsTurnScopedSystem: compat.supportsTurnScopedSystem,
			supportsThinkingBindingControls: compat.supportsThinkingBindingControls,
			supportsThinkingDisplayUpdates: compat.supportsThinkingDisplayUpdates,
			replayUnsignedThinking: false,
		},
	};
}

export function toModels(rows: readonly Json[], lookup?: CatalogLookup): ProviderModelConfig[] {
	const index = getBundledModelReferenceIndex();
	const models = new Map<string, ProviderModelConfig>();
	for (const row of rows) {
		const id = text(row, "slug") ?? text(row, "id");
		if (!id || row.visibility === "hide" || models.has(id)) continue;
		const api = apiFor(id);
		// omp's lookup returns the entry with the largest limits, which can be a reseller's that Anthropic rejects.
		const own = api === "anthropic-messages"
			? getBundledModel<"anthropic-messages">("anthropic", id.slice(id.lastIndexOf("/") + 1))
			: undefined;
		const known = own ?? resolveModelReference(id, index);
		const bundled = known?.cost;
		const needsPrice = !bundled || (bundled.input === 0 && bundled.output === 0);
		const fallback = needsPrice || !known?.name ? lookup?.(id, text(row, "owned_by")) : undefined;
		const cost = needsPrice ? fallback?.cost ?? bundled : bundled;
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
			name: known?.name ?? fallback?.name ?? text(row, "display_name") ?? id,
			api,
			reasoning: levels.length > 0 || known?.reasoning === true,
			...(thinking ? { thinking } : {}),
			input: modalities?.includes("image") ? ["text", "image"] : ["text"],
			cost: cost ?? {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
			},
			contextWindow,
			maxTokens: Math.min(known?.maxTokens ?? DEFAULT_MAX_TOKENS, contextWindow),
			...vendorLimits(known, api),
			...anthropicCompat(id, own),
		});
	}
	return [...models.values()];
}
