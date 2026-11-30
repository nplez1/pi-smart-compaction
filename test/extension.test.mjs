import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import smartCompaction from "../index.ts";
import { piHost, resetPiHost } from "./stubs/pi-coding-agent.ts";

beforeEach(() => resetPiHost());

/** Minimal fake of the ExtensionAPI surface this extension uses. */
function makeFakePi() {
	const handlers = new Map();
	const commands = new Map();
	const renderers = new Map();
	const entries = [];
	const sent = [];
	return {
		on(event, handler) {
			if (!handlers.has(event)) handlers.set(event, []);
			handlers.get(event).push(handler);
			return () => {};
		},
		registerCommand(name, options) {
			commands.set(name, options);
		},
		registerEntryRenderer(type, renderer) {
			renderers.set(type, renderer);
		},
		appendEntry(type, data) {
			entries.push({ type, data });
		},
		sendUserMessage(content, options) {
			sent.push({ content, options });
		},
		handlers,
		commands,
		renderers,
		entries,
		sent,
	};
}

function makeCtx({
	tokens = 200_000,
	contextWindow = 200_000,
	idle = true,
	promptCache = { short: 300 },
	provider = "anthropic",
	id = "claude-sonnet-5",
	compactError = undefined,
} = {}) {
	const state = { compactCalls: 0, status: undefined, notifications: [] };
	const ctx = {
		mode: "tui",
		hasUI: true,
		cwd: "/tmp/smart-compaction-test",
		isProjectTrusted: () => false,
		isIdle: () => idle,
		model: { provider, id, promptCache, contextWindow },
		getContextUsage: () => ({ tokens, contextWindow, percent: null }),
		sessionManager: { getBranch: () => [] },
		ui: {
			notify(message) {
				state.notifications.push(message);
			},
			setStatus(_key, text) {
				state.status = text;
			},
		},
		compact(options) {
			state.compactCalls += 1;
			if (compactError) options.onError?.(compactError);
			else options.onComplete?.({ tokensBefore: tokens, estimatedTokensAfter: 20_000 });
		},
	};
	return { ctx, state };
}

async function fire(pi, event, ctx) {
	const list = pi.handlers.get(event) ?? [];
	for (const handler of list) await handler({ type: event }, ctx);
}

async function fireInput(pi, event, ctx) {
	const list = pi.handlers.get("input") ?? [];
	let result;
	for (const handler of list) result = await handler({ type: "input", ...event }, ctx);
	return result;
}

/**
 * Enough assistant text to give pi something to summarize: 120k characters is
 * ~30k estimated tokens, above the 20k tail pi keeps by default.
 */
const COMPACTABLE_TEXT = "x".repeat(120_000);

/** An assistant entry timestamped `ageMs` ago, so bootstrap computes a real idle gap. */
function oldAssistantBranch(ageMs, text = COMPACTABLE_TEXT) {
	return [
		{
			type: "message",
			timestamp: new Date(Date.now() - ageMs).toISOString(),
			message: { role: "assistant", content: text ? [{ type: "text", text }] : [] },
		},
	];
}

/** A branch whose last assistant turn records which provider served it. */
function servedBy(ageMs, provider, text = COMPACTABLE_TEXT) {
	return [
		{
			type: "message",
			timestamp: new Date(Date.now() - ageMs).toISOString(),
			message: { role: "assistant", provider, content: text ? [{ type: "text", text }] : [] },
		},
	];
}

test("registers its command and entry renderer", () => {
	const pi = makeFakePi();
	smartCompaction(pi);
	assert.ok(pi.commands.has("smart-compaction"));
	assert.ok(pi.renderers.has("smart-compaction"));
});

