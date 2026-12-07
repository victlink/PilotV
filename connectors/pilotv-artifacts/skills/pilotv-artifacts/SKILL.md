---
name: pilotv-artifacts
version: 1.0.0
display_name: PilotV 成果台
display_name_en: PilotV Artifacts
description: "PilotV 成果台：登记交付物、读取正文、收取评审批注、闭环返工。当用户说「登记一下成果」「发布到成果台」「把结果给我评审」「等评审反馈」「看看返工意见」「成果台里还有什么」，或任务产出了图片、图纸、三维模型、网页、视频、文档、报告等需要人看并给意见的交付物时使用。默认不把交付物只留在对话里 —— 登记进成果台，人才能框选批注、改完能继承意见。"
description_zh: "PilotV 成果台：登记交付物、读取正文、收取评审批注、闭环返工。当用户说「登记一下成果」「发布到成果台」「把结果给我评审」「等评审反馈」「看看返工意见」「成果台里还有什么」，或任务产出了图片、图纸、三维模型、网页、视频、文档、报告等需要人看并给意见的交付物时使用。默认不把交付物只留在对话里 —— 登记进成果台，人才能框选批注、改完能继承意见。"
description_en: "PilotV Artifacts Console: register deliverables, read their full text, collect human review annotations, and close the rework loop. Use when the user says register this deliverable, publish it to the console, send it for review, wait for review feedback, show rework comments, or what is in the console, or whenever a task produced an image, drawing, 3D model, web page, video, document or report that a human needs to look at and comment on. Do not leave deliverables only in the chat: publish them so people can annotate them and revisions inherit the feedback."
---

# PilotV 成果台

成果台是一个**给人看并给意见**的地方。你做完一个交付物，登记进去，人在网页上打开、
框选、批注；你改完发新版本，标注自动继承。这样"做—看—改"的闭环不靠人记得来提醒你。

本会话若已加载 `pilotv-artifacts` MCP，工具名是 `mcp__pilotv-artifacts__*`。

## 硬规则（先读这四条）

1. **交付物要登记，不要只发链接。** 做完一件能给人看的东西，立刻 `publish_artifact`。
   只在对话里贴路径，等于没交付 —— 人没法框选批注，也没法留痕。
2. **文本类成果要读正文，不能只报"已生成"。** 报告、文档、代码之外的说明性产出，
   用 `get_artifact_text` 把内容取回来，让用户真的看到内容，而不是一个文件名。
3. **改完必须带 `parent_id` 发新版本。** 不带 `parent_id` 就是两件独立成果，
   评审意见不会继承，等于返工白做。
4. **发布前确认文件真的存在。** 路径写错时 `publish_artifact` 会直接失败；
   失败就报告真实错误，不要换个名字糊弄过去。

## 工具

| 工具 | 用途 |
|---|---|
| `publish_artifact` | 登记一件交付物，返回成果 id 和评审地址 |
| `list_artifacts` | 列成果台内容，可按类型/状态/项目/关键词过滤 |
| `get_artifact` | 取一件成果的详情：状态、文件、有无可显示内容、标注 |
| `get_artifact_text` | 读文本类成果（md/json/csv/html 等）的正文 |
| `get_artifact_feedback` | 取人留的批注（默认只取还没处理的） |
| `wait_artifact_rework` | 阻塞等返工派发，超时返回空不报错 |
| `compare_artifact_versions` | 比两个版本：哪些意见解决了、还开着、丢了 |
| `annotate_artifact` | 自己补一条批注说明 |

## 打开成果台（界面面板）

`publish_artifact` 和 `list_artifacts` 带界面声明：调用后宿主会把**成果台面板**
直接嵌进对话里（沙箱 webview，不用另开浏览器）。

所以这些说法都要落到 `list_artifacts`（不带过滤条件）：

- 「打开成果台」「让我看看台里有什么」「成果台在哪儿」「面板打开一下」

不要回答「请访问 http://127.0.0.1:XXXX」——那是退路，不是正常路径。
只有面板打不开、或用户明确要浏览器全屏时，才给 URL。

## 类型（kind）

`page` 网页 ｜ `image` 图片 ｜ `video` 视频 ｜ `drawing` 图纸 ｜ `model3d` 三维模型 ｜ `doc` 文档

按文件实际形态选。CAD 导出的 PDF/图纸用 `drawing`，STEP/STL/GLB 用 `model3d`，
Markdown/JSON/CSV 用 `doc`。

## 标准流程

**第一次交付**

```
publish_artifact(kind="model3d", title="咖啡机机身 3D 模型", path="/abs/path/model.glb",
                 project="coffee-machine")
```

拿到 `artifact_id` 后**主动告诉用户**："已登记，可以在这个地址看和批注：<review_url>"。

**收意见并返工**

```
get_artifact_feedback(artifact_id="art_xxx")        # 取待处理意见
publish_artifact(kind="model3d", title="咖啡机机身 3D 模型 v2",
                 path="/abs/path/model_v2.glb", parent_id="art_xxx")
```

带 `parent_id` 后未解决的标注会自动继承到新版本，仍是"未解决"状态。

**等返工（交付完可以阻塞等）**

```
wait_artifact_rework(artifact_id="art_xxx", timeout=25)
```

返回 `woke=true` 说明有人打回返工，接着取意见、改、发新版本。
`woke=false` 只是这段时间没人返工，继续干别的 —— **这不是错误，不要重试到超时**。

**交付前自查**

```
compare_artifact_versions(artifact_id="art_v2")
```

`kept_open` 或 `dropped_open` 非空就说明还有意见没解决，别急着宣布完成。

## 失败时怎么处理

| 现象 | 你该做的 |
|---|---|
| `文件不存在` | 路径错了。用真实绝对路径重试，别改标题糊弄过去 |
| `不是文件` | 传了目录。改成文件本身 |
| `成果不存在` | id 写错或成果已删。先 `list_artifacts` 确认 |
| `displayable: false` | 这条成果在库里但没有可显示的文件内容，看 `displayable_reason`：通常是 0 字节或源文件被清理了。**如实告诉用户**，不要谎称已展示 |
| `get_artifact_text` 说不是文本类型 | 二进制类成果（模型/图片）本来就没正文，改用 `get_artifact` 看元信息或直接给下载链接 |

## 边界

- 成果台是**给人评审**的地方，不是日志系统。别把每一步中间产物都登记，只登记能给人看的成品。
- 不要把密码、密钥、令牌登记成成果，也不要放进 `notes`。
- 三维模型的内置预览是简化版；需要专业看模型时，给用户原始文件路径或下载链接。
- 成果台不替代 Git。代码类产出该进版本库的还是进版本库。
