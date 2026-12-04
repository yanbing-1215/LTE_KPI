# KPI 查询（dsh-kpi-query）

爱立信 LTE 无线网络 KPI 查询平台，作为 DeepSeek Harness 插件运行。数据源为本地 ODBC DSN（默认 `LTE_ENM`），后端是 SAP IQ。

## 功能

| 页签 | 作用 |
| --- | --- |
| 查询 | 按 城市 / 子网 / 小区 / 频段 过滤，按 地市 / 基站 / 小区 聚合，时间维度可选 天 / 多小时汇总 / 小时 / 15 分钟汇总 / 15 分钟，小时与 15 分钟可多选；结果服务端分页，可导出 CSV / XLSX |
| 模板 | 分组 → 模板 两级树；保存当前查询为模板、导入导出模板 JSON |
| 指标 | KPI 定义管理：名称、单位、表达式、业务域、方向、预警/严重阈值；表达式实时校验 |
| 计数器 | 计数器字典：7 个物理表族、1000+ 个计数器，可搜索、按族筛选、启用/停用、新增、Excel 导入导出、扫描数据库列生成候选 |
| 分析 | 环比 / 同比异常分析，六类业务域（接入/掉线/掉话/切换/负荷/干扰）按列过滤，输出异常清单和汇总 |
| 看板 | 各地市连续多日的多指标趋势柱状图：日期范围与指标自选，每个指标一张 SVG 分组柱状图（一个地市一种颜色、图例列出「颜色 → 地市」，琥珀柱=各地市均值，红框/绿框=恶化最快/改善最好，柱顶标数值），并逐指标给出恶化 / 改善 / 平稳判定与依据 |
| SQL | 自由 SQL 控制台：选 DSN、测试连接、执行单条只读语句、结果表格带行号、导出 CSV / JSON、复制为制表符表格；执行中可「停止」真杀数据库会话 |

## 设计要点

**跨族查询。** 数据库里三张表的计数器集合互不重叠：`DC_E_ERBS_EUTRANCELLFDD` 有 1306 个 pm 列，`DC_E_ERBS_EUTRANCELLFDD_V` 有 452 个（向量型，靠 `DCVECTOR_INDEX` 区分 QCI/桶），`DC_E_ERBS_EUTRANCELLRELATION` 是邻区级。同一个模板里混选不同族的指标是常态，所以查询生成器按族拆成 2–3 个子查询，再用 `FULL OUTER JOIN` 在（时间键, `EUtranCellFDD`）上对齐；只涉及一个族时退化成单表查询。后来按 `新增加计数器表.csv` 又接入四个族（见下文「新增的四个表族」），族总数 7，参与合并的子查询最多 7 条。

**新增的四个表族（`events` / `eventsVector` / `enodebFunction` / `ueMeas`）。** 44 个计数器原本一个都不在旧三族里，所以不是往字典加行，而是新增物理表族：

| 族 id | 中文名 | `_DAY` / `_RAW` | 小区列 | 向量列 | 数据截至 |
| --- | --- | --- | --- | --- | --- |
| `events` | 事件 | `DC_E_ERBS_EVENTS_EUTRANCELLFDD_{DAY,RAW}` | 有 | 无 | 2026-07-01 |
| `eventsVector` | 事件向量 | `DC_E_ERBS_EVENTS_EUTRANCELLFDD_V_{DAY,RAW}` | 有 | 有 | 2026-07-01 |
| `enodebFunction` | 基站级 | `DC_E_ERBS_ENODEBFUNCTION_{DAY,RAW}` | **无** | 无 | 2026-12-03 |
| `ueMeas` | 测量控制 | `DC_E_ERBS_PMUEMEASCONTROL_V_{DAY,RAW}` | 有 | 有 | 2026-12-03 |

- 向量族不再靠 `family === 'vector'` 判断，改为 `lib/catalog.js` 导出的 `VECTOR_FAMILIES`（由 `hasVectorIndex` 派生），`lib/kpi.js`、`lib/db.js` 都走这个集合，否则 `eventsVector`/`ueMeas` 的 bin 逻辑会静默失效。
- `DC_E_ERBS_ENODEBFUNCTION_*` 没有 `EUtranCellFDD`（只有 `ERBS`/`SN`/`ENODEBFUNCTION`），所以该族只能在**地市 / 基站**维度聚合，也不能用小区或频段筛选。`CELL_LESS_FAMILIES` 由 `FAMILIES[family].cell === false` 派生，`lib/sqlgen.js` 的 `keyExpression`、`buildFilters`、`bandClause` 都会在生成 SQL 之前抛 `SqlBuildError`，`prepare()` 再翻译成 `400 BAD_FILTER`：「「基站级」表的计数器是按基站汇总的，没有小区列：不能按小区统计，也不能用小区或频段筛选。请把统计维度改成地市或基站，并清空小区筛选与频段筛选。」——避免用户拿到 `Column 'EUtranCellFDD' not found (-143)`。
- `pmLicConnectedUsersMax` 是峰值型，已按实测（全网一天 `sum` = 45,227,333 vs `max` = 1,290）加入 `lib/db.js` 的 `AGG_BY_NAME` 白名单，字典里记 `agg = max`。
- 导入 CSV 时「族」「向量型」两列现在会被识别：族按「列里写的族 id → 表名反查 → 退回 plain」三级判定，`tableKey` 缺省取该族的 `_DAY` 表名。
- **`events` 与 `eventsVector` 的数据止于 2026-07-01**（`DC_E_ERBS_EVENTS_*` 两张表都是 0 行更新）。这 36 个计数器在默认的最近 7 天窗口里查不到任何数——是数据源停更，不是插件缺陷；要验证它们请把日期范围调到 2026-07 之前。
- 成本实测（无锡、按地市按天、6/7 天窗口）：单族查询 0.2–2.9 秒；五族混合一条 SQL 10.1 秒；`buildAvailabilityQuery` 从 3 族扩到 7 族后 6.9 秒（原来约 5 秒）。新增族不会把查询拖垮。