test("compacts a large context on resume after the cache expired", async () => {
	const pi = makeFakePi();
	smartCompaction(pi);
	const { ctx, state } = makeCtx({ tokens: 200_000 });

	// Resume: the branch's last assistant turn was an hour ago.
	ctx.sessionManager.getBranch = () => oldAssistantBranch(3600_000);
	await fire(pi, "session_start", ctx);

	const result = await fireInput(pi, { text: "fix the PR comment", source: "interactive" }, ctx);
	assert.equal(state.compactCalls, 1, "expected compaction to be triggered");
	assert.equal(pi.entries.length, 1);
	assert.equal(pi.entries[0].type, "smart-compaction");
	assert.equal(pi.entries[0].data.tokensBefore, 200_000);
	assert.match(state.status, /compacted 200k→20k/);
	// pi drops the prompt that triggered compaction, so the handler consumes it and
	// sends it itself — once, with the expansions the typed path would have done.
	assert.deepEqual(result, { action: "handled" });
	assert.equal(pi.sent.length, 1);
	assert.equal(pi.sent[0].content, "fix the PR comment");
	assert.deepEqual(pi.sent[0].options, { expandPromptTemplates: true });
});

test("leaves one-shot runs alone: pi quits as soon as it has handled their prompt", async () => {
	const pi = makeFakePi();
	smartCompaction(pi);
	for (const mode of ["print", "json"]) {
		const { ctx, state } = makeCtx({ tokens: 200_000 });
		ctx.mode = mode;
		ctx.sessionManager.getBranch = () => oldAssistantBranch(3600_000);
		await fire(pi, "session_start", ctx);
		assert.deepEqual(await fireInput(pi, { text: "one shot", source: "interactive" }, ctx), { action: "continue" });
		assert.equal(state.compactCalls, 0, `${mode} must let pi submit its own prompt`);
	}
	assert.equal(pi.sent.length, 0);
});

test("still delivers the prompt when compaction fails", async () => {
	const pi = makeFakePi();
	smartCompaction(pi);
	const { ctx } = makeCtx({ tokens: 200_000, compactError: new Error("Nothing to compact (session too small)") });
	ctx.sessionManager.getBranch = () => oldAssistantBranch(3600_000);
	await fire(pi, "session_start", ctx);

	assert.deepEqual(await fireInput(pi, { text: "carry on", source: "interactive" }, ctx), { action: "handled" });
	assert.equal(pi.sent.length, 1, "a failed compaction must not swallow the prompt");
	assert.equal(pi.sent[0].content, "carry on");
});

test("the re-submitted prompt keeps its images", async () => {
	const pi = makeFakePi();
	smartCompaction(pi);
	const { ctx } = makeCtx({ tokens: 200_000 });
	ctx.sessionManager.getBranch = () => oldAssistantBranch(3600_000);
	await fire(pi, "session_start", ctx);

	const image = { type: "image", data: "AAAA", mimeType: "image/png" };
	await fireInput(pi, { text: "what is this?", images: [image], source: "interactive" }, ctx);
	assert.deepEqual(pi.sent[0].content, [{ type: "text", text: "what is this?" }, image]);
});

test("does not pre-compact Fusion Standard on idle resume, but explicit force still works", async () => {
	const pi = makeFakePi();
	smartCompaction(pi);
	const { ctx, state } = makeCtx({ tokens: 200_000, provider: "copilot-fusion", id: "standard", promptCache: null });
	ctx.sessionManager.getBranch = () => oldAssistantBranch(24 * 3600_000);
	await fire(pi, "session_start", ctx);
	assert.match(state.status, /manual · Fusion routing/);
	const result = await fireInput(pi, { text: "continue", source: "interactive" }, ctx);
	assert.deepEqual(result, { action: "continue" });
	assert.equal(state.compactCalls, 0);
	assert.equal(pi.sent.length, 0, "an untouched prompt is pi's to submit");
	await pi.commands.get("smart-compaction").handler("force", ctx);
	assert.equal(state.compactCalls, 1);
});

test("does not compact while the cache is still warm", async () => {
	const pi = makeFakePi();
	smartCompaction(pi);
	const { ctx, state } = makeCtx({ tokens: 200_000 });

	ctx.sessionManager.getBranch = () => oldAssistantBranch(60_000); // 1 minute
	await fire(pi, "session_start", ctx);
	await fireInput(pi, { text: "carry on", source: "interactive" }, ctx);
	assert.equal(state.compactCalls, 0);
});

