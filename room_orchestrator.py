"""项目室编排器。

房间里有人/agent 发言之后，谁该动、怎么动，全部在这里决定：

  1. 订阅 store.bus 上的 "room.message" 事件（消息一落库就 publish）
  2. 解析 @成员 → 拿到该成员的 session_key
  3. 会话正忙 → steer_turn 插进当前 turn；空闲 → submit_turn 起新 turn
  4. 投递结果写 room_deliveries：重启后不重复投递

刻意不做的事：不把 agent 的产出自动搬回房间。回写由发言者自己调
post_room_message（MCP 工具）完成 —— 明文必须由发言者自己盖章，
编排器不替它编。

语音聊天室（rollcall 点名制）的投递语义：
  · 主持人（role=host）说话 → 转写落库 → 房间消息 → 编排器介入
  · host 发言里 @ 到谁，就只投给谁（真投递，起 turn）
  · host 没 @ 任何人 → 所有非 human 成员记 listening（听见但不回），
    不发消息、不烧 token。它们下次被点名时带着完整上下文回答。
  · 「不重复自己的内容」是双保险：指令里带上该成员的历史发言做提示，
    存储层用内容指纹做硬保证（重复的直接被判 dup_hit，不写库）。

投递语义必须说清楚，别自欺：
  · steer_turn 返回 accepted=true 只表示「已入队」，不等于「已被应用」。
    本模块把它记成 state=accepted，等真跑完由 agent 自己回一条消息说明结果。
  · submit_turn 没有受理回执：服务端只在 turn 结束时推一个 final 事件帧。
    所以这里在发出前就记 state=submitted（宁可漏投也不要重复投）。
  · 任务切换（room.task_id 变了）后，旧任务的消息不再投。

连接语义也得说清楚，别自欺：
  · gateway 连不上**不能**拒绝启动 —— console 未必比 gateway 先起来，
    token 也可能还没写好。连接由后台任务维持：退避重试，掉线就重连。
  · gateway 不在线时来的消息，明确记成 failed，不排队、不重放。
    补发等于把历史重放一遍 —— 房间里的会话可能已经被人接手了，
    再叫醒一次就是重复驱动。
"""
from __future__ import annotations

import asyncio
import inspect
import json
import os
import re
import time
from dataclasses import replace, fields

import aiohttp

from android_app_adapter import AndroidAppAdapter, get_android_app_config

PROTOCOL_VERSION = "1.1"
# gateway 只认 cli/tui/web/feishu/test 这几个 clientName
CLIENT_NAME = "cli"
CLIENT_VERSION = "pilotv-room/1"

# 18789 是 PilotV 自带的 gateway server 端口（upstream GatewayServer.ts:54
# 的默认值，只绑 127.0.0.1）。3001 是应用/UI 那个 server —— 它的 /ws 是聊天
# 通道，HTTP 升级就要鉴权，会直接 401。两边路径都叫 /ws，别混。
DEFAULT_WS_URL = "ws://127.0.0.1:18789/ws"

# 一个房间一生只允许这么多次自动投递。
#
# 为什么要有硬上限：房间是「A @ B，B @ A」的形状时，每一轮都会再产生一条
# 消息、每条消息又触发一次投递 —— 没有上限就是无限递归，把 token 和会话烧光。
# 20 次足够一个真实项目走完「派活 → 评审 → 返工 → 验收」几轮。
# 用完以后房间仍然照常记录明文，只是不再自动叫醒 agent；
# 要继续就在网页上明确新建房间。这是**有意的刹车**，不是故障。
ROOM_DELIVERY_BUDGET = int(os.environ.get("PILOTV_ROOM_DELIVERY_BUDGET", "20"))

# 顺序/点名制下，被叫成员必须在这个秒数内回写总结，否则自动跳过并推进下一位。
# 超时不推进该成员的 last_input_seq —— 内容留给下一位或下一轮补，不丢。
# 一轮发言的等待上限。为什么不是 60s：远端模型（oMlx/Qwen4 这类跑在另一台
# 机器上的）单轮实测能跑到 170s 左右 —— 60s 就把"正在认真回答"判成"超时"，
# 房间里的表现就是"点了头像，没人回"，而它的回复其实随后就落库了。
# 宁可多等一会儿，也不要制造这种自相矛盾的状态。
ROOM_SPEAK_TIMEOUT_SEC = int(os.environ.get("PILOTV_ROOM_SPEAK_TIMEOUT_SEC", "240"))

# 主持人的"刹车词"。命中即打断当前发言人（优先于点名/下一位等一切指令）。
# 只匹配主持人自己的发言：别人说"停"不该停掉别人的话。
# 单个「停」也算：真实口令是「停一下 / 停停 / 先停」，写死"停止"会漏掉最口语的那句。
_INTERRUPT_RE = re.compile(r"(打断|停|打住|interrupt)", re.IGNORECASE)

# 主持人的「随口附和」：嗯/对/好的/有道理/哈哈… 这类只是点头，不是导播指令。
# 为什么必须单独识别：现在"主持人一开口就打断"是很强的行为，主持人每"嗯"一声
# 都会让正在念稿的 agent 静默、1.5s 后再被叫起来"接着说不重复"—— 观众看到的是
# 画面和声音一起抖动，而主持人本意只是表示"我在听"。
# 判据刻意保守（整句只由应和词 + 语气助词构成才算），宁可漏判也不能把真正的
# "停 / 换人 / 你来说" 当成附和。
_ACK_WORDS = (
    "原来如此", "太棒了", "说得对", "有道理", "有意思", "好的", "好滴", "好啊",
    "好吧", "行的", "行吧", "可以啊", "确实", "没错", "同意", "赞同", "收到",
    "明白", "了解", "厉害", "漂亮", "不错", "真好", "挺好", "精彩", "嗯", "恩",
    "对", "是", "好", "行", "可以", "哈哈", "哈", "呵", "赞", "牛", "棒",
    "okay", "ok", "yes", "nice", "good",
)
# 剩下的只能是语气助词/口头填充字：这些不携带任何"谁来说/要不要停"的信息。
_ACK_FILLERS = set("我也这那个句话真的很挺就太啊呀哦喔的了吧呢么嘛觉得都")
# 出现这些字就说明主持人在导播（换人、刹车、让人开口），绝不是附和。
_ACK_DIRECTIVE_RE = re.compile(r"(停|打断|下一位|下一个|继续|换|你|说|讲|先|等|来吧|接)", re.IGNORECASE)

# 主持人插话后，被打断的成员隔多久自动接着说下去。
# 为什么需要它：主持人一开口就让正在说的 agent 静默（见 _handle_rollcall），
# 但"静默"不等于"这一轮作废" —— 他得等主持人把这句话说完再接着说完。
# 主持人这条消息落库即代表他说完了（话筒是按下说话、松手才提交），
# 所以这里只需要一点余量，别让 agent 抢在主持人最后一个字上开口。
ROOM_RESUME_DELAY_SEC = float(os.environ.get("PILOTV_ROOM_RESUME_DELAY_SEC", "1.5"))

# 「接着说完」的续说指令：要点只有一个 —— 别从头再念一遍。
# 用户报过"同一句被反复念"，所以这里把"不要重复"写成硬约束。
_RESUME_HINT = (
    "[你上一条回复被主持人插话打断了]\n"
    "你现在被重新叫起来：先简短回应主持人上面插的那句话（如果他在问你），"
    "然后接着你被打断的地方**继续说下去**。\n"
    "严禁从头重复你被打断前已经说过的内容，也不要重新介绍一遍自己。"
)

# 连接节奏。gateway 未必比 console 先起来，所以「连一次就行」的做法不成立：
# 连不上要退避重试，掉线要重连。数字都做成可配的，测试里可以调快。
RECONNECT_INITIAL = float(os.environ.get("PILOTV_ROOM_RECONNECT_INITIAL", "1.0"))
RECONNECT_MAX = float(os.environ.get("PILOTV_ROOM_RECONNECT_MAX", "30.0"))
# 健康检查间隔：多久看一眼「连接还在不在」。socket 掉了是读循环发现的，
# 这里只决定多久之后去重连。
RECONNECT_HEALTH = float(os.environ.get("PILOTV_ROOM_RECONNECT_HEALTH", "1.0"))
# 单次连接尝试的上限。连不上就别把启动卡住 —— 剩下的交给后台重试。
CONNECT_GRACE = float(os.environ.get("PILOTV_ROOM_CONNECT_GRACE", "5.0"))


def _is_casual_ack(text: str) -> bool:
    """主持人是不是只是"随口附和"（嗯 / 对 / 好的 / 有道理 / 哈哈…）。

    用途：语音室里"主持人一开口就打断当前发言人"是很强的行为，但主持人
    一边听一边点头（"嗯""对""有道理"）也会触发它 —— agent 被打断、1.5s 后
    再被叫起来"接着说，不要重复"，观众看到画面和声音一起抖。

    判据刻意保守：
      1. 去掉标点后不超过 16 个字；
      2. 把整句里出现的应和词全部剔除，剩下的必须只是语气助词/口头填充字；
      3. 剩下的部分一旦出现"停 / 打断 / 换 / 继续 / 你 / 说 / 讲 / 先 / 等"
         这类导播字眼，一律判为**不是**附和。
    宁可按"不是附和"处理（打断一次）也不能把"停""换人"当成点头。
    """
    norm = re.sub(r"[\s，。！？、,.!?~～…—\-\"'“”‘’（）()\[\]]+", "", (text or "")).lower()
    if not norm or len(norm) > 16:
        return False
    rest = norm
    for word in sorted(_ACK_WORDS, key=len, reverse=True):
        if word and word in rest:
            rest = rest.replace(word, "")
    if not rest:
        return True
    if _ACK_DIRECTIVE_RE.search(rest):
        return False
    return all(ch in _ACK_FILLERS for ch in rest)


class GatewayError(RuntimeError):
    pass


class SnapshotError(GatewayError):
    """active_turn_snapshot 不可信。

    宁可拒绝投递，也不要在一个「可能正忙」的会话上硬起一个新 turn。
    """


def _consume(fut):
    """把 future 的异常读掉，免得 GC 时刷 "Future exception was never retrieved"。"""
    try:
        if not fut.cancelled():
            fut.exception()
    except Exception:
        pass


def _input_mode(member) -> str:
    """成员的发言来源，缺字段一律按 model 兜底。

    为什么要兜底而不是拒绝：member 字典的来源有三处 —— 存储层的 GET、
    测试里手写的假成员、以及任何外部脚本构造的对象。前两者之外的历史
    数据可能根本没有 input_mode 字段；这里按最保守的方式（模型成员）
    处理，既不会把老成员永久排除在投递之外，也不会把"话筒人"当成
    模型叫醒（那种情况下存储层已经落成 microphone 了）。
    """
    return ((member or {}).get("input_mode") or "model")


def _is_host(member) -> bool:
    """是不是主持人 —— 身份，不是职能。缺字段按「不是」处理。"""
    return bool((member or {}).get("is_host"))


