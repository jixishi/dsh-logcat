// 离线纯函数用例：从 // BEGIN LOG MARKS PURE … // END LOG MARKS PURE 之间提取纯逻辑，
// 通过 data: URL 动态 import 执行；不加载 React、不涉及 DOM、设备或配置。
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";

function between(source, name) {
	const start = source.indexOf("// BEGIN LOG " + name);
	if (start < 0) return null;
	const end = source.indexOf("// END LOG " + name, start);
	if (end < 0) return null;
	return source.slice(start, end);
}

async function fromFile(url) {
	try {
		return between(await readFile(url, "utf8"), "MARKS PURE");
	} catch {
		return null;
	}
}

const snippet = await fromFile(new URL("../lib/client.js", import.meta.url));
assert.ok(snippet && snippet.includes("lmTogglePick"), "找不到 LOG MARKS PURE 片段");

const names = "lmScopeKey, lmEntryText, lmMakeMark, lmPreview, lmAddMark, lmRemoveMark, lmTogglePick, lmPrunePicks, lmCollectPicks, lmText, LM_MARK_LIMIT, LM_TEXT_LIMIT";
const moduleText = snippet + "\nexport { " + names + " };\n";
const dataUrl = "data:text/javascript;base64," + Buffer.from(moduleText, "utf8").toString("base64");
const {
	lmScopeKey, lmEntryText, lmMakeMark, lmPreview, lmAddMark, lmRemoveMark,
	lmTogglePick, lmPrunePicks, lmCollectPicks, lmText, LM_TEXT_LIMIT,
} = await import(dataUrl);

// 与客户端一致的日志行；raw 与字段保持一致。
function entry(msg = "hello", overrides = {}) {
	const row = {
		ts: "12-13 02:38:00.000",
		pid: 2201,
		tid: 2202,
		tag: "Test",
		level: "I",
		msg,
		cont: false,
		...overrides,
	};
	row.raw = typeof overrides.raw === "string"
		? overrides.raw
		: `${row.ts} ${row.pid} ${row.tid} ${row.level} ${row.tag}: ${row.msg}`;
	return row;
}

test("隔离键按设备与日志源区分", () => {
	assert.notEqual(lmScopeKey("A", false), lmScopeKey("B", false));
	assert.notEqual(lmScopeKey("A", false), lmScopeKey("A", true));
	assert.equal(lmScopeKey("A", false), lmScopeKey("A", false));
	assert.equal(lmScopeKey(null, false), lmScopeKey("", false));
});

test("lmEntryText 优先 raw，缺省时按字段拼装", () => {
	const row = entry("boom");
	assert.equal(lmEntryText(row), row.raw);
	assert.equal(lmEntryText({ ts: "t", level: "E", pid: 5, tid: 6, tag: "T", msg: "m" }), "t E 5-6 T m");
	assert.equal(lmEntryText({ ts: "", level: "", pid: 0, tid: 0, tag: "", msg: "only" }), "only");
	assert.equal(lmEntryText(null), "");
});

test("lmMakeMark 生成独立快照并截断超长正文", () => {
	const row = entry("short");
	const original = row.raw;
	const mark = lmMakeMark(row, 7);
	assert.equal(mark.id, "7");
	assert.equal(mark.text, original);
	assert.equal(mark.clipped, false);
	row.raw = "changed later";
	assert.equal(mark.text, original, "快照不应跟随 entry 变化");

	const big = lmMakeMark(entry("y".repeat(LM_TEXT_LIMIT + 20)), "big");
	assert.equal(big.clipped, true);
	assert.equal(big.text.length, LM_TEXT_LIMIT + 1);
	assert.ok(big.text.endsWith("…"));
});

test("lmPreview 取首行并按上限截断", () => {
	assert.equal(lmPreview({ text: "line-one\nline-two" }, 100), "line-one");
	assert.equal(lmPreview({ text: "abcdefghij" }, 4), "abcd…");
	assert.equal(lmPreview({ text: "" }), "");
	assert.equal(lmPreview(null), "");
});

test("lmAddMark 去重前置并遵守上限", () => {
	let list = [];
	list = lmAddMark(list, { id: "1", text: "a" }, 3);
	list = lmAddMark(list, { id: "2", text: "b" }, 3);
	assert.deepEqual(list.map((m) => m.id), ["2", "1"]);
	list = lmAddMark(list, { id: "1", text: "a2" }, 3);
	assert.deepEqual(list.map((m) => m.text), ["a2", "b"], "同 id 应去重并移到最前");
	list = lmAddMark(list, { id: "3", text: "c" }, 2);
	assert.deepEqual(list.map((m) => m.id), ["3", "1"], "超过上限丢弃最旧");
});