**手动新增计数器。** 计数器页签工具栏第一个按钮「新增计数器」打开表单：名称、中文说明、表族、数据类型、聚合方式、向量型、启用、备注。三条规则值得记住：

- **名字是唯一句柄。** 字典按名字查（`name = ? collate nocase`，不区分表），所以同名保存一律视为**编辑**（返回 `created:false`），不会新建第二行；只有名字不存在才走新增（返回 `created:true`）。名称限定 `^[A-Za-z][A-Za-z0-9_]*$`，非法时 400 并给出示例 `pmRrcConnEstabAtt`。
- **同名不能跨族。** 如果 `pmXxx` 已登记在「向量」族，再提交到「常规」族会返回 `409 CONFLICT`「计数器 pmXxx 已登记在「向量」表族，同名计数器不能跨族重复登记」。跨族同名会让所有引用它的 KPI 变成歧义（一个名字指两张表的列），所以宁可拒绝。
- **表名由族推导，不让用户填。** `tableKey` 取该族的 `_DAY` 表（如 `plain` → `dc.DC_E_ERBS_EUTRANCELLFDD_DAY`，`ueMeas` → `dc.DC_E_ERBS_PMUEMEASCONTROL_V_DAY`）。向量族自动勾上「向量型」且不可取消——`isVector` 由 `VECTOR_FAMILIES` 决定，手改会和 bin 逻辑打架。选到没有小区列的族（「基站级」）时表单会提示该族只能按地市/基站聚合。

新建的计数器立刻可用于指标表达式（`/kpi/validate` 会把它解析成 `pmXxx/max/pmXxx`），不需要重载。表格每行末尾的「删除」直接调用 `/counter/delete`，删除前会 `confirm`。

**只下推求和/取极值，不把表达式下推。** KPI 表达式在内存里逐行求值，SQL 只负责把依赖计数器按分组聚合。把 `succ/att` 下推到 SQL 会得到「各小区比值的平均值」，换维度后无法再聚合，这是刻意的取舍。

**聚合函数跟着计数器走。** 并非所有计数器都能相加。Counter.xlsx 的 `Time Aggregation` 列给出权威答案：757 个 SUM、8 个 MAX（`pmRrcConnMax`、`pmActiveUeDlMax`、`pmActiveUeUlMax`、`pmErabMax`、`pmPucchSrMax`、`pmTtiBundlingUeMax`、`pmPdcpBitrateDlDrbMax`、`pmPdcpBitrateUlDrbMax`）、2 个 MIN（`pmPdcpBitrateDlDrbMin`、`pmPdcpBitrateUlDrbMin`）。名字不能拿来判断——`pmPdcchMaxCceAvail` 名字带 Max 却是 SUM。实测印证：一天无锡，`max(DAY.pmRrcConnMax)` 与 `max(RAW.pmRrcConnMax)` 逐小区完全相等（17252/17252），与 `sum(RAW)` 相等的只有 406 个；而 `pmPdcchMaxCceAvail` 反向，`sum(RAW)` 全等 17296 个。所以计数器字典带一个 `agg` 字段，SQL 生成、分析页的窗口汇总都按它选 `sum`/`max`/`min`。向量型计数器取 MAX/MIN 时写成 `max(case when DCVECTOR_INDEX = n then col end)`，不能带 `else 0`，否则 MAX 恒为 0。城市级一日无锡 `sum(pmRrcConnMax)` = 558,928（把 1.7 万个小区峰值相加），`max(...)` = 355（真实全网峰值）。

**`ROWSTATUS` 过滤。** 事实表把每次装载的批次都留着，用 `ROWSTATUS` 区分。不加 `ROWSTATUS in ('LOADED','AGGREGATED')` 会把重载批次重复计算：一天无锡 RRC 请求数 `LOADED` 692,421,614、`DUPLICATE` 18,256,944，不加过滤得 710,683,684，天/小时/15 分钟三个粒度就对不上。`_DAY` 表本身已按正确函数预聚合（全部是 `AGGREGATED`）。

**表达式引擎（SQL 风格）。** 手写词法 + 递归下降解析器，不使用 `eval` / `new Function`。公式按网管口径的 SQL 写法直接粘贴即可：

- 运算符：`+ - * / %`、括号、比较（`= <> != < <= > >=`）、`AND / OR / NOT`、`CASE WHEN … THEN … ELSE … END`；
- 函数：`SUM / AVG / COUNT / MIN / MAX / ROUND / ABS / CEIL / FLOOR / SQRT / POWER / LEAST / GREATEST / COALESCE / NULLIF / IFNULL / MOD / TRUNC / SIGN / EXP / LN / LOG10 / PI`；
- `COUNT(*)`、`SUM(DISTINCT x)` 这类写法也能解析（`DISTINCT` 解析后忽略）。

求值语义与 SQL 对齐：除零返回 null，任一依赖为 null 则整体为 null——不会静默变成 0。

