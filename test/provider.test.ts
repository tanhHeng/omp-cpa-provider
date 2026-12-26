import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { afterAll, beforeEach, expect, test } from "bun:test";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { login } from "../src/index.ts";
import { type Fetch, normalizeRoot } from "../src/cpa.ts";
import { toModels } from "../src/models.ts";
import { createCatalogLookup } from "../src/pricing.ts";
import { createUsageProvider, fetchCpaUsage } from "../src/usage.ts";

let accountRequests = 0;
let accountDelay = 1_000;
let hangingAccount = "";
let upstreamCalls: { url: string; header: Record<string, string> }[] = [];

const server = Bun.serve({
	port: 0,
	async fetch(request) {
		const { pathname } = new URL(request.url);
		const key = request.headers.get("authorization");
		if (pathname === "/v1/models") {
			return key === "Bearer api"
				? Response.json({ models: [{ slug: "gpt-5.5" }] })
				: Response.json({ error: "invalid" }, { status: 401 });
		}
		if (pathname === "/v0/management/auth-files") accountRequests++;
		if (key !== "Bearer mgmt") return Response.json({ error: "invalid management key" }, { status: 401 });
		if (pathname === "/v0/management/auth-files") {
			return Response.json({
				files: [
					{ auth_index: "a", provider: "claude", email: "claude@x" },
					{ auth_index: "b", provider: "codex", email: "codex@x", id_token: { chatgpt_account_id: "acct" } },
					{ auth_index: "c", provider: "kimi", email: "kimi@x" },
					{ auth_index: "d", provider: "codex", email: "broken@x" },
					{ auth_index: "e", provider: "claude", email: "off@x", disabled: true },
				],
			});
		}
		const body = (await request.json()) as { auth_index: string; url: string; header: Record<string, string> };
		if (pathname === "/v0/management/api-call") {
			upstreamCalls.push(body);
			if (body.auth_index === hangingAccount) await Bun.sleep(accountDelay);
			if (body.auth_index === "d") return Response.json({ status_code: 401, body: "{}" });
			const payload =
				body.auth_index === "a"
					? { five_hour: { utilization: 25, resets_at: "2030-01-01T00:00:00Z" }, seven_day: { utilization: 100 } }
					: { rate_limit: { primary_window: { used_percent: 40, limit_window_seconds: 18_000, reset_at: 1_900_000_000 } } };
			return Response.json({ status_code: 200, body: JSON.stringify(payload) });
		}
		return Response.json({ error: "no quota provider available for credential" }, { status: 501 });
	},
});
const root = `http://127.0.0.1:${server.port}`;

beforeEach(() => {
	accountRequests = 0;
	accountDelay = 1_000;
	hangingAccount = "";
	upstreamCalls = [];
});
afterAll(() => server.stop(true));

function answers(...values: string[]) {
	return { onAuth() {}, onPrompt: async () => values.shift() ?? "" };
}

test("root accepts pasted endpoints and keeps proxy prefixes", () => {
	expect(normalizeRoot("127.0.0.1:8317")).toBe("http://127.0.0.1:8317");
	expect(normalizeRoot("https://x.dev/cpa/v1/")).toBe("https://x.dev/cpa");
	expect(() => normalizeRoot("https://user:pw@x.dev")).toThrow();
});

test("models use the vendor protocol and skip hidden or duplicate rows", () => {
	const models = toModels([
		{ slug: "team/claude-opus-4-6" },
		{ slug: "gpt-5.5", context_window: 272_000, supported_reasoning_levels: [{ effort: "high" }, { effort: "ultra" }] },
		{ slug: "gpt-5.5" },
		{ slug: "gemini-2.5-pro", input_modalities: ["text", "image"] },
		{ slug: "gpt-image-2", visibility: "hide" },
	]);
	expect(models.map(model => [model.id, model.api as string])).toEqual([
		["team/claude-opus-4-6", "anthropic-messages"],
		["gpt-5.5", "openai-responses"],
		["gemini-2.5-pro", "openai-completions"],
	]);
	expect(models[1]?.contextWindow).toBe(272_000);
	expect(models[1]?.thinking?.efforts as unknown).toEqual(["high"]);
	expect(models[2]?.input).toEqual(["text", "image"]);
});

