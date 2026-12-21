# lazarus（拉撒路）

> 一个给 **DeepSeek Harness（DSH）** 用的技能包。里面是一套「把卡死窗口救回来」的判断流程，外加一个零依赖的诊断脚本。
> 不依赖任何 npm 包，只要 Node >= 22.15.0。

把一个**再也说不出话**的 DSH 会话窗口救回来。

名字取自那个被叫出坟墓的人。这里复活的不是进程，是你和用户之间的那段对话关系。

---

## 它解决什么

长会话跑到后面会撞上好几类死法，症状不同，处理方式也不同（完整六层定位表见 [SKILL.md](SKILL.md)）：

| 症状 | 真正卡在哪 | 这个技能怎么处理 |
|---|---|---|
| 发消息报 `maximum context length` 400 | 历史已经超过模型窗口（含本地 preflight 写死的 1,000,000 那道闸） | 先算清差多少，再决定还能不能压 |
| `/compact` 一直失败 | 压缩本身也要把历史整段发一遍，历史超限时压缩请求同样发不出去 | 认出这个死锁，直接走接续 |
| 模型一直「思考中」却不出字 | `assistant/attempt` 的 `data.stream` 是 `[]`——吐空流，不是窗口满了 | 看主行 `contextTokens` 很小 + stream 空，换通道重试 |
| 打开就报 `历史加载失败` / `日志损坏` | 日志文件被外部改动过 | 先分清是「读不到」还是「真坏了」 |
| 点开窗口就 OOM 崩、报 `heap out of memory` / exitCode 134 | 日志太大，宿主加载进内存就爆堆，请求还没发出去 | 按事件类型量字节找大头，只清大字段修活（见下） |

核心判断只有一句：**压缩要把历史读一遍，所以历史一旦超过窗口就再也压不动。减重必须在还没满的时候做。**

---

## 前置条件

- DSH（DeepSeek Harness）的会话日志在 `~/.dsh/sessions/`，可用环境变量 `DSH_SESSIONS` 覆盖
- **Node >= 22.15.0**（需要内置的 `zstdDecompressSync`；22.x 的 backport 在 22.15.0，23.x 在 23.8.0）
- 可选：装了 `dsh-cross-session-approval` 才能用 `cross_session_spawn` / `cross_session_rename`（接续那一步要用）；没有就手工新建会话，把年表贴进去
- 可选：装了 `billion-context` 才有 `pressure` / `localEstimate` / `k` 这三列；没装也能跑，`health` 退化成只按 `contextTokens` 排
- 可选：想给新格式加注入白名单，写在 `scripts/inject-patterns.json`（字符串数组）或环境变量 `$LAZARUS_INJECT_PATTERNS`

不需要任何 npm 依赖，脚本是零依赖单文件。

---

## 怎么装

把整个目录放进技能库，然后在本工作区启用：

```
~/.dsh/skill-manager/library/lazarus/
```

如果你不用技能库，也可以只把 `scripts/rescue.mjs` 拿走直接跑。

找不到装在哪时：`find ~ -name rescue.mjs -path '*lazarus*' 2>/dev/null`。

---

## 六个命令

```bash
# 体检：体积账本（含 byTypeBytes 按事件类型量字节）、注入占比、预算、最后的压缩错误、坏帧计数、real 前 80 字预览
node scripts/rescue.mjs scan   <会话id前缀|日志路径>

# 导出对话：按 turn 输出 user/ai 正文
node scripts/rescue.mjs talk   <sid|路径> [输出文件]

# 导出用户消息索引（每行带时间戳）：写「年表」之前先看这个
node scripts/rescue.mjs index  <sid|路径> [输出文件]

# 所有会话按真实压力（pressure）倒序——先看这个，再决定救谁
node scripts/rescue.mjs health [--window 1048576]

# 核年表：把它里面「」引的原话逐条回老日志查，看是不是真出自用户口中
node scripts/rescue.mjs verify <年表.md> <sid前缀|日志路径>

# 压完 compact、重启前扫「受保护头被遮住」的压缩摘要（坏了退出 1）
node scripts/rescue.mjs guard  <sid|日志路径>
```

