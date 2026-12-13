// 离线纯函数用例：只截取 // BEGIN LOG QUERY … // END LOG QUERY 之间的片段，
// 通过 data: URL 动态 import 执行；不加载 DOM，也不依赖 lib/client.js 的浏览器外壳。
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
const source = await readFile(new URL("../lib/client.js", import.meta.url), "utf8");
const snippet = name => {
	const start = source.indexOf("// BEGIN LOG " + name);
	const end = source.indexOf("// END LOG " + name, start);
	assert.ok(start >= 0 && end > start, "客户端缺少 " + name);
	return source.slice(start, end);
};
const moduleText = snippet("QUERY") + snippet("VIEW") + "\nexport { compileLogQuery, foldLogRows, captureLogContext };\n";
const dataUrl = "data:text/javascript;base64," + Buffer.from(moduleText, "utf8").toString("base64");
const { compileLogQuery, foldLogRows, captureLogContext } = await import(dataUrl);

// 构造一条与客户端一致的日志行；raw 与各字段保持一致，普通词才能命中 raw。
function line(overrides = {}) {
	const row = {
		ts: "12-13 02:38:00.000",
		pid: 2201,
		tid: 2202,
		tag: "Test",
		level: "I",
		msg: "hello",
		cont: false,
		...overrides,
	};
	row.raw = typeof overrides.raw === "string"
		? overrides.raw
		: `${row.ts} ${row.pid} ${row.tid} ${row.level} ${row.tag}: ${row.msg}`;
	return row;
}

function compile(keyword) {
	const compiled = compileLogQuery(keyword);
	assert.equal(typeof compiled.matches, "function", "matches 必须是函数");
	assert.ok(Array.isArray(compiled.highlights), "highlights 必须是数组");
	assert.equal(typeof compiled.error, "string", "error 必须是字符串");
	return compiled;
}

test("空查询命中所有行，无高亮、无错误", () => {
	const compiled = compile("");
	assert.equal(compiled.error, "");
	assert.deepEqual(compiled.highlights, []);
	assert.equal(compiled.matches(line({ msg: "anything" })), true);
	assert.equal(compiled.matches(line({ msg: "其它内容", tag: "Other", level: "E" })), true);
});

test("空格普通词之间是 OR，且不区分大小写", () => {
	const compiled = compile("waiting TIMEOUT");
	assert.equal(compiled.matches(line({ msg: "still waiting" })), true);
	assert.equal(compiled.matches(line({ msg: "socket timeout" })), true);
	assert.equal(compiled.matches(line({ msg: "all good" })), false);
});

test("引号短语要求连续子串，并进入 highlights", () => {
	const compiled = compile('"disk full"');
	assert.equal(compiled.matches(line({ msg: "disk full error" })), true);
	assert.equal(compiled.matches(line({ msg: "disk then some full" })), false);
	assert.deepEqual(compiled.highlights, ["disk full"]);
});

test("-词 排除命中行，负条件不进入 highlights", () => {
	const compiled = compile("http -spam");
	assert.equal(compiled.matches(line({ msg: "http 200" })), true);
	assert.equal(compiled.matches(line({ msg: "http spam here" })), false);
	assert.equal(compiled.matches(line({ msg: "spam only" })), false); // 缺少正向词 http
	assert.deepEqual(compiled.highlights, ["http"]);
});

test("tag: 字段大小写无关，且与普通词 AND", () => {
	assert.equal(compile("tag:activitymanager").matches(line({ tag: "ActivityManager" })), true);
	assert.equal(compile("tag:ActivityManager").matches(line({ tag: "Other" })), false);
	const both = compile("tag:Net ready");
	assert.equal(both.matches(line({ tag: "Net", msg: "ready" })), true);
	assert.equal(both.matches(line({ tag: "Net", msg: "nope" })), false);
	assert.equal(both.matches(line({ tag: "Other", msg: "ready" })), false);
});

test("pid: 与 tid: 数字为精确匹配", () => {
	const pid = compile("pid:2201");
	assert.equal(pid.matches(line({ pid: 2201 })), true);
	assert.equal(pid.matches(line({ pid: 22012 })), false);

	const tid = compile("tid:2202");
	assert.equal(tid.matches(line({ tid: 2202 })), true);
	assert.equal(tid.matches(line({ tid: 22020 })), false);
});

test("level:>=W 只保留 W/E/F；level:E 精确匹配", () => {
	const geW = compile("level:>=W");
	for (const [level, expected] of [["V", false], ["D", false], ["I", false], ["W", true], ["E", true], ["F", true]]) {
		assert.equal(geW.matches(line({ level })), expected, "level " + level);
	}
	const onlyE = compile("level:E");
	assert.equal(onlyE.matches(line({ level: "E" })), true);
	assert.equal(onlyE.matches(line({ level: "W" })), false);
	assert.equal(onlyE.matches(line({ level: "F" })), false);
});