test("Claude models use Anthropic's limits instead of a reseller's", () => {
	for (const model of toModels([{ slug: "claude-haiku-4-5-20251001" }, { slug: "team/claude-haiku-4-5-20251001" }])) {
		// Anthropic rejects a request for more output tokens than this.
		expect(model.maxTokens).toBeLessThanOrEqual(64_000);
		expect(model.reasoning).toBe(true);
		expect(model.thinking).toBeDefined();
	}
});

/** The models omp ends up with after it loads `ids` from CPA. */
async function loadThroughOmp(ids: string[]) {
	const dir = await mkdtemp(join(tmpdir(), "omp-cpa-provider-"));
	const auth = await AuthStorage.create(join(dir, "agent.db"));
	try {
		const registry = new ModelRegistry(auth, join(dir, "models.yml"), { cacheDbPath: join(dir, "models.db") });
		registry.registerProvider("cpa", {
			baseUrl: `${root}/v1`,
			api: "openai-responses",
			apiKey: "api",
			fetchDynamicModels: async () => toModels(ids.map(slug => ({ slug, input_modalities: ["text", "image"] }))),
		}, "test");
		await registry.refreshProvider("cpa", "online");
		return ids.map(id => registry.find("cpa", id));
	} finally {
		auth.close();
		await rm(dir, { recursive: true, force: true });
	}
}

test("omp applies the vendor's image limit and cache lifetimes to CPA models", async () => {
	// omp's own reference for Haiku 4.5 comes from a reseller without these rules.
	const [opus, haiku, gpt, unknown] = await loadThroughOmp([
		"claude-opus-4-6",
		"team/claude-haiku-4-5-20251001",
		"gpt-5.5",
		"private",
	]);
	// Without a limit omp sends 5 images; without a lifetime it assumes 300 seconds.
	for (const model of [opus, haiku, gpt]) expect(model?.imageCountBudget).toBeGreaterThan(5);
	for (const model of [opus, haiku]) expect(model?.promptCache?.long).toBeGreaterThan(300);
	expect(unknown).toBeDefined();
	expect(unknown?.imageCountBudget).toBeUndefined();
});

test("omp sends effort changes as messages only for ids that CPA lists under Anthropic's own name", async () => {
	const [opus, sonnet, ...others] = await loadThroughOmp([
		"claude-opus-5",
		"claude-sonnet-5-5",
		"claude-opus-4-6", // does not support it
		"claude-opus-5-5-high", // Antigravity
		"copilot/claude-opus-5",
	]);
	for (const model of [opus, sonnet]) {
		expect(model?.compat).toMatchObject({ supportsPerMessageEffort: true, supportsMidConversationSystem: true });
	}
	for (const model of others) expect(model?.compat).toMatchObject({ supportsPerMessageEffort: false });
});

test("omp uses Claude controls independently of effort support without opting into first-party transport", async () => {
	const [opus, older, haiku] = await loadThroughOmp(["claude-opus-5-6", "claude-opus-4-8", "claude-haiku-4-5-20251001"]);
	expect(opus?.compat).toMatchObject({
		supportsMidConversationToolChanges: true,
		supportsTurnScopedSystem: true,
		supportsThinkingBindingControls: true,
		supportsThinkingDisplayUpdates: true,
		replayUnsignedThinking: false,
		officialEndpoint: false,
		supportsLongCacheRetention: false,
	});
	expect(older?.compat).toMatchObject({
		supportsMidConversationSystem: true,
		supportsTurnScopedSystem: true,
		supportsMidConversationToolChanges: true,
		supportsPerMessageEffort: false,
		supportsThinkingBindingControls: false,
		supportsThinkingDisplayUpdates: false,
	});
	expect(haiku?.compat).toMatchObject({
		supportsTurnScopedSystem: false,
		supportsMidConversationToolChanges: false,
		replayUnsignedThinking: false,
	});
});

