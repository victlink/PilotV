# PilotV 协作约定（WorkBuddy × OpenCode 共用）

本仓库同时由 **WorkBuddy** 和 **OpenCode 桌面版** 两个 agent 在同一台机器上开发，共用**同一份工作树**。
git 是两边唯一的同步媒介——不通过复制目录、不通过另建分支目录来"同步"。

## 唯一工作目录

- 本机代码树：`C:\Users\music\projects\pilotv`（本文件所在目录）
- NAS 对应目录：`/vol3/1000/Work/00/PilotV`
- `C:\Users\music\Documents\Work\PilotV` 只有 README 等文档、**没有 .git，不是代码树**，不要在那里改代码，也不要把它当项目打开。

## 开工与收工

1. 开工先跑 `git status --short` 和 `git log -1 --oneline`，看清对方留下的未提交改动。
2. 发现不属于本次任务的改动：**不要覆盖、不要回滚**，保留并在结论里说明。
3. 收工时明确交代：改了哪些文件、是否已提交、还有哪些未提交改动（方便对方接着做）。
4. 需要跨会话交接时，写 `docs/handoff-YYYYMMDD-<主题>.md`；已有 `.HANDOFF-artifacts-console.md` 与 `docs/handoff-*.md` 可作为背景资料。

## 避免互相踩踏

- 按**任务或文件**分工；两边不要同时编辑同一个文件。
- 对方正在跑的任务若涉及同一批文件，先等其提交或明确说明，再动手。
- 严禁 `git reset --hard`、`git clean -fd`、`git push --force`、`git checkout -- <file>` 覆盖对方未提交成果。
- 不要 `git worktree remove` 或删除历史备份目录；NAS 主仓注册了多个 worktree。

## 提交与推送

- 小步提交，提交信息写清楚改了什么、为谁改的。
- 本机密钥未注册 GitHub，**本机不能 push 到 `origin`**；对外推送统一在 NAS 侧执行。
- remote：`origin` = GitHub，`nas` = NAS 主仓，`hub` = NAS 裸仓中转。判断本机是否落后，先 `git fetch nas` 再看，不要凭本地 `origin/main` 旧引用判断。

## 环境注意事项

- OpenCode 的仓库发现依赖执行 `git rev-parse ...`，其后台服务必须能在 PATH 中找到 `git.exe`。
- 如果 OpenCode 显示"没有 git 仓库"或分支/改动列表为空：**先确认它打开的是上面的唯一工作目录**，再完全退出并重启 OpenCode（含后台 `opencode-cli.exe serve` 服务），让它继承含 Git 的 PATH。
- 仓库本身是否正常，以命令行 `git status` 为准；界面显示不可靠时不要执行"初始化仓库"，以免产生冲突。

## 其它

- 约定以实时 `git status` / 文件内容为准，不要假设某个历史状态仍然成立。
- 本文件只约定协作方式，不替代 README 里的架构与技术说明。
