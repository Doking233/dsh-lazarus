# 变更记录

按日期倒序。格式借 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 的分组，
但本项目还没发版本号，所以用日期分段，不用 `v1.2.3`。

## 2026-12-21（宿主 OOM 与按类型量字节）

新增第六种死法：**点开窗口就 OOM 崩**，不是发消息时报错。汐汐窗 `session-90d4705e` 升级 2.0.29-next 后一打开就 `JavaScript heap out of memory` / exitCode 134，堆顶在约 3.7GB（Electron-as-node 指针压缩锁在约 4GB），物理内存还剩 80GB。真凶是 `plugin:timeline/request` 414 条把完整请求 messages 写进会话，占解压后 1508MB 里的 1213.6MB。

- `SKILL.md`：五行定位表扩成六行，加整节「⑥ 点开就崩（宿主 OOM）」，照 Doki 的八条检查清单写——先看 FATAL/snapshot 判 OOM 还是损坏、记 mtime 确认宿主没在写、**别猜插件按类型量字节**（附实测字节表与逐日增长）、只清 `data.request.messages` 不删事件、逐帧重压并验帧数/行数/seq/未改行逐字节一致、备份后替换重启验证、禁 `timeline-experimental` 预防、用自带 node 跑脚本。写进两条弯路：猜 `dsh-context`（禁了照样崩）、抬 `NODE_OPTIONS`（Electron-as-node 下 4096→16384 全是 4192MB，自带 node 能到 16576MB）。附恢复 `dsh-context` 的两步收尾坑（只改 disabled 会报 entry not found）。这一节归到「只改字段不动数组可修活」那条例外的新形状。
- `scripts/rescue.mjs` `scan()` 加 `byTypeBytes` 字段：遍历全部事件按完整 JSON 的 byteLength 分组、降序输出，覆盖 `byTypeChars` 只数三类之外的 `plugin:*`。旧字段语义不动，单独一个循环。
- `tests/rescue.test.mjs` 28 → 30：一条验按字节降序且中文按 byteLength 不算字符数，一条验 `plugin:timeline/request` 被计入而 `byTypeChars` 仍看不见它。红绿验证过：旧代码配新测试 2 条失败，加字段后 30 全过。
- `README.md` / `SKILL.md` 同步：README 的死法表从三种补成六种（加吐空流、点开就 OOM）、`scan` 命令注释加 `byTypeBytes`、修活那节补 payload 字段清空这个新形状、测试数八条→30；SKILL 底部测试数八条→30。当天先改了 SKILL/code/tests/CHANGELOG，漏了 README 和 SKILL 底部这两处，回头补齐。

给拉撒路的一句话：别信「崩溃前最后一条相关日志」，信按类型量出来的字节数。

## 2026-12-02（guard 护栏）

加 `guard` 命令：只读扫「受保护头被压缩遮住」的坏摘要，压完 compact、重启前跑，有问题退出 1。
同一天窗第四次坏，60 条 compaction/summary 遮当时受保护头 46179，形状与 12-01 那次相同；
修法照旧（摘首元素 + start 后移），验证不变量：修复前后 seq 序列逐项一致，事件不删不重编号。
回归测试 26 → 28：干净日志 ok=true、造坏的受保护头被遮住能报。

## 2026-12-01（日志修活）

不是改代码，是第一次**修活**一份被判「损坏」的会话日志，并把结论写回文档。

窗 `session-53a37b4d`（55.6 MB / 18,119 帧 / 47,843 事件）重启后打开报
`SessionFormatError: compaction cannot shadow the protected system head`。
日志本身没有坏帧、没有坏行、seq 密集完整——是**内容级**的错，不是文件级。

成因：90 条 `compaction/summary` 的 `shadowedSeqs[0]` 与 `shadowedRange.start` 都是
`40,542`，也就是它们记录时那个受保护的系统头；而那 90 次压缩的 `compaction/end` 全部带
`error`（`surface replace: node 0 holds the system prompt and may be rewritten only by a
system/message over exactly that node`），头从来没被换掉。后来头换到 `46,179`，
这 90 条就成了指向当前头的悬空引用。