test("level:<=D 等比较运算符可用", () => {
	const leD = compile("level:<=D");
	assert.equal(leD.matches(line({ level: "V" })), true);
	assert.equal(leD.matches(line({ level: "D" })), true);
	assert.equal(leD.matches(line({ level: "I" })), false);
});

test("未知级别的行不参与 level 过滤（保持既有行为）", () => {
	const compiled = compile("level:>=W");
	assert.equal(compiled.matches(line({ level: "" })), true);
});

test("msg: 只看消息体，不看 tag", () => {
	const compiled = compile("msg:timeout");
	assert.equal(compiled.matches(line({ tag: "X", msg: "socket timeout" })), true);
	assert.equal(compiled.matches(line({ tag: "timeout", msg: "ok" })), false);
	assert.deepEqual(compiled.highlights, ["timeout"]);
});

test("多个字段之间是 AND", () => {
	const compiled = compile("tag:Net level:>=E");
	assert.equal(compiled.matches(line({ tag: "Net", level: "E" })), true);
	assert.equal(compiled.matches(line({ tag: "Net", level: "I" })), false);
	assert.equal(compiled.matches(line({ tag: "Other", level: "E" })), false);
});

test("未知字段整体保留为普通词且不报错", () => {
	const compiled = compile("foo:bar");
	assert.equal(compiled.error, "");
	assert.equal(compiled.matches(line({ msg: "prefix foo:bar suffix" })), true);
	assert.equal(compiled.matches(line({ msg: "foo bar" })), false);
});

test("-tag: 负向字段可排除指定 tag", () => {
	const compiled = compile("-tag:Spam");
	assert.equal(compiled.matches(line({ tag: "Spam" })), false);
	assert.equal(compiled.matches(line({ tag: "Ham" })), true);
});

test("普通词 OR 组与字段 AND 同时成立", () => {
	const compiled = compile("alpha beta level:>=W");
	assert.equal(compiled.matches(line({ msg: "alpha", level: "W" })), true);
	assert.equal(compiled.matches(line({ msg: "beta", level: "F" })), true);
	assert.equal(compiled.matches(line({ msg: "alpha", level: "I" })), false);
	assert.equal(compiled.matches(line({ msg: "gamma", level: "W" })), false);
});

test("highlights 汇总正向文本词与 msg 值，保持出现顺序并去重", () => {
	const compiled = compile('error "disk full" msg:panic error');
	assert.deepEqual(compiled.highlights, ["error", "disk full", "panic"]);
});

test("输入错误不抛异常，并给出 error 且永不匹配", () => {
	let broken;
	assert.doesNotThrow(() => { broken = compileLogQuery('"unterminated'); });
	assert.notEqual(broken.error, "");
	assert.equal(broken.matches(line()), false);

	let badLevel;
	assert.doesNotThrow(() => { badLevel = compileLogQuery("level:Z"); });
	assert.notEqual(badLevel.error, "");
	assert.equal(badLevel.matches(line({ level: "Z" })), false);

	let missing;
	assert.doesNotThrow(() => { missing = compileLogQuery("tag:"); });
	assert.notEqual(missing.error, "");
});

test("matches 对 null / 缺字段输入不抛异常", () => {
	const compiled = compile("pid:9999 msg:nope");
	assert.doesNotThrow(() => compiled.matches(null));
	assert.equal(compiled.matches(null), false);
	assert.doesNotThrow(() => compiled.matches({}));
	assert.equal(compiled.matches({}), false);
});

test("非字符串 keyword 归一化且不抛异常", () => {
	assert.doesNotThrow(() => compileLogQuery(undefined));
	assert.equal(compileLogQuery(undefined).matches(line()), true);
	assert.equal(compileLogQuery(null).matches(line()), true);
});

test("连续重复只合并显示，不越过线程、续行和其他正文，不改原始数据", () => {
	const input = [line(), line({ ts: "12-13 02:38:00.111" }), line({ tid: 23 }), line(), line({ cont: true }), line({ msg: "other" }), line()];
	const initial = structuredClone(input);
	const view = foldLogRows(input);
	assert.deepEqual(view.counts, [2, 1, 1, 1, 1, 1]);
	assert.equal(view.rows[0], input[0]);
	assert.deepEqual(input, initial);
});

test("上下文以选中行为中心，首尾截断，滚动缓冲被清空后快照仍在", () => {
	const input = Array.from({ length: 50 }, () => line());
	const center = captureLogContext(input, input[25]);
	assert.equal(center.index, 10);
	assert.equal(center.context[10], input[25]);
	assert.equal(captureLogContext(input, input[0]).context.length, 11);
	assert.equal(captureLogContext(input, input[49]).index, 10);
	assert.equal(captureLogContext(input, line()), null);
	input.length = 0;
	assert.equal(center.context.length, 21);
});
