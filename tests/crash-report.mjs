// 离线纯函数用例：只截取 // BEGIN CRASH REPORT PURE … // END CRASH REPORT PURE 之间的片段，
// 通过 data: URL 动态 import 执行；不加载 DOM，也不渲染 React 组件。
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";

const read = async (relative) => {
	try {
		return await readFile(new URL(relative, import.meta.url), "utf8");
	} catch {
		return "";
	}
};
const BEGIN = "// BEGIN CRASH REPORT PURE";
const END = "// END CRASH REPORT PURE";
const cut = (source) => {
	const start = source.indexOf(BEGIN);
	const end = source.indexOf(END, start);
	if (start < 0 || end <= start) return "";
	return source.slice(start, end);
};

const client = await read("../lib/client.js");
const snippetText = cut(client);
assert.notEqual(snippetText, "", "缺少 CRASH REPORT PURE 片段");

const EXPORTS = ["redactCrashText", "escapeMarkdownInline", "fenceCrashLog", "crashReportFileName", "buildCrashReport", "groupCrashes"];
const moduleText = snippetText + "\nexport { " + EXPORTS.join(", ") + " };\n";
const dataUrl = "data:text/javascript;base64," + Buffer.from(moduleText, "utf8").toString("base64");
const {
	redactCrashText,
	escapeMarkdownInline,
	fenceCrashLog,
	crashReportFileName,
	buildCrashReport,
	groupCrashes,
} = await import(dataUrl);

// 与客户端一致的 threadtime 行："12-13 02:38:00.123  2201  2201 E Tag : message"
const TS = "12-13 02:38:00.123";
const line = (pid, tid, level, tag, msg) => TS + "  " + pid + "  " + tid + " " + level + " " + tag + " : " + msg;

const fatalLog = [
	line(2201, 2201, "I", "ActivityManager", "Start proc 2201:com.example.demo/u0a123 for activity"),
	line(2201, 2201, "E", "AndroidRuntime", "FATAL EXCEPTION: main"),
	line(2201, 2201, "E", "AndroidRuntime", "Process: com.example.demo, PID: 2201"),
	line(2201, 2201, "E", "AndroidRuntime", "java.lang.IllegalStateException: boom at /data/data/com.example.demo"),
	line(2201, 2201, "E", "AndroidRuntime", "\tat com.example.demo.MainActivity.onCreate(MainActivity.java:42)"),
	line(2201, 2201, "E", "AndroidRuntime", "\tat android.app.Activity.performCreate(Activity.java:8000)"),
	line(2201, 2201, "E", "AndroidRuntime", "Caused by: java.lang.NullPointerException: nope"),
	line(2201, 2201, "E", "AndroidRuntime", "\tat com.example.demo.Helper.run(Helper.java:7)"),
].join("\n");

test("没有打开的快照时给出错误反馈而不是抛异常", () => {
	for (const input of [undefined, null, {}, { crash: null, log: "" }, { crash: undefined, log: undefined }]) {
		let report;
		assert.doesNotThrow(() => { report = buildCrashReport(input); });
		assert.equal(report.ok, false);
		assert.notEqual(report.error, "");
		assert.equal(report.markdown, "");
		assert.equal(typeof report.fileName, "string");
	}
});

