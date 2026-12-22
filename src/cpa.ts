export type Json = Record<string, unknown>;
export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

const TIMEOUT_MS = 15_000;

export class CpaHttpError extends Error {
	constructor(
		readonly status: number,
		message: string,
	) {
		super(message);
		this.name = "CpaHttpError";
	}
}

export function isJson(value: unknown): value is Json {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function text(record: Json, key: string): string | undefined {
	const value = record[key];
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

export function number(record: Json, key: string): number | undefined {
	const value = record[key];
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/** Server root without a trailing slash. Reverse-proxy path prefixes are kept; a pasted `/v1` is dropped. */
export function normalizeRoot(input: string): string {
	const trimmed = input.trim();
	const url = new URL(/^https?:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`);
	if (url.username || url.password || url.search || url.hash) {
		throw new Error("CPA URL must not contain credentials, a query or a fragment");
	}
	return `${url.origin}${url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "")}`;
}

/** `redirect: "error"` keeps keys from following a redirect to another host. */
export async function requestJson(
	fetcher: Fetch,
	url: string,
	key: string,
	options: { body?: unknown; signal?: AbortSignal } = {},
): Promise<Json> {
	const timeout = AbortSignal.timeout(TIMEOUT_MS);
	const response = await fetcher(url, {
		method: options.body === undefined ? "GET" : "POST",
		headers: {
			Authorization: `Bearer ${key}`,
			Accept: "application/json",
			...(options.body === undefined ? {} : { "Content-Type": "application/json" }),
		},
		body: options.body === undefined ? undefined : JSON.stringify(options.body),
		redirect: "error",
		signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
	});
	const payload: unknown = await response.json().catch(() => undefined);
	if (!response.ok) {
		const detail = isJson(payload) ? text(payload, "error") : undefined;
		throw new CpaHttpError(response.status, `HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
	}
	if (!isJson(payload)) throw new Error("CPA returned a non-JSON response");
	return payload;
}

/** The `client_version` form carries context windows, modalities and reasoning levels. */
export async function fetchCatalog(fetcher: Fetch, root: string, apiKey: string, signal?: AbortSignal): Promise<Json[]> {
	const payload = await requestJson(fetcher, `${root}/v1/models?client_version=pi`, apiKey, { signal });
	const rows = Array.isArray(payload.models) ? payload.models : payload.data;
	if (!Array.isArray(rows)) throw new Error("CPA model list has neither models nor data");
	return rows.filter(isJson);
}

export async function fetchAccounts(
	fetcher: Fetch,
	root: string,
	managementKey: string,
	signal?: AbortSignal,
): Promise<Json[]> {
	const payload = await requestJson(fetcher, `${root}/v0/management/auth-files`, managementKey, { signal });
	return Array.isArray(payload.files) ? payload.files.filter(isJson) : [];
}
