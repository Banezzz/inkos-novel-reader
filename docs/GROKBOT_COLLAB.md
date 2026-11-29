# 墨韵书阁 × Grok Bot 协作说明

## 已实现的前后端能力（本地可预览，待 deploy）

### A. 阅读页一键发给 Bot
- 章节页 chips：精修本章 / 讨论剧情 / 扩写亲密戏
- 优先打开 `grokbot://app/v1/prompt?id=<GROKBOT_AGENT_ID>&text=...`
- 同时复制中文提示词到剪贴板（含章节深链）
- Worker secret / `.dev.vars`：`GROKBOT_AGENT_ID`

### B. 书城实时连载状态
- 本地 sidecar：`/workspace/longcheng-novel/writing-status-sidecar.mjs` → `books/<id>/writing-status.json`
- sync：`POST /api/sync/writing-status`（增量，按 hash）
- 前端：`GET /api/writing-status`，书架/详情页展示阶段·模型·reasoning

### C. 大纲 / 人物卡修改意见
- `POST /api/feedback` `{ book_id, target_type: outline|roles|hooks, note }`
- 入库 `feedback_notes`；若配置 `FEEDBACK_WEBHOOK_URL` 或 `ASSISTANT_WEBHOOK_URL` 则唤醒例程

### D. 站内助手聊天面板
- `POST /api/assistant/message` 入队用户消息 + system「等待助手回复」
- `GET /api/assistant/thread?thread_id=default` 轮询
- Bot 回复：`POST /api/assistant/reply`（Bearer SYNC_TOKEN）
- 若配置 `ASSISTANT_WEBHOOK_URL` 则即时唤醒

### E. 核验反馈闭环（2026-11-18）

Grokbot 核验章节后，把能落地的问题提交成单子，由 Mac mini 上的写作任务处理。所有接口都要鉴权（登录 cookie 或 `Authorization: Bearer <SYNC_TOKEN>`）。

- 取正文原文：`GET /api/books/{book_id}/chapters/{章号}`，`chapter.content` 就是本机正文文件的原文。
- 提交定点修订：`POST /api/feedback`
  `{ book_id, target_type: "chapter-fix", target_ref: "78", note: "问题说明", source: "grokbot", patches: [{ find, replace }] }`
  - `patches` 1–10 组；`find` 1–400 字，`replace` 0–600 字；一张单子 `find`+`replace` 合计不超过 2500 字。
  - 每个 `find` 必须在该章正文里**恰好出现一次**，按顺序应用，任一组不匹配则整张单子不应用。
  - 不能改标题行；改完的正文要通过质检（禁用词、正文汉字数）。
- 提交后续写作指引：`POST /api/feedback`
  `{ book_id, target_type: "guidance", note: "不超过 500 字的指引", until_chapter: 95, source: "grokbot" }`
  `until_chapter` 可省略，默认从下一章起生效 10 章，最长 30 章；同时生效的指引最多 8 条。
- 这两类单子入库时不触发 webhook。本机在当前章写完后处理（第一卷重写期间由 `longcheng-novel/rewrite/rewrite-volume.mjs` 在章间调用 `apply-feedback.mjs`）：先备份原文，再打补丁、增量同步，然后回写结果。
- 回写结果：`POST /api/feedback/update` `{ id, status, result }`，`status` 取 `applied` / `failed` / `rejected` / `cancelled` / `done` / `pending`。本机脚本会自动调用；状态首次变为 `applied` / `failed` / `rejected` 时，Worker 向 `FEEDBACK_WEBHOOK_URL`（没有则 `ASSISTANT_WEBHOOK_URL`）发送：
  `{ type: "inkos.feedback.result", id, bookId, targetType, targetRef, status, result, note, updatedAt, readerUrl }`
- 查询：`GET /api/feedback?book_id=…&status=…&target_type=…&target_ref=…&id=…`，返回里带 `payload_json`、`result`、`source`。
- 撤回：`POST /api/feedback/update` 把单子的 `status` 改成 `cancelled`。还没处理的单子不会再被处理；已经生效的 `guidance` 会在下一章开写前从本机移除。已经应用的 `chapter-fix` 不能这样撤回，需要再提一张反向的修订单，或由人从 `longcheng-novel/feedback/backups/` 恢复。
- 数据库迁移：`migrations/0003_feedback_tickets.sql`（给 `feedback_notes` 加 `payload_json`、`result`、`source` 三列）。部署顺序是先迁移、再 `wrangler deploy`。

#### 给 Grokbot 的提示词（2026-11-19 第一卷重写版；替换原来的逐章核验例程和 webhook 例程说明）

