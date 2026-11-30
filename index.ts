/**
 * pi-smart-compaction — cache-aware compaction at resume.
 *
 * Problem: sessions kept open for hours or days are resumed with a large
 * context whose prompt cache has long expired. The first turn of the resumed
 * burst re-reads the whole context at full price, and — because the burst has
 * to live with that inherited context — so does every later turn, at cache-read
 * rates. Compacting before the resumed turn trades one full-price read (the
 * summary) for a permanently smaller context.
 *
 * Trigger: only when the session is idle at the moment new input arrives, the
 * previous request is older than the model's prompt-cache lifetime, and the
 * projected context is at or above a token floor. This is deliberately
 * *reactive*: pi's summarization request uses its own system prompt and disables
 * cache retention, so it cannot hit the conversation cache — compacting while
 * the cache is warm buys nothing over compacting at resume, and would waste a
 * summary on sessions that are never resumed.
 *
 * The idle threshold is model-aware: a declared `promptCache.short` wins,
 * built-in model policies identify OpenAI `gpt-*` models served by GitHub
 * Copilot (30m), providers with known cache lifetimes (DeepSeek, 24h; OpenAI,
 * 30m) use those policies, and everything else falls back to 5 minutes. See
 * decision.ts.
 *
 * Summarization itself is left to pi's default compaction path; this extension
 * only decides *when* to invoke it.
 *
 * Config: ~/.config/pi-smart-compaction/config.json (optional).
 * Command: /smart-compaction [force]
 */

import { Text } from "@earendil-works/pi-tui";
import type {
	ExtensionAPI,
	ExtensionContext,
	SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { configPath, loadConfig, type SmartCompactionConfig } from "./config.js";
import {
	evaluateGate,
	formatIdle,
	formatTokens,
	hasNothingToCompact,
	resolveCacheTtl,
	resolveFloor,
	type Compactability,
	type FloorResolution,
	type TtlResolution,
	type TtlSource,
} from "./decision.js";
import { assessCompactability } from "./pi-state.js";

const ENTRY_TYPE = "smart-compaction";
const STATUS_KEY = "smart-compaction";

interface CompactionNotice {
	tokensBefore: number;
	tokensAfter?: number;
	idleMs: number;
	timestamp: number;
}

/** Timestamp (ms) of the last model request on the branch, for idle measurement. */
let lastActivityAt: number | null = null;
/**
 * Provider that served the most recent assistant turn. The idle policy keys on
 * this rather than `ctx.model.provider`, because a routing virtual model
 * (`deepseek/deepseek-flash-auto`) reports its own provider while forwarding to
 * DeepSeek or DeepInfra — whose cache lifetimes differ by 12x.
 */
let lastServingProvider: string | undefined;
/** Guards against re-entering compaction from a second input event. */
let compacting = false;
/**
 * Modes whose process exits as soon as the prompt it was given is handled.
 *
 * The gate below only fires on a prompt, and compaction makes pi drop that very
 * prompt, so the extension re-submits it once compaction is done (see the `input`
 * handler). A one-shot run cannot take that hand-back: it shuts down the moment
 * its own prompt resolves, which is before the re-submitted prompt reaches a run.
 * Skipping them costs nothing anyway — the plugin exists for the burst of turns
 * after a resume, and a `-p`/`--mode json` run makes exactly one, which is the
 * case a summary is not worth (see README).
 */
const ONE_SHOT_MODES = new Set<ExtensionContext["mode"]>(["print", "json"]);

function entryMs(entry: SessionEntry): number {
	const parsed = Date.parse(entry.timestamp);
	return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Reconstruct the last-request time when a session is resumed in a fresh
 * process, so an already-idle session is recognised on the very first input.
 */
/**
 * Reconstruct the last-request time and the provider that served it when a
 * session is resumed in a fresh process, so an already-idle session is
 * recognised on the very first input and priced against the right cache
 * lifetime.
 */
function bootstrapBranch(ctx: ExtensionContext): void {
	let latest = 0;
	let providerAt = 0;
	let provider: string | undefined;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type === "message") {
			if (entry.message.role === "assistant") {
				const at = entryMs(entry);
				latest = Math.max(latest, at);
				if (at >= providerAt) {
					providerAt = at;
					provider = entry.message.provider ?? provider;
				}
			}
		} else if (entry.type === "usage") {
			latest = Math.max(latest, entryMs(entry));
		}
	}
	lastActivityAt = latest > 0 ? latest : null;
	lastServingProvider = provider;
}