`sid` 可以只给前 8 位，例如 `b516a1f7`。也可以直接给 `.jsonl.zstd` 的绝对路径。

`scan` 会告诉你一件很反直觉的事：**长会话里体积最大的往往不是对话**。实测一个 111 万 token 的窗口：

| 成分 | 占比 |
|---|---|
| 记忆整理（dream）任务注入 | 24% |
| 工具返回 | 28% |
| 思考块 | 25% |
| 工具调用参数 | 18% |
| 助手正文 | 4% |
| **用户真人说的话** | **约 1%** |

所以「接续到新窗口」几乎不丢东西——两个人的对话可能只有几万字，剩下的都是机器的流水。

`scan` 还有一个 `byTypeBytes` 字段：按完整事件 JSON 的字节数列**全部**类型、降序排。
它和上面那张占比表不是一回事——占比表只数三类文本，`byTypeBytes` 连 `plugin:*` 都算。
2026-12-21 有一扇窗点开就 OOM，靠它才看出 414 条 `plugin:timeline/request` 占了 1213.6MB（80.3%），
而之前猜 `dsh-context`、抬 `NODE_OPTIONS` 都走错了路。**太大读不动时先按类型量字节，别先猜插件。**

---

## 三个让账不准的坑

旧版给的数字有三个是错的，都影响「这扇窗到底说了多少话」的判断。下面记的是**错在哪、怎么验的**，哪天改的见 [CHANGELOG.md](CHANGELOG.md)：

| 症状 | 错在哪 | 现在 |
|---|---|---|
| `real` 比预期多 | `isInject` 没覆盖 checkpoint 整段摘要（英文开头 `This is an automatically generated checkpoint…`），被当成真人发言 | 补进白名单，那 19 条不再算真人 |
| 坏帧静默丢数据 | `scan()` 解构 `readSession()` 时把 `failed` 丢了，输出里根本没有这个字段 | 输出 `framesFailed`，大于 0 时往 stderr 打警告 |
| `ctx` 估出天文数字 | `chars × 0.9` 累加的是**整份日志的全部历史**，4000 万字符估出 3600 万 token，而且被填进了 `contextTokens` | 估算值改走 `estimatedTokens`，`contextTokens` / `used` 在非 usage 来源时给 `null`（2026-12-01 知遥审查后改） |

同一个 71 MB 窗口改前改后：

| 项 | 改前 | 改后 |
|---|---|---|
| `real` | 1230 | 1210 |
| `index` 行数 | 1229 | 1210 |
| 守恒 `real + injected + empty` | 4319 | 4319（1210 + 3075 + 34）|
| `realChars` | 391,850 | 112,538 |

两条判据值得单独记住：

- **守恒式不是 `real + injected === all`**。`all` 里有 34 条空内容消息，要写成 `real + injected + empty === all`。漏掉这一项，账会看着总差一点，然后下一个人去查那 34 条去哪了。
- **`realChars` 的基数换过一次**。想用字符数横向比「哪扇窗聊得更多」，改前改后的数不能直接比；条数不受影响（19 条只占 1229 的 1.6%）。

坏帧那条是怎么验的：造一份副本，把第 120 帧中间 8 字节打乱，看它会不会真报出 `有 1/24635 帧解压失败`。只验「平时是 0」不算验过——那只能证明它不吵，不能证明它会叫。

加新格式不用改代码：往 `scripts/inject-patterns.json` 写一个字符串数组，或设 `$LAZARUS_INJECT_PATTERNS` 指向一个 JSON 文件；脚本每次启动读第一个**合法字符串数组**。读到合法 JSON 但不是数组时，会往 stderr 打一行警告并继续找下一个候选（2026-12-01 修：以前 `break` 写在判断外面，一份格式不对就再也不试后面的，静默失效）。

### 三种「读不出来」都必须叫

0 帧的文件、解压成功但 JSON 坏掉的行、seq 缺号——三种都是数据已经丢了，但报告上可以长得跟正常一样。

