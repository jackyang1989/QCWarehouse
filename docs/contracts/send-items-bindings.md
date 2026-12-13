# TASK-208 / PAGE-C25 · 寄样申报与退货截止契约

依据：冻结执行指令 §57.5、§65.2、§79.1、§112.2(4–5)，实施规格 T59、T63。沿用 `http.ts` 的 `extraWrite` 路由、事务、防重键与 046 的 `parcel_group_bindings`，不新增表、迁移、出库权限或外部通知。以下路径相对于 `/api/v1`。

## 授权与读回

- 只允许当前客户在本组织已付款委托上申报。分组须属于本组织并已转换至该委托；订单行须属于该委托。采购资料须属于该委托，或随其转换分组带入；已指定订单或分组的引用不得指向其他委托。客户端引用资料 ID，不复传原文件。
- `GET /orders/{order_id}/send-items` 返回 `parcels[].bindings[]`，每行有稳定 `id`、`binding_revision`、`service_group_id`、`order_line_id`、数量、供应商、采购单、资料 ID、客户原文、申报截止、来源。版本为数据库 `updated_at` 的微秒整数字符串；原样传回，不得转 JS 时间戳再计算。历史不可见的资料仅报 `unavailable_material_count`，省略资料字段保留原引用。按原资料回读时不翻译、不自动覆盖客户原文。
- 业务写入使用原有登录会话、CSRF 和 `Idempotency-Key`。相同请求重试沿用键，改变内容产生新键。写入回执不是当前状态；客户端刷新上述 GET 后逐组显示事实。
- 入口按组织和已付款订单序列化，锁定预报、包裹后核对当前实收/身份；编辑再锁定原绑定。已清点或已核身、已批次判定或隔离不允许普通修改。唯一首次补绑例外：原零委托、未核身且未隔离，可在一笔事务内补齐全部分组；绝不重写仓库数量或实物身份。已有链接时不可用重复 POST 绕过。受控核实与仓库异常流程仍走原入口。

## 登记、补绑

- `POST /orders/{order_id}/parcels`：沿用单项或 `{parcels:[...]}`（1–20 项）。每项必填 `tracking_no`，保留原可选承运商、地址、特殊比较单参数。同一运单多组共享事实可在一项明确列多组；各组事实不同则在同一事务内以同运单、同承运商的不同项声明。成功 201，逐项返回 `advice_id`、`group_ids` 等原字段，同一有效运单复用其预报。
- `POST /orders/{order_id}/parcels/link`：保留单项 `{advice_id,...申报字段}`；或者 `{advice_id,bindings:[{...申报字段},{...申报字段}]}`（1–20 项，不与顶层申报字段混用）。成功 200，返回现有链接信息与本次 `service_group_ids`。同包重复目标或任一无效项回滚全部申报与新链接。
- 申报字段包含 `service_group_ids`、`order_line_ids` 和下表事实。未分组时仅一条订单级绑定，可限一个订单行。多组若另传订单行，必须按位置一一对应且本单行 `options.service_group_id` 相符，禁止静默取首行、用兄弟行兜底或重复占用同一行。分组未指定行时仅取该组本单代表行；代表行不把组级声明缩小为单件。
- 以上两条 POST 是登记，不是修改命令。相同目标另键重复提交返回冲突，应读取原绑定再编辑，不能将 A 行的截止、采购资料或备注带到 B 行。

## 原位编辑

`PATCH /orders/{order_id}/parcels/{advice_id}/binding` 每次只改一条，不删除或重建其他绑定。

- 新客户端传 `binding_id` 与 `expected_binding_revision`。版本已变化返回 409。兼容原来单绑定的局部 PATCH；多组旧调用只接受能由唯一明确分组命中已有行的写法，不把第一行事实广播全包。
- `append_binding:true` 须显式传 `service_group_ids`，不得带原绑定 ID；新增独立记录，不复制兄弟组的截止或资料。空预报未建绑定时亦须明确目标。
- 变更或清除原分组、订单行，须同时提供当前 ID、版本与 `confirm_target_change:true`，客户端要求明确核对新归属和携带事实。目标未改变时省略归属字段。换组未传订单行时仅重新匹配新组代表行；转为整单时清除原代表行。不可将现有目标覆盖到另一条已存在绑定。
- 成功 200：`{advice_id,order_id,binding_id,binding_revision,service_group_ids}`。分组集合为该运单当前委托下的所有已绑定组，不依赖顺序。审计记原/新目标、版号和变更字段，不复写用户原文。

| 字段 | 省略 | 明确赋值或清空 |
| --- | --- | --- |
| `expected_parcel_qty` | 保留 | 正整数 1–10000，或 `null` |
| `supplier_alias`、`po_ref`、`customer_note` | 保留 | 文本（上限 120、120、1000），或 `null` |
| `declared_return_deadline_at` | 保留数据库原精度 | 带 `Z` 或明确偏移的 ISO 时间，或 `null` |
| `purchase_material_ids` | 保留 | 最多 20 项，`[]` 解除引用，不删除文件 |
| `service_group_ids`、`order_line_ids` | 保持目标，换组例外见上 | PATCH 每字段至多一个目标；`[]` 显式清除，变更须确认 |

## 时效、失败与复核

- 客户端输入明确为中国仓库本地时间 UTC+08:00，按绝对时刻存储与计算。展示申报时间、已设置的工作区时区、剩余或已过期事实，提示检测、打包和运输不确定性，提供原报告前退寄入口；不承诺签收或卖家退款。没有申报即未知，不推断默认截止。
- 下游按本组织、同委托、同包裹的实际组、已核异常组或有效订单行证明取值。无组无行的整单声明可适用于本单；有限定行时须对应当前实物。未知组不匹配任意兄弟组。多件使用适用范围内的最早已知时限。申报本身不赋予可退资格。定时提前量、站内跟进和外发渠道不在此字段契约内，不复用客服 SLA 作为提前量。
- 422：`INVALID_REQUEST`、`PARCEL_BINDING_LINES_AMBIGUOUS`；404：`PARCEL_BINDING_NOT_FOUND`、`SERVICE_GROUP_NOT_IN_ORDER`、`ORDER_LINE_NOT_IN_ORDER`、`PURCHASE_MATERIAL_NOT_FOUND` 或原对象不可见；409：`PARCEL_BINDING_TARGET_REQUIRED`、`PARCEL_BINDING_CONFIRM_REQUIRED`、`PARCEL_BINDING_EXISTS`、`PARCEL_BINDING_CHANGED`、`PARCEL_LOCKED_AFTER_RECEIPT` 或既有订单状态限制。网络失败不判定写入结果；同内容同键复核，拒权后重新进入。
- 验证入口：`tests/pkg6-wave38-send-items.test.mts` 的 T38-2/2u/3/5。T38-5 需同时集成实物退寄截止匹配改动。另跑独立 `tests/pre-report-exit-ui.test.mts`、移动双语操作、全门禁及独立产品与技术复验；本文件不是通过凭证。