function setStatus(ctx: ExtensionContext, config: SmartCompactionConfig, text: string | undefined): void {
	if (config.status && ctx.mode === "tui") {
		ctx.ui.setStatus(STATUS_KEY, text);
	}
}

/** Resolve the idle threshold for the session's current model and config. */
function idleThreshold(ctx: ExtensionContext, config: SmartCompactionConfig): TtlResolution {
	return resolveCacheTtl(ctx.model, {
		configuredMs: config.idleThresholdMs,
		byModel: config.idleThresholdByModel,
		servingProvider: lastServingProvider,
	});
}

function ttlSourceLabel(ttl: TtlResolution, ctx: ExtensionContext): string {
	const labels: Record<TtlSource, string> = {
		configured: "configured idleThresholdMs",
		"model-override": "idleThresholdByModel",
		"model-declared": "model promptCache",
		"model-policy": "built-in model cache policy",
		"provider-policy": `${lastServingProvider ?? ctx.model?.provider ?? "provider"} cache policy`,
		"routed-cap": "routed model, serving side unknown (shortest side)",
		default: "default (no declared cache lifetime)",
	};
	return labels[ttl.source];
}

function isFusionStandard(ctx: ExtensionContext): boolean {
	return ctx.model?.provider === "copilot-fusion" && ctx.model.id === "standard";
}

/** Why pi would refuse, in the words a user needs to act on it. */
function refusalReason(compactability: Compactability): string {
	if (compactability.alreadyCompacted) {
		return "the session already ends at a compaction";
	}
	const kept = formatTokens(compactability.keepRecentTokens);
	const tokens = compactability.compactableTokens;
	const measured = tokens === null ? "The transcript cannot be measured" : `The transcript is ${formatTokens(tokens)} tokens`;
	return `${measured}, inside the ${kept} pi always keeps (compaction.keepRecentTokens)`;
}

function armedStatus(ctx: ExtensionContext, config: SmartCompactionConfig): string {
	if (isFusionStandard(ctx)) return "manual · Fusion routing";
	const ttl = idleThreshold(ctx, config);
	return `armed · ≥${floorLabel(floorFor(ctx, config))} · idle≥${formatIdle(ttl.ms)}`;
}

/** Resolve the token floor for the session's current model and config. */
function floorFor(ctx: ExtensionContext, config: SmartCompactionConfig): FloorResolution {
	return resolveFloor({
		percent: config.contextFloorPercent,
		floorTokens: config.contextFloorTokens,
		// The window pi resolved for the active model — the same one /context and
		// the footer percentage use. `ctx.model` is the fallback for a session that
		// cannot report usage yet.
		contextWindow: ctx.getContextUsage()?.contextWindow ?? ctx.model?.contextWindow,
	});
}

/** `157k (15% of 1.0M)` for a window-relative floor, `60k` for a flat one. */
function floorLabel(floor: FloorResolution): string {
	if (floor.percent === undefined || floor.contextWindow === undefined) {
		return `${formatTokens(floor.tokens)}`;
	}
	return `${formatTokens(floor.tokens)} (${floor.percent}% of ${formatTokens(floor.contextWindow)})`;
}

function notify(ctx: ExtensionContext, config: SmartCompactionConfig, message: string, type: "info" | "warning" | "error"): void {
	if (config.notify && ctx.hasUI) {
		ctx.ui.notify(message, type);
	}
}