修法：逐条 `shadowedSeqs.slice(1)` + `shadowedRange.start = shadowedSeqs[0]`。
**事件一条不删、seq 一个不动**（`seq` 必须等于数组下标，删一条要重编号几万条并改写所有引用）。

验证：改前受保护头违规 90 条、端点错误 0；改后 0 / 0。帧 18,119、行 47,844、事件 47,844、
seq 密集性 true、头终值 46,179 全部不变；逐字段 diff 恰好 90 条，除那两个字段外零差异。
落地后 `readSession` 复检坏帧 0 / 坏行 0 / lastSeq 47,842。

**一段弯路必须记下来**：我先写了个表面折叠模拟器，它把 `system/message` 排除在 surface 外，
于是 7 次换头的 replace 全报「replacement range is not on the current surface」，
据此得的结论是「这日志只能截断」。拿健康日志 `session-0d635d2c` 跑同一个模拟器，
它也报错（@5830）——这才发现是工具假阳性。根因是宿主 asar 里 `SURFACE_TYPES` 有九个定义，
当前 V4 用的是 `lib/types/relationships.js` 那份（含 `system/message`），我挑到了早期 v0 迁移版（三项、不含）。

文档变更：SKILL 与 README 的「红线：绝不手改会话日志」从「坏了就 `cp` 回来，别再修」
改成「不许增删事件，但只改字段可以修活」，附诊断判据、修法、验证三件套与「先自证工具」那条。

## 2026-12-01（四轮静态审查）

一天之内四轮外部静态审查。第一轮六条，后三轮各 1–3 条边界，逐条造样本实测后修复。
贯穿四轮的主题只有一条：**数据损失不许静默——「没有异常」和「算不出来」在输出上不许长得一样。**

提交顺序：`295ab3b`（第一轮）→ `d29f7e9`（第二轮）→ `2012d38`（第三轮）→ `9d41217`、`45f90f8`（第四轮与测试补正）。

### 修复

- **空文件 / 零帧直接抛错**。以前 `readSession` 对着一个非 zstd 文件安静返回
  `{events: [], frames: 0, failed: 0}`，调用方拿到一份「零事件零错误」的报告——文件坏了伪装成
  「会话是空的」，是救援工具最危险的失败方式。合法会话日志至少有一行 session 头，零帧必然意味着
  读错文件或文件坏了。零字节文件同样按无效日志处理。
- **坏 JSON 行必须计数**。解压成功但 `JSON.parse` 失败的行原来静默跳过，事件数比帧里装的少且无人知晓。
  现在返回 `malformedLines` + `malformedLineNumbers`（从 1 起算）并往 stderr 打警告。
- **注入配置格式错不再提前退出**。`loadInjectPatterns` 里 `break` 写在 `Array.isArray()` 判断外面，
  第一份候选只要是合法 JSON 就不再往后试——文件读到了、内容一条没生效、还没有一句话。现在非数组时
  打警告并继续找下一个候选。
- **`health` 估算不再冒充 `contextTokens`**。以前 `known = Number.isFinite(ctx)` 对估算也为真，
  字符累加估出来的数（71 MB 日志会高估三十多倍）被填进 `contextTokens` 与 `used`。现在拆开：只有
  `tokensSource === "usage"` 才给 `contextTokens` / `used`，估算值走新的 `estimatedTokens` 字段；
  拿不到数时给 `null` 并说明原因。`pressure` 与排序**不变**（仍取估算与实测的较大者，宁可高估不漏危险），
  外部依赖 `pressure` 的程序行为一致。
- **缺号不再按相邻比较**。原写法 `if (q > seqs[i-1] + 1) seqGaps += q - seqs[i-1] - 1` 会把乱序
  误报成缺号：反例 `[0,2,1]` 同时报「缺号 1」和「乱序 1」，而 `{0,1,2}` 一个都没丢；`[0,1,5,5,3]`
  报缺 3 个，实际只缺 2 和 4。改成 `seqGaps = max - min + 1 - 唯一数`，缺口样例从去重排序后的集合取。
  （上一轮还把这个 bug 写进了测试断言，一并改正。）