**表达式里的 `sum()/max()/min()` 会决定 SQL 聚合。** 同一个表达式既是计算口径也是聚合声明：`max(pmRrcConnMax)` 让 SQL 生成 `max(col)`，`sum(pmRrcConnEstabAtt)` 生成 `sum(col)`。字典里的 `agg` 是默认值，表达式显式写的优先；两者不一致时 `/kpi/validate` 会返回一条提示（例如「`pmRrcConnMax` 在库内的聚合方式是 MAX，表达式写的是 SUM，已按表达式执行」），不会静默改数。已被 `sum()` 包裹的计数器、以及 `sum(case when DCVECTOR_INDEX = 1 then … else 0 end)` 这种整块形状，都会被正确识别，不会二次包裹。

**存量库自动升级表达式。** 首版保存的是裸表达式（`pmRrcConnEstabSucc/pmRrcConnEstabAtt`），`lib/upgrade.js` 在每次打开元数据库时把它们改写成 SQL 风格（按字典 `agg` 决定包 `sum` 还是 `max/min`，`case … end` 整块包一次）。用 `setting` 里的 `exprStyle` 标记，只跑一次；改写结果先重新解析，解析不过就保持原样，因此不会破坏任何手工公式。


**时间维度与表的选择。** 天 → `_DAY` / `_V_DAY`；多小时汇总、小时、15 分钟汇总、15 分钟 → `_RAW` / `_V_RAW`。时间键（也就是 `GROUP BY`）分别是 `DATE_ID`、`DATE_ID`、`DATE_ID + HOUR_ID`、`DATE_ID + HOUR_ID`、`DATE_ID + HOUR_ID + MIN_ID`。

**两个汇聚粒度。** 「多小时汇总」的数据取自 `_RAW`（每 15 分钟一行），但只用 `DATE_ID` 分组，于是所选小时被合并成每天一行——它就是把勾选的那几个小时加起来。「15分钟汇总」同理，用 `DATE_ID + HOUR_ID` 分组，把所选 15 分钟合并成每小时一行。两者都用所选时段做 `WHERE`，所以既可以只汇总高峰时段，也可以把 24 个小时全选当作「天」的明细口径。等价性实测：无锡 2026-11-20 `hour-8`=31,828,066 + `hour-9`=30,065,548 + `hour-20`=30,833,227 = 92,726,841 = 「多小时汇总」同值；24 小时全选得到 692,421,614，与天粒度总数完全相等；`quarter-7-0`=7,138,993 + `quarter-7-15`=7,241,212 = 14,380,205 = 「15分钟汇总」同值。MAX 型计数器不会被相加（`pmRrcConnMax` 在多小时汇总=303、24 小时汇总=355，都是峰值量级）。

**小时与 15 分钟都是多选。** 服务端把 `hours`/`quarters` 去重并升序，`hours` 只接受 0–23、`quarters` 只接受 `0/15/30/45`；空数组表示「全部」。半小时过滤只对 15 分钟维度生效（否则报「时间维度为「天」时不能按小时过滤，请改用小时维度或多小时汇总」）。

**小区与统计维度不再互斥。** 小区列表只是 `WHERE` 谓词，`GROUP BY` 仍按所选维度走。所以指定两个小区后照样可以按地市聚合（结果就是这两个小区在该地市的合计），也可以按基站聚合。实测：`WXEAFL335872_011` + `WXEAFL335872_012` 三天逐小区合计 768,603，等于按地市聚合的三天总和。

**小区可以批量粘贴。** 小区选择框支持粘贴逗号分隔的清单（半角/全角逗号、分号、顿号、空格、换行都算分隔符），浏览器端立刻去重并截断到 2000 个，不必逐个点选。

**城市。** 数据库字符集是 `iso_1`，没有任何中文字段，也没有城市维表。城市由 `substr(ERBS, 1, 2)` 得出（`WX` 无锡、`CZ` 常州、`YZ` 扬州）。区县不在范围内。

**分页。** IQ 不支持 `OFFSET`，用 `TOP n START AT m`；排序键包含时间键以保证翻页稳定（否则同分组的并列行会在两页之间重复/丢失）。总数用独立的 `count(*)` 包一层。

**32 位 ODBC。** 机器上只有 32 位 IQ 驱动，64 位 PowerShell 会报 `IM014 体系结构不匹配`。`lib/odbc.js` 按 DSN 记住可用位数，`auto` 模式先试 64 位、遇错回退 32 位。连接串必须是裸 `DSN=…;UID=…;PWD=…`，加花括号会被驱动管理器拒绝（`IM002`）。

**停止真的停止。** 查询跑在 32 位 PowerShell 子进程里，停止 = `taskkill /T /F` 杀掉进程树，数据库会话随之断开。

## 目录

```
index.js            宿主半：路由、同源校验、SQL 执行、导出、分析、看板、备份还原
client.js           浏览器半：七个页签的界面
odbc-query.ps1      32 位 PowerShell ODBC 执行器（JSON 请求/响应文件）
lib/expr.js         表达式词法/语法/求值
lib/upgrade.js      存量裸表达式 → SQL 风格（sum/max/min 包裹）的一次性升级
lib/kpi.js          KPI 解析：依赖计数器、向量序号（含同名计数器多 bin 的列标签）、聚合覆盖、逐行求值计划
lib/sqlgen.js       跨族 SQL 生成、分页、计数
lib/trend.js        看板趋势判定：最小二乘斜率 + R² + 前后半段一致性
lib/sqlconsole.js   SQL 页签：单语句/只读校验、DSN 枚举
lib/catalog.js      7 个表族（含小区/向量能力标记）、粒度、频段映射、维度表达式
lib/odbc.js         PowerShell 子进程桥、运行登记与取消
lib/db.js           node:sqlite 元数据库
lib/report.js       CSV / XLSX 导出组装
lib/xlsx.js         无第三方依赖的 xlsx 读写（node:zlib）
seed/counters.json  766 个默认计数器（带 agg 聚合方式）
seed/kpis.json      19 个默认指标（六类业务域）
```

