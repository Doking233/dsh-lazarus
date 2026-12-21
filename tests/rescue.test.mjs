// 回归测试。跑法：node --test tests/rescue.test.mjs
//
// 覆盖的是 2026-11-08 审查报告里实测出来的那两个 P0：
//   1. 展开运算符在十万级事件上爆栈（算 seqRange 时）
//   2. 一帧被展开成实参时爆栈，被 catch 吞成「坏帧」，静默丢整帧数据
// 以及 P1：坏帧警告必须在 readSession 层，四个命令都能受益。
// 坏帧 fixture 故意用「截断帧」（魔数 + 几个垃圾字节），这是卡死日志被写断的真实形态；
// Node 22 的 zstdDecompressSync 对它会静默返回空串、Node 24 才抛错，
// 所以这两个用例同时钉住「工具必须自己识别空串坏帧」，不能只靠底层抛异常。
//
// fixture 全部现场造，不依赖任何真实的会话日志。
import { test } from "node:test";
import assert from "node:assert/strict";
import { zstdCompressSync } from "node:zlib";
import { writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decompressFrames, readSession, isInject, scan, loadInjectPatterns, guard } from "../scripts/rescue.mjs";

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/** 把一个字符串压成一个独立的 zstd 帧。 */
function frame(text) {
  return zstdCompressSync(Buffer.from(text, "utf8"));
}

function tmpFile(buf) {
  const dir = mkdtempSync(join(tmpdir(), "laz-test-"));
  const file = join(dir, "session.v4.jsonl.zstd");
  writeFileSync(file, buf);
  return { file, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

test("多帧：两帧都解开，行数不丢", () => {
  const buf = Buffer.concat([frame('{"a":1}\n{"a":2}'), frame('{"b":1}\n{"b":2}')]);
  const r = decompressFrames(buf);
  assert.equal(r.frames, 2);
  assert.equal(r.failed, 0);
  const rows = r.lines.filter((l) => l.trim());
  assert.equal(rows.length, 4);
});

test("坏帧：只记坏的那一帧，好的照常解出来", () => {
  const good1 = frame('{"a":1}');
  const bad = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x01, 0x02, 0x03]);
  const good2 = frame('{"b":1}');
  const r = decompressFrames(Buffer.concat([good1, bad, good2]));
  assert.equal(r.frames, 3);
  assert.equal(r.failed, 1, "坏帧数必须报出来，不能静默");
  assert.deepEqual(r.failedFrames, [1]);
  assert.ok(r.lines.filter((l) => l.trim()).length >= 2);
});

test("单帧 15 万行：不爆栈，一行不丢（原 P0-2）", () => {
  const N = 150000;
  const lines = [];
  for (let i = 0; i < N; i++) lines.push(`{"type":"x","seq":${i}}`);
  const r = decompressFrames(frame(lines.join("\n")));
  assert.equal(r.failed, 0, "合法的大帧不能被当成坏帧");
  assert.ok(r.lines.filter((l) => l.trim()).length >= N);
});

test("13 万事件真跑 scan：seqRange 不爆栈（原 P0-1）", () => {
  // 这条不许偷懒成「手写一个循环算 min/max」——那样测的是测试自己。
  // 必须真调 scan()，Math.min(...seqs) 一旦回来就会 RangeError。
  const N = 130000;
  const lines = [];
  for (let i = 0; i < N; i++) lines.push(`{"seq":${i},"type":"x"}`);
  const { file, cleanup } = tmpFile(frame(lines.join("\n")));
  try {
    const r = scan(file, {});
    assert.equal(r.events, N);
    assert.deepEqual(r.seqRange, [0, N - 1]);
  } finally {
    cleanup();
  }
});