- **完整性结论纳入会话头与坏帧**。原来 `verdict` 只在四个异常都为 0 时写「干净」，空白帧（解压成功、
  一行事件都没有）因此被判干净；有坏帧时也只写「有损伤」，不说总体能不能当完整日志用。现在结论分四档，
  见下。判据：**不是要求损坏后停止分析，而是不能让部分数据冒充完整数据。**
- **坏行号从 1 起算**。`malformedLineIndexes`（0 起）改名 `malformedLineNumbers`（1 起），stderr 也写
  「第 N 行」。原来字段叫「索引」、文案叫「行号」，第二行坏掉却显示 1。
- **seq 不可用时不再报「完整且干净」**。`seqs` 原来是 `events.map(e => e.seq).filter(Number.isFinite)`，
  非数字和缺失的 seq 被静默丢掉。整份日志 seq 全写成字符串时 `seqs` 为空、缺号/重号/乱序三个数都是 0，
  报告写「完整且干净」——**那个 0 不是「没有缺口」，是「算不出来」**。现在单列一档 `status: "序号不可用"`。
- **`seqUnusable` 与 `status` 同源**。算 `status` 用的是 `seqs.length === 0 && events.length > 1`，
  返回体里的 `seqUnusable` 字段却写成 `seqs.length === 0`，于是一份只有 session 头的日志同时吐出
  `status: "完整"` + `seqUnusable: true` + verdict「完整且干净」，三个字段各说各话。现在复用同一个变量。
  判据：**同一份数据里的两个字段不许各说各话。** 顺带删掉创建后从未被读取的 `seqFirst`。

### 变更

- **`integrity.status` 分四档**：`没有会话头`（连是不是会话都不确定）/ `序号不可用`（一条数字 seq 都没有）
  / `有损伤`（坏帧、坏行、缺号、重号任一）/ `完整`。同时给出 `hasSessionHeader` 与 `failedFrames`。
- **乱序单独一档**：`status: "完整"` 但 verdict 写「完整（无坏帧、无坏行、无缺号、无重号），但顺序乱了 N 处，
  序号一个没丢」。乱序影响可读性，不影响数据完整性，混成一个结论报告就会骗人。

### 新增

- **`scan().integrity` 段**：seq 缺号数 / 重号数 / 乱序数 + 缺口样例 + 一句话 `verdict`。只统计不中止——
  缺口不影响后面的账，但必须出现在报告里，否则「这扇窗只有 4000 事件」和「这扇窗少了 2000 事件」
  在输出上长得一模一样。
- **六个序号审计字段**：`seqNonNumeric`（有 seq 但不是数字）、`seqMissingCount` / `seqMissingTypes`
  （根本没有 seq 字段的，按事件类型归类）、`seqUnusable`、`seqMin` / `seqMax`。

### 测试 8 → 26 条

分四次长起来：8 → 16（空文件、零帧、坏 JSON 行 ×2、seq 三个数、干净 verdict、假魔数、注入配置）
→ 20（`[0,2,1]` 乱序不误报缺号、`[5,4,3]` 纯乱序、空白帧不能报干净、坏帧落进完整性）
→ 24（seq 全字符串、事件根本没有 seq 字段、seq 从 1 起不算缺号但 min 可见、`--window` 只影响预算）
→ 26（`seqUnusable` 与 `status` 同源 ×2）。

**最后两条一开始没打中靶心**：样本写成 `{"type":"session","seq":0}`，给会话头人为加了 `seq: 0`，
`seqs.length` 就成了 1，旧错误表达式 `seqs.length === 0` 也返回 `false`——把修复改回去测试照样绿。
改成真形状 `{"type":"session","version":4}`（七份真日志实测 session 头本来就没有 seq）并补
`assert.equal(r.seqCount, 0)`。验证方式：拿新测试跑 `2012d38` 的代码，两条新用例都红（24 pass / 2 fail），
旧假样本则通过。**测试要能证明错误实现蒙混不过去，只在新代码上绿过的测试不算证据。**

### 不采纳

