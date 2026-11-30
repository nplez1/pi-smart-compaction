/**
 * Stub for `@earendil-works/pi-coding-agent`.
 *
 * The extension imports four runtime helpers from pi (its projection builder,
 * token estimator, settings manager and agent-dir path). The host package is not
 * installed in this repo, so `register-resolve-ts.mjs` points the specifier here.
 *
 * `piHost` is the knob tests use: set `keepRecentTokens` to a different value to
 * model a `compaction.keepRecentTokens` setting, or replace `project` to model a
 * branch that cannot be projected.
 */

export const piHost = {
	/** What `SettingsManager#getCompactionKeepRecentTokens` answers. */
	keepRecentTokens: 20_000,
	/** Whether the settings manager throws, as an unreadable settings file would. */
	settingsThrows: false,
	/** Projects session entries; tests may replace it to throw. */
	project: (entries) => ({
		entries: entries.map((sourceEntry) => ({ sourceEntry, messages: messagesOf(sourceEntry) })),
	}),
};

/** Reset the stub between tests. */
export function resetPiHost() {
	piHost.keepRecentTokens = 20_000;
	piHost.settingsThrows = false;
	piHost.project = (entries) => ({
		entries: entries.map((sourceEntry) => ({ sourceEntry, messages: messagesOf(sourceEntry) })),
	});
}

/** A transcription of the entry shapes pi projects into LLM messages. */
function messagesOf(entry) {
	if (entry.type === "compaction") {
		return [{ role: "system", content: "prompt state" }, { role: "compactionSummary", summary: entry.summary ?? "" }];
	}
	if (entry.type === "message") return [entry.message];
	return [];
}

function contentChars(content) {
	if (typeof content === "string") return content.length;
	if (!Array.isArray(content)) return 0;
	let chars = 0;
	for (const block of content) {
		if (block?.type === "text" && typeof block.text === "string") chars += block.text.length;
		else if (block?.type === "image") chars += 4800;
	}
	return chars;
}

export function estimateTokens(message) {
	switch (message?.role) {
		case "system":
			return Math.ceil(contentChars(message.content) / 4);
		case "user":
		case "toolResult":
		case "custom":
			return Math.ceil(contentChars(message.content) / 4);
		case "assistant": {
			let chars = 0;
			for (const block of Array.isArray(message.content) ? message.content : []) {
				if (block?.type === "text") chars += block.text.length;
				else if (block?.type === "thinking") chars += block.thinking.length;
				else if (block?.type === "toolCall") chars += block.name.length + JSON.stringify(block.arguments).length;
			}
			return Math.ceil(chars / 4);
		}
		case "bashExecution":
			return message.excludeFromContext ? 0 : Math.ceil((message.command.length + message.output.length) / 4);
		case "branchSummary":
		case "compactionSummary":
			return Math.ceil((message.summary?.length ?? 0) / 4);
	}
	return 0;
}

export function buildSessionProjection(entries) {
	return piHost.project(entries);
}

export function getAgentDir() {
	return "/tmp/pi-bolt-test-agent";
}

export class SettingsManager {
	static create(_cwd, _agentDir, _options) {
		if (piHost.settingsThrows) throw new Error("Unreadable settings");
		return {
			getCompactionKeepRecentTokens: () => piHost.keepRecentTokens,
		};
	}
}