test("FATAL 快照可归因：类型 / 时间 / 进程 / PID / 异常 / 栈帧 / Caused by", () => {
	const crash = { id: "1213023800123-FATAL", ts: TS, kind: "FATAL", pid: 2201, summary: "FATAL EXCEPTION: main", hasScreenshot: true };
	const report = buildCrashReport({ crash, log: fatalLog });
	assert.equal(report.ok, true);
	assert.equal(report.error, "");
	assert.equal(report.meta.kind, "FATAL");
	assert.equal(report.meta.ts, TS);
	assert.equal(report.meta.process, "com.example.demo");
	assert.equal(report.meta.pid, 2201);
	assert.match(report.meta.exception, /^java\.lang\.IllegalStateException: boom/);
	assert.equal(report.meta.frames, 3);
	assert.equal(report.meta.causes.length, 1);
	assert.match(report.meta.causes[0], /^java\.lang\.NullPointerException: nope$/);
	assert.equal(report.meta.firstStamp, TS);
	assert.equal(report.meta.lastStamp, TS);
	assert.match(report.markdown, /^# 崩溃报告 · FATAL · /);
	assert.ok(report.markdown.includes("com.example.demo"));
	assert.ok(report.markdown.includes("- 栈帧：3 行"));
});

test("ANR 快照从 ANR in 行归因进程", () => {
	const anrLog = [
		line(3300, 3300, "E", "ActivityManager", "ANR in com.example.slow (com.example.slow/.MainActivity)"),
		line(3300, 3300, "E", "ActivityManager", "Reason: Input dispatching timed out"),
	].join("\n");
	const report = buildCrashReport({ crash: { kind: "ANR", ts: TS, pid: 3300 }, log: anrLog });
	assert.equal(report.meta.kind, "ANR");
	assert.equal(report.meta.process, "com.example.slow");
	assert.equal(report.meta.pid, 0, "系统日志 PID 不是 ANR 目标 PID");
	assert.ok(report.warnings.some(w => w.includes("目标 PID")));
	assert.equal(report.meta.reason, "Input dispatching timed out");
	assert.equal(buildCrashReport({ crash: { kind: "ANR", ts: TS, pid: 3300 },
		log: anrLog + "\n" + line(3300, 3300, "E", "ActivityManager", "PID: 4200") }).meta.pid, 4200);
	assert.equal(report.meta.exception, "");
	assert.match(report.markdown, /^# 崩溃报告 · ANR · /);
	assert.ok(report.markdown.includes("- 异常：未识别"));
});

test("无法归因时不猜测，并在提示里说明", () => {
	const report = buildCrashReport({ crash: { kind: "FATAL" }, log: line(7, 7, "I", "X", "nothing here") });
	assert.equal(report.meta.kind, "FATAL");   // 来自快照记录，不是猜测
	assert.equal(report.meta.ts, TS);          // 来自日志首行时间戳
	assert.equal(report.meta.process, "");
	assert.equal(report.meta.exception, "");
	assert.equal(report.meta.pid, 0);
	assert.equal(report.meta.frames, 0);
	assert.ok(report.warnings.some((w) => w.includes("进程")));
	assert.ok(report.warnings.some((w) => w.includes("异常")));
	assert.ok(report.markdown.includes("- 进程：未识别"));
	assert.ok(report.markdown.includes("- 异常：未识别"));
});

test("默认尽力遮盖邮箱 / 路径 / 令牌 / 手机号 / IP / MAC / 敏感字段", () => {
	const log = [
		line(1, 1, "E", "Net", "user=alice@example.com home=/Users/alice/secret phone=13812345678 ip=10.20.30.40"),
		line(1, 1, "E", "Net", "Authorization: Bearer abcdef1234567890 token=sk-live-123456 mac=aa:bb:cc:dd:ee:ff"),
	].join("\n");
	const report = buildCrashReport({ crash: { kind: "FATAL", ts: TS }, log });
	for (const secret of [
		"alice@example.com",
		"/Users/alice",
		"13812345678",
		"10.20.30.40",
		"abcdef1234567890",
		"sk-live-123456",
		"aa:bb:cc:dd:ee:ff",
	]) {
		assert.equal(report.markdown.includes(secret), false, "未遮盖：" + secret);
	}
	assert.ok(report.redactionTotal >= 6, "应统计到多处遮盖，实际 " + report.redactionTotal);
	assert.ok(report.redactions.length > 0);
	assert.ok(report.redactions.every((item) => item.kind !== "" && item.count > 0));
	assert.ok(report.markdown.includes("共遮盖 " + report.redactionTotal + " 处"));
	assert.ok(report.markdown.includes("[已遮盖]"));
});

test("关闭遮盖后保留原文，并提示复核", () => {
	const report = buildCrashReport({ crash: { kind: "FATAL", ts: TS }, log: line(1, 1, "E", "Net", "user=alice@example.com"), redact: false });
	assert.ok(report.markdown.includes("alice@example.com"));
	assert.equal(report.redactionTotal, 0);
	assert.deepEqual(report.redactions, []);
	assert.ok(report.warnings.some((w) => w.includes("遮盖")));
});

test("界面直接渲染的归因字段同样经过遮盖", () => {
	const log = line(1, 1, "E", "X", "java.lang.IllegalStateException: mail alice@example.com");
	const report = buildCrashReport({ crash: { kind: "FATAL", ts: TS }, log });
	assert.equal(report.meta.exception.includes("alice@example.com"), false);
	assert.ok(report.meta.exception.includes("[已遮盖]"));
	assert.ok(report.meta.exception.startsWith("java.lang.IllegalStateException: mail "));
});

test("设备串号永不出现在报告或文件名里", () => {
	const serial = "ZYXWVUTSRQPONMLK";
	const report = buildCrashReport({
		crash: { kind: "FATAL", ts: TS, serial, id: serial + "-FATAL", hasScreenshot: true, summary: "" },
		log: line(1, 1, "E", "X", "device " + serial),
		draft: { notes: "device " + serial },
	});
	assert.equal(report.markdown.includes(serial), false);
	assert.equal(report.fileName.includes(serial), false);
	assert.equal(report.markdown.includes("serial"), false);
});

test("日志里的 Markdown / HTML 不会破坏文档结构", () => {
	const nasty = [
		line(1, 1, "E", "X", "```"),
		line(1, 1, "E", "X", "# 假标题"),
		line(1, 1, "E", "X", "- 假列表"),
		line(1, 1, "E", "X", "<script>alert(1)</script>"),
		line(1, 1, "E", "X", "[点我](https://example.com)"),
		line(1, 1, "E", "X", "````` 五个反引号"),
	].join("\n");
	const report = buildCrashReport({ crash: { kind: "FATAL", ts: TS }, log: nasty });
	const fence = fenceCrashLog(nasty);
	assert.equal(fence.fence.length, 6, "围栏必须比日志里最长的反引号串更长");
	assert.equal(fence.block.startsWith(fence.fence + "text\n"), true);
	const fenceLines = report.markdown.split("\n").filter((row) => /^\x60{3,}(text)?$/.test(row));
	assert.equal(fenceLines.length, 2, "只应有一对围栏");
	assert.equal(fenceLines[0], fence.fence + "text");
	assert.equal(fenceLines[1], fence.fence);
	// 正文原样保留在围栏内，伪标题不会变成真正的标题
	assert.ok(report.markdown.includes("# 假标题"));
	assert.equal(report.markdown.split("\n").filter((row) => row.startsWith("# ")).length, 1);
	assert.equal(report.markdown.split("\n")[0].startsWith("# 崩溃报告"), true);
});

test("内联字段里的 Markdown 会被转义", () => {
	const report = buildCrashReport({
		crash: { kind: "FATAL", ts: TS, summary: "[点我](https://example.com) *粗* `code` <b>x</b>" },
		log: "",
	});
	assert.ok(report.markdown.includes("\\[点我\\]"));
	assert.ok(report.markdown.includes("\\*粗\\*"));
	assert.ok(report.markdown.includes("\\`code\\`"));
	assert.ok(report.markdown.includes("\\<b\\>"));
	assert.equal(report.markdown.includes("[点我]("), false);
	assert.equal(escapeMarkdownInline("a\nb"), "a b");
	assert.equal(escapeMarkdownInline(null), "");
});

test("报告不修改传入的快照与日志", () => {
	const crash = { kind: "FATAL", ts: TS, pid: 2201, summary: "FATAL EXCEPTION: main" };
	const input = { crash, log: fatalLog };
	const before = structuredClone(input);
	buildCrashReport(input);
	assert.deepEqual(input, before);
	assert.deepEqual(crash, before.crash);
});

test("文件名安全且可下载", () => {
	const name = crashReportFileName({ ts: TS, kind: "FATAL" });
	assert.equal(name, "crash-report-1213023800123-fatal.md");
	assert.match(name, /^[a-z0-9.-]+$/);
	assert.equal(crashReportFileName(null), "crash-report-unknown-crash.md");
	assert.equal(crashReportFileName({ ts: "12-13", kind: "ANR" }), "crash-report-1213-anr.md");
});

test("遮盖对 null / 数字 / 对象 / 空串输入都不抛异常", () => {
	for (const value of [null, undefined, 0, 12345, {}, [], ""]) {
		let out;
		assert.doesNotThrow(() => { out = redactCrashText(value); });
		assert.equal(typeof out.text, "string");
		assert.equal(typeof out.total, "number");
		assert.ok(Array.isArray(out.kinds));
	}
	assert.equal(redactCrashText(null).text, "");
	assert.equal(redactCrashText(null).total, 0);
	assert.equal(fenceCrashLog("").body, "");
});

test("纯函数片段不依赖 React 或浏览器 API", () => {
	for (const banned of ["useState", "useMemo", "useEffect", "document.", "window.", "navigator.", "fetch(", "localStorage"]) {
		assert.equal(snippetText.includes(banned), false, "纯逻辑片段不应出现 " + banned);
	}
});

test("组件只用本地数据：无网络 / 存储 / 图片 / 串号，且阻止点击冒泡", () => {
	const end = client.indexOf(END);
	const component = client.slice(end, client.indexOf("// BEGIN LOG VIEW", end));
	assert.ok(component.includes("function CrashReport({ crash, log, stats, draft, onDraft, onSave, onClear })"), "报告使用调用方显式提供的快照与草稿");
	for (const banned of ["fetch(", "XMLHttpRequest", "localStorage", "sessionStorage", "indexedDB", "WebSocket", "h(\"img\"", "serial"]) {
		assert.equal(component.includes(banned), false, "组件不应使用 " + banned);
	}
	assert.ok(component.includes("stopPropagation"), "组件必须阻止点击冒泡");
	assert.ok(component.includes("navigator.clipboard"), "复制走剪贴板");
	assert.ok(component.includes("createObjectURL"), "下载走本地 Blob");
	assert.ok(component.includes("data-error"), "错误反馈需要有可见状态");
});

test("按设备和证据分组，保留全部明细、次数、首末时间与去重版本，不合并未知问题", () => {
	const first = { id: "1", ts: "first", serial: "A", kind: "FATAL", evidence: { issueKey: "key" }, environment: { versionName: "1.0" } };
	const last = { ...first, id: "2", ts: "last", environment: { versionName: "2.0" } };
	const list = [last, { ...first, id: "3" }, first, { ...last, serial: "B" }, { id: "4" }, { id: "5" }];
	const groups = groupCrashes(list);
	assert.equal(groups.length, 4);
	assert.deepEqual(groups[0].stats, { count: 3, first: "first", latest: "last", versions: ["2.0", "1.0"] });
	assert.deepEqual(groups[0].items, list.slice(0, 3));
});

test("报告按触发线程归因，步骤、备注、环境与复核字段先遮盖再转义", () => {
	const crash = { kind: "FATAL", ts: TS, pid: 2201, omitted: 100, hasScreenshot: true,
		environment: { model: "phone_name@example.org", package: "com.demo", versionName: "2.0", cpuPct: 0 } };
	const log = [line(1111, 1111, "E", "AndroidRuntime", "FATAL EXCEPTION: wrong"),
		line(1111, 1111, "E", "AndroidRuntime", "Process: com.other, PID: 1111"), fatalLog,
		line(2201, 2202, "E", "AndroidRuntime", "Caused by: unrelated.Error")].join("\n");
	const draft = { status: "处理中", steps: "1. 登录\n2. 点击\n```", notes: "api_key=note-secret\nCookie: id=secret; sid=more-secret\nAuthorization: Basic abc" };
	const report = buildCrashReport({ crash, log, draft });
	assert.equal(report.meta.process, "com.example.demo");
	assert.equal(report.meta.causes.length, 1);
	for (const expected of ["处理中", "1. 登录\n2. 点击", "2.0", "整机 CPU：0%", "已保存在本地", "略去 100 行", "触发线程日志与堆栈"]) assert.ok(report.markdown.includes(expected), expected);
	assert.doesNotMatch(report.markdown, /example\.org|secret|Basic abc/);
	assert.match(buildCrashReport({ crash, log, draft, redact: false }).markdown, /note-secret/);
});

test("分组与报告可用离线组件渲染；仅显示手动保存入口，AI 默认读取遮盖版", async () => {
	const { createElement: h, Fragment, useState, useMemo, useEffect } = await import("react");
	const { renderToStaticMarkup } = await import("react-dom/server");
	const body = client.slice(client.indexOf("function CrashIssue("), client.indexOf("// BEGIN LOG VIEW", client.indexOf(END)));
	const wrapper = "export function load(h, Fragment, useState, useMemo, useEffect, LogAiButton, localStorage) {\n" + body + "\nreturn CrashIssue; }";
	const { load } = await import("data:text/javascript;base64," + Buffer.from(wrapper).toString("base64"));
	const storage = { getItem() { return JSON.stringify({ steps: "test", notes: "secret=sample" }); } };
	let ai;
	const Issue = load(h, Fragment, useState, useMemo, useEffect, props => { ai = props; return null; }, storage);
	const crash = { id: "1", kind: "FATAL", ts: TS, pid: 2201, noteKey: "fake" };
	const tree = h(Issue, { group: groupCrashes([crash])[0], openId: "1", detail: { log: fatalLog } });
	const html = renderToStaticMarkup(tree);
	assert.ok(html.includes("保存到本机") && html.includes("下载 .md"));
	assert.equal(ai.source, "崩溃报告");
	assert.doesNotMatch(ai.getText(), /secret=sample/);
});
