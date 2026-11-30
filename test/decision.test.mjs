import { test } from "node:test";
import assert from "node:assert/strict";
import {
	DEFAULT_CONTEXT_FLOOR_TOKENS,
	DEFAULT_KEEP_RECENT_TOKENS,
	DEFAULT_TTL_MS,
	MODEL_TTL_MS,
	PROVIDER_TTL_MS,
	ROUTED_TTL_CAP_MS,
	defaultKeepRecentTokens,
	evaluateGate,
	formatIdle,
	formatTokens,
	hasNothingToCompact,
	resolveCacheTtl,
	resolveFloor,
} from "../decision.ts";
import { normalizeConfig, DEFAULT_CONFIG } from "../config.ts";

const base = {
	enabled: true,
	contextTokens: 200_000,
	idleMs: 60 * 60 * 1000,
	ttlMs: DEFAULT_TTL_MS,
	floorTokens: DEFAULT_CONTEXT_FLOOR_TOKENS,
};

test("compacts a large context resumed after the cache expired", () => {
	assert.deepEqual(evaluateGate(base), { compact: true, reason: "compact" });
});

test("skips when the cache is probably still warm", () => {
	const d = evaluateGate({ ...base, idleMs: DEFAULT_TTL_MS - 1 });
	assert.equal(d.compact, false);
	assert.equal(d.reason, "not-idle-enough");
});

test("skips when the context is below the floor even if idle for days", () => {
	const d = evaluateGate({ ...base, contextTokens: 10_000, idleMs: 5 * 24 * 3600_000 });
	assert.equal(d.compact, false);
	assert.equal(d.reason, "below-floor");
});

test("skips when the context estimate is unknown (right after a compaction)", () => {
	for (const tokens of [null, undefined, Number.NaN]) {
		const d = evaluateGate({ ...base, contextTokens: tokens });
		assert.equal(d.compact, false);
		assert.equal(d.reason, "no-context");
	}
});

test("skips when unknown idle (fresh session with no prior request)", () => {
	const d = evaluateGate({ ...base, idleMs: null });
	assert.equal(d.compact, false);
	assert.equal(d.reason, "not-idle-enough");
});

test("respects the master switch", () => {
	const d = evaluateGate({ ...base, enabled: false });
	assert.equal(d.compact, false);
	assert.equal(d.reason, "disabled");
});

test("floor boundary is inclusive", () => {
	assert.equal(evaluateGate({ ...base, contextTokens: base.floorTokens }).compact, true);
	assert.equal(evaluateGate({ ...base, contextTokens: base.floorTokens - 1 }).compact, false);
});

test("resolveCacheTtl: explicit config wins over everything", () => {
	const model = { provider: "deepseek", id: "deepseek-flash", promptCache: { short: 3600 } };
	assert.deepEqual(
		resolveCacheTtl(model, { configuredMs: 60_000, byModel: { "deepseek/*": 12 * 3600_000 } }),
		{ ms: 60_000, source: "configured" },
	);
});

test("resolveCacheTtl: a per-model override beats the provider policy", () => {
	const model = { provider: "deepseek", id: "deepseek-v4-pro" };
	assert.deepEqual(
		resolveCacheTtl(model, { byModel: { "deepseek/deepseek-v4-pro": 3 * 3600_000 } }),
		{ ms: 3 * 3600_000, source: "model-override" },
	);
	// Bare id and provider keys match too.
	assert.deepEqual(resolveCacheTtl(model, { byModel: { "deepseek-v4-pro": 7_200_000 } }), {
		ms: 7_200_000,
		source: "model-override",
	});
	assert.deepEqual(resolveCacheTtl(model, { byModel: { deepseek: 7_200_000 } }), {
		ms: 7_200_000,
		source: "model-override",
	});
});

test("resolveCacheTtl: the most specific override wins regardless of key order", () => {
	const model = { provider: "deepseek", id: "deepseek-flash" };
	for (const byModel of [
		{ "*": 60_000, "deepseek/*": 12 * 3600_000, "deepseek/deepseek-flash": 3 * 3600_000 },
		{ "deepseek/deepseek-flash": 3 * 3600_000, "deepseek/*": 12 * 3600_000, "*": 60_000 },
	]) {
		assert.equal(resolveCacheTtl(model, { byModel }).ms, 3 * 3600_000);
	}
});

