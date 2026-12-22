import type { UsageLimit, UsageProvider, UsageReport } from "@oh-my-pi/pi-ai";
import { CpaHttpError, type Fetch, fetchAccounts, isJson, type Json, number, requestJson, text } from "./cpa.ts";

export const PROVIDER_ID = "cpa";

interface Window {
	id: string;
	label: string;
	usedFraction: number;
	resetsAt?: number;
	durationMs?: number;
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

function timestamp(value: unknown): number | undefined {
	const parsed = typeof value === "string" ? Date.parse(value) : Number.NaN;
	return Number.isFinite(parsed) ? parsed : undefined;
}

export function claudeWindows(payload: Json): Window[] {
	const windows = new Map<string, Window>();
	const add = (id: string, label: string, percent: number | undefined, reset: unknown, durationMs: number) => {
		if (percent === undefined || windows.has(id)) return;
		windows.set(id, { id, label, usedFraction: percent / 100, resetsAt: timestamp(reset), durationMs });
	};
	const bucket = (key: string, id: string, label: string, durationMs: number) => {
		const value = payload[key];
		if (isJson(value)) add(id, label, number(value, "utilization"), value.resets_at, durationMs);
	};
	bucket("five_hour", "5h", "5h", 5 * HOUR_MS);
	bucket("seven_day", "7d", "7d", 7 * DAY_MS);
	bucket("seven_day_opus", "7d-opus", "7d Opus", 7 * DAY_MS);
	bucket("seven_day_sonnet", "7d-sonnet", "7d Sonnet", 7 * DAY_MS);
	for (const entry of Array.isArray(payload.limits) ? payload.limits.filter(isJson) : []) {
		const percent = number(entry, "percent");
		if (entry.kind === "session") add("5h", "5h", percent, entry.resets_at, 5 * HOUR_MS);
		else if (entry.kind === "weekly_all") add("7d", "7d", percent, entry.resets_at, 7 * DAY_MS);
		else if (entry.kind === "weekly_scoped") {
			const model = isJson(entry.scope) && isJson(entry.scope.model) ? text(entry.scope.model, "display_name") : undefined;
			if (model) add(`7d-${model.toLowerCase()}`, `7d ${model}`, percent, entry.resets_at, 7 * DAY_MS);
		}
	}
	return [...windows.values()];
}

function duration(seconds: number | undefined, fallback: string): string {
	if (!seconds) return fallback;
	return seconds % 86_400 === 0 ? `${seconds / 86_400}d` : `${Math.round(seconds / 3_600)}h`;
}

export function codexWindows(payload: Json): Window[] {
	const windows: Window[] = [];
	const add = (rateLimit: unknown, prefix: string) => {
		if (!isJson(rateLimit)) return;
		for (const slot of ["primary", "secondary"]) {
			const value = rateLimit[`${slot}_window`];
			const percent = isJson(value) ? number(value, "used_percent") : undefined;
			if (!isJson(value) || percent === undefined) continue;
			const seconds = number(value, "limit_window_seconds");
			const reset = number(value, "reset_at");
			windows.push({
				id: `${prefix}${slot}`,
				label: `${prefix}${duration(seconds, slot)}`,
				usedFraction: percent / 100,
				resetsAt: reset === undefined ? undefined : reset * 1_000,
				durationMs: seconds === undefined ? undefined : seconds * 1_000,
			});
		}
	};
	add(payload.rate_limit, "");
	for (const extra of Array.isArray(payload.additional_rate_limits) ? payload.additional_rate_limits : []) {
		if (isJson(extra)) add(extra.rate_limit, `${text(extra, "limit_name") ?? "extra"} `);
	}
	return windows;
}

/** CPA's normalized shape, served by its quota plugins and `quota_probe` credentials. */
export function normalizedWindows(payload: Json): Window[] {
	const windows: Window[] = [];
	for (const group of Array.isArray(payload.groups) ? payload.groups.filter(isJson) : []) {
		for (const bucket of Array.isArray(group.buckets) ? group.buckets.filter(isJson) : []) {
			const remaining = number(bucket, "remainingFraction");
			if (remaining === undefined) continue;
			const label = [text(group, "displayName"), text(bucket, "window")].filter(Boolean).join(" ") || "quota";
			windows.push({
				id: `${windows.length}-${label}`,
				label,
				usedFraction: 1 - remaining,
				resetsAt: timestamp(bucket.resetTime),
			});
		}
	}
	return windows;
}

/** CPA replaces `$TOKEN$` with the account's token server-side, so upstream tokens never reach omp. */
async function upstream(call: (path: string, body: unknown) => Promise<Json>, authIndex: string, url: string, header: Json) {
	const reply = await call("/api-call", {
		auth_index: authIndex,
		method: "GET",
		url,
		header: { Authorization: "Bearer $TOKEN$", Accept: "application/json", ...header },
	});
	const status = number(reply, "status_code");
	if (status !== 200) throw new Error(`upstream HTTP ${status ?? "unknown"}`);
	const payload: unknown = JSON.parse(text(reply, "body") ?? "null");
	if (!isJson(payload)) throw new Error("unexpected upstream response");
	return payload;
}

async function accountWindows(call: (path: string, body: unknown) => Promise<Json>, account: Json): Promise<Window[]> {
	const authIndex = text(account, "auth_index");
	if (!authIndex) throw new Error("no auth_index");
	const isOAuth = account.account_type !== "api_key";
	if (account.provider === "claude" && isOAuth) {
		return claudeWindows(
			await upstream(call, authIndex, "https://api.anthropic.com/api/oauth/usage", {
				"anthropic-beta": "oauth-2025-04-20",
			}),
		);
	}
	if (account.provider === "codex" && isOAuth) {
		const accountId = isJson(account.id_token) ? text(account.id_token, "chatgpt_account_id") : undefined;
		return codexWindows(
			await upstream(call, authIndex, "https://chatgpt.com/backend-api/wham/usage", {
				"User-Agent": "codex_cli_rs",
				...(accountId ? { "ChatGPT-Account-Id": accountId } : {}),
			}),
		);
	}
	return normalizedWindows(await call("/quota/fetch", { auth_index: authIndex }));
}

function toLimit(account: Json, name: string, window: Window): UsageLimit {
	const usedFraction = Math.max(0, window.usedFraction);
	return {
		id: `${text(account, "auth_index")}:${window.id}`,
		label: `${text(account, "provider") ?? "unknown"} · ${name} · ${window.label}`,
		scope: { provider: PROVIDER_ID, windowId: window.id },
		window: { id: window.id, label: window.label, durationMs: window.durationMs, resetsAt: window.resetsAt },
		amount: {
			unit: "percent",
			used: usedFraction * 100,
			limit: 100,
			remaining: Math.max(0, 100 - usedFraction * 100),
			usedFraction,
			remainingFraction: Math.max(0, 1 - usedFraction),
		},
		status: usedFraction >= 1 ? "exhausted" : usedFraction >= 0.8 ? "warning" : "ok",
	};
}

/** Shared by the account list and all account queries of one report. */
const REPORT_TIMEOUT_MS = 10_000;

/** Keys CPA answered 401 for. Five wrong attempts ban the client IP for 30 minutes, so each is tried once. */
const rejectedKeys = new Set<string>();

/** An account that fails keeps its windows from `previous` until they reset. */
export async function fetchCpaUsage(
	fetcher: Fetch,
	root: string,
	managementKey: string,
	previous?: UsageReport,
	timeoutMs = REPORT_TIMEOUT_MS,
): Promise<UsageReport> {
	const signal = AbortSignal.timeout(timeoutMs);
	const report = (limits: UsageLimit[], notes: string[]): UsageReport => ({
		provider: PROVIDER_ID,
		fetchedAt: Date.now(),
		limits,
		...(notes.length > 0 ? { notes } : {}),
		metadata: { accountId: PROVIDER_ID, endpoint: root },
	});
	const identity = `${root}\0${managementKey}`;
	const rejected = "CPA rejected the management key. Run /login cpa again.";
	if (rejectedKeys.has(identity)) return report([], [rejected]);

	let accounts: Json[];
	try {
		accounts = await fetchAccounts(fetcher, root, managementKey, signal);
	} catch (error) {
		// Reported as a note: throwing an auth status would make omp distrust the model API key as well.
		if (error instanceof CpaHttpError && error.status === 401) {
			rejectedKeys.add(identity);
			return report([], [rejected]);
		}
		if (error instanceof CpaHttpError && error.status === 403) return report([], [`CPA management: ${error.message}`]);
		throw error;
	}

	const call = (path: string, body: unknown) =>
		requestJson(fetcher, `${root}/v0/management${path}`, managementKey, { body, signal });
	const results = await Promise.all(
		accounts
			.filter(account => account.disabled !== true)
			.map(async account => {
				const name = text(account, "email") ?? text(account, "label") ?? text(account, "name") ?? "account";
				try {
					const windows = await accountWindows(call, account);
					if (windows.length > 0) return { limits: windows.map(window => toLimit(account, name, window)) };
					return { limits: [], note: `${name}: no quota data` };
				} catch (error) {
					const unsupported = error instanceof CpaHttpError && (error.status === 501 || error.status === 404);
					const reason = unsupported
						? `quota not supported for ${text(account, "provider") ?? "this provider"}`
						: signal.aborted
							? "timed out"
							: error instanceof Error
								? error.message
								: String(error);
					const prefix = `${text(account, "auth_index")}:`;
					const kept = unsupported
						? []
						: (previous?.limits ?? []).filter(
								limit => limit.id.startsWith(prefix) && (limit.window?.resetsAt ?? Infinity) > Date.now(),
							);
					return { limits: kept, timedOut: signal.aborted, note: `${name}: ${reason}${kept.length > 0 ? ", showing earlier data" : ""}` };
				}
			}),
	);
	const result = report(
		results.flatMap(result => result.limits),
		results.flatMap(result => (result.note ? [result.note] : [])),
	);
	if (results.some(account => account.timedOut)) result.metadata = { ...result.metadata, timedOut: true };
	return result;
}

/** How long an opening `/usage` panel waits before it gets the previous report. */
const PATIENCE_MS = 1_500;
/** A background result this recent answers the next read without another query. */
const READY_MS = 60_000;
/** Lets omp store a returned report first: invalidating earlier makes omp repeat the read at once. */
const EXPIRE_DELAY_MS = 100;

interface Refresh {
	running?: Promise<UsageReport>;
	latest?: UsageReport;
	/** `latest` came from a query and no read has returned it yet. */
	unread?: boolean;
}

/**
 * omp opens `/usage` only after every provider answered, so a slow query returns the previous report and
 * finishes in the background. omp would cache that report as a new one and answer the panel's Refresh from
 * it, so `session.invalidate` expires it. A read during the background query is that Refresh and waits.
 * Without a session (`omp usage`) there is no next read, so the query is awaited.
 */
export function createUsageProvider(
	session: { invalidate?: () => Promise<void> },
	patienceMs = PATIENCE_MS,
): UsageProvider {
	const refreshes = new Map<string, Refresh>();
	return {
		id: PROVIDER_ID,
		// One exhausted CPA account must not steer omp's own credential selection; CPA rotates accounts itself.
		onDemandOnly: true,
		supports: ({ credential }) => Boolean(credential.enterpriseUrl && credential.refreshToken),
		async fetchUsage({ credential }, ctx) {
			const { enterpriseUrl: root, refreshToken: managementKey } = credential;
			if (!root || !managementKey) return null;
			const identity = `${root}\0${managementKey}`;
			const refresh = refreshes.get(identity) ?? {};
			refreshes.set(identity, refresh);
			const expire = (): void => {
				setTimeout(() => {
					session.invalidate?.().catch(error => ctx.logger?.debug("CPA usage expiry failed", { error: String(error) }));
				}, EXPIRE_DELAY_MS);
			};
			// omp caches every report for minutes, on disk too; one with a timeout must not block a retry.
			const deliver = (report: UsageReport): UsageReport => {
				refresh.unread = false;
				if (report.metadata?.timedOut) expire();
				return report;
			};

			if (refresh.latest && refresh.unread) {
				refresh.unread = false;
				if (Date.now() - refresh.latest.fetchedAt < READY_MS) return deliver(refresh.latest);
			}
			// Expiring omp's copy also drops `ctx.previousReport`, so keep it here.
			refresh.latest ??= ctx.previousReport ?? undefined;
			const previous = refresh.latest;
			const joined = refresh.running !== undefined;
			refresh.running ??= fetchCpaUsage((url, init) => ctx.fetch(url, init), root, managementKey, previous)
				.then(report => {
					refresh.unread = true;
					return (refresh.latest = report);
				})
				.finally(() => {
					refresh.running = undefined;
				});
			const { running } = refresh;
			if (!previous || !session.invalidate) return deliver(await running);

			const settled = running.catch(error => {
				ctx.logger?.debug("CPA usage refresh failed", { error: String(error) });
				return undefined;
			});
			const fresh = await (joined ? settled : Promise.race([settled, Bun.sleep(patienceMs)]));
			if (fresh) return deliver(fresh);
			expire();
			return previous;
		},
	};
}