test("does not compact a small context even after days idle", async () => {
	const pi = makeFakePi();
	smartCompaction(pi);
	const { ctx, state } = makeCtx({ tokens: 12_000, promptCache: { short: 60 } });

	ctx.sessionManager.getBranch = () => oldAssistantBranch(3 * 24 * 3600_000);
	await fire(pi, "session_start", ctx);
	await fireInput(pi, { text: "quick question", source: "interactive" }, ctx);
	assert.equal(state.compactCalls, 0);
});

test("ignores steering input while streaming and extension-sourced input", async () => {
	const pi = makeFakePi();
	smartCompaction(pi);
	const { ctx, state } = makeCtx({ tokens: 200_000 });

	ctx.sessionManager.getBranch = () => oldAssistantBranch(3600_000);
	await fire(pi, "session_start", ctx);

	await fireInput(pi, { text: "steer", source: "interactive", streamingBehavior: "steer" }, ctx);
	await fireInput(pi, { text: "injected", source: "extension" }, ctx);
	assert.equal(state.compactCalls, 0);
});

test("the model's cache TTL is the default idle threshold, config overrides it", async () => {
	const pi = makeFakePi();
	smartCompaction(pi);
	// Model declares a 1-hour cache; a 10-minute gap should not trigger.
	const { ctx, state } = makeCtx({ tokens: 200_000, promptCache: { short: 3600 } });
	ctx.sessionManager.getBranch = () => oldAssistantBranch(600_000);
	await fire(pi, "session_start", ctx);
	await fireInput(pi, { text: "hi", source: "interactive" }, ctx);
	assert.equal(state.compactCalls, 0);
});

test("DeepSeek's long-lived cache keeps a 10-minute resume from compacting", async () => {	const pi = makeFakePi();
	smartCompaction(pi);
	// DeepSeek declares no promptCache; its disk cache lives for hours-to-days.
	const { ctx, state } = makeCtx({
		tokens: 200_000,
		provider: "deepseek",
		id: "deepseek-flash",
		promptCache: null, // DeepSeek declares none
	});
	ctx.sessionManager.getBranch = () => oldAssistantBranch(11 * 60_000);
	await fire(pi, "session_start", ctx);

	await fireInput(pi, { text: "carry on", source: "interactive" }, ctx);
	assert.equal(state.compactCalls, 0, "a 11-minute gap is still a warm DeepSeek cache");
	assert.match(state.status, /idle≥24\.0h/);
});

test("a routed session uses the provider that actually served the last turn", async () => {
	const pi = makeFakePi();
	smartCompaction(pi);
	// The router's virtual model reports "deepseek", but the last turn ran on
	// DeepInfra, whose cache is measured to be gone by ~2h20m. Reading the
	// provider off the model alone would apply DeepSeek's 24h and never compact.
	const { ctx, state } = makeCtx({
		tokens: 200_000,
		provider: "deepseek",
		id: "deepseek-flash-auto",
		promptCache: null,
	});
	ctx.sessionManager.getBranch = () => servedBy(2.5 * 3600_000, "deepinfra");
	await fire(pi, "session_start", ctx);
	assert.match(state.status, /idle≥2\.0h/);

	await fireInput(pi, { text: "carry on", source: "interactive" }, ctx);
	assert.equal(state.compactCalls, 1, "a 2.5h idle DeepInfra context is cold");
});

test("the same routed session stays warm when the last turn ran on DeepSeek", async () => {
	const pi = makeFakePi();
	smartCompaction(pi);
	const { ctx, state } = makeCtx({
		tokens: 200_000,
		provider: "deepseek",
		id: "deepseek-flash-auto",
		promptCache: null,
	});
	ctx.sessionManager.getBranch = () => servedBy(2.5 * 3600_000, "deepseek");
	await fire(pi, "session_start", ctx);
	await fireInput(pi, { text: "carry on", source: "interactive" }, ctx);
	assert.equal(state.compactCalls, 0, "DeepSeek's disk cache survives hours");
});