test("resolveCacheTtl: a declared model lifetime beats the provider policy", () => {
	const model = { provider: "deepseek", id: "deepseek-flash", promptCache: { short: 300 } };
	assert.deepEqual(resolveCacheTtl(model), { ms: 300_000, source: "model-declared" });
});

test("resolveCacheTtl: DeepSeek waits a day by default", () => {
	const model = { provider: "deepseek", id: "deepseek-flash" };
	assert.equal(PROVIDER_TTL_MS.deepseek, 24 * 3600_000);
	assert.deepEqual(resolveCacheTtl(model), { ms: 24 * 3600_000, source: "provider-policy" });
});

test("resolveCacheTtl: OpenAI waits 30 minutes by default", () => {
	const model = { provider: "OpenAI", id: "gpt-4.1" };
	assert.equal(PROVIDER_TTL_MS.openai, 30 * 60_000);
	assert.deepEqual(resolveCacheTtl(model), { ms: 30 * 60_000, source: "provider-policy" });
});

test("resolveCacheTtl: DeepInfra waits two hours by default", () => {
	// Measured: every DeepInfra resume under ~1.5h was a near-total cache hit and
	// from ~2h20m the cache was gone. The 5-minute fallback that used to apply
	// here compacted ~24x too eagerly.
	const model = { provider: "deepinfra", id: "deepseek-ai/DeepSeek-V4.1-Flash-1017" };
	assert.equal(PROVIDER_TTL_MS.deepinfra, 2 * 3600_000);
	assert.deepEqual(resolveCacheTtl(model), { ms: 2 * 3600_000, source: "provider-policy" });
});

test("resolveCacheTtl: the serving provider beats the model's own provider", () => {
	// The router's virtual model reports provider "deepseek" while forwarding to
	// DeepInfra, whose cache lives 2h rather than 24h. Keying on the model alone
	// would never compact a DeepInfra context that has actually gone cold.
	const routed = { provider: "deepseek", id: "deepseek-flash-auto", api: "pi-virtual" };
	assert.deepEqual(resolveCacheTtl(routed, { servingProvider: "deepinfra" }), {
		ms: 2 * 3600_000,
		source: "provider-policy",
	});
	// A config override still outranks it.
	assert.deepEqual(resolveCacheTtl(routed, { servingProvider: "deepinfra", configuredMs: 60_000 }), {
		ms: 60_000,
		source: "configured",
	});
});

test("resolveCacheTtl: a routed model with a known side keeps that side's lifetime", () => {
	// Routing is sticky per turn, so the side that just answered is the best
	// prediction. Capping it at the shortest side would compact a DeepSeek-served
	// session whose cache is provably warm for another 22h — the over-eager
	// compaction this module was written to stop.
	const routed = { provider: "deepseek", id: "deepseek-flash-auto", api: "pi-virtual" };
	assert.deepEqual(resolveCacheTtl(routed, { servingProvider: "deepseek" }), {
		ms: 24 * 3600_000,
		source: "provider-policy",
	});
});

test("resolveCacheTtl: a routed model whose side is unknown falls back to the shortest side", () => {
	// Before the first assistant turn, or on a resume whose branch carries none,
	// `model.provider` describes nothing that holds the cache: the router would
	// inherit DeepSeek's 24h and treat a DeepInfra context as warm for a day.
	const routed = { provider: "deepseek", id: "deepseek-flash-auto", api: "pi-virtual" };
	assert.equal(ROUTED_TTL_CAP_MS, 2 * 3600_000);
	assert.deepEqual(resolveCacheTtl(routed), { ms: ROUTED_TTL_CAP_MS, source: "routed-cap" });
	// A side this module cannot classify is the same as any unknown provider: the
	// cautious 5-minute default, not the routed cap. The cap only ever lowers a
	// lifetime the model's own provider claimed, it never raises one.
	assert.deepEqual(resolveCacheTtl(routed, { servingProvider: "openrouter" }), {
		ms: DEFAULT_TTL_MS,
		source: "default",
	});
	// An explicit override outranks the cap in both directions.
	assert.deepEqual(resolveCacheTtl(routed, { byModel: { "deepseek/*": 12 * 3600_000 } }), {
		ms: 12 * 3600_000,
		source: "model-override",
	});
	// The cap is for routed models only: a physical DeepSeek model waits 24h.
	assert.deepEqual(resolveCacheTtl({ provider: "deepseek", id: "deepseek-flash" }), {
		ms: 24 * 3600_000,
		source: "provider-policy",
	});
});

