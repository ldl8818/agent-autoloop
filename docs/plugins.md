# 写插件

先看 [README 的内置插件目录](../README.md#插件体系四个方向都能自由替换)选择已有实现；需要扩展时，从下面三个可运行的最小模板开始，替换业务部分：

| 模板                                                       | 已经演示了什么                                             | 你要替换什么                   |
| ---------------------------------------------------------- | ---------------------------------------------------------- | ------------------------------ |
| [Agent 模板](../examples/plugins/hello-agent/agent.ts)     | 用 `printf` 模拟执行，读取输出、会话编号和「收下了提示词」 | 新 Agent 的启动命令和输出解析  |
| [通道模板](../examples/plugins/hello-channel/channel.ts)   | 领卡片、写到文件、报告送达；通过命令行回答                 | 目标平台的发送、更新和回答回调 |
| [事件插件模板](../examples/plugins/hello-source/source.ts) | 验证 HMAC-SHA256 签名，把模拟订单转换成事件                | 业务系统的验签方式和字段映射   |

事件插件、接单程序、通道和命令行共用同一套 HTTP + JSON 接口。只用 Shell 接协议，可以看 [接单脚本](../examples/worker.sh) 和 [通道脚本](../examples/channel.sh)：设置中台地址与密钥后运行，需要 `curl`、`jq`。它们适合演示短任务；长任务使用内置接单程序的心跳、停止和恢复能力。

页面、脚本这类本人的客户端要读轮次和事件，用本人密钥请求 `GET /v1/state`、`GET /v1/runs`（可用 `rule` 和 `before` 分页筛选）、`GET /v1/runs/<编号>/why` 和 `GET /v1/stream`（见[协议](protocol.md)），或者用 `agent-autoloop mcp`。不要直接打开 `hub.db`：它是中台的内部存储，表和索引会随版本变化，启动时可能从日志重建；查询顺序只按中台自己的查询调过，别的查询可能慢到把中台卡住。

一个插件就是一个目录，入口为 `agent.ts`、`channel.ts` 或 `source.ts`。只用 `node:` 模块和自己目录里的文件，类型在插件里声明；不要相对引用引擎源码：装在 `~/.agent-autoloop/plugins/` 的插件，相对路径到不了引擎。内置插件和引擎放在一起发布，才能直接引 `worker/agents.ts` 里的 `findProgram`、`tail` 这些小工具，引擎不反过来引插件。

用 `agent-autoloop add <git 地址>` 安装到 `~/.agent-autoloop/plugins/<仓库名>`，也接受本地 Git 仓库。插件名就是那个目录名：仓库名转成小写，只能用小写字母、数字和 `-`，别的名字会被拒绝，并说出它算出来的名字；规则的 `use` 和来源的 `adapter` 都写这个名字。它只克隆，不装依赖、不跑安装脚本、不自动更新。加载时会执行插件，安装目录的同名插件优先。

## 先跑起来

在引擎目录运行这条命令：它把三个例子分别装进临时中台，实际走完验签、派活、运行、通知和报告，退出后清理。

```bash
node --disable-warning=ExperimentalWarning --test --test-name-pattern='agent-autoloop add' tests/example-plugins.test.ts
```

## Agent 插件

从 [hello-agent/agent.ts](../examples/plugins/hello-agent/agent.ts) 开始。它用 `printf` 代替模型，克隆到别处也能运行。收下提示词和结束时各打一行，`read` 从第一行就知道这一轮接上了原会话，第二行是它的最后一条消息。

| 导出对象的方法               | 作用                                                                                                                          |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `command(turn)`              | 返回命令参数数组；参数不作为 shell 代码执行                                                                                   |
| `read(stdout, code, stderr)` | 返回 `text`、`session`、`usage`、`sessionUsage`、`error`、`limitedUntil`、`finished`、`started`；运行中 `code` 为 `null`      |
| `link(session)`              | 可选，打开这个会话的链接。回执写错时，`read` 返回了 `session` 的插件都只重写回执，和有没有链接无关                            |
| `check(program)`             | 可选，`doctor` 问它这个 Agent 现在能不能用：能用返回 `null`，否则返回下一步怎么做。参数是规则里给它写的 `program`，没写就不传 |

`turn` 一定有的是 `prompt`、`session`、`resume`、`cwd`、`access`、`contextFile`、`folder`，另外五个只有规则里给这个 Agent 写了才有：`model`、`effort`、`tier`、`command`、`program`。`resume` 是这一轮要接回的原会话，新开一轮时是 `null`。`contextFile` 是资料文件，受限 CLI 需要允许读取 `folder`。`program` 是内置插件换成的启动程序，第三方插件用不上，收下也可以不理。`tier` 是服务档位，用的是那个 CLI 自己的叫法，现在只有内置的 Codex 插件用它（传成 App Server 的 `serviceTier`，`priority` 就是 Codex 应用里的 Fast），别的插件收下不理。那五个都按「可能没有」来读，内置插件就是这么写的：`...(turn.model ? ["--model", turn.model] : [])`、`turn.command ?? []`。`read` 要能处理未写完的输出，CLI 真正完成后才返回 `text`。报了 `finished` 后，CLI 自行退出时 `read` 仍会收到实际退出码。过了 30 秒还没退出，接单程序会停掉它，最后一次调用 `read` 时传入退出码 0。`read` 抛错或什么也不返回时，还在跑的接着跑，结束后这一轮算没跑成，留在原会话重派。

CLI 因为用量到了上限（订阅额度、限流窗口）没跑成时，和 `error` 一起返回 `limitedUntil`：它能再干活的时间，带时区的 ISO 文字。接单程序把它随 `failed` 交给中台，中台到这个时间前不再派活给这个 Agent，排着的事件到点接着派，也不为它开新会话重试；规则里给这个 Agent 写了 `fallback` 的，这期间活交给替补。时间写错的不交。内置的 Claude Code 插件读 `api_error` 为 `usage_limit_reached` 的结果，时间取它之前 `rate_limit_event` 里的 `resetsAt`，没有就按一小时后。内置的 Codex 插件读“You’ve hit your usage limit … try again at …”里的时间：Codex 按本机时区写，当天的只写钟点，没写时间按一小时后。

支持 `resume` 的插件，从 Agent 收下提示词起都要返回 `started: true`，包括运行中和出错之后。否则干到一半断了，也会被当成会话接不上，开新会话把业务重做一遍。返回了 `session` 就要按 `turn.resume` 接回原会话：没跑成的重派和写错回执的重写都靠它；接不回去的 CLI 不要返回 `session`。

`usage` 是这次启动用掉的量。`input` 算全部输入，`cached` 是其中从缓存读的部分；CLI 报的输入不含缓存时（Claude Code、DSH 就是这样），插件把缓存读写加回 `input`，各家才能放在一起比。有的 CLI 只给整个会话累计到现在的数（Codex 的 Token、Claude Code 的费用），这几项放进 `sessionUsage`，同时要返回 `session`。接单程序启动前记下这个会话上次的累计值，结束后相减，和 `usage` 合起来上报；这些记录放在 `~/.agent-autoloop/worker/usage/`，接单程序中途重启也不会多算。

### Codex 会话标题

内置 Codex 插件将任务的原生标题统一为 `autoloop-中文模块名｜持续目标`。模块和目标沿用本机现有的会话命名规则，由执行任务的 Agent 根据业务内容概括；不使用规则 ID、工作区名或卡片编号代替。已有正确中文标题保持稳定，重复命名不叠加前缀。

取得会话编号后，插件先通过本轮 App Server 连接检查原标题；原标题或可信显示标题含中文模块和目标时，规范前缀与分隔符并读回。缺少可用中文标题时，不把内部标识写成正式标题；提示 Agent 在本轮最终答复后附上单行内容的 `autoloop-title` 代码块。宿主在转交中台输出和保存业务回执前剥离该标题块，保留原业务正文和回执；原生聊天历史仍保存模型原文。宿主校验两段中文标题后，通过现有连接调用原生 `thread/read` 和 `thread/name/set` 并读回。只读任务无需在沙箱内建立连接，不扩大业务权限。业务结果与标题先保存，命名失败可在结果重放时单独补写，不重新提交业务；取消控制不触发命名。不批量修改历史会话，原任务下一轮自然执行时处理标题。

`turn.title` 是接单程序从可信规则解析的显示标题；其他 Agent 插件可忽略，不改变现有协议。

### Codex 原会话续接

Codex 新任务和原会话接续均通过官方 `app-server proxy` 接入桌面使用的同一 App Server。新任务调用 `thread/start` 并保存编号，再提交工作；已有任务调用 `thread/resume`，沿同一个 `threadId` 接续。原会话空闲就继续；正在执行就保留回答，收到空闲通知后继续，不另开会话。服务不可用时保留任务及错误，不回退到独立 `codex exec`。

每轮显式传入可信规则的目录和权限；`full` 对应 `danger-full-access`，审批策略始终为 `never`，模型、推理强度和服务档位沿规则。`never` 不会突破 `read`、`edit` 的沙箱限制。是否批准业务由原卡片及规则决定，已有批准不因重试失效，技术权限不扩大业务范围。Claude Code 的启动、权限映射和接续保持原样。

提交前保存请求标识，断线后按原轮次读回，不能确认结果时不重新提交；已完成的回答保存在本机 `worker/codex/`，没有新输入，且没有需要继续处理的已确认失败时，重复启动只重交原回执。已确认的业务失败按中台重试次数续接，可信包装器的验证失败按验证代次续接；都保留原请求和会话身份，取消仍指向当前轮次。失败等待期间合并的新输入按不可变事件编号识别，旧结果读回后只处理剩余工作和新增输入，不能静默结清新请求；断线时仍在跑的原轮次完成后也照此核对，续接时要求合并原轮次的结果和回执。旧格式记录缺少输入身份时，先核对此前轮次的资料；证据不足保留结果与待办，不猜测新旧输入。新会话创建成功后先保存编号，未知的创建结果保留记录；停止只中断本次拥有的轮次。旧版共享接续记录仍可用于升级后的读回和停止。

连接使用随机能力地址保护的一次性本机转接，不增加常驻服务，不删除会话锁，也不重启桌面应用。运行机需有支持该协议的 Codex 和正在运行的官方 App Server；Mac Mini 的0.169.0已验证，其他设备与平台须各自验收。实现依据是 [Codex App Server](https://learn.chatgpt.com/docs/app-server)，接口以本机 CLI 生成的 schema 为准。

### 项目执行包装

可信 Agent 配置可写 `wrapper`，用于在完整的适配器命令前后准备项目和核验结果；接单程序以参数数组调用 `wrapper <适配器程序> <参数…>`，包装器负责执行收到的命令并保留退出码、会话及结果事件。停止控制直接使用适配器，不重跑项目准备或交付。事件正文与卡片回答不能指定包装器。

`program` 仍指定 CLI 程序或透明转发脚本。Codex 的该程序必须支持 `app-server proxy` 与 `login status`；在代理进程里设置变量不会改变已运行服务的模型凭据或工具环境。需要执行前后处理的 Codex 脚本改用 `wrapper`，不要包在二进制代理通道外。该字段可选，不改变未配置它的 Agent；旧版本不识别 `wrapper`，先升级中台和接单程序，再启用配置。

`turn.requestId` 是接单程序给同一轮及回执重写分别提供的稳定标识，重派不改变它。插件在本地进程之外仍有任务时，`read` 返回 `external: true`；确认该任务结束后才返回 `false`。停止和超时都必须确认外部任务已经结束。暂时无法确认时，接单程序保留记录、不提交结束回执，也不占本地执行额度；接单程序把 `external` 报给中台，中台沿用租约机制标记结果未知并通知本人：其他事项照常处理，同组同一事项等结果回来或本人停掉这一轮才再派。已启动的轮次遇到插件加载失败时同样保留记录，不按失败交回。可选的 `cancel(turn)` 只生成停止控制命令，恢复后继续确认原轮次，不能提交业务提示词。确认后，本人停止按 `cancelled` 结案，超时仍按 `failed` 交回。旧插件不受影响，HTTP 协议只多了 `started` 的可选字段 `external`。

没有记录的续接（换了电脑、升级前就有的会话）或累计值变小时，这几项这次不报，不猜；下一次续接恢复正常。其他程序在同一个会话里用掉的量分不出来，比如本人打开链接接着聊，会算进下一次续接。CLI 改成只报单次时，插件要把这几项改回 `usage`，不要靠数字大小去猜。

在规则里选择这个插件：

```json
{ "name": "Hello", "worker": "my-computer", "use": "hello-agent", "access": "read" }
```

Codex 的 Windows elevated 沙箱使用专用账号；插件给该账号组增加本轮 `context.json` 的读权限，不更改账号或沙箱模式。Codex 自己也会给用户目录下的文件夹（含数据目录）加这个账号组的读权限，见 [SECURITY](../SECURITY.md)。

Windows 原生运行支持 `.exe`/`.com`、PowerShell `.ps1` 和 npm 生成的 `.cmd` 包装（直接执行其 JS 入口或 `.exe`，保留中文、多行及引号）。只写程序名时，`init --command` 和接单程序都按 PATH 和 PATHEXT 查找，跳过同名的 `.bat` 继续找。明确指定的 `.bat` 和其他 `.cmd` 不作为 shell 源码启动，请用可执行程序或 `node script.js`。Unix 沿用登录 shell 查找命令，内置 Agent 插件（如 Claude Code、Codex）找不到程序时再看交互式 shell 的 PATH（`~/.zshrc`、`~/.bashrc` 里加的目录），`--command` 写的程序要在登录 shell 的 PATH 上或写完整路径。Agent 自己也必须支持当前系统。文中的 shell、curl/jq 教程在 Unix 或 WSL 运行。

只需要打印最后一条消息时，用内置 `command` 加参数数组即可，不必写插件。参数里可以用 `{prompt}`、`{model}`、`{effort}`、`{cwd}`、`{context}`，每个参数只替换一轮，替换进去的提示词原样传给程序：提示词里写着 `{cwd}` 或 `$&`，到程序那边也还是这几个字，不会被再替换一次。每个 Agent 进程（包括内置插件配的 `program` 脚本）都能读到环境变量 `AGENT_AUTOLOOP_CONTEXT`（资料文件）和 `AGENT_AUTOLOOP_RUN`（第几轮）。同一轮重试、重写回执时编号不变；回答和到期的复查是新的一轮，编号不同。

DeepSeek Harness 有内置 `dsh` 插件，规则里写 `use: "dsh"`，要 0.2.2 或更新，`agent-autoloop doctor` 会查。现在 npm 的 `latest` 还是旧版，要这样装：`npm install -g @deepseek-ai/dsh@next --allow-scripts=koffi,node-pty,@deepseek-ai/dsh-subprocess-local`。新版 npm 默认不跑依赖的安装脚本，不放行这三个包，装完看着正常，一跑才出错。从旧版升上来的，0.2.2 可能读不到 `~/.dsh/.credentials.yaml` 里的 `refs`，报 `MISSING_CREDENTIAL`：把密钥放进环境变量，Linux 的系统服务放 `~/.config/environment.d/*.conf`。只上报 Token，不上报费用。有用户在 WSL2 上用 0.2.2-rc.1 和第三方 OpenAI 兼容服务实测跑通了问答、用量和 `resume`。它以 `dsh headless --json` 跑一轮，从 `session` 事件拿会话编号，用 `--session-id` 续接，把 `step_end` 的用量汇总为 Token，`final` 事件才算跑完；一轮的输出超过约 1 MiB 时，接单程序只把开头和结尾交给插件读，中间步骤的用量不会计入，这一轮的 Token 会少算；`access` 每次都映射成 `--permission-mode`，要人批准的调用用 `--approval-policy never` 直接拒绝。规则里的 `model`、`effort` 不起作用，用 DSH 自己的配置。没有可打开的桌面会话链接。DSH 默认把会话日志上传给 DeepSeek，见[它的说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/cli/reference/README.md)。

ZCode 有内置 `zcode` 插件，规则里写 `use: "zcode"`。它启动随桌面版安装的 CLI，跑 `zcode -p … --json`，一轮结束后打印一个 JSON 对象：从 `sessionId` 取会话编号，`response` 是最后一条消息，`usage` 里的 `inputTokens`、`outputTokens`、`cacheReadTokens` 是这一轮的 Token；下一轮用 `--resume sess_…` 续接。`access` 映射成它自己的模式：`read`→`plan`、`edit`→`edit`、`full`→`yolo`。Windows 上的 CLI 是 `.cjs` 包，Agent 写 `"program": "路径\\zcode.cjs"`，插件会用 node 启动它；写一个别的可执行文件也可以。规则里的 `model`、`effort` 不起作用，模型和提供方由 ZCode 自己的配置决定；CLI 用 `-p` 返回空时，先在 ZCode 里换一个能用的提供方。只上报 Token，不上报费用；没有可打开的桌面会话链接。

### 浏览器接入

浏览器工具装在运行 Agent 的电脑上，由该 CLI 的工具配置或项目 Skill 提供。Codex 插件使用桌面共用的 App Server；可以使用它已配置的 [MCP 工具](https://developers.openai.com/codex/mcp/)，不能只凭桌面应用能打开网页就认定后台也能访问同一浏览器。

Claude 委托 Codex 的完整规则、Skill 和参数调用脚本见[浏览器交接模板](../examples/recipes/browser-handoff/README.md)。入口命令、目标与允许操作由本人配置；网页助手返回证据和会话编号，主任务负责业务与回执。

已有专用浏览器入口时，在规则的 `prompt` 或 `skill` 写明实际命令、会话接续方式和允许的操作。只交网页步骤，返回看到的内容、操作结果和阻塞原因；主任务负责业务和中台回执。浏览器入口不是必装组件，中台不捆绑某台电脑的脚本，也不自动修改 CLI 的工具配置。

需要网页验收的任务，要用同一后台启动方式实际打开目标页面，核对内容并接续一次会话。缺少可用入口或需要本人恢复连接、登录、验证时，保留未验收项，用现有 `ask` 等待恢复；不要写“没跑成”触发重派，也不能把 HTTP 查询当作已经完成网页验收。

## 通道插件

从 [hello-channel/channel.ts](../examples/plugins/hello-channel/channel.ts) 开始。它把卡片写进文件，用命令行回答。

默认导出异步函数，参数是 `{ hub, options, log, signal }`；`options` 来自 `config.json`，不含中台密钥。

| 调用                                  | 作用                                      |
| ------------------------------------- | ----------------------------------------- |
| `hub.nextCard(50)`                    | 长轮询领卡片，没卡片返回 `{ card: null }` |
| `hub.delivered(id, version, ref)`     | 报告送达，保存外部消息编号                |
| `hub.failed(id, version, error)`      | 报告发送失败                              |
| `hub.answer(id, { choice, by, ref })` | 转交回答；核对回答人和原消息              |

`ref` 为空就发新消息，有值就更新原消息；不能更新时只报告。没报告的卡片一分钟后重派。`signal` 中止时退出；函数在此之前返回或抛错，都记日志并在 30 秒后重启，所以它要一直运行。插件和中台在同一个进程里：没接住的错误只记日志，不让中台退出。

在 `rules.json` 登记通道、用 `agent-autoloop key new channel cards` 取密钥，再把下面这项放进 `config.json` 的 `channels`，重启中台：

```json
{ "cards": { "use": "hello-channel", "key": "通道密钥", "file": "/tmp/cards.txt" } }
```

能收回调的通道要在规则里设置 `answerers`，没设时通道里谁都能回答，`doctor` 会提醒；只能发文字的通道设置 `links: true`，发送 `card.link`。拿到链接的人能回答这张卡片。

通道和中台共用一个 Node 进程，外部调用应异步等待。内置飞书通道的用户查询、发送和更新均异步调用 CLI，发送期间中台仍能接收事件和心跳。

### 飞书本地展示

本地飞书插件可调用安装快照的 `withPresentation(context, present)`。通道把原卡及当前样式的渲染函数交给 `present(card, render)`。本地插件可用渲染副本提供来源名、回调偏移和文字框可见性，也可整理返回的消息结构。保持原卡编号、版本和消息引用。通道沿用原投递、重试和回调检查。某张卡的展示处理失败时，通道报告该卡的失败，继续处理其他卡片。

## 事件插件

从 [hello-source/source.ts](../examples/plugins/hello-source/source.ts) 开始。它检查 `x-shop-signature` 中的 HMAC-SHA256，再把订单变成事件。

默认导出同步函数，参数为 `{ headers, body, secret }`。先验签，再解析原文；必须返回事件数组，无事明确返回 `[]`，拒绝请求就抛异常，中台回 401；原文不是 JSON（`JSON.parse` 抛出的 `SyntaxError`）回 400。不要返回 Promise、单个事件或其他值：中台会把它当作插件错误，不会用成功的空回执吞掉 Webhook。事件插件只翻译，不发请求。

在 `rules.json` 登记来源：

```json
{ "shop": { "name": "商店", "adapter": "hello-source" } }
```

请求地址是 `/v1/in/shop`；秘密放在 `secrets.env` 的 `AGENT_AUTOLOOP_SECRET_SHOP`（来源名转大写，`-` 换成 `_`；改完重启中台），不写进规则。事件必须有稳定的 `id` 和合法的 `type`，可带 `subject`、`summary`、`detail`、`link`，上限见[协议](protocol.md#来源把世界变成事件)。

来源能直接发标准 JSON 时不必写插件，用来源密钥调用 `POST /v1/events` 即可，之后用同一把密钥 `GET /v1/events/<编号>` 查它做到哪了（见[协议](protocol.md#来源把世界变成事件)）。

## access 实际能做什么

`access` 由插件翻译，不是中台提供的系统沙箱。以下是未额外放宽本机权限时的行为。

| 插件             | `read`                                                           | `edit`                                                                       | `full`                                                 |
| ---------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------ |
| Codex            | `read-only`：能跑 shell，不能写文件，命令默认不能联网            | `workspace-write`：能跑 shell、写工作目录和临时目录，命令默认不能联网        | `danger-full-access`：能写文件、跑 shell、联网，无审批 |
| Claude Code      | `plan`：能读文件和运行只读命令；其他命令取决于自动审批及本机规则 | `acceptEdits`：再允许目录内文件编辑和常见文件操作；任意 shell 或联网仍需放行 | `bypassPermissions`：跳过工具审批，没有额外系统隔离    |
| DeepSeek Harness | `read-only`：不能写文件，读文件和联网不受限                      | `workspace-write`：命令和文件改动限于工作目录和临时目录，读文件和联网不受限  | `danger-full-access`：不受限制                         |
| ZCode            | `plan`：只读规划，不写文件                                       | `edit`：自动应用编辑，shell 命令直接执行                                     | `yolo`：不审批，不受限制                               |
| ACP              | Agent 来问时，同意读和搜索                                       | 再同意工作目录内的编辑                                                       | 同意它来问的所有操作                                   |

Codex 的三个档位已用插件命令实跑；ZCode 已用真实 CLI 跑通 `edit` 模式、提问和回答后的会话续接，`plan`、`yolo` 按它的 `--mode` 说明整理；DeepSeek Harness 和 Claude Code 分别依据 [DSH 文档](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/cli/reference/README.md)和[官方权限说明](https://code.claude.com/docs/en/permission-modes)整理，没有调用模型实跑。Codex 的命令网络限制与托管搜索、MCP 不是同一个边界，详见[官方沙箱说明](https://learn.chatgpt.com/docs/agent-approvals-security)。用户的 CLI 配置可能改变上述能力；`read` 也不代表读不到本机密钥。

ACP 的 `access` 只管 Agent 主动来问的操作。规范允许 Agent 不询问就执行，这种操作 `access` 拦不住，要用 Agent 自己的模式限制，比如 `command` 里写 `env INITIAL_AGENT_MODE=read-only …`。ACP Agent 在新开或接回的会话里列出可选模型（`models`）或模型、思考深度选项（`configOptions` 里 `category` 为 `model`、`thought_level` 的）时，桥接按 `model`、`effort` 选好再发提示词。切换模型时，Agent 如果返回了新的 `configOptions`，桥接就按新列表选思考深度，否则沿用原列表。写了它没列出的，这一轮报错并列出可选的，不拿别的模型跑。什么都不列出的 Agent 里这两项照旧不生效，`tier` 也不生效，要在 Agent 自己那边设置。

场景模板据此选权限：早报用 `edit` 写本地文件，issue 用 `edit` 改代码并让固定脚本联网取正文，告警用 `read` 看代码和事件附带的调用栈。反馈处理、飞书摘要和邮件分诊用 `edit`，网站排查用 `read`；固定巡检、飞书读取和邮箱读取脚本负责联网，摘要与分诊 Agent 只读完整快照。`command` 和固定脚本以本机账号运行，不受 `access` 约束。

## 一致性测试

在引擎目录运行协议的现有 HTTP 检查，全部使用临时数据和随机端口：

```bash
node --disable-warning=ExperimentalWarning --test tests/conformance.test.ts
```

检查其他中台实现时，用 `agent-autoloop conformance <测试地址> --config <测试凭据文件>`，文件格式见[协议](protocol.md#一致性和复现)。它会写事件和卡片，只对专用测试中台运行。

插件本身的完整接入测试见 [tests/example-plugins.test.ts](../tests/example-plugins.test.ts)。用其他语言写独立进程也可以，参考 [curl/jq 通道](../examples/channel.sh)和[接单程序](../examples/worker.sh)。
