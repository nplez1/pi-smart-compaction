/**
 * Pure decision logic for the smart-compaction gate.
 *
 * The gate answers one question at the moment a user submits input to an idle
 * session: *should we compact before this turn starts?*
 *
 * Rationale (see README "Why"): pi's summarization request uses a different
 * system prompt and disables cache retention, so compaction can never hit the
 * conversation's prompt cache. Compacting therefore substitutes one full-price
 * read of the context (the summary) for the full-price read the resumed turn
 * would otherwise pay — and in exchange, every later turn of the resumed burst
 * stops re-reading the inherited context at cache-read rates. That is net
 * positive only when the context is large and the previous turn is no longer in
 * cache.
 *
 * Keeping this module free of pi imports makes the boundaries testable.
 */

/** Default context floor, in tokens. Below this a resume burst rarely repays a summary. */
export const DEFAULT_CONTEXT_FLOOR_TOKENS = 60_000;

/** Fallback idle threshold when the model declares no prompt-cache lifetime. */
export const DEFAULT_TTL_MS = 5 * 60 * 1000;

/**
 * `compaction.keepRecentTokens` default: the recent tail pi never summarizes, in
 * tokens. Below this a `ctx.compact()` call has nothing to work on.
 */
export const DEFAULT_KEEP_RECENT_TOKENS = 20_000;

/** Share of the context window added to that tail while the setting is unset. */
export const KEEP_RECENT_WINDOW_PERCENT = 5;

/**
 * The tail pi keeps for a model whose window is `contextWindow`, when the
 * `compaction.keepRecentTokens` setting is unset: the larger of 20k and 5% of
 * the window (so 20000 up to 400k, 50000 on a 1M window).
 *
 * It is the fallback for `resolveKeepRecentTokens` in `pi-state.ts`, which asks
 * pi's own settings manager first; this copy only has to describe the documented
 * default for a host where that call is unavailable.
 */
export function defaultKeepRecentTokens(contextWindow?: number | null): number {
	const window = positiveTokens(contextWindow);
	if (window === undefined) return DEFAULT_KEEP_RECENT_TOKENS;
	return Math.max(DEFAULT_KEEP_RECENT_TOKENS, Math.floor((window * KEEP_RECENT_WINDOW_PERCENT) / 100));
}

/**
 * Idle thresholds for providers whose server-side prompt cache outlives the
 * 5-minute fallback. Keyed by provider id, in milliseconds.
 *
 * DeepSeek caches every prompt on disk by default and keeps a cached prefix
 * until it has gone unused for "a few hours to a few days"
 * (https://api-docs.deepseek.com/guides/kv_cache/). Its cache-hit rate is about
 * 1/50 of the miss rate and cache writes are free, so a resume ten minutes
 * later is an ordinary cheap cache read. Treating that as a miss pays a
 * full-price summary *and* throws the cached prefix away, because the summary
 * starts a fresh prefix. 24h is a deliberately conservative reading of "hours
 * to days": it still compacts genuinely cold sessions, but never a same-day
 * one.
 *
 * DeepInfra resells the same checkpoint with a best-effort, memory-resident
 * cache, and its lifetime is measured in hours rather than days. Across this
 * machine's DeepInfra traffic the distribution is bimodal: every resume under
 * ~1.5h was a near-total cache hit (miss share under 1%), and from ~2h20m on
 * the cache was gone (cacheRead 0, the whole prompt re-billed). 2h sits on that
 * boundary. It is far above the 5-minute fallback that used to apply here —
 * which compacted DeepInfra sessions ~24x too eagerly, paying for a summary to
 * replace a cache read that was still warm.
 *
 * The two policies differ by an order of magnitude, so the provider has to be
 * the one that actually served the last request: see `servingProvider` on
 * `TtlOptions`.
 *
 * OpenAI's prompt cache lifetime is 30 minutes. Per-model overrides are
 * available via `idleThresholdByModel`.
 */
export const PROVIDER_TTL_MS: Readonly<Record<string, number>> = {
	deepseek: 24 * 60 * 60 * 1000,
	deepinfra: 2 * 60 * 60 * 1000,
	openai: 30 * 60 * 1000,
};