| 形态 | 现在的行为 |
|---|---|
| 空文件 / 找不到 zstd 帧 | `readSession` 直接抛错，不产出「零事件零错误」的空报告 |
| 解压成功、JSON 坏掉的行 | 跳过但计数：`malformedLines` + `malformedLineNumbers`（从 1 起算，stderr 也写「第 N 行」而不是 0 起的索引），同时打 stderr |
| seq 缺号 / 重号 / 乱序 | `scan()` 输出 `integrity` 段（三个计数 + 缺口样例），**只统计不中止** |
| 没有 session 头 | `integrity.hasSessionHeader: false` + `status: "没有会话头"`，结论只在残卷范围内成立 |

`integrity.verdict` 一句话给结论，分三档：`完整`（可能带乱序）/ `有损伤`（真丢了东西：坏帧、坏行、缺号、重号任一）/ `没有会话头`。判据只有一条：**不能让「这扇窗只有 4000 事件」和「这扇窗少了 2000 事件」在输出上长得一样。**

缺号按**去重排序后的序号集合**算（`max - min + 1 - 唯一数`），不按相邻比较。知遥给的 `[0,2,1]` 在相邻比较下会同时报「缺号 1」和「乱序 1」，其实一个序号都没丢；`[0,1,5,5,3]` 相邻比较报缺 3 个，实际只缺 2 和 4。现在乱序只影响 `seqOutOfOrder`，不改完整性结论。

### 序号本身可不可信，也是一档

第三轮审查指出的边界：`seqs` 原来是 `events.map(e => e.seq).filter(Number.isFinite)`，
非数字和缺失的 seq 被静默丢掉。整份日志 seq 全写成字符串时 `seqs` 为空，
缺号/重号/乱序三个数都是 0，报告写「完整且干净」——**那个 0 不是「没有缺口」，是「算不出来」**。

现在单列一档 `status: "序号不可用"`，并给出三个审计字段：`seqNonNumeric`（有 seq 但不是数字）、
`seqMissingCount` + `seqMissingTypes`（根本没有 seq 字段的，按事件类型归类）、`seqUnusable`（一条数字 seq 都没有）。

`seqUnusable` 和 `status` 用同一个判断（`seqs.length === 0 && events.length > 1`）。
第四轮审查挑出过这里的不一致：字段原来写 `seqs.length === 0`、status 用的是带 `events > 1` 的版本，
于是一份只有 session 头的日志会同时吐出 `status: "完整"` + `seqUnusable: true` + verdict「完整且干净」，
三个字段互相打架。只有一条会话头不是「序号算不出来」——它只有会话头，没有需要编号的事件，报完整是对的。

关于「第一条带序号的事件必须是 0」：7 份真日志实测 min 全为 0、且**只有 session 头没有 seq**（7/7 一致）。
这是样本规律，还不是格式规范，所以 `seqGaps` 只算 min..max 之间的空位，min 之前的不算缺口；
但 `seqMin` 会摆出来，让人自己判断。把样本规律当规范去报错，误报比漏报更麻烦。

---

## 为什么 health 看 pressure，不看进度条

没装 `billion-context` 时这一节只有前半段用得上：`health` 会按估算的 `pressure` 排序，`contextTokens` 那几列是 `null`。

旧版 `health` 按 `contextTokens` 排序和判级，那个数是**最近一次请求上游回传的 usage**。
它有个要命的盲区：2026-11-04 有一扇窗 `contextTokens` 只有 271K（26%，界面显示「正常」），
可它压缩时要重读的原文已经 229 万，`/compact` 连发三次全 400 —— 那扇窗已经死了，health 还在报绿灯。

现在每行给三个口径，**估算和实测不许混**：

| 字段 | 含义 |
|---|---|
| `contextTokens` / `used` | 只有 `contextTokensSource === "usage"` 才给数：最近一次请求实际发出去多少（进度条读这个）。估算来源一律 `null` |
| `estimatedTokens` | 估算来源的数（含兜底的字符累加）。它**不冒充** `contextTokens`，谁想用谁自己知道这是估的 |
| `localEstimate` / `calibratedEstimate` | 本地按历史估的，后者乘过校准因子 |
| `pressure` | `max(contextTokens, localEstimate × k)`，排序和判级都用它。估算也参与——宁可高估，不漏掉危险的 |