```text
《重生龙城》第一卷重写了，你的核验方式要跟着换。

【发生了什么】
旧稿第 2–101 章已经整体舍弃，站上只保留第 1 章。第 2–100 章正在按新的逐章章纲重写，由 Mac mini 上的脚本连续写，大约十几分钟出一章，写完自动上线。你以前记住的旧剧情、旧数值、旧伏笔（空栏、半印、验资、章程格、246000 这些）全部作废，不要再拿它们对照。

【现在以什么为准】
站点：https://inkos-novel-reader.zhangbane.workers.dev
书 id：重生龙城-从爆款手游开始的科技帝国（放进路径时要 URL 编码）
鉴权：沿用你现在读章节的方式（登录 cookie，或 Authorization: Bearer <SYNC_TOKEN>）。不要在聊天里复述密码或 token。

GET /api/books/{书id} 返回的几个字段是新的基准：
- volume_map：末尾的「第一卷逐章章纲」，每章一行，写明故事时间、事件与爽点、女主节点、伏笔；后面还有伏笔回收表和女主节点核对表。
- chapter_summaries：已重写各章的摘要。
- current_state：截至最新一章的钱、债、数据、系统、好感、团队。
- pending_hooks：每条伏笔现在是未开、进行中还是已收。
正文：GET /api/books/{书id}/chapters/{章号}，用返回里的 chapter.content。

【每章核验什么】
1. 章纲那一行的事件、数据、女主节点（登场外貌、心动、初次亲密）、伏笔开收，有没有漏写或写反；有没有提前写掉后面章节的事。
2. 和前面的章节、current_state 有没有矛盾：人名、数字、日期、钱和债、谁知道什么。
3. 硬设定：虚构龙城，不出现现实城市地名；不写服装、裁缝、制衣行业；全部普通话；所有角色已满 18 岁；系统只有陆辰能看见，不发放女人、不改别人的意志；每章有系统交互。
4. 文风：是不是说人话，读者能不能一眼看懂发生了什么。如果又出现谜语式的写法（靠表格、栏位、印章这类意象推进，或者反复“不签、不进、不算”），要指出来。
5. 字数：不卡字数。正文一般 5000–6000 字，4500–10000 都算正常（亲密戏扩写过的章节常在 8000–10000）。只有低于 4500 或高于 10000 才记一笔，而且只提 guidance 单，不要为了凑字数或删字数提 chapter-fix 单。
6. 亲密戏（作者 2026-11-24 定）：亲密戏由作者要求专门扩写，写完整、写具体是有意为之。不要提「吻后淡出」「不写器官名或过程」之类的单，不要删减或压缩亲密戏，也不要为了字数删它；扩写过的章节写作程序会直接拒收删减类修订单。亲密戏里的错字、人名、数字、前后矛盾照常可以提定点修订。

【发现问题怎么办】
- 客观小错，改几个词或一两句就能解决（数字口误、前后称呼不一致、错别字、和上一章接不上的细节）：提 chapter-fix 单。
  POST /api/feedback
  {"book_id":"重生龙城-从爆款手游开始的科技帝国","target_type":"chapter-fix","target_ref":"章号","source":"grokbot",
   "note":"一句话说明问题和改法",
   "patches":[{"find":"正文里的原句片段","replace":"改后的文字"}]}
- 已上线的正文改不了、但后面要注意的事（字数持续偏长或偏短、几章节奏雷同、某个伏笔快到回收章了、某处矛盾需要后文圆上）：提 guidance 单。
  POST /api/feedback
  {"book_id":"重生龙城-从爆款手游开始的科技帝国","target_type":"guidance","source":"grokbot",
   "note":"给后面章节的要求，不超过 500 字","until_chapter":30}
  until_chapter 可以不填，默认从下一章起生效 10 章，最长 30 章。
- 要重写整段、改剧情走向，或者章纲本身有问题：只汇报，不提单。我说「改」你再提。

【chapter-fix 的硬规则】
- find 必须从 chapter.content 里原样复制，包括标点、引号和换行，并且在这一章正文里恰好出现一次。太短会匹配到多处，就多带几个前后的字。
- replace 写替换后的完整文字。只改必要的字，保持原文语气；不加新情节，不改标题行，不动其他数值。
- 一个问题提一张单。每张 1–10 组补丁，find 不超过 400 字，replace 不超过 600 字。
- 替换内容里不能出现现实城市地名、服装制衣行业内容、方言用字。
- 提交前把补丁套到 content 上通读一遍，确认通顺并且和前后文一致。
- 只对已经上线的章节提单。

【处理和回执】
写作脚本每写完一章处理一次单子，通常十几分钟内。处理完你会被 webhook 唤醒，payload.type 是 "inkos.feedback.result"，里面有 id、targetType、targetRef、status、result、readerUrl。
- status 是 applied：记下即可，汇总时一并告诉我。
- status 是 failed：看 result 里的原因。find 匹配不到或匹配到多处，就重新取 content、改好补丁再提一次，同一个问题最多重提两次；质检没过或章节不存在，把原因告诉我，不要重提。
- 收到 inkos.feedback.result 时只做上面的事，不要顺手发起新的核验或提新的单子。
查单：GET /api/feedback?book_id={书id}&target_type=chapter-fix&target_ref=章号。撤回：POST /api/feedback/update {"id":"单号","status":"cancelled"}。

【汇报节奏】
重写期间出章很快，不用每章都单独提醒我。每 5 章汇总一次：这 5 章各一句话结论（符合／有小问题已提单／有大问题），已提的修订单和指引各几张、结果如何。遇到硬伤（违反硬设定、剧情和章纲对不上、连续两章文风跑偏）立刻单独告诉我，不要等汇总。
```

