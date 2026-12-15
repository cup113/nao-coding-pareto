# 订阅杠杆与订阅价数据

这一目录由两个脚本生成，页面只读取其中的 JSON；CSV 供人查看、二次分析和外部复用。

## 文件

| 文件 | 内容 |
| --- | --- |
| `leverage.csv` | 一行一个「套餐 × 模型 × 推理档位 × 时段」的订阅杠杆；约 3000 行 |
| `plans.csv` | 一行一个套餐，附模型数、杠杆范围、是否已停售 |
| `meta.json` | 来源页生成日期、汇率、HTML 哈希、字段说明、抓取警告 |
| `plan-pricing.json` | 榜单等级/刊例价与套餐的完整合并结果（含每个题目的刊例价） |
| `plan-leverage.json` | 页面按需加载的精简版：模型 → 套餐杠杆列表 |

## 口径

```
订阅实际价 = 刊例价 ÷ 该模型在该套餐上的杠杆
杠杆 = 同一任务在官方 API 的成本 ÷ 套餐内的等效成本
```

- 杠杆是 model-plan-chart 的经验数据，单位为「倍」，不是折扣百分比。
- 套餐月费是固定支出；订阅实际价是每任务摊销，不是每月账单。
- 刊例价按 `$1 = ¥6.7` 折算成人民币；套餐月费沿用来源页的 `fx`。
- 已停售套餐（`legacy = 1`）默认不参与计算；页面中置灰展示。
- 来源页对部分国内套餐区分忙时/闲时，杠杆表保留 `time_of_day` 列；页面按忙时（或全天同价）计算。

## 人工修正与借用

`scripts/leverage-overrides.json` 是唯一的数值修正层，构建时读取，不写回 CSV。

- `adjust[]`：修正已有 plan × model 的杠杆。`leverage` 是**替换值**，直接覆盖源杠杆；`usage_multiplier` 是乘数，`effective = sourceLeverage × usage_multiplier`。记录带 `confidence`（low / medium / high）、`source`、`updated`、`source_snapshot`。
- 目前四条非官方修正（均为 `MiniMax-M4`；M3.1 没有记录，保持原值）：
  - `M Plan Go`（¥49）：`130 / 49 ≈ 2.65×`
  - `M Plan Explore`（¥119）：`380 / 119 ≈ 3.19×`
  - `M Plan Build`（¥469）：`1550 / 469 ≈ 3.30×`
  - `M Plan Scale`（¥1299）：`4200 / 1299 ≈ 3.23×`
- 469 与 1299 的杠杆倒挂（3.30× > 3.23×）是实际数据，不是手误；不要按价格顺序“修正”。
- `addPlans[]`：目标模型在上游没有某个套餐时，克隆 donor 的同套餐。`target_family`、`from_family`、`plan_ids` 都显式列出，不用通配。
- 目前两条借用：GPT-6 Astra ← GPT-6.2 Astra、GPT-6.1 Sol ← GPT-6.2 Sol，各补 6 个 OpenAI 在售套餐；借用值直接复制，不做价格缩放，`confidence = 推导值`，另带 `borrowConfidence` 和 `borrowedFrom`。
- `scripts/model-aliases.json`：模型名别名（`overrides`：榜单模型名 → 杠杆表 family），先于上面的修正与借用生效，用来处理「榜单里的模型在杠杆表中换了名字或快照」的情况。
- 目前一条整档借用：`DeepSeek V4.1 Flash 1214` → `DeepSeek V4.1 Flash 1017`。1214 于 12-14 上线，杠杆快照仍是 12-04（表中只有 1017），各平台套餐口径未变，因此直接沿用 1017 的 max 档倍率，按推导值处理；1214 的 67 个套餐与 1017 的 max 档逐一相同。别名层不带 `borrowedFrom`，页面不额外标注；源页重新生成后删掉这条并重跑 `build_plan_pricing.mjs` 即可恢复实测值。
- 命中 0 行、同一行命中多条、donor 缺失、短名重复都会让构建失败；源表日期变化时旧记录标 `待复核`，`--strict-stale` 直接失败。

## 显示短名

`scripts/plan-display.json` 按 `plan_id` 存表格短名，只影响显示，不影响任何数值。构建校验全局唯一；冲突（例如 `GLM Coding Lite` / `z.ai GLM Coding Lite` → `GLM Lite` / `z.ai Lite`）必须显式拆开。没有短名的套餐回退全名；抽屉和导出保留全名，表格和移动卡片使用短名。

## 重新生成

```sh
node scripts/extract_leverage.mjs
node scripts/build_plan_pricing.mjs
```

来源页（约 8 MB）不随仓库提交；重新生成前把它放到 `cost/model-plan-chart.pages.dev.html`，或用 `--html` 指定路径。

`extract_leverage.mjs` 从 `cost/model-plan-chart.pages.dev.html` 中按大括号匹配取出 `const DATA`，在隔离的 `vm` 上下文求值，然后写出 CSV。页面更新后重跑即可；脚本会校验点数量、套餐引用和杠杆异常，并打印摘要。

`build_plan_pricing.mjs` 用 `docs/data/code_v3/` 下最新的月榜 CSV，把模型行与杠杆表按模型名归一化（先查 `scripts/model-aliases.json` 的别名，再按名称归一化）后合并，再应用 `scripts/leverage-overrides.json` 的人工修正/借用和 `scripts/plan-display.json` 的短名；无法匹配的模型会保留等级但标记为 `unmatched`，不会猜测映射。可用 `--overrides`、`--display` 指定其他文件，`--strict-stale` 在修正记录过期时直接失败。

## 来源与致谢

- 主项目预览：[https://llm2014.github.io/llm_benchmark](https://llm2014.github.io/llm_benchmark)
- 主项目代码仓库：[https://github.com/llm2014/llm_benchmark](https://github.com/llm2014/llm_benchmark)
- 订阅杠杆数据来源：[https://model-plan-chart.pages.dev](https://model-plan-chart.pages.dev)

杠杆与套餐价格是外部数据，可能随来源页更新而变化；引用或再分发时请保留上述来源链接。