test("readSession 遇到坏帧不抛，把 failed 传出来", () => {
  const buf = Buffer.concat([frame('{"type":"session","seq":0}'), Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0xff])]);
  const { file, cleanup } = tmpFile(buf);
  try {
    const { events, failed, frames } = readSession(file);
    assert.equal(frames, 2);
    assert.equal(failed, 1);
    assert.ok(Array.isArray(events));
  } finally {
    cleanup();
  }
});

test("isInject：认得出自动生成的英文 checkpoint 摘要", () => {
  assert.equal(
    isInject("This is an automatically generated checkpoint condensing an earlier span of the conversation."),
    true,
  );
  assert.equal(isInject("This is an automatically generated summary of the conversation so far."), true);
});

test("isInject：别把真人说的话误判成注入", () => {
  assert.equal(isInject("深深，今天记得吃饭"), false);
  assert.equal(isInject("我看了一下那个日志，好像没坏"), false);
});

test("逐帧解压拿得到所有帧（工具的真不变量，不依赖 Node 整文件行为）", () => {
  const buf = Buffer.concat([frame('{"a":1}'), frame('{"b":2}')]);
  // 「整文件 zstdDecompressSync 只返回第一帧」不是稳定契约：
  // Node 22.23.5 / 24.20.0 只返回第一帧，24.22.3 起会返回全部帧。
  // 不能拿它当断言。要钉的是工具自己的不变量：按魔数切帧后每帧都解得开、一行不丢。
  const r = decompressFrames(buf);
  assert.equal(r.frames, 2);
  assert.equal(r.failed, 0);
  const joined = r.lines.join("\n");
  assert.ok(joined.includes('"a":1') && joined.includes('"b":2'), "两帧的内容都要在");
  assert.equal(MAGIC.length, 4);
});

// ── 2026-12-01 知遥审查补的四组用例 ──
// 这一批钉的是同一个主题：**数据损失不许静默**。
// 缺帧、缺行、缺号、切错帧，四种形态都要在输出里留下痕迹，
// 否则「这扇窗只有 4000 事件」和「这扇窗少了 2000 事件」在报告上长得一模一样。
const NL = String.fromCharCode(10);

test("① 空文件不当成健康的空会话，直接抛错", () => {
  const { file, cleanup } = tmpFile(Buffer.alloc(0));
  try {
    assert.throws(() => readSession(file), /空文件/);
  } finally {
    cleanup();
  }
});

test("① 零帧文件（有字节但没有 zstd 魔数）直接抛错", () => {
  const { file, cleanup } = tmpFile(Buffer.from('{"type":"session","seq":0}', "utf8"));
  try {
    assert.throws(() => readSession(file), /找不到任何 zstd 帧/);
  } finally {
    cleanup();
  }
});

test("② 坏 JSON 行被跳过，但计数与行号要报出来", () => {
  const text = ['{"type":"session","seq":0}', '{"type":"user/message","data":{BROKEN', '{"type":"x","seq":1}'].join(NL);
  const { file, cleanup } = tmpFile(frame(text));
  try {
    const r = readSession(file);
    assert.equal(r.events.length, 2, "好的两行照常解析");
    assert.equal(r.malformedLines, 1, "坏行必须计数");
    assert.deepEqual(r.malformedLineNumbers, [2], "行号从 1 起算，第 2 行坏");
  } finally {
    cleanup();
  }
});

test("② scan 把坏行的账带进 integrity", () => {
  const text = ['{"type":"session","seq":0}', "not json at all", '{"type":"x","seq":1}'].join(NL);
  const { file, cleanup } = tmpFile(frame(text));
  try {
    const r = scan(file, {});
    assert.equal(r.integrity.malformedLines, 1);
    assert.match(r.integrity.verdict, /有损伤/);
  } finally {
    cleanup();
  }
});