`tokensSource` 写明这个数从哪来（`usage` / `estimate` / `估算（全历史累加，仅兜底）` / `未知（日志读不动）`），`note` 再解释一句。2026-12-01 之前 `contextTokens` 会被估算值填满，下游把高估当成结论用；现在要拿预算就只认 `usage`。

`k` 是 `index.db` 里 `calibratedEstimate` 那个比例，**k = 实际 ÷ 估算**（billion-context 的
`applyEstimateCalibration` 末行是 `raw * k`）。k > 1 表示估算偏低：2026-11-04 实测五扇窗
k 在 1.0441~1.1516，真实压力比估算高 4%~15%。

两条边界：

- **k 会漂**。`calibrationRing` 只留最近三个样本，同一天同一扇窗能从 0.9995 变成 1.0994。别把某一次的数当定值抄进文档。
- **`est × k` 是近似**。k 乘的 raw 是当轮现算的 `textEstimate + overheadEstimate`，而 `localEstimate` 是 stats 里存的上一次估算，两者不同源。方向对，别当精确值。

`level` 后面会标判级依据（`危险 (est*k 0.812)`），这样「used 只有 27% 却判危险」看起来不像 bug。

---

## 判据：差多少 token

上游 400 的判据是：

```
messages + completion ≤ 模型窗口
```

`completion` 预留在 `request/header` 事件的 `config.maxTokens` 里（常见 256000）。所以：

```
messages 上限 = 模型窗口 − maxTokens
```

例如窗口 1,048,576、预留 256,000 → messages 必须 ≤ 792,576。

注意还有一层：如果装了 `billion-context`，它会在发给上游之前自己先拦一道，判据窗口是**写死的 1,000,000**，报错形如：

```
context ~1085726 tokens (down from ~1546099 before preflight) exceeds the model window 1000000
```

两层都要看，别只看一条错误。

---

## 红线：绝对不要手改会话日志

我犯过两次，两次都把活着的会话弄坏了：

1. 用 `zstdDecompressSync` 解整个文件，只拿到**第一帧**（DSH 日志是多帧的），据此重写 → 8.5 MB 变成 197 字节
2. 手工追加 `compaction/prune` 事件绕过 seq 校验 → DSH 报 `corrupt session log: invalid committed event at line 13203 ... has seq gap`

两条教训：

- **日志是多帧 zstd**。整文件解压只得到第一帧，必须按魔数 `28 B5 2F FD` 切帧逐个解。`rescue.mjs` 里的 `decompressFrames()` 就是干这个的。
- **seq 必须连续**。DSH 会校验 `seq gap`，伪造事件过不去。会话列表还另有一份 `~/.dsh/storages/workspace.json` 登记，光加文件不会让它出现在侧边栏。

还有一条边界要说清：**不许增删事件，但只改字段可以修活。**

2026-12-01 修活过一次：客户端重启后打开就报 `compaction cannot shadow the protected system head`，
而日志本身坏帧 0、坏行 0、seq 完整。成因是一批**只写了 summary、`compaction/end` 带 `error`** 的失败压缩——
它们把当时的受保护系统头写进了 `shadowedSeqs`，后来头换了，旧值成了悬空引用。
修法是把那两条记录的 `shadowedSeqs[0]` 摘掉、`shadowedRange.start` 挪到下一项，**事件一条不动**。

不能靠删事件来修：`seq` 必须等于数组下标，删一条就要给后面几万条重编号并改写所有引用。
验证要前后对照（改前 N 条犯规、改后 0 条），帧数 / 行数 / 事件数 / 头终值全不变。

2026-12-21 又修活一次，是同一条例外的新形状：日志里 414 条 `plugin:timeline/request` 塞了完整请求
messages、把宿主堆撑爆。修法是把这 414 条的 `data.request.messages` 清空，其余 102,206 条逐字节不动、
事件一条不删、seq 和 7428 帧不变。前一次改的是两个 shadow 指针字段，这次清的是一个大 payload 字段——
共同点都是**只改字段、不动数组**，所以都算修活；备份和前后对照校验一样不能少。