test("a routed session with no serving turn falls back to the shortest side", async () => {
	// A resumed routed session whose branch carries no assistant turn: the router's
	// own provider is all the gate has, and it names DeepSeek's 24h while any request
	// may actually land on DeepInfra. The shortest side, 2h, is what the threshold can
	// stand behind.
	const cold = makeFakePi();
	smartCompaction(cold);
	const a = makeCtx({ tokens: 200_000, provider: "deepseek", id: "deepseek-flash-auto", promptCache: null });
	a.ctx.model.api = "pi-virtual";
	a.ctx.sessionManager.getBranch = () => servedBy(3 * 3600_000, undefined);
	await fire(cold, "session_start", a.ctx);
	assert.match(a.state.status, /idle\u22652\.0h/);
	await fireInput(cold, { text: "carry on", source: "interactive" }, a.ctx);
	assert.equal(a.state.compactCalls, 1, "3h idle on an unknown side is past the shortest side");

	// 90 minutes in, the same session is still inside it.
	const warm = makeFakePi();
	smartCompaction(warm);
	const b = makeCtx({ tokens: 200_000, provider: "deepseek", id: "deepseek-flash-auto", promptCache: null });
	b.ctx.model.api = "pi-virtual";
	b.ctx.sessionManager.getBranch = () => servedBy(1.5 * 3600_000, undefined);
	await fire(warm, "session_start", b.ctx);
	await fireInput(warm, { text: "carry on", source: "interactive" }, b.ctx);
	assert.equal(b.state.compactCalls, 0, "1.5h is inside the shortest side");
});

test("GitHub Copilot's OpenAI cache keeps a 29-minute resume from compacting", async () => {
	const pi = makeFakePi();
	smartCompaction(pi);
	// Copilot multiplexes vendors; identify this as OpenAI by its gpt-* model ID.
	const { ctx, state } = makeCtx({
		tokens: 200_000,
		provider: "github-copilot",
		id: "gpt-5.4",
		promptCache: null,
	});
	ctx.sessionManager.getBranch = () => oldAssistantBranch(29 * 60_000);
	await fire(pi, "session_start", ctx);

	await fireInput(pi, { text: "carry on", source: "interactive" }, ctx);
	assert.equal(state.compactCalls, 0, "a 29-minute gap is still a warm OpenAI cache");
	assert.match(state.status, /idle≥30m/);
});

test("DeepSeek still compacts once its cache is genuinely cold", async () => {
	const pi = makeFakePi();
	smartCompaction(pi);
	const { ctx, state } = makeCtx({
		tokens: 200_000,
		provider: "deepseek",
		id: "deepseek-flash",
		promptCache: null, // DeepSeek declares none
	});
	ctx.sessionManager.getBranch = () => oldAssistantBranch(30 * 3600_000);
	await fire(pi, "session_start", ctx);

	await fireInput(pi, { text: "pick this back up", source: "interactive" }, ctx);
	assert.equal(state.compactCalls, 1);
	assert.match(state.notifications.at(-1), /after 30\.0h idle/);
});

