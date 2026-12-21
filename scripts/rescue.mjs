#!/usr/bin/env node
// rescue.mjs —— 卡死会话的体检与导出。配套技能 lazarus（拉撒路）。
//
// 用法：
//   node rescue.mjs scan   <sid|日志路径> [--window N]  体积账本 + 注入占比 + 预算 + 最后的错误
//   node rescue.mjs talk   <sid|路径> [out]  按 turn 导出 user/ai 对话文本
//   node rescue.mjs index  <sid|路径> [out]  导出用户消息索引（带本地时间，先看这个再写年表）
//   node rescue.mjs verify <年表.md> <sid|路径>  核对年表里「」框的原话是否真出自他口中
//   node rescue.mjs health [--window N]      所有会话离窗口还有多远（提前发现快死的那扇）
//   node rescue.mjs guard  <sid|日志路径>     扫「受保护头被遮住」的压缩摘要（压完、重启前跑）
//
// sid 可以是会话 id 的前缀（如 b516a1f7），也可以直接给 .jsonl.zstd 的绝对路径。
// 只读，不写任何日志。
//
// 零依赖：只用 node 标准库（node >= 22.15.0 / 23.8.0 才有 zstdDecompressSync）。
// 会话日志默认在 ~/.dsh/sessions，可用环境变量 DSH_SESSIONS 覆盖。
import { readFileSync, readdirSync, statSync, existsSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { homedir } from "node:os";
import { createRequire } from "node:module";
import * as zlib from "node:zlib";

// 旧 Node（< 22.15.0）没有 zstdDecompressSync。命名空间导入 + 显式判一次，
// 装错版本的人看到一句人话，而不是一屏「模块没有导出 xxx」的天书。
const { zstdDecompressSync } = zlib;
if (typeof zstdDecompressSync !== "function") {
  console.error(
    `失败：这个 Node 是 ${process.versions.node}，没有内置 zstd 解压。lazarus 需要 Node >= 22.15.0（或 >= 23.8.0）。`,
  );
  process.exit(1);
}

const SESSIONS = process.env.DSH_SESSIONS || join(homedir(), ".dsh", "sessions");

/** 会话日志文件名：不锁定版本号，v3/v4/v5 一律照收。 */
const SESSION_RE = /^session\..+\.jsonl\.zstd$/;

/** zstd 帧魔数。日志是**多帧**的，整文件解压只会拿到第一帧。 */
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/** 多帧 zstd → 行数组。 */
function decompressFrames(buf) {
  const frames = [];
  let i = buf.indexOf(MAGIC, 0);
  while (i >= 0) {
    const n = buf.indexOf(MAGIC, i + 4);
    frames.push(buf.subarray(i, n === -1 ? buf.length : n));
    i = n;
  }
  const lines = [];
  const failedFrames = [];
  frames.forEach((f, idx) => {
    try {
      // 展开运算符会把整帧摊成实参，十万行以上直接爆栈；外层 catch 会把它当成坏帧
      const text = zstdDecompressSync(f).toString("utf8");
      // Node 22 的 zstdDecompressSync 对截断帧静默返回空缓冲（Node 24 抛 Z_BUF_ERROR）。
      // 会话日志每帧至少含一行 JSON，解出空串说明这帧断在写一半——不能当成「空帧」吞掉：
      // 卡死窗口的日志恰好可能截断，静默当成零事件正是这类工具最危险的丢数据方式。
      if (text.length === 0) { failedFrames.push(idx); return; }
      for (const line of text.split("\n")) lines.push(line);
    } catch {
      // 记帧号：只报"坏了几帧"定位不了。帧是按魔数顺序切的，序号能回指到那一段事件
      failedFrames.push(idx);
    }
  });
  return { lines, frames: frames.length, failed: failedFrames.length, failedFrames };
}

/** 读一个会话日志，返回事件数组（原样，不做 schema 改写）。 */
function readSession(file) {
  const raw = readFileSync(file);
  const { lines, frames, failed, failedFrames } = decompressFrames(raw);
  // ① 空文件 / 零帧不是「一个健康的空会话」，是一份读不出来的日志。
  // 以前这里安静地返回 {events: [], frames: 0, failed: 0}，调用方拿到一份零事件零错误
  // 的报告——文件损坏伪装成「会话是空的」，正是救援工具最危险的失败方式。
  // 合法会话日志至少有一行 session 头，所以零帧必然意味着：读错文件，或者文件坏了。
  if (raw.length === 0) {
    throw new Error(`${file} 是空文件（0 字节），不是合法会话日志：至少应有一行 session 头`);
  }
  if (frames === 0) {
    throw new Error(`${file} 里找不到任何 zstd 帧（${raw.length} 字节），不是合法会话日志`);
  }
  if (failed > 0) {
    // 一处警告，四个命令受益：坏帧不为 0 时，下面的账就是少的
    process.stderr.write(
      `警告：${file} 有 ${failed}/${frames} 帧解不开（帧号 ${failedFrames.slice(0, 5).join(", ")}），下面的账是少的\n`
    );
  }
  const events = [];
  const malformedLines = [];
  lines.forEach((line, idx) => {
    if (!line.trim()) return;
    try {
      events.push(JSON.parse(line));
    } catch {
      // 半行或坏行：跳过，不因一行坏掉整份日志。但必须计数上报——
      // 容错不等于损失可以不可见，否则「事件少了几条」这件事永远没人会发现。
      malformedLines.push(idx);
    }
  });
  if (malformedLines.length > 0) {
    process.stderr.write(
      `警告：${file} 有 ${malformedLines.length} 行 JSON 解析失败（第 ${malformedLines
        .slice(0, 5)
        .map((i) => i + 1)
        .join(", ")} 行，从 1 起算），这些行里的事件没被读进来\n`,
    );
  }
  const head = events.find((e) => e.type === "session");
  return {
    file,
    events,
    frames,
    failed,
    failedFrames,
    declaredVersion: head?.version ?? null,
    meta: head ?? null,
    // 没有 session 头就不是一份完整会话日志。readSession 不因此抛错（残卷里的事件仍有分析价值），
    // 但调用方必须知道这份数据是残的，否则「能读出 4000 条事件」会被当成「这扇窗只有 4000 条」。
    hasSessionHeader: Boolean(head),
    malformedLines: malformedLines.length,
    // 1 起算的行号：给人看的数直接用「第几行」，省得每次都要问是从 0 还是从 1
    malformedLineNumbers: malformedLines.slice(0, 20).map((i) => i + 1),
  };
}

function readEvents(file) {
  return readSession(file).events;
}

/** 列出所有会话日志文件。 */
function listSessionFiles(root = SESSIONS) {
  const out = [];
  if (!existsSync(root)) return out;
  for (const ws of readdirSync(root)) {
    const wp = join(root, ws);
    let wsStat;
    try {
      wsStat = statSync(wp);
    } catch {
      continue;
    }
    if (!wsStat.isDirectory()) continue;
    for (const sid of readdirSync(wp)) {
      const sd = join(wp, sid);
      let sdStat;
      try {
        sdStat = statSync(sd);
      } catch {
        continue;
      }
      if (!sdStat.isDirectory()) continue;
      for (const name of readdirSync(sd)) {
        if (!SESSION_RE.test(name)) continue;
        const file = join(sd, name);
        let st;
        try {
          st = statSync(file);
        } catch {
          continue;
        }
        if (!st.isFile()) continue;
        out.push({ session: sid, ws, file, name, bytes: st.size, mtime: st.mtimeMs });
      }
    }
  }
  return out;
}

const INJECT_DEFAULT = [
  "可能相关的记忆，仅供参考",
  "Current runtime context",
  "Time sampled while preparing turn",
  "[meow-memory-reflect]",
  "[meow-memory-dream]",
  "<system-reminder>",
  "The approval policy changed",
  "[dsh-cross-session-approval]",
  "=====",
];

/**
 * 注入模式 = 内置表 + 外部 JSON（字符串数组）合并。
 * 找法：$LAZARUS_INJECT_PATTERNS 指向的文件 → 脚本同目录 inject-patterns.json。
 * 装了新的记忆/上下文插件带来新注入格式时，往 JSON 里加一条就行，不用改脚本。
 * 加完跑 scan，看 userMessages.realPreview 里还有没有漏网的。
 */
function loadInjectPatterns(extra = []) {
  const out = [...INJECT_DEFAULT];
  const candidates = [];
  if (process.env.LAZARUS_INJECT_PATTERNS) candidates.push(process.env.LAZARUS_INJECT_PATTERNS);
  candidates.push(...extra);
  try {
    candidates.push(
      createRequire(import.meta.url).resolve("./inject-patterns.json", {
        paths: [dirname(fileURLToPath(import.meta.url))],
      }),
    );
  } catch {
    /* 同目录没有 inject-patterns.json 就算了 */
  }
  for (const p of candidates) {
    let parsed;
    try {
      parsed = JSON.parse(readFileSync(p, "utf8"));
    } catch {
      // 读不动 / 不是 JSON：换下一个候选
      continue;
    }
    if (Array.isArray(parsed)) {
      for (const s of parsed) if (typeof s === "string" && s && !out.includes(s)) out.push(s);
      break; // 第一个能读的**合法数组**生效
    }
    // 合法 JSON 但不是字符串数组（比如有人包成 {"patterns":[...]}）：
    // 以前 break 写在 Array.isArray 外面，这一份被跳过之后就再也不试下一个候选了。
    // 那是静默失效——文件明明读到了、内容却不生效，还没有一句话。
    process.stderr.write(
      `警告：${p} 是合法 JSON 但不是字符串数组（顶层是 ${parsed === null ? "null" : Array.isArray(parsed) ? "array" : typeof parsed}），已跳过，继续找下一个候选\n`,
    );
  }
  return out;
}
const INJECT = loadInjectPatterns();

// 自动生成的检查点摘要。2026-11-03 实测老窗里有 19 条、最长 82756 字，
// 因为不在这张表里，被当成"他说的"记进了用户消息索引。
const INJECT_RE = [
  /^This is an automatically generated checkpoint condensing/i,
  /^This is an automatically generated summary of/i,
];

/** 一条 user/message 是注入还是他真说的。
 *  短串（"=====" 只有 5 个字符）只认开头：子串匹配会让任何含 5 个等号的内容被当成注入。 */
function isInject(t) {
  if (!t) return false;
  for (const p of INJECT) {
    if (t.startsWith(p)) return true;
    // 长串才允许子串匹配；短串（"=====" 只有 5 字符）只认开头。
    // 旧写法是 includes(p.slice(0, 12))，拿前 12 字去撞：真人消息里只要出现
    // 「The approval」「Current runt」这类前缀就被误判成注入，real 数会悄悄变少。
    if (p.length >= 12 && t.includes(p)) return true;
  }
  return INJECT_RE.some((re) => re.test(t));
}

function resolveTarget(arg) {
  if (!arg) throw new Error("缺参数：sid 前缀或日志路径");
  if (/\.jsonl\.zstd/.test(arg)) {
    if (!existsSync(arg)) throw new Error(`文件不存在：${arg}`);
    return arg;
  }
  const all = listSessionFiles().filter((s) => s.session.includes(arg));
  if (!all.length) throw new Error(`没找到会话：${arg}（日志根目录 ${SESSIONS}）`);
  // 救错窗口代价很高：前缀命中多个时不再静默挑 mtime 最新的，列出来让人自己选。
  const exact = all.filter((s) => s.session === arg);
  if (exact.length === 1) return exact[0].file;
  if (all.length > 1) {
    all.sort((a, b) => b.mtime - a.mtime);
    const lines = all.slice(0, 10).map((s) => `  ${s.session}  ${new Date(s.mtime).toISOString()}`);
    throw new Error(
      [
        `前缀「${arg}」命中了 ${all.length} 个会话，不替你猜：`,
        ...lines,
        all.length > 10 ? `  ……还有 ${all.length - 10} 个` : "",
        "换更长的前缀，或直接给 .jsonl.zstd 的绝对路径。",
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }
  return all[0].file;
}

/** 把 content / message 统一摊成纯文本。 */
function textOf(v) {
  if (v == null) return "";
  if (typeof v === "string") return v;
  if (Array.isArray(v)) return v.map(textOf).join("");
  if (typeof v === "object") {
    if (typeof v.text === "string") return v.text;
    if (typeof v.content === "string") return v.content;
    if (Array.isArray(v.content)) return v.content.map(textOf).join("");
    if (typeof v.arguments === "string") return v.arguments;
  }
  return "";
}


function scan(file, opts = {}) {
  const { events, frames, failed, failedFrames, declaredVersion, hasSessionHeader, malformedLines, malformedLineNumbers } =
    readSession(file);
  // 坏帧警告只在 readSession 层打一次（四个命令都受益），这里不再重复打一遍
  // seq 审计：以前是 `events.map(e => e.seq).filter(Number.isFinite)`，
  // 非数字或缺失的 seq 被静默丢掉 —— 整份日志 seq 全是字符串时 seqs 为空，
  // 缺号/重号/乱序都是 0，报告写「完整且干净」。丢掉的正好是「我这里有问题」的证据。
  // 现在分开记：有数字 seq 的、有 seq 但不是数字的、根本没有 seq 这个字段的。
  const seqs = [];
  let seqNonNumeric = 0;
  const seqMissingTypes = new Map();
  for (const e of events) {
    const has = e && Object.prototype.hasOwnProperty.call(e, "seq");
    if (!has) {
      const t = String((e && e.type) || "(无 type)");
      seqMissingTypes.set(t, (seqMissingTypes.get(t) || 0) + 1);
      continue;
    }
    if (Number.isFinite(e.seq)) {
      seqs.push(e.seq);
    } else {
      seqNonNumeric++;
    }
  }
  const turns = new Set();
  const chars = {};
  const userMsgs = [];
  let reasoningChars = 0;
  let textChars = 0;
  let toolCallChars = 0;

  for (const e of events) {
    if (e.data?.turn != null) turns.add(e.data.turn);
    const t = e.type;
    if (t === "user/message") {
      const s = textOf(e.data?.content) || textOf(e.data?.message);
      chars[t] = (chars[t] ?? 0) + s.length;
      userMsgs.push(s);
    } else if (t === "tool/result") {
      const s = textOf(e.data?.content) || textOf(e.data?.message) || textOf(e.data?.result);
      chars[t] = (chars[t] ?? 0) + s.length;
    } else if (t === "assistant/message") {
      for (const b of e.data?.message?.content ?? []) {
        const n = textOf(b).length;
        if (b.type === "reasoning") reasoningChars += n;
        else if (b.type === "text") textChars += n;
        else if (b.type === "tool-call") toolCallChars += n;
      }
    }
  }

  // byTypeBytes：按事件类型统计完整 JSON 的字节数，覆盖所有类型（不只 byTypeChars 那三类）。
  // 2026-12-21 汐汐窗 OOM：414 条 plugin:timeline/request 占解压后 1213.6MB，
  // 而 byTypeChars 只数 user/message、tool/result、assistant/message 三类文本，
  // plugin:* 根本没进账——那 1.2GB 在旧 scan 报告里完全看不见。
  // 量体积按字节不按字符：JSON.stringify 后一个中文/emoji 可能是 3-4 字节。
  // 这一路单独一个循环，不碰上面 chars / assistantBlocks 的任何语义。
  const bytesByType = new Map();
  for (const e of events) {
    const t = String((e && e.type) || "(无 type)");
    const n = Buffer.byteLength(JSON.stringify(e), "utf8");
    bytesByType.set(t, (bytesByType.get(t) || 0) + n);
  }
  const byTypeBytes = [...bytesByType].sort((a, b) => b[1] - a[1]).map(([type, bytes]) => ({ type, bytes }));

  const real = userMsgs.filter((s) => s && !isInject(s));
  const injected = userMsgs.filter((s) => s && isInject(s));
  const dream = userMsgs.filter((s) => s.includes("[meow-memory-dream]"));

  const errors = events
    .filter((e) => e.type === "compaction/end" && e.data?.error)
    .slice(-5)
    .map((e) => ({ seq: e.seq, error: String(e.data.error).slice(0, 400) }));
  const lastHeaders = events.filter((e) => e.type === "request/header").slice(-1);
  const maxTokens = lastHeaders[0]?.data?.config?.maxTokens ?? null;

  let seqMin = Infinity;
  let seqMax = -Infinity;
  for (const q of seqs) {
    if (q < seqMin) seqMin = q;
    if (q > seqMax) seqMax = q;
  }
  const seqRange = seqs.length ? [seqMin, seqMax] : null;

  // ③ seq 完整性：日志是按 seq 单调写的，缺号/重号/乱序说明中间丢过事件或被拼过。
  // 只统计不中止——缺口本身不影响后面的账，但它必须出现在报告里，
  // 否则「这扇窗只有 4000 事件」和「这扇窗少了 2000 事件」在输出上长得一模一样。
  //
  // 缺号按「去重后排序」算，不能比相邻两个：seq [0,2,1] 里 0→2 看着像丢了 1，
  // 可 1 明明在后面出现过，一个序号都没丢。相邻比较会把乱序误报成缺号（2026-12-01 知遥反例）。
  let seqDups = 0;
  let seqOutOfOrder = 0;
  const seqSet = new Set();
  for (let i = 0; i < seqs.length; i++) {
    const q = seqs[i];
    if (seqSet.has(q)) seqDups++;
    else seqSet.add(q);
    if (i > 0 && q < seqs[i - 1]) seqOutOfOrder++;
  }
  const uniqSorted = [...seqSet].sort((a, b) => a - b);
  // 只看 min..max 之间的缺口，min 之前的不算：DSH 保证第一条带序号的事件是 0 这件事
  // 目前只有 7 份样本支持（全是 min=0），不是规范。所以单独给一个 minSeq 字段让人看得见，
  // 但**不**把 min>0 算成缺号 —— 那会把「样本规律」当成「格式规定」，误报比漏报更麻烦。
  const seqGaps = uniqSorted.length ? uniqSorted[uniqSorted.length - 1] - uniqSorted[0] + 1 - uniqSorted.length : 0;
  const gapSamples = [];
  for (let i = 1; i < uniqSorted.length && gapSamples.length < 5; i++) {
    if (uniqSorted[i] > uniqSorted[i - 1] + 1) gapSamples.push(`${uniqSorted[i - 1]}→${uniqSorted[i]}`);
  }

  const totalChars =
    Object.values(chars).reduce((a, b) => a + b, 0) + reasoningChars + textChars + toolCallChars;

  return {
    file,
    bytes: statSync(file).size,
    version: declaredVersion,
    frames,
    events: events.length,
    seqRange,
    seqCount: new Set(seqs).size,
    turns: turns.size,
    byTypeChars: chars,
    byTypeBytes,
    assistantBlocks: { reasoning: reasoningChars, text: textChars, toolCall: toolCallChars },
    totalChars,
    framesFailed: { count: failed, indexes: failedFrames.slice(0, 20), total: frames },
    // 解压成功但 JSON 坏掉的行：事件数会比帧里装的少，这个字段是唯一的凭证
    integrity: (() => {
      // 「完整性」和「顺序」是两件事，别混成一个结论：
      //   完整性看有没有**丢东西**——坏帧、坏行、缺号、重号，任一为真就是残的。
      //   乱序只是顺序错了，序号一个不少、事件一条不缺，数据是完整的。
      // 知遥反例 [0,2,1] 逼出这一层：按相邻比较会把乱序误报成缺号，结论就跟着错。
      // seqUnusable：一个数字 seq 都没有（全缺失或全是字符串）。这时三个计数都是 0，
      // 但那个 0 不是「没有缺口」，是「算不出来」。两种 0 不许长得一样。
      const seqUnusable = seqs.length === 0 && events.length > 1;
      const lost = failed > 0 || (malformedLines ?? 0) > 0 || seqGaps > 0 || seqDups > 0 || seqUnusable;
      return {
        hasSessionHeader,
        failedFrames: failed,
        malformedLines: malformedLines ?? 0,
        malformedLineNumbers: malformedLineNumbers ?? [],
        seqGaps,
        seqDups,
        seqOutOfOrder,
        seqGapSamples: gapSamples,
        // 审计：序号本身可不可信。三个都为 0/空 才算「序号这一层没有疑点」
        seqNonNumeric,
        seqMissingCount: [...seqMissingTypes.values()].reduce((a, b) => a + b, 0),
        seqMissingTypes: [...seqMissingTypes].sort((a, b) => b[1] - a[1]).slice(0, 8).map(([type, n]) => ({ type, n })),
        seqMin: uniqSorted.length ? uniqSorted[0] : null,
        seqMax: uniqSorted.length ? uniqSorted[uniqSorted.length - 1] : null,
        // 一个数字 seq 都没有：缺号/重号/乱序必然全 0，这个 0 没有意义
        // 必须和 status 用同一个判断（以前这里写 seqs.length === 0，而 status 用的是
        // seqs.length === 0 && events.length > 1 —— 只有 session 头时三个字段自相矛盾）
        seqUnusable,
        // 三档：没有会话头（连是不是会话都不确定）/ 有损伤（丢过东西）/ 完整（乱序不影响这一档）
        status: !hasSessionHeader ? "没有会话头" : seqUnusable ? "序号不可用" : lost ? "有损伤" : "完整",
        verdict: !hasSessionHeader
          ? `没有会话头：这份文件不是完整会话日志，能读出 ${events.length} 条事件，结论只在残卷范围内成立`
          : seqUnusable
            ? `序号算不出来：${events.length} 条事件里没有一条带数字 seq（缺 ${seqMissingTypes.size ? [...seqMissingTypes].map(([t, n]) => t + "×" + n).join("、") : "无"}，非数字 ${seqNonNumeric}），缺号/重号/乱序这三个 0 不可信`
            : lost
              ? `有损伤：坏帧 ${failed} / 坏行 ${malformedLines ?? 0} / 缺号 ${seqGaps} / 重号 ${seqDups}${
                  seqOutOfOrder ? ` / 乱序 ${seqOutOfOrder}` : ""
                }；下面的账是少的`
              : seqOutOfOrder > 0
                ? `完整（无坏帧、无坏行、无缺号、无重号），但顺序乱了 ${seqOutOfOrder} 处，序号一个没丢`
                : "完整且干净（无坏帧、无坏行、无缺号、无重号、无乱序）",
      };
    })(),
    userMessages: {
      all: userMsgs.length,
      real: real.length,
      realChars: real.reduce((a, b) => a + b.length, 0),
      injected: injected.length,
      injectedChars: injected.reduce((a, b) => a + b.length, 0),
      dreamTaskCount: dream.length,
      dreamTaskChars: dream.reduce((a, b) => a + b.length, 0),
      // 最长 5 条"真人"消息的开头：注入污染几乎总藏在最长的那些里，人眼扫这个最快
      realPreview: [...real]
        .sort((a, b) => b.length - a.length)
        .slice(0, 5)
        .map((s) => ({ len: s.length, head: s.slice(0, 80) })),
    },
    lastCompactionErrors: errors,
    completionReserved: maxTokens,
    budget:
      maxTokens == null
        ? "拿不到 maxTokens（这份日志里没有 request/header），按 256000 估"
        : {
            messagesCap: (opts.window || 1048576) - maxTokens,
            // 上游 400 看的是 messages + completion 对总窗口；billion-context 的 preflight
            // 另有一道 ~1000000 的本地闸，两条线都要过，取小的那个才是真的能用多少。
            localPreflightCap: Math.min(1000000, (opts.window || 1048576) - maxTokens),
            note: `上游 400 的判据是 messages + completion ≤ ${opts.window || 1048576}；本地 preflight 闸约 1000000`,
          },
  };
}

function collect(file) {
  const events = readEvents(file);
  const rows = [];
  let cur = null;
  let turn = null;
  for (const e of events) {
    if (e.type === "turn/start") turn = e.data?.turn ?? turn;
    if (e.type === "user/message") {
      const s = textOf(e.data?.content) || textOf(e.data?.message);
      if (!s || isInject(s)) continue;
      cur = { turn: e.data?.turn ?? turn, seq: e.seq, time: e.time, user: s, ai: [] };
      rows.push(cur);
    } else if (e.type === "assistant/message" && cur) {
      const s = (e.data?.message?.content ?? [])
        .filter((b) => b.type === "text")
        .map(textOf)
        .join("");
      if (s) cur.ai.push(s);
    }
  }
  return rows;
}

function talk(file, outPath) {
  const rows = collect(file);
  const md = rows
    .map(
      (r) =>
        `### turn ${r.turn} (seq ${r.seq})\n**他**：${r.user}\n\n**我**：${r.ai.join("\n") || "（无正文）"}\n`,
    )
    .join("\n");
  if (outPath) writeFileSync(outPath, md.endsWith("\n") ? md : md + "\n", "utf8");
  return outPath ? `已写 ${outPath}（${rows.length} 轮，${md.length} 字符）` : md;
}

/** 毫秒时间戳 → 本地 `MM-DD HH:MM`。写年表时「隔了多久」比「第几轮」有用得多。 */
function fmtTime(ms) {
  if (!Number.isFinite(ms)) return "  --  --:--";
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function index(file, outPath) {
  const rows = collect(file);
  const txt = rows
    .map(
      (r, i) =>
        `${String(i + 1).padStart(3, "0")} t${String(r.turn).padEnd(4)} ${fmtTime(r.time)} ${String(r.user.length).padStart(5)} ${r.user.slice(0, 80).replace(/\s+/g, " ")}`,
    )
    .join("\n");
  if (outPath) writeFileSync(outPath, txt.endsWith("\n") ? txt : txt + "\n", "utf8");
  return outPath ? `已写 ${outPath}（${rows.length} 条，${txt.length} 字符）` : txt;
}

/**
 * 年表自检：从年表里抽出被引号框住的原话，逐条回老日志核对「真有这句」。
 *
 * 为什么只核「有没有」而不用模型问新窗：新窗认不认得，最终还是要人看一眼；
 * 而「这句到底是不是他说的」是可以完全自动化的——核不上就说明年表里编了话。
 */
function verify(args) {
  const [timelinePath, target] = args;
  if (!timelinePath || !target) throw new Error("用法：node rescue.mjs verify <年表.md> <sid前缀|日志路径>");
  if (!existsSync(timelinePath)) throw new Error(`年表不存在：${timelinePath}`);
  const file = resolveTarget(target);
  const rows = collect(file);

  // 真人原话拼成一个大池子，按「连续子串」判断。逐条 contains 比 N×M 比对省得多。
  const pool = rows.map((r) => r.user).join("\u0000");
  // 比对前两边都归一化：剥掉 markdown 标记、把弯引号拉直、压空白。
  // 不这么做的话，「**原文**」这种把加粗写进引号内的引用会被判成编造——
  // 那是格式差异，不是虚构。归一化只抹格式，不动字。
  const norm = (s) =>
    String(s)
      .replace(/\*\*|__|`/g, "")
      .replace(/[\u201c\u201d\u201e\u201f]/g, '"')
      .replace(/[\u2018\u2019]/g, "'")
      // 空白整个删掉而不是压成一个空格：他的原话常带换行，年表里写成一句，
      // 压成空格反而对不上（2026-11-03 实测 6 条引文全卡在这一处）。
      .replace(/[\s\u3000]+/g, "");
  const poolNorm = norm(pool);

  const md = readFileSync(timelinePath, "utf8");
  const quotes = [];
  const seen = new Set();
  for (const m of md.matchAll(/「([^」]+)」/g)) {
    const q = norm(m[1]);
    if (q.length < 6) continue; // 太短的（人名、单字）不具判别力
    if (seen.has(q)) continue;
    seen.add(q);
    quotes.push(q);
  }

  // 年表里的引用常常是「原文前半句 + …」的截断版，整串比对会把这类
  // 判成编造。所以按省略号切段：全段命中算 strict，任一段命中算 partial，
  // 一段都不中才是真的核不上（那才是要人看的地方）。
  const SPLIT = /(?:…+|\.{3,}|。\s*\.\.\.)/;
  const hits = [];
  const partial = [];
  const misses = [];
  for (const q of quotes) {
    if (poolNorm.includes(q)) {
      hits.push(q);
      continue;
    }
    const segs = q
      .split(SPLIT)
      .map((s) => s.replace(/[，、；：,;:]+$/, "").trim())
      .filter((s) => s.length >= 6);
    const got = segs.filter((s) => poolNorm.includes(s));
    if (got.length) partial.push({ quote: q, matchedSegments: got.length, segments: segs.length });
    else misses.push(q);
  }
  return {
    file,
    timeline: timelinePath,
    quotes: quotes.length,
    strictHits: hits.length,
    partialHits: partial.length,
    misses: misses.length,
    // 宽松命中率：截断的引用只要有一段对得上就算「有出处」
    hitRate: quotes.length ? Number(((hits.length + partial.length) / quotes.length).toFixed(3)) : null,
    strictRate: quotes.length ? Number((hits.length / quotes.length).toFixed(3)) : null,
    partial: partial.slice(0, 10),
    missing: misses.slice(0, 30),
  };
}

/**
 * 全部会话的「离窗口还有多远」。默认窗口 1048576。
 *
 * 优先读 billion-context 的 index.db（它有本地估算的 contextTokens），
 * 读不到就按日志字符数粗估——粗估不准，但足以把最危险的那几个排到前面。
 */
function health(opts) {
  const window = Number(opts.window) || 1048576;
  const rows = [];
  let source = "估算（index.db 不可用）";

  const dbPath =
    process.env.LAZARUS_BILLION_DB ||
    join(homedir(), ".local", "share", "billion-context", "sessions", "index.db");
  const fromDb = new Map();
  if (existsSync(dbPath)) {
    try {
      // node:sqlite 是内置模块；拿不到就退回估算，不让整条命令失败。
      const { DatabaseSync } = require_db();
      const db = new DatabaseSync(dbPath, { readOnly: true });
      // 只认主行：同一个会话下面还有一堆 |sub:<id> 的子代理行，它们的
      // contextTokens 可能是另一个数量级（实测大姐主行 2736、某个 sub 行 1635086），
      // 混在一起会把「谁快撑爆了」排错。
      for (const r of db.prepare("select session_id, label, updated_at, stats_json from sessions").all()) {
        if (String(r.session_id).includes("|sub:")) continue;
        const s = JSON.parse(r.stats_json || "{}");
        const ctx = Number(s.contextTokens);
        if (Number.isFinite(ctx) && ctx > 0) {
          fromDb.set(r.session_id, {
            contextTokens: ctx,
            updatedAt: r.updated_at,
            source: s.contextTokensSource || "?",
            requests: Number(s.requests) || 0,
            lastInputTokens: Number(s.lastInputTokens) || 0,
            localEstimate: Number(s.localInputEstimate) || 0,
            calibK: Number(s.calibratedEstimate) || 0,
            calibOrigin: s.calibratedEstimateOrigin || "",
            ctxOrigin: s.lastInputTokensOrigin || "",
          });
        }
      }
      db.close();
      if (fromDb.size) source = "billion-context index.db";
    } catch {
      /* 读不动就退回估算 */
    }
  }

  for (const s of listSessionFiles()) {
    const hit = fromDb.get(s.session);
    let ctx = hit?.contextTokens;
    let src = hit?.source;
    let estimateChars = 0;
    if (!Number.isFinite(ctx)) {
      try {
        const ev = readEvents(s.file);
        let chars = 0;
        for (const e of ev) {
          if (e.type === "user/message" || e.type === "tool/result") chars += textOf(e.data?.content ?? e.data?.message ?? e.data?.result).length;
          else if (e.type === "assistant/message") for (const b of e.data?.message?.content ?? []) chars += textOf(b).length;
        }
        // 注意：这里累加的是**全部历史**，不是当前上下文。实测 71 MB 的日志 totalChars 4000 万，
        // 估出 3600 万 token，对 104 万窗口高估三十多倍。只是读不到 index.db 时的兜底。
        ctx = Math.ceil(chars * 0.9);
        src = "估算（全历史累加，仅兜底）";
        estimateChars = chars;
      } catch {
        // 读不动就别猜：日志是 zstd 压缩过的，拿压缩后的字节数换算上下文
        // 会离谱到几千万（实测 78 MB 的日志算出 2348 万 token）。
        // 标「未知」比给一个错的数好——错的数会被当成结论。
        ctx = null;
        src = "未知（日志读不动）";
      }
    }
    const known = Number.isFinite(ctx);
    // ⑤ 只有 source=usage 的数才是「最近一次请求实测发出去多少」。index.db 里的
    // contextTokens 也可以是 estimate，兜底那条字符累加更是估算（71 MB 日志会高估三十多倍）。
    // 以前只要 known 就填进 contextTokens 和 used，下游把高估当成结论用。
    // 现在分开：实测进 contextTokens/used，估算进 estimatedTokens，两者都不丢。
    const viaUsage = known && src === "usage";
    const viaEstimate = known && !viaUsage;
    // level 回答的是「离爆还有多远」，所以要用真正会进窗口的量。
    // localEstimate 是**未校准**的原始估算，billion-context 自己用 k=calibratedEstimate 去乘
    // （applyEstimateCalibration 最后一行 raw*k，k 是「实际 ÷ 估算」）。不乘 k 会低估：
    // 2026-11-04 实测五个会话 k 在 1.0441~1.1516，全部 > 1。**k 是滑动的**：
    // calibrationRing 只留最近三个样本，同一天同一扇窗会漂（0.9995 → 1.0994），
    // 别把某一次的数当定值。origin 不一致时不校准，
    // 跟它的行为对齐（跨路由/跨 provider 的 k 不算数）。
    // 注意这是**近似**：k 乘的 raw 是当轮现算的 textEstimate+overheadEstimate，而
    // localEstimate 是 stats 里存的上一次估算，两者不同源。别拿这个数当精确的 calibratedPayload。
    const est = hit?.localEstimate ?? 0;
    const k = hit?.calibK ?? 0;
    const originOk = !hit?.calibOrigin || !hit?.ctxOrigin || hit.calibOrigin === hit.ctxOrigin;
    const estCal = k > 0 && originOk ? Math.round(est * k) : est;
    const ctxVal = known ? ctx : 0;
    const pressureTokens = Math.max(ctxVal, estCal) || null;
    const pressure = pressureTokens === null ? null : Number((pressureTokens / window).toFixed(3));
    const levelSrc = pressureTokens === null ? null : estCal > ctxVal ? (k > 0 && originOk ? "est*k" : "est") : "ctx";
    const levelText = pressure === null ? "未知" : pressure >= 0.8 ? "危险" : pressure >= 0.6 ? "偏高" : "正常";
    const level = levelSrc === null ? levelText : levelText + " (" + levelSrc + " " + pressure + ")";
    rows.push({
      session: s.session,
      bytes: s.bytes, // 日志体积 = 这扇窗的历史总量，不是当前上下文，不参与 used 计算
      mtimeMs: s.mtime,
      // 实测值：只有 usage 来源才给数，估算一律 null（下游读 contextTokens 的人不该拿到估算）
      contextTokens: viaUsage ? ctx : null,
      // 估算值单独放，不冒充 contextTokens
      estimatedTokens: viaEstimate ? ctx : null,
      requests: hit?.requests ?? 0,
      lastInputTokens: hit?.lastInputTokens ?? 0,
      localEstimate: hit?.localEstimate ?? 0,
      calibK: k > 0 && originOk ? Number(k.toFixed(4)) : null,
      calibratedEstimate: estCal || undefined,
      window,
      // pressure 是「离窗口多远」，估算值也参与——排序靠它，宁可高估也不漏掉危险的
      pressure,
      used: viaUsage ? Number((ctx / window).toFixed(3)) : null,
      level,
      tokensSource: src,
      estimateChars: estimateChars || undefined,
      note: viaUsage
        ? "这个数来自最近一次请求的 usage，不等于当前上下文大小；要判真实占用看日志体积与压缩记录"
        : estimateChars
          ? "contextTokens 为 null：这条只有估算。estimatedTokens 是全部历史字符累加后估的（" +
            estimateChars +
            " 字符），不是当前上下文，也不含 system prompt 与工具定义；真实占用只会更高，排序看 pressure，绝对数别当预算"
          : viaEstimate
            ? "contextTokens 为 null：index.db 里这条的 contextTokensSource 是 " +
              (src || "?") +
              "（估算），不是实测 usage。看 estimatedTokens 与 pressure，别把估算当预算"
            : undefined,
    });
  }
  // 排序按 pressure（真实压力），不是 used（消息面）。health 的用途是先把最危险的捞出来。
  rows.sort((a, b) => (b.pressure ?? -1) - (a.pressure ?? -1));
  return { window, source, count: rows.length, sessions: rows };
}

/**
 * 扫「受保护头被压缩遮住」的坏摘要（只读，不改日志）。
 * DSH 加载会话时校验：compaction/summary 的 shadowedSeqs 不能包含当时的受保护系统头。
 * 有的压缩报了 node-0 拒改的 error 却仍留下 summary，把头写进 shadowedSeqs 首元素；
 * 在线时内存会话顶着不显形，重启要从日志重读、校验就炸（compaction cannot shadow the protected system head）。
 * 压完 compact、重启之前跑一遍：ok=false 就趁早修，别等重启炸。
 */
function guard(file) {
  const { events, frames, failed, failedFrames, malformedLines } = readSession(file);
  let head = null;
  const headHistory = [];
  const replaceErrors = [];
  const violations = [];
  for (const e of events) {
    const op = e.surfaceOp;
    if (op === "append" || op === undefined || op === null) {
      if ((e.type === "system/message" || e.type === "developer/message") && head === null) head = e.seq;
    } else if (typeof op === "object") {
      const s = op.startSeq, en = op.endSeq;
      if (op.op === "replace" && (s === head || en === head)) {
        if (s !== head || en !== head) replaceErrors.push({ seq: e.seq, type: e.type, op });
        else { headHistory.push({ from: head, to: e.seq }); head = e.seq; }
      }
    }
    if (e.type === "compaction/summary" || e.type === "compaction/prune") {
      const seqs = e.data && e.data.shadowedSeqs;
      if (Array.isArray(seqs) && seqs.some((x) => x === head)) {
        violations.push({
          seq: e.seq, type: e.type, time: e.time, head,
          shadowedSeqs0: seqs.slice(0, 6),
          shadowedRangeStart: e.data.shadowedRange && e.data.shadowedRange.start,
          error: e.data.error ? String(e.data.error).slice(0, 140) : null,
        });
      }
    }
  }
  const ok = violations.length === 0 && replaceErrors.length === 0 && failed === 0 && malformedLines === 0;
  return {
    ok, file, bytes: statSync(file).size,
    events: events.length, frames, failed, failedFrames, malformedLines,
    headFinal: head, headChanges: headHistory.length, headHistory: headHistory.slice(-15),
    replaceErrorCount: replaceErrors.length, replaceErrors: replaceErrors.slice(0, 10),
    violationCount: violations.length, violations: violations.slice(0, 30),
    hint: violations.length ? "有受保护头被遮住的摘要：摘掉这些 summary 的 shadowedSeqs 首元素、shadowedRange.start 后移一位；事件不删、不重编号，改前先备份。" : null,
  };
}

/** node:sqlite 在旧版 node 上不存在，用 require 动态取，取不到就抛出由调用方兜住。 */
function require_db() {
  return createRequire(import.meta.url)("node:sqlite");
}

// 被 import 时不跑 CLI：tests/ 里要单独测这些函数。
const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

const argv = process.argv.slice(2);
const cmd = argv[0];
const rest = argv.slice(1);
if (isMain) try {
  if (cmd === "health") {
    const opts = {};
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--window") opts.window = rest[++i];
    }
    console.log(JSON.stringify(health(opts), null, 2));
  } else if (cmd === "verify") {
    console.log(JSON.stringify(verify(rest), null, 2));
  } else if (cmd === "guard") {
    const report = guard(resolveTarget(rest[0]));
    console.log(JSON.stringify(report, null, 2));
    if (!report.ok) process.exitCode = 1;
  } else {
    const opts = {};
    const pos = [];
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--window") opts.window = Number(rest[++i]) || undefined;
      else pos.push(rest[i]);
    }
    const [arg, out] = pos;
    // 只认 scan/talk/index 才去解析目标：命令行空着时要打印用法，而不是报"缺参数"
    const file = ["scan", "talk", "index"].includes(cmd) ? resolveTarget(arg) : null;
    if (cmd === "scan") console.log(JSON.stringify(scan(file, opts), null, 2));
    else if (cmd === "talk") console.log(talk(file, out));
    else if (cmd === "index") console.log(index(file, out));
    else
      console.log(
        [
          "用法：",
          "  node rescue.mjs scan   <sid前缀|日志路径> [--window N]  体检 + 预算",
          "  node rescue.mjs index  <sid前缀|日志路径> [out.txt] 用户消息索引（带时间）",
          "  node rescue.mjs talk   <sid前缀|日志路径> [out.md]  按 turn 导出双方正文",
          "  node rescue.mjs verify <年表.md> <sid前缀|日志路径> 核对年表里的引号原话是否真出自他口中",
          "  node rescue.mjs health [--window N]                所有会话离窗口还有多远",
          "  node rescue.mjs guard  <sid|日志路径>                    扫受保护头被遮住的压缩摘要（压完跑）",
        ].join("\n"),
      );
  }
} catch (e) {
  console.error("失败：", e.message);
  process.exit(1);
}

export {
  decompressFrames,
  readSession,
  readEvents,
  isInject,
  loadInjectPatterns,
  resolveTarget,
  listSessionFiles,
  scan,
  index,
  talk,
  verify,
  health,
  guard,
};