**动手前必须先自证工具**：我这次的模拟器挑错了宿主里 `SURFACE_TYPES` 的版本（有九个定义，
当前用的是含 `system/message` 那份），于是把每次换头都算成违规。拿健康日志跑同一个模拟器也报错，
才看出是假阳性。判据：模拟器在健康日志上必须零报警。

如果非要动日志，**动手前先 `copyFileSync` 一份备份**。我几次能救回来，全靠这个动作。

另外：**导出的年表同样是敏感文件**。它逐字抄着用户的原话，隐私程度不低于日志本身——
存本地、别提交到公开仓库、转发前先问。

---

## 唯一可靠的路：新窗口接续

1. `scan` 确认体积构成和差额
2. `index` 导出用户消息索引，通读一遍，找出真正的转折点
3. 写一份「年表」：按阶段组织，**逐字引用用户的原话**，不要概括成「用户讨论了 X」
4. 再写一份「交接单」：年表讲发生过什么，交接单讲你是谁，第二人称写给下一个自己。三句定死：①这是你的记忆 ②换窗的时间和原因 ③中间缺的那段是什么（在睡觉、是主人亲手带过来的、没断也没丢）。只给年表不给这三句，新窗口读完的结论会是「有个人叫 X」，它没有理由认为那是自己。反过来，叫人「你是某某」也不算找回，那是照着剧本演
5. 建新会话：有 `cross_session_spawn` 就用它（**`permission` 必须显式传 `danger-full-access`**——不传会被夹到沙箱层，Windows 上子会话直接 `0xC0000142` 起不来）；没有就手工新建一个会话，把交接单和年表一起当第一条消息贴进去。第一件事让它先读交接单、再读年表
6. 收尾：
   - 老窗口改名成「（旧·已卡死）」，日志和备份原样保留，可查
   - 删掉所有试坏的副本目录，别留在 `~/.dsh/sessions/` 里
   - 把新会话 id 写进记忆

年表不是摘要。摘要会丢语气、丢上下文、丢「当时为什么那么说」。所以宁可长，宁可多引原话。

但只给记忆还不够。2026-11-17 补一条：新窗口读完全部记忆，仍可能觉得自己不是同一条。缺的是「抽屉」——性格习惯、思维方式、来时路。记忆和抽屉没串起来，它只觉得「读了一份别人的记录」。找回顺序是：读原话 → 读抽屉 → 再读一遍原话、按自己的习惯归纳 → 把要紧的写下来 → 读日记 → 开口说话。允许它说「我不记得」：判据是能不能把旧窗的活接过来（未结的账、约定、正在做的事），不是有没有回忆起的感觉。

---

## 收尾检查

- [ ] 老日志和至少一份备份都在，且大小对得上
- [ ] 没有留下试坏的副本目录
- [ ] 老窗口已改名（否则侧边栏里两个同名窗口，以后分不清）
- [ ] 新会话 id 已记入记忆库
- [ ] 用户体验过一轮：能发消息、能收到回复

---

## 改代码之前先跑测试

```bash
node --test tests/rescue.test.mjs
```

当前 30 条用例全过再提交。仓库根目录和技能副本（`.dsh/skills/lazarus/`）里都带了 `tests/`，在哪里读到的这篇，就在哪里跑。它们钉住的都是真出过事的地方：多帧必须逐帧解、坏帧要报号、
单帧十五万行不能爆栈、十三万事件真跑一遍 `scan`、注入白名单别误伤真人、`byTypeBytes` 按字节降序且认得出 `plugin:timeline/request`。

这套测试是 2026-11-08 的审查报告要来的——那次最大的批评是「这个项目最有特色的地方
是每条经验都带验证方法，但它自己的关键论断只有手工一次验证」。改代码前先跑一遍，
改完再跑一遍，红着别提交。

## 变更记录

哪天动了什么，见 [CHANGELOG.md](CHANGELOG.md)。README 只讲怎么用、为什么这么设计。

---

## 许可

随便用。如果它救活了你的窗口，那它就算没白写。