元数据库默认在 `%USERPROFILE%\.dsh\kpi-query\metadata.db`，用 Node 内置 `node:sqlite`，无需额外安装。种子数据只在库为空时写入，不会覆盖手工修改。

## 配置

在 `cordis.patch.yml` 或 设置 → 插件 里调整：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `dsn` | `LTE_ENM` | ODBC 数据源名 |
| `user` | `dcbo` | 登录用户，口令在界面里填 |
| `pageSize` | `500` | 单页行数 |
| `timeoutMs` | `300000` | 单次查询超时 |
| `bitness` | `auto` | `auto` / `x86` / `x64` |
| `dataDir` | 空 | 元数据库目录，留空用默认位置 |
| `maxGroups` | `200000` | 分组预算（小区数 × 时间桶数） |
| `sqlMaxRows` | `1000` | SQL 页签单次最多返回行数（上限 20000，前端只能调小） |
| `sqlTimeoutMs` | `120000` | SQL 页签单条语句超时 |
| `sqlAllowWrite` | `false` | 是否允许写语句；默认只读 |
| `sqlMaxBytes` | `262144` | 单条 SQL 的字节上限 |

## 限制

- 时间范围：天 ≤ 366 天，多小时汇总/小时 ≤ 31 天，15 分钟汇总/15 分钟 ≤ 7 天（服务端校验）。
- 「多小时汇总」必须至少选一个小时，「15分钟汇总」必须至少选一个 15 分钟时段（否则不知道该汇总哪些时段）。
- 小区选择 ≤ 2000 个，单页 500 行，单次导出 ≤ 500000 行；超过 50000 行走后台任务下载。
- 默认只启用 `Counter.xlsx` 里的计数器；其余列可在计数器页搜索后手动启用。
- 邻区（RELATION）族不在查询页暴露，保留给分析模块的后续版本做 TOP-N 邻区分析。
- `events` / `eventsVector` 两族的数据止于 2026-07-01，这 36 个计数器在近期窗口查不到数（数据源停更）。
- 「上行干扰参考值(未标定)」的单位无法从数据库确认（`SYS.SYSCOLUMN.remarks` 对 pm 计数器全为 NULL，也没有计数器字典表），所以命名为参考值、单位标「相对值」，不要当作 dBm 使用。内置公式为 `10*Log10((sum(pmRadioRecInterferencePwrPrb1)+…+sum(pmRadioRecInterferencePwrPrb100))/3600/1000*40/100/count(DISTINCT EUtranCellFDD)/count(DISTINCT hour_id))-132.453`，结果落在 -105 ~ -121 区间，物理量级像 dBm，但常数 -132.453 的来源仍无法从库内确认，因此单位保持「未标定」。

## 分组列表达式（count(DISTINCT …)）

表达式里可以直接引用分组列做去重计数：`count(DISTINCT EUtranCellFDD)`、`count(DISTINCT hour_id)`、`count(DISTINCT min_id)`、`count(DISTINCT ERBS)`、`count(DISTINCT DIM_CITY)` 等。白名单在 `lib/expr.js` 的 `DIMENSION_NAMES`，作用域键由 `dimensionScopeKey(key, distinct)` 统一生成（`__cd_<key>` / `__cn_<key>`），`lib/kpi.js` 与 `lib/sqlgen.js` 共用，不允许各自拼字符串。