def _is_muted(member) -> bool:
    """是不是被主持人禁言了。缺字段按"没有"处理。

    禁言的语义（贯穿这一整层，改的时候别只看一个函数）：
      · 不投递 —— 模型不会被叫醒，也不会被点名后的指令灌进去；
      · 不记 listening —— 连"听见了"都不记，这才是真的"不读取会话内容"；
      · 不推进 last_input_seq —— 边界停在他进小黑屋前最后一次已读的位置；
    因此解除禁言后第一次被点名，_incremental_window 会自动覆盖
    "禁言前最后已读"到"现在"的全部内容，不需要任何补投代码。
    """
    return bool((member or {}).get("muted"))


def resolve_token() -> str:
    """本地 gateway 的 token。读不到就报错，不要瞎猜。"""
    home = os.environ.get("PILOTDECK_HOME") or os.path.expanduser("~/.pilotdeck")
    path = os.path.join(home, "server-token")
    try:
        with open(path, "r", encoding="utf-8") as fh:
            token = fh.read().strip()
    except OSError as exc:
        raise GatewayError(f"读不到 gateway token: {path}") from exc
    if not token:
        raise GatewayError(f"gateway token 是空的: {path}")
    return token


class GatewayClient:
    """最小可用的 gateway WS 客户端。

    只实现编排器要用的两类调用：
      request()      → steer_turn / active_turn_snapshot 这类一次性请求
      submit_turn()  → 只走 event 流，final 帧才代表 turn 结束

    协议要点（见 upstream src/gateway/server/GatewayWsConnection.ts）：
      · hello 帧必须带 protocolVersion="1.1"，否则服务端 4001 断开
      · submit_turn 服务端**不发** response 帧，只发 event 帧，最后一帧 final=true
      · 其余方法发 response 帧 {id, ok, result}
    """

    def __init__(self, url: str, token: str, timeout: float = 30.0):
        self.url = url
        self.token = token
        self.timeout = timeout
        self.hello = None
        self.connected = False
        self._session = None
        self._ws = None
        self._reader = None
        self._pending = {}   # req_id -> future（等 response 帧）
        self._streams = {}   # req_id -> future（等 final 事件帧）
        self._seq = 0

    async def connect(self):
        """连上 gateway。

        失败一律抛 GatewayError —— aiohttp 的原始异常（ClientConnectorError、
        ServerTimeoutError……）漏到上层只会被当成「连接莫名失败」，难查。
        """
        if self.connected and self._ws is not None and not self._ws.closed:
            return self.hello
        # 重连前先把上一条连接收干净：session 不关会在 GC 时刷
        # "Unclosed client session"，那条日志会被当成噪声忽略掉。
        await self._close_transport("gateway 连接已重建，等待中的请求作废")
        session = aiohttp.ClientSession()
        self._session = session
        try:
            ws = await session.ws_connect(self.url, heartbeat=30)
            self._ws = ws
            await ws.send_json({
                "type": "hello",
                "protocolVersion": PROTOCOL_VERSION,
                "clientName": CLIENT_NAME,
                "clientVersion": CLIENT_VERSION,
                "token": self.token,
            })
            deadline = time.monotonic() + 10
            while True:
                left = deadline - time.monotonic()
                if left <= 0:
                    raise GatewayError("gateway hello 超时")
                try:
                    frame = await ws.receive_json(timeout=max(0.1, left))
                except asyncio.TimeoutError:
                    raise GatewayError("gateway hello 超时") from None
                ftype = frame.get("type") if isinstance(frame, dict) else None
                if ftype == "hello_ok":
                    self.hello = frame
                    self.connected = True
                    break
                if ftype in ("error", "response"):
                    raise GatewayError(f"gateway 拒绝握手: {frame}")
                # 别的帧（事件）先收着，握手还没完成
        except asyncio.CancelledError:
            await self._close_transport_quiet()
            raise
        except GatewayError:
            await self._close_transport_quiet()
            raise
        except Exception as exc:
            await self._close_transport_quiet()
            raise GatewayError(f"连不上 gateway {self.url}: {exc}") from exc
        self._reader = asyncio.create_task(self._read_loop())
        return self.hello

    async def close(self):
        await self._close_transport("gateway 连接已关闭")

    async def _close_transport_quiet(self):
        """收摊时别再抛 —— 调用方要看到的是原始异常，不是清理异常。"""
        try:
            await self._close_transport("gateway 连接已关闭")
        except asyncio.CancelledError:
            pass
        except Exception:
            pass

    async def _close_transport(self, reason="gateway 连接已关闭"):
        """关掉当前的 socket/session（在飞的请求一并了结）。"""
        self.connected = False
        self._fail_all(reason)
        reader, self._reader = self._reader, None
        if reader is not None:
            reader.cancel()
            try:
                await reader
            except asyncio.CancelledError:
                pass
            except Exception:
                pass
        ws, self._ws = self._ws, None
        if ws is not None and not ws.closed:
            try:
                await ws.close()
            except Exception:
                pass
        session, self._session = self._session, None
        if session is not None and not session.closed:
            try:
                await session.close()
            except Exception:
                pass

    async def _read_loop(self):
        """读 gateway 推来的帧。

        aiohttp 的 async for 迭代出来的是 WSMessage，不是 dict ——
        得自己取 .data 再 json.loads。否则一收到帧就 AttributeError，
        连接看着还活着、读循环其实已经死了，请求全靠超时收场。
        """
        try:
            async for msg in self._ws:
                if msg.type in (aiohttp.WSMsgType.TEXT, aiohttp.WSMsgType.BINARY):
                    try:
                        self._dispatch(json.loads(msg.data))
                    except (ValueError, TypeError):
                        continue
                elif msg.type in (aiohttp.WSMsgType.CLOSE, aiohttp.WSMsgType.CLOSED,
                                  aiohttp.WSMsgType.ERROR):
                    break
        except asyncio.CancelledError:
            raise
        except Exception:
            self._fail_all("gateway 连接断开")
            return
        # 正常结束（对端关闭）也得把在飞的请求了结掉，不能让人干等超时
        self._fail_all("gateway 连接断开")

    def _dispatch(self, frame):
        ftype = frame.get("type")
        if ftype == "response":
            fut = self._pending.pop(frame.get("id"), None)
            if fut is not None and not fut.done():
                if frame.get("ok"):
                    fut.set_result(frame.get("result"))
                else:
                    err = frame.get("error") or {}
                    fut.set_exception(
                        GatewayError(err.get("message") or "gateway 请求失败"))
        elif ftype == "event":
            if not frame.get("final"):
                return  # 中间事件：turn 进行中，当前用不上
            fut = self._streams.pop(frame.get("id"), None)
            if fut is not None and not fut.done():
                fut.set_result(frame.get("event") or {})

    def _fail_all(self, msg):
        self.connected = False
        for fut in list(self._pending.values()) + list(self._streams.values()):
            if not fut.done():
                fut.set_exception(GatewayError(msg))
                _consume(fut)
        self._pending.clear()
        self._streams.clear()

    def _next_id(self) -> str:
        self._seq += 1
        return f"room-{self._seq}-{int(time.time() * 1000)}"

    async def _send(self, frame):
        """发一帧出去。

        连接已经关了（或者从来就没连上）就抛 GatewayError：
        别把 aiohttp 的 ClientConnectionResetError、RuntimeError 之类漏给上层 ——
        上层要区分的只有「能不能用」，不是「用的哪个库报的错」。
        """
        ws = self._ws
        if not self.connected or ws is None or getattr(ws, "closed", False):
            self._fail_all("gateway 连接已关闭")
            raise GatewayError("gateway 连接已关闭")
        try:
            await ws.send_json(frame)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            self._fail_all(f"gateway 连接已断开: {exc}")
            raise GatewayError(f"gateway 连接已断开: {exc}") from exc

    async def request(self, method, params, timeout=None):
        rid = self._next_id()
        fut = asyncio.get_running_loop().create_future()
        self._pending[rid] = fut
        try:
            await self._send({"type": "request", "id": rid,
                              "method": method, "params": params})
        except GatewayError:
            self._pending.pop(rid, None)
            raise
        try:
            return await asyncio.wait_for(fut, timeout or self.timeout)
        except asyncio.TimeoutError:
            self._pending.pop(rid, None)
            raise GatewayError(f"{method} 超时")

    async def submit_turn(self, params, timeout=1800):
        rid = self._next_id()
        fut = asyncio.get_running_loop().create_future()
        self._streams[rid] = fut
        try:
            await self._send({"type": "request", "id": rid,
                              "method": "submit_turn", "params": params})
        except GatewayError:
            self._streams.pop(rid, None)
            raise
        try:
            return await asyncio.wait_for(fut, timeout)
        except asyncio.TimeoutError:
            self._streams.pop(rid, None)
            raise GatewayError("submit_turn 超时")


def classify_active_snapshot(snap, session_key):
    """严格判读 active_turn_snapshot 的返回值。

    返回 (busy, run_id)：
      busy=False → 会话空闲，可以起新 turn
      busy=True  → 会话正忙，只能 steer（run_id 就是那个 turn）

    判读不出来就抛 SnapshotError。调用方绝不能在「不知道忙不忙」的时候 submit ——
    那等于在一个正跑着的会话上硬起第二个 turn。

    规则：
      · active 必须显式存在且是布尔值：只有 active=false 才算空闲
      · active=true 必须带非空 runId（否则 steer 都不知道往哪插）
      · 快照里带了 sessionKey 就必须和目标一致 —— 不一致说明拿错了会话
    """
    if not isinstance(snap, dict):
        raise SnapshotError("active_turn_snapshot 返回的不是对象")
    if "active" not in snap:
        raise SnapshotError("active_turn_snapshot 没有 active 字段：判不出会话忙不忙")
    active = snap.get("active")
    if not isinstance(active, bool):
        raise SnapshotError(f"active_turn_snapshot 的 active 不是布尔值: {active!r}")
    snap_key = snap.get("sessionKey")
    if "sessionKey" in snap and snap_key != session_key:
        raise SnapshotError(
            f"active_turn_snapshot 的 sessionKey 不匹配: {snap_key} != {session_key}")
    if not active:
        return False, None
    run_id = snap.get("runId")
    if not isinstance(run_id, str) or not run_id.strip():
        raise SnapshotError("active_turn_snapshot 说会话在忙，但没给 runId")
    return True, run_id


