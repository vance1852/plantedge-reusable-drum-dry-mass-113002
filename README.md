# 周转桶净空凭据与跨点剩余物料退收

多个供货点共用可回收周转桶（只承装合成惰性试样）。退桶毛重含可换内胆与少量留底；
同一桶更换内胆会改变空桶区间；同一桶可能被退收区两处站点同时看见。本仓库在既有
资料读取与 TCP 回环入口之上，用 Node.js（仅标准库，ESM）实现了实际退收业务：

- 把**称台合秤组、带标签独立小秤、桶标签/内胆实读扫描、内胆装脱、卸出承接量、
  下一站实收证据**接入同一事件台账；
- 用闭区间约束传播求解每只桶当前剩余物料的**可靠区间**，不做“把余量全分给最轻桶”
  的单点猜测，也不允许用较晚代次的空重回套早先秤值；
- 分派必须同时通过三闸：**净空（保守上界 ≤ 订单 maxResidue）∧ 内胆相容 ∧
  桶当前代次的实际可交权（有效接管/退收登记且无未决跨站冲突）**；
- 同一桶当前代次至多一个有效分派/送用持有；旧桶代次的迟到补记录由代次栅栏隔离，
  服务重开重放后也不能冲掉在用分派；
- 工位槽位与内胆适配同时校验；支持转适配倒空站、为可证空桶先持有送用请求、
  对影响两个订单的组合发起再称；
- 只见倒空命令时只登记待执行持有，**份额与物权保留**；实卸份额与实收证据齐备后才
  走守恒与接管；所有设备记录与班长命令写入 JSONL 日志，可重开重建。

## 快速核对

```sh
node --test          # 全部 33 个测试（含原有输入/回环测试与新增业务测试）
npm test             # 同上
node src/lead.mjs demo     # 端到端本地联调剧本：真实 TCP 回放 wire.json + 班长办理 + 重启 + 后续证据
node src/lead.mjs board    # 只读回放 fixtures/records.json，打印班长台位看板（--json 输出快照）
node input.mjs             # 原有资料读取摘要（SHA-256 清单校验）
```

`demo` 会在临时目录建立 JSONL 状态，跑完打印初始看板、最终看板与 31 项不变量自检，
全部通过时退出码 0。

## 班长命令（持久状态目录，默认 `.runtime/workshop`）

```sh
node src/lead.mjs board [--state DIR] [--json] [--wire]
node src/lead.mjs assign <order> <drum> [--state DIR]          # 三闸通过后分派（Q→A 等）
node src/lead.mjs hold-send <order> <drum> [--state DIR]       # 先持有可证空桶的送用请求
node src/lead.mjs route <drum> <station> [--state DIR]        # 转有适配的倒空站（预留槽位）
node src/lead.mjs reweigh [--drums A,B] [--cycle 3] [--state DIR]
node src/lead.mjs ack <ref> [--state DIR]                      # 知悉隔离的旧代次记录
node src/lead.mjs cancel-assignment <order> [--state DIR]
node src/lead.mjs replay-wire [--state DIR]                    # 经两次回环 TCP 回放 fixtures/wire.json
node src/lead.mjs serve [--port 8787] [--state DIR]           # 本地 HTTP 控制面
```

HTTP 接口（`src/server.mjs`，默认 `127.0.0.1:8787`）：

| 方法/路径 | 作用 |
| --- | --- |
| `GET /api/health` | 健康与 seq |
| `GET /api/state` | 完整看板快照（余料账、三闸评估、台位、阻塞、流水） |
| `GET /api/ledger` | 余料账 |
| `GET /api/eligible` | 当前三闸通过且未被独占的 `订单←桶` |
| `POST /api/ingest` | `{record}` 或 `{records:[...]}` 投递设备记录 |
| `POST /api/command` | `{name:'assign'|'hold-send'|'route'|'reweigh'|'ack'|..., args}` |
| `POST /api/wire-replay` | 回环 TCP 回放 `fixtures/wire.json` 并归约 |

不合格操作返回 `409` 与稳定错误码：`NOT_ELIGIBLE`、`DRUM_ALREADY_CLAIMED`、
`ORDER_ALREADY_ASSIGNED`、`STATION_FULL`、`ADAPTER_MISMATCH`、`CUSTODY_CONFLICT` 等。

## 夹具数据对应的业务结论

`fixtures/records.json`（字节受 `manifest.json` SHA-256 锁定，程序不修改原件）：

- 桶 **A**：当前 rev2 / 内胆 X / 空桶区间 `[5,6]`；cycle 2 与 B 同组合秤总重 `[12,13]`，
  独立小秤给出 B 毛重 `5` ⇒ A 毛重约束 `[7,8]`，称时余料 `[1,3]`；W 实卸承接份额 `2`
  （`drain.residue=[2,2]`）并 `arrived w-1` ⇒ 守恒后 A 当前余料 **`[0,1]`**。