/**
 * Upper bound on the idle threshold for a routing virtual model whose serving
 * side is unknown: the shortest cache lifetime among the sides it can forward
 * to (`deepseek-flash-auto` runs on DeepSeek at 24h or DeepInfra at 2h, so 2h).
 *
 * A virtual model's own provider describes nothing that holds the cache, so
 * before the first assistant turn — and on a resume whose branch carries none —
 * the router would otherwise inherit DeepSeek's 24h and treat a DeepInfra
 * context as warm for a day. The shortest side is what the threshold can stand
 * behind instead.
 *
 * Once `servingProvider` names a side, that side's real policy wins (see
 * `resolveCacheTtl`): routing is sticky per turn, so the side that just answered
 * is the best available prediction, and it measures 24h on DeepSeek and 2h on
 * DeepInfra.
 *
 * `dot-pi/agent/extensions/cache-keepalive.ts` caps the same model at the same
 * 2h (`ROUTED_TTL_CAP_SECONDS`), because a refresh it schedules has to work
 * whichever side answers next. The two extensions answer the same question
 * about the same model, so the numbers must not drift — this is the shared floor.
 */
export const ROUTED_TTL_CAP_MS = 2 * 60 * 60 * 1000;

/**
 * Built-in model policies for providers that multiplex models from different
 * vendors. GitHub Copilot exposes OpenAI models as `github-copilot/gpt-*`, but
 * also exposes Claude, Gemini, Grok, and other model families, so the provider
 * alone is not specific enough for an OpenAI cache policy.
 */
export const MODEL_TTL_MS: Readonly<Record<string, number>> = {
	"github-copilot/gpt-*": 30 * 60 * 1000,
};

export type GateReason =
	| "disabled"
	| "no-context"
	| "below-floor"
	| "not-idle-enough"
	| "already-compacted"
	| "nothing-to-compact"
	| "compact";

export interface GateDecision {
	compact: boolean;
	reason: GateReason;
}

/**
 * What pi would have to summarize on this branch, when known.
 *
 * Pi refuses to compact before any extension hook runs when the branch's newest
 * entry already is a compaction, or when every remaining message fits in the
 * recent tail it always keeps (`compaction.keepRecentTokens`). Its refusal
 * surfaces as a red `Compaction failed: Nothing to compact (session too small)`
 * line that no `onError` handler can suppress, so the gate asks first.
 */
export interface Compactability {
	/** The branch's newest entry is a compaction: pi answers "Already compacted". */
	alreadyCompacted: boolean;
	/**
	 * Estimated tokens of the messages a compaction would summarize — the context
	 * without the system prompt and tools pi always sends. Null when unknown.
	 */
	compactableTokens: number | null;
	/** Pi's `compaction.keepRecentTokens` for the active model. */
	keepRecentTokens: number;
}

/**
 * Whether pi has nothing left to summarize on this branch: its newest entry is
 * already a compaction, or every message fits in the tail it always keeps.
 *
 * `/smart-compaction force` asks this before calling `ctx.compact()` so an
 * explicit command explains itself instead of surfacing pi's own error.
 */
export function hasNothingToCompact(compactability: Compactability | undefined): boolean {
	if (!compactability) return false;
	if (compactability.alreadyCompacted) return true;
	const tokens = compactability.compactableTokens;
	return tokens !== null && tokens < compactability.keepRecentTokens;
}

export interface GateInput {
	enabled: boolean;
	/** Estimated projection tokens for the active model, or null/undefined when unknown. */
	contextTokens: number | null | undefined;
	/** Milliseconds since the last model request on this branch, or null when unknown. */
	idleMs: number | null | undefined;
	/** Idle threshold: the model's prompt-cache lifetime, or a configured value. */
	ttlMs: number;
	/** Minimum context size worth compacting. */
	floorTokens: number;
	/**
	 * What pi would summarize, or undefined when it could not be determined. The
	 * caller fills this only after the cheap checks above pass: projecting the
	 * branch costs more than reading the token estimate.
	 */
	compactability?: Compactability | undefined;
}

export interface FloorInput {
	/** Configured share of the context window, e.g. `15` for 15%. Unset means flat tokens. */
	percent?: number | undefined;
	/** Flat floor used when no percentage is set or the window is unknown. */
	floorTokens: number;
	/** The active model's context window, when known. */
	contextWindow?: number | null;
}

export interface FloorResolution {
	/** Token floor the gate compares against. */
	tokens: number;
	/** The percentage the floor came from, when it was window-relative. */
	percent: number | undefined;
	/** The window `percent` was applied to, when known. */
	contextWindow: number | undefined;
}

/**
 * Resolve the gate's token floor.
 *
 * A configured `contextFloorPercent` makes the floor relative to the model: 15%
 * of a 1M window is 157k, of a 200k window 30k, so the same percentage is
 * equally strict wherever it is applied. The flat `contextFloorTokens` remains
 * the fallback for a config that sets no percentage and for a model that
 * declares no window — a relative floor cannot be computed without one, and
 * silently treating it as zero would compact every resume.
 */