- `lib/kpi.js` 的 `extractCounters` 会跳过这些维度名，所以不会再报「引用了未登记的计数器：EUtranCellFDD」；`extractDimensionCounts` 把它们单独收集成 `plan.dimensionCounts`。
- `lib/sqlgen.js` 为每个维度生成 `count(distinct 别名.列) as __cd_列` 投影；只含维度计数、不含任何计数器的公式也会照常建一个 plain 族子查询。
- **只有去重计数那一小段会读明细表，计数器本身留在 `_DAY`**。`_DAY` 视图没有 `HOUR_ID`/`MIN_ID` 列（在 DAY 上 select `HOUR_ID` 直接报 `Column 'HOUR_ID' not found (-143)`），所以公式里出现 `hour_id`/`min_id` 时明细表绕不开。但**不能因此把整条查询换成 `_RAW`**：实测无锡单日，44 个普通指标在 `_DAY` 上 15.4 秒、改读 `_RAW` 变成 91.8 秒（慢 5.95×），46 个指标合并成一条 `_RAW` 查询更是 492 秒 —— 直接撞上 300 秒语句上限，浏览器只显示 `Failed to fetch`。现在的做法是 `buildQuery` 把 `dimensionCounts` 分成两组：普通维度计数正常内联，`hour_id`/`min_id` 这类明细表独有的进一条**只含分组键 + count(distinct) 的窄探测子查询**（`FAMILIES.plain.raw`），再用 `FULL OUTER JOIN` 并回主查询。计数器一个都不进这条子查询，所以它跟窗口长度几乎无关（实测 8 天窗口 5.9 秒、单日 5.3 秒）。
- 实测效果（46 指标 / 天 / 地市 / 2026-11-19..26）：改前 **346,840ms 超时失败**，改后 **85.8 秒成功**、24 行；cell 维度单日 46 指标 31.1 秒；不含 `hour_id` 的 44 指标仍是纯 `_DAY`、无探测子查询。
- 多族查询里维度列用 `coalesce(T0.__cd_x, T1.__cd_x, …) as __cd_x` 投影，因为向量族只覆盖部分小区，两侧去重数不同，取第一个非空即最宽行集；**只有一个持有者时不套 `coalesce`**（IQ 会报 `Wrong number of parameters to function 'coalesce'`），且持有者必须按「该侧真的投影了这一列」来登记 —— 明细探测子查询存在时 `_DAY` 侧根本没有 `__cd_hour_id`，写成 `T0.__cd_hour_id` 会报 `Column '__cd_hour_id' not found`。
- **维度列在每个 SELECT 列表里只能出现一次**。多族合并时如果既投影 `T0.__cd_x` 又投影 `coalesce(T0.__cd_x, T1.__cd_x) as __cd_x`，IQ 会直接报 `Column '__cd_eutrancellfdd' found in more than one table or it is used more than once in the SELECT list -- it needs a correlation name`。所以 `combineFamilies` 里各族的 `select` 都跳过维度列，只在所有 join 之后统一输出一次 coalesce。
- 分析页跨天汇总时，维度计数**不能相加**（同一小时每天都有，相加会声称一周有 7×24 小时），代码里取各天最大值即「最宽单日覆盖」。
- 分析页对「是否需要明细表」的公式改成**每个窗口各查一次**（本期 / 环比 / 同比），而不是一次扫 `min(本期, 环比, 同比) .. max(...)` 的整年区间。整年单次扫描在 `_DAY` 上虽然能跑，但一旦公式含 `count(DISTINCT hour_id)` 而被迫走 `_RAW`（每天约 300 万行）就永远跑不完；按窗口分次查询的耗时与用户选的窗口成正比，普通指标也因此更快（无锡+常州 3 天窗口、3 个指标：单次整年扫描 42 秒 → 分窗口 28 秒）。实测无锡+常州 3 天窗口的干扰指标：3 次查询共约 58 秒，`current` -103.45 / -105.07 dBm，`prev` 与 `current` 差 0.01 dB 量级，`yoy` 为 `null`（2025-11 的 V/RAW 数据不在保留期）。
- 某个窗口查不到数据（例如同比落在保留期之外）时只跳过该窗口，其他窗口照常返回，前端显示空值加「最早可用」提示。


## 前端视觉（impeccable 编辑海报风格）

界面按 impeccable 设计语言重做：奶油纸底 + 焦橙分块 + 琥珀品牌色，报头顶部一条 `amber → rust` 的 4px 分色条，当前页签是焦橙实心标签，面板标题带焦橙竖标，按钮为胶囊形，表格数字用 `tabular-nums` 对齐、异常单元格靠左侧 3px 色条 + 底色 tint 表达（不靠彩色文字，避免低对比）。

- 全部样式集中在 `client.js` 的 `CSS` 模板字面量里，用 `.dshkpiq-root` 上的一组局部令牌（`--kpiq-*`）驱动，**没有硬编码主题色**：表面色一律由宿主令牌 `color-mix()` 派生（`--kpiq-paper` = 奶油 9% 混 `--dsw-alias-bg-layer-1`），因此浅色/深色主题都成立。宿主只定义 14 个 `--dsw-*` 令牌，`--dsw-radius-*`、`--dsw-font-family`、`--dsw-elevation-*` 都不存在，圆角/字体/阴影由局部令牌给值。
- 字体栈 `"Chakra Petch", "Bahnschrift", "Segoe UI", "Microsoft YaHei", system-ui` 与 `"JetBrains Mono", "Cascadia Mono", Consolas, ui-monospace`：装了 Chakra Petch / JetBrains Mono 就自动用上，没装则退化到 Windows 自带的 Bahnschrift / Consolas（本机就是这种情况）。
- 字号只用 12 / 14 / 16 / 20 / 24 / 32，间距只用 4 / 8 / 12 / 16 / 24 / 32；`prefers-reduced-motion` 下关闭全部过渡；所有可交互元素都有 `:focus-visible` 琥珀描边（2px + 2px offset）。
- 文字对比度：主文字 ≥15:1、次级文字 ≥7:1（`--kpiq-muted` 由主文字与纸底混合得到，而不是直接用宿主的 `label-secondary`，那个在奶油底上只有约 4.6:1）；强调文字与危险按钮色与主文字混合，浅深主题都 ≥4.5:1。横幅正文用主文字色，状态只靠左侧色条和底色表达。
- 校验脚本：`_classaudit.mjs` 检查 CSS 与 JS 的类名一一对应（76 个类名全部有样式，无遗漏），`_contrast*.mjs` 逐对计算 WCAG 比值。


## 同一个向量计数器的多个 DCVECTOR_INDEX（QCI1 / QCI5）

一个向量计数器常常需要同时按多个 `DCVECTOR_INDEX` 取值：`QCI1_ERAB建立成功率` 读 `pmErabEstabSuccInitQci` 的 bin 1，`QCI5_ERAB建立成功率` 读同一个物理列的 bin 5。以前 `planQuery` 会把「同一计数器两个 bin」当成错误（`计数器 … 在同一个查询里被要求使用不同的向量序号，请分成两次查询`），只要指标全选就必然触发。