class RoomOrchestrator:
    """把房间里的 @ 指令变成对成员会话的真实动作。"""

    def __init__(self, store, gateway=None, channel_key="web", log=None,
                 reconnect_initial=None, reconnect_max=None,
                 health_interval=None, connect_grace=None):
        self.store = store
        self.gateway = gateway
        self._injected_gateway = gateway
        self.channel_key = channel_key
        self._log = log or (lambda msg: None)
        self._sub = None
        self._task = None
        self._conn_task = None
        self._connect_lock = asyncio.Lock()
        self._inflight = set()
        # 每个正在 awaiting 的成员配一个超时任务：(room_id, member_id) -> Task
        self._speak_timeout_tasks = {}
        # 主持人插话后「让被打断的人接着说」的定时任务：room_id -> Task
        self._resume_tasks = {}
        self.reconnect_initial = (RECONNECT_INITIAL if reconnect_initial is None
                                  else float(reconnect_initial))
        self.reconnect_max = (RECONNECT_MAX if reconnect_max is None
                              else float(reconnect_max))
        self.health_interval = (RECONNECT_HEALTH if health_interval is None
                                else float(health_interval))
        self.connect_grace = (CONNECT_GRACE if connect_grace is None
                              else float(connect_grace))

    # ------------------------------------------------------------ 生命周期

    async def start(self):
        """起编排器。

        刻意**不**因为 gateway 连不上就失败：console 可能比 gateway 先起来，
        token 也可能还没写好。要是这里抛异常，console 会把编排器永久放弃 ——
        那段时间里的房间消息就再也没人管了。
        """
        if self._task is not None:
            return
        # 只收新事件：last_id 取当前游标，不要把历史 ring 重放一遍
        self._sub = self.store.bus.subscribe(self.store.bus.last_id)
        self._task = asyncio.create_task(self._loop())
        # 首次连接尽力而为：成了就绪；没成也不阻塞启动，后面由后台退避重连。
        try:
            await self._ensure_connected()
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            self._log(f"gateway 暂时用不了（后台会重试）: {exc}")
        self._conn_task = asyncio.create_task(self._connection_loop())

    async def stop(self):
        for task in list(self._speak_timeout_tasks.values()):
            task.cancel()
            try:
                await task
            except (asyncio.CancelledError, Exception):
                pass
        self._speak_timeout_tasks.clear()
        for task in list(self._resume_tasks.values()):
            task.cancel()
            try:
                await task
            except (asyncio.CancelledError, Exception):
                pass
        self._resume_tasks.clear()
        for name in ("_conn_task", "_task"):
            task = getattr(self, name)
            if task is None:
                continue
            setattr(self, name, None)
            task.cancel()
            try:
                await task
            except asyncio.CancelledError:
                pass
            except Exception:
                pass
        if self._sub is not None:
            self.store.bus.unsubscribe(self._sub)
            self._sub = None
        if self.gateway is not None:
            try:
                await self.gateway.close()
            except Exception:
                pass
            self.gateway = None

    # ------------------------------------------------------------ 连接维护

    def _ensure_gateway(self):
        """拿到 gateway 客户端。token 读不到就抛 GatewayError（后台会重试）。"""
        if self.gateway is None:
            gw = self._injected_gateway
            if gw is None:
                url = os.environ.get("PILOTV_ROOM_GATEWAY_WS", DEFAULT_WS_URL)
                gw = GatewayClient(url, resolve_token())
            self.gateway = gw
        return self.gateway

    def _gateway_ready(self) -> bool:
        """现在能不能往 gateway 发请求。

        判据跟 GatewayClient 对齐：connected 为 False，或者底层 socket 已经关了，
        都算不在线。测试替身没有 connected 属性 —— 那就当它在线（它自己管）。
        """
        gw = self.gateway
        if gw is None:
            return False
        ws = getattr(gw, "_ws", None)
        if ws is not None and getattr(ws, "closed", False):
            return False
        connected = getattr(gw, "connected", None)
        if connected is None:
            return True
        return bool(connected)

    async def _ensure_connected(self):
        """确保 gateway 在线。连不上就返回 False（不抛给调用方）。"""
        async with self._connect_lock:
            gw = self._ensure_gateway()
            connect = getattr(gw, "connect", None)
            if connect is None or self._gateway_ready():
                return self._gateway_ready()
            try:
                await asyncio.wait_for(connect(), timeout=self.connect_grace)
            except asyncio.TimeoutError:
                self._log("gateway 连接超时（不阻塞启动，后台会重试）")
                return False
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                self._log(f"gateway 暂时连不上（后台会重试）: {exc}")
                return False
            self._log(f"房间编排器已连上 gateway: {getattr(gw, 'url', '')}")
            return True

    async def _connection_loop(self):
        """后台盯着 gateway：连不上就退避重试，掉线了就重连。

        为什么必须在后台：console 启动时 gateway 未必就绪。编排器要是因此
        拒绝启动，那段时间里的房间消息就永久丢了 —— 而且没法补发（补发就是重放）。
        """
        delay = self.reconnect_initial
        while True:
            try:
                ok = await self._ensure_connected()
            except asyncio.CancelledError:
                raise
            except Exception as exc:
                ok = False
                self._log(f"房间编排器连 gateway 失败: {exc}")
            if ok:
                delay = self.reconnect_initial
                await asyncio.sleep(self.health_interval)
            else:
                await asyncio.sleep(delay)
                delay = min(delay * 2.0, self.reconnect_max)

    async def _loop(self):
        while True:
            try:
                _, event, data = await self._sub.get()
            except asyncio.CancelledError:
                raise
            if event != "room.message":
                continue
            try:
                await self._handle(data or {})
            except Exception as exc:
                self._log(f"房间派发失败: {exc!r}")

    # ------------------------------------------------------------ 派发

    def _targets(self, room, msg):
        """按房间策略算出这条消息该投给谁。

        策略（room.respond_policy）：
          mentions  只有被 @ 的成员（默认）
          everyone  房间里所有非 human 成员
          member    发言者是房间里的人时才投（人发的必须显式 @）
          rollcall  点名制：host 发言 @ 到谁就只投谁；没 @ 任何人时
                    全员「听见但不回」（记 listening，不发消息）
          off       一个都不投 —— 人手里的急停，防止互相 @ 打成死循环

        rollcall 的返回语义和别的策略不同：它可能返回**空列表**
        （host 没点名 → 谁都不该开口），而 _handle 要能区分
        「空是因为没人该回」和「空是因为房间关了」。所以这里额外
        把「该听但不该回」的成员通过 listening 通道返回，见 _handle。
        """
        policy = room.get("respond_policy") or "mentions"
        members = room.get("members", [])
        if policy == "off":
            return []
        author = msg.get("author") or ""
        mentioned = msg.get("mentions") or []
        out = []
        for member in members:
            # 禁言闸门放在最前面：被禁言的成员一个字节都不该收到。
            # 放在 input_mode 之后也行，但放最前面能保证将来加新策略
            # （everyone/member/...）时不会漏掉这一条。
            if _is_muted(member):
                continue
            if _input_mode(member) != "model":
                continue
            name = member.get("display_name") or ""
            if not name or name == author:
                continue  # 别回灌给自己
            if policy == "everyone":
                pass
            elif policy == "member":
                # 只有「房间里成员发的消息」才触发。
                # 人（网页上的观众）发的消息必须显式 @ 才算数。
                if not any(m.get("display_name") == author for m in members) \
                        and name not in mentioned:
                    continue
            elif policy == "rollcall":
                # 点名制：只有被 @ 到的成员才需要开口。
                # host 没点名时这里全部 continue —— 「全员监听」由
                # _handle 记 listening 状态体现，不是靠投递消息实现。
                if name not in mentioned:
                    continue
            else:  # mentions
                if name not in mentioned:
                    continue
            out.append(member)
        return out

    def _listening_targets(self, room, msg):
        """rollcall 专用：哪些成员该「听见」这条消息但不自动回复。

        点名制下 host 没 @ 任何人时，所有非 human 成员都算在听 ——
        它们会在下一次被点名时带着完整上下文回答。这里返回它们，
        _handle 据此记 listening 投递记录（不发消息、不烧 token）。

        其它策略返回空列表：那些策略的「听」和「说」是同一件事，
        不需要单独记账。
        """
        if (room.get("respond_policy") or "mentions") != "rollcall":
            return []
        author = msg.get("author") or ""
        mentioned = msg.get("mentions") or []
        # host 点了名 → 被点的那些要开口，剩下的仍在听但不必开口。
        out = []
        for member in room.get("members", []):
            # 禁言的成员连 listening 记录都不记 —— 用户要的是"不读取会话内容"，
            # 记一条 listening 就等于告诉它"你听过这条"，语义上已经读了。
            if _is_muted(member):
                continue
            if _input_mode(member) != "model":
                continue
            name = member.get("display_name") or ""
            if not name or name == author:
                continue
            if name in mentioned:
                continue  # 已被 _targets 收走，会真投递
            out.append(member)
        return out

    async def _handle(self, data):
        msg = data.get("message") or {}
        room_id = data.get("room_id") or msg.get("room_id")
        room = self.store.get_room(room_id)
        if not room:
            return
        policy = room.get("respond_policy") or "mentions"
        seq = msg.get("seq")

        if policy == "off":
            # 急停也要留下痕迹：网页上要能看到「这条没投，因为房间被关了」。
            # off 是零投递，但仍对所有消息留痕（包括 activity/status）。
            for member in room.get("members", []):
                # off 只对「本来有可能被投递的人」留痕：
                # 话筒/外部音源成员永远不可能被模型投递，别给他们刷 skipped。
                if _input_mode(member) != "model":
                    continue
                if self.store.delivery_state(room_id, seq,
                                             member.get("member_id")) is not None:
                    continue
                self.store.record_delivery(
                    room_id, seq, member.get("member_id"), "skipped",
                    reason="房间策略为 off：不自动投递")
            return

        # activity/status 是噪音：永不驱动投递，也永不进增量窗口。
        if (msg.get("kind") or "text") not in ("text", "voice"):
            return

        if policy == "rollcall":
            await self._handle_rollcall(room, msg)
            return

        # ------- 非 rollcall：保持原有投递语义 -------
        targets = self._targets(room, msg)
        for member in targets:
            mid = member.get("member_id")
            prev = self.store.delivery_state(room_id, seq, mid)
            if prev is not None:
                continue  # 已经投过：宁可漏投也不要重复投
            room_task = room.get("task_id")
            msg_task = msg.get("task_id")
            if room_task and msg_task and room_task != msg_task:
                self.store.record_delivery(
                    room_id, seq, mid, "skipped",
                    reason=f"任务不匹配: {msg_task} != {room_task}")
                continue
            if not member.get("session_key"):
                self.store.record_delivery(
                    room_id, seq, mid, "skipped", reason="成员没有 session_key")
                continue
            if self.store.room_delivery_count(room_id) >= ROOM_DELIVERY_BUDGET:
                self.store.record_delivery(
                    room_id, seq, mid, "skipped",
                    reason=f"房间自动投递预算（{ROOM_DELIVERY_BUDGET} 次）已用完："
                           "请明确新建房间，或把策略改成 off")
                continue
            await self._deliver(room, member, msg, seq)

    async def _handle_rollcall(self, room, msg):
        """点名制：只有主持人的文字能驱动新发言；其余消息一律不触发新投递。

        · host 说「停/打断」→ speak_interrupt（**优先于一切**，正在发言也生效）
        · host 发言 → 「下一位/继续/next」走 speak_next，@名字走点名，没点名全员 listening
        · awaiting 成员回写 → finish_speak_turn 推进游标、取消超时、记 completed
        · 其它成员/其它来源 → 直接 return（防 @ 递归、保证未轮到者静默）
        """
        rid = room.get("id")
        seq = msg.get("seq")
        author = msg.get("author") or ""
        author_member = self._member_by_name(room, author)
        # 主持人是**身份**（is_host），不是 role 里那个"职能"字符串。
        is_host = _is_host(author_member)

        # 主持人的两种"认不出来"都在这条分支里兜住 —— 两种都会让整间房
        # 静默失聪（发了消息、没人回，界面上还看不出任何异常）：
        #   a) 房间根本没有主持人成员（历史版本允许删掉）；
        #   b) 设置里改过「主持人名称」：只改 message.author 这个署名，
        #      成员行没变，作者名对不上任何成员。
        # 判据：作者对不上任何成员，且这条不是 agent 回写（role=bot / source=agent）。
        # agent 的产出永远带 member_id 或 role=bot，不会被误判成主持人。
        unattributed_host = (author_member is None
                             and (msg.get("role") or "") != "bot"
                             and (msg.get("source") or "") != "agent")
        if unattributed_host:
            if not self._has_host_member(room):
                try:
                    restored = self.store.ensure_host_member(rid, author or "主持人")
                except Exception as exc:  # 修不了也不能把消息链路打断
                    restored = False
                    self._log(f"房间 {rid} 没有主持人，自动补建失败: {exc}")
                if restored:
                    self._log(f"房间 {rid} 原本没有主持人：已按署名 "
                              f"{author or '主持人'} 自动补建（话筒输入）")
            room = self.store.get_room(rid) or room
            # 补建/升格之后再找一次：找到就按成员走，找不到就按匿名主持人走
            # （_deliver 只认模型成员，主持人本身不会被投递，安全）。
            author_member = self._member_by_name(room, author)
            is_host = True

        if is_host:
            text = (msg.get("text") or "").strip()
            mentioned = msg.get("mentions") or []
            wants_next = bool(re.search(r"(下一位|下一个人|下一个|继续|next)",
                                        text, re.IGNORECASE))
            said_stop = bool(_INTERRUPT_RE.search(text))
            interrupted_mid = ""
            # ★ 随口附和（嗯 / 对 / 好的 / 有道理…）不是导播指令：不打断任何人。
            #   这条分支必须在"一开口就打断"之前，否则主持人每点一次头，
            #   正在念稿的 agent 都会被静默 + 之后续说一遍，画面声音一起抖。
            #   落一条 listening 只是让前端看得出来"这句收到了"，不动发言状态。
            if not mentioned and _is_casual_ack(text):
                self._record_listening(room, msg)
                return
            # ★ 主持人**一开口**就打断，不再要求他说「停/打断」。
            #   用户实测的场景：agent 正在念稿，主持人插一句"等一下"完全没人理；
            #   多个人一起念起来之后更收不了场。规则改成"谁在主导"：
            #   只要有人在发言，主持人的任何一句发言都先让当前发言人静默。
            #   静默之后谁接着说，由下面三选一决定（换人 / 刹车 / 续说）。
            if room.get("speak_state") == "awaiting":
                interrupted_mid = room.get("speak_awaiting_member_id") or ""
                res = await self.speak_interrupt(
                    rid, reason=(f"主持人插话：{text[:30]}" if text else "主持人插话"))
                if not res.get("ok") and not res.get("already_finished"):
                    self._log(f"打断失败: {res.get('error')}")
                # 打断会改 rooms 行：后面读游标必须用新快照。
                room = self.store.get_room(rid) or room
            elif said_stop:
                # 没人在发言时收到「停」：不静默 —— 记一条 listening，
                # 让前端能看出"指令收到了、只是没有对象"。
                self._cancel_resume(rid)
                self._record_listening(room, msg)
                return

            # ① 点名了别人 → 换人，被打断的人就此收工（不再续说）。
            if mentioned:
                self._cancel_resume(rid)
            # ② 说了「下一位/继续」→ 推进轮次；如果游标正好还停在刚被打断的人身上，
            #    那"继续"就是"接着说"，走续说这条路（否则他会拿到一份"总结增量"的
            #    指令，把已经说过的话重写一遍 —— 正是用户报的"重复念"）。
            elif wants_next:
                self._cancel_resume(rid)
            # ③ 纯刹车（说「停」又没点别人）→ 就此结束，不自动恢复。
            elif said_stop:
                self._cancel_resume(rid)
                if not interrupted_mid:
                    self._record_listening(room, msg)
                return
            # ④ 只是插了一句 → 主持人这句话落库即代表他说完了，
            #    稍等一点余量，让被打断的人接着说完。
            elif interrupted_mid:
                self._schedule_resume(rid, interrupted_mid, msg)
                self._record_listening(room, msg)
                return
            else:
                self._record_listening(room, msg)
                return

            if wants_next and not mentioned:
                order = room.get("speak_order") or []
                cursor = int(room.get("speak_cursor") or 0)
                cursor_mid = order[cursor] if 0 <= cursor < len(order) else ""
                if interrupted_mid and cursor_mid == interrupted_mid:
                    # 「继续」= 接着说：立刻续说，不再等一轮增量总结。
                    await self._resume_member(rid, interrupted_mid, msg)
                    self._record_listening(room, msg)
                    return
                await self.speak_next(rid, source="host", trigger_msg=msg)
                return
            if mentioned:
                target = self._member_by_name(room, mentioned[0])
                # 点名没落到本房成员：不能静默。主持人看不到任何反应会以为
                # 按钮坏了 / 指令没发出去。至少留一条日志 + 全员 listening，
                # 让前端"有变化"。这里**没有** member_id 可挂，所以不记账。
                if not target:
                    self._log(
                        f"点名未命中：{mentioned[0]!r} 不是房间 {rid} 的成员"
                        f"（seq={seq}，可能是拼写错误或成员已移出）")
                    self._record_listening(room, msg)
                    return
                # 被禁言的成员：不投递、不记 listening。这里**只**负责"他恰好
                # 正卡在发言位上"的那一种情形（skip_muted_member 只认 awaiting）。
                # 返回值 False 是**预期**，不代表失败：他不是 awaiting 时游标早就
                # 由 set_speak_cursor 指到他了，下一次「下一位」会被 speak_next 的
                # 懒跳过带走；提前动 cursor 反而会踩坏正在发言的那个人（BUG-1）。
                # 注意这里不碰 last_input_seq：禁言期间的内容留给他解除后补读。
                if _is_muted(target):
                    self._record_skip_muted(room, target, seq)
                    self.store.skip_muted_member(
                        rid, target.get("member_id"), "该成员已被禁言")
                    # 其余人仍然"听见了"（这条是公开的，禁言只针对他一个人）。
                    self._record_listening(room, msg)
                    return
                # 不能点名"由模型发言"一个话筒/外部音源成员：那是人在说话。
                # 但同样不能静默 —— 必须落一条 skipped，否则主持人点名后
                # 房间页毫无反馈，与"点名成功但对方没回"无法区分。
                mode = _input_mode(target)
                # 安卓 App 成员虽不是 model 会话，但发言由 ADB 适配器代发 ——
                # 和 model 一样允许点名，交给 _deliver() 的 android_app 分支。
                # 只有话筒 / 外部音源这种"人在说话"的模式才拦下来。
                if mode not in ("model", "android_app"):
                    self._record_skip_not_model(room, target, seq, mode)
                    # 没投递成功这件事不影响其他人的 listening 状态记录；
                    # 也**不**推进 speak_cursor：话筒成员这一轮没发言，
                    # 游标不应越过他（否则"下一位"会跳人）。
                    self._record_listening(room, msg)
                    return
                mid = target.get("member_id")
                order = room.get("speak_order") or []
                if mid not in order:
                    order = self.store.append_speak_member(rid, mid)
                self.store.set_speak_cursor(rid, order.index(mid))
                # 界面点头像点名（消息带 focus_current）只认当前这条输入；
                # 手打 @ / 解除禁言补读等旧路径仍走完整增量窗口。
                await self._deliver(room, target, msg, seq,
                                    focus_current=bool(msg.get("focus_current")))
                # 被点名者去发言，其余非 human 成员仍是「听见但不回」，
                # 记 listening 供前端展示（静默且状态可见）。
                self._record_listening(room, msg)
                return
            # 没点名：全员听见但不回（记 listening，不投递、不烧 token）。
            self._record_listening(room, msg)
            return

        # 非 host 发言：只有 awaiting 成员回写总结才推进轮次。
        writer_mid = msg.get("member_id")
        if not writer_mid and author_member:
            writer_mid = author_member.get("member_id")
        if writer_mid and writer_mid == room.get("speak_awaiting_member_id"):
            trigger_seq = room.get("speak_awaiting_seq") or 0
            if self.store.finish_speak_turn(rid, writer_mid):
                self._cancel_timeout(rid, writer_mid)
                self.store.record_delivery(
                    rid, trigger_seq, writer_mid, "completed",
                    reason=f"回写总结 seq={seq}，增量游标已推进")
            return
        # 其余一律静默：不 steer、不 submit、不回写、不合成。
        return

    def _record_listening(self, room, msg):
        """rollcall 下没被点名的成员记 listening（不投递、不烧 token）。"""
        rid = room.get("id")
        seq = msg.get("seq")
        for member in self._listening_targets(room, msg):
            mid = member.get("member_id")
            if self.store.delivery_state(rid, seq, mid) is not None:
                continue
            self.store.record_delivery(
                rid, seq, mid, "listening",
                reason="点名制：这条没点名，成员听见但不自动回复")

    def _record_skip_not_model(self, room, target, seq, mode):
        """主持人点名了一个话筒/外部音源成员：落一条 skipped 供前端显示。

        投递不出去是**设计如此**（那不是模型，是人在说话），但对主持人
        必须可见 —— 否则「点名了但毫无反应」和「点名成功、对方还没回」
        在页面上完全一样。空 seq 时退化成只记日志：没有幂等键就记账会
        污染投递表（不同消息挤在同一个 (room, seq, member) 上互相覆盖）。
        """
        rid = room.get("id")
        name = target.get("display_name") or target.get("member_id") or "该成员"
        reason = ("该成员是话筒输入，需本人对着麦发言"
                  if mode == "microphone"
                  else "该成员是外部音源输入，需本人让音源出声发言人才能说话")
        if seq:
            self.store.record_delivery(
                rid, seq, target.get("member_id"), "skipped", reason=reason)
        else:
            self._log(f"点名 {name} 不可投递（{mode}），但拿不到触发消息 seq，未记账")
        self._log(f"点名 {name} 不可投递：input_mode={mode}，已记 skipped")

    def _record_skip_muted(self, room, target, seq):
        """主持人点名了一个**已被禁言**的成员：落一条 skipped 供前端显示。

        和 _record_skip_not_model 一样，必须留下可见痕迹：否则主持人点了名
        却毫无反应，与"点名成功、对方还没回"在页面上完全一样。
        空 seq 时退化成只记日志 —— 没有幂等键就记账会污染投递表
        （不同消息挤在同一个 (room, seq, member) 上互相覆盖）。
        """
        rid = room.get("id")
        mid = target.get("member_id")
        name = target.get("display_name") or mid or "该成员"
        reason = "该成员已被禁言：本条不投递，解除禁言后会补齐未读内容"
        if seq:
            self.store.record_delivery(rid, seq, mid, "skipped", reason=reason)
        else:
            self._log(f"点名 {name} 已被禁言，但拿不到触发消息 seq，未记账")
        self._log(f"点名 {name} 已被禁言：不投递，游标已越过他（last_input_seq 不动）")

    async def speak_next(self, room_id, source="manual", trigger_msg=None):
        """按发言顺序叫下一位开口。返回 {ok, room, delivered} 或 {ok:False,error,message}。

        manual（网页「下一位」按钮）必须落一条真实 activity 消息拿 trigger_seq，
        才能复用 (room, seq, member) 投递幂等键；host 用文字说「下一位」时
        直接复用那条 text 消息的 seq，不额外造消息。
        round_done 时 manual 不允许推进（要显式 /speak/restart），host 文字允许隐式重开。
        """
        store = self.store
        # 明确的推进/换人指令一律作废"等会儿接着说"：两件事同时挂着会互相抢发言位。
        self._cancel_resume(room_id)
        room = store.get_room(room_id)
        if not room:
            return {"ok": False, "error": "room-not-found", "message": "房间不存在"}
        policy = room.get("respond_policy") or "mentions"
        if policy == "off":
            return {"ok": False, "error": "room-policy-off",
                    "message": "房间策略为 off，不能推进发言"}
        state = room.get("speak_state") or "idle"
        if state == "awaiting":
            return {"ok": False, "error": "speak-busy", "message": "已有成员正在发言"}
        if state == "round_done" and source != "host":
            return {"ok": False, "error": "speak-round-done",
                    "message": "本轮已结束，请点「再来一轮」"}
        order = room.get("speak_order") or []
        if not order:
            # 两种"空"要分开讲：刚建好的房间最常见的就是连角色都没有，
            # 只说"顺序为空"会让人以为房间没建成（用户报过这个误解）。
            if not room.get("members"):
                return {"ok": False, "error": "speak-order-empty",
                        "message": "房间还没有角色：先添加角色（第一个建议设为主持人），"
                                   "再把模型角色加入发言顺序"}
            return {"ok": False, "error": "speak-order-empty",
                    "message": "发言顺序为空：先把角色加入发言顺序，再点「下一位」"}
        if store.room_delivery_count(room_id) >= ROOM_DELIVERY_BUDGET:
            return {"ok": False, "error": "speak-budget-exhausted",
                    "message": f"房间投递预算（{ROOM_DELIVERY_BUDGET} 次）已用完"}
        cursor = int(room.get("speak_cursor") or 0)
        if state == "round_done" and source == "host":
            store.reset_speak_round(room_id)
            room = store.get_room(room_id)
            cursor = 0
        if cursor >= len(order):
            return {"ok": False, "error": "speak-round-done",
                    "message": "本轮已结束，请点「再来一轮」"}

        # 懒跳过：已移除 / 已被禁言 / 非模型输入的成员都不该被"下一位"选中。
        # 为什么不能选出来再让 _deliver 的闸门拦：那条路径在
        # begin_speak_turn 之前就 return 了，游标不动 → 下一次点「下一位」
        # 还是同一个人，房间永远卡住。所以这里必须**真的把游标推过去**。
        # 有界循环（最多 len(order) 次）保证不会无限转。
        skipped_names = []
        muted_names = []
        not_model_names = []
        member = None
        for _ in range(len(order)):
            if cursor >= len(order):
                break
            mid = order[cursor]
            candidate = next((m for m in room.get("members", [])
                              if m.get("member_id") == mid), None)
            if candidate is None:
                # 成员已被移除：顺序表里留着历史 id，直接越过（不刷屏，只记日志）。
                self._log(f"发言顺序里的成员 {mid} 已不存在，越过（cursor={cursor}→{cursor + 1}）")
                store.set_speak_cursor(room_id, cursor + 1)
                skipped_names.append(mid)
                cursor += 1
                continue
            if _is_muted(candidate):
                name = candidate.get("display_name") or mid
                self._log(f"@{name} 已被禁言：本次「下一位」越过他（cursor={cursor}→{cursor + 1}）")
                store.set_speak_cursor(room_id, cursor + 1)
                skipped_names.append(name)
                muted_names.append(name)
                cursor += 1
                continue
            mode = _input_mode(candidate)
            if mode != "model":
                # 话筒/外部音源是「人自己出声」，模型不能替它发言。
                # 顺序表本该只收模型成员（set_speak_order 会拒），这一条只可能来自
                # 历史脏数据 —— 但一旦残留就会把轮次钉死在同一个人身上，和禁言
                # 卡轮次是同一类问题，所以同样在推进时越过他。
                name = candidate.get("display_name") or mid
                self._log(f"@{name} 是 {mode} 输入（不能由模型发言）："
                          f"本次「下一位」越过他（cursor={cursor}→{cursor + 1}）")
                store.set_speak_cursor(room_id, cursor + 1)
                skipped_names.append(name)
                not_model_names.append(name)
                cursor += 1
                continue
            member = candidate
            break

        if member is None:
            # 一圈走完没人能开口：收尾本轮，别把游标停在中间让下次原地打转。
            store.end_speak_round(room_id, "顺序表里剩下的人都无法发言")
            # 三类原因分开说：混成一句会让人照着错的提示去排查。
            # 有禁言者时优先报禁言：那是唯一"解除后立刻能继续"的原因。
            if muted_names:
                out = {"ok": False, "error": "speak-all-muted",
                       "message": "顺序表里剩下的人都被禁言了：先解除禁言，或调整发言顺序",
                       "skipped": skipped_names, "skipped_muted": muted_names}
                if not_model_names:
                    out["skipped_not_model"] = not_model_names
                return out
            if not_model_names:
                return {"ok": False, "error": "speak-order-not-model",
                        "message": "顺序表里只剩下话筒/外部音源成员："
                                   "这类成员要本人出声，不能由模型代发",
                        "skipped": skipped_names,
                        "skipped_not_model": not_model_names}
            return {"ok": False, "error": "speak-order-empty",
                    "message": "顺序表里的成员已不存在",
                    "skipped": skipped_names}

        mid = member.get("member_id")
        if trigger_msg is not None:
            trigger_seq = trigger_msg.get("seq")
        else:
            host_name = next((m.get("display_name") for m in room.get("members", [])
                              if _is_host(m)), "主持人")
            act, _ = store.post_room_message(room_id, {
                "author": host_name, "role": "user", "kind": "activity",
                "text": f"主持人推进到下一位：@{member.get('display_name')}",
                "source": "human", "dedupe": False,
                "idempotency_key": f"room:{room_id}:speak-next:{cursor}:{mid}",
            })
            trigger_seq = act["seq"]
            trigger_msg = act

        await self._deliver(room, member, trigger_msg, trigger_seq)
        dstate = store.delivery_state(room_id, trigger_seq, mid) or {}
        out = {"ok": True, "room": store.get_room(room_id),
               "delivered": {"member_id": mid,
                             "display_name": member.get("display_name"),
                             "state": dstate.get("state") or "unknown",
                             "reason": dstate.get("reason") or ""}}
        if skipped_names:
            # 让前端能提示"跳过了谁"，而不是默默换了个人。
            # skipped 是"所有被越过的人"，语义不变（前端已在用）；
            # 想按原因区分时看下面两个可选数组。
            out["skipped"] = skipped_names
            if muted_names:
                out["skipped_muted"] = muted_names
            if not_model_names:
                out["skipped_not_model"] = not_model_names
        return out

    async def speak_skip(self, room_id, reason=""):
        """主持人跳过当前成员：游标前移，不动 last_input_seq。"""
        store = self.store
        self._cancel_resume(room_id)
        room = store.get_room(room_id)
        if not room:
            return {"ok": False, "error": "room-not-found", "message": "房间不存在"}
        if room.get("speak_state") != "awaiting":
            return {"ok": False, "error": "speak-not-awaiting",
                    "message": "当前没有正在发言的成员"}
        mid = room.get("speak_awaiting_member_id")
        trigger_seq = room.get("speak_awaiting_seq") or 0
        self._cancel_timeout(room_id, mid)
        if not store.skip_speak_turn(room_id, mid, reason or "主持人跳过"):
            return {"ok": False, "error": "speak-skip-failed", "message": "跳过失败"}
        member = next((m for m in room.get("members", [])
                       if m.get("member_id") == mid), None)
        store.record_delivery(room_id, trigger_seq, mid, "skipped",
                              reason=reason or "主持人跳过")
        return {"ok": True, "room": store.get_room(room_id),
                "delivered": {"member_id": mid,
                              "display_name": (member or {}).get("display_name"),
                              "state": "skipped", "reason": reason}}

    async def speak_mute(self, room_id, member_id):
        """主持人禁言某个成员：让他立刻闭嘴，并把他从轮次里让过去。

        三步顺序与 speak_interrupt 的「打断三步铁律」完全一致，不能换：
          1) 先摘超时守护 —— 否则 60s 的定时器会在 abort 期间抢跑 skip，
             把游标推走，而我们要推的是"禁言"这一条路径；
          2) 再让网关侧取消正在飞的 turn —— 禁言必须立刻生效，不能等他写完；
          3) 最后把游标越过他（skip_muted_member）—— 注意这个方法**只**在"他正是
             被等的那个发言者"时才动游标；他还排在后面的话，交给下一次
             「下一位」的懒跳过（speak_next），不在这一刻提前推别人的轮次。
        全程不碰 last_input_seq：禁言期间的内容留给他解除后补读。

        解除禁言不需要对应的方法：muted=0 之后他就是一个普通成员，
        下次被点名时 _incremental_window 自然补齐未读内容。
        """
        store = self.store
        self._cancel_resume(room_id)
        room = store.get_room(room_id)
        if not room:
            return {"ok": False, "error": "room-not-found", "message": "房间不存在"}
        mid = (member_id or "").strip()
        member = next((m for m in room.get("members", [])
                       if m.get("member_id") == mid), None)
        if not member:
            return {"ok": False, "error": "member-not-found", "message": "成员不存在"}
        # 1) 摘超时。
        self._cancel_timeout(room_id, mid)
        # 2) 网关侧取消（失败不影响禁言本身，禁言是本地状态）。
        aborted = await self._abort_member_turn(member, "被主持人禁言")
        # 3) 游标越过他（他要是在发言位上的话）。
        store.skip_muted_member(room_id, mid, "被主持人禁言")
        # 正卡在他身上的那次投递，记成 skipped 更贴近事实（他也确实没说完）。
        trigger_seq = int(room.get("speak_awaiting_seq") or 0)
        was_awaiting = (room.get("speak_state") == "awaiting"
                        and room.get("speak_awaiting_member_id") == mid)
        if trigger_seq and was_awaiting:
            note = "被主持人禁言：正在进行的发言已中断，内容留待解除后补读"
            if not aborted.get("ok") and not aborted.get("no_active_turn"):
                note = f"{note}（网关未取消：{aborted.get('error')}）"
            store.record_delivery(room_id, trigger_seq, mid, "skipped", reason=note)
        return {"ok": True, "aborted": aborted, "room": store.get_room(room_id)}

    async def _abort_member_turn(self, member, reason):
        """把某个成员正在飞的 turn 掐掉。返回 {ok, runId?, no_active_turn?, error?}。

        判读不出来就**不 abort**（不猜）—— 和 _deliver 里「submit 前必须
        classify 成功」是同一个纪律：宁可不取消，也不能取消错的那个 turn。
        """
        key = member.get("session_key")
        if not key:
            return {"ok": False, "error": "member-has-no-session"}
        if not self._gateway_ready():
            return {"ok": False, "error": "gateway-offline"}
        try:
            snap = await self.gateway.request(
                "active_turn_snapshot", {"sessionKey": key, "includeEvents": False})
        except GatewayError as exc:
            return {"ok": False, "error": f"snapshot-failed: {exc}"}
        try:
            busy, run_id = classify_active_snapshot(snap, key)
        except SnapshotError as exc:
            return {"ok": False, "error": f"snapshot-ambiguous: {exc}"}
        if not busy:
            return {"ok": True, "no_active_turn": True}
        params = {"sessionKey": key, "reason": reason or "host_interrupt"}
        if run_id:
            params["runId"] = run_id
        try:
            await self.gateway.request("abort_turn", params)
        except GatewayError as exc:
            return {"ok": False, "error": f"abort-failed: {exc}"}
        return {"ok": True, "runId": run_id}

    async def speak_interrupt(self, room_id, reason="host_interrupt"):
        """主持人打断当前发言人：停 LLM turn + 停 TTS + 保留游标。

        三步顺序不能换（换了就有竞态）：
          1) 先摘超时守护 —— 否则 60s 定时器可能在 abort 期间抢跑 skip，
             把游标推走，主持人再喊「继续」就跳过了本该重说的人；
          2) 再让网关侧取消（失败不阻止本地解除，但要如实记账）；
          3) 最后原子裁决清 awaiting —— finish 若已抢先成功，这一步返回 False，
             本次打断就是 no-op（不算打断、不记 interrupted）。
        """
        store = self.store
        room = store.get_room(room_id)
        if not room:
            return {"ok": False, "error": "room-not-found", "message": "房间不存在"}
        if (room.get("respond_policy") or "mentions") != "rollcall":
            return {"ok": False, "error": "speak-not-rollcall",
                    "message": "只有点名制房间有「正在发言」可打断"}
        if room.get("speak_state") != "awaiting":
            return {"ok": False, "error": "speak-not-awaiting",
                    "message": "当前没有正在发言的成员"}
        mid = room.get("speak_awaiting_member_id")
        trigger_seq = int(room.get("speak_awaiting_seq") or 0)
        member = next((m for m in room.get("members", [])
                       if m.get("member_id") == mid), None)
        if not member:
            return {"ok": False, "error": "speak-member-missing",
                    "message": "当前发言成员已不存在"}

        # 1) 先摘超时守护。
        self._cancel_timeout(room_id, mid)
        # 2) 网关侧取消（失败也不回滚本地解除，但要如实记账）。
        aborted = await self._abort_member_turn(member, reason)
        # 3) 原子裁决：finish 已经成功过 → 这是 no-op，不算打断。
        if not store.interrupt_speak_turn(
                room_id, mid, reason or "host_interrupt"):
            return {"ok": True, "already_finished": True, "aborted": aborted,
                    "room": store.get_room(room_id)}
        # 4) 记账 + 可观测：reason 里写清为什么没取消成功。
        note = reason or "主持人打断"
        if not aborted.get("ok"):
            note = f"{note}（网关未取消：{aborted.get('error')}）"
        elif aborted.get("no_active_turn"):
            note = f"{note}（网关侧 turn 已自行结束）"
        store.record_delivery(room_id, trigger_seq, mid, "interrupted", reason=note)
        return {"ok": True, "room": store.get_room(room_id), "aborted": aborted,
                "delivered": {"member_id": mid,
                              "display_name": member.get("display_name"),
                              "state": "interrupted", "reason": note}}

    async def speak_restart(self, room_id):
        """主持人显式「再来一轮」：只重置轮次，不自动投递。"""
        self._cancel_resume(room_id)
        if not self.store.get_room(room_id):
            return {"ok": False, "error": "room-not-found", "message": "房间不存在"}
        return {"ok": True, "room": self.store.reset_speak_round(room_id)}

    async def list_models(self, include_auto=True):
        """把 gateway 的 model_catalog_list 翻成房间设置用的下拉数据。

        为什么走 gateway 而不是自己读 pilotdeck.yaml：模型目录的真相在
        gateway 进程里（它按同一份配置解析 provider/model、判断可用性）。
        房间页自己读 yaml 就等于再造一个解析器，迟早和 gateway 说的不一致。
        """
        if not self._gateway_ready():
            raise GatewayError("gateway 未连接：暂时读不到模型目录")
        res = await self.gateway.request(
            "model_catalog_list", {"includeAuto": bool(include_auto)})
        res = res if isinstance(res, dict) else {}
        items = []
        for raw in (res.get("items") or []):
            if not isinstance(raw, dict):
                continue
            mid = str(raw.get("id") or "").strip()
            if not mid:
                continue
            items.append({
                "id": mid,
                "label": raw.get("displayName") or mid,
                "provider": raw.get("provider") or "",
                "model": raw.get("model") or "",
                "available": raw.get("available") is not False,
            })
        default = res.get("defaultSelection") or {}
        router = res.get("router") or {}
        return {
            "items": items,
            "default": (f"{default.get('provider')}/{default.get('model')}"
                        if default.get("provider") and default.get("model") else ""),
            "router": {"enabled": bool(router.get("enabled")),
                       "autoAvailable": bool(router.get("autoAvailable"))},
        }

    async def _deliver(self, room, member, msg, trigger_seq, focus_current=False,
                       resume=False):
        room_id = room.get("id")
        seq = trigger_seq
        mid = member.get("member_id")
        key = member.get("session_key")
        item_id = f"room-{room_id}-{seq}-{mid}"
        policy = room.get("respond_policy") or "mentions"

        # 禁言闸门：在 input_mode 之前。被禁言的成员不投递、不记 listening、
        # 不推进 last_input_seq（skip 系列方法都不碰它），所以解除禁言后
        # 下一次点名会把禁言期间的所有内容一次补齐。
        # 常规路径已经由 speak_next 的懒跳过预筛过了（被禁言的人不会被选中），
        # 这里只兜竞态：点名/@、或禁言在"选中之后、投递之前"这几十毫秒里发生。
        if _is_muted(member):
            reason = "该成员已被禁言：不读取本次内容，解除后补齐"
            self.store.record_delivery(room_id, seq, mid, "skipped", reason=reason)
            if policy == "rollcall":
                self.store.skip_speak_turn(room_id, mid, reason)
            return

        # 输入方式闸门：话筒/外部音源成员是"人在说话"，模型不能替他发言。
        # 这一处同时管住三件事：external_audio「只做枚举不做采集」的裁决、
        # 旧发言顺序表里残留的 host/human 成员不会把轮次卡死、以及任何入口
        # （点名 / 下一位 / 自然语言指令）都只有这一条拦截路径。
        mode = _input_mode(member)
        if mode == "android_app":
            # 安卓 App 成员：通过 ADB 控制手机/平板上的 AI App。
            # focus_current/resume 必须一起透传：界面点头像只认当前输入，
            # 「继续」则复用上次的输入，两者的裁窗逻辑都在 _instruction 里。
            await self._deliver_android_app(
                room, member, msg, seq, policy,
                focus_current=focus_current, resume=resume)
            return
        if mode != "model":
            reason = (f"该成员是话筒/外部音源输入（input_mode={mode}），"
                      "不能由模型发言")
            self.store.record_delivery(room_id, seq, mid, "skipped", reason=reason)
            if policy == "rollcall":
                self.store.skip_speak_turn(room_id, mid, reason)
            return

        # 只有点名制才有轮次/超时；其它策略不占用发言位、不挂超时任务。
        def arm_timeout():
            if policy == "rollcall":
                self._arm_timeout(room_id, mid)

        # 增量裁窗：只取 seq > 该成员 last_input_seq 的可见明文，
        # 署名+原文拼接（不总结、不改写、不替 agent 盖章）。
        window, consumed = self._incremental_window(room, member)
        # 点名发言（主持人在界面上点了某个 agent 头像）只认「当前输入」：
        # 指令里不带此前其他 agent 已回复的内容、也不带该成员自己的历史发言，
        # 避免模型被旧内容带着重复作答。consumed 仍按完整增量窗口推进，
        # 这样这些旧内容成功回写后不会在下一轮又被捞回来。
        # 续说也一样：不把整段积压内容塞回去（那会让模型从头复述一遍），
        # 只给上面那条主持人插话 + 一段"接着说完"的硬约束。
        instruction_window = [] if (focus_current or resume) else window

        # rollcall 下先原子占用发言位（并发点名 fail closed）。
        if policy == "rollcall" and not self.store.begin_speak_turn(
                room_id, mid, seq, consumed):
            self.store.record_delivery(
                room_id, seq, mid, "skipped",
                reason="已有成员正在发言，本次点名未生效")
            return

        text = self._instruction(room, member, msg, instruction_window,
                                focus_current=focus_current, resume=resume)
        override = self._model_override(member)

        # gateway 不在线：明确记 failed，不排队、不重放。
        if not self._gateway_ready():
            self.store.record_delivery(room_id, seq, mid, "failed",
                                       reason="gateway 未连接：这条没投出去（不重放）")
            arm_timeout()
            return

        try:
            snap = await self.gateway.request(
                "active_turn_snapshot",
                {"sessionKey": key, "includeEvents": False})
        except GatewayError as exc:
            self.store.record_delivery(room_id, seq, mid, "failed",
                                       reason=f"Cannot safely determine active turn: {exc}")
            arm_timeout()
            return

        try:
            busy, run_id = classify_active_snapshot(snap, key)
        except SnapshotError as exc:
            self.store.record_delivery(room_id, seq, mid, "failed", reason=str(exc))
            arm_timeout()
            return

        if busy:
            if override:
                # steer_turn 不支持 modelOverride —— fail-loud：
                # 记 skipped，不 steer、不静默换回默认模型。
                reason = "会话忙，steer 无法切换成员模型；请等空闲后重试"
                self.store.record_delivery(room_id, seq, mid, "skipped",
                                           item_id=item_id, reason=reason)
                if policy == "rollcall":
                    self.store.skip_speak_turn(room_id, mid, reason)
                return
            try:
                res = await self.gateway.request("steer_turn", {
                    "sessionKey": key,
                    "runId": run_id,
                    "itemId": item_id,
                    "message": text,
                })
            except GatewayError as exc:
                self.store.record_delivery(room_id, seq, mid, "failed",
                                           item_id=item_id, reason=str(exc))
                arm_timeout()
                return
            res = res if isinstance(res, dict) else {}
            accepted = bool(res.get("accepted"))
            reason = res.get("reason")
            if accepted:
                # accepted 只代表入队，不代表已被应用
                self.store.record_delivery(room_id, seq, mid, "accepted",
                                           item_id=item_id, reason="steer 已入队")
                arm_timeout()
                return
            self._log(f"steer 被拒({reason}): {key}")
            self.store.record_delivery(room_id, seq, mid, "rejected",
                                       item_id=item_id,
                                       reason=reason or "steer 被拒（gateway 没给原因）")
            if reason != "no_active_turn":
                arm_timeout()
                return

        params = {"sessionKey": key, "channelKey": self.channel_key, "message": text}
        if override:
            params["modelOverride"] = override
        # 发出前就记账：submit_turn 没有受理回执，只能事后才知道成没成
        self.store.record_delivery(room_id, seq, mid, "submitted", item_id=item_id)
        task = asyncio.create_task(self._run_turn(params, room_id, seq, mid, item_id))
        self._inflight.add(task)
        task.add_done_callback(self._inflight.discard)
        arm_timeout()

    async def _deliver_android_app(self, room, member, msg, seq, policy,
                                   focus_current=False, resume=False):
        """安卓 App 成员的投递：通过 ADB 控制手机/平板上的 AI App。

        流程：
          1. 检查 adb 命令与设备在线（不在线就明确报错，不留"无回复"悬案）
          2. 构建 prompt（复用 _instruction 的人格注入逻辑）
          3. 通过 ADB 发送到安卓 App
          4. 等待回复
          5. 回注语音房间（post_room_message）
        """
        room_id = room.get("id")
        mid = member.get("member_id")
        name = member.get("display_name", "Android App")

        # rollcall 下先原子占用发言位
        if policy == "rollcall":
            consumed = self.store.get_member_input_seq(room_id, mid)
            if not self.store.begin_speak_turn(room_id, mid, seq, consumed):
                self.store.record_delivery(
                    room_id, seq, mid, "skipped",
                    reason="已有成员正在发言，本次点名未生效")
                return

        # 构建 prompt：点头像点名（focus_current）只认当前输入；
        # 手打 @ / 补读等旧路径仍走完整增量窗口。之前这里用
        # `focus_current := False` 把参数洗掉，导致每次都拼历史、重复作答。
        window, consumed = self._incremental_window(room, member)
        instruction_window = [] if (focus_current or resume) else window
        prompt = self._instruction(room, member, msg, instruction_window,
                                   focus_current=focus_current, resume=resume)

        # 获取安卓 App 配置（从 profile_json 解析）
        profile_data = {}
        if member.get("profile_json"):
            try:
                profile_data = json.loads(member["profile_json"])
            except (json.JSONDecodeError, TypeError):
                profile_data = {}

        app_name = str(profile_data.get("android_app_package")
                       or member.get("model") or "").strip()
        config = get_android_app_config(app_name)
        if not config:
            # 静默回退到 ChatGPT 是最大的坑：用户以为在调 Gemini，
            # 平板上的 ChatGPT 却什么都没收到。宁可明确报"没配包名"。
            reason = ("这个安卓 App 成员还没配置包名：请在"
                      "「设置 → 成员 → 编辑 → android_app」里填 App 包名"
                      "（Gemini 可填 com.google.android.apps.bard 或 gemini）。")
            self.store.record_delivery(room_id, seq, mid, "failed", reason=reason)
            if policy == "rollcall":
                self.store.skip_speak_turn(room_id, mid, reason)
            return
        # 预定义对象是模块级共享的：必须复制一份再改 device_id，
        # 否则会把设备号写进全局预设，串到同一房间的其它成员。
        config = replace(config)

        # 设置设备 ID（如果成员配置了）
        if profile_data.get("adb_device_id"):
            config.device_id = profile_data["adb_device_id"]

        # P0：成员级高级配置（JSON 文本）覆盖选择器/超时/校验阈值。
        # 只接受 AndroidAppConfig 真实存在的字段，拼错/多余键忽略，避免一个
        # 手误让整个成员投递崩掉。列表字段允许逗号分隔字符串，便于手填。
        raw_cfg = str(profile_data.get("android_app_config_json") or "").strip()
        if raw_cfg:
            try:
                overrides = json.loads(raw_cfg)
            except (json.JSONDecodeError, TypeError):
                overrides = None
            if isinstance(overrides, dict):
                valid = {f.name for f in fields(config)}
                list_fields = {"done_markers", "reply_id_parts", "noise_id_parts",
                               "boilerplate", "send_desc", "send_id_parts"}
                clean = {}
                for k, v in overrides.items():
                    if k not in valid or k == "package" or k == "device_id":
                        continue  # 包名/设备有专用入口，不让 JSON 偷偷覆盖
                    if k in list_fields and isinstance(v, str):
                        v = tuple(x.strip() for x in v.split(",") if x.strip())
                    elif k in list_fields and isinstance(v, list):
                        v = tuple(str(x).strip() for x in v if str(x).strip())
                    clean[k] = v
                if clean:
                    config = replace(config, **clean)

        # 通过 ADB 发送 prompt 并等待回复
        adapter = AndroidAppAdapter(config)
        # 预检：adb 没装 / 没授权 / 设备离线时给出能照着做的理由，
        # 而不是等 30 秒后只说"无回复"（用户看不到平板上的 App 被调用）。
        problem = adapter.preflight()
        # 真实适配器的 preflight 是同步的；单测用 AsyncMock 顶替时会返回协程，
        # 关掉它，免得 "coroutine was never awaited" 污染测试输出。
        if inspect.iscoroutine(problem):
            try:
                problem.close()
            except Exception:
                pass
            problem = ""
        if isinstance(problem, str) and problem.strip():
            self.store.record_delivery(room_id, seq, mid, "failed",
                                       reason=problem)
            if policy == "rollcall":
                self.store.skip_speak_turn(room_id, mid, problem)
            return
        try:
            response = await adapter.send_prompt(prompt, timeout=30)
        except Exception as exc:
            self.store.record_delivery(room_id, seq, mid, "failed",
                                       reason=f"ADB 控制失败: {exc}")
            if policy == "rollcall":
                self.store.skip_speak_turn(room_id, mid, str(exc))
            return

        if not response:
            self.store.record_delivery(room_id, seq, mid, "failed",
                                       reason="安卓 App 未返回回复（超时或读取失败）")
            if policy == "rollcall":
                self.store.skip_speak_turn(room_id, mid, "无回复")
            return

        # P0：回复完整性标记（ok / suspicious / empty）；可疑回复仍回注，
        # 但在 metadata 与投递原因里标出来，便于前端/事后识别不可信回答。
        # 白名单校验：单测用 AsyncMock 顶替适配器时该属性是 mock 对象，
        # 直接塞进 metadata 会让 JSON 序列化失败。
        quality = getattr(adapter, "last_reply_quality", "ok")
        quality = quality if isinstance(quality, str) and quality in (
            "ok", "suspicious", "empty", "error") else "ok"
        source = getattr(adapter, "last_reply_source", "uidump")
        source = source if isinstance(source, str) and source in (
            "a11y", "uidump") else "uidump"
        reply_meta = {"android_app": app_name, "seq": seq,
                      "reply_quality": quality, "reply_source": source}

        # 回注语音房间
        self.store.post_room_message(
            room_id,
            {
                "text": response,
                "member_id": mid,
                "role": "bot",
                "kind": "text",
                "source": "agent",
                "metadata": reply_meta,
            }
        )

        # 记录投递成功
        quality_note = "（回复疑似不完整/误抓，请核对）" if quality == "suspicious" else ""
        self.store.record_delivery(room_id, seq, mid, "completed",
                                   reason=f"安卓 App ({app_name}) 回复成功{quality_note}")

        # 推进 last_input_seq
        self.store.set_member_input_seq(room_id, mid, consumed)

        # rollcall 下完成发言轮次
        if policy == "rollcall":
            self.store.finish_speak_turn(room_id, mid)

    async def _run_turn(self, params, room_id, seq, mid, item_id):
        try:
            final = await self.gateway.submit_turn(params)
            self.store.record_delivery(room_id, seq, mid, "completed",
                                       item_id=item_id,
                                       reason=json.dumps(final, ensure_ascii=False)[:400])
        except Exception as exc:
            self.store.record_delivery(room_id, seq, mid, "failed",
                                       item_id=item_id, reason=str(exc))

    # ------------------------------------------------------------ 文案

    # 指令里最多带几条自己的历史发言。再多就只是烧 token：
    # 模型需要的是「别重复」的参照，不是完整履历。
    _HISTORY_LIMIT = 6

    def _instruction(self, room, member, msg, window=None,
                     focus_current=False, resume=False) -> str:
        """把房间消息变成给成员的指令：原文保留，来源标清。

        window 是 `_incremental_window()` 算出的增量明文行（署名+正文）。
        一旦提供，就只拼这段增量并要求「只总结本次增量、带 member_id 回写」——
        编排器不总结、不改写、不替 agent 盖章。

        focus_current=True（界面点头像点名）：只把主持人**当前这条输入**作为
        发言依据，指令里不拼任何增量明文、也不附该成员自己的历史发言，
        明确要求不复述此前其它回复、不重复自己说过的话。这是「避免重复干扰」
        的实现点：旧内容不进本次上下文，且 consumed_seq 照常推进，
        下一轮也不会把它们再捞回来。

        window 为 None 时保留旧的「你此前说过」提示分支：一是兼容非 rollcall
        策略的历史用法，二是兼容既有单测对旧签名的调用。
        """
        lines = []
        bulletin = (room.get("bulletin") or "").strip()
        if bulletin:
            lines.append("[房间公告]")
            lines.append(bulletin)
            lines.append("")
        # 人格设定：粘贴原文，不改写、不总结、不加"你是审查员"这类职能描述。
        # 用户明确说过「agent 角色不是审查/指挥等角色，而是性格/音色/知识背景」；
        # 空则整段不出现，保持旧行为。
        character = (member.get("character") or "").strip()
        background = (member.get("background") or "").strip()
        if character:
            lines.append("[你的人格设定 · 性格]")
            lines.append(character)
            lines.append("")
        if background:
            lines.append("[你的人格设定 · 知识背景]")
            lines.append(background)
            lines.append("")
        lines.append(f"[房间「{room.get('name')}」· seq={msg.get('seq')}]")
        author = msg.get("author") or msg.get("role")
        # host 的发言要标出来：点名制下「主持人说了什么」决定谁该开口。
        author_member = self._member_by_name(room, author)
        if _is_host(author_member):
            lines.append(f"发言人：{author}（主持人）")
        else:
            lines.append(f"发言人：{author}")
        if msg.get("reply_to"):
            lines.append(f"回复消息 seq={msg.get('reply_to')}")
        if room.get("task_id"):
            lines.append(f"当前任务：{room.get('task_id')}")
        lines.append("")
        lines.append(msg.get("text") or "")
        lines.append("")

        if resume:
            # 被打断后接着说完：这条指令的全部意义就是"别从头再念一遍"。
            lines.append(_RESUME_HINT)
            lines.append("回写仍要用 post_room_message（room_id / member_id / author 见下行），"
                         "kind=text、source=agent、role=bot。")
        elif focus_current:
            # 点名发言：主持人当前这条输入就是唯一依据。
            lines.append("[本次发言依据：仅主持人当前这条输入]")
            lines.append("请只针对上面这条主持人输入作答，不要引用、复述或总结房间里"
                         "此前的其它发言（包括其他成员已经回复过的内容），也不要重复"
                         "你自己以前说过的话；直接给出你这一轮的回复。")
            # 必须点名工具：只写"回写要带哪些字段"时，模型会自己发挥（实测有直接
            # 用 curl 打 REST 的）。明确给出 post_room_message，路径最短、最不容易错。
            lines.append("回复请调用 post_room_message 工具回写到这个房间"
                         "（room_id / text / member_id / author 见下行）。")
            lines.append("回写必须带：member_id=（见下行）、author=你的显示名、kind=text、"
                         "source=agent、role=bot。未回写则房间里的人看不到你的产出，"
                         "本轮也不会推进。")
        elif window is not None:
            # 增量明文拼接：不总结、不改写、不盖章，只给署名+原文。
            lines.append("[本次增量：自你上次成功总结以来房间新增的明文（未加工，按时间顺序）]")
            if window:
                for item in window:
                    lines.append(f"  · {item}")
            else:
                lines.append("  （本次没有新内容）")
            lines.append("")
            lines.append("请只针对上面的本次增量写一段总结（不要重复你此前已说过的内容），"
                         "然后调用 post_room_message 回写到这个房间。")
            lines.append("回写必须带：member_id=（见下行）、author=你的显示名、kind=text、"
                         "source=agent、role=bot。未回写则房间里的人看不到你的产出，"
                         "本轮也不会推进。")
        else:
            history = self._own_history(room, member)
            if history:
                lines.append("[你此前在这个房间说过的话 —— 别重复这些内容]")
                for item in history:
                    lines.append(f"  · seq={item['seq']} {item['text']}")
                lines.append("")
            lines.append(
                "处理完后请调用 post_room_message 把结论回写到这个房间（明文，"
                "带 room_id=（见下行） 和你的名字）。没回写的话房间里的人看不到你的产出。"
                "回写时不要重复你上面已经说过的内容。")
        lines.append(f"room_id: {room.get('id')}; author: {member.get('display_name')}; "
                     f"member_id: {member.get('member_id')}")
        return "\n".join(lines)

    def _member_by_name(self, room, name):
        """按显示名在房间里找成员。找不到返回 None。"""
        want = (name or "").strip().lstrip("@")
        if not want:
            return None
        for member in room.get("members", []):
            if (member.get("display_name") or "") == want:
                return member
        return None

    def _has_host_member(self, room) -> bool:
        """房间里有没有主持人成员。

        主持人是**身份**（is_host），不是名字。整间房没有这个身份时，
        主持人说的话会被当成普通成员发言（见 _handle_rollcall 的分支），
        所有指令静默作废 —— 这是"点了没人回"的一种真实成因。
        """
        return any(_is_host(m) for m in (room.get("members") or []))

    def _own_history(self, room, member) -> list:
        """这个成员自己在这个房间说过的话（新的在前，最多 _HISTORY_LIMIT 条）。

        读不到就返回空列表 —— 历史是**增强**信息，拿不到不该让投递失败。
        """
        try:
            rows = self.store.member_speech_history(
                room.get("id"), member.get("member_id"), self._HISTORY_LIMIT)
        except Exception:
            return []
        # 存储层给的是「新的在前」；指令里按时间顺序读着更自然。
        return list(reversed(rows or []))

    # --------------------------------------------------- 增量 / 模型 / 超时

    def _incremental_window(self, room, member):
        """算该成员的增量窗口：seq > last_input_seq、可见明文、升序。

        只做「署名 + 正文」明文拼接，不总结、不改写、不替 agent 盖章。
        返回 (lines, consumed_seq)：consumed_seq 是窗口最大 seq（空窗口 = 旧游标），
        由 begin_speak_turn 记下「本次实际用了多少」，成功后才推进游标。
        """
        rid = room.get("id")
        mid = member.get("member_id")
        after = self.store.get_member_input_seq(rid, mid)
        try:
            rows = self.store.incremental_messages(rid, after, 200)
        except Exception as exc:
            self._log(f"增量裁窗失败（按空窗口处理，不推进游标）: {exc}")
            return [], after
        lines = []
        consumed = after
        for r in rows:
            who = r.get("author") or r.get("role") or "?"
            src = r.get("source") or "?"
            lines.append(f"seq={r.get('seq')} @{who}（来源 {src}）：{r.get('text') or ''}")
            try:
                consumed = max(consumed, int(r.get("seq") or 0))
            except (TypeError, ValueError):
                pass
        return lines, consumed

    def _model_override(self, member):
        """把成员 model（provider/model）转成 submit_turn 的 modelOverride。

        格式不对就记 log 并返回 None —— 不猜、不静默换成默认模型顶替（fail-loud）。
        """
        raw = (member.get("model") or "").strip()
        if not raw:
            return None
        provider, sep, model = raw.partition("/")
        provider, model = provider.strip(), model.strip()
        if not sep or not provider or not model:
            self._log(f"成员 {member.get('display_name')} 的模型无法解析"
                      f"（需 provider/model）: {raw}")
            return None
        return {"mode": "model", "provider": provider, "model": model}

    async def clear_room_state(self, room_id):
        """清屏前的编排器侧收尾：停定时任务 + 断在途 turn。

        不清这些的话，清屏后旧 turn 的回写会立刻冒出一条"幽灵发言"，
        或者 60s 超时守护在空房间里跳过一个根本不存在的人。
        """
        self._cancel_resume(room_id)
        for key in [k for k in list(self._speak_timeout_tasks) if k[0] == room_id]:
            self._cancel_timeout(room_id, key[1])
        room = self.store.get_room(room_id)
        if room and room.get("speak_state") == "awaiting":
            mid = room.get("speak_awaiting_member_id")
            member = next((m for m in room.get("members", [])
                           if m.get("member_id") == mid), None)
            if member:
                await self._abort_member_turn(member, "clear_history")
        return {"ok": True}

    def _arm_timeout(self, room_id, mid):
        """为正在 awaiting 的成员挂超时守护；重复点名只保留一个任务。"""
        key = (room_id, mid)
        old = self._speak_timeout_tasks.pop(key, None)
        if old is not None and not old.done():
            old.cancel()
            _consume(old)
        task = asyncio.create_task(self._speak_timeout(room_id, mid))
        self._speak_timeout_tasks[key] = task

        def _forget(done):
            if self._speak_timeout_tasks.get(key) is done:
                self._speak_timeout_tasks.pop(key, None)
            _consume(done)

        task.add_done_callback(_forget)

    def _cancel_timeout(self, room_id, mid):
        """成员成功回写后取消超时守护，别让它在下一个轮次误伤。"""
        key = (room_id, mid)
        task = self._speak_timeout_tasks.pop(key, None)
        if task is not None and not task.done():
            task.cancel()
            _consume(task)

    # ------------------------------------------------ 插话后的「接着说」

    def _cancel_resume(self, room_id):
        """取消"让被打断的人接着说"的定时任务（主持人换了主意 / 点了别人 / 喊停）。"""
        task = self._resume_tasks.pop(room_id, None)
        if task is not None and not task.done():
            task.cancel()
            _consume(task)

    def _schedule_resume(self, room_id, member_id, msg):
        """主持人插话后，等他说完再说：延迟 ROOM_RESUME_DELAY_SEC 让被打断者续说。

        为什么用定时器而不是"主持人说完时由前端回调"：主持人可能是话筒、
        也可能是模型（模型主持人自己也有 TTS），前端无法可靠知道"说完"。
        他的消息落库本身就是"这句说完了"的信号（话筒按下说话、松手才提交），
        所以这里只要一小段余量；期间主持人再开口会重排/取消这个任务。
        """
        if not member_id:
            return
        self._cancel_resume(room_id)
        task = asyncio.create_task(
            self._resume_after(room_id, member_id, dict(msg or {})))
        self._resume_tasks[room_id] = task

        def _forget(done):
            if self._resume_tasks.get(room_id) is done:
                self._resume_tasks.pop(room_id, None)
            _consume(done)

        task.add_done_callback(_forget)

    async def _resume_after(self, room_id, member_id, msg):
        try:
            await asyncio.sleep(ROOM_RESUME_DELAY_SEC)
        except asyncio.CancelledError:
            return
        await self._resume_member(room_id, member_id, msg)

    async def _resume_member(self, room_id, member_id, msg):
        """让被打断的成员接着说完。条件不满足就安静放弃（不报错、不记失败）。

        三道闸门，缺一不可：
          1) 现在没人在发言（主持人可能又点了别人，或被点的人已经开始）；
          2) 游标仍停在这个人身上（主持人没换人 / 没推进轮次）；
          3) 他还在、没被禁言、仍是模型输入。
        """
        room = self.store.get_room(room_id)
        if not room:
            return
        if (room.get("respond_policy") or "mentions") != "rollcall":
            return
        if room.get("speak_state") == "awaiting":
            return
        order = room.get("speak_order") or []
        cursor = int(room.get("speak_cursor") or 0)
        if not (0 <= cursor < len(order)) or order[cursor] != member_id:
            return
        member = next((m for m in room.get("members", [])
                       if m.get("member_id") == member_id), None)
        if not member or _is_muted(member) or _input_mode(member) != "model":
            return
        self._log(f"主持人插话后继续：@{member.get('display_name')} 接着说完")
        await self._deliver(room, member, msg, msg.get("seq") or 0, resume=True)

    async def _speak_timeout(self, room_id, mid):
        """超时未回写 → 自动跳过并推进下一位；不动该成员 last_input_seq。"""
        try:
            await asyncio.sleep(ROOM_SPEAK_TIMEOUT_SEC)
        except asyncio.CancelledError:
            return
        room = self.store.get_room(room_id)
        if not room or room.get("speak_state") != "awaiting" \
                or room.get("speak_awaiting_member_id") != mid:
            return
        trigger_seq = room.get("speak_awaiting_seq") or 0
        reason = f"超时 {ROOM_SPEAK_TIMEOUT_SEC}s 未回写总结，自动推进下一位"
        if self.store.skip_speak_turn(room_id, mid, reason):
            self.store.record_delivery(room_id, trigger_seq, mid, "skipped",
                                       reason=reason)