export function resolveFloor(input: FloorInput): FloorResolution {
	const { percent, floorTokens, contextWindow } = input;
	const window = positiveTokens(contextWindow);
	const share = positiveTokens(percent);
	if (share !== undefined && window !== undefined) {
		return { tokens: Math.round((window * share) / 100), percent: share, contextWindow: window };
	}
	return { tokens: floorTokens, percent: undefined, contextWindow: undefined };
}

function positiveTokens(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function evaluateGate(input: GateInput): GateDecision {
	if (!input.enabled) {
		return { compact: false, reason: "disabled" };
	}
	const tokens = input.contextTokens;
	if (tokens === null || tokens === undefined || !Number.isFinite(tokens)) {
		// Right after a compaction (or before the first response) the estimate is
		// unknown; compacting again would be both unnecessary and possibly recursive.
		return { compact: false, reason: "no-context" };
	}
	if (tokens < input.floorTokens) {
		return { compact: false, reason: "below-floor" };
	}
	const idle = input.idleMs;
	if (idle === null || idle === undefined || !Number.isFinite(idle) || idle < input.ttlMs) {
		// Cache is probably still warm: a compaction summary would cost more than
		// the cache-read it replaces.
		return { compact: false, reason: "not-idle-enough" };
	}
	const compactability = input.compactability;
	if (compactability?.alreadyCompacted) {
		// pi would answer "Already compacted" and paint an error, so do not ask.
		return { compact: false, reason: "already-compacted" };
	}
	if (
		compactability &&
		compactability.compactableTokens !== null &&
		compactability.compactableTokens < compactability.keepRecentTokens
	) {
		// Every message fits in the recent tail pi always keeps, leaving nothing to
		// summarize: pi throws "Nothing to compact (session too small)" before any
		// extension hook runs, and the TUI shows that as a red error line.
		return { compact: false, reason: "nothing-to-compact" };
	}
	return { compact: true, reason: "compact" };
}

export interface PromptCacheLike {
	/** Prompt-cache lifetime in seconds for the short (default) retention tier. */
	short?: number;
	long?: number;
}

/** The parts of a pi model this module needs; all optional so tests stay small. */
export interface CacheModelLike {
	id?: string;
	provider?: string;
	/** Pi's api for the model; `pi-virtual` marks a routing selection. */
	api?: string;
	promptCache?: PromptCacheLike;
}

/**
 * Whether this model is a routing selection rather than the model that serves
 * the request. A virtual model forwards each turn to a physical side, so its
 * own provider, lifetime, and price describe nothing that holds the cache.
 */
export function isRoutingSelection(model: CacheModelLike | undefined): boolean {
	return model?.api === "pi-virtual";
}

/** Where the idle threshold came from, for the status line and `/smart-compaction`. */
export type TtlSource =
	| "configured"
	| "model-override"
	| "model-declared"
	| "model-policy"
	| "provider-policy"
	| "routed-cap"
	| "default";

export interface TtlResolution {
	ms: number;
	source: TtlSource;
}

export interface TtlOptions {
	/** Global override (`idleThresholdMs`). */
	configuredMs?: number;
	/** Per-model overrides (`idleThresholdByModel`), keyed by pattern. */
	byModel?: Readonly<Record<string, number>>;
	/**
	 * The provider that actually served the last request, when it differs from
	 * `model.provider`. A routing virtual model reports its own provider while
	 * forwarding to a physical one — `deepseek/deepseek-flash-auto` runs on
	 * DeepSeek (24h cache) or DeepInfra (2h) per request — and those policies
	 * differ by an order of magnitude, so the physical provider is what the
	 * policy has to key on. Without it, every routed session would inherit
	 * DeepSeek's 24h and never compact a DeepInfra context that has gone cold.
	 */
	servingProvider?: string | undefined;
}

function positiveMs(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Glob match where `*` is the only wildcard, case-insensitive. */
function matchesPattern(pattern: string, value: string): boolean {
	const escaped = pattern.toLowerCase().replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
	return new RegExp(`^${escaped}$`).test(value);
}

/** Characters a pattern pins down; used to make "most specific wins" order-independent. */
function specificity(pattern: string): number {
	return pattern.replace(/\*/g, "").length;
}

/**
 * Resolve a per-model override against `provider/modelId`, the bare model id, or
 * the provider id. The most specific matching pattern wins, so config key order
 * does not matter.
 */
function matchModelTtl(
	model: CacheModelLike | undefined,
	byModel: Readonly<Record<string, number>> | undefined,
): number | undefined {
	if (!model || !byModel) return undefined;
	const keys = new Set<string>();
	const id = model.id?.trim();
	const provider = model.provider?.trim();
	if (provider && id) keys.add(`${provider}/${id}`);
	if (id) keys.add(id);
	if (provider) keys.add(provider);
	if (keys.size === 0) return undefined;
	const entries = Object.entries(byModel)
		.map(([pattern, ms]) => [pattern, positiveMs(ms)] as const)
		.filter((entry): entry is readonly [string, number] => entry[1] !== undefined)
		.sort(([a], [b]) => specificity(b) - specificity(a));
	for (const [pattern, ms] of entries) {
		for (const key of keys) {
			if (matchesPattern(pattern, key)) return ms;
		}
	}
	return undefined;
}

/**
 * Resolve the idle threshold, most authoritative source first:
 *
 * 1. the global `idleThresholdMs` override;
 * 2. a matching `idleThresholdByModel` override;
 * 3. the model's declared `promptCache.short` (seconds);
 * 4. a built-in model policy (`MODEL_TTL_MS`, e.g. GitHub Copilot's `gpt-*` models: 30m);
 * 5. a built-in provider policy (`PROVIDER_TTL_MS`, e.g. DeepSeek 24h, DeepInfra
 *    2h, or OpenAI 30m);
 * 6. the 5-minute default that matches pi's own cache-stats assumption.
 *
 * Steps 3-6 are then capped at `ROUTED_TTL_CAP_MS` when the model is a routing
 * selection *and* the caller cannot say which side served the last turn. A
 * caller that knows the side gets that side's real policy instead: it is the
 * more accurate answer, and capping it would compact a session whose cache is
 * provably still warm. Steps 1-2 are a caller's explicit answer, never capped.
 *
 * The provider policy sits below the model declaration because a catalog that
 * states its cache lifetime is more current than this table. Step 5 keys on
 * `servingProvider` when the caller knows it, so a routing virtual model cannot
 * mask the provider that actually holds the cache.
 */
export function resolveCacheTtl(model: CacheModelLike | undefined, options: TtlOptions = {}): TtlResolution {
	const configured = positiveMs(options.configuredMs);
	if (configured !== undefined) return { ms: configured, source: "configured" };

	const override = matchModelTtl(model, options.byModel);
	if (override !== undefined) return { ms: override, source: "model-override" };

	const resolved = resolveByDeclaration(model, options);
	if (isRoutingSelection(model) && !knowsServingSide(options) && resolved.ms > ROUTED_TTL_CAP_MS) {
		return { ms: ROUTED_TTL_CAP_MS, source: "routed-cap" };
	}
	return resolved;
}

/** Whether `servingProvider` names a side this module has a cache lifetime for. */
function knowsServingSide(options: TtlOptions): boolean {
	const provider = options.servingProvider?.trim().toLowerCase();
	return provider !== undefined && positiveMs(PROVIDER_TTL_MS[provider]) !== undefined;
}

/** Steps 3-6 of `resolveCacheTtl`: what the catalog and the built-in tables say. */
function resolveByDeclaration(model: CacheModelLike | undefined, options: TtlOptions): TtlResolution {
	const declaredSeconds = positiveMs(model?.promptCache?.short);
	if (declaredSeconds !== undefined) return { ms: declaredSeconds * 1000, source: "model-declared" };

	const modelPolicy = matchModelTtl(model, MODEL_TTL_MS);
	if (modelPolicy !== undefined) return { ms: modelPolicy, source: "model-policy" };

	const provider = (options.servingProvider ?? model?.provider)?.trim().toLowerCase();
	const policy = provider ? positiveMs(PROVIDER_TTL_MS[provider]) : undefined;
	if (policy !== undefined) return { ms: policy, source: "provider-policy" };

	return { ms: DEFAULT_TTL_MS, source: "default" };
}

/** Human-readable idle duration, e.g. `3.4h`, `12m`, `45s`. */
export function formatIdle(ms: number): string {
	const seconds = Math.max(0, Math.round(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.round(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	const hours = seconds / 3600;
	if (hours < 48) return `${hours.toFixed(1)}h`;
	return `${(hours / 24).toFixed(1)}d`;
}

/** Compact token count, e.g. `312k`, `1.2M`. */
export function formatTokens(tokens: number): string {
	if (tokens < 1000) return String(Math.round(tokens));
	if (tokens < 1_000_000) return `${Math.round(tokens / 1000)}k`;
	return `${(tokens / 1_000_000).toFixed(1)}M`;
}