test("Claude variants and prefixed routes keep omp's proxy behavior for tool changes and unsigned history", async () => {
	for (const model of await loadThroughOmp(["claude-opus-5-5-high", "team/claude-opus-5-6"])) {
		expect(model?.compat).toMatchObject({
			supportsMidConversationToolChanges: false,
			supportsTurnScopedSystem: false,
			supportsThinkingBindingControls: false,
			supportsThinkingDisplayUpdates: false,
			replayUnsignedThinking: true,
		});
	}
});

const free = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

test("bundled prices cover inferred variants without contacting models.dev", () => {
	const ids = ["claude-opus-4-6-thinking", "gpt-5.5-high", "gemini-3-pro-preview", "kimi-k2.5"];
	const models = toModels([...ids.map(id => ({ id })), { id: "private", visibility: "hide" }], () => {
		throw new Error("unexpected fallback");
	});
	for (const model of models) expect(model.cost.output).toBeGreaterThan(0);
});

test("a bundled model with zero input and output rates gets its exact fallback price", async () => {
	const rows = [{ id: "qwen3-coder-plus" }];
	const ready = Promise.withResolvers<void>();
	const prices = createCatalogLookup(async () => Response.json({
		alibaba: { models: { "qwen3-coder-plus": { cost: { input: 0, output: 4 } } } },
	}), ready.resolve);
	expect(toModels(rows, prices.lookup)[0]?.cost).toMatchObject({ input: 0, output: 0 });
	await ready.promise;
	expect(toModels(rows, prices.lookup)[0]?.cost).toMatchObject({ input: 0, output: 4 });
});

test("discovery returns before the shared public request and keeps bundled prices", async () => {
	const feed = Promise.withResolvers<Response>();
	const ready = Promise.withResolvers<void>();
	const requests: [string, string | null][] = [];
	const fetcher: Fetch = async (url, init) => {
		requests.push([url, new Headers(init?.headers).get("authorization")]);
		return feed.promise;
	};
	const prices = createCatalogLookup(fetcher, ready.resolve);
	const rows = [{ id: "gpt-5.5" }, { id: "new-model" }, { id: "unlisted" }];
	const initial = toModels(rows, prices.lookup);
	expect(initial[0]?.cost.output).toBeGreaterThan(0);
	expect(initial[1]?.cost).toEqual(free);
	feed.resolve(Response.json({
		openai: { models: { "gpt-5.5": { cost: { input: 999, output: 999 } } } },
		one: { models: { "new-model": { cost: { input: 2.25, output: 12, cache_read: 0.25 } } } },
	}));
	await ready.promise;
	const models = toModels(rows, prices.lookup);
	expect(models[0]?.cost).toEqual(initial[0]?.cost);
	expect(models[1]?.cost).toEqual({ input: 2.25, output: 12, cacheRead: 0.25, cacheWrite: 0 });
	expect(models[2]?.cost).toEqual(free);
	expect(requests).toEqual([["https://models.dev/api.json", null]]);
});

test("name-only matches refresh discovery even when providers disagree on price", async () => {
	const ready = Promise.withResolvers<void>();
	const catalog = createCatalogLookup(async () => Response.json({
		one: { models: { custom: { name: "Custom", cost: { input: 1, output: 2 } }, other: { name: "A" } } },
		two: { models: { custom: { name: "Custom", cost: { input: 3, output: 4 } }, other: { name: "B" } } },
	}), ready.resolve);
	const discover = () => toModels([{ id: "custom", display_name: "CPA" }, { id: "other" }], catalog.lookup);
	expect(discover()[0]?.name).toBe("CPA");
	await ready.promise;
	const [custom, other] = discover();
	expect(custom).toMatchObject({ name: "Custom", cost: free });
	expect(other?.name).toBe("other");
});