test("resolveCacheTtl: GitHub Copilot OpenAI models use 30 minutes", () => {
	assert.equal(MODEL_TTL_MS["github-copilot/gpt-*"], 30 * 60_000);
	assert.deepEqual(resolveCacheTtl({ provider: "github-copilot", id: "gpt-5.4" }), {
		ms: 30 * 60_000,
		source: "model-policy",
	});
	assert.deepEqual(resolveCacheTtl({ provider: "github-copilot", id: "gpt-5.3-codex" }), {
		ms: 30 * 60_000,
		source: "model-policy",
	});
});

test("resolveCacheTtl: GitHub Copilot non-OpenAI models do not use OpenAI policy", () => {
	assert.deepEqual(resolveCacheTtl({ provider: "github-copilot", id: "claude-opus-4.8" }), {
		ms: DEFAULT_TTL_MS,
		source: "default",
	});
});

test("resolveCacheTtl: unknown providers and models fall back to 5 minutes", () => {
	assert.deepEqual(resolveCacheTtl({ provider: "fireworks", id: "glm" }), {
		ms: DEFAULT_TTL_MS,
		source: "default",
	});
	assert.deepEqual(resolveCacheTtl(undefined), { ms: DEFAULT_TTL_MS, source: "default" });
});

test("resolveCacheTtl: ignores invalid overrides", () => {
	const model = { provider: "fireworks", id: "glm" };
	assert.deepEqual(resolveCacheTtl(model, { configuredMs: 0, byModel: { "*": Number.NaN } }), {
		ms: DEFAULT_TTL_MS,
		source: "default",
	});
});

test("normalizeConfig drops invalid fields and keeps valid ones", () => {
	const cfg = normalizeConfig({
		enabled: false,
		contextFloorTokens: -5,
		idleThresholdMs: "soon",
		notify: "yes",
		status: false,
	});
	assert.deepEqual(cfg, {
		enabled: false,
		contextFloorPercent: undefined,
		contextFloorTokens: DEFAULT_CONFIG.contextFloorTokens,
		idleThresholdMs: undefined,
		idleThresholdByModel: undefined,
		notify: DEFAULT_CONFIG.notify,
		status: false,
	});
});

test("normalizeConfig keeps a sane percentage and drops an impossible one", () => {
	assert.equal(normalizeConfig({ contextFloorPercent: 15 }).contextFloorPercent, 15);
	assert.equal(normalizeConfig({ contextFloorPercent: 100 }).contextFloorPercent, 100);
	for (const bad of [0, -3, 101, Number.NaN, Number.POSITIVE_INFINITY, "15", null]) {
		assert.equal(normalizeConfig({ contextFloorPercent: bad }).contextFloorPercent, undefined);
	}
});

test("resolveFloor: a percentage is a share of the model's window", () => {
	assert.deepEqual(resolveFloor({ percent: 15, floorTokens: 60_000, contextWindow: 1_048_576 }), {
		tokens: 157_286,
		percent: 15,
		contextWindow: 1_048_576,
	});
	// The same percentage, a different window: 15% of 200k is stricter than the flat floor.
	assert.equal(resolveFloor({ percent: 15, floorTokens: 60_000, contextWindow: 200_000 }).tokens, 30_000);
	assert.equal(resolveFloor({ percent: 15, floorTokens: 60_000, contextWindow: 512_000 }).tokens, 76_800);
});

test("resolveFloor: falls back to the flat floor without a percentage or a window", () => {
	const flat = { tokens: 60_000, percent: undefined, contextWindow: undefined };
	assert.deepEqual(resolveFloor({ floorTokens: 60_000, contextWindow: 1_048_576 }), flat);
	for (const contextWindow of [undefined, null, 0, -1, Number.NaN]) {
		assert.deepEqual(resolveFloor({ percent: 15, floorTokens: 60_000, contextWindow }), flat);
	}
});