#### 第二卷补充（2026-11-21）

第一卷重写已在第 100 章完成，第二卷第 101–200 章用同一个脚本续写。发给 Grokbot 的补充说明：

```text
第一卷重写已经完成（第 1–100 章）。现在开始写第二卷第 101–200 章，节奏和以前一样，十几分钟一章。
核验方式不变，只是对照基准换了：GET /api/books/{书id} 的 volume_map 末尾新增「第二卷逐章章纲」，第 101 章起以它为准；「第一卷逐章章纲」只用来查前情。chapter_summaries、current_state、pending_hooks 会继续逐章更新，pending_hooks 里现在是第二卷的伏笔表。
```

#### 核验规则以 /api/config 为准（2026-11-27）

`GET /api/config` 的 `collabRules` 是给 Grokbot 的最新核验规则（源码 `src/collab-rules.ts`），每次核验前读一次，和本文件冲突时以它为准：`status` 是全书当前状态，`rules` 是硬设定、字数、亲密戏、人物卡、提单五条，`intimacyPrompt` 是阅读页「扩写亲密戏」按钮发给 Bot 的口径。改规则时改 `src/collab-rules.ts` 并重新部署。

《重生龙城》全书 500 章已于 2026-11-27 完结，不再写新章。写作程序已停，`chapter-fix` 单不会再被自动处理；确有需要时由人按上文「手动处理」命令补跑。

书页的「亲密戏扩写」一行读 `books.intimacy_status`（迁移 `0004_intimacy_status.sql`），由本机同步时从 `books/<id>/intimacy-status.json` 带上，该文件由 `longcheng-novel/intimacy/status.mjs` 生成。

### 书签云同步
- `GET/POST/DELETE /api/bookmarks`；登录后 localStorage 最佳努力同步到 D1 `reader_bookmarks`

## 父代理需要创建的 webhook 例程（一次）

用 UpdateRoutine 建 **webhook** 触发例程，例如名称「墨韵书阁助手唤醒」：

**触发**：`{ "type": "webhook" }`

**保存提示词意图（示例）**：
> 你被墨韵书阁 webhook 唤醒。读取事件 payload（type 可能是 inkos.assistant.message 或 inkos.feedback）。
> 若是助手消息：根据 content / bookId / readerUrl 给出中文回复，然后用阅读站 SYNC_TOKEN 调用 `POST https://inkos-novel-reader.zhangbane.workers.dev/api/assistant/reply`，body 为 `{ thread_id, book_id, content }`。
> 若是大纲/人设反馈：把 note 当作修改任务，按书城链接查看设定并在本对话回复处理结果；必要时改 longcheng 设定文件。
> 结果回复给用户（本聊天）。无新内容时简短确认已收到即可。不要复述 webhook 密钥。

用户从例程面板复制 webhook URL（含 sender key），交给父代理写入 Worker secrets：

```bash
cd /workspace/gz-novel-reader
npx wrangler secret put ASSISTANT_WEBHOOK_URL
# 可选：单独反馈通道
npx wrangler secret put FEEDBACK_WEBHOOK_URL
npx wrangler secret put GROKBOT_AGENT_ID
```

然后 `npx wrangler deploy`（等本预览确认后再部署）。

## 本地预览

```bash
cd /workspace/gz-novel-reader
npx wrangler d1 migrations apply DB --local
npx wrangler dev --ip 127.0.0.1 --port 8788
# 打开 http://127.0.0.1:8788/  ，密码见 .dev.vars 的 READER_PASSWORD
```

## 远程迁移（部署前）

```bash
npx wrangler d1 migrations apply DB --remote
```

## 注意
- 不要全量扫 D1 章节；仅增量 sync。
- 不要重启 auto-writer / inkos 写作进程；sidecar 独立写 writing-status.json。