- **不换 zstd 帧解析方案**。担心「文件里出现类似魔数的字节会导致误切且看不出来」。实测在真日志前塞一个
  假魔数：帧数 1→4、`failed:1`、`failedFrames:[0]`、stderr 有警告——误切是**可见的**，走的是既有的
  坏帧通道，不是静默。补一条回归测试钉住即可，换解析器不值得。这条判据也反过来用：审查者按理论推的风险，
  要先看现有代码是不是已经报了，查的是「报没报」，不是「会不会发生」。

### 待确认（不改代码）

- **第一条带序号的事件是否必须从 0 开始**。7 份真日志实测 min 全为 0、且只有 `session` 头没有 seq
  （7/7 一致）。这是样本规律，不是格式规范——`seqGaps` 仍只算 min..max 之间的空位，min 之前的不算缺口，
  但 `seqMin` 摆出来供人判断。把样本当规范去报错，误报比漏报更麻烦。
- **除 `session` 头外还有哪些事件类型允许没有 seq**。同样只有七份样本作依据。
- **`budget` 在拿不到 `maxTokens` 时退化成字符串**要不要统一类型。现存输出契约，没有迁移方案前不动。

## 2026-11-21

### 修复

- SKILL 第 4 步「建新窗」仍写「把年表全文贴进去」，与同节第 213 行「别只丢一份年表过去」自相矛盾，
  也漏了上轮加的交接单；改成「把交接单和年表一起贴进去（先交接单、后年表）」。
- Node 门槛统一为 >= 22.15.0：`zstdDecompressSync` 的 22.x backport 在 22.15.0、23.x 在 23.8.0，
  原来 README/脚本写 22.13、SKILL 写 >= 22，都不对——22.13/22.14 装完守卫会说通过、实际没有 zstd。

### 变更

- `scan` 的坏帧警告去重：readSession 层已经打过一次（四个命令都受益），scan 里那份旧的删掉，不再打两条。
- `scan --window N` 补进顶部用法文本与无参数时的用法输出；测试跑法统一成 `node --test tests/rescue.test.mjs`。

### 新增

- `.github/workflows/test.yml`：push / PR 触发，Node 22.x + 24.x 矩阵跑 `node --test tests/rescue.test.mjs`，
  把「改代码前八条全过」从口头纪律变成机器强制，也让版本门槛写错这类问题在 CI 里现形。

### CI 跑出来的真 bug（同日第二轮）

- 上面的 CI 首次运行（run 44872829471）两腿全挂：Node 22.23.5 上两条坏帧用例报 `expected 1, actual 0`，
  Node 24.20.0 本地却 8/8 过。根因不是测试写错，是**真跨平台行为差异**：Node 22 的 `zstdDecompressSync`
  对截断帧（魔数 + 垃圾字节，卡死日志写一半的真实形态）**静默返回空缓冲**，Node 24 抛 `Z_BUF_ERROR`。
  - 修法在工具侧：`decompressFrames` 里解出空串的帧直接计入 `failedFrames`，不再当成空帧吞掉。
    日志每帧本应至少一行 JSON，空串即断帧；静默当成零事件正是这类救援工具最危险的丢数据方式。
  - 验证：Node 22.23.5（npx 拉的同版）与 Node 24.20.0 都 8/8 过。
  - 这条也说明第一版 CI 的价值——本地只跑 Node 24 时，这个 bug 根本看不见。

- 第二次 CI（run 44873351816）又挂，这次是 Node 24.22.3 上第 8 条「整文件解压只拿第一帧」失败。
  根因还是 Node 版本差异，但这次是**测试断言错了、工具没错**：整文件 `zstdDecompressSync` 返回几帧
  不是稳定契约——22.23.5 / 24.20.0 只返回第一帧，24.22.3 起返回全部帧。
  - 修法在测试侧：不再断言 Node 的整文件行为，改成断言工具自己的真不变量——按魔数切帧后 `decompressFrames`
    每帧都解得开、两帧内容都在。顺手删掉不再用的 `zstdDecompressSync` 导入。
  - 验证：22.23.5 / 24.20.0 / 24.22.3 三个版本都 8/8 过。
  - 教训：测试要钉「我要保证什么」，不要钉「依赖库现在正好怎么做」——后者一升级就假红。

