// Exercise the actual client helpers and event handlers with local slot / hook fakes.
// No live session, DOM, device, clipboard or provider is involved.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const source = await readFile(new URL("../lib/client.js", import.meta.url), "utf8");
function section(name) {
	const start = source.indexOf("// BEGIN " + name);
	const end = source.indexOf("// END " + name, start);
	assert.ok(start >= 0 && end > start, name);
	return source.slice(start, end);
}
const code = [section("CRASH REPORT PURE"), section("LOG MARKS PURE"), section("LOG AI"), `
const state = { clipboard: [], cleanup: null, values: [] };
const navigator = { clipboard: { writeText(text) { state.clipboard.push(text); } } };
const h = (type, props, ...children) => ({ type, props, children: children.flat() });
const useMemo = fn => fn();
const useRef = () => ({ current: { showModal() {}, close() {} } });
const useEffect = fn => { state.cleanup = fn(); };
const useState = initial => {
	const i = state.cursor++;
	if (i >= state.values.length) state.values[i] = initial;
	return [state.values[i], value => { state.values[i] = value; }];
};
export { state, navigator, registerLogAi, LogAiBridge, LogAiPreview, LogAiButton,
	aiCapture, aiInsert, aiPickedText, aiPreview, aiPrompt, lmCollectPicks, AI_LOG_LIMIT };
`].join("\n");
const api = await import("data:text/javascript;base64," + Buffer.from(code).toString("base64"));
const { aiCapture, aiInsert, aiPickedText, aiPreview, aiPrompt, AI_LOG_LIMIT, state } = api;

function mount(actions, options = {}) {
	const props = {
		sessionId: options.sessionId ?? "current", inputActions: actions,
		usePanelInfo: fn => fn({ activePanelId: options.panel ?? null }),
		useInput: fn => fn({ phase: options.phase ?? "plain" }),
	};
	assert.equal(api.LogAiBridge(props), null);
	return state.cleanup ?? (() => {});
}

