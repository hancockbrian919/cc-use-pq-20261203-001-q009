# 快维工单

面向知识产权服务窗口和跨区协作工作站，提供案件预审、材料补正、工作日时限、移交、办结和站点回执。定位是服务工单系统，记录窗口办理过程。示例中的申请、工作站和材料均为合成数据。

## 运行

使用 Node.js 22.23.4 和内置 SQLite。项目无第三方包，执行 `npm test` 运行测试，`npm run build` 检查源码，`npm run acceptance` 用临时数据库和本机 HTTP 接口办理一件快审工单。演示结束后清理临时数据。

`npm start` 读取 `CASEWORK_CONFIG` 指向的 UTF-8 JSON 文件。文件顶层包含 `stations` 和 `users` 两个数组。每个站点提供 `id`、`label`、`fastDays`、`standardDays`、`closedDates`（额外休息日）和 `openDates`（额外补班日）。日期使用北京时间的 YYYY-MM-DD。每位操作者提供 `id`、`role` 和高熵 `secret`。`reviewer` 和 `agent` 提供 `station`，`applicant` 只绑定个人编号。凭据至少 20 字符，不含冒号或空白。同一数据库续用既定的操作者和工作站编号及业务日历，确保历史时限仍按原规则办理。HTTP 进程绑定本机回环地址，`PORT` 默认为 4371，`CASEWORK_DB` 默认为 `state/cases.sqlite`。

## 案件接口

请求使用 `Authorization: Bearer 操作者编号:凭据`。成功数据在 `data`，业务拒绝在 `error`，提供稳定的错误码。所有办理时间从服务端取得，返回 UTC 时间。

- `GET /v1/stations` 返回站点和工作日规则。
- `GET /v1/cases` 按案件编号列出当前可见记录，接受 `after` 和 `limit`。
- `GET /v1/cases/{id}` 返回案件快照。
- `GET /v1/cases/{id}/events` 按版本返回流水，接受 `after` 和 `limit`。
- `GET /v1/cases/{id}/materials/{slot}` 按版本返回材料元数据，接受 `after` 和 `limit`。附加 `/{revision}` 读取指定版本的 Base64 内容与 SHA-256。
- `GET /v1/cases/{id}/reconciliation` 供当前负责站按版本核对事件、材料摘要、移交记录和回执目的站，接受 `after` 和 `limit`。返回本页检查的范围、发现的问题以及下一页起点。

在 `POST /v1/cases/{id}/commands` 提交 JSON 对象，包含 `requestId`、`version`、`action` 和 `data`。新案件的版本为 0。办理成功推进案件版本。同一操作者可在断线后用原请求编号重试同一个请求，取回首次的办理确认。另一个请求若读取了旧版本，需重新查看当前案件再办理。

| 动作 | 谁来办理 | data 内容 |
| --- | --- | --- |
| submit | 申请人 | station、title、lane（fast 或 standard） |
| recordMaterial | 申请人，提交或待补正阶段 | slot、expectedRevision、name、mime、content |
| admit | 负责站 | 空对象 |
| requestCorrection | 负责站，在审 | slots、reason |
| returnCorrection | 申请人，待补正 | 空对象 |
| proposeHandoff | 负责站，在审 | handoffId、target、slots、reason |
| answerHandoff | 接收站答复或发起站撤回 | handoffId、decision（accepted、declined 或 withdrawn）、reason |
| resolve | 负责站，在审 | outcome（completed、referred 或 withdrawn）、summary、reference |

材料用途包括 design、identity、comparison、authorization、supplement。普通通道要求 design 和 identity，快办另需 comparison。材料须为 Base64，单件最长 256 KiB，支持 PDF、PNG、JPEG 和纯文本的声明类型。首版 expectedRevision 为 0。申请人可以在受理前更换材料；受理后仅在补正期间提交新版本。补正交回时，每项要求补交的用途均须比发起补正时的版本更新。

受理从下一工作日起算。补正等待暂停时限，交回时以原站日历续算剩余工作日。超期后暂停、恢复或移交保留超期事实。案件按受理站日历计时，即使后续由另一站负责。

移交发起时固定所选材料版本，接收站答复前只可读取邀约和该清单，发起站在待答复期间不能启动补正或结案。接收后办理权归接收站，旧站失去案件访问权。拒收或撤回后接收站失去材料与案件访问权。申请人可继续查询自己的办理状态及材料。移交原因和答复说明只向获授权的工作人员展示。

## 站点签收

状态推进、版本事实和回执在同一事务落盘。回执仅携带案件编号、版本、动作、阶段、到期日及关联移交编号，不携带原材料。移交发起及答复向两站各投递一份。站点签收员只能查询、领取和签收本站回执。

- `GET /v1/receipts` 返回按签发时间、回执编号排序的站点流水，接受 `from`、`id`、`limit`。下一页链接信息由 `next` 返回。
- `POST /v1/receipts/claim` 使用 `limit` 和 `seconds` 领取可签收回执，返回回执编号和租约。租约到期时可由本站其他签收员重新领取。
- `POST /v1/receipts/{id}/confirm` 接收 `leaseId` 与签收 `reference`。同一人用同一租约和凭据重复提交，仍返回第一次成功签收的结果。
- `POST /v1/receipts/{id}/retry` 接收 `leaseId` 和等待秒数 `delay`，用于暂时无法取得签收凭据的回执。

签收员应以回执编号关联本地凭据。服务进程重启保留待办、租约、确认与退避截止时间。