- 桶 **B**：rev1 / 内胆 Y / 空桶区间 `[4,5]`；带标签小秤毛重 `5` ⇒ 余料 **`[0,1]`**。
- 订单 **Q**（X，`maxResidue=1`）：A 三闸全过（保守上界 1 ≤ 1、X 相容、W 实际接管）
  ⇒ **Q←A 可办**。
- 订单 **R**（Y，`maxResidue=0`）：B 内胆相容但余料上界 1 > 0 且无到站实收
  ⇒ **阻塞**；路径：班长 `route B W`（W 适配 Y；需先由 Q 分派释放 W 唯一槽位）→
  接入 B 的 `received/drain[1]/arrived` 证据 → 守恒得 B `[0,0]` → `hold-send R B`
  → `assign R B`。
- S 站那条 `arrived A rev1 intake s-0 receivedLate` 是**旧桶代次补记录**：
  被栅栏隔离进 `stale`/阻塞清单，不建立 A#1 接管、不改 A 当前 rev2、不影响 Q→A 分派；
  重开服务后再投递同类补记录同样被挡。

`src/demo.mjs` 把上述完整路径（含第三次重开）做成可执行自检剧本。

## 模块结构

| 文件 | 职责 |
| --- | --- |
| `input.mjs` | 原有资料读取与 SHA-256 清单核对（未改语义） |
| `src/interval.mjs` | 闭区间算术与小约束网络（可靠传播、矛盾检测） |
| `src/reconcile.mjs` | 代次绑定、合秤组分解、独立秤约束、卸出守恒；输出每桶余料区间与净空闸 |
| `src/engine.mjs` | `Workshop` 事件归约、代次栅栏、三闸评估、分派/送用/路由/再称命令、台位槽、份额台账、看板快照 |
| `src/journal.mjs` | JSONL 追加日志与内存日志（重放重建） |
| `src/wire.mjs` | TCP 分片/NDJSON 分帧、`wire.json` 两连接回环回放、通用记录 TCP 推送 |
| `src/report.mjs` | 班长中文看板文本渲染 |
| `src/demo.mjs` | 端到端联调剧本与不变量自检 |
| `src/server.mjs` | 本地 HTTP 控制面（纯 `node:http`） |
| `src/lead.mjs` | 班长 CLI |
| `*.test.mjs`（根目录） | `node:test` 套件：求解器、业务不变量、TCP 接线、重启、CLI、HTTP |

## 设备记录约定

所有重量/份额字段都是**实秤闭区间** `[lo, hi]`。接入的 `kind`：

- `total`：实际同称量组 `{cycle, drums:[...], gross:[lo,hi]}`（合秤组总重）；
- `gross`：带标签独立小秤读数 `{drum, cycle?, gross:[lo,hi], rev?}`；
- `liner-read` / `liner-install` / `liner-change`：桶标签与内胆实读/装脱
  `{drum?|device, rev, liner, tare?}`；`liner-remove` 标记当前内胆已脱；
- `received`：退收区/站点收货登记（弱 presence：目击进入）；
- `drain`：**实卸到独立承接处的份额** `{drum, rev, residue:[lo,hi], receiver?}`（README 交换约定）；
- `drain-command`（或 `drain-order`）：只有倒空命令，`amount?` 为意图份额，不进守恒求解；
- `arrived`：下一站实际接管/实收 `{drum, rev, intake, receivedLate?}`；
- `clear-claim`：站点自报“净空结论”，只存档，**不参与三闸**（结论必须由原始证据重算）。

TCP 报文为 `{channel, session, record}` 信封的换行分隔 JSON；分片边界无消息含义，
按字节流分帧。`fixtures/wire.json` 含两次 TCP 连接的十六进制分片，测试只用回环地址重传字节。

## 不变量与测试映射

- 区间求解与“不独吞最轻桶/不回套旧代次”：`reconcile.test.mjs`
- 三闸、独占防双派、跨站冲突、裸命令保份额、台位适配/槽位、送用请求、组合再称、
  内胆装脱、旧代次栅栏：`business.test.mjs`
- 真实 TCP 两连接回放与 records 同源：`wire-business.test.mjs`
- JSONL 重开恢复 + 重开后旧代次补记录不冲销分派 + 完整剧本：`restart.test.mjs`
- CLI 子进程与状态化办理：`cli.test.mjs`
- HTTP 控制面：`server.test.mjs`
- 原有输入哈希校验、目录迁移、字节级回环：`input.test.mjs`、`records.test.mjs`、`wire.test.mjs`

## 交换约定

gross 为实秤闭区间，tare 含桶和指定内胆。total 是实际同称量组。drain 是实卸到独立承接处的份额，arrived 为实际接管。

## 读取资料

fixtures/program.txt 保存源声明或示例规程。fixtures/records.json 保存与之对应的合成工位或业务记录。

使用 Node.js 24.22.2 和标准库。运行 node --test 核对输入及回环通信与业务不变量，运行 node input.mjs 查看输入摘要。读取入口也接受同结构资料目录。manifest.json 保存规程和记录原件的 SHA-256。