/** Run pi's default compaction and resolve once it completes or fails. */
function compactNow(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	config: SmartCompactionConfig,
	idleMs: number,
): Promise<void> {
	if (compacting) return Promise.resolve();
	compacting = true;
	return new Promise<void>((resolve) => {
		const finish = () => {
			compacting = false;
			resolve();
		};
		try {
			ctx.compact({
				onComplete: (result) => {
					const notice: CompactionNotice = {
						tokensBefore: result.tokensBefore,
						tokensAfter: result.estimatedTokensAfter,
						idleMs,
						timestamp: Date.now(),
					};
					const after = notice.tokensAfter !== undefined ? `→${formatTokens(notice.tokensAfter)}` : "";
					const line = `Smart compaction after ${formatIdle(idleMs)} idle: ${formatTokens(notice.tokensBefore)}${after} tokens`;
					notify(ctx, config, line, "info");
					if (config.notify) {
						try {
							pi.appendEntry<CompactionNotice>(ENTRY_TYPE, notice);
						} catch {
							// A failed bookkeeping append must not affect the run.
						}
					}
					setStatus(ctx, config, `compacted ${formatTokens(notice.tokensBefore)}${after}`);
					finish();
				},
				onError: (error) => {
					// "Nothing to compact" / "Already compacted" are expected races, not faults.
					const expected = /nothing to compact|already compacted/i.test(error.message);
					if (!expected) {
						notify(ctx, config, `Smart compaction skipped: ${error.message}`, "warning");
					}
					setStatus(ctx, config, armedStatus(ctx, config));
					finish();
				},
			});
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			notify(ctx, config, `Smart compaction failed: ${message}`, "error");
			finish();
		}
	});
}