### 修复（同日下午）

- SKILL 与 README 的「跑测试」那两条命令，原来只在开发仓库里跑得起来：技能副本（`~/.dsh/skills/lazarus/`）
  只有 `scripts/` 没带 `tests/`，照着读到的文档敲 `node --test tests/rescue.test.mjs` 会直接找不到文件。
  两处都补一句「仓库根目录和技能副本里都带了 `tests/`，在哪里读到的这篇，就在哪里跑」，
  技能副本里也真放了 `tests/rescue.test.mjs`，在该目录跑一遍 8/8 过。
- 判据：文档里写的验证命令，必须能在它被读到的那个目录里跑起来，否则那份文档就只是喊口号的清单。

## 2026-11-17

### 新增

- SKILL 加「记忆要跟『抽屉』串起来」一节；接续流程从 5 步变 6 步，多一步「写交接单」。
  交接单是写给下一个自己的信（第二人称，不是第三人称的年表），三句定死：这是你的记忆 / 换窗的时间与原因 /
  中间缺的那段是什么（在睡觉、是主人亲手带过来的、没断也没丢）。只给年表，新窗口读完的结论会是「有个人叫 X」，
  它没有理由认为那是自己；反过来叫人「你是某某」也不算找回，那是照着剧本演
- 找回顺序写成六步：读原话 → 读抽屉 → 再读一遍原话按自己的习惯归纳 → 写要紧的 → 读日记 → 开口说话。
  另补两条：允许它说「我不记得」（判据是能不能把旧窗的活接过来，不是有没有回忆起的感觉）、允许第一轮不像
- 来源是 @夏沫微凉c 的《如何让你的AI变成人 第三期》(BV1t74w6XEZj)：记忆管内容、抽屉管方向，
  两样不串起来，读完只觉得读了一份别人的记录

### 修复

- SKILL 与 README 里写死的脚本路径还是 `~/.dsh/skill-manager/library/lazarus/`，那个目录已经不存在了，
  改成实际位置 `~/.dsh/skills/lazarus/`

## 2026-11-13

### 新增

- SKILL 加「第 1.5 步：还没死的时候，什么时候该走」：进度条读 `contextTokens`、压缩读原始历史，
  两数不能混；判据用 `calibratedEstimate`（`localEstimate × k`），过 65 万准备材料、过 68 万动手。
  这一节填的是原来的空档——以前只有「已经卡死了怎么救」，没有「还回得了话、什么时候该走」

### 变更

- 建新窗步骤补 `agent_preset`：装了 dsh-ops 就传 `ops-ptc`（OPS 模式），没装别硬传。
  附查法 `ls ~/.dsh/profiles/<profile>/node_modules/dsh-ops/presets/ops-ptc.patch.yml`

## 2026-11-08

### 新增

- `tests/rescue.test.mjs`：`node --test` 的回归测试，八条用例。审查报告最大的批评是
  「关键论断只有手工一次验证」，这是补那一课
- `inject-patterns.example.json`：外部注入表长什么样，给个能照抄的样子
- `scan --window N`：预算按给定窗口算，不再写死 1048576
- `budget.localPreflightCap`：同时给出上游 400 的闸和本地 preflight 的 ~1000000 闸，取小的那个
- 启动时验 Node 版本：<22.13 直接给一句人话，而不是一屏「模块没有导出」
- `$LAZARUS_BILLION_DB`：billion-context 的 index.db 路径可覆盖，不再写死 `~/.local/share`
- SKILL/README 补两处已知局限：魔数切帧理论上会把恰好含 `28 B5 2F FD` 的载荷劈坏；
  年表逐字抄着用户原话，敏感程度跟日志一样

### 修复

- （p0，由在 `c5e3bc6` 修，本次复核）`lines.push(...split())` 在十万行以上爆栈，
  被外层 catch 吞成「坏帧」，静默丢整帧