test("lmRemoveMark 按 id 删除且容忍空输入", () => {
	const list = [{ id: "a" }, { id: "b" }];
	assert.deepEqual(lmRemoveMark(list, "a").map((m) => m.id), ["b"]);
	assert.deepEqual(lmRemoveMark(list, "z").map((m) => m.id), ["a", "b"]);
	assert.deepEqual(lmRemoveMark(null, "a"), []);
});

test("lmTogglePick 普通点击逐条加入/移除并记录 anchor", () => {
	const a = entry("a");
	const b = entry("b");
	const rows = [a, b];
	let state = lmTogglePick([], null, rows, a, false);
	assert.deepEqual(state.picked, [a]);
	assert.equal(state.anchor, a);
	state = lmTogglePick(state.picked, state.anchor, rows, b, false);
	assert.deepEqual(state.picked, [a, b]);
	state = lmTogglePick(state.picked, state.anchor, rows, a, false);
	assert.deepEqual(state.picked, [b]);
});

test("lmTogglePick Shift 按当前 rows 顺序连选区间且 anchor 不变", () => {
	const rows = [entry("1"), entry("2"), entry("3"), entry("4")];
	let state = lmTogglePick([], null, rows, rows[1], false);
	state = lmTogglePick(state.picked, state.anchor, rows, rows[3], true);
	assert.deepEqual(state.picked, [rows[1], rows[2], rows[3]]);
	assert.equal(state.anchor, rows[1], "Shift 连选后 anchor 保持不变");

	state = lmTogglePick([], null, rows, rows[3], false);
	state = lmTogglePick(state.picked, state.anchor, rows, rows[0], true);
	assert.equal(state.picked.length, 4, "反向区间应覆盖全部 4 行");
	for (const row of rows) assert.ok(state.picked.includes(row), "区间内每行都被选中且不重复");
});

test("lmTogglePick anchor 不在当前 rows 时退化为普通切换", () => {
	const a = entry("a");
	const b = entry("b");
	const state = lmTogglePick([], entry("gone"), [a, b], b, true);
	assert.deepEqual(state.picked, [b]);
});

test("lmPrunePicks 丢弃不可见选择，无变化时返回原引用", () => {
	const a = entry("a");
	const b = entry("b");
	const keep = [a];
	assert.equal(lmPrunePicks(keep, [a, b]), keep, "未变化应返回原数组引用");
	const pruned = lmPrunePicks([a, b], [a]);
	assert.deepEqual(pruned, [a]);
	assert.notEqual(pruned.length, 2);
	assert.deepEqual(lmPrunePicks([], [a, b]), []);
	assert.deepEqual(lmPrunePicks([a], []), []);
});

test("lmCollectPicks 按 rows 顺序收集可见项（筛选变化后不误导出）", () => {
	const a = entry("a");
	const b = entry("b");
	const c = entry("c");
	const gone = entry("gone");
	const rows = [a, b, c];
	assert.deepEqual(lmCollectPicks([b, a], rows), [a, b], "按视图顺序导出，与选择顺序无关");
	assert.deepEqual(lmCollectPicks([gone], rows), [], "不在当前筛选结果的项不导出");
	assert.deepEqual(lmCollectPicks([gone, a], rows), [a]);
	assert.deepEqual(lmCollectPicks([], rows), []);
});

test("选择按 entry 引用保存，rows 索引平移不影响结果（防滚动错位）", () => {
	const rows = [entry("0"), entry("1"), entry("2")];
	const target = rows[1];
	const state = lmTogglePick([], null, rows, target, false);
	const trimmed = rows.slice(1); // 模拟缓冲裁剪 / 日志滚动后索引从 1 变 0
	assert.deepEqual(lmPrunePicks(state.picked, trimmed), [target]);
	assert.deepEqual(lmCollectPicks(state.picked, trimmed), [target]);
});

test("lmText 以换行连接正文，缺失文本按空行", () => {
	assert.equal(lmText([{raw: "first"}, {raw: "second"}]), "first\nsecond");
	assert.equal(lmText([{ text: "a" }, { text: "b" }]), "a\nb");
	assert.equal(lmText([{ text: "a" }, null, {}]), "a\n\n");
	assert.equal(lmText(null), "");
});
