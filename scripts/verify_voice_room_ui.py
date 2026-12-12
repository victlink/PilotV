"""语音聊天室 UI 静态契约校验：hook、状态控件、REST 字段、安全约定。

不依赖运行中的服务，只读源码文本；可在部署前快速跑。
跑法：python scripts/verify_voice_room_ui.py
"""
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]

FILES = {
    "html": ROOT / "static" / "rooms.html",
    "js": ROOT / "static" / "rooms.js",
    "css": ROOT / "static" / "rooms.css",
    "store": ROOT / "artifacts_store.py",
    "console": ROOT / "artifacts_console.py",
    "mcp": ROOT / "artifacts-mcp.mjs",
    "gateway": ROOT / "service" / "pilotv_gateway.mjs",
    "proxy": ROOT / "pilotdeck-mobile" / "upstream-official" / "ui" / "server"
             / "services" / "pilotvArtifactsProxy.js",
}

failures = []


def check(label, text, needles):
    for needle in needles:
        if needle not in text:
            failures.append(f"{label}: 缺少 {needle!r}")


def main():
    text = {}
    for key, path in FILES.items():
        if not path.is_file():
            failures.append(f"文件不存在: {path}")
            text[key] = ""
        else:
            text[key] = path.read_text(encoding="utf-8")

    # 入口与路由链
    check("gateway", text["gateway"], ["pathname === '/rooms'", "return 'artifacts'"])
    check("proxy", text["proxy"], ["pathname === '/rooms'"])
    check("console", text["console"], [
        'r.add_get("/rooms"',
        'r.add_post("/api/artifacts/rooms/{rid}/speak/next"',
        'r.add_post("/api/artifacts/rooms/{rid}/speak/skip"',
        'r.add_post("/api/artifacts/rooms/{rid}/speak/interrupt"',
        'r.add_post("/api/artifacts/rooms/{rid}/speak/restart"',
        "_is_rollcall_summary",
        "update_room_message_audio",
        "async def api_room_speak_interrupt",
        # 第三轮（直播形态）：话筒静音 409 + 禁言立刻掐发言
        "host-mic-muted", "await orch.speak_mute(",
    ])

    # 数据层契约
    check("store", text["store"], [
        "speak_order_json", "speak_cursor", "speak_state",
        "speak_awaiting_consumed_seq", "last_input_seq",
        "def set_speak_order", "def begin_speak_turn", "def finish_speak_turn",
        "def skip_speak_turn", "def reset_speak_round",
        "def get_member_input_seq", "def set_member_input_seq",
        "def incremental_messages", "def update_room_message_audio",
        "kind IN ('text','voice')", "MAX(last_input_seq,?)",
        # 第二轮：身份/输入方式/人格 + 打断原子方法
        "ROOM_INPUT_MODES", "def _backfill_room_member_identity",
        "def interrupt_speak_turn",
        '("input_mode", "TEXT")', '("is_host", "INTEGER")',
        '("character", "TEXT")', '("background", "TEXT")',
        # 第三轮（直播形态）：人数上限 / 主持话筒 / 禁言
        '("capacity", "INTEGER")', '("host_mic_on", "INTEGER")',
        '("muted", "INTEGER")', "def skip_muted_member",
        # v4 修复：skip_muted_member 只认"他正是被等的发言者"，排队者由
        # speak_next 懒跳过；全员禁言时用 end_speak_round 收尾本轮。
        "def end_speak_round",
        "state NOT IN ('skipped','listening')",
        "ROOM_MAX_CAPACITY",
    ])
    # 高危点：ALTER 必须可空，绝不能出现带 DEFAULT 的 input_mode/is_host
    for bad in ('("input_mode", "TEXT NOT NULL', '("is_host", "INTEGER NOT NULL',
                '("capacity", "INTEGER NOT NULL', '("host_mic_on", "INTEGER NOT NULL',
                '("muted", "INTEGER NOT NULL'):
        if bad in text["store"]:
            failures.append(
                f"store: ALTER 声明 {bad!r} 会让回填守卫失效（必须可空）")

    # 编排器：打断链路 + 闸门 + 人格注入
    orchestrator = ROOT / "room_orchestrator.py"
    if not orchestrator.is_file():
        failures.append(f"文件不存在: {orchestrator}")
    else:
        orch_text = orchestrator.read_text(encoding="utf-8")
        check("orchestrator", orch_text, [
            "def _abort_member_turn", "async def speak_interrupt",
            'abort_turn', "_INTERRUPT_RE",
            'record_delivery(room_id, trigger_seq, mid, "interrupted"',
            "[你的人格设定 · 性格]", "[你的人格设定 · 知识背景]",
            "不能由模型发言",
            # 第三轮：禁言闸门 + 话筒静音后立刻停发言
            "def _is_muted", "async def speak_mute", "skip_muted_member",
            "该成员已被禁言",
            # v4 修复：speak_next 的懒跳过 + 全员跳过时的分类错误码
            "speak-all-muted", "end_speak_round", "skipped_names",
            "speak-order-not-model", "skipped_not_model",
        ])
        # 打断三步顺序：先摘超时、再 abort、最后原子清 awaiting
        order_idx = [orch_text.find("self._cancel_timeout(room_id, mid)"),
                     orch_text.find("await self._abort_member_turn(member, reason)"),
                     orch_text.find("store.interrupt_speak_turn(")]
        if -1 in order_idx or order_idx != sorted(order_idx):
            failures.append(
                "orchestrator: 打断三步顺序错乱（必须 摘超时 → abort → 清 awaiting）")
        # 判点必须走身份/输入方式
        for bad in ("role\") == \"host\"", "role\") == \"human\""):
            if bad in orch_text:
                failures.append(f"orchestrator: 仍按 role 判断 {bad!r}")

    # MCP 身份兜底
    check("mcp", text["mcp"], ["member_id", "post_room_message"])

    # 静态页 UI hook
    check("rooms.html", text["html"], [
        'id="speak-controls"', 'id="speak-order"', 'id="speak-next"',
        'id="speak-skip"', 'id="speak-interrupt"', 'id="model-options"',
        'list="model-options"', 'id="speak-order-add"', 'id="speak-state"',
        # 第二轮表单：输入方式 + 主持勾选 + 人格两栏 + 会话联动
        'name="input_mode"', 'name="is_host"', 'name="character"',
        'name="background"', 'id="member-input-mode"', 'id="session-field"',
        # 第三轮（直播形态）：主视频位 + 图标栏 + 主持控制条
        'id="live-main"', 'id="live-main-ph"', 'id="live-main-pin"',
        'class="live-rail stage-layer"', 'id="mic-toggle"', 'id="toggle-orientation"',
        'id="open-output"', 'id="output-bar"',  # 独立直播输出窗口（给 OBS 采集）
        'id="output-fullscreen"', 'id="output-close"',
        'id="capacity-badge"', 'id="mic-hint"', 'id="members-full"',
        'name="capacity"',
    ])
    # 第三轮修复：模型必须能从模型库下拉选；舞台三块图层可拖/可缩放/可调层；
    # 房间不允许删掉最后一个主持人（删了整间房就永久失聪）。
    check("rooms.html", text["html"], [
        'id="member-model"', 'id="model-custom-field"',
        'id="toggle-free-layout"', 'id="stage-layerbar"',
        'id="caption-lines"', 'id="stage-roster-list"',
        'data-layer="main"', 'data-layer="caption"', 'data-layer="roster"',
        'data-layer-grip="main"', 'data-layer-resize="caption"',
        'data-layer-z="roster"', 'id="layer-reset"',
        # 第五轮（单画布）：三块图层叠在同一块画布上；画面可取景裁剪、
        # 单个图标能拖到任意位置。
        'id="stage-icons"', 'data-layer-pan="main"',
        'data-layer-resize="main:nw"', 'data-layer-resize="caption:ne"',
    ])
    check("rooms.js", text["js"], [
        "function applyStageFree", "function applyStageLayout",
        "function initLayerEditing", "function syncStageFromStorage",
        "function captionLineNode", "function ensureModelOption",
        "function setLayerZ", "STAGE_LAYOUT_KEY", "STAGE_FREE_KEY",
        "stage-free", "layer-grip", "is-resizing",
        # 第五轮（单画布）：默认三层叠加、按横竖屏给默认构图、画面取景、
        # 单个图标自由摆放、画布按比例自适应。
        "function applyIconLayout", "function initIconEditing",
        "function applyVideoCrop", "function syncOrientationPreset",
        "function fitStage", "STAGE_LAYOUT_DEFAULT_PORTRAIT",
        "STAGE_LAYOUT_DEFAULT_LANDSCAPE", "objectPosition",
    ])
    check("rooms.css", text["css"], [
        "html.stage-free", ".stage-layerbar", ".layer-grip", ".layer-resize",
        ".caption-lines", ".caption-line", "body.output #stage",
        # 第五轮（单画布）：一块画布 + 三块绝对定位图层；画面按 cover 裁切；
        # 单个图标按自身宽度缩放（cqw）。
        "#stage .stage-layer", ".stage-icons", "object-fit: cover",
        "container-type", "cqw",
    ])
    check("store", text["store"], [
        "def ensure_host_member", "唯一的主持人不能移除",
    ])
    check("orchestrator", orch_text, [
        "def _has_host_member", "unattributed_host", "ensure_host_member",
        "async def list_models", "model_catalog_list",
    ])
    if 'name="role"' in text["html"]:
        failures.append("rooms.html: 成员表单仍有 role 下拉（应改为输入方式 + 主持勾选）")
    check("rooms.js", text["js"], [
        "function memberStatus", "function renderSpeakOrder",
        "function loadModels", "function postSpeak", "function refreshRoom",
        "function applyTheme", "function onSpeakEvent", "function syncSessionField",
        "'room.speak'", "pilotv-room-theme", "pilotv-room-ready",
        "dataset.status", "dataset.memberId", "已消费至",
        "postSpeak('restart')", "postSpeak('skip')", "postSpeak('interrupt')",
        "suppressedAutoplay", "stopMemberAudio",
        "input_mode", "is_host", "interrupted",
        "/api/artifacts/models?includeAuto=true",  # 成果台自己的模型目录（原 /api/models 在 webui 上）
        "textContent",  # 安全约定：外部文本仍走 textContent
        # 第三轮（直播形态）：主视频位 / 图标栏 / 横竖屏 / 话筒 / 禁言 / 人数
        "function renderLiveMain", "function renderLiveRail",
        "function renderLiveControls", "function setMemberMuted",
        "function applyOrientation", "function hostMicOn",
        "function roomCapacity", "function setMainPin",
        # 独立输出窗口：控制页弹窗 + 视频流同源共享 + 状态跨窗同步
        "function openOutputWindow", "function syncOutputVideo",
        "function notifyOutput", "__pilotvGetVideo",
        "pilotv-output-sync", "window.open", "addEventListener('storage'",
        "requestFullscreen", "fullscreenchange", "outputMode",
        "pilotv-room-orientation", "pilotv-room-pin",
        "orient-landscape", "orient-portrait",
        "host_mic_on", "muted",
        # 「下一位」懒跳过之后要如实提示跳过了谁
        "out.skipped",
        # 房间 API 的 409 只显示中文：错误码映射表 + 排查用的 console.warn
        "function roomErrorText", "ROOM_ERROR_TEXT",
        "host-mic-muted", "speak-all-muted", "speak-budget-exhausted",
        "console.warn",
    ])
    # 错误横幅可关闭：fixed 浮层会挡住右上角按钮，必须点一下即关 + 定时自动收。
    check("rooms.js", text["js"], [
        "box.addEventListener('click', clearError)",
        "errorTimer = setTimeout(",
    ])
    # 成员设置只留用户要选的：session key 后端自动生成（界面隐藏），
    # 模型下拉只有 model 成员显示（form-scoped 与顶层入口都要联动）。
    check("rooms.html", text["html"], [
        'data-f="model-field"',
        'type="hidden" name="session_key"',
    ])
    check("rooms.js", text["js"], [
        "formPart(form, 'model-field')",
        "modelField.hidden = mode !== 'model'",
        "modelLabel.hidden = mode !== 'model'",
        "sessionField.hidden = true",
    ])
    # 存储层：session key 自动生成 + 安卓 App 能排入发言顺序。
    check("store", text["store"], [
        'session_key = f"pilotv-{room_id}-{uuid.uuid4().hex[:12]}"',
        'if mode not in ("model", "android_app")',
    ])
    # is_host 必须恒发 0/1：不能进"空值删除"循环
    js_text = text["js"]
    if "is_host: data.is_host ? 1 : 0" not in js_text:
        failures.append("rooms.js: 成员表单必须恒发 is_host 0/1")
    emptiness_loop = "for (const k of ['character', 'background', 'session_key'"
    if emptiness_loop in js_text:
        loop_segment = js_text[js_text.find(emptiness_loop):]
        loop_segment = loop_segment[:loop_segment.find("}")]
        if "is_host" in loop_segment:
            failures.append("rooms.js: is_host 不能进空值删除循环（否则取消不了主持）")
    check("rooms.css", text["css"], [
        ".member-status[data-status=", ".speak-order-item.current",
        "#speak-controls", 'data-status="interrupted"',
        # 主题令牌：浅色默认 + html.dark
        ":root {", "html.dark {", "--panel-2", "#speak-interrupt",
        # 第三轮（直播形态）：舞台解剖 + 横竖屏 + 禁言态
        ".live-main", ".live-tile", ".stage-scroll", ".live-rail",
        "html.orient-landscape", "html.orient-portrait",
        'data-status="muted"',
        # 独立输出窗口：只留画面，隐藏聊天/控制条，工具条 hover 才显现
        "html.room-output", "body.output #messages-wrap",
        "body.output .stage-scroll", "#output-bar",
    ])
    # 第七轮：对话框上方的"成员/图层"两个框撤掉、设置项收进设置抽屉；
    # 画布预览与独立输出窗口一致（默认锁布局），可调缩放比例、可切横竖屏；
    # 点头像 = 三态开关（未发言→请他发言 / 有人在说→排队 / 已在说或在排→取消）。
    check("rooms.html", text["html"], [
        'id="stage-scroll"', 'id="stage-zoom"', "画面与舞台",
        'value="1">适应窗口',
    ])
    check("rooms.js", text["js"], [
        "function toggleSpeech", "function enqueueSpeech",
        "function cancelQueuedSpeech", "function cancelSpeakingSpeech",
        "function speakingMemberId", "function applyStageZoom",
        "STAGE_ZOOM_KEY", "pilotv-stage-zoom-v1",
        "speak/interrupt",
    ])
    check("rooms.css", text["css"], [
        ".stage-scroll", ".stage-menu-panel .menu-field", ".stage-settings-row",
    ])
    # 视频设备先选后开：设置里给占位项，startVideo 必须有 exact deviceId 闸门。
    # video:true 的"浏览器自己挑默认设备"会挑中笔记本摄像头而不是采集卡。
    check("rooms.js", text["js"], [
        "请选择摄像头 / 采集卡…",
        "video: { deviceId: { exact: videoDeviceId } }",
        "VIDEO_DEVICE_KEY",
        "请先到「设置 → 主持人 → 摄像头 / 采集卡」选定视频设备",
    ])
    if "video: true" in text["js"]:
        failures.append("rooms.js: 视频开关又退回 video:true（没选设备也会开默认摄像头）")
    # 主画面拖动/缩放的显式入口在设置里；输出窗口强制只读。
    check("html", text["html"], ['id="stage-edit-settings"'])
    check("js", text["js"], [
        "stage-edit-settings", "stageFree && !outputMode",
        "data-layer-grip", "data-layer-resize",
    ])
    # 清屏：只删消息会让 seq 归零但 last_input_seq 留着，房间从此不再投递。
    check("html", text["html"], ['id="clear-transcript"'])
    check("js", text["js"], [
        "room.messages_cleared",
        "'/messages'", "method: 'DELETE'",
        "speechQueue = []", "resetVoice()",
    ])
    check("console", text["console"], [
        'r.add_delete("/api/artifacts/rooms/{rid}/messages", api_room_clear_messages)',
    ])
    check("store", text["store"], [
        "def clear_room_messages",
        "UPDATE room_members SET last_input_seq=0",
        "room.messages_cleared",
    ])
    # 回归闸门：图层条与成员/媒体控件必须待在设置抽屉里 —— 回到对话框上方
    # 就等于把这轮删掉的两条框又加回来了。
    html_text = text["html"]
    drawer_at = html_text.find('id="settings-drawer"')
    for needle, label in (('id="stage-layerbar"', "图层条"),
                          ('id="capacity-badge"', "成员数"),
                          ('id="video-device"', "视频设备"),
                          ('id="host-image-btn"', "主持人画面")):
        at = html_text.find(needle)
        if at < 0:
            failures.append(f"rooms.html: 找不到 {needle}")
        elif drawer_at < 0 or at < drawer_at:
            failures.append(
                f"rooms.html: {label} ({needle}) 又跑到了设置抽屉外面"
                "（会在对话框上方多出一条框）")
    # 回归闸门：点图标必须是三态开关，不能回到"无脑 push 一条"
    if "speechQueue.push({ memberId: m.member_id, text });" in js_text \
            and "function toggleSpeech" not in js_text:
        failures.append("rooms.js: 点头像又变回无条件入队（连点两下会重复点名）")

    # 主题桥：子侧必须校验同源
    if "event.origin !== location.origin" not in js_text:
        failures.append("rooms.js: postMessage 必须校验 event.origin === location.origin")

    # BUG-3 守卫：speak/next 的成功返回必须把 skipped* 三个字段透传给前端。
    # 少透一个，rooms.js 里"「下一位」跳过了谁"的提示就永远不出现（前端代码成了
    # 不可达分支），用户只会看到"怎么换了个人"。
    console_text = text["console"]
    start = console_text.find("async def api_room_speak_next")
    seg = console_text[start:] if start >= 0 else ""
    next_def = seg.find("\nasync def ", 1)
    if next_def > 0:
        seg = seg[:next_def]
    if start < 0:
        failures.append("console: 找不到 api_room_speak_next")
    else:
        for key in ("skipped", "skipped_muted", "skipped_not_model"):
            if f'"{key}"' not in seg:
                failures.append(
                    f"console: api_room_speak_next 成功返回丢了 {key}"
                    "（前端「跳过了谁」的提示会成为死代码）")

    # 画布必须按播出比例定宽高（竖屏 9:16 / 横屏 16:9）。只写 aspect-ratio +
    # max-height 时，列宽比「高×16/9」更宽就会被压成 3.4:1 的长条（1600×1000
    # 实测），所以宽高都要由同一个 --stage-h 反推，JS 的 fitStage 再兜一层。
    for css_needle in ("calc(var(--stage-h) * 16 / 9)",
                       "calc(var(--stage-h) * 9 / 16)"):
        if css_needle not in text["css"]:
            failures.append(
                f"rooms.css: 画布缺 width: {css_needle}（比例会塌成长条）")

    # 错误文案守卫：房间页不许把后端 JSON 原文拼进用户可见文案
    if 'msg += `：${detail}`' in js_text:
        failures.append("rooms.js: 仍在把响应原文拼进错误横幅（会显示 JSON）")

    # 安全约定：不得引入 innerHTML / javascript: 链接。
    # 只查真正的代码行 —— 文件头注释里本来就会写「绝不 innerHTML」「javascript: 一律拒绝」。
    # 第六轮：图标只留"圆头像 + 右上角名字 + 环色/短词状态"；
    # 语音改成一个播放器串行播（不叠音、不重播）；主持人插话即静音并在说完后续说。
    check("rooms.js", text["js"], [
        "function statusWord", "tile-state",
        "function enqueueVoice", "function pumpVoice", "function syncVoiceQueue",
        "function stopVoice", "function resetVoice", "voiceBaseline",
    ])
    check("rooms.css", text["css"], [
        "#stage .live-tile .tile-state",
        '#stage .live-tile[data-status="speaking"]',
        "#stage .live-tile .tile-name",
    ])
    check("orchestrator", orch_text, [
        "def _schedule_resume", "async def _resume_after", "def _resume_member",
        "_RESUME_HINT", "resume=True",
    ])
    # 第七轮：随口附和（嗯/对/好的…）不打断；声音只在输出窗口放。
    check("rooms.js", text["js"], [
        "return voiceEnabled && autoplayAgent && outputMode",
        "function markVoiceBlocked", "function unblockVoice",
    ])
    check("orchestrator", orch_text, [
        "def _is_casual_ack", "_ACK_WORDS",
    ])
    # 屏幕自适应：窄屏房间列表是抽屉、画布尺寸按真实占位算、视口变化要重排。
    check("rooms.html", text["html"], [
        'id="toggle-rooms"', 'id="close-rooms"', 'id="rooms-scrim"',
        'class="mobile-only"',
    ])
    check("rooms.js", text["js"], [
        "function initResponsive", "function setRoomsOpen",
        "function onViewportChange", "matchMedia('(max-width: 899px)')",
        "matchMedia('(max-height: 500px) and (max-width: 899px)')",
    ])
    check("rooms.css", text["css"], [
        "@media (max-width: 899px)", "@media (max-width: 600px)",
        "@media (min-width: 900px) and (max-width: 1180px)",
        "@media (max-height: 500px) and (max-width: 899px)",
        "env(safe-area-inset-bottom)", "touch-action: pan-x pan-y",
    ])
    # 回归闸门：语音只在输出窗口放 —— 控制页一旦也播，两边就是双份声音。
    if "voiceEnabled && autoplayAgent && !outputMode" in text["js"]:
        failures.append(
            "rooms.js: 控制页又在自己放语音（会和输出窗口叠成双份声音）")
    # 回归闸门：逐条消息各挂一个 <audio> 会自动播，多 agent 时必然叠音/循环念
    if "function renderAudio" in text["js"]:
        failures.append(
            "rooms.js: 又出现逐条消息播放器（会导致多 agent 叠音 + 转录刷新即重播）")

    # 第八轮：主持人 = 画面主体（摄像头 / 全屏自定义图片），不占圆形图标；
    # 话筒有输入时画面亮「正在发言」提示（控制页与输出窗口同步）。
    check("rooms.html", text["html"], [
        'id="live-main-image"', 'id="live-mic-live"',
        'id="host-image-btn"', 'id="host-image-file"', 'id="host-image-clear"',
    ])
    check("rooms.js", text["js"], [
        "const HOST_IMAGE_KEY", "function hostStageImage", "function setHostStageImage",
        "function readStageImageFile", "function applyMicLive", "function setMicLive",
        "members.filter((m) => !m.is_host)",
        "setMicLive(vadSpeaking",
        "if (event.key === HOST_IMAGE_KEY)",
    ])
    check("rooms.css", text["css"], [
        ".live-main-image", ".live-mic-live",
        "html.mic-live #stage .live-main",
    ])
    # 回归闸门：主持人不能又长回圆形头像（主位是画面，不是图标）。
    if "live-main-avatar" in text["html"]:
        failures.append(
            "rooms.html: 主持人主位又出现圆形头像占位（应当用名字 + 画面图）")
    # 回归闸门：主持人不能被放回图标栏 —— 否则画面上的人和图标里的人重复。
    # （别处渲染成员列表当然还要遍历 members，所以只认图标栏那一个循环。）
    if "for (const m of railMembers) {" not in text["js"]:
        failures.append(
            "rooms.js: 图标栏没有用 railMembers 遍历（主持人会重复出现）")

    code_lines = [line for line in text["js"].splitlines()
                  if not line.lstrip().startswith(("*", "//"))]
    code = "\n".join(code_lines)
    for bad in ("innerHTML", "javascript:"):
        if bad in code:
            failures.append(f"rooms.js: 违反安全约定，出现 {bad!r}")

    if failures:
        print("IS_PASS: NO")
        for item in failures:
            print(" -", item)
        return 1
    print("IS_PASS: YES")
    print(f"校验通过：{len(FILES)} 个文件的静态契约全部满足。")
    return 0


if __name__ == "__main__":
    sys.exit(main())
