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

## 重新生成

```sh
node scripts/extract_leverage.mjs
node scripts/build_plan_pricing.mjs
```

来源页（约 8 MB）不随仓库提交；重新生成前把它放到 `cost/model-plan-chart.pages.dev.html`，或用 `--html` 指定路径。

`extract_leverage.mjs` 从 `cost/model-plan-chart.pages.dev.html` 中按大括号匹配取出 `const DATA`，在隔离的 `vm` 上下文求值，然后写出 CSV。页面更新后重跑即可；脚本会校验点数量、套餐引用和杠杆异常，并打印摘要。

`build_plan_pricing.mjs` 用 `docs/data/code_v3/` 下最新的月榜 CSV，把模型行与杠杆表按模型名归一化后合并；无法匹配的模型会保留等级但标记为 `unmatched`，不会猜测映射。

## 来源与致谢

- 主项目预览：[https://llm2014.github.io/llm_benchmark](https://llm2014.github.io/llm_benchmark)
- 主项目代码仓库：[https://github.com/llm2014/llm_benchmark](https://github.com/llm2014/llm_benchmark)
- 订阅杠杆数据来源：[https://model-plan-chart.pages.dev](https://model-plan-chart.pages.dev)

杠杆与套餐价格是外部数据，可能随来源页更新而变化；引用或再分发时请保留上述来源链接。