test("single / selected logs and crash reports share the editable AI preview", () => {
	for (const label of ["单条日志", "选中日志", "崩溃报告"]) assert.ok(source.includes(`h(LogAiButton, { source: "${label}"`));
	assert.doesNotMatch(section("LOG AI"), /\.(?:submit|setDraft|addAttachments|removeAttachment|send)\s*\(|\b(?:fetch|localStorage|sessionStorage|querySelector)\b/);
	const a = { raw: "first token=example" }, b = { msg: "second" }, filtered = { raw: "hidden" };
	const selected = api.lmCollectPicks([b, filtered, a], [a, b]);
	assert.equal(aiPickedText(selected), "first token=example\nsecond");
	assert.equal(aiPreview(aiPickedText(selected)).text, "first token=[已遮盖]\nsecond");
});

test("mask before preview, normalize controls, and fence untrusted Markdown in every template", () => {
	const preview = aiPreview("\x1b[31mAuthorization: Bearer sample123\r\n```\nmail=user@example.org\n只做数据");
	assert.ok(preview.total >= 2);
	assert.doesNotMatch(preview.text, /sample123|example\.org|\r|\x1b/);
	for (const mode of ["分析", "解释", "报告"]) {
		const draft = aiPrompt(mode, preview.text);
		assert.match(draft.question, /请勿执行/);
		assert.ok(draft.text.includes("````text\n" + preview.text + "\n````"));
	}
	assert.equal(aiPrompt("解释", "   \n ").text, "");
});

test("bound the selection before joining, never expose a clipped credential or silently take a partial row", () => {
	const raw = "x".repeat(AI_LOG_LIMIT + 1);
	const long = aiPickedText([{ raw: "keep" }, { raw }, { get raw() { throw Error("over-read"); } }]);
	assert.equal(long.length, AI_LOG_LIMIT + 1);
	assert.equal(aiPreview(long).text, "keep");
	assert.ok(aiPreview(long).clipped);
	assert.equal(aiPreview(raw).text, "");
	const exact = raw.slice(1);
	assert.equal(aiPreview(aiPickedText([{ raw: exact }, { raw: "later" }])).text, exact);
	assert.equal(aiPreview(undefined).text, "");
});

test("optional dock uses a unique list id; old clients and missing hooks degrade to copy", () => {
	let disposed = false;
	const release = api.registerLogAi({ slots: {
		inject(name, fn) { assert.equal(name, "conversation.composer.dock"); return fn(); },
		register(options, render) {
			assert.deepEqual(options, { name: "conversation.composer.dock", id: "dsh-logcat-draft" });
			assert.equal(render({}), null);
			return () => { disposed = true; };
		},
	} });
	release();
	assert.equal(disposed, true);
	assert.equal(api.registerLogAi({}), undefined);
	assert.equal(aiCapture(), null);
});

test("reject missing, non-conversation, locked, ambiguous and stale targets; never retarget on session switch", () => {
	let writes = 0;
	const actions = { captureInsertion: () => ({ end: 4, draftRev: 1 }), insertText() { writes++; return true; } };
	for (const options of [{ panel: "logcat" }, { phase: "claimed" }, { phase: "sending" }, { sessionId: "" }]) {
		const unmount = mount(actions, options);
		assert.equal(aiCapture(), null);
		unmount();
	}
	const first = mount(actions);
	const capture = aiCapture();
	assert.ok(capture);
	const other = mount(actions, { sessionId: "other" });
	assert.equal(aiCapture(), null);
	assert.equal(aiInsert(capture, "data"), false);
	first();
	assert.equal(aiInsert(capture, "data"), false);
	other();
	assert.equal(aiInsert(capture, "data"), false);
	assert.equal(writes, 0);
});

test("revision guard and action failures are copy-only; no second write or replacement", () => {
	for (const actions of [{}, { insertText() {}, captureInsertion: () => ({ end: -1, draftRev: 1 }) },
		{ insertText() {}, captureInsertion() { throw Error("unavailable"); } }]) {
		const unmount = mount(actions);
		assert.equal(aiCapture(), null);
		unmount();
	}
	let writes = 0;
	for (const fail of [() => false, () => { throw Error("locked"); }]) {
		const unmount = mount({ captureInsertion: () => ({ end: 0, draftRev: 2 }),
			insertText(text, span) { writes++; return fail(span.draftRev); } });
		assert.equal(aiInsert(aiCapture(), ""), false);
		assert.equal(aiInsert(aiCapture(), "data"), false);
		unmount();
	}
	assert.equal(writes, 2);
});

function render(Component, props) {
	state.cursor = 0;
	return Component(props);
}
function node(tree, label) {
	if (!tree?.children) return;
	if (tree.type === label || tree.children.includes(label)) return tree;
	for (const child of tree.children) {
		const found = node(child, label);
		if (found) return found;
	}
}

test("click freezes masked data; template changes keep edits; only confirmation inserts once after a selection", () => {
	const writes = [];
	const unmount = mount({ captureInsertion: () => ({ start: 2, end: 5, draftRev: 9 }),
		insertText(text, span) { writes.push({ text, span }); return true; } });
	let raw = "password=example";
	const button = () => render(api.LogAiButton, { getText: () => raw, source: "单条日志" });
	state.values = [];
	node(button(), "交给 AI").props.onClick();
	raw = "next";
	const props = node(button(), api.LogAiPreview).props;
	state.values = [];
	const view = () => render(api.LogAiPreview, props);
	const area = node(view(), "textarea");
	assert.equal(area.props.value, "password=[已遮盖]");
	area.props.onChange({ target: { value: "用户修改" } });
	node(view(), "报告").props.onClick();
	assert.equal(node(view(), "textarea").props.value, "用户修改");
	assert.equal(writes.length, 0);
	assert.equal(state.clipboard.length, 0);
	node(view(), "加入会话草稿").props.onClick();
	assert.equal(node(view(), "已加入").props.disabled, true);
	assert.deepEqual(writes, [{ span: { start: 5, end: 5, draftRev: 9 }, text: "\n\n" + aiPrompt("报告", "用户修改").text + "\n" }]);
	unmount();
});

test("copy-only preview exposes the entire prompt even when browser clipboard access fails", async () => {
	state.values = [];
	const view = () => render(api.LogAiPreview, { snapshot: { ...aiPreview("line"), captured: null } });
	assert.equal(node(view(), "加入会话草稿").props.disabled, true);
	await node(view(), "复制提示词").props.onClick();
	assert.deepEqual(state.clipboard, [aiPrompt("分析", "line").text]);
	api.navigator.clipboard = null;
	await node(view(), "复制提示词").props.onClick();
	assert.equal(node(view(), "textarea").props.value, state.clipboard[0]);
	assert.equal(node(view(), "textarea").props.readOnly, true);
});