test("idleThresholdByModel from the config file widens or narrows the gate", async (t) => {
	const { mkdtempSync, writeFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const dir = mkdtempSync(join(tmpdir(), "smart-compaction-"));
	const file = join(dir, "config.json");
	t.after(() => {
		delete process.env.PI_SMART_COMPACTION_CONFIG;
	});
	process.env.PI_SMART_COMPACTION_CONFIG = file;

	// Force a 2h threshold for DeepSeek: a 3h gap now compacts.
	writeFileSync(file, JSON.stringify({ idleThresholdByModel: { "deepseek/*": 2 * 3600_000 } }));
	const pi = makeFakePi();
	smartCompaction(pi);
	const { ctx, state } = makeCtx({
		tokens: 200_000,
		provider: "deepseek",
		id: "deepseek-flash",
		promptCache: null, // DeepSeek declares none
	});
	ctx.sessionManager.getBranch = () => oldAssistantBranch(3 * 3600_000);
	await fire(pi, "session_start", ctx);
	await fireInput(pi, { text: "go", source: "interactive" }, ctx);
	assert.equal(state.compactCalls, 1);
});

/** Write a config file for one test and restore the default path afterwards. */
async function withConfig(t, config) {
	const { mkdtempSync, writeFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { join } = await import("node:path");
	const file = join(mkdtempSync(join(tmpdir(), "smart-compaction-")), "config.json");
	writeFileSync(file, JSON.stringify(config));
	t.after(() => {
		delete process.env.PI_SMART_COMPACTION_CONFIG;
	});
	process.env.PI_SMART_COMPACTION_CONFIG = file;
	return file;
}

test("contextFloorPercent makes the floor a share of the model's window", async (t) => {
	// 15% of a 200k window is a 30k floor: a 45k resume is worth compacting,
	// where the 60k token default would have skipped it.
	await withConfig(t, { contextFloorPercent: 15 });
	const pi = makeFakePi();
	smartCompaction(pi);
	const { ctx, state } = makeCtx({ tokens: 45_000, contextWindow: 200_000 });
	ctx.sessionManager.getBranch = () => oldAssistantBranch(3600_000);
	await fire(pi, "session_start", ctx);
	assert.match(state.status, /≥30k \(15% of 200k\)/);

	await fireInput(pi, { text: "resume", source: "interactive" }, ctx);
	assert.equal(state.compactCalls, 1);
});

test("the same percentage is stricter on a model with a larger window", async (t) => {
	// 15% of a 1M window is 157k, so the 100k context waits.
	await withConfig(t, { contextFloorPercent: 15 });
	const pi = makeFakePi();
	smartCompaction(pi);
	const { ctx, state } = makeCtx({ tokens: 100_000, contextWindow: 1_048_576 });
	ctx.sessionManager.getBranch = () => oldAssistantBranch(3600_000);
	await fire(pi, "session_start", ctx);

	await fireInput(pi, { text: "resume", source: "interactive" }, ctx);
	assert.equal(state.compactCalls, 0);
});

test("a model with no declared window falls back to the flat token floor", async (t) => {
	await withConfig(t, { contextFloorPercent: 15 });
	const pi = makeFakePi();
	smartCompaction(pi);
	const { ctx, state } = makeCtx({ tokens: 45_000, contextWindow: 0 });
	ctx.sessionManager.getBranch = () => oldAssistantBranch(3600_000);
	await fire(pi, "session_start", ctx);
	assert.match(state.status, /≥60k ·/);

	await fireInput(pi, { text: "resume", source: "interactive" }, ctx);
	assert.equal(state.compactCalls, 0, "45k is below the 60k fallback floor");
});

/**
 * The failure this plugin used to cause: a large *total* context (system prompt
 * plus tool schemas, ~72k tokens in a tool-heavy session) clears any floor,
 * while every message still fits in `compaction.keepRecentTokens`. Pi then
 * throws "Nothing to compact (session too small)" before any extension hook
 * runs, and the TUI paints it as a red error that `onError` cannot suppress.
 */
test("does not hand pi a session that still fits in the tail it keeps", async () => {
	const pi = makeFakePi();
	smartCompaction(pi);
	const { ctx, state } = makeCtx({ tokens: 200_000, contextWindow: 200_000 });
	// ~10k message tokens against pi's default 20k kept tail.
	ctx.sessionManager.getBranch = () => oldAssistantBranch(3600_000, "x".repeat(40_000));
	await fire(pi, "session_start", ctx);

	const result = await fireInput(pi, { text: "carry on", source: "interactive" }, ctx);
	assert.deepEqual(result, { action: "continue" }, "an untouched prompt is pi's to submit");
	assert.equal(state.compactCalls, 0, "pi would have refused the compaction");
	assert.match(state.status, /nothing to compact/);
	assert.equal(pi.sent.length, 0);
});

test("a compaction.keepRecentTokens setting moves the threshold", async () => {
	const pi = makeFakePi();
	smartCompaction(pi);
	const { ctx, state } = makeCtx({ tokens: 200_000, contextWindow: 200_000 });
	const branch = oldAssistantBranch(3600_000); // ~30k message tokens

	// Pi set to keep 50k: the whole session is the kept tail, nothing to summarize.
	piHost.keepRecentTokens = 50_000;
	ctx.sessionManager.getBranch = () => branch;
	await fire(pi, "session_start", ctx);
	await fireInput(pi, { text: "carry on", source: "interactive" }, ctx);
	assert.equal(state.compactCalls, 0);

	// Pi keeping 10k leaves 20k to summarize, so the same branch compacts.
	piHost.keepRecentTokens = 10_000;
	await fireInput(pi, { text: "carry on", source: "interactive" }, ctx);
	assert.equal(state.compactCalls, 1);
});

test("a settings file pi cannot read falls back to its documented kept tail", async () => {
	const pi = makeFakePi();
	smartCompaction(pi);
	const { ctx, state } = makeCtx({ tokens: 200_000, contextWindow: 200_000 });
	piHost.settingsThrows = true;
	// 5% of a 200k window is 10k, so the documented 20k floor is what applies.
	ctx.sessionManager.getBranch = () => oldAssistantBranch(3600_000, "x".repeat(60_000));
	await fire(pi, "session_start", ctx);

	await fireInput(pi, { text: "carry on", source: "interactive" }, ctx);
	assert.equal(state.compactCalls, 0, "~15k message tokens are inside the 20k default");
});

test("does not compact a session whose newest entry is already a compaction", async () => {
	const pi = makeFakePi();
	smartCompaction(pi);
	const { ctx, state } = makeCtx({ tokens: 200_000, contextWindow: 200_000 });
	ctx.sessionManager.getBranch = () => [
		...oldAssistantBranch(3600_000),
		{ type: "compaction", timestamp: new Date().toISOString(), summary: "## Goal\ncarry on" },
	];
	await fire(pi, "session_start", ctx);

	const result = await fireInput(pi, { text: "carry on", source: "interactive" }, ctx);
	assert.deepEqual(result, { action: "continue" });
	assert.equal(state.compactCalls, 0, "pi would answer \"Already compacted\"");
	assert.match(state.status, /nothing to compact/);
});

test("fires blind when the host cannot project the branch", async () => {
	// A host that cannot project the branch must not block a resume it cannot judge.
	const pi = makeFakePi();
	smartCompaction(pi);
	const { ctx, state } = makeCtx({ tokens: 200_000, contextWindow: 200_000 });
	piHost.project = () => {
		throw new Error("no projection");
	};
	ctx.sessionManager.getBranch = () => oldAssistantBranch(3600_000);
	await fire(pi, "session_start", ctx);

	await fireInput(pi, { text: "carry on", source: "interactive" }, ctx);
	assert.equal(state.compactCalls, 1);
});

test("/smart-compaction force explains an empty session instead of erroring", async () => {
	const pi = makeFakePi();
	smartCompaction(pi);
	const { ctx, state } = makeCtx({ tokens: 200_000, contextWindow: 200_000 });
	ctx.sessionManager.getBranch = () => oldAssistantBranch(3600_000, "x".repeat(4_000));
	await fire(pi, "session_start", ctx);

	await pi.commands.get("smart-compaction").handler("force", ctx);
	assert.equal(state.compactCalls, 0, "pi cannot summarize a session that fits its tail");
	assert.match(state.notifications.at(-1), /Nothing to compact yet/);
	assert.match(state.notifications.at(-1), /compaction\.keepRecentTokens/);
});

test("the status command shows what pi could summarize", async () => {
	const pi = makeFakePi();
	smartCompaction(pi);
	const { ctx, state } = makeCtx({ tokens: 200_000, contextWindow: 200_000 });
	ctx.sessionManager.getBranch = () => oldAssistantBranch(3600_000); // ~30k
	await fire(pi, "session_start", ctx);

	await pi.commands.get("smart-compaction").handler("", ctx);
	assert.match(state.notifications.at(-1), /compactable: 30k of 20k pi keeps/);
});