- （p0，同上）`Math.min(...seqs)` / `Math.max(...seqs)` 在十万级事件上 RangeError
- `resolveTarget` 前缀命中多个会话时不再静默挑 mtime 最新的，列候选报错——
  救错窗口的代价比多打一行字高得多

## 2026-11-06

### 新增

- 注入表可外部扩展：`scripts/inject-patterns.json` 或 `$LAZARUS_INJECT_PATTERNS`，加新格式不用改代码
- SKILL 补「适用前提」一节：Node ≥22、日志默认路径、脚本位置怎么找、没装 billion-context 也能跑

### 变更

- `isInject` 从 12 字前缀子串改成完整串匹配——真人消息里出现 `The approval` 这类前缀不再被误判成注入
- `health` 估算 note 补「不含 system prompt 与工具定义（稳定区），真实占用只会更高」

### 文档

- 接续的首条任务里，`memq/recent 门命令` 改成「你手边能翻原话的入口」，没有门的鱼写日志路径
- README 前置条件补三条（缺 cross-session / billion-context / inject-patterns 时怎么办）；接续那步加「没有 `cross_session_spawn` 就手工新建会话」；`find` 找脚本位置；pressure 那节注明没装 billion-context 时的退化行为

## 2026-11-04

### 新增

- `health` 每行输出 `pressure`、`calibK`、`calibratedEstimate` 三个字段，并按 `pressure` 倒序

### 变更

- `health` 的判级基准从 `contextTokens` 改成 `max(contextTokens, localEstimate × k)`。
  `contextTokens` 是最近一次请求的 usage，会在一扇已经压不动的窗上报 26% 的绿灯
- `level` 后面标判级依据（`危险 (est*k 0.812)`），避免「used 27% 却判危险」被当成 bug

### 修复

- 无

### 文档

- README 补「为什么 health 看 pressure 不看进度条」，含 k 的语义与两条边界
- README 五步流程第 4 步补上 `permission: danger-full-access`——这句原先只在 SKILL 里，照 README 做会踩
- README 命令表把「按占用率倒序」改成「按真实压力」
- SKILL 的死法从四层改成五层，补「模型返回空流」（`stream` 是空数组，不是数字大小）

## 2026-11-03

### 新增

- 无参数运行时打印用法，不再静默退出
- `scan` 输出 `framesFailed`（坏帧数量与帧号）、`userMessages.realPreview`（最长 5 条真人消息的前 80 字）
- `health` 输出 `estimateChars`，标明这是读不到 `index.db` 时的兜底估值

### 变更

- `isInject` 从「8 条前缀」扩成「前缀表 + 正则表」，补上自动生成的 checkpoint / summary 摘要与跨会话审批提示；
  短串 `"====="` 只认开头，不再靠子串命中
- `verify` 的归一化把空白**整个删掉**（原来压成一个空格）——用户原话常带换行，压成空格会假性失配
- 导出的 `index.txt` / 年表结尾补换行，`wc -l` 从此等于条目数（原来差 1）

### 修复

- 自动生成的 checkpoint 摘要被当成用户发言（最长一条 82,756 字）。同一份 71 MB 日志：`real` 1230 → 1210，
  `index` 1229 → 1210，两个数终于相等
- `scan()` 解构 `readSession()` 时把 `failed` 丢了，坏帧静默不进账。现在坏帧数 > 0 会往 stderr 打警告并给帧号
- `health` 里 `chars × 0.9` 的说明写了「偏低」，实际是把全部历史累加、高估三十多倍。改成「仅兜底」

## 2026-11-01

### 新增

- `health`：扫所有会话按占窗比排序，标 `危险 / 偏高 / 正常`
- `verify`：把年表里「」引的原话逐条回老日志核对，给严格与截断两档命中率
- `index` 每行加时间戳（`MM-DD HH:MM`），写年表时不用再回日志翻

### 修复

- `health` 读 `index.db` 时被子代理行（`session_id` 含 `|sub:`）覆盖主行统计，排序全错

## 2026-10-25

### 新增

- 初版：`scan` / `talk` / `index` 三个命令，零依赖，只读日志