现在**每个 (计数器, bin) 是一条独立的投影**，各自带唯一列标签：

- 列标签由 `lib/kpi.js` 的 `counterColumn(name, vectorIndex)` 生成：无 bin 时就是裸计数器名（保持旧行为，CSV、原始列展示都不变），有 bin 时是 `<计数器>__v<bin>`，例如 `pmErabEstabSuccInitQci__v1` 与 `pmErabEstabSuccInitQci__v5`。`lib/sqlgen.js` 生成投影、`buildScope` 回读结果都调用它，不允许各自拼字符串。
- `planQuery` 的去重键从 `族:计数器` 改为 `族:计数器:bin:条件`；「同一 bin 却被要求不同聚合方式（SUM 与 MAX）」仍然报错，因为那确实无法在一条 SQL 里表达。
- 一个指标内部**可以**引用同一计数器的多个 bin（见下一节的加权平均类指标），每个 bin 是一条独立投影。
- 分析页的跨天窗口汇总按列标签聚合（`counter.column`），所以两个 bin 在同一次分析里各自累加、互不干扰。

实测（无锡+常州、cell 粒度、小时 07/08、全部 34 个指标）：修复前直接 500 报错；修复后 `200`，2 个小区 × 2 小时 = 4 行，`pmErabEstabSuccInitQci__v1` 与 `__v5` 各一列，`QCI1`/`QCI5` 建立成功率都算到 1（100%）；城市×小时 34 指标 10 行耗时 8.6 秒（`plain`+`vector`+`relation` 三族 FULL OUTER JOIN）；`/export` CSV 表头 `日期,地市,QCI1_ERAB建立成功率(%),QCI5_ERAB建立成功率(%)`；`/analysis` 两指标同样正常。


## 向量计数器的区间条件（CQI 分布类指标）

分布型计数器要按**区间**读，而不是单个 bin。CQI 上报是 16 档分布（bin N 就是「CQI = N」），所以「64QAM 占比」是 `DCVECTOR_INDEX >= 10`、「CQI 低比例」是 `DCVECTOR_INDEX < 7`，分母则是**全部 bin 的总和** —— 同一个物理列在同一条 SQL 里被读了两次，一次带区间、一次不带。

以前 `extractVectorBins` 只认等值（`DCVECTOR_INDEX = N`），区间拿不到 bin，`buildScope` 里的 `DCVECTOR_INDEX` 是 `null`；`case when null >= 10` 按 null 传播判为不匹配，整个 `case` 落到 ELSE 的 `0`，于是分子恒 0、分母是真实总和，这三个指标永远显示 `0.000`。

现在区间会被**改写成独立投影**：

- `applyVectorSlices(ast)` 在 `lib/kpi.js` 里就地改写 AST：把 `sum(case when DCVECTOR_INDEX >= 10 then pmX else 0 end)` 整个 `case` 节点换成一个列引用，标签由 `sliceColumn(name, slice)` 生成（`pmRadioUeRepCqiDistr__vge10`、`__vge7`、`__vlt7`）。改写发生在 AST 上而不是传一个 bin 参数，这正是分子带区间、分母不带区间能共存的原因 —— 它们是同一列的两次投影。
- 只识别「单 when + else 为 0 或缺省 + then 归一为单个计数器（可被 `sum/max/min` 包裹）」这一种形状；`BETWEEN` 之类的复合条件暂不支持。
- `extractCounters` 必须在改写**之前**跑，否则会读到合成标签 `__vge10` 并误报「未登记的计数器」；`resolveKpi` 里这个顺序有注释说明。
- 去重键把区间也纳入身份（`族:计数器:bin:区间`）；同一物理列的不同区间各自一条投影，互不覆盖。`buildScope` 把带区间的读值写到自己的合成键上，裸名留给分母。
- 区间只对向量族有意义：对非向量计数器写区间会报 `指标「X」对非向量型计数器 Y 使用了 DCVECTOR_INDEX 区间条件`。
- `sqlgen` 里 SUM 型区间生成 `sum(case when <alias>.DCVECTOR_INDEX >= 10 then <alias>.pmX else 0 end)`；MAX/MIN 型沿用既有规则不带 `else 0`（否则 MAX 恒为 0）。

实测（无锡、2026-11-20、城市×天、`V_DAY`，bin 普查 total = 194,806,562,794）：`>= 10` 得 `160,070,543,823`、`>= 7` 得 `186,855,054,483`、`< 7` 得 `7,951,508,311`，三者算成 **82.1690% / 95.9183% / 4.0817%**，且「优良率 + 低比例 = 100%」。修复前三个指标都是 `0.000`。改用小时维度得 81.7260% / 95.7804% / 4.2196%（不同时间口径，量级一致）；`/analysis` 三天窗口 current/prev/yoy 全部正常、`severity=ok`；`/export` CSV 输出真实百分比；`/kpi/validate` 每个指标 2 个计数器投影、0 条告警。


## 加权平均类指标（CCE利用率：同一计数器读 20 个 bin）

`CCE利用率` 是 CCE 占用率的加权均值：`pmPdcchCceUtil` 在 `DCVECTOR_INDEX` 0…19 各国标区间里的数量，分别按 2.5%、7.5%…97.5% 加权，再除以总和。也就是**一个指标里同一计数器要读 20 次**。