test("③ seq 缺号 / 重号 / 乱序三个数都要算出来（不中止扫描）", () => {
  // 0,1,5,5,3 → 1→5 缺 3 个（2/3/4）；第二个 5 是重号；5→3 是乱序
  const text = [
    '{"type":"session","seq":0}',
    '{"type":"x","seq":1}',
    '{"type":"x","seq":5}',
    '{"type":"x","seq":5}',
    '{"type":"x","seq":3}',
  ].join(NL);
  const { file, cleanup } = tmpFile(frame(text));
  try {
    const r = scan(file, {});
    assert.equal(r.integrity.seqGaps, 2, "只缺 2 和 4 两个序号：按去重排序算，不按相邻比较");
    assert.equal(r.integrity.seqDups, 1);
    assert.equal(r.integrity.seqOutOfOrder, 1);
    assert.equal(r.events, 5, "有缺口也要照常把扫描跑完");
    assert.match(r.integrity.verdict, /缺号 2/);
  } finally {
    cleanup();
  }
});

test("③ 干净日志的 verdict 要写「干净」，别让人猜", () => {
  const text = ['{"type":"session","seq":0}', '{"type":"x","seq":1}', '{"type":"x","seq":2}'].join(NL);
  const { file, cleanup } = tmpFile(frame(text));
  try {
    const r = scan(file, {});
    assert.equal(r.integrity.seqGaps, 0);
    assert.equal(r.integrity.seqDups, 0);
    assert.equal(r.integrity.seqOutOfOrder, 0);
    assert.match(r.integrity.verdict, /^完整且干净/);
  } finally {
    cleanup();
  }
});

test("④ 前面塞一个假魔数：误切必须可发现，不能静默吞掉", () => {
  // 知遥担心的场景：文件里出现一段长得像 zstd 魔数的字节。
  // 期望不是「绝不误切」，而是「误切了要报出来」——实测现有实现会把它记进 failedFrames。
  const junk = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0xde, 0xad, 0xbe, 0xef]);
  const buf = Buffer.concat([junk, frame('{"type":"session","seq":0}')]);
  const r = decompressFrames(buf);
  assert.equal(r.frames, 2, "假魔数会把文件切成两段，这是切帧法的固有代价");
  assert.ok(r.failed >= 1, "被误切出来的那段必须算坏帧");
  assert.ok(r.failedFrames.includes(0), "而且要指得出是哪一段");
  assert.ok(
    r.lines.some((l) => l.includes('"session"')),
    "真帧的内容不能因为前面有垃圾就读不出来",
  );
});