export default function (pi: ExtensionAPI) {
	pi.registerEntryRenderer<CompactionNotice>(ENTRY_TYPE, (entry, _options, theme) => {
		const data = entry.data;
		if (!data) return undefined;
		const after = data.tokensAfter !== undefined ? `→${formatTokens(data.tokensAfter)}` : "";
		const line = `${theme.fg("accent", "[smart-compaction]")} idle ${formatIdle(data.idleMs)} · ${formatTokens(data.tokensBefore)}${after} tokens`;
		return new Text(line, 1, 0);
	});

	pi.on("session_start", (_event, ctx) => {
		bootstrapBranch(ctx);
		const config = loadConfig();
		setStatus(ctx, config, config.enabled ? armedStatus(ctx, config) : "off");
	});

	pi.on("model_select", (_event, ctx) => {
		const config = loadConfig();
		setStatus(ctx, config, config.enabled ? armedStatus(ctx, config) : "off");
	});

	pi.on("message_end", (event) => {
		if (event.message.role === "assistant") {
			lastActivityAt = Date.now();
			lastServingProvider = event.message.provider ?? lastServingProvider;
		}
	});

	// A settled run is also "activity": the request that just finished refreshed
	// (or wrote) the cache, so idle is measured from here even if no assistant
	// message was recorded.
	pi.on("agent_settled", () => {
		lastActivityAt = Date.now();
	});

	pi.on("input", async (event, ctx) => {
		const config = loadConfig();
		// Fusion chooses a physical model only after input. Compacting here would
		// discard context before its actual limit is known; explicit force stays
		// available when the user really wants compaction.
		if (!config.enabled || ONE_SHOT_MODES.has(ctx.mode) || isFusionStandard(ctx) || event.source === "extension" || event.streamingBehavior !== undefined || !ctx.isIdle() || compacting) {
			return { action: "continue" };
		}
		const ttlMs = idleThreshold(ctx, config).ms;
		const idleMs = lastActivityAt === null ? null : Date.now() - lastActivityAt;
		const gate = {
			enabled: config.enabled,
			contextTokens: ctx.getContextUsage()?.tokens,
			idleMs,
			ttlMs,
			floorTokens: floorFor(ctx, config).tokens,
		};
		if (!evaluateGate(gate).compact) {
			return { action: "continue" };
		}
		// The cheap checks passed, so the summary is worth its cost — but pi refuses
		// the attempt outright when every message still fits in the recent tail it
		// always keeps, and shows that refusal as a red error the `onError` handler
		// below cannot suppress. Project the branch before asking.
		const decision = evaluateGate({ ...gate, compactability: assessCompactability(ctx) });
		if (!decision.compact) {
			if (decision.reason === "nothing-to-compact" || decision.reason === "already-compacted") {
				// Keep the armed line: the gate stays armed, it just has nothing to do yet.
				setStatus(ctx, config, `${armedStatus(ctx, config)} · nothing to compact yet`);
			}
			return { action: "continue" };
		}
		await compactNow(pi, ctx, config, idleMs ?? 0);
		// pi has already dropped this prompt, so hand it back instead of letting it
		// submit a request its abort counter discarded. `prompt()` snapshots that
		// counter before it runs the `input` handlers and gives up on the prompt if
		// the counter moved meanwhile — and `ctx.compact()` moves it, because
		// `Session.compact()` aborts the session on its way in. Reporting `handled`
		// keeps the delivery single and deterministic whatever compaction did.
		// `expandPromptTemplates` repeats the expansion the typed path would have
		// done; extension commands were already checked before this handler ran.
		const images = event.images ?? [];
		const content = images.length > 0 ? [{ type: "text" as const, text: event.text }, ...images] : event.text;
		pi.sendUserMessage(content, { expandPromptTemplates: true });
		return { action: "handled" };
	});

	pi.registerCommand("smart-compaction", {
		description: "Show cache-aware compaction status, or force a compaction now",
		handler: async (args, ctx) => {
			const config = loadConfig();
			if (args.trim().toLowerCase() === "force") {
				const idleMs = lastActivityAt === null ? 0 : Date.now() - lastActivityAt;
				// An explicit force still cannot make pi summarize an empty region; say so
				// instead of handing the user the same red "Nothing to compact" error.
				const compactability = assessCompactability(ctx);
				if (hasNothingToCompact(compactability)) {
					if (ctx.hasUI) ctx.ui.notify(`Nothing to compact yet: ${refusalReason(compactability)}.`, "warning");
					return;
				}
				await compactNow(pi, ctx, config, idleMs);
				return;
			}
			const ttl = idleThreshold(ctx, config);
			const usage = ctx.getContextUsage();
			const compactability = assessCompactability(ctx);
			const idleMs = lastActivityAt === null ? null : Date.now() - lastActivityAt;
			const compactable =
				compactability.compactableTokens === null
					? "unknown"
					: `${formatTokens(compactability.compactableTokens)} of ${formatTokens(compactability.keepRecentTokens)} pi keeps`;
			const lines = [
				`pi-smart-compaction: ${config.enabled ? "enabled" : "disabled"}`,
				`model: ${ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "unknown"}`,
				`floor: ${floorLabel(floorFor(ctx, config))} tokens · idle threshold: ${formatIdle(ttl.ms)} (${ttlSourceLabel(ttl, ctx)})`,
				`context: ${usage?.tokens !== undefined && usage?.tokens !== null ? `${formatTokens(usage.tokens)} tokens` : "unknown"}`,
				`compactable: ${compactable}`,
				`idle: ${idleMs === null ? "unknown" : formatIdle(idleMs)}`,
				`config: ${configPath()} · /smart-compaction force to compact now`,
			];
			if (ctx.hasUI) ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	// Clear the footer status on reload/quit so a stale line does not survive the runtime swap.
	pi.on("session_shutdown", (_event, ctx) => {
		if (ctx.mode === "tui") ctx.ui.setStatus(STATUS_KEY, undefined);
		lastServingProvider = undefined;
	});
}