test("normalizeConfig keeps valid per-model thresholds and drops the rest", () => {
	const cfg = normalizeConfig({
		idleThresholdByModel: { " deepseek/* ": 86400000, xiaomi: -1, "": 5, fireworks: "glm" },
	});
	assert.deepEqual(cfg.idleThresholdByModel, { "deepseek/*": 86400000 });
	assert.equal(normalizeConfig({ idleThresholdByModel: [] }).idleThresholdByModel, undefined);
	assert.equal(normalizeConfig({ idleThresholdByModel: {} }).idleThresholdByModel, undefined);
});

test("normalizeConfig tolerates non-objects", () => {
	assert.deepEqual(normalizeConfig(null), { ...DEFAULT_CONFIG });
	assert.deepEqual(normalizeConfig("nope"), { ...DEFAULT_CONFIG });
	assert.deepEqual(normalizeConfig([]), { ...DEFAULT_CONFIG });
});

test("formatters", () => {
	assert.equal(formatIdle(45_000), "45s");
	assert.equal(formatIdle(12 * 60_000), "12m");
	assert.equal(formatIdle(4 * 3600_000), "4.0h");
	assert.equal(formatTokens(950), "950");
	assert.equal(formatTokens(312_400), "312k");
	assert.equal(formatTokens(1_200_000), "1.2M");
});

// `compaction.keepRecentTokens` in pi: what a compaction cannot reach. When every
// message fits in it, pi throws "Nothing to compact (session too small)" before
// any extension hook runs, so the gate must not ask.
const compactability = (overrides = {}) => ({
	alreadyCompacted: false,
	compactableTokens: 40_000,
	keepRecentTokens: 20_000,
	...overrides,
});

test("skips a session whose messages all fit in the tail pi keeps", () => {
	const d = evaluateGate({ ...base, compactability: compactability({ compactableTokens: 19_999 }) });
	assert.deepEqual(d, { compact: false, reason: "nothing-to-compact" });
});

test("compacts once the messages reach past the kept tail", () => {
	const d = evaluateGate({ ...base, compactability: compactability({ compactableTokens: 20_000 }) });
	assert.deepEqual(d, { compact: true, reason: "compact" });
});

test("skips a session whose newest entry is already a compaction", () => {
	const d = evaluateGate({ ...base, compactability: compactability({ alreadyCompacted: true }) });
	assert.deepEqual(d, { compact: false, reason: "already-compacted" });
});

test("an unknown compactable size leaves the attempt alone", () => {
	const d = evaluateGate({ ...base, compactability: compactability({ compactableTokens: null }) });
	assert.deepEqual(d, { compact: true, reason: "compact" });
});

test("the cheap reasons win over the compactability check", () => {
	// A warm cache is the reason worth reporting even when nothing is compactable:
	// the gate stops before projecting the branch, so it never asked pi.
	const d = evaluateGate({ ...base, idleMs: 1000, compactability: compactability({ compactableTokens: 0 }) });
	assert.equal(d.reason, "not-idle-enough");
});

test("defaultKeepRecentTokens follows pi's documented window share", () => {
	assert.equal(defaultKeepRecentTokens(undefined), DEFAULT_KEEP_RECENT_TOKENS);
	assert.equal(defaultKeepRecentTokens(0), DEFAULT_KEEP_RECENT_TOKENS);
	assert.equal(defaultKeepRecentTokens(200_000), 20_000);
	assert.equal(defaultKeepRecentTokens(1_048_576), 52_428);
});

test("hasNothingToCompact answers for an explicit force", () => {
	assert.equal(hasNothingToCompact(compactability({ compactableTokens: 0 })), true);
	assert.equal(hasNothingToCompact(compactability({ alreadyCompacted: true })), true);
	assert.equal(hasNothingToCompact(compactability()), false);
	// An unmeasurable branch is not a reason to refuse an explicit command.
	assert.equal(hasNothingToCompact(undefined), false);
	assert.equal(hasNothingToCompact(compactability({ compactableTokens: null })), false);
});