test("pricing distinguishes CPA namespaces, provider IDs, ambiguous names and unknown variants", async () => {
	const ids = ["team/claude-opus-4-6", "one/shared", "shared", "new-model", "claude-opus-4-6-custom", "bad"];
	const ready = Promise.withResolvers<void>();
	const prices = createCatalogLookup(async () => {
		return Response.json({
			anthropic: { models: { "claude-opus-4-6": { cost: { input: 3, output: 15, cache_read: 0.3, cache_write: 3.75 } } } },
			one: { models: { shared: { cost: { input: 1, output: 2 } }, bad: { cost: { input: -1, output: 4 } } } },
			two: { models: { shared: { cost: { input: 4, output: 5 } }, "new-model": { cost: { input: 0, output: 6 } } } },
		});
	}, ready.resolve);
	for (const id of ids) prices.lookup(id);
	await ready.promise;
	expect(ids.map(id => prices.lookup(id)?.cost ?? free)).toEqual([
		{ input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
		{ input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		free,
		{ input: 0, output: 6, cacheRead: 0, cacheWrite: 0 },
		free,
		free,
	]);
});

test("unavailable prices leave unknown models usable and allow a retry", async () => {
	for (const failure of [() => Response.error(), () => new Response("invalid"), () => Promise.reject(new Error("offline"))]) {
		let attempts = 0;
		const ready = Promise.withResolvers<void>();
		const prices = createCatalogLookup(async () => {
			if (++attempts === 1) return failure();
			return Response.json({ one: { models: { custom: { cost: { input: 1, output: 2 } } } } });
		}, ready.resolve);
		const discover = () => toModels([{ id: "custom" }], prices.lookup)[0];
		expect(discover()).toMatchObject({ id: "custom", cost: free });
		// Drain the rejected fetch or JSON parse before the next discovery.
		await setImmediate();
		expect(discover()?.cost).toEqual(free);
		await ready.promise;
		expect(discover()?.cost.output).toBe(2);
	}
});

test("login works without a management key and never probes management", async () => {
	const credentials = await login(answers(root, "api", ""), "http://unused");
	expect(credentials).toMatchObject({ access: "api", refresh: "", enterpriseUrl: root });
	expect(accountRequests).toBe(0);
});

test("login validates both keys separately", async () => {
	expect((await login(answers("", "api", "mgmt"), root)).refresh).toBe("mgmt");
	expect(login(answers(root, "bad", ""), root)).rejects.toThrow("API key check failed");
	expect(login(answers(root, "api", "bad"), root)).rejects.toThrow("management key check failed");
});

test("usage reports each account and isolates failures", async () => {
	const report = await fetchCpaUsage(fetch, root, "mgmt");
	expect(report.limits.map(limit => [limit.label, limit.amount.usedFraction, limit.status])).toEqual([
		["claude · claude@x · 5h", 0.25, "ok"],
		["claude · claude@x · 7d", 1, "exhausted"],
		["codex · codex@x · 5h", 0.4, "ok"],
	]);
	expect(report.limits[2]?.window?.resetsAt).toBe(1_900_000_000_000);
	expect(report.notes).toEqual(["kimi@x: quota not supported for kimi", "broken@x: upstream HTTP 401"]);
	expect(upstreamCalls.every(call => call.header.Authorization === "Bearer $TOKEN$")).toBe(true);
	expect(upstreamCalls.find(call => call.header["ChatGPT-Account-Id"])?.header["ChatGPT-Account-Id"]).toBe("acct");
});

test("a slow account times out without losing the others", async () => {
	hangingAccount = "a";
	const report = await fetchCpaUsage(fetch, root, "mgmt", undefined, 200);
	expect(report.limits.map(limit => limit.label)).toEqual(["codex · codex@x · 5h"]);
	expect(report.notes).toContain("claude@x: timed out");
	expect(report.metadata?.timedOut).toBe(true);
});

const params = {
	provider: "cpa",
	credential: { type: "oauth" as const, enterpriseUrl: root, refreshToken: "mgmt" },
};
const previousReport = { provider: "cpa", fetchedAt: 1, limits: [] };

test("an account that times out keeps its earlier quota until the window resets", async () => {
	const earlier = await fetchCpaUsage(fetch, root, "mgmt");
	const claude = earlier.limits.filter(limit => limit.id.startsWith("a:"));
	expect(claude).toHaveLength(2);
	const [active, reset] = claude;
	const previous = {
		...earlier,
		limits: [
			{ ...active!, window: { ...active!.window!, resetsAt: Date.now() + 60_000 } },
			{ ...reset!, window: { ...reset!.window!, resetsAt: Date.now() - 1 } },
		],
	};
	hangingAccount = "a";
	const report = await fetchCpaUsage(fetch, root, "mgmt", previous, 200);
	expect(report.limits.map(limit => limit.label)).toEqual([active!.label, "codex · codex@x · 5h"]);
	expect(report.limits[0]).toEqual(previous.limits[0]!);
	expect(report.notes).toContain("claude@x: timed out, showing earlier data");
});

test("a permanently failing account does not disable omp's cache", async () => {
	let invalidations = 0;
	const provider = createUsageProvider({ invalidate: async () => void invalidations++ });
	const report = await provider.fetchUsage(params, { fetch });
	expect(report?.notes).toContain("broken@x: upstream HTTP 401");
	await Bun.sleep(150);
	expect(invalidations).toBe(0);
});

test("a refresh during a slow query waits for its result", async () => {
	hangingAccount = "a";
	accountDelay = 200;
	const provider = createUsageProvider({ invalidate: async () => {} }, 20);
	const context = { fetch, previousReport };
	expect(await provider.fetchUsage(params, context)).toBe(previousReport);
	expect((await provider.fetchUsage(params, context))?.limits).toHaveLength(3);
	expect(accountRequests).toBe(1);
	// That result was shown, so the next read queries again.
	hangingAccount = "";
	await provider.fetchUsage(params, context);
	expect(accountRequests).toBe(2);
});

test("a finished background query answers the next read", async () => {
	hangingAccount = "a";
	accountDelay = 100;
	const expired = Promise.withResolvers<void>();
	const provider = createUsageProvider({ invalidate: async () => expired.resolve() }, 20);
	expect(await provider.fetchUsage(params, { fetch, previousReport })).toBe(previousReport);
	await expired.promise;
	await Bun.sleep(150);
	expect((await provider.fetchUsage(params, { fetch }))?.limits).toHaveLength(3);
	expect(accountRequests).toBe(1);
});

test("a slow query is awaited without a session or a previous report", async () => {
	hangingAccount = "a";
	accountDelay = 100;
	const oneOff = createUsageProvider({}, 20);
	expect((await oneOff.fetchUsage(params, { fetch, previousReport }))?.limits).toHaveLength(3);
	const first = createUsageProvider({ invalidate: async () => {} }, 20);
	expect((await first.fetchUsage(params, { fetch }))?.limits).toHaveLength(3);
});

test("a failed background query keeps the previous report", async () => {
	const provider = createUsageProvider({ invalidate: async () => {} }, 20);
	const failing = async () => {
		await Bun.sleep(60);
		throw new Error("offline");
	};
	const context = { fetch: failing as unknown as typeof fetch, previousReport };
	expect(await provider.fetchUsage(params, context)).toBe(previousReport);
	// omp's copy has expired by now, so the provider has to supply the previous report itself.
	expect(await provider.fetchUsage(params, { fetch: context.fetch })).toBe(previousReport);
	expect((await provider.fetchUsage(params, { fetch, previousReport }))?.limits).toHaveLength(3);
});

test("a rejected management key is sent only once", async () => {
	for (let attempt = 0; attempt < 6; attempt++) {
		expect((await fetchCpaUsage(fetch, root, "wrong")).notes?.[0]).toContain("rejected the management key");
	}
	expect(accountRequests).toBe(1);
});
