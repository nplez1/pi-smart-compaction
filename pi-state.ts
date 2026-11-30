/**
 * Bridge to pi's own compaction state.
 *
 * The gate in `decision.ts` is pure, so it cannot read the session or pi's
 * settings. This module supplies the two facts it needs about what pi would
 * actually summarize, and it asks pi rather than guessing:
 *
 * - `compaction.keepRecentTokens` comes from pi's settings manager, the same
 *   call pi makes for its own compaction, so project settings and per-model
 *   `compaction.modelOverrides` are already resolved.
 * - the compactable token count is the session projection's message tokens
 *   without the system prompt, using pi's estimator — the same quantity
 *   `prepareCompaction` walks when it looks for a cut point.
 *
 * Both are best-effort: a host that cannot answer returns null and the gate
 * falls back to firing blind, which is what it did before this module existed.
 */

import {
	buildSessionProjection,
	estimateTokens,
	getAgentDir,
	SettingsManager,
	type ExtensionContext,
	type SessionEntry,
} from "@earendil-works/pi-coding-agent";
import { defaultKeepRecentTokens, type Compactability } from "./decision.js";

/**
 * Pi's `compaction.keepRecentTokens` for the session's model and window.
 *
 * The settings manager is constructed per call because the setting can change
 * without a reload, and it is only asked when the gate is about to fire — a
 * handful of small JSON reads on a resumed session, not per turn.
 */
function resolveKeepRecentTokens(ctx: ExtensionContext, contextWindow: number | undefined): number {
	try {
		const settings = SettingsManager.create(ctx.cwd, getAgentDir(), { projectTrusted: ctx.isProjectTrusted() });
		const resolved = settings.getCompactionKeepRecentTokens(ctx.model, contextWindow);
		if (typeof resolved === "number" && Number.isFinite(resolved) && resolved >= 0) return resolved;
	} catch {
		// An unreadable or invalid settings file must not disable the plugin; the
		// documented default is the same number pi would use with none set.
	}
	return defaultKeepRecentTokens(contextWindow);
}

/**
 * Estimated tokens of the messages a compaction would summarize, or null when
 * the branch cannot be projected.
 *
 * Everything before the newest compaction is already summarized, and pi starts
 * its cut-point walk after it; system messages are prompt state that pi never
 * hands to the summarizer. What remains is exactly the region pi can shorten.
 */
function estimateCompactableTokens(branch: readonly SessionEntry[]): number | null {
	try {
		const projection = buildSessionProjection(branch);
		const entries = projection.entries;
		const previous = entries.findIndex(
			(entry) => entry.sourceEntry.type === "compaction" && entry.messages.length > 0,
		);
		let tokens = 0;
		for (const entry of entries.slice(previous + 1)) {
			for (const message of entry.messages) {
				if (message.role !== "system") tokens += estimateTokens(message);
			}
		}
		return tokens;
	} catch {
		return null;
	}
}

/** What pi would summarize on this branch, as far as this host can tell. */
export function assessCompactability(ctx: ExtensionContext): Compactability {
	const branch = ctx.sessionManager.getBranch();
	const contextWindow = ctx.getContextUsage()?.contextWindow ?? ctx.model?.contextWindow;
	return {
		alreadyCompacted: branch.length > 0 && branch[branch.length - 1]?.type === "compaction",
		compactableTokens: estimateCompactableTokens(branch),
		keepRecentTokens: resolveKeepRecentTokens(ctx, contextWindow),
	};
}
