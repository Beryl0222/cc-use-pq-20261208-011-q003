# 构件材料交班台

值班员可以按来源归档构件作业证据，检查本班哪些构件已齐备，哪些仍须补件、解开冲突或人工复核。自带登记和全部样例均为合成数据。系统在本机运行，不能用于判断真实工程是否安全。

```sh
npm ci
npm test
npm run build
npm run acceptance
npm start
```

服务监听本机 4170，可用 `--port`、`--registry`、`--archive` 指定端口、登记和归档目录。下列请求沿用服务默认地址。

```sh
curl --data-binary @fixtures/field.csv -H 'Content-Type: text/csv' http://127.0.0.1:4170/imports/field
curl --data-binary @fixtures/desk.csv -H 'Content-Type: text/csv' http://127.0.0.1:4170/imports/desk
curl http://127.0.0.1:4170/shifts/day
curl http://127.0.0.1:4170/shifts/day/desk
npm run inspect -- --source field --file fixtures/field.csv --widths 1,127,4096
```

## 读交班结果和原文

输入是带标题行的 UTF-8 CSV，以 CRLF 分隔记录。引号里的字段允许逗号、CRLF 以及用两个引号转义的引号。原文坐标是从零起算的半开字节区间。字段与角色按登记匹配，符合格式但未获权限的记录可查拒绝原因。格式错误使整包进入隔离，已扫描部分只供追查。相同来源与摘要的再次上传返回原登记。

以 POST 返回的来源和 digest 请求 `/imports/{source}/{digest}/rows`。可用 `after` 与 `limit` 续查，再从 `/imports/{source}/{digest}/raw/{index}` 取得该条原始字节。传入 `start` 和 `end` 可检查预期边界。`/verify` 在归档原件完整、登记一致、不同分块复算索引一致时返回通过。

完整交班要求吊装登记、状态观察、对位检查、焊后复核各有一份符合登记的材料，时间严格递增。同一编号不同内容、同一工序多笔不同记录、人工暂扣或顺序错误均需进一步复核。`/desk` 按构件列处理任务，可用 `limit`、`after` 和 `status` 继续查询。

## 登记换版、迟到件与已发交班单

同一张作业票可能在下周改派给另一个构件。登记文件可带可选的换版元数据：`edition`（版本号）、`issuedAt`（该版登记被接受的时刻）、`effectiveFrom`/`effectiveTo`（按记录发生时刻生效的区间，含起不含止）。缺省这些字段的旧登记文件照常使用，其指纹仍由整份 JSON 的 SHA-256 决定。

服务启动时把归档目录 `registries/<fingerprint>.json` 中保存的历版登记加载进版本簿；`--registry` 指定当前版，另可用 `--registry-dir` 载入一个目录的多版登记。收到换版只需 `POST /registries`（请求体是完整登记 JSON），系统校验后把新版本快照入归档并切换当前版，**不会重读或改写此前已归档的原件与索引**。每份回执（manifest）都带有 `acceptedAt`（材料包被接受的时刻）和 `registry`（接受时绑定的登记指纹）；`GET /registries` 列出版本，`GET /registries/{fingerprint|edition}` 取回整版登记，`GET /registries/diff?from=<fp>&to=<fp>` 给出同一（交班、票号）键的构件归属变更及新旧登记条目。

复核时三个时刻/身份必须分开看：记录的 `observed_at`（发生时刻）、回执的 `acceptedAt` 与绑定登记（被接受的登记）、以及签发存档的交班单 `issuedAt`。`GET /shifts/{shift}/timeline`（别名 `/records`）把该班所有已接受记录按发生时刻排列，逐条给出冻结归属 `component`、接受时刻、接受时登记指纹、按 `observedAt` 经版本簿选中的 `effectiveEdition`/`effectiveComponent`、是否迟到（`acceptedAt` 晚于交班窗口结束）和 `delayMs`。迟到材料按当时有效的登记复核：旧档索引中的归属在接收时已冻结，换版只新增版本，不修改同一票号先前对应的构件。

已经发出的交班单是不可变裁定快照：`POST /shifts/{shift}/slips`（或 `POST /shifts/{shift}/desk`、`POST /shifts/{shift}/desk/issues`，请求体可选 `{"note":"..."}`）按当前复核结果收齐全部构件的待办裁定并写入 `slips/SLIP-<时间>-<随机>.json`；`GET /shifts/{shift}/slips` 列单，`GET /slips/{id}`（或 `GET /shifts/{shift}/slips/{id}`）取回原单。之后迟到材料到达或登记换版都不改变旧单的状态、动作与登记指纹。

用新登记重新解释旧材料时，对照结果同时保留新旧归属和差别依据：`GET /imports/{source}/{digest}/reinterpret[?registry=<fp|edition>]` 对该文档逐条给出 `oldComponent`（索引冻结值）、`newComponent`（目标登记查得）、`changed`、用目标登记复算的 `newDecision`，以及 `basis.oldRegistration`/`basis.newRegistration`/`basis.change`；`GET /shifts/{shift}/reinterpret[?registry=...]` 跨该班全部归档汇总。这些对照只读索引与登记，不重读原始字节；需要逐字节对外查证时仍用 `/imports/{source}/{digest}/verify`，它按回执绑定的旧登记重建索引并比对，换版后旧收据与查证仍能核回原范围。

```sh
curl -s -X POST -H 'Content-Type: application/json' --data-binary @fixtures/registry-next.json http://127.0.0.1:4170/registries
curl -s http://127.0.0.1:4170/shifts/day/timeline
curl -s -X POST -H 'Content-Type: application/json' -d '{"note":"早班收尾"}' http://127.0.0.1:4170/shifts/day/slips
curl -s 'http://127.0.0.1:4170/imports/field/<digest>/reinterpret?registry=<new-fingerprint>'
```