以前 `resolveKpi` 里有 `if (vectorBins.length > 1) throw 指标「X」同时引用了多个向量序号（…），一个指标只能使用一个`，这类公式根本存不进去；全选 44 个指标时更是直接 500。

现在等值 bin 走的也是「选择器（slice）」这一条路径：

- `SLICE_OPS` 加入 `=`，`sliceColumn` 对 `op === '='` 复用 `counterColumn(base, value)`，所以列标签仍是历史拼写 `pmPdcchCceUtil__v0` … `__v19`，已有的模板、导出表头、列引用都不失效；非等值才用 `__vge10` / `__vlt7` 这种带操作码的形式。
- `applyVectorSlices` 同时处理等值与区间，`resolveKpi` 不再限制 `vectorBins.length`。
- 分母的裸引用只在**真的还有裸引用**时才追加投影：`bareUsed` 收集改写后残留的 identifier，`needsBare = bareUsed.has(name) || !slices.length`。因此纯选择器公式不会多出一列没人读的投影，而 `(…)/sum(pmPdcchCceUtil)` 这种带分母的公式仍然会投影裸列。
- 去重键带上条件（`族:计数器:bin:条件`），20 个 bin 各自一条投影，互不覆盖。

实测（无锡、2026-11-20、城市×天）：21 条投影（1 条裸列作分母 + 20 条 bin），SQL 2508 字符，查询 1.5 秒。区间分布极不均衡 —— bin 0 占 **76.63%**、bin 1 占 10.42%、bin 2 占 3.89%，bin 8 以后每个都不到 0.2%，所以加权均值只有 **5.3154**（不是 50% 附近的中位区间）。这个数字是真实的运营状况（绝大多数 CCE 占用落在最低一档），不是聚合错误：手工按 20 个 bin 重算与表达式引擎的输出完全一致。

注意量纲：权重 2.5…97.5 本身就是百分数，所以商是**百分数单位**（5.3154 表示 5.3154%）。若 KPI 的单位填写 `%`，`displayValue` 会再乘 100 变成 `531.54%`。要么把单位改成「相对值」，要么在公式末尾补 `/100`，二选一即可。线上 `CCE利用率` 已经补了 `/100`，所以查询结果是 `0.053154`、界面显示 `5.3154%`。

### 同一 bin 在公式里出现两次

`VOLTE语音掉话率_Act` 的分子和分母末项都是同一个 bin：`sum(case when DCVECTOR_INDEX=1 then pmErabRelAbnormalEnbActQci else 0 end)` 出现两次。

`applyVectorSlices` 原本在「这个 (计数器, 条件) 已经登记过」时 `return`，于是**第二次出现的 `case` 节点没有被改写**。`extractVectorBins` 随后仍然看到那个残留的 `DCVECTOR_INDEX = 1`，于是额外追加了一条裸投影 `pmErabRelAbnormalEnbActQci__v1` —— 与已经登记的那条**标签完全相同**，IQ 直接报：

```
Alias 'pmErabRelAbnormalEnbActQci__v1' is not unique
```

修法是改写与登记解耦：只要形状匹配就一律把 `case` 换成列引用，只在 `slices` 里首次登记（`if (!slices.has(id)) slices.set(...)`）。这样重复出现的 bin 收敛到同一条投影，`extractVectorBins` 也再没有残留可读。全 44 个指标一起 plan 时，投影数从 217 降到 **216**，重复标签为 0。

实测（无锡、2026-11-20、城市×天、5 个指标混查）：`/preview` 里 `pmErabRelAbnormalEnbActQci__v1` 只出现 1 次；`/query` 200、10.1 秒；`VOLTE语音掉话率_Act = 0.0001`、`CCE利用率 = 0.053154`、`64QAM占比 = 82.1690%`、`CQI优良率 = 95.9183%`、`CQI低比例 = 4.0817%`；`/export` CSV 一行数据全对；`/analysis` 两指标 `sev=ok`。

顺带说明：44 个指标全选 + 城市×天会超过 300 秒查询上限（多个指标强制走 `_RAW` 明细，是既有超时保护，不是本次缺陷）。按需选择指标即可。


## 趋势看板（指标看板页签）

看板回答的是「这几天地市是好是坏」，所以它不在 SQL 里求比值，而是**一次查出整段日期的日粒度数据，内存逐行求值后再看走势**：`/dashboard` 用 `buildQuery({grain:'day', dimension:'city'})` 生成一条按 `DIM_CITY + DATE_ID` 分组的 SQL，`fullQuery` 取全量，按城市与日期摊平，再对每个指标、每个城市算一次趋势。7 天 / 3 地市 / 4 指标实测 wall 28 秒（`elapsedMs` 18.3 秒）。

**为什么不用首末两点比较。** 噪声序列的两个端点方向可以随机，光看「最后一天 - 第一天」会把一次抖动报成趋势。`lib/trend.js` 用三条证据：最小二乘斜率（方向与幅度，按天）、R²（这条直线解释了多少波动）、前后半段均值差（第二个独立方向读数）。只有斜率超过百分比阈值**且**前后半段同向才判恶化/改善，否则一律「平稳」并在说明里写清原因（「波动为主：拟合斜率 +0.30%/天，但前后半段方向不一致」）。少于 3 天直接判「数据不足」。

**方向由「哪一侧是坏的」定义，不由数字正负定义。** `direction === 'high'` 表示越高越坏（干扰、掉话率、话务量增长），`'low'` 表示越低越坏（建立成功率、覆盖）。判定结果统一表达为「朝坏侧移动」，调用方不需要再按指标重新解释。