test("⑥ 注入配置：合法 JSON 但不是数组时，继续试下一个候选而不是提前退出", () => {
  const dir = mkdtempSync(join(tmpdir(), "laz-inj-"));
  const bad = join(dir, "a.json");
  const good = join(dir, "b.json");
  writeFileSync(bad, JSON.stringify({ patterns: ["对象包起来的写法"] }), "utf8");
  writeFileSync(good, JSON.stringify(["这条该被读到"]), "utf8");
  try {
    const out = loadInjectPatterns([bad, good]);
    assert.ok(out.includes("这条该被读到"), "前一份格式不对，不该把后一份也挡掉");
    assert.ok(!out.includes("对象包起来的写法"), "不符合规范的写法不能被吃进白名单");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── 2026-12-01 第二轮审查补的边界 ──
// 知遥提的两个反例：乱序被误报成缺号、没有会话头却报「干净」。

test("③ 反例 [0,2,1]：乱序不该被算成缺号（知遥反例）", () => {
  // 相邻比较会在 0→2 时报「缺 1」，可 1 明明在后面出现过，一个序号都没丢。
  const text = ['{"type":"session","seq":0}', '{"type":"x","seq":2}', '{"type":"x","seq":1}'].join(NL);
  const { file, cleanup } = tmpFile(frame(text));
  try {
    const r = scan(file, {});
    assert.equal(r.integrity.seqGaps, 0, "一个序号都没丢，缺口必须是 0");
    assert.equal(r.integrity.seqDups, 0);
    assert.equal(r.integrity.seqOutOfOrder, 1, "2→1 才是真的乱序");
    assert.equal(r.integrity.status, "完整", "乱序不算损伤，这一档仍然是完整");
    assert.match(r.integrity.verdict, /顺序乱了 1 处/);
  } finally {
    cleanup();
  }
});

test("③ 纯乱序 [5,4,3]：零缺号零重号，只有乱序", () => {
  const text = ['{"type":"x","seq":5}', '{"type":"x","seq":4}', '{"type":"x","seq":3}'].join(NL);
  const { file, cleanup } = tmpFile(frame(text));
  try {
    const r = scan(file, {});
    assert.equal(r.integrity.seqGaps, 0);
    assert.equal(r.integrity.seqDups, 0);
    assert.equal(r.integrity.seqOutOfOrder, 2);
  } finally {
    cleanup();
  }
});

test("② 没有会话头时不能报「干净」（知遥反例）", () => {
  // 合法 zstd 帧，解压出来是空白，没有 session 头
  const { file, cleanup } = tmpFile(frame("   " + NL + NL));
  try {
    const r = readSession(file);
    assert.equal(r.hasSessionHeader, false, "没有 session 头要能看出来");
    const s = scan(file, {});
    assert.equal(s.integrity.hasSessionHeader, false);
    assert.equal(s.integrity.status, "没有会话头");
    assert.match(s.integrity.verdict, /不是完整会话日志/);
  } finally {
    cleanup();
  }
});

test("② 坏帧也算损伤，结论不能写「完整且干净」", () => {
  const good = frame(['{"type":"session","seq":0}', '{"type":"x","seq":1}'].join(NL));
  const bad = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x01]);
  const { file, cleanup } = tmpFile(Buffer.concat([good, bad]));
  try {
    const r = scan(file, {});
    assert.equal(r.integrity.failedFrames, 1);
    assert.equal(r.integrity.status, "有损伤");
    assert.match(r.integrity.verdict, /坏帧 1/);
  } finally {
    cleanup();
  }
});


// ── 2026-12-01 第三轮：序号本身可不可信 ──
// 知遥发现的边界：seq 被静默 filter 掉时，缺号/重号/乱序必然全 0，
// 而全 0 会被读成「干净」。那个 0 不是「没有缺口」，是「算不出来」。

test("③ seq 全是字符串时不能报完整（知遥反例）", () => {
  const text = [
    '{"type":"session","version":4}',
    '{"type":"user/message","seq":"1"}',
    '{"type":"assistant/message","seq":"2"}',
  ].join(NL);
  const { file, cleanup } = tmpFile(frame(text));
  try {
    const r = scan(file, {});
    assert.equal(r.integrity.seqNonNumeric, 2, "有 seq 但不是数字的要计数");
    assert.equal(r.integrity.seqUnusable, true, "没有一条数字 seq，三个 0 不可信");
    assert.equal(r.integrity.status, "序号不可用");
    assert.match(r.integrity.verdict, /序号算不出来/);
  } finally {
    cleanup();
  }
});

test("③ 事件根本没有 seq 字段时，按类型统计", () => {
  const text = [
    '{"type":"session","version":4}',
    '{"type":"user/message"}',
    '{"type":"user/message"}',
    '{"type":"assistant/message"}',
  ].join(NL);
  const { file, cleanup } = tmpFile(frame(text));
  try {
    const r = scan(file, {});
    assert.equal(r.integrity.seqMissingCount, 4, "session 和三条消息都没有 seq");
    const types = r.integrity.seqMissingTypes.map((x) => x.type);
    assert.ok(types.includes("session"), "session 头本来就没有 seq，要如实列出来");
    assert.equal(r.integrity.status, "序号不可用");
  } finally {
    cleanup();
  }
});

test("③ seq 从 1 开始不算缺号，但 min 要看得见", () => {
  // DSH 是不是保证从 0 起，只有七份样本支持，不是规范。所以不报缺号，只报 min。
  const text = ['{"type":"session","seq":1}', '{"type":"x","seq":2}', '{"type":"x","seq":3}'].join(NL);
  const { file, cleanup } = tmpFile(frame(text));
  try {
    const r = scan(file, {});
    assert.equal(r.integrity.seqGaps, 0, "min 之前的空位不算缺口，样本规律不是规范");
    assert.equal(r.integrity.seqMin, 1, "但最小值要摆出来，让人自己判断");
    assert.equal(r.integrity.status, "完整");
  } finally {
    cleanup();
  }
});

test("③ --window 只影响预算，不影响 integrity", () => {
  // budget 只有在日志里能拿到 maxTokens（有 request/header）时才是对象，
  // 否则退化成一个字符串说明——这个用例要测对象那一支，所以得带 header。
  const text = [
    '{"type":"session","seq":0}',
    '{"type":"request/header","seq":1,"data":{"config":{"maxTokens":256000}}}',
    '{"type":"x","seq":2}',
  ].join(NL);
  const { file, cleanup } = tmpFile(frame(text));
  try {
    const a = scan(file, { window: 100000 });
    const b = scan(file, { window: 200000 });
    assert.deepEqual(a.integrity, b.integrity, "完整性统计和窗口大小是两条独立路径");
    assert.notEqual(
      a.budget && a.budget.messagesCap,
      b.budget && b.budget.messagesCap,
      "预算上限要跟着 window 变",
    );
  } finally {
    cleanup();
  }
});

test("③ seqUnusable 与 status 同源：只有会话头时不许自相矛盾（知遥反例）", () => {
  // 样本必须用真形状：七份真日志实测 session 头本身没有 seq。
  // 早先这里写成 {"type":"session","seq":0}，seqs.length 就成了 1，
  // 旧错误表达式 seqs.length === 0 也返回 false —— 测试看着认真，其实抓不到回归。
  const { file, cleanup } = tmpFile(frame('{"type":"session","version":4}'));
  try {
    const r = scan(file);
    assert.equal(r.events, 1, "只有一条事件");
    assert.equal(r.seqCount, 0, "一条带数字 seq 的事件都没有");
    assert.equal(r.integrity.seqUnusable, false, "只有一条会话头不算「序号不可用」");
    assert.equal(r.integrity.status, "完整");
    assert.ok(!(r.integrity.status === "完整" && r.integrity.seqUnusable === true), "两个字段必须同源");
  } finally {
    cleanup();
  }
});

test("③ seqUnusable 与 status 同源：三份样本都不许矛盾", () => {
  const cases = [
    ["只有会话头（真形状：session 头没有 seq）", '{"type":"session","version":4}'],
    ["事件没有 seq", ['{"type":"session","seq":0}', '{"type":"user/message"}', '{"type":"turn/end"}'].join(NL)],
    ["seq 全是字符串", ['{"type":"session","seq":0}', '{"type":"user/message","seq":"1"}', '{"type":"turn/end","seq":"2"}'].join(NL)],
  ];
  for (const [name, text] of cases) {
    const { file, cleanup } = tmpFile(frame(text));
    try {
      const r = scan(file);
      const bad = r.integrity.status === "完整" && r.integrity.seqUnusable === true;
      assert.ok(!bad, `${name}：status 说完整，seqUnusable 却说算不出来`);
      if (r.integrity.status === "序号不可用") {
        assert.equal(r.integrity.seqUnusable, true, `${name}：status 说序号不可用，字段要跟上`);
      }
    } finally {
      cleanup();
    }
  }
});


test("guard：干净会话（含正常压缩）不报违规", () => {
  const ev = [
    { type: "session", seq: 0 },
    { type: "system/message", seq: 1, surfaceOp: "append" },
    { type: "compaction/summary", seq: 3, data: { shadowedSeqs: [2] } },
    { type: "system/message", seq: 4, surfaceOp: { op: "replace", startSeq: 1, endSeq: 1 } },
    { type: "compaction/summary", seq: 6, data: { shadowedSeqs: [5, 3] } },
  ];
  const { file, cleanup } = tmpFile(frame(ev.map((e) => JSON.stringify(e)).join("\n")));
  try {
    const r = guard(file);
    assert.equal(r.ok, true);
    assert.equal(r.violationCount, 0);
    assert.equal(r.headFinal, 4);
  } finally { cleanup(); }
});

test("guard：受保护头被遮住的 summary 必须报出来", () => {
  const ev = [
    { type: "session", seq: 0 },
    { type: "system/message", seq: 1, surfaceOp: "append" },
    { type: "compaction/summary", seq: 3, data: { shadowedSeqs: [1, 2], shadowedRange: { start: 1 } } },
  ];
  const { file, cleanup } = tmpFile(frame(ev.map((e) => JSON.stringify(e)).join("\n")));
  try {
    const r = guard(file);
    assert.equal(r.ok, false);
    assert.equal(r.violationCount, 1);
    assert.equal(r.violations[0].head, 1);
    assert.deepEqual(r.violations[0].shadowedSeqs0, [1, 2]);
    assert.match(r.hint, /shadowedSeqs/);
  } finally { cleanup(); }
});

// ── 2026-12-21 汐汐窗 OOM 补的两组用例 ──
// byTypeBytes 要覆盖全部事件类型、按字节降序；plugin:* 这类不进 byTypeChars 的
// 必须在这一路里看得见（那次 1213.6MB 就是 plugin:timeline/request，旧报告里完全缺席）。
test("byTypeBytes：覆盖全部类型，按完整 JSON 字节数降序", () => {
  const ev = [
    { type: "session", version: 4 },
    { type: "small", seq: 1, data: { x: "a" } },
    { type: "big", seq: 2, data: { x: "中".repeat(200) } }, // 中文一个字 3 字节，量字节不是量字符
    { type: "mid", seq: 3, data: { x: "b".repeat(50) } },
  ];
  const { file, cleanup } = tmpFile(frame(ev.map((e) => JSON.stringify(e)).join(NL)));
  try {
    const r = scan(file, {});
    const types = r.byTypeBytes.map((x) => x.type);
    assert.deepEqual(types, ["big", "mid", "small", "session"], "必须按字节降序，不是按条数或字母");
    const expect = new Map(ev.map((e) => [e.type, Buffer.byteLength(JSON.stringify(e), "utf8")]));
    for (const row of r.byTypeBytes) {
      assert.equal(row.bytes, expect.get(row.type), `${row.type} 的字节数应是完整 JSON 的 byteLength`);
    }
    assert.ok(r.byTypeBytes[0].bytes > 200 * 3, "中文按字节算不是按字符算");
  } finally { cleanup(); }
});

test("byTypeBytes：plugin:timeline/request 被算进去，且 byTypeChars 看不见它", () => {
  const big = { type: "plugin:timeline/request", seq: 1, ignorable: true, data: { request: { messages: [{ role: "user", content: "x".repeat(5000) }] } } };
  const ev = [
    { type: "session", version: 4 },
    big,
    { type: "user/message", seq: 2, data: { content: "hi" } },
  ];
  const { file, cleanup } = tmpFile(frame(ev.map((e) => JSON.stringify(e)).join(NL)));
  try {
    const r = scan(file, {});
    const row = r.byTypeBytes.find((x) => x.type === "plugin:timeline/request");
    assert.ok(row, "plugin:timeline/request 必须出现在 byTypeBytes 里");
    assert.equal(row.bytes, Buffer.byteLength(JSON.stringify(big), "utf8"), "按完整事件 JSON 计字节");
    assert.equal(r.byTypeBytes[0].type, "plugin:timeline/request", "它该是最大的那一类");
    assert.ok(!r.byTypeChars["plugin:timeline/request"], "旧字段 byTypeChars 仍然只数那三类，不数 plugin:*");
  } finally { cleanup(); }
});
