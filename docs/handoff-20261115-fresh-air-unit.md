# 新风机 · 新会话 handoff（2026-11-15）

> 用法：在 PilotV 界面**新开会话**（不要在旧会话点「继续」），把下面正文整段贴进去。
> 旧会话 transcript 已 2.7 MB 并进入复读，禁止读取或引用。
> 并发闸门默认 1：一次只给一个任务开自动推进，另一个会排队。

## 0. 执行约定（优先级最高）

- **记忆只是参考，当前 turn 的明确指令优先**；冲突时以当前 turn 为准并说明。
- 每次只做**一件可验证的小事**：执行 → 看结果 → 一句话结论 → 再进入下一步。
- **不要重复同一段分析**：上次连续 5 次输出 `"Let me analyze the v2 build results…"`，
  每次工具都返回 `status: error / tool_calls_made: 0 / Traceback`。工具报错必须贴出错误并换路径，
  禁止原样重试同一命令、禁止反复覆盖同一脚本。
- 严禁把「局部通过」写成「整机通过 / 放行」；严禁自动 revert / rebase 冻结输入。
- 不要以「已回复用户」当作完成，每步要有可核对的文件或数值证据。

## 1. 目标

继续完成新风机设计与三维装配模型：确定真实安装态及各阀工况 → 优先整改「滤芯—隔板—V4」布局 →
再处理驱动连接与配合 → 最后复查运动扫掠、维护抽取路径及公差。

更大的未闭环背景（B04 独立审计）：76 项失败、699 项未验证，整体 `INCOMPLETE / NOT_RELEASED`；
六工况气路、连续密封边界、整机风量与泄漏未闭环，`airpath_accepted=false`；风机选型缺供应商尺寸与性能曲线；
DD-A02 未批准，旧图纸和非 CAD BOM 未同步。

## 2. 已完成（有证据）

| 项 | 位置 | 结论 |
| --- | --- | --- |
| C09 布局搜索 | `outputs/MR01_C09_layout_search.json`、`MR01_C09_layout_search_summary.md` | 12 件 C09 模块沿 +Z 平移 0–180 mm 扫描；**dz=140 mm** 时 V4 静态冲突清零（140/150/160/170/180 mm 均可） |
| v2 候选模型 | `outputs/MR01_C09_layout_v2.FCStd` / `.step` / `.json` / `.txt`，脚本 `scripts/build_mr01_c09_layout_v2.py` | 17 对象、局部配对交叠 0、V4 静态命中 0、Carbon/HEPA **局部**抽取通过；有效面各 37,228 mm²（下限 22,222 / 27,778 mm²），面风速 0.895 m/s @120 m³/h |
| 独立审计 | `outputs/MR01_C09_layout_v2_audit.json` / `.txt` | 读回一致、与 builder 数值一致；但 `whole_unit_extraction_pass=false`、`design_qualified=false`、`release=false` |
| 查看器 | `viewer/shell.html`、`outputs/index.html`、`outputs/viewer-assets/*` | 可离线查看 |
| 输入冻结门禁 | `outputs/MR01_C09_gate_status.json` | 当前 `BLOCKED_INPUT_DRIFT`，8 项漂移 |

## 3. 未完成 / 待办（按建议顺序）

1. **先解门禁，不要跑 FreeCAD**：`BLOCKED_INPUT_DRIFT` 的 8 项漂移
   （`candidate-parameters.json`、6 个 `parts-step/*.step`、`scripts/build_mr01_c01_development.py`）
   只做对账清单（expected vs actual + 对应已授权的 B01/B04 变更与源备份），**不自动还原、不 rebase**。
   需要受控基线决策并恢复 `INPUTS_FROZEN_MATCH` 之后才允许 FreeCAD 执行。
2. 在门禁通过前，用 v2 现有 17 对象与审计数据做**纸面方案**：前外壳改为可拆卸检修面板
   （`C09-FRONT-SHELL-SERVICE-PANEL`），说明铰链 / 锁扣 / 紧固件 / 密封 / 手工具空间缺什么。
3. 门禁通过后单独跑一次**整机**抽取路径验证，目标让 `whole_unit_extraction_pass` 为 true，
   同时保持 V4 静态冲突为 0、局部抽取仍通过。
4. 处理 `C09-OLD-FILTER-FAMILY`：REF_Carbon / REF_HEPA 与新滤盒同走廊是替换关系，
   保留为原始交叠可见，**不得豁免**。
5. 最后再谈气路 / 风量闭环：`C09-AIR-PERFORMANCE` 只做了名义 120 m³/h 的几何面风速检查，
   压损、滤材寿命、密封、气流分布均未证明。

## 4. 验收条件

- 8 项输入漂移有受控基线决策，`INPUTS_FROZEN_MATCH` 成立。
- v2 布局 `whole_unit_extraction_pass: true`，且 V4 静态命中保持 0、有效面仍达标；
  报告必须同时列出「局部通过」与「整机通过」，不可混用。
- 未闭环项成表列出；`release` / `manufacturing_release` / `airpath_accepted` / `design_qualified`
  在独立审计复核前**保持 false**。