**判定结果带 `flip`。** 同一个统计量在方向翻转后结论相反，所以每条 trend 同时携带反向读数 `flip: {verdict, confidence, note}`。这让前端可以在**不重新查库**的情况下按指标翻转方向（7 天 3 地市的一次查询是十几秒，翻转不该再付一次）。

**字典里的方向不可靠，看板允许改正。** `/kpis` 里 `RRC建立成功率`、`E-RAB建立成功率`、`RRC重建成功率`、`S1信令连接建立成功率` 全部存成 `high`，而成功率下跌才是坏事。所以看板每张卡上的方向标签是一个按钮：点一下在「越低越好 / 越高越差」之间切换，用响应里已有的 `flip` 就地重算 verdict、summary 与最差/最好城市（`flipBoard`，零请求）；被改过的卡显示「· 已改」，重新查询时清空（新结果带回字典原值）。服务端也接受 `directionOverrides: {kpiId: 'low'|'high'}`，在算趋势**之前**应用，保证 verdict、summary、worst/best 三者一致。

**summary 按 verdict 分桶，不按 confidence。** 四个计数（恶化/改善/平稳/数据不足）必须加起来等于城市数；`数据不足` 只在「读数不足 3 天」时计入，平稳的完整序列算「平稳」而不是「数据不足」。

**最差/最好城市必须与它的 verdict 一致。** 按坏侧斜率排序取极值，但只有该城市的 verdict 确实是 `worsening`（或 `improving`）才输出 `worst`（或 `best`）；否则一张全是平稳的看板会把红线画在一个没问题的城市上。

**打开即用，切走再回来不重查。** 首次进看板会自动按名字选中六个默认指标（数据业务流量_GB、小区级切换成功率、异频切换准备成功率、同频切换准备成功率、VOLTE语音话务量、E-RAB掉线率）并直接出图——仪表盘的价值就在于「已经在」。名字匹配而不是硬编码 id，因为字典是用户可编辑的；某个名字缺失或停用就跳过，不会让整份默认选择失败。页签切换会卸载组件、`useState` 随之归零，所以筛选条件、敏感度与最近一次结果都存在模块级 `DASHBOARD_STATE` 里：切回看板恢复原图，不再付一次十几秒的查询；中途切走也不会丢掉正在跑的结果（写入缓存先于 `mounted` 判断）。

**一市一色，图例点名。** 每个地市固定一种颜色（`CITY_COLOR_SLOTS` 十色调色板 `--kpiq-city-1..10`，超出则循环），图里同一城市在每一天、每一张图上都是同一个颜色；图下方按 `board.cities` 顺序列出「色块 → 地市」，读者不必悬浮就能分辨。琥珀色留给「各地市均值」，它不属于任何一个地市；恶化最快/改善最好的城市不再靠颜色区分（那会和它自己的地市色冲突），改为在该城市的柱子上加 1.5px 红框/绿框，图例里写成「红框 = 恶化最快：X」。柱子自身的不透明度 0.82，避免同一天几根实心柱糊成一片。

调色板的十种颜色都与主文字色按 72:28 混合（和 `--kpiq-bad`/`--kpiq-good` 同一手法），所以深色主题下自动变亮、浅色主题下自动加深。纯字面色值不行：在深色底上有几档只有 3.76:1，柱子会「消失」；混合后浅色主题最差 5.50:1、深色主题最差 4.19:1。排列顺序也按色差挑过——同一天里相邻两根柱子最小色差 dE 38.9（色差低于约 12 才会被看成同一种颜色），十色离琥珀均值柱最少 dE 36，不会被误读成「均值」。

**柱状图而不是折线图。** 每个指标一张分组柱状图，一天一组：每个地市一种颜色，琥珀柱是各地市均值，红框/绿框标出恶化最快与改善最好的城市。柱顶直接写数值（`fmtCompact`：`%` 两位小数、上万转 `k`、其余按数量级取舍），宽度不够时只给均值与红/绿柱保留标签，其余靠 `<title>` 悬浮提示——文字叠在一起比没有标签更糟。图宽随天数增长（`max(640, padLeft + padRight + 天数 × 组宽)`），组宽随序列数增长，所以柱子不会挤成一条线；`viewBox` 自适应，容器是流式的。

**缺口不桥接。** 日轴是用户请求的范围，不是「有数据的日期」。某城市某天没数据时值就是 `null`，那一根柱子就不画（折线时代是断线成两段 path）——否则一次断采会显示成一段平滑趋势，或者更糟：被画成 0。

**各地市均值不做求和。** 城市级取的是每日各城市值的**非加权均值**，标签明确写「各地市均值」。比值型指标跨城市求和没有意义（跟「比率的平均」是同一类错误）。

**限制。** 看板固定 `dimension='city'`、`grain='day'`；日期范围 ≤ 400 天（`RANGE_TOO_LONG`）；分组预算 `天数 × 城市数 > maxGroups` 会被拒绝（`TOO_MANY_GROUPS`）。反向日期范围由 `buildQuery` 抛 `SqlBuildError`，`prepare()` 统一翻译成 `400 BAD_FILTER`——这类调用方错误不该以 500 返回。

## 卸载

`plugin_manager` → `remove_bundle`，或在 `dsh plugin --profile desktop remove @local/dsh-kpi-query`。元数据库不会被自动删除，需要时手工删掉 `%USERPROFILE%\.dsh\kpi-query`。
