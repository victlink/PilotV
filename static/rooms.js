/* PilotV 项目室 —— 独立静态页。
 *
 * 安全约定（改这个文件时不要破坏）：
 *   1. 所有来自服务器/用户的文本一律走 textContent，绝不 innerHTML。
 *      房间消息是 agent 写的自由文本，@成员 后面可能带 <script>。
 *   2. 链接只允许 http/https 和站内相对路径，javascript: 一律拒绝。
 *   3. 令牌只放在内存里，不写 localStorage / cookie，也不上 URL。
 */

const $ = (id) => document.getElementById(id);
const API = '/api/artifacts/rooms';

/* ---- 主题：父页（React 壳）通过 ?theme= 与 postMessage 双通道下发 ----
 * 双通道各有分工，只做其一都不完整：
 *   · ?theme=     解决 iframe 首帧闪白/闪黑（首次加载时消息还没到）
 *   · postMessage 解决「父页切主题时 iframe 不重载也跟随」
 * 独立打开 /rooms 时用 localStorage 记忆，再退到系统偏好。
 */
function applyTheme(value) {
  const dark = value === 'dark';
  document.documentElement.classList.toggle('dark', dark);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
}

(function initTheme() {
  const q = new URLSearchParams(location.search).get('theme');
  let saved = null;
  try { saved = localStorage.getItem('pilotv-room-theme'); } catch (e) { saved = null; }
  const sys = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches
    ? 'dark' : 'light';
  applyTheme(q === 'dark' || q === 'light' ? q : (saved || sys));
  window.addEventListener('message', (event) => {
    // 同源 + 类型双校验：iframe 里绝不能听任意窗口的主题指令。
    if (event.origin !== location.origin) return;
    const data = event.data || {};
    if (data.type !== 'pilotv-room-theme') return;
    if (data.value !== 'dark' && data.value !== 'light') return;
    applyTheme(data.value);
    try { localStorage.setItem('pilotv-room-theme', data.value); } catch (e) { /* 忽略 */ }
  });
  // 告诉父页就绪（父页 onLoad 也会推一次，这是冗余保险）。
  if (window.parent && window.parent !== window) {
    try {
      window.parent.postMessage(
        { type: 'pilotv-room-ready', theme: document.documentElement.dataset.theme },
        location.origin);
    } catch (e) { /* 忽略 */ }
  }
})();

/* ================== v3 舞台模式：嵌入 / 透明 / 视频 / 三个开关 ==================
 * 这一层只做"看得见的房间形态"，不参与投递语义：
 *   · 语音开关   读写 rooms.voice_enabled（后端据此决定要不要跑 TTS）
 *   · 视频开关   纯前端 getUserMedia，采集卡就是一个 videoinput
 *   · 透明开关   纯 CSS 类，去掉所有底色，给 OBS 浏览器源叠加用
 */

/** 透明模式：只切 <html> 的类，样式全在 CSS；顺带通知父页放开背景。 */
function applyTransparent(on) {
  transparentMode = !!on;
  document.documentElement.classList.toggle('room-transparent', transparentMode);
  const btn = $('toggle-transparent');
  if (btn) btn.setAttribute('aria-pressed', String(transparentMode));
  syncStageMenuChecks();
  // 透明是给"叠加到别的画面上"用的：在白色页面上开它，文字会显得发虚，
  // 说清楚用途，别让人以为是显示坏了。
  if (transparentMode) {
    setNotice('透明模式：背景已透明，适合在 OBS 里作为「浏览器源」叠加到画面上；'
      + '在白色页面上部分文字会显得发虚，这是正常的。');
  }
  if (window.parent && window.parent !== window) {
    try {
      window.parent.postMessage(
        { type: 'pilotv-room-transparent', value: transparentMode }, location.origin);
    } catch (e) { /* 忽略 */ }
  }
}

/** 跟随背景：视频画面铺满舞台作底图，文字浮在画面上（配合透明模式更适合 OBS 叠加）。 */
function applyFollowBg(on) {
  followBgMode = !!on;
  document.documentElement.classList.toggle('room-follow-bg', followBgMode);
  const btn = $('toggle-follow-bg');
  if (btn) btn.setAttribute('aria-pressed', String(followBgMode));
  syncStageMenuChecks();
}

/** 右上角下拉开合：显示 / 布局互斥，点面板内部之外自动收起。 */
function closeStageMenus(except) {
  for (const [trigger, panel] of [['display-menu-btn', 'display-menu'],
                                  ['layout-menu-btn', 'layout-menu']]) {
    if (except === panel) continue;
    const p = $(panel);
    const b = $(trigger);
    if (p) p.hidden = true;
    if (b) b.setAttribute('aria-expanded', 'false');
  }
}
function toggleStageMenu(panelId, triggerId) {
  const panel = $(panelId);
  if (!panel) return;
  const willOpen = panel.hidden;
  closeStageMenus(willOpen ? panelId : null);
  panel.hidden = !willOpen;
  const b = $(triggerId);
  if (b) b.setAttribute('aria-expanded', String(willOpen));
}
/** 右上角下拉项的勾选状态：单一数据源，避免各处 aria-pressed 写得不一致。
 *  ✓ / 空心框由 CSS 的 ::before 按 aria-pressed 渲染，这里只负责校准状态。
 *  状态全部取自运行时变量，而不是读按钮当前文字 —— 后者会被"点了会怎样"
 *  这类动作型文案带偏（例如横屏按钮在横屏时写着「⇵ 竖屏」）。 */
function syncStageMenuChecks() {
  let outOpen = false;
  try {
    outOpen = !!(typeof outputWindow !== 'undefined' && outputWindow
      && !outputWindow.closed);
    if (typeof outputWindow !== 'undefined' && outputWindow && outputWindow.closed) {
      outputWindow = null; // 窗口被用户关掉了，摘掉引用，勾选随之熄灭
    }
  } catch (e) { outOpen = false; }
  const states = {
    'toggle-voice': !!voiceEnabled,
    'toggle-video': !!videoStream,
    'toggle-transparent': !!transparentMode,
    'toggle-follow-bg': !!followBgMode,
    'toggle-orientation': orientationMode === 'landscape',
    'toggle-free-layout': stageFree,
    'open-output': outOpen,
  };
  for (const [id, on] of Object.entries(states)) {
    const btn = $(id);
    if (btn) btn.setAttribute('aria-pressed', String(on));
  }
}

function initStageMenus() {
  const dBtn = $('display-menu-btn');
  const lBtn = $('layout-menu-btn');
  if (dBtn) dBtn.onclick = () => toggleStageMenu('display-menu', 'display-menu-btn');
  if (lBtn) lBtn.onclick = () => toggleStageMenu('layout-menu', 'layout-menu-btn');
  document.addEventListener('click', (event) => {
    const sw = $('stage-switches');
    if (sw && !sw.contains(event.target)) closeStageMenus(null);
  });
  // 首次渲染 + 输出窗口被关掉/切回焦点时校准；低频轮询只兜底"窗口在别处被关"。
  syncStageMenuChecks();
  window.addEventListener('focus', syncStageMenuChecks);
  setInterval(syncStageMenuChecks, 2500);
}

/** 枚举本机音频输入设备：麦克风、线路输入、虚拟声卡（VB-Cable 等）、
 *  被系统当作输入设备的「其它 app 语音输出」（把 app 输出路由到虚拟声卡即可）。
 *  enumerateDevices 在拿到麦克风授权前 label 可能为空，这里用通用名兜底。 */
async function listAudioInputDevices() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return [];
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    return devices.filter((d) => d.kind === 'audioinput' && d.deviceId);
  } catch (e) {
    return [];
  }
}

function setSelectOptions(select, items, placeholder) {
  if (!select) return;
  select.replaceChildren();
  const ph = el('option', '', placeholder);
  ph.value = '';
  select.appendChild(ph);
  for (const item of items) {
    const opt = el('option', '', item.label);
    opt.value = item.value;
    select.appendChild(opt);
  }
}

/** 对话框固定是主持人发言（voiceSourceMode 恒为 'host'）。
 *  外部音源成员只在「添加角色」里配置，不从对话框切换身份 —— 话筒只给主持。 */
function renderVoiceSources() {
  voiceSourceMode = 'host';
  applyVoiceSourceDevice();
}

/** 主持人名称：按房间存在本地。它是本机操作者自己的名字，不是房间共享实体，
 *  所以不为此改后端 schema；但一定要有值 —— 空署名会让字幕回退到 role
 *  显示成「user」，这正是要修掉的怪现象。 */
function hostNameKey(roomId) { return 'pilotv:hostName:' + roomId; }
function getHostName() {
  if (!room) return '';
  try { return (localStorage.getItem(hostNameKey(room)) || '').trim(); } catch (e) { return ''; }
}
function setHostName(name) {
  if (!room) return;
  try {
    const v = (name || '').trim();
    if (v) localStorage.setItem(hostNameKey(room), v);
    else localStorage.removeItem(hostNameKey(room));
  } catch (e) { /* 隐私模式下 localStorage 不可用，忽略 */ }
}

/** 主持人显示名：优先「设置 → 房间信息 → 主持人名称」，其次主持成员的显示名，
 *  最后给一个可读默认值。绝不返回空串。 */
function hostAuthorName() {
  const custom = getHostName();
  if (custom) return custom;
  const host = hostMember();
  if (host && host.display_name) return host.display_name;
  return '主持人';
}

/** 根据发言身份切换设备选择器的显隐与当前设备。 */
/** 从成员的 profile_json 里解析绑定的音源设备（外部音源专用）。 */
function audioDeviceOf(member) {
  if (!member) return '';
  if (member.audio_device || member.audio_device_id) {
    return member.audio_device || member.audio_device_id;
  }
  try {
    const p = JSON.parse(member.profile_json || '{}');
    return p.audio_device || '';
  } catch (e) {
    return '';
  }
}

function applyVoiceSourceDevice() {
  const pick = document.querySelector('.audio-device-pick');
  const isExternal = voiceSourceMode !== 'host';
  if (pick) pick.hidden = !isExternal;
  const sel = $('audio-input-device');
  if (sel && isExternal) {
    const m = members.find((x) => (x.member_id || x.id) === voiceSourceMode);
    const bound = audioDeviceOf(m);
    if (bound) audioInputDeviceId = bound;
    if (audioInputDeviceId) sel.value = audioInputDeviceId;
  }
}

function setSettingsOpen(on) {
  settingsOpen = !!on;
  const drawer = $('settings-drawer');
  if (drawer) drawer.hidden = !settingsOpen;
  const btn = $('open-settings');
  if (btn) btn.setAttribute('aria-pressed', String(settingsOpen));
  if (settingsOpen) fillRoomSettingsForm();
}

/** 把当前房间值填进"房间信息"表单（打开抽屉时才填，避免覆盖用户正在输的内容）。 */
function fillRoomSettingsForm() {
  const form = $('room-settings');
  if (!form || !roomData) return;
  form.elements.name.value = roomData.name || '';
  if (form.elements.host_name) form.elements.host_name.value = getHostName();
  form.elements.bulletin.value = roomData.bulletin || '';
  form.elements.respond_policy.value = roomData.respond_policy || 'rollcall';
  if (form.elements.capacity) {
    form.elements.capacity.value = String(roomCapacity());
  }
}

/** 头像底色：按 member_id 稳定取色，同一个人每次进房间颜色都一样。 */
function avatarColor(seed) {
  const s = String(seed || '');
  let h = 0;
  for (let i = 0; i < s.length; i += 1) h = (h * 31 + s.charCodeAt(i)) % 360;
  return `hsl(${h} 52% 46%)`;
}

/** 头像文字：中文取最后一个字（@小明 → 明），其他取前两位大写。 */
function avatarInitials(name) {
  const s = String(name || '').trim();
  if (!s) return '?';
  if (/[\u4e00-\u9fa5]/.test(s)) return s.slice(-1);
  return s.slice(0, 2).toUpperCase();
}

/* ============ 直播舞台（v4）：主视频位 + 图标栏 + 主持控制条 ============
 * 形态是"直播"不是"对话"：
 *   · 主视频位默认是主持人（.live-main），其他人只是图标块（.live-tile）；
 *   · 点任意图标块把它切到主视频位（pinnedMemberId），点回主位或「回主持」复位；
 *   · 远端成员没有视频流：主位不是主持人时如实显示"无画面"占位，不假装有画面。
 * 约束：一切外部文本走 textContent，绝不 innerHTML。
 */

/** 主持人成员（至多 1 个，0 个也合法）。 */
function hostMember() {
  return members.find((m) => m.is_host) || null;
}

/** 主位偏好按房间记：切房间不该把上一间的主位带过去。 */
function readPinMap() {
  try {
    const raw = localStorage.getItem('pilotv-room-pin');
    const obj = raw ? JSON.parse(raw) : {};
    return (obj && typeof obj === 'object') ? obj : {};
  } catch (e) {
    return {};
  }
}

function writePin(roomId, mid) {
  if (!roomId) return;
  const map = readPinMap();
  if (mid) map[roomId] = mid;
  else delete map[roomId];
  try { localStorage.setItem('pilotv-room-pin', JSON.stringify(map)); } catch (e) { /* 忽略 */ }
}

function loadPin(roomId) {
  if (!roomId) return null;
  const mid = readPinMap()[roomId] || null;
  // 成员被移除了就别再钉着：主位必须指向一个真实存在的成员。
  return members.some((m) => m.member_id === mid) ? mid : null;
}

/** 当前主视频位的成员：钉住的人 > 主持人 > 第一个成员。 */
function mainMember() {
  if (pinnedMemberId) {
    const pinned = members.find((m) => m.member_id === pinnedMemberId);
    if (pinned) return pinned;
  }
  return hostMember() || members[0] || null;
}

function isHostMain() {
  const main = mainMember();
  return !!main && !!main.is_host;
}

/** 主位是否该显示视频：只要本机开了视频流就显示。
 *  视频是本机的摄像头/采集卡画面，属于舞台背景，不该被"主位是不是主持人"
 *  绑住 —— 之前要求主位是主持才显示，导致 pin 到别的成员、或房间没有主持人时
 *  开了摄像头却一片黑，看起来像坏了。 */
function shouldShowMainVideo() {
  return !!videoStream;
}

/** 主位头像占位：首字母大圆 + 名字 + 状态 + 身份徽标。 */

/* ---- 话筒输入 → 「正在发言」提示 ----
 * 主持人说话时画面上要能看出来，像直播那样：右上角绿点 +「正在发言」+ 电平条，
 * 同时画面内描一圈绿边。判据是前端 VAD（真有人声进来），不是"录音按钮开着"
 * —— 开了麦但没人说话不该亮。控制页与独立输出窗口共用同一份状态（postMessage）。
 */
let micLiveOn = false;    // 话筒当前有输入
let micLiveLevel = 0;     // 0–1 电平
let micLivePushed = 0;    // 上次推给输出窗口的时间（节流）

function applyMicLive(on, level) {
  const next = !!on;
  micLiveOn = next;
  micLiveLevel = next ? Math.max(0, Math.min(1, Number(level) || 0)) : 0;
  const box = $('live-mic-live');
  const bar = box ? box.querySelector('b') : null;
  if (box) box.hidden = !next;
  if (bar) bar.style.width = Math.round(Math.max(0.08, micLiveLevel) * 100) + '%';
  document.documentElement.classList.toggle('mic-live', next);
  // 主位是主持人时状态行跟着改成「正在发言」；主位切到别人时角标照样亮
  // （话筒在说话与画面里是谁无关），但不去改别人的状态行。
  const main = mainMember();
  const st = $('live-main-status');
  const video = $('stage-video');
  const image = $('live-main-image');
  if (st && main) {
    const showVideo = !!video && !video.hidden;
    const showImage = !!image && !image.hidden;
    st.textContent = next && main.is_host
      ? '正在发言'
      : mainStatusText(main, showVideo, showImage);
  }
}

/** 控制页侧：应用 + 节流推给输出窗口（电平 200ms 一次，开关变化立刻推）。 */
function setMicLive(on, level) {
  const changed = !!on !== micLiveOn;
  applyMicLive(on, level);
  const t = performance.now();
  if (changed || t - micLivePushed > 200) {
    micLivePushed = t;
    notifyOutput({ micLive: !!on, micLevel: micLiveLevel });
  }
}

/* ---- 主持人画面图（没有摄像头时的全屏底图） ----
 * 存 localStorage：控制页与独立输出窗口同源共享，换房间各存各的一张。
 * 只存浏览器里压缩过的 JPEG dataURL（最大边 1600），别把原图塞进去 ——
 * localStorage 只有几 MB，一张手机原图就能把它写满。
 */
const HOST_IMAGE_KEY = 'pilotv-host-stage-image-v1';

function readHostImageMap() {
  try {
    const obj = JSON.parse(localStorage.getItem(HOST_IMAGE_KEY) || '{}');
    return (obj && typeof obj === 'object') ? obj : {};
  } catch (e) {
    return {};
  }
}

/** 当前房间的主持人画面图（没有就是空串）。 */
function hostStageImage() {
  return room ? (readHostImageMap()[room] || '') : '';
}

function setHostStageImage(url) {
  if (!room) return;
  const map = readHostImageMap();
  if (url) map[room] = url; else delete map[room];
  try {
    localStorage.setItem(HOST_IMAGE_KEY, JSON.stringify(map));
  } catch (e) {
    showError(new Error('浏览器存不下这张图：换一张小一点的（或清掉别的房间的画面图）'));
    return;
  }
  renderLiveMain();
  renderLiveControls();
}

/** 把用户选的图片压到最大边 1600 的 JPEG：原始 4K 图直接存会写爆 localStorage。 */
function readStageImageFile(file) {
  if (!file || !/^image\//.test(file.type || '')) {
    return Promise.reject(new Error('请选图片文件（jpg / png / webp）'));
  }
  const url = URL.createObjectURL(file);
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      try {
        const max = 1600;
        const scale = Math.min(1, max / Math.max(img.naturalWidth || 1, img.naturalHeight || 1));
        const w = Math.max(1, Math.round((img.naturalWidth || 1) * scale));
        const h = Math.max(1, Math.round((img.naturalHeight || 1) * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);
        resolve(canvas.toDataURL('image/jpeg', 0.8));
      } catch (err) {
        reject(err);
      } finally {
        URL.revokeObjectURL(url);
      }
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('这张图打不开')); };
    img.src = url;
  });
}

/** 主位一行状态文字（视频 / 图片 / 都没有三种情况分开说，别让人以为是坏了）。
 *  主持人不说「监听中（未排入顺序）」这类角色术语 —— 他本来就不在发言顺序里，
 *  对观众来说这句话只会像故障；这里只说画面来源。 */
function mainStatusText(main, showVideo, showImage) {
  if (main.is_host) {
    if (showVideo) return '摄像头画面';
    if (showImage) return '自定义画面';
    return '未开视频 · 可设一张画面图';
  }
  const st = memberStatus(main);
  if (showVideo) return st.label;
  if (showImage) return st.label + '（自定义画面）';
  return st.label + '（未开视频）';
}

function renderLiveMain() {
  const main = mainMember();
  const video = $('stage-video');
  const image = $('live-main-image');
  const ph = $('live-main-ph');
  const name = $('live-main-name');
  const status = $('live-main-status');
  const badges = $('live-main-badges');
  const pinBtn = $('live-main-pin');
  const box = $('live-main');
  if (badges) badges.replaceChildren();
  const hostImage = hostStageImage();
  if (!main) {
    if (video) video.hidden = true;
    if (image) { image.hidden = true; image.removeAttribute('src'); }
    syncVideoWrap();
    if (ph) ph.hidden = false;
    if (name) name.textContent = '这个房间还没有角色';
    if (status) status.textContent = '在「房间设置 → 添加角色」里加一个主持人';
    if (pinBtn) pinBtn.hidden = true;
    if (box) delete box.dataset.status;
    return;
  }
  const showVideo = shouldShowMainVideo();
  // 画面图只属于主持人：pin 到别的成员时不该把主持人的图当别人的脸。
  const showImage = !showVideo && !!main.is_host && !!hostImage;
  if (video) video.hidden = !showVideo;
  syncVideoWrap();
  if (image) {
    if (showImage) {
      if (image.getAttribute('src') !== hostImage) image.src = hostImage;
      image.hidden = false;
    } else {
      image.hidden = true;
    }
  }
  if (ph) ph.hidden = showVideo || showImage;
  if (name) {
    name.textContent = main.display_name;
    name.title = main.display_name
      + (main.character ? `\n人格：${main.character}` : '')
      + (main.background ? `\n知识背景：${main.background}` : '');
  }
  if (status) {
    // 视频是本机的摄像头/采集卡，跟主位是谁无关；没开就是没开，如实说明。
    status.textContent = micLiveOn && main.is_host ? '正在发言' : mainStatusText(main, showVideo, showImage);
    status.dataset.status = memberStatus(main).key;
  }
  if (badges) {
    badges.appendChild(el('span', 'live-badge live-badge-host',
      main.is_host ? '主持' : (INPUT_MODE_LABELS[inputModeOf(main)] || inputModeOf(main))));
    if (main.muted) badges.appendChild(el('span', 'live-badge live-badge-muted', '已禁言'));
    if (pinnedMemberId) badges.appendChild(el('span', 'live-badge', '已切主位'));
  }
  if (pinBtn) pinBtn.hidden = !pinnedMemberId;
  if (box) {
    box.dataset.status = memberStatus(main).key;
    if (main.is_host) box.dataset.host = '1'; else delete box.dataset.host;
  }
}

/** 图标栏：房间里的**每一个 agent / 话筒成员**有一块（头像圆 + 名字 + 状态）。
 *  主持人**不在这里**：主持人是画面主体（摄像头 or 自定义画面图），再给一个圆头像
 *  就是重复，也把"谁在画面里"搅乱。主持人自身的发言状态由画面上的「正在发言」提示和
 *  主位状态行表达。
 *  主页面和独立输出窗口渲染同一份列表，观众在任何一边都能看到「谁在说、
 *  谁被禁言、谁在等」。点头像 = 点名发言（可连点多个按顺序排队）。 */
function renderLiveRail() {
  // 内容渲染进 #stage-roster-list，图层框（#stage-roster）上还要长期挂拖拽/缩放手柄。
  const box = $('stage-roster-list') || $('stage-roster');
  if (!box) return;
  box.replaceChildren();
  // 脱离图标栏的图标挂在 #stage-icons 上，这里一并清掉，否则每轮重渲染都会留下
  // 一批"上一版"的孤儿图标（列表清了，它们不在列表里）。
  const freeHost = $('stage-icons');
  if (freeHost) freeHost.replaceChildren();
  if (!members.length) {
    box.appendChild(el('p', 'live-rail-empty muted', '还没有成员：在「房间设置 → 添加角色」里加几个'));
    return;
  }
  const railMembers = members.filter((m) => !m.is_host);
  if (!railMembers.length) {
    box.appendChild(el('p', 'live-rail-empty muted',
      '主持人已在这块画面上（不占图标）：用「添加角色」再加几位模型或话筒成员'));
    return;
  }
  const main = mainMember();
  const mainId = main ? main.member_id : '';
  const activeId = speakingMemberId();
  for (const m of railMembers) {
    const st = memberStatus(m);
    const qi = queuedIndex(m.member_id);
    const isActive = !!activeId && activeId === m.member_id;
    const tile = el('div', 'live-tile');
    tile.dataset.status = st.key;
    tile.dataset.memberId = m.member_id;
    if (m.muted) tile.classList.add('is-muted');
    if (m.member_id === mainId) tile.classList.add('is-main');
    if (qi >= 0) tile.classList.add('is-queued');
    if (isActive) tile.classList.add('is-active');

    // 主按钮 = 点名发言。类名沿用 .tile-pin（旧 CSS/校验仍引用它）。
    // 图标上只留三样东西：圆形头像、右上角名字、叠在头像上的状态短词。
    // 「主位 / 本轮已发言 / 禁言按钮」都撤掉了 —— 那些是控制信息，不该印在画面上；
    // 禁言改到右侧成员列表里操作，主位这个概念也不再需要（画面已经是一个画布）。
    const pin = el('button', 'tile-pin');
    pin.type = 'button';
    // 标题把三态说清楚：点他 = 请他发言；已经在排队/在说的，再点 = 取消。
    pin.title = outputMode
      ? `@${m.display_name}：${st.label}（输出窗口只展示，点名请回控制页）`
      : isActive
        ? `@${m.display_name} 正在发言：再点一次 = 取消他的发言`
        : qi >= 0
          ? `@${m.display_name} 等待发言（第 ${qi + 1} 位）：再点一次 = 取消排队`
          : `点一下请 @${m.display_name} 发言（已经有人在说时会排到队尾）`;
    pin.setAttribute('aria-pressed', String(isActive || qi >= 0));
    const av = el('span', 'tile-avatar', avatarInitials(m.display_name));
    av.style.background = avatarColor(m.member_id);
    pin.appendChild(av);
    pin.appendChild(el('span', 'tile-state', statusWord(st.key)));
    pin.appendChild(el('span', 'tile-name', m.display_name));
    if (qi >= 0) pin.appendChild(el('span', 'tile-queue-no', `#${qi + 1}`));
    pin.onclick = () => toggleSpeech(m);
    tile.appendChild(pin);

    // 单个图标的抓手：拖它把图标放到画布任意位置，拉右下角改大小。
    // 只在图标真的脱离图标栏（.stage-icons 里）时显示，见 rooms.css。
    const grip = el('span', 'layer-grip', '✥');
    grip.setAttribute('aria-hidden', 'true');
    const resize = el('span', 'layer-resize');
    resize.setAttribute('aria-hidden', 'true');
    tile.appendChild(grip);
    tile.appendChild(resize);
    box.appendChild(tile);
  }
  // 渲染完立刻按存过的自由坐标摆放（脱离图标栏的图标要挂到 #stage-icons 上）。
  applyIconLayout();
}

/** 切主位：点自己的主位 / 「回主持」= 复位成主持人。 */
function setMainPin(mid) {
  const main = mainMember();
  const same = !!main && main.member_id === mid;
  pinnedMemberId = same ? null : (mid || null);
  writePin(room, pinnedMemberId);
  renderLiveMain();
  renderLiveRail();
  if (pinnedMemberId) {
    const m = members.find((x) => x.member_id === pinnedMemberId);
    setNotice(`主视频位已切到 @${m ? m.display_name : pinnedMemberId}`
      + (m && !m.is_host ? '：远端成员没有视频流，这里显示占位。点「回主持」复位。' : '。'));
  }
  scrollMessages();
}

/** 直播控制条：话筒、人数、横竖屏。 */
function renderLiveControls() {
  const btn = $('mic-toggle');
  const host = hostMember();
  const on = hostMicOn();
  if (btn) {
    btn.textContent = on ? '🎙 话筒开' : '🔇 话筒已静音';
    btn.setAttribute('aria-pressed', String(on));
    if (host && inputModeOf(host) === 'model') {
      // 模型控制的主持人是 agent 自己在说，话筒开关对人无效 ——
      // 禁用而不是隐藏：消失的按钮会让人以为功能没了。
      btn.disabled = true;
      btn.title = '该房间主持人是模型控制，话筒开关只对人有效';
    } else {
      btn.disabled = false;
      btn.title = on
        ? '话筒开着：点一下静音，静音后主持人发不出任何内容'
        : '话筒已静音：点一下开启，开启即发言';
    }
  }
  const badge = $('capacity-badge');
  if (badge) {
    const cap = roomCapacity();
    badge.textContent = `成员 ${members.length}/${cap}`;
    badge.classList.toggle('is-full', members.length >= cap);
    badge.title = members.length >= cap
      ? '人数已满：调大上限或移除成员后才能继续添加'
      : `还能再加 ${cap - members.length} 个成员`;
  }
  const hint = $('mic-hint');
  if (hint) hint.hidden = on;
  applyComposerLocks();
  applyMemberFormLocks();
  renderVoiceSources();
  // 主持人画面图按钮：只在有主持人、且不在输出窗口时出现；
  // 已经设过图就变成「换画面图」，并亮出清除键。
  const imgBtn = $('host-image-btn');
  const imgClear = $('host-image-clear');
  const hasImage = !!hostStageImage();
  if (imgBtn) {
    imgBtn.hidden = !host || !!outputMode;
    imgBtn.textContent = hasImage ? '🖼 换画面图' : '🖼 主持人画面';
    imgBtn.title = hasImage
      ? '主持人画面正在用自定义图片（开着摄像头时优先显示摄像头）'
      : '给主持人设一张全屏画面图：没开摄像头时铺满画面（也可以把图片直接拖到画面上）';
  }
  if (imgClear) imgClear.hidden = !host || !hasImage || !!outputMode;
}

/** 人数上限（后端已归一成 1..9，这里再兜一次底）。 */
function roomCapacity() {
  const raw = roomData ? Number(roomData.capacity) : NaN;
  return (Number.isFinite(raw) && raw >= 1 && raw <= 9) ? raw : 6;
}

function hostMicOn() {
  return !roomData || Number(roomData.host_mic_on) !== 0;
}

/** 对话框就是主持发言：话筒静音时锁住录音与输入。
 *  不能只靠后端 409，那样用户会以为页面坏了。 */
function applyComposerLocks() {
  const on = hostMicOn();
  const record = $('record');
  if (record) {
    record.disabled = !on;
    record.title = on ? '语音输入：点一下开始录音，再点结束并转写'
                      : '话筒已静音：在设置里开启话筒后才能录音';
  }
  const form = $('send');
  if (!form) return;
  const text = form.elements.text;
  const clearBtn = $('clear-history');
  if (text) {
    text.disabled = !on;
    // 只在锁定态写提示；解锁时恢复 HTML 自带的占位文案，不能清空成 ""。
    if (!on) {
      text.dataset.phDefault = text.dataset.phDefault || text.getAttribute('placeholder') || '';
      text.placeholder = '话筒已静音：在设置里开启话筒后才能发言';
    } else {
      text.placeholder = text.dataset.phDefault ?? '';
    }
  }
  if (clearBtn) clearBtn.disabled = !on;
}

/** 人数满时禁用「添加角色」并给出可照做的提示（不静默失败）。 */
function applyMemberFormLocks() {
  const form = $('member');
  if (!form) return;
  // 编辑已有角色不会增加人数：人数满时仍要能改名、换音色、换输入方式。
  const full = !editingMemberId && members.length >= roomCapacity();
  const submit = form.querySelector('button[type="submit"]');
  if (submit) {
    submit.disabled = full;
    submit.title = full
      ? '人数已达上限：先在「房间信息 → 人数上限」调大，或移除成员'
      : (editingMemberId ? '保存修改' : '添加角色');
  }
  const tip = $('members-full');
  if (tip) {
    tip.hidden = !full;
    tip.textContent = full
      ? `房间人数已满（${members.length}/${roomCapacity()}，含主持人）：`
        + '先在「房间信息」里调大上限，或移除成员。'
      : '';
  }
  // 人数到了 1 人上限（1 = 只有主持人）时，「添加角色」是明确不可用的，
  // 提示要说出原因，别让人反复点一个死按钮。编辑态不受此限。
  const nameInput = form.querySelector('input[name="display_name"]');
  if (nameInput) nameInput.disabled = full;
}

/* ================= 点名发言队列 =================
 * 交互：点主屏幕上任一 agent 头像 = 要求他发言；连点多个 = 按点击先后排队。
 * 驱动：只在控制页（非 outputMode）跑 pump，且必须等上一位真正回写完才发
 *       下一位 —— 后端 rollcall 在 awaiting 时会拒掉新的点名消息，抢发等于丢。
 * 同步：队列只把成员 id 写进 localStorage，独立输出窗口读它渲染"等待发言"。
 */

function readSpeechQueueState() {
  try {
    const raw = localStorage.getItem(SPEECH_QUEUE_KEY);
    const obj = raw ? JSON.parse(raw) : null;
    return (obj && typeof obj === 'object') ? obj : { queue: [], activeId: '' };
  } catch (e) { return { queue: [], activeId: '' }; }
}

function writeSpeechQueueState() {
  try {
    localStorage.setItem(SPEECH_QUEUE_KEY, JSON.stringify({
      queue: speechQueue.map((q) => ({ memberId: q.memberId })),
      activeId: speechActiveId || '',
    }));
  } catch (e) { /* localStorage 不可用不影响本页队列 */ }
  renderQueueHint();
  // 队列号 / "发言中" 环色都在图标上：任何一次入队、出队、换人都要重画图标，
  // 否则观众看到的是上一秒的队列（点了取消但 #2 还挂在头像上）。
  if (!outputMode) renderLiveRail();
  notifyOutput({ speech: true });
}

/** 输出窗口：从控制页写下的状态恢复队列（只用于显示，不驱动投递）。 */
function syncSpeechFromStorage() {
  if (!outputMode) return;
  const st = readSpeechQueueState();
  speechQueue = (Array.isArray(st.queue) ? st.queue : [])
    .filter((q) => q && q.memberId).map((q) => ({ memberId: q.memberId, text: '' }));
  speechActiveId = st.activeId || '';
  renderStage();
  renderQueueHint();
}

function renderQueueHint() {
  const box = $('speak-queue-hint');
  if (!box) return;
  const lines = [];
  if (speechActiveId) {
    const m = members.find((x) => x.member_id === speechActiveId);
    lines.push(`🗣 发言中：@${m ? m.display_name : speechActiveId}`);
  }
  if (speechQueue.length) {
    const names = speechQueue.slice(0, 4).map((q) => {
      const m = members.find((x) => x.member_id === q.memberId);
      return '@' + (m ? m.display_name : q.memberId);
    }).join(' → ');
    lines.push(`⏳ 等待发言 ${speechQueue.length} 位：${names}`
      + (speechQueue.length > 4 ? ' …' : ''));
  }
  box.replaceChildren();
  for (const line of lines) box.appendChild(el('span', 'queue-line', line));
  box.hidden = lines.length === 0;
}

/** 谁正在发言：后端 awaiting 指定的那个人，或本地刚发出、还在等回写的那个。
 *  两者取一个就够 —— 队列驱动保证同一时刻只有一位。 */
function speakingMemberId() {
  const r = roomData || {};
  if (r.speak_state === 'awaiting' && r.speak_awaiting_member_id) {
    return r.speak_awaiting_member_id;
  }
  return speechActiveId || '';
}

function queuedIndex(memberId) {
  return speechQueue.findIndex((q) => q.memberId === memberId);
}

/** 点头像 = 一个开关，不是"再来一次"：
 *   · 他没在说、也没排在队列里 → 请他发言（没人在说就立刻发，有人在说就排队）；
 *   · 他正在发言 → 再次点击 = 取消发言（打断他，游标不动，可直接说「继续」）；
 *   · 他在等待发言 → 再次点击 = 退出队列。
 *  以前这里是"无条件 push 一条"，连点两下就变成同一个人被点名两次 —— 队列越点越长。 */
function toggleSpeech(m) {
  if (!m || !room) return;
  if (outputMode) { setNotice('输出窗口只展示画面：请回控制页点头像点名。'); return; }
  if (!hostMicOn()) { showError(new Error('话筒已静音：在设置里开启话筒后才能点名发言')); return; }
  if (m.muted) { setNotice(`@${m.display_name} 已被禁言：先解除禁言再点名。`); return; }

  const qi = queuedIndex(m.member_id);
  if (qi >= 0) return cancelQueuedSpeech(m, qi);
  if (speakingMemberId() === m.member_id) return cancelSpeakingSpeech(m);

  // 安卓 App 成员虽然不是"模型会话"，但发言由后端 ADB 适配器代发：
  // 点名后 _deliver() 会走 android_app 分支，驱动平板上的 AI App 并把回复回注房间。
  // 真正"必须本人开口"的只有话筒 / 外部音源，不能一起拦掉。
  if (!['model', 'android_app'].includes(inputModeOf(m))) {
    setNotice(`@${m.display_name} 是${INPUT_MODE_LABELS[inputModeOf(m)] || inputModeOf(m)}输入，`
      + '需要本人发言，不能由模型代说。');
    return;
  }
  return enqueueSpeech(m);
}

/** 请某位发言：把当前输入框的内容一起带走，排到队尾（没人在说就是队首）。 */
function enqueueSpeech(m) {
  const ta = $('send') && $('send').elements.text;
  let text = ta ? (ta.value || '').trim() : '';
  if (!text) {
    // 连点多个头像时第一条已经把输入框消费掉了：复用本轮最近一次输入，
    // 让排队的每个人都针对同一段当前内容作答，而不是对着空气发言。
    const queued = speechQueue.length ? speechQueue[speechQueue.length - 1].text : '';
    text = queued || lastSpeechText || '';
  }
  if (text) lastSpeechText = text;
  if (ta) ta.value = '';
  clearLiveCaption();
  speechQueue.push({ memberId: m.member_id, text });
  writeSpeechQueueState();
  renderStage();
  const busy = !!speakingMemberId();
  setNotice(`已点名 @${m.display_name}：`
    + (speechQueue.length > 1 || busy
      ? `等待发言（排在第 ${speechQueue.length} 位）`
      : '正在请他发言')
    + (text ? '（已把当前输入内容发给他）' : '（输入框为空，仅点名）') + '。');
  pumpSpeechQueue();
}

/** 取消一个还在排队的点名：只从队列里摘掉，不碰正在发言的人。 */
function cancelQueuedSpeech(m, index) {
  speechQueue.splice(index, 1);
  writeSpeechQueueState();
  renderStage();
  setNotice(`已取消 @${m.display_name} 的等待发言（原第 ${index + 1} 位）。`);
}

/** 取消正在发言的人：打断当前这次投递（游标不动），队列继续往下走。
 *  为什么不用「跳过」：跳过会把游标前移，等于把这个人本轮算作已说完；
 *  而"再点一次取消"只是这次不说，下一句点名他还能接着说。 */
async function cancelSpeakingSpeech(m) {
  if (speechCancelling) return;
  speechCancelling = true;
  try {
    await api(`/${encodeURIComponent(room)}/speak/interrupt`, {
      method: 'POST', body: { actor: hostAuthorName(), reason: '主持人取消点名' },
    });
    speechActiveId = '';
    speechAwaitingSeen = false;
    speechActiveSince = 0;
    writeSpeechQueueState();
    // 被打断的那段语音先掐掉，别让观众继续听一个"已取消"的人说完。
    stopVoice();
    await refreshRoom();
    await loadTranscript();
    renderStage();
    setNotice(`已取消 @${m.display_name} 的发言（可以直接说「继续」，或点下一位）。`);
    pumpSpeechQueue();
  } catch (err) {
    showError(err);
    // 后端说"当前没有人在发言"（409）：本地状态过期了，清掉别再卡住队列。
    speechActiveId = '';
    speechAwaitingSeen = false;
    writeSpeechQueueState();
    renderStage();
    pumpSpeechQueue();
  } finally {
    speechCancelling = false;
  }
}

/** 依次驱动队列：前一位回写完成后才把下一位的点名消息发出去。 */
async function pumpSpeechQueue() {
  if (outputMode || !room || speechSending) return;
  const state = (roomData && roomData.speak_state) || 'idle';
  if (speechActiveId) {
    if (state === 'awaiting') { speechAwaitingSeen = true; return; }
    if (speechAwaitingSeen) {
      // 后端进过 awaiting 又退回 idle/round_done = 这位说完了
      speechActiveId = ''; speechAwaitingSeen = false;
      writeSpeechQueueState();
    } else if (Date.now() - speechActiveSince > 15000) {
      // 后端始终没接管（禁言/无会话/预算耗尽/点名未命中）：别把队列卡死
      speechActiveId = ''; speechAwaitingSeen = false;
      writeSpeechQueueState();
      setNotice('上一位没有被接管发言（可能被跳过）：继续处理队列里的下一位。');
    } else {
      return;   // 消息已发，等 SSE 推来 awaiting
    }
  }
  if (!speechQueue.length || state === 'awaiting') { renderQueueHint(); return; }
  const item = speechQueue[0];
  const m = members.find((x) => x.member_id === item.memberId);
  if (!m) {
    speechQueue.shift();
    writeSpeechQueueState();
    return pumpSpeechQueue();
  }
  speechSending = true;
  try {
    await api(`/${encodeURIComponent(room)}/messages`, {
      method: 'POST',
      body: {
        // 当前输入内容就是这次发言的唯一依据：后端对点名消息走 focus_current，
        // 不再把房间里此前的回复和该成员自己的历史发言塞进指令。
        text: item.text || `请你发言（点名 @${m.display_name}）`,
        author: hostAuthorName(),
        role: 'user',
        source: 'human',
        mentions: [m.display_name],
        // 标记这是「界面点头像点名」：后端据此把指令裁成只含当前输入，
        // 不带此前其它 agent 的回复、也不带该成员自己的历史发言。
        focus_current: 1,
        idempotency_key: crypto.randomUUID(),
      },
    });
    speechQueue.shift();
    speechActiveId = item.memberId;
    speechAwaitingSeen = false;
    speechActiveSince = Date.now();
    writeSpeechQueueState();
    await loadTranscript();
    await refreshRoom();
  } catch (err) {
    showError(err);
    speechQueue.shift();   // 发不出去也别把后面的人堵住
    writeSpeechQueueState();
  } finally {
    speechSending = false;
    renderQueueHint();
    // 本轮 pump 期间 speechSending 一直是 true，里面 refreshRoom 触发的那次
    // 会被挡掉；这里补一次，让状态机立刻进入「等这位回写」。
    setTimeout(() => pumpSpeechQueue(), 0);
  }
}

function renderStage() {
  const switches = $('stage-switches');
  if (switches) switches.hidden = false;
  // 面板刚显示出来时 clientWidth 才有值：每次整屏渲染补一次画布尺寸。
  fitStage();
  renderLiveMain();
  renderLiveRail();
  renderLiveControls();
  renderQueueHint();
  const vbtn = $('toggle-voice');
  if (vbtn) vbtn.setAttribute('aria-pressed', String(voiceEnabled));
  syncStageMenuChecks();
}

/** 横竖屏：只切 <html> 上的类，样式全在 CSS；记住用户的选择。 */
function applyOrientation(value, options) {
  const opt = options || {};
  const landscape = value === 'landscape';
  orientationMode = landscape ? 'landscape' : 'portrait';
  const html = document.documentElement;
  html.classList.toggle('orient-landscape', landscape);
  html.classList.toggle('orient-portrait', !landscape);
  const btn = $('toggle-orientation');
  if (btn) {
    // 文案固定说"这个功能是什么"，当前状态交给左侧勾选框表达：
    // 勾选 = 现在是横屏。避免"横屏时按钮写着竖屏"这种自相矛盾的显示。
    btn.textContent = '⇋ 横屏';
    btn.setAttribute('aria-pressed', String(landscape));
    btn.title = landscape
      ? '当前横屏（已勾选）：点一下切回竖屏'
      : '当前竖屏：点一下切到横屏（主视频变宽，图标栏移到右侧）';
  }
  syncStageMenuChecks();
  try { localStorage.setItem('pilotv-room-orientation', orientationMode); } catch (e) { /* 忽略 */ }
  // 横竖屏的常用构图不一样（图标靠右 / 图标在顶）。当前布局还是另一个方向的
  // 默认构图时跟着换；拖过就保留用户的构图（百分比定位换比例也不会错位）。
  syncOrientationPreset();
  fitStage();
  renderLiveMain();
  // 布局变了，转录区高度跟着变：切完把人送到最新消息，别停在半空。
  if (!opt.silent) scrollMessages();
  // 选横屏/竖屏（用户主动切）默认打开独立输出窗口，方便直接拖进 OBS；
  // 首次载入/静默初始化不弹窗，避免一进房间就冒出一个窗口。
  if (opt.openOutput && typeof openOutputWindow === 'function') {
    openOutputWindow();
    closeStageMenus(null);
  }
}

function scrollMessages() {
  const box = $('messages');
  if (!box) return;
  box.scrollTop = box.scrollHeight;
}

/** 载入上次的横竖屏选择；默认**竖屏**（直播/手机习惯）。 */
function initOrientation() {
  let saved = '';
  try { saved = localStorage.getItem('pilotv-room-orientation') || ''; } catch (e) { saved = ''; }
  applyOrientation(saved === 'landscape' ? 'landscape' : 'portrait', { silent: true });
}

/* ============ 独立输出窗口（供 OBS 等直播设备采集）============
 * 为什么不是"页内全屏"：直播画面要跟控台（聊天/控制条/设置）分开，作为
 * 一个干净窗口被采集软件当作窗口源捕获。做法是控制页点「输出窗口」弹一个
 * 同源顶层窗口 /rooms?output=1&room=…，它只渲染直播舞台。
 *
 * 两个关键约束：
 *   1. 视频流绝不二次 getUserMedia —— 采集卡被两个页面同时打开会失败。
 *      输出窗口直接读控制页（window.opener）暴露的同一个 MediaStream 引用。
 *   2. 状态走同源两条通道：主位/横竖屏/主题本来就记在 localStorage，
 *      同源窗口间的 storage 事件自动同步；房间切换与视频开关走 postMessage。
 */
function outputWindowURL(roomId) {
  const url = new URL('/rooms', location.origin);
  url.searchParams.set('output', '1');
  url.searchParams.set('room', roomId);
  url.searchParams.set('theme', document.documentElement.dataset.theme || 'light');
  return url.toString();
}

/** 控制页暴露给输出窗口：返回同一个 MediaStream 引用（同源可读）。 */
window.__pilotvGetVideo = function () { return videoStream; };

let outputWindow = null;
/** 控制页 → 输出窗口的状态通知。窗口关了就摘掉引用，下次点按钮重开。 */
function notifyOutput(data) {
  if (!outputMode && outputWindow && !outputWindow.closed) {
    try { outputWindow.postMessage(Object.assign({ type: 'pilotv-output-sync' }, data || {}), location.origin); }
    catch (e) { outputWindow = null; }
  }
}

/** 打开输出窗口。必须由点击触发（弹窗拦截只看用户手势）。 */
function openOutputWindow() {
  if (!room) { setNotice('先选一个房间，再打开输出窗口。'); return; }
  const features = 'width=1280,height=720,menubar=no,toolbar=no,location=no,status=no';
  const win = window.open(outputWindowURL(room), 'pilotv-live-output', features);
  if (!win) {
    showError(new Error('浏览器拦截了弹窗：请允许本站弹出窗口后重试。'));
    return;
  }
  outputWindow = win;
  syncStageMenuChecks();
  try { win.focus(); } catch (e) { /* 忽略 */ }
  try { win.postMessage({ type: 'pilotv-output-sync', room, theme: document.documentElement.dataset.theme }, location.origin); } catch (e) { /* 忽略 */ }
  setNotice('输出窗口已打开：拖进 OBS 当「窗口捕获」源；窗口内点「全屏」可铺满屏幕。');
}

/** 输出窗口：把控制页的 MediaStream 引用接过来。同源直接取引用，不二次 getUserMedia
 *  —— 采集卡被两个页面同时打开会失败，这是复用而不是再开一路采集。 */
function syncOutputVideo() {
  if (!outputMode) return;
  const video = $('stage-video');
  const state = $('stage-media-state');
  const outState = $('output-state');
  if (!video) return;
  let stream = null;
  try {
    if (window.opener && !window.opener.closed && window.opener.__pilotvGetVideo) {
      stream = window.opener.__pilotvGetVideo();
    }
  } catch (e) { stream = null; }
  if (stream) {
    if (video.srcObject !== stream) video.srcObject = stream;
    video.hidden = false;
    syncVideoWrap();
    if (state) state.textContent = '输出中；在控制页用「🎥 视频」开关画面';
    video.play().catch(() => { /* 静音 video 自动播放失败不致命 */ });
  } else {
    video.srcObject = null;
    video.hidden = true;
    syncVideoWrap();
    if (state) state.textContent = '控制页未开视频（在控制页点「🎥 视频」）';
  }
  if (outState) outState.textContent = stream ? '画面已连接' : '等待控制页开播';
  videoStream = stream;
  renderLiveMain();
}

/* ================= 摄像头画面：铺满画面图层 + 取景裁剪 =================
 * 画面不再是"主视频位里的一小块浮层"，而是**画面图层本身**：默认铺满整块画布
 * 当底图（object-fit: cover 按窗口比例裁切，永远不变形）。裁剪有两条路：
 *   · 拉画面图层四角的斜纹 —— 窗口比例变了，cover 自动按新比例重新裁；
 *   · 拖「✂ 取景」柄 —— 画面在窗口里平移（object-position），手工取景。
 * 取景位置记进舞台布局（main.px / main.py），控制页与独立输出窗口共用同一份；
 * 视频流始终是同一个 MediaStream，绝不二次 getUserMedia。
 */
function applyVideoCrop() {
  const video = $('stage-video');
  if (!video) return;
  const v = (stageLayout && stageLayout.main) || null;
  const preset = stageDefaults().main;
  const px = Number.isFinite(Number(v && v.px)) ? Number(v.px) : preset.px;
  const py = Number.isFinite(Number(v && v.py)) ? Number(v.py) : preset.py;
  video.style.objectPosition = px + '% ' + py + '%';
}

/** <video> 与画面图层显隐保持同步：视频没开时这一层只剩占位头像。 */
function syncVideoWrap() {
  const video = $('stage-video');
  const wrap = $('live-video-wrap');
  if (!wrap) return;
  wrap.hidden = !video || video.hidden;
}

/* ==========================================================================
   舞台布局：一块画布 + 三块图层
   --------------------------------------------------------------------------
   画布就是"观众看到的屏幕"（竖屏 9:16 / 横屏 16:9），三块图层都绝对定位在
   它上面，几何信息一律用百分比存，窗口大小、横竖屏、输出窗口全屏都不会错位：

       画面（main，最底层，默认铺满）
         └ 对话窗（caption，第二层，默认压在画布下沿）
             └ 图标（roster，最上层，竖屏靠右一列 / 横屏在顶部一行）

   位置/大小：拖 ✥ 移动、拉四角的斜纹缩放。画面还能拖 ✂ 取景平移（=裁剪）。
   单个图标可以脱离图标栏放到画布任意位置，并按自己的大小缩放。
   层号：z-index，图层条上用 ↑↓ 调，越大越靠前。
   跨窗口：控制页与独立输出窗口读同一份 localStorage（OBS 采集一致）。
   编辑开关：html.stage-free 只控制"露出抓手"，几何始终生效；关掉 = 锁住布局。
   ========================================================================== */
// 第五轮换了模型（单画布 + 三层叠加），旧的两份存档语义完全不同：
// 旧的编辑开关默认是关的（存量用户全是 '0'），旧的布局是"三块小窗口"的几何。
// 换新 key 让两边互不干扰，老用户进来看到的是新的默认构图。
const STAGE_FREE_KEY = 'pilotv-stage-edit';
const STAGE_LAYOUT_KEY = 'pilotv-stage-layout-v2';
const STAGE_LAYERS = ['main', 'caption', 'roster'];
const STAGE_LAYER_LABEL = { main: '画面', caption: '对话', roster: '图标' };
// 单个图标脱离图标栏后的最小宽度（占画布宽的百分比）。
const ICON_MIN_W = 4;
const ICON_FREE_Z = 7;

/** 常用构图（竖屏）：画面铺满当底图 → 对话窗压在下沿 → 图标靠右一列。 */
const STAGE_LAYOUT_DEFAULT_PORTRAIT = {
  main: { x: 0, y: 0, w: 100, h: 100, z: 1, px: 50, py: 50 },
  caption: { x: 3, y: 74, w: 94, h: 22, z: 2, px: 50, py: 50 },
  // 图标列给到 31%：29% 时列宽只有 86px，名字列被挤到 20 多像素、
  // 状态徽标（禁言/主持）也要折两行。31% 刚好让"头像 + 两三个字 + 两枚徽标"同排。
  roster: { x: 66, y: 3, w: 32, h: 70, z: 3, px: 50, py: 50 },
};
/** 常用构图（横屏）：画面铺满 → 对话窗在下沿 → 图标横排占满顶部一行。 */
const STAGE_LAYOUT_DEFAULT_LANDSCAPE = {
  main: { x: 0, y: 0, w: 100, h: 100, z: 1, px: 50, py: 50 },
  caption: { x: 4, y: 74, w: 92, h: 22, z: 2, px: 50, py: 50 },
  roster: { x: 2, y: 2, w: 96, h: 23, z: 3, px: 50, py: 50 },
};
// 老引用（默认=竖屏）；新代码一律用 stageDefaults() 取当前方向的那一套。
const STAGE_LAYOUT_DEFAULT = STAGE_LAYOUT_DEFAULT_PORTRAIT;

function stageDefaults() {
  return orientationMode === 'landscape'
    ? STAGE_LAYOUT_DEFAULT_LANDSCAPE
    : STAGE_LAYOUT_DEFAULT_PORTRAIT;
}

function readStageFree() {
  // 默认关（锁定）：控制页这块画布要和独立输出窗口看到的一致 —— 一进来就是
  // 干净画面，不该带着虚线框和抓手。要调构图再在「布局 → 布局编辑」里打开。
  try {
    const v = localStorage.getItem(STAGE_FREE_KEY);
    return v === '1';
  } catch (e) { return false; }
}

/* ---- 画面缩放（只影响控制页的预览，不影响 OBS 输出窗口）----
 * 1 = 适应窗口（默认）；>1 放大后由 #stage-scroll 滚动；<1 四周留白。
 * 输出窗口永远铺满整窗 —— OBS 的构图不能被这边随手试的比例改掉。
 */
const STAGE_ZOOM_KEY = 'pilotv-stage-zoom-v1';
const STAGE_ZOOM_LEVELS = [1, 1.25, 1.5, 0.75, 0.5];
let stageZoom = readStageZoom();

function readStageZoom() {
  try {
    const n = Number(localStorage.getItem(STAGE_ZOOM_KEY));
    return STAGE_ZOOM_LEVELS.includes(n) ? n : 1;
  } catch (e) { return 1; }
}

function applyStageZoom(value, options) {
  const opt = options || {};
  const n = Number(value);
  stageZoom = STAGE_ZOOM_LEVELS.includes(n) ? n : 1;
  const sel = $('stage-zoom');
  if (sel) sel.value = String(stageZoom);
  if (!outputMode) {
    try { localStorage.setItem(STAGE_ZOOM_KEY, String(stageZoom)); } catch (e) { /* 忽略 */ }
  }
  fitStage();
  if (!opt.silent) {
    setNotice(stageZoom === 1
      ? '画面缩放已回到「适应窗口」。'
      : `画面缩放 ${Math.round(stageZoom * 100)}%（只影响这块预览，OBS 输出仍是整窗铺满）。`);
  }
}

function clampPct(n, lo, hi) {
  return Math.max(lo, Math.min(hi, Number(n)));
}

function stageGeoKeys() { return ['x', 'y', 'w', 'h', 'z', 'px', 'py']; }

/** 读某个房间的舞台布局：默认构图 + 该房间存过的覆盖值（含自由图标位置）。 */
function readStageLayout(roomId) {
  const out = {};
  const preset = stageDefaults();
  for (const name of STAGE_LAYERS) out[name] = { ...preset[name] };
  out.icons = {};
  if (!roomId) return out;
  try {
    const raw = localStorage.getItem(STAGE_LAYOUT_KEY);
    const all = raw ? JSON.parse(raw) : null;
    const saved = all && all[roomId];
    if (saved && typeof saved === 'object') {
      for (const name of STAGE_LAYERS) {
        const v = saved[name];
        if (!v || typeof v !== 'object') continue;
        for (const k of stageGeoKeys()) {
          const n = Number(v[k]);
          if (Number.isFinite(n)) out[name][k] = n;
        }
        // 夹进合法范围：坏数据（手改 localStorage / 旧版本）不该把图层送到屏幕外。
        out[name].x = clampPct(out[name].x, 0, 100);
        out[name].y = clampPct(out[name].y, 0, 100);
        out[name].w = clampPct(out[name].w, 2, 100);
        out[name].h = clampPct(out[name].h, 2, 100);
        out[name].z = Math.max(0, Math.min(9, Math.round(out[name].z)));
        out[name].px = clampPct(out[name].px, 0, 100);
        out[name].py = clampPct(out[name].py, 0, 100);
      }
      const icons = saved.icons;
      if (icons && typeof icons === 'object') {
        for (const mid of Object.keys(icons)) {
          const v = icons[mid];
          if (!v || typeof v !== 'object') continue;
          out.icons[mid] = {
            x: clampPct(Number(v.x) || 0, 0, 100),
            y: clampPct(Number(v.y) || 0, 0, 100),
            w: clampPct(Number(v.w) || 12, ICON_MIN_W, 100),
            z: Math.max(0, Math.min(99, Math.round(Number(v.z) || ICON_FREE_Z))),
          };
        }
      }
    }
  } catch (e) { /* 坏数据用默认布局 */ }
  return out;
}

function saveStageLayout() {
  if (!room || !stageLayout) return;
  try {
    const raw = localStorage.getItem(STAGE_LAYOUT_KEY);
    const all = raw ? JSON.parse(raw) : null;
    const map = (all && typeof all === 'object') ? all : {};
    map[room] = stageLayout;
    localStorage.setItem(STAGE_LAYOUT_KEY, JSON.stringify(map));
  } catch (e) { /* 存不下不影响当前这轮显示 */ }
  notifyOutput({ stageLayout: true });
}

function layerEl(name) {
  return Array.from(document.querySelectorAll('#stage .stage-layer'))
    .find((n) => n.dataset.layer === name) || null;
}

/** 当前布局是否仍是"某个方向的默认构图"（没人拖动过）—— 横竖屏切换时用它决定
 *  要不要换成新方向的常用构图；拖过就尊重用户自己摆的位置。 */
function layoutIsDefault(layout, preset) {
  if (!layout) return true;
  if (layout.icons && Object.keys(layout.icons).length) return false;
  const num = (o, k, d) => (Number.isFinite(Number(o[k])) ? Number(o[k]) : d);
  return STAGE_LAYERS.every((name) => {
    const a = layout[name] || {};
    const b = preset[name];
    return ['x', 'y', 'w', 'h', 'z'].every((k) => Math.abs(num(a, k, 0) - num(b, k, 0)) < 0.5)
      && Math.abs(num(a, 'px', 50) - b.px) < 0.5
      && Math.abs(num(a, 'py', 50) - b.py) < 0.5;
  });
}

/** 单个图标脱离图标栏后的坐标表（member_id → {x,y,w,z}）。 */
function iconGeos() {
  if (!stageLayout) stageLayout = readStageLayout(room);
  if (!stageLayout.icons || typeof stageLayout.icons !== 'object') stageLayout.icons = {};
  return stageLayout.icons;
}

/** 把图标按存过的自由坐标放回画布；没有坐标的留在图标栏里按行/列排。 */
function applyIconLayout() {
  const host = $('stage-icons');
  const list = $('stage-roster-list');
  if (!host || !list) return;
  const map = iconGeos();
  for (const tile of Array.from(document.querySelectorAll('#stage .live-tile'))) {
    const mid = tile.dataset.memberId || '';
    const geo = mid ? map[mid] : null;
    if (geo) {
      if (tile.parentNode !== host) host.appendChild(tile);
      tile.classList.add('is-free');
      tile.style.left = clampPct(geo.x, 0, 100) + '%';
      tile.style.top = clampPct(geo.y, 0, 100) + '%';
      tile.style.width = clampPct(geo.w, ICON_MIN_W, 100) + '%';
      tile.style.zIndex = String(geo.z || ICON_FREE_Z);
    } else if (tile.parentNode !== list) {
      list.appendChild(tile);
      tile.classList.remove('is-free');
      tile.style.left = '';
      tile.style.top = '';
      tile.style.width = '';
      tile.style.zIndex = '';
    }
  }
}

/** 只写几何（拖动/缩放时每帧都要跑，别把图层条也一起重算）。 */
function applyLayerGeometry() {
  const layout = stageLayout || readStageLayout(room);
  for (const name of STAGE_LAYERS) {
    const node = layerEl(name);
    if (!node) continue;
    const v = layout[name] || stageDefaults()[name];
    node.style.left = v.x + '%';
    node.style.top = v.y + '%';
    node.style.width = v.w + '%';
    node.style.height = v.h + '%';
    node.style.zIndex = String(v.z);
    // 绝对定位后 right/bottom 会和 left/top 打架（两个都给会把宽度算成 0）。
    node.style.right = 'auto';
    node.style.bottom = 'auto';
  }
  applyVideoCrop();
  applyIconLayout();
}

function applyStageLayout() {
  if (!stageLayout) stageLayout = readStageLayout(room);
  applyLayerGeometry();
  renderLayerBar();
}

/** 图层条上的层号实时刷新。 */
function renderLayerBar() {
  const bar = $('stage-layerbar');
  if (!bar) return;
  for (const name of STAGE_LAYERS) {
    const cell = bar.querySelector('[data-layer-row="' + name + '"] .layerbar-z');
    if (!cell) continue;
    const v = (stageLayout && stageLayout[name]) || stageDefaults()[name];
    cell.textContent = '层 ' + v.z;
  }
}

function setLayerZ(name, dir) {
  if (!stageLayout) stageLayout = readStageLayout(room);
  const cur = stageLayout[name] || stageDefaults()[name];
  const target = Math.max(0, Math.min(9, cur.z + dir));
  if (target === cur.z) return;
  // 两个图层撞到同一个层号时把对方让开一格，否则"往上移"看起来毫无变化。
  for (const other of STAGE_LAYERS) {
    if (other === name) continue;
    const o = stageLayout[other];
    if (o && o.z === target) o.z = cur.z;
  }
  cur.z = target;
  applyStageLayout();
  saveStageLayout();
}

/** 横竖屏切换后，如果布局还是"另一个方向的默认构图"（没人拖过），就换成
 *  新方向的默认：竖屏图标靠右、横屏图标在顶部。拖过则原样保留。 */
function syncOrientationPreset() {
  if (!stageLayout) return;
  const otherPreset = orientationMode === 'landscape'
    ? STAGE_LAYOUT_DEFAULT_PORTRAIT : STAGE_LAYOUT_DEFAULT_LANDSCAPE;
  if (!layoutIsDefault(stageLayout, otherPreset)) return;
  stageLayout = readStageLayout(null);
  saveStageLayout();
  applyStageLayout();
}

/** 画布尺寸：按可用空间和播出比例（竖屏 9:16 / 横屏 16:9）算，宁可有留白，
 *  也不把画布拉变形 —— 输出窗口里的画面必须和控制页看到的比例一致。 */
/* 画布尺寸 = 宿主宽度 × 真实剩余高度。
 *
 * 原来高度写死 `innerHeight - 320`：那是给 PC 右栏量出来的经验值。
 * 手机上页头+输入框只有 200 出头 → 画布被白扣 100 多像素；平板横屏
 * 反而会超出视口。所以改成**实测**画布下面那几个块的高度。
 *
 * 三档策略（与 rooms.css 的断点一致）：
 *   PC/平板横屏：整块画布必须落在视口内（一眼看全）。
 *   平板竖屏：允许比视口高一点点（最多 1.15 倍），把宽度用起来。
 *   手机：铺满宽优先，最多 1.15 屏高（页面滚动）；横屏矮视口按 1 屏算。 */
function fitStage() {
  const stage = $('stage');
  if (!stage || outputMode) return;
  const host = stage.parentElement;   // #stage-scroll：整个预览区的占位容器
  // 面板还 hidden（刚进页面 / 还没选房间）时宽是 0：这时**不能**退回
  // window.innerWidth —— 那会把画布算得比右栏宽，直接盖到输入框上。
  // 用 rect（border-box）而不是 clientWidth：缩放 > 100% 时容器会出现横向
  // 滚动条，clientWidth 会跟着变，算出来的尺寸就会来回震荡。
  const availW = host ? Math.round(host.getBoundingClientRect().width) : 0;
  if (!availW) return;

  const compact = window.matchMedia('(max-width: 899px)').matches;
  const phone = window.matchMedia('(max-width: 600px)').matches;
  const shortViewport = window.innerHeight <= 500;
  const ratio = orientationMode === 'landscape' ? 16 / 9 : 9 / 16;
  const sr = stage.getBoundingClientRect();

  // 横屏矮视口是左右分栏（画布在左、输入框在右）。可用宽度**不用**在这里再扣
  // 输入框：容器（#stage-scroll）本身就是那个 flex 项，它的宽度已经是扣完的。
  // 再扣一次会把画布算成"容器宽 - 300"，844×390 下只剩 208px。
  const landscapeShort = window.matchMedia('(max-height: 500px) and (max-width: 899px)').matches;
  const availWEff = availW;
  const composer = $('send');

  // 画布下方还有：话筒提示 / 输入框。按 display 过滤，量真实高度；
  // 落在画布右侧的（左右分栏时）不算"下方"，只算和画布同列的。
  let below = 0;
  for (const el of [$('mic-hint'), composer]) {
    if (!el || getComputedStyle(el).display === 'none') continue;
    if (landscapeShort && el === composer) continue;  // 分栏：输入框在画布右边
    const r = el.getBoundingClientRect();
    if (r.left >= sr.right - 8) continue;        // 在画布右边
    if (r.top <= sr.top + 4) continue;           // 在画布上边
    below += r.height || 0;
  }
  below += 24;                                   // 画布上下留白
  const above = Math.max(0, sr.top);
  const availH = Math.max(180, window.innerHeight - above - below);

  let w = availWEff;
  let h = w / ratio;
  if (phone && !shortViewport) {
    h = Math.min(h, window.innerHeight * 1.15);
  } else if (compact) {
    // 平板竖屏：宁可小一点也不要被吸底输入框压住（横屏矮视口才允许一屏高）。
    h = Math.min(h, shortViewport ? Math.max(availH, window.innerHeight) : availH);
  } else if (h > availH) {
    h = availH;
  }
  w = h * ratio;
  // 缩放比例只作用于控制页这块预览（「布局 → 画面缩放」）：100% = 适应窗口。
  // 放大后由 #stage-scroll 滚动，不撑宽页面；输出窗口永远铺满窗口，不受影响。
  if (stageZoom !== 1) { w *= stageZoom; h *= stageZoom; }
  const wpx = Math.round(w) + 'px';
  const hpx = Math.round(h) + 'px';
  // 幂等：尺寸没变就别写内联样式，否则 ResizeObserver 会自己触发自己。
  if (stage.style.width === wpx && stage.style.height === hpx) return;
  stage.style.width = wpx;
  stage.style.height = hpx;
}

/** 合并到下一帧再算（一帧内多次布局变化只排一次）。 */
let fitPending = false;
function scheduleFit() {
  if (fitPending) return;
  fitPending = true;
  requestAnimationFrame(() => { fitPending = false; fitStage(); });
}

/** 视口变化（旋转、改窗口大小、手机地址栏收放）。 */
function onViewportChange() {
  // 手机弹软键盘会让 innerHeight 骤减：正在输入时别重排舞台（画面会跳）。
  const ae = document.activeElement;
  if (ae && ae.closest && ae.closest('.composer')) return;
  fitStage();
}

/* ---- 窄屏：房间列表抽屉（≤899px 才有意义，宽屏下按钮本身不显示）---- */
function setRoomsOpen(open) {
  const on = !!open;
  document.documentElement.classList.toggle('rooms-open', on);
  const btn = $('toggle-rooms');
  if (btn) btn.setAttribute('aria-expanded', String(on));
}

function initResponsive() {
  const btn = $('toggle-rooms');
  if (btn) {
    btn.addEventListener('click', () => {
      setRoomsOpen(!document.documentElement.classList.contains('rooms-open'));
    });
  }
  const scrim = $('rooms-scrim');
  if (scrim) scrim.addEventListener('click', () => setRoomsOpen(false));
  const closeBtn = $('close-rooms');
  if (closeBtn) closeBtn.addEventListener('click', () => setRoomsOpen(false));
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape'
        && document.documentElement.classList.contains('rooms-open')) {
      setRoomsOpen(false);
    }
  });
  window.addEventListener('resize', onViewportChange);
  window.addEventListener('orientationchange', onViewportChange);
  // 画布下面那几个块的高度是会变的：输入框随行数变高、话筒提示会冒出/收起。
  // 用 ResizeObserver 盯住它们，高度一确定就把画布重算一遍 ——
  // 否则"刷新前后画布尺寸不一样"（几何记不住）。
  if (typeof ResizeObserver !== 'undefined') {
    try {
      const ro = new ResizeObserver(scheduleFit);
      for (const sel of ['#room-detail', '#stage-scroll', '#send']) {
        const el = document.querySelector(sel);
        if (el) ro.observe(el);
      }
    } catch (e) { /* 老浏览器：只靠 resize 事件 */ }
  }
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', onViewportChange);
  }
  // 变宽到桌面档就把抽屉状态摘掉，否则再缩回来会"自己开着"。
  try {
    const mq = window.matchMedia('(min-width: 900px)');
    const onChange = () => {
      if (mq.matches) setRoomsOpen(false);
      fitStage();
    };
    if (mq.addEventListener) mq.addEventListener('change', onChange);
    else if (mq.addListener) mq.addListener(onChange);
  } catch (e) { /* 老浏览器：最多少这一层自动收抽屉 */ }
}

/** 复位成当前方向的常用构图（连同脱出图标栏的图标一起归位）。 */
function resetStageLayout() {
  if (!room) return;
  stageLayout = readStageLayout(null);
  applyStageLayout();
  renderLiveRail();
  applyIconLayout();
  saveStageLayout();
  setNotice('布局已复位：画面铺满 + 对话窗在下 + 图标靠边。');
}

/** 开 / 关布局编辑。关掉不会把图层弹回旧的网格，只是收起抓手、锁住拖动 ——
 *  直播时最怕手一抖把画面拖歪，所以需要一个"锁"。 */
function applyStageFree(on, options) {
  const opt = options || {};
  stageFree = !!on;
  const html = document.documentElement;
  // 输出窗口只显示画面：即使控制页开着布局编辑，也不能给它挂抓手。
  html.classList.toggle('stage-free', stageFree && !outputMode);
  if (!outputMode) {
    try { localStorage.setItem(STAGE_FREE_KEY, stageFree ? '1' : '0'); } catch (e) { /* 忽略 */ }
  }
  const tip = stageFree
    ? '布局编辑已开启：拖 ✥ 移动、拉四角缩放（画面还能拖 ✂ 取景裁剪、单个图标能拖到任意位置）'
    : '布局已锁定：点一下解锁，画面 / 对话窗 / 图标的拖动缩放才会响应';
  for (const btn of [$('toggle-free-layout'), $('stage-edit-settings')]) {
    if (!btn) continue;
    btn.setAttribute('aria-pressed', String(stageFree));
    btn.title = tip;
  }
  if (!stageLayout) stageLayout = readStageLayout(room);
  applyStageLayout();
  // 图层条已经搬进「设置 → 画面与舞台」：它是设置项，不再跟编辑开关一起隐现。
  const box = captionBox();
  setCaptionVisible(box ? box.children.length > 0 : false);
  notifyOutput({ stageFree: true });
  if (!opt.silent) {
    setNotice(stageFree
      ? '布局编辑已开启：拖 ✥ 移动、拉角缩放；画面可拖 ✂ 取景裁剪；图标可直接拖到任意位置。'
      : '布局已锁定：画面位置保持不变，不会再被误拖。');
  }
}

/** 三块图层的拖动 / 四角缩放 / 取景平移。只在编辑态生效。 */
function initLayerEditing() {
  const stage = $('stage');
  if (!stage) return;
  let drag = null; // {mode:'move'|'size'|'pan', name, corner, startX, startY, origin, rect}

  const begin = (event, name, mode, corner) => {
    if (!stageFree || outputMode) return;
    if (event.button !== undefined && event.button !== 0) return;
    if (!stageLayout) stageLayout = readStageLayout(room);
    const v = stageLayout[name];
    if (!v) return;
    drag = {
      mode, name, corner: corner || 'se',
      startX: event.clientX, startY: event.clientY,
      origin: { ...v },
      rect: stage.getBoundingClientRect(),
    };
    const node = layerEl(name);
    if (node) node.classList.add(mode === 'size' ? 'is-resizing' : 'is-dragging');
    try { event.currentTarget.setPointerCapture(event.pointerId); } catch (e) { /* 忽略 */ }
    event.preventDefault();
    event.stopPropagation();
  };

  stage.addEventListener('pointerdown', (event) => {
    const grip = event.target.closest('[data-layer-grip]');
    if (grip) { begin(event, grip.dataset.layerGrip, 'move'); return; }
    const pan = event.target.closest('[data-layer-pan]');
    if (pan) { begin(event, pan.dataset.layerPan, 'pan'); return; }
    const handle = event.target.closest('[data-layer-resize]');
    if (handle) {
      const raw = String(handle.dataset.layerResize || '');
      const parts = raw.split(':');
      begin(event, parts[0], 'size', parts[1] || 'se');
    }
  });

  stage.addEventListener('pointermove', (event) => {
    if (!drag || !drag.rect.width || !drag.rect.height) return;
    const v = stageLayout && stageLayout[drag.name];
    if (!v) return;
    const dx = (event.clientX - drag.startX) / drag.rect.width * 100;
    const dy = (event.clientY - drag.startY) / drag.rect.height * 100;
    const o = drag.origin;
    if (drag.mode === 'move') {
      // 允许图层移出去一半：画面靠边裁切是正常构图（"把窗口挪到角落再裁"），
      // 但别让它整块跑没 —— 至少一半还在画布里，随时能拖回来。
      v.x = clampPct(o.x + dx, -(v.w * 0.5), 100 - v.w * 0.5);
      v.y = clampPct(o.y + dy, -(v.h * 0.5), 100 - v.h * 0.5);
    } else if (drag.mode === 'pan') {
      // 抓画面：鼠标往右拖 = 画面跟着往右走 = 取景往左移（object-position 变小）。
      v.px = clampPct((Number.isFinite(o.px) ? o.px : 50) - dx, 0, 100);
      v.py = clampPct((Number.isFinite(o.py) ? o.py : 50) - dy, 0, 100);
    } else {
      // 四个角：se 只改宽高；sw/ne/nw 反过来把左上角的 x/y 一起推着走。
      const fromLeft = (drag.corner === 'nw' || drag.corner === 'sw');
      const fromTop = (drag.corner === 'nw' || drag.corner === 'ne');
      if (fromLeft) {
        const w = clampPct(o.w - dx, 6, o.x + o.w);
        v.x = o.x + (o.w - w);
        v.w = w;
      } else {
        v.w = clampPct(o.w + dx, 6, 100 - o.x);
      }
      if (fromTop) {
        const h = clampPct(o.h - dy, 6, o.y + o.h);
        v.y = o.y + (o.h - h);
        v.h = h;
      } else {
        v.h = clampPct(o.h + dy, 6, 100 - o.y);
      }
    }
    applyLayerGeometry();
  });

  const end = (event) => {
    if (!drag) return;
    const node = layerEl(drag.name);
    if (node) node.classList.remove('is-dragging', 'is-resizing');
    try { event.currentTarget.releasePointerCapture(event.pointerId); } catch (e) { /* 忽略 */ }
    drag = null;
    saveStageLayout();
  };
  stage.addEventListener('pointerup', end);
  stage.addEventListener('pointercancel', end);

  const bar = $('stage-layerbar');
  if (bar) {
    bar.addEventListener('click', (event) => {
      const zBtn = event.target.closest('[data-layer-z]');
      if (zBtn) {
        setLayerZ(zBtn.dataset.layerZ, Number(zBtn.dataset.dir) || 0);
        return;
      }
      if (event.target.closest('#layer-reset')) resetStageLayout();
    });
  }
}

/** 单个图标：拖头像就把它放到画布任意位置，拉右下角改大小（字号/头像一起缩放）。 */
let suppressIconClick = false;
function initIconEditing() {
  const stage = $('stage');
  if (!stage) return;
  let drag = null;

  const stop = () => {
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
  };

  const onMove = (event) => {
    if (!drag || !drag.rect.width || !drag.rect.height) return;
    const dx = (event.clientX - drag.startX) / drag.rect.width * 100;
    const dy = (event.clientY - drag.startY) / drag.rect.height * 100;
    if (!drag.moved) {
      if (Math.abs(dx) < 0.4 && Math.abs(dy) < 0.4) return;
      drag.moved = true;
      iconGeos()[drag.mid] = { ...drag.origin };
      applyIconLayout();
    }
    const geo = iconGeos()[drag.mid];
    if (!geo) return;
    if (drag.mode === 'size') {
      geo.w = clampPct(drag.origin.w + dx, ICON_MIN_W, 100 - geo.x);
    } else {
      geo.x = clampPct(drag.origin.x + dx, 0, 100 - geo.w);
      // 高度是内容撑出来的：用拖动前量到的百分比夹住底边，别让图标跑出画布。
      geo.y = clampPct(drag.origin.y + dy, 0, Math.max(0, 100 - drag.hPct));
    }
    applyIconLayout();
  };

  const onUp = () => {
    if (!drag) return;
    const moved = drag.moved;
    drag = null;
    stop();
    if (moved) {
      saveStageLayout();
      // 拖完浏览器还会补一次 click：拦掉它，别把"移动图标"误当成"点名发言"。
      suppressIconClick = true;
      setTimeout(() => { suppressIconClick = false; }, 0);
    }
  };

  stage.addEventListener('pointerdown', (event) => {
    if (!stageFree || outputMode) return;
    if (event.button !== undefined && event.button !== 0) return;
    const tile = event.target.closest('#stage .live-tile');
    if (!tile) return;
    const mid = tile.dataset.memberId || '';
    if (!mid) return;
    // 禁言 / 主位按钮是独立动作，不参与拖动。
    if (event.target.closest('.tile-actions')) return;
    const rect = stage.getBoundingClientRect();
    const tr = tile.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const isResize = !!event.target.closest('#stage-icons .layer-resize');
    const geo = iconGeos()[mid] || {
      x: (tr.left - rect.left) / rect.width * 100,
      y: (tr.top - rect.top) / rect.height * 100,
      w: tr.width / rect.width * 100,
      z: ICON_FREE_Z,
    };
    drag = {
      mid, mode: isResize ? 'size' : 'move',
      startX: event.clientX, startY: event.clientY,
      origin: { ...geo }, rect,
      hPct: tr.height / rect.height * 100,
      moved: false,
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  });

  // 拖动结束后的那次 click 要吞掉（捕获阶段拦，按钮上的 onclick 就不会触发）。
  stage.addEventListener('click', (event) => {
    if (!suppressIconClick) return;
    suppressIconClick = false;
    if (!event.target.closest('#stage .live-tile')) return;
    event.stopPropagation();
    event.preventDefault();
  }, true);
}

/** 输出窗口 / 另一个页签改了布局：storage 与 postMessage 两条路都收。 */
function syncStageFromStorage() {
  const wasFree = stageFree;
  stageFree = readStageFree();
  stageLayout = readStageLayout(room);
  applyStageZoom(stageZoom, { silent: true });
  document.documentElement.classList.toggle('stage-free', stageFree && !outputMode);
  const tip = stageFree
    ? '布局编辑已开启：拖 ✥ 移动、拉四角缩放（画面还能拖 ✂ 取景裁剪、单个图标能拖到任意位置）'
    : '布局已锁定：点一下解锁，画面 / 对话窗 / 图标的拖动缩放才会响应';
  for (const btn of [$('toggle-free-layout'), $('stage-edit-settings')]) {
    if (!btn) continue;
    btn.setAttribute('aria-pressed', String(stageFree));
    btn.title = tip;
  }
  applyStageLayout();
  if (wasFree !== stageFree) setCaptionVisible(captionBox() ? captionBox().children.length > 0 : false);
}

/** 输出窗口里的全屏：顶层窗口，可以稳稳地请求整窗全屏。 */
function toggleOutputFullscreen() {
  if (document.fullscreenElement) { document.exitFullscreen().catch(() => {}); return; }
  const root = document.documentElement;
  if (!root.requestFullscreen) { setNotice('这个浏览器不支持全屏，请按 F11'); return; }
  root.requestFullscreen().catch(() => setNotice('浏览器拒绝了全屏，请按 F11'));
}
document.addEventListener('fullscreenchange', () => {
  if (!outputMode) return;
  outputFullscreen = !!document.fullscreenElement;
  const btn = $('output-fullscreen');
  if (btn) btn.textContent = outputFullscreen ? '⛶ 退出全屏' : '⛶ 全屏';
});
/** 视频设备列表：采集卡与摄像头都是 videoinput，这里不做区分，让用户自己选。
 *
 *  顺序是硬要求：先在设置里选设备 → 主界面的 🎥 视频开关只是"启用"。
 *  所以这里**绝不**默认选第一台 —— 有采集卡 + 双摄像头时默认设备往往是
 *  笔记本自带摄像头，主持人以为开了采集卡，OBS 里却是另一路画面。
 *  没选（或选的设备拔掉了）就保持占位项，startVideo() 会拦住并说清楚。
 */
const VIDEO_DEVICE_KEY = 'pilotv-video-device-v1';

function videoDeviceStorageKey() {
  return VIDEO_DEVICE_KEY + (room ? ':' + room : '');
}

function savedVideoDeviceId() {
  try { return localStorage.getItem(videoDeviceStorageKey()) || ''; } catch (e) { return ''; }
}

function rememberVideoDevice(deviceId) {
  try {
    if (deviceId) localStorage.setItem(videoDeviceStorageKey(), deviceId);
    else localStorage.removeItem(videoDeviceStorageKey());
  } catch (e) { /* 隐私模式：只影响下次自动带出 */ }
}

async function loadVideoDevices() {
  const sel = $('video-device');
  if (!sel || !navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
  let devices = [];
  try { devices = await navigator.mediaDevices.enumerateDevices(); } catch (e) { return; }
  const cams = devices.filter((d) => d.kind === 'videoinput' && d.deviceId);
  sel.replaceChildren();
  const placeholder = el('option');
  placeholder.value = '';
  placeholder.textContent = cams.length ? '请选择摄像头 / 采集卡…' : '没有可用的视频设备';
  sel.appendChild(placeholder);
  if (!cams.length) {
    sel.disabled = true;
    if (videoDeviceId) { videoDeviceId = ''; rememberVideoDevice(''); }
    return;
  }
  sel.disabled = false;
  for (const d of cams) {
    const opt = el('option');
    opt.value = d.deviceId;
    opt.textContent = d.label || `视频设备 ${sel.options.length}`;
    sel.appendChild(opt);
  }
  // 只带出上次明确选过、且现在还插着的设备；否则停在占位项等用户选。
  const saved = savedVideoDeviceId();
  const wanted = videoDeviceId || saved;
  videoDeviceId = cams.some((d) => d.deviceId === wanted) ? wanted : '';
  if (!wanted || !videoDeviceId) rememberVideoDevice('');
  sel.value = videoDeviceId;
}

function setVideoSwitch(on) {
  const btn = $('toggle-video');
  if (btn) btn.setAttribute('aria-pressed', String(!!on));
}

function stopVideo() {
  if (videoStream) {
    for (const track of videoStream.getTracks()) {
      try { track.stop(); } catch (e) { /* 忽略 */ }
    }
    videoStream = null;
  }
  const video = $('stage-video');
  if (video) {
    video.srcObject = null;
    video.hidden = true;
    syncVideoWrap();
  }
  const state = $('stage-media-state');
  if (state) state.textContent = '未连接';
  setVideoSwitch(false);
  syncStageMenuChecks();
  // 视频位退回"头像占位"：直播舞台上空的 <video> 就是一块黑，看着像坏了。
  renderLiveMain();
  notifyOutput();
}

async function startVideo() {
  const video = $('stage-video');
  const state = $('stage-media-state');
  if (!video) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showError(new Error('这个浏览器不支持视频采集（需要 getUserMedia）'));
    return;
  }
  // 开视频前先确认设备：没选 / 选的采集卡已拔掉都直接拦住。
  // 绝不再退回 video:true —— 浏览器挑的"默认摄像头"通常不是主持人要的那一路。
  await loadVideoDevices();
  if (!videoDeviceId) {
    setVideoSwitch(false);
    setNotice('请先到「设置 → 主持人 → 摄像头 / 采集卡」选定视频设备，再打开视频。');
    return;
  }
  stopVideo();
  const constraints = {
    video: { deviceId: { exact: videoDeviceId } },
    audio: false,
  };
  try {
    videoStream = await navigator.mediaDevices.getUserMedia(constraints);
  } catch (err) {
    // 采集卡被 OBS / 会议软件独占时也走这里：如实报错，不要假装开着。
    showError(new Error('拿不到视频画面：' + ((err && err.message) || err)));
    if (state) state.textContent = '未连接';
    setVideoSwitch(false);
    return;
  }
  video.srcObject = videoStream;
  // 显式取消 hidden：<video> 在 HTML 里默认 hidden，靠 renderLiveMain 也能开，
  // 但两条路径都保证"开了摄像头就一定看得到画面"。
  video.hidden = false;
  syncVideoWrap();
  try { await video.play(); } catch (e) { /* 静音自动播放被拦不致命 */ }
  if (state) state.textContent = '画面已连接';
  setVideoSwitch(true);
  syncStageMenuChecks();
  renderLiveMain();
  // 输出窗口用的是同一个流的引用，开播后推它重新接一次。
  notifyOutput();
  try { await loadVideoDevices(); } catch (e) { /* 设备列表是增强信息 */ }
}

/** 语音开关：关掉 = 文字聊天室。
 *  两端一起改：本页不再渲染/自动播音频，后端也不再为总结合成 TTS。
 *  失败要把界面状态回滚，否则按钮显示"关"，后端却还在合成。
 */
async function setVoiceEnabled(on) {
  const next = !!on;
  const prev = voiceEnabled;
  voiceEnabled = next;
  autoplayAgent = next;
  const btn = $('toggle-voice');
  if (btn) btn.setAttribute('aria-pressed', String(next));
  syncStageMenuChecks();
  if (!next) {
    // 关掉语音 = 立刻闭嘴，并把还没播的排队一起丢掉（不留一串"等会儿还会响"）
    voiceQueue = [];
    stopVoice();
  }
  if (!room) { await loadTranscript(); return; }
  try {
    await api('/' + encodeURIComponent(room), {
      method: 'PATCH', body: { voice_enabled: next ? 1 : 0 },
    });
    if (roomData) roomData.voice_enabled = next ? 1 : 0;
  } catch (err) {
    voiceEnabled = prev;
    autoplayAgent = prev;
    if (btn) btn.setAttribute('aria-pressed', String(prev));
    syncStageMenuChecks();
    showError(err);
    return;
  }
  await loadTranscript();
  // 声音在输出窗口放：开关变化必须立刻告诉它（否则它还在按旧状态播/不播）。
  notifyOutput({ voice: next });
}

/** 从 URL 读初始形态，返回 URL 指定的房间 id（没有就 null）。 */
function initStageMode() {
  const q = new URLSearchParams(location.search);
  embedMode = q.get('embed') === '1';
  if (embedMode) document.body.classList.add('embed');
  outputMode = q.get('output') === '1';
  if (outputMode) document.body.classList.add('output');
  if (q.get('transparent') === '1') applyTransparent(true);
  if (q.get('followbg') === '1') applyFollowBg(true);
  return (q.get('room') || '').trim() || null;
}

// 跨窗口消息：同源双校验（父页 iframe 的设置抽屉 + 控制页→输出窗口的同步）。
window.addEventListener('message', (event) => {
  if (event.origin !== location.origin) return;
  const data = event.data || {};
  if (data.type === 'pilotv-room-open-settings') setSettingsOpen(true);
  else if (data.type === 'pilotv-room-close-settings') setSettingsOpen(false);
  else if (data.type === 'pilotv-output-sync' && outputMode) {
    // 控制页切了房间：输出窗口跟着切，视频流也重新接一次。
    if (data.room && data.room !== room) select(data.room).catch(showError);
    syncOutputVideo();
    // 队列是控制页刚改的：storage 事件可能晚一拍，这里主动读一次。
    if (data.speech) syncSpeechFromStorage();
    // 语音开关也归控制页管（声音由本窗口放，但开/关是控制页的决定）。
    if (typeof data.voice === 'boolean' && data.voice !== voiceEnabled) {
      voiceEnabled = data.voice;
      autoplayAgent = data.voice;
      if (!voiceEnabled) { voiceQueue = []; stopVoice(); }
    }
    // 话筒输入提示：VAD 只在控制页跑，输出窗口靠这条消息点亮「正在发言」。
    if (typeof data.micLive === 'boolean') applyMicLive(data.micLive, data.micLevel);
    // 舞台布局：三块图层的位置/大小/层号 + 画面取景（控制页拖完立刻推过来）。
    if (data.stageLayout || data.stageFree) syncStageFromStorage();
  }
});

// 同源窗口间 localStorage 改动会触发 storage 事件：主位/横竖屏/主题在这边自动跟随。
window.addEventListener('storage', (event) => {
  if (event.origin !== location.origin) return;
  // 舞台布局：编辑开关 + 三块图层的几何信息（含画面取景）。
  if (event.key === STAGE_FREE_KEY || event.key === STAGE_LAYOUT_KEY) {
    syncStageFromStorage();
    return;
  }
  // 主持人画面图：另一个窗口换了图，这边立刻跟着换（输出窗口尤其重要）。
  if (event.key === HOST_IMAGE_KEY) { renderLiveMain(); return; }
  if (!outputMode) return;
  if (event.key === SPEECH_QUEUE_KEY) { syncSpeechFromStorage(); return; }
  if (event.key === 'pilotv-room-pin' && room) {
    pinnedMemberId = loadPin(room);
    renderLiveMain(); renderLiveRail();
  } else if (event.key === 'pilotv-room-orientation') {
    initOrientation();
  } else if (event.key === 'pilotv-room-theme' && event.newValue) {
    applyTheme(event.newValue);
  }
});

let room = null;          // 当前房间 id
let roomData = null;      // 当前房间对象（含 speak_order/cursor/state/awaiting_*）
let members = [];         // 当前房间成员
let recentDeliveries = [];// 当前房间投递记录（判断 skipped/failed 状态）
let stream = null;        // SSE
let revision = 0;         // 切房间时自增，丢弃过期的异步结果
let refreshing = false;
let refreshQueued = false; // 刷新中又来了刷新请求：本轮结束后补跑一次，不丢消息
let pendingSend = null;   // 同一条消息重试时复用同一个幂等键
let recorder = null;      // MediaRecorder（录音中）
let recorderChunks = [];  // 录音分片
let autoplayAgent = true; // agent 发言是否自动播放（由「语音」开关驱动）
let enginesLoaded = false;
// ---- v3 舞台模式状态 ----
let voiceEnabled = true;  // 房间级语音开关（与后端 rooms.voice_enabled 同步）
let embedMode = false;    // ?embed=1：被主界面 iframe 嵌入
let outputMode = false;   // ?output=1：独立直播输出窗口（给 OBS 采集，无聊天/控制条）
let videoStream = null;   // 摄像头/采集卡 MediaStream
                          // 输出窗口里它直接引用控制页的同一个流（见 syncOutputVideo）
let videoDeviceId = '';   // 选中的 videoinput deviceId
let transparentMode = false; // ?transparent=1 或开关：文字层透明，用于叠加
let settingsOpen = false; // 房间设置抽屉
// 直播舞台：主视频位钉在谁身上（null = 主持人）。按房间记在 localStorage。
let pinnedMemberId = null;
// 横屏 / 竖屏（只影响布局，不影响投递语义）。默认竖屏。
let orientationMode = 'portrait';
// 输出窗口全屏态：只影响输出窗口按钮文案。
let outputFullscreen = false;
// ---- 界面调整（下拉整合 + 外部音源）----
let followBgMode = false;      // 跟随背景：视频铺满舞台作底图，文字浮其上
let voiceSourceMode = 'host';  // 发言身份：'host' 或外部音源成员的 member_id
let audioInputDeviceId = '';   // 当前发言身份绑定的音频输入设备（线路/虚拟声卡）
// 成员编辑态：非 null 时成员表单变成"改这个角色"，提交走 PATCH 而非 POST。
let editingMemberId = null;
// 被主持人打断的成员：本轮不再自动播它的音频（"本轮"边界 = 换人发言）。
// 服务端已合成的音频文件保留，只是不自动播 —— 用户还能手动点播放器。
const suppressedAutoplay = new Set();

/* ---- 语音播放：全页面只有一个播放器，按发言顺序逐条播 ----
 * 旧实现是"每条消息各带一个 <audio> 并各自自动播放"，两个后果都很难受：
 *   1) 转录每刷新一次（loadTranscript 重建 DOM）就把所有音频从头再播一遍
 *      → 同一句被反复念，听起来像"循环阅读"；
 *   2) 几条 agent 语音几乎同时到达 → 多个声音叠在一起，彻底乱套。
 * 现在只有一个 <audio>：按 seq 排队、一条播完才播下一条、每个 seq 只播一次；
 * 进房间时的历史消息一律不自动补播（那是"回放"，不是"发言"）。 */
const voiceDone = new Set();   // 已播/已放弃的 seq：同一条永不重播
let voiceAudio = null;         // 唯一的播放器
let voiceQueue = [];           // [{ seq, mid, url }]
let voicePlaying = null;       // 正在播的那一条
let voiceBaseline = 0;         // 进房间时的最大 seq：<= 它的一律不自动播
let voicePriming = false;      // 首次拉转录（历史）阶段：只记基线，不排队

function ensureVoiceAudio() {
  if (voiceAudio) return voiceAudio;
  voiceAudio = document.createElement('audio');
  voiceAudio.preload = 'auto';
  voiceAudio.id = 'room-voice';
  document.body.appendChild(voiceAudio);
  voiceAudio.addEventListener('ended', () => { voicePlaying = null; pumpVoice(); });
  voiceAudio.addEventListener('error', () => {
    // 文件坏了/被删了：跳过这条，别把队列堵死（也绝不重试 —— 重试就是"循环念"）
    voicePlaying = null;
    pumpVoice();
  });
  return voiceAudio;
}

/* ---- 主持人的「随口附和」----
 * 后端 room_orchestrator._is_casual_ack 用同一套判据决定"这句不打断"。
 * 前端必须同步一份：否则主持人"嗯"一声，后端没打断，这边却照样把
 * 正在播的 agent 语音掐掉 —— 观众听到的就是话说到一半被切断。
 * 判据（与后端一比一）：去标点后 ≤16 字；剔除应和词后只剩语气助词；
 * 剩下部分一旦含"停/换/继续/你/说/讲/先/等"就一律不算附和。 */
const ACK_WORDS = ['原来如此', '太棒了', '说得对', '有道理', '有意思', '好的', '好滴',
  '好啊', '好吧', '行的', '行吧', '可以啊', '确实', '没错', '同意', '赞同', '收到',
  '明白', '了解', '厉害', '漂亮', '不错', '真好', '挺好', '精彩', '嗯', '恩', '对',
  '是', '好', '行', '可以', '哈哈', '哈', '呵', '赞', '牛', '棒',
  'okay', 'ok', 'yes', 'nice', 'good'];
const ACK_FILLERS = new Set('我也这那个句话真的很挺就太啊呀哦喔的了吧呢么嘛觉得都'.split(''));
const ACK_DIRECTIVE = /(停|打断|下一位|下一个|继续|换|你|说|讲|先|等|来吧|接)/;

function isCasualAck(text) {
  const norm = String(text || '')
    .replace(/[\s，。！？、,.!?~～…—\-"'“”‘’（）()\[\]]+/g, '')
    .toLowerCase();
  if (!norm || norm.length > 16) return false;
  let rest = norm;
  for (const w of ACK_WORDS.slice().sort((a, b) => b.length - a.length)) {
    if (w && rest.includes(w)) rest = rest.split(w).join('');
  }
  if (!rest) return true;
  if (ACK_DIRECTIVE.test(rest)) return false;
  return Array.from(rest).every((ch) => ACK_FILLERS.has(ch));
}

function voicePlayable() {
  // ★ 声音只在「输出窗口」放（?output=1，那是拖进 OBS 的那个源）。
  //   控制页不再发声：两边都放就是双份声音/回声，而且控制页里主持人自己
  //   说话时会被自己的 agent 声音盖住，根本没法导播。
  return voiceEnabled && autoplayAgent && outputMode;
}

/* 浏览器的自动播放策略可能拦住"没有用户手势就出声"。
   OBS 的 CEF 默认放行（--autoplay-policy=no-user-gesture-required），
   但用普通浏览器窗口预览时会被拦：把这条放回队头，等第一次点击/按键再放，
   期间绝不空转重试（空转重试就会变成用户抱怨的"循环念"）。 */
let voiceBlocked = false;

function unblockVoice() {
  voiceBlocked = false;
  document.removeEventListener('pointerdown', unblockVoice, true);
  document.removeEventListener('keydown', unblockVoice, true);
  pumpVoice();
}

function markVoiceBlocked() {
  if (voiceBlocked) return;
  voiceBlocked = true;
  document.addEventListener('pointerdown', unblockVoice, true);
  document.addEventListener('keydown', unblockVoice, true);
}

function pumpVoice() {
  if (voicePlaying || voiceBlocked) return;
  if (!voicePlayable()) { voiceQueue = []; return; }
  const item = voiceQueue.shift();
  if (!item) return;
  const a = ensureVoiceAudio();
  voicePlaying = item;
  voiceDone.add(item.seq);
  try { a.src = item.url; } catch (e) { voicePlaying = null; return; }
  a.play().catch((err) => {
    // 没播成：撤销"已播"标记（否则这条永远哑了）。
    voicePlaying = null;
    voiceDone.delete(item.seq);
    if (err && err.name === 'NotAllowedError') {
      // 只有"自动播放被策略拦"才值得等用户手势：把这条放回队头，别空转重试。
      if (!voiceQueue.some((q) => q.seq === item.seq)) voiceQueue.unshift(item);
      markVoiceBlocked();
      return;
    }
    // 其余（文件坏了 / 格式不支持 / 被 pause 打断）直接跳过，不重试 —— 重试就是"循环念"。
    pumpVoice();
  });
}

/** 把一条消息排进语音队列：同一条只排一次，历史消息不排。 */
function enqueueVoice(m) {
  if (!m || !m.audio_path || !voicePlayable()) return;
  const seq = Number(m.seq);
  if (!Number.isFinite(seq) || seq <= voiceBaseline) return;
  if (voiceDone.has(seq)) return;
  if (voicePlaying && voicePlaying.seq === seq) return;
  if (voiceQueue.some((q) => q.seq === seq)) return;
  if (m.member_id && suppressedAutoplay.has(m.member_id)) return;
  voiceQueue.push({ seq, mid: m.member_id || '', url: m.audio_path });
  // 严格按发言顺序：重连补拉时后到的消息可能 seq 更小，插到正确的位置。
  voiceQueue.sort((a, b) => a.seq - b.seq);
  pumpVoice();
}

/** 转录刷新后对账：首次只记基线（历史不补播），之后把新消息排进队列。 */
function syncVoiceQueue(all) {
  const list = Array.isArray(all) ? all : [];
  const maxSeq = list.reduce((mx, m) => Math.max(mx, Number(m.seq) || 0), 0);
  if (voicePriming) {
    voiceBaseline = maxSeq;
    voicePriming = false;
    return;
  }
  for (const m of list) enqueueVoice(m);
}

/** 停掉某个成员正在播的语音（主持人插话 / 被打断）。mid 为空 = 全停。
 *  全停时连队列一起清：否则"停"完会立刻把下一条念出来，等于没停。 */
function stopVoice(mid) {
  if (mid) voiceQueue = voiceQueue.filter((q) => q.mid !== mid);
  else voiceQueue = [];
  if (voicePlaying && (!mid || voicePlaying.mid === mid)) {
    if (voiceAudio) {
      try { voiceAudio.pause(); voiceAudio.currentTime = 0; } catch (e) { /* 忽略 */ }
    }
    voicePlaying = null;
  }
  pumpVoice();
}

/** 换房间：清空队列、重置基线（这一间的历史一条都不补播）。 */
function resetVoice() {
  voiceQueue = [];
  voicePlaying = null;
  voiceDone.clear();
  voicePriming = true;
  voiceBlocked = false;
  if (voiceAudio) {
    try { voiceAudio.pause(); voiceAudio.removeAttribute('src'); } catch (e) { /* 忽略 */ }
  }
}

/* ---- 点名发言队列（点头像 = 点名）----
 * 对话框里不再列"可寻址"清单：主屏幕上任意一个 agent 头像点一下就是要求他
 * 发言；连点多个按点击先后排队，前一位回写完才轮到下一位。队列状态写到
 * localStorage，独立输出窗口读它显示"等待发言"，两个窗口画面保持一致。
 * 只有控制页驱动队列（outputMode 只读展示），避免两个窗口同时发消息。 */
const SPEECH_QUEUE_KEY = 'pilotv-room-speech-queue';
let speechQueue = [];          // [{ memberId, text }] 按点击顺序
let speechActiveId = '';       // 已发出、正等回写的成员
let speechAwaitingSeen = false;// 后端确实进入过 awaiting（防止没接管就跳下一位）
let speechActiveSince = 0;
let speechSending = false;     // pump 防重入
let speechCancelling = false;  // 「再点一次取消发言」防重入（打断请求在飞）
let lastSpeechText = '';       // 连点多个头像时复用同一段当前输入

// 舞台布局：一块画布上三块图层（画面 / 对话窗 / 图标）各自的位置、大小、层号，
// 外加画面取景（px/py）和自由图标坐标（icons）。按房间存 localStorage，
// 控制页与独立输出窗口同源共享（storage + postMessage）。
// stageFree = 布局编辑开关（默认锁定，主界面和 OBS 输出窗口看到的是同一块干净画面）。
let stageFree = false;
let stageLayout = null;         // { main:{x,y,w,h,z,px,py}, caption:{...}, roster:{...}, icons:{mid:{x,y,w,z}} }

let errorTimer = null;
/** 错误横幅：fixed 浮层会盖住右上角的按钮，所以点一下或 12 秒后自动收起。
 *  和 #notice 一样可自动消失，只是留得更久一点（错误比引导更值得看完）。 */
function showError(err) {
  const box = $('error');
  if (errorTimer) { clearTimeout(errorTimer); errorTimer = null; }
  const text = String((err && err.message) || err || '');
  if (!text) { box.hidden = true; box.textContent = ''; return; }
  box.hidden = false;
  box.textContent = text;
  errorTimer = setTimeout(() => {
    box.hidden = true;
    box.textContent = '';
    errorTimer = null;
  }, 12000);
}

function clearError() { showError(''); }
// 点横幅本身立刻关掉（它挡住了下面的按钮，用户得能一键让开）。
if (typeof document !== 'undefined' && document.addEventListener) {
  document.addEventListener('DOMContentLoaded', () => {
    const box = $('error');
    if (box) {
      box.title = '点一下关闭';
      box.addEventListener('click', clearError);
    }
  });
}

let noticeTimer = null;
/** 引导提示（绿色，会自动消失）。
 *  和 showError 分开：#error 是"你得先处理这个"，#notice 是"接下来做这一步"。
 *  8 秒够读完一行，又不至于长期占版面。
 */
function setNotice(text) {
  const box = $('notice');
  if (!box) return;
  if (noticeTimer) { clearTimeout(noticeTimer); noticeTimer = null; }
  if (!text) { box.hidden = true; box.textContent = ''; return; }
  box.hidden = false;
  box.textContent = text;
  noticeTimer = setTimeout(() => {
    box.hidden = true;
    box.textContent = '';
    noticeTimer = null;
  }, 8000);
}

/* 后端错误码 → 一句人话。
 * 为什么要有这张表：房间 API 的 409 会带着结构化 body（{"error":..., "code":...}），
 * 直接把 body 拼进横幅等于让用户读 JSON —— 他们只会以为页面坏了。
 * 表里没有的 code 就退回 body 里的中文 error 字段（后端文案本身就是中文），
 * 再没有就只报一个 HTTP 状态码，绝不把原始 JSON 摆到界面上。
 */
const ROOM_ERROR_TEXT = {
  'host-mic-muted': '话筒已静音：开启话筒后才能发言',
  'speak-all-muted': '顺序表里剩下的人都被禁言了：先解除禁言，或调整发言顺序',
  'speak-order-empty': '发言顺序还是空的：先把角色加入发言顺序，再点「下一位」',
  'speak-order-not-model': '顺序表里只剩下话筒/外部音源成员：这类成员要本人出声，不能由模型代发',
  'speak-budget-exhausted': '房间的自动投递次数已用完：请新建房间，或把路由策略改成 off',
  'speak-round-done': '本轮已结束，请点「再来一轮」',
  'speak-busy': '已有成员正在发言：先「打断」或「跳过」，再换人',
  'speak-not-awaiting': '当前没有正在发言的成员',
  'room-policy-off': '房间路由策略是 off：不自动投递，先把策略切回 rollcall',
  'orchestrator-disabled': '房间编排器未启用（PILOTV_ROOM_ORCHESTRATOR），无法推进发言',
  'asr-format-unsupported': '这段录音的格式转写引擎读不了（只支持 wav/mp3/flac）。页面本应已转成 WAV；若反复出现，请换浏览器或改用文字输入',
};

/** 把一次失败的响应翻成用户看得懂的一句话；**任何情况下都不返回 JSON 原文**。 */
function roomErrorText(status, body) {
  const code = (body && typeof body === 'object' && body.code) ? String(body.code) : '';
  if (code && ROOM_ERROR_TEXT[code]) return ROOM_ERROR_TEXT[code];
  const detail = (body && typeof body === 'object')
    ? String(body.error || body.message || '').trim() : '';
  // 后端的中文 error 可以直接用；但万一上游塞回来的是 JSON 串（老网关原样转发
  // body 的情况），也不能把 {"..."} 摆到用户面前。
  if (detail && !detail.startsWith('{') && !detail.startsWith('[')) return detail;
  if (status === 401 || status === 403) {
    return '未通过鉴权：请在 PilotV 里登录后再打开本页（回环直连时需要带令牌）。';
  }
  return status ? `请求失败（HTTP ${status}）：服务端没有给出可读的原因`
    : '请求失败：网络中断或服务端没有响应';
}

async function api(path, options) {
  const opt = options || {};
  const init = {
    method: opt.method || 'GET',
    credentials: 'same-origin',
    headers: {},
    cache: 'no-store',
  };
  if (opt.body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(opt.body);
  }
  if (opt.token) init.headers['X-Artifacts-Token'] = opt.token;
  const resp = await fetch(API + path, init);
  if (!resp.ok) {
    // 原文只给 console（排查用：status + code + 前 300 字），界面只收人话。
    let raw = '';
    try { raw = await resp.text(); } catch (e) { raw = ''; }
    let body = null;
    if (raw) { try { body = JSON.parse(raw); } catch (e) { body = null; } }
    const code = (body && body.code) ? String(body.code) : '';
    console.warn(`[rooms] ${init.method} ${API}${path} → HTTP ${resp.status}`
      + ` code=${code || '(none)'}`, raw.slice(0, 300));
    throw new Error(roomErrorText(resp.status, body));
  }
  return resp.json();
}

/** 安全链接：只允许 http/https 与站内相对路径。 */
function safeHref(raw) {
  const value = String(raw || '').trim();
  if (!value) return null;
  if (/^https?:\/\//i.test(value)) return value;
  if (value.startsWith('/') && !value.startsWith('//')) return value;
  return null;
}

/** 把正文里的成果链接变成可点元素。其余文本一律 textContent。 */
function renderText(target, text) {
  const raw = String(text || '');
  const pattern = /(https?:\/\/[^\s<>"']+|\/api\/artifacts\/art_[0-9a-f]+)/gi;
  let last = 0;
  let match;
  while ((match = pattern.exec(raw)) !== null) {
    if (match.index > last) {
      target.appendChild(document.createTextNode(raw.slice(last, match.index)));
    }
    const href = safeHref(match[0]);
    if (href) {
      const a = document.createElement('a');
      a.href = href;
      a.textContent = match[0];
      a.rel = 'noopener noreferrer';
      a.target = '_blank';
      target.appendChild(a);
    } else {
      target.appendChild(document.createTextNode(match[0]));
    }
    last = match.index + match[0].length;
  }
  if (last < raw.length) target.appendChild(document.createTextNode(raw.slice(last)));
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined && text !== null) node.textContent = text;
  return node;
}

/** 关掉房间右键菜单（点空白处 / ESC / 选中某项后都会调）。 */
function closeRoomMenu() {
  const m = $('room-menu');
  if (m) { m.hidden = true; m.replaceChildren(); }
}

/**
 * 在指针位置弹出房间右键菜单。菜单项一律用 el()/textContent 写入，不碰 innerHTML。
 */
function openRoomMenu(event, roomId, roomName) {
  event.preventDefault();
  const m = $('room-menu');
  if (!m) return;
  m.replaceChildren();

  const del = el('button', 'room-menu-item', '删除房间');
  del.type = 'button';
  del.setAttribute('role', 'menuitem');
  del.onclick = async (ev) => {
    ev.stopPropagation();
    closeRoomMenu();
    // 破坏性操作：二次确认，明确告诉用户会连成员和聊天记录一起删掉。
    if (!window.confirm(`确定删除房间「${roomName}」吗？\n`
      + '该房间的所有成员、聊天记录和投递记录都会被永久删除，无法恢复。')) return;
    try {
      await api('/' + encodeURIComponent(roomId), { method: 'DELETE' });
      // 删的正是当前打开的房间：先把视图退回空态，避免继续显示已删房间的旧内容。
      if (roomId === room) {
        revision += 1;
        if (stream) { stream.close(); stream = null; }
        room = null;
        roomData = null;
        members = [];
        recentDeliveries = [];
        $('title').textContent = '选择或创建房间';
        $('room-id').textContent = '';
        $('room-detail').hidden = true;
        $('room-empty').hidden = false;
        try { localStorage.removeItem('pilotv-room-last'); } catch (e) { /* 忽略 */ }
        notifyOutput({ room: null });
      }
      setNotice(`房间「${roomName}」已删除。`);
      await loadRooms();
    } catch (err) {
      showError(err);
    }
  };
  m.appendChild(del);

  // 先显示再量尺寸，才能把菜单夹在视口内（避免右下角溢出屏幕）。
  m.hidden = false;
  const gap = 4;
  const w = m.offsetWidth;
  const h = m.offsetHeight;
  const x = Math.min(event.clientX, window.innerWidth - w - gap);
  const y = Math.min(event.clientY, window.innerHeight - h - gap);
  m.style.left = Math.max(gap, x) + 'px';
  m.style.top = Math.max(gap, y) + 'px';
}

async function loadRooms() {
  const data = await api('');
  const box = $('rooms');
  box.replaceChildren();
  $('rooms-empty').hidden = (data.rooms || []).length > 0;
  for (const r of data.rooms || []) {
    const b = el('button', 'room-button');
    b.type = 'button';
    b.setAttribute('role', 'listitem');
    b.textContent = r.name;
    if (r.id === room) b.classList.add('current');
    b.onclick = () => select(r.id).catch(showError);
    // 右键弹出房间菜单（删除）。移动端没有右键，长按也触发（contextmenu 事件）。
    b.oncontextmenu = (ev) => openRoomMenu(ev, r.id, r.name);
    box.appendChild(b);
  }
  return data.rooms || [];
}

// 点空白处 / 按 ESC 关闭房间右键菜单。
document.addEventListener('click', (ev) => {
  const m = $('room-menu');
  if (m && !m.hidden && !m.contains(ev.target)) closeRoomMenu();
});
document.addEventListener('keydown', (ev) => {
  if (ev.key === 'Escape') closeRoomMenu();
});

/** 该成员最近一次投递记录（deliveries 已按时间倒序）。 */
function recentDelivery(mid) {
  return (recentDeliveries || []).find((d) => d.member_id === mid) || null;
}

/** 图标上只印三个词：发言中 / 等候发言 / 禁言。
 *  其余状态（已跳过、被跳过、监听中…）不占文字 —— 环色已经说明"他现在不在说"，
 *  再堆一行小字只会把头像挤小、把画面弄脏。 */
function statusWord(key) {
  if (key === 'speaking') return '发言中';
  if (key === 'waiting') return '等候发言';
  if (key === 'muted') return '禁言';
  return '';
}

/** 成员在语音室里的状态：已禁言 / 发言中 / 被打断 / 已跳过 / 监听中 / 本轮已发言 / 等待点名。
 *  优先级：muted > speaking > interrupted > skipped/failed > 非点名制监听 > done > waiting > 未排入顺序。
 *  把 muted 放最前：被禁言的人此刻到底"在说什么"都不重要了，
 *  观众（和主持人）先要知道的是"他现在听不到房间内容"。
 *  把 skipped 放在 done 前面：超时跳过的成员游标也会前移，但应显示「已跳过」而非「本轮已发言」；
 *  把 interrupted 放在 skipped 之前：打断比「已跳过」更具体，观众需要知道这是主持人叫停的。
 */
function memberStatus(m) {
  const r = roomData || {};
  const order = r.speak_order || [];
  const idx = order.indexOf(m.member_id);
  const cursor = Number(r.speak_cursor || 0);
  const state = r.speak_state || 'idle';
  const d = recentDelivery(m.member_id);
  if (m.muted) {
    return { key: 'muted', label: '已禁言（不读取房间内容）' };
  }
  if (state === 'awaiting' && m.member_id === r.speak_awaiting_member_id) {
    return { key: 'speaking', label: '发言中' };
  }
  // 点名队列：后端还没把它标成 awaiting 之前（或排队等着时），
  // 界面上就要能看出「我点了他 / 他还排在第几位」。
  if (speechActiveId && speechActiveId === m.member_id) {
    return { key: 'waiting', label: '正在请他发言…' };
  }
  const qi = speechQueue.findIndex((q) => q.memberId === m.member_id);
  if (qi >= 0) {
    return { key: 'waiting', label: qi === 0 ? '等待发言（下一位）' : `等待发言（第 ${qi + 1} 位）` };
  }
  if (d && d.state === 'interrupted') {
    return { key: 'interrupted', label: '被主持人打断' + (d.reason ? '：' + d.reason : '') };
  }
  if (d && ['skipped', 'failed', 'rejected'].includes(d.state)) {
    return { key: 'skipped', label: '已跳过/失败' + (d.reason ? '：' + d.reason : '') };
  }
  if ((r.respond_policy || '') !== 'rollcall') {
    return { key: 'listening', label: '监听中' };
  }
  if (state === 'round_done' || (idx >= 0 && idx < cursor)) {
    return { key: 'done', label: '本轮已发言' };
  }
  if (state === 'awaiting' && idx > cursor) {
    return { key: 'waiting', label: '等待点名' };
  }
  if (idx < 0) {
    return { key: 'listening', label: '监听中（未排入顺序）' };
  }
  return { key: 'listening', label: '监听中' };
}

const INPUT_MODE_LABELS = {
  model: '模型',
  microphone: '话筒',
  external_audio: '外部音源',
  android_app: '安卓 App',
};

// 平板上的 AI App 也在「模型」下拉里选，和本地模型同一个入口。
// 值用 android:<key> 前缀标识；选中后 memberBodyFromForm 自动翻译成
// input_mode=android_app + android_app_package=<包名>，复用后端既有 ADB 全链路。
const ANDROID_APP_OPTIONS = [
  { value: 'android:gemini', label: '📱 Gemini（平板）', package: 'com.google.android.apps.bard' },
  { value: 'android:chatgpt', label: '📱 ChatGPT（平板）', package: 'com.openai.chatgpt' },
  { value: 'android:grok', label: '📱 Grok（平板）', package: 'ai.x.grok' },
];
function androidAppByModel(value) {
  return ANDROID_APP_OPTIONS.find((a) => a.value === value) || null;
}
/** 把一个 <optgroup> 平板 App 分组追加到模型下拉（添加表单与编辑副本共用）。 */
function appendAndroidApps(sel) {
  if (!sel) return;
  const group = el('optgroup');
  group.label = '平板上的 AI App（ADB 控制）';
  for (const a of ANDROID_APP_OPTIONS) {
    const o = el('option');
    o.value = a.value;
    o.textContent = a.label;
    group.appendChild(o);
  }
  sel.appendChild(group);
}
/** 把 android_app 成员的（包名/别名）反查回模型下拉的 android:<key> 值，编辑时回填。 */
function androidModelForPackage(pkg) {
  const p = String(pkg || '').trim().toLowerCase();
  if (!p) return '';
  const hit = ANDROID_APP_OPTIONS.find((a) =>
    a.package.toLowerCase() === p || a.value === p
    || (a.value === 'android:gemini' && ['gemini', 'gmini', 'bard', 'com.google.android.apps.bard'].includes(p))
    || (a.value === 'android:chatgpt' && ['chatgpt', 'gpt', 'com.openai.chatgpt'].includes(p)));
  return hit ? hit.value : '';
}

function inputModeOf(m) {
  return (m && m.input_mode) || 'model';
}

/* ------------------------------------------------------------------ *
 * 设置抽屉：成员 / Agent 卡片
 * ------------------------------------------------------------------
 * 每个人一张 <details> 卡片，点开才露出他自己的设置表单 —— 多个可同时展开，
 * 互不牵连。表单是 #member 的**克隆副本**（所有 name 保留、id 去掉或加后缀），
 * 所以添加与编辑用的是同一套字段，联动逻辑也共用下面的 form-scoped 函数。
 *
 * 主持人从成员列表里移出，单独渲染到 #host-agent-slot（见 renderHostAgent）。
 * ------------------------------------------------------------------ */

/** 在一个表单副本内按 name 取控件（不是全局 id，避免多份表单互相串）。 */
function formField(form, name) {
  return form && form.elements ? form.elements[name] : null;
}
/** 按 data-f 标记在表单副本内取元素（那些没有 name 的容器/提示）。 */
function formPart(form, key) {
  return form ? form.querySelector(`[data-f="${key}"]`) : null;
}

/** form-scoped 输入方式联动：会话/模型/音源/安卓字段的显隐与必填。
 *  设置界面只留用户真正要选的：只有 model 才显示模型下拉；session key 由
 *  后端自动生成，字段始终隐藏（保留 hidden input 仅为回填旧值、编辑不抹掉）。 */
function syncSessionFieldIn(form) {
  if (!form) return;
  const modeSel = formField(form, 'input_mode');
  const mode = modeSel ? modeSel.value : 'model';
  // 模型选择只有 model 成员需要；话筒/外部音源/安卓 App 都不是"模型在说话"。
  const modelField = formPart(form, 'model-field');
  if (modelField) modelField.hidden = mode !== 'model';
  // 平板 App 也从这个下拉选：android_app 模式同样显示它（复用原入口，不改契约行）。
  if (modelField && mode === 'android_app') modelField.hidden = false;
  const customField = formPart(form, 'model-custom-field');
  if (customField && mode !== 'model') customField.hidden = true;
  const sessionField = formPart(form, 'session-field');
  if (sessionField) sessionField.hidden = true; // 后端自动生成，界面永不显示
  const sessionInput = formField(form, 'session_key');
  if (sessionInput) sessionInput.required = false;
  const audioField = formPart(form, 'audio-field');
  if (audioField) audioField.hidden = mode !== 'external_audio';
  const audioSel = formField(form, 'audio_device');
  if (audioSel) audioSel.required = mode === 'external_audio';
  form.querySelectorAll('[data-f="android-field"]').forEach((el) => {
    el.hidden = mode !== 'android_app';
  });
  const androidInput = formField(form, 'android_app_package');
  if (androidInput) androidInput.required = mode === 'android_app';
  const adbField = formPart(form, 'adb-field');
  if (adbField) adbField.hidden = mode !== 'android_app';
}

/** 模型下拉 ↔ 输入方式联动：选平板 App（android:*）自动切 android_app，
 *  从平板 App 切回本地模型/自定义则切回 model。话筒/外部音源不在此列（那里选模型无意义）。 */
function syncModelModeIn(form) {
  const sel = formField(form, 'model');
  const modeSel = formField(form, 'input_mode');
  if (!sel || !modeSel) return;
  const isAndroid = !!androidAppByModel(sel.value);
  if (isAndroid) modeSel.value = 'android_app';
  else if (modeSel.value === 'android_app') modeSel.value = 'model';
}

/** form-scoped 自定义模型联动。 */
function syncModelFieldIn(form) {
  if (!form) return;
  const sel = formField(form, 'model');
  if (!sel) return;
  syncModelModeIn(form);
  const custom = sel.value === MODEL_CUSTOM;
  const field = formPart(form, 'model-custom-field');
  if (field) field.hidden = !custom;
  const input = formField(form, 'model_custom');
  if (input) input.required = false;
}

/** form-scoped 补 option：库里找不到当前值时补一项，绝不把已有配置悄悄清空。 */
function ensureOptionIn(form, name, value, label) {
  const sel = formField(form, name);
  if (!sel || !value) return;
  if (Array.from(sel.options).some((o) => o.value === value)) {
    sel.value = value;
    return;
  }
  const o = el('option');
  o.value = value;
  o.textContent = label || value;
  sel.insertBefore(o, sel.firstChild);
  sel.value = value;
}

/** 用已缓存的模型/引擎清单填一张编辑表单副本的下拉。
 *  数据异步加载：可能在卡片渲染后才到；此时不重建卡片（会丢用户输入），
 *  而是在数据到位时调此函数补齐各副本的下拉（见 loadModels/loadEngines 末尾）。
 */
function fillEditorSelectsFromCache(form) {
  if (!form) return;
  const modelSel = formField(form, 'model');
  if (modelSel && modelCatalogCache) {
    const keep = modelSel.value;
    modelSel.replaceChildren();
    const none = el('option');
    none.value = '';
    none.textContent = modelCatalogCache.default
      ? `（不指定：用会话默认模型 ${modelCatalogCache.default}）`
      : '（不指定：用该会话自己的默认模型）';
    modelSel.appendChild(none);
    for (const item of (modelCatalogCache.items || [])) {
      if (!item.id) continue;
      const o = el('option');
      o.value = String(item.id);
      const label = item.label && item.label !== item.id ? `${item.label} · ${item.id}` : String(item.id);
      o.textContent = item.available === false ? `${label}（不可用）` : label;
      if (item.available === false) o.disabled = true;
      modelSel.appendChild(o);
    }
    appendAndroidApps(modelSel);
    const custom = el('option');
    custom.value = MODEL_CUSTOM;
    custom.textContent = '✎ 自定义（库里没有的模型，手动输入）';
    modelSel.appendChild(custom);
    if (keep === MODEL_CUSTOM) modelSel.value = MODEL_CUSTOM;
    else if (keep) ensureOptionIn(form, 'model', keep);
  }
  const devSel = formField(form, 'audio_device');
  if (devSel && audioDeviceCache) setSelectOptions(devSel, audioDeviceCache, '（默认设备）');
  const engineSel = formField(form, 'tts_engine');
  const voiceSel = formField(form, 'tts_voice');
  if (engineSel && voiceSel && engineCatalogCache) {
    if (!engineSel.options.length || engineSel.options.length <= 1) {
      const def = el('option');
      def.value = '';
      def.textContent = '（默认：第一个可用引擎）';
      engineSel.appendChild(def);
      for (const eng of (engineCatalogCache.engines || [])) {
        const o = el('option');
        o.value = eng.id;
        o.textContent = eng.available
          ? `${eng.label}${eng.voices && eng.voices.length ? '（' + eng.voices.length + ' 个音色）' : ''}`
          : `${eng.label}（不可用：${eng.unavailable_reason || '原因未知'}）`;
        if (!eng.available) o.disabled = true;
        engineSel.appendChild(o);
      }
      const first = (engineCatalogCache.engines || []).find((e) => e.available);
      if (first) fillEditorVoices(form, first);
      engineSel.onchange = () => {
        const picked = (engineCatalogCache.engines || []).find((e) => e.id === engineSel.value);
        if (picked) fillEditorVoices(form, picked);
      };
    }
  }
}

/** 填一张编辑表单的「音色」下拉：按引擎给可选音色。 */
function fillEditorVoices(form, eng) {
  const voiceSel = formField(form, 'tts_voice');
  if (!voiceSel) return;
  voiceSel.replaceChildren();
  const def = el('option');
  def.value = '';
  def.textContent = eng.default_voice ? `（默认 ${eng.default_voice}）` : '（引擎默认）';
  voiceSel.appendChild(def);
  for (const v of (eng.voices || [])) {
    const id = typeof v === 'string' ? v : v.id;
    const label = typeof v === 'string' ? v : (v.label || v.id);
    const o = el('option');
    o.value = id;
    o.textContent = label;
    voiceSel.appendChild(o);
  }
}

/** 数据到位后，给所有已渲染的编辑表单补下拉（不重建 DOM，保住用户输入）。 */
function refreshEditorSelects() {
  for (const form of document.querySelectorAll('form.member-editor')) {
    // 先记下当前选中，填完再恢复：用户可能已经手选过。
    const keepModel = formField(form, 'model') ? formField(form, 'model').value : '';
    const keepEngine = formField(form, 'tts_engine') ? formField(form, 'tts_engine').value : '';
    const keepVoice = formField(form, 'tts_voice') ? formField(form, 'tts_voice').value : '';
    fillEditorSelectsFromCache(form);
    if (keepModel) ensureOptionIn(form, 'model', keepModel);
    if (keepEngine) ensureOptionIn(form, 'tts_engine', keepEngine);
    if (keepVoice) ensureOptionIn(form, 'tts_voice', keepVoice);
  }
}

/** 把某个成员的值填进一张编辑表单副本。 */
function fillMemberEditor(form, m) {
  if (!form || !m) return;
  const set = (name, value) => {
    const f = formField(form, name);
    if (!f) return;
    if (f.type === 'checkbox') f.checked = !!value;
    else f.value = value == null ? '' : String(value);
  };
  set('display_name', m.display_name);
  set('input_mode', inputModeOf(m));
  set('is_host', !!m.is_host);
  set('character', m.character);
  set('background', m.background);
  set('session_key', m.session_key);
  set('tts_engine', m.tts_engine);
  set('tts_voice', m.tts_voice);
  set('android_app_package', m.android_app_package);
  set('adb_device_id', m.adb_device_id);
  set('android_app_config_json', m.android_app_config_json);
  // 安卓 App 成员：把包名反查成模型下拉里的 android:<key> 值并选中，
  // 这样编辑时「模型」下拉就显示当前平板 App，跟选本地模型一致。
  const androidModel = androidModelForPackage(m.android_app_package);
  if (inputModeOf(m) === 'android_app' && androidModel) {
    ensureOptionIn(form, 'model', androidModel, ANDROID_APP_OPTIONS.find((a) => a.value === androidModel).label);
  }
  // 模型/音色/设备可能不在当前下拉里（自定义值、引擎切换、设备被拔），补 option 再选。
  // android_app 成员的模型下拉已被 android:<key> 占据，别再用旧的 model 值覆盖它。
  if (!(inputModeOf(m) === 'android_app' && androidModel)) {
    ensureOptionIn(form, 'model', m.model, `${m.model}（当前设置）`);
  }
  ensureOptionIn(form, 'tts_engine', m.tts_engine, `${m.tts_engine}（当前设置）`);
  ensureOptionIn(form, 'tts_voice', m.tts_voice, `${m.tts_voice}（当前设置）`);
  const dev = memberAudioDevice(m);
  ensureOptionIn(form, 'audio_device', dev, dev ? `${dev}（当前绑定的设备）` : '');
  syncSessionFieldIn(form);
  syncModelFieldIn(form);
}

/** 把 #member 模板克隆成一张独立编辑表单（去 id、保留 name/data-f）。 */
function cloneMemberEditor(m) {
  const tpl = $('member');
  if (!tpl) return null;
  const form = tpl.cloneNode(true);
  form.removeAttribute('id');
  form.classList.add('member-editor');
  // 去掉所有后代 id：同一页会有多份表单，id 必须唯一（验证契约只看原始模板）。
  form.querySelectorAll('[id]').forEach((node) => node.removeAttribute('id'));
  // 编辑表单不该有「设为主持人」这个会改变房间结构的开关：主持人归属在主持人区管。
  const hostField = formPart(form, 'host-field');
  if (hostField) hostField.hidden = true;
  const submit = form.querySelector('button[type="submit"]');
  if (submit) { submit.textContent = '保存修改'; submit.dataset.submitLabel = '保存修改'; }
  form.dataset.memberId = m.member_id || m.id;
  // 下拉数据若已加载，先用缓存把模板里空的下拉填好，再灌入成员当前值。
  fillEditorSelectsFromCache(form);
  fillMemberEditor(form, m);
  // 联动：克隆表单的引擎/模型/input-mode 各自独立。
  const modeSel = formField(form, 'input_mode');
  if (modeSel) modeSel.onchange = () => syncSessionFieldIn(form);
  const modelSel = formField(form, 'model');
  if (modelSel) modelSel.onchange = () => { syncModelFieldIn(form); syncSessionFieldIn(form); };
  form.onsubmit = (event) => submitMemberEditor(event, form, m);
  return form;
}

/** 编辑表单提交：构造 body 走 PATCH，逻辑与添加表单共用 memberBodyFromForm。 */
async function submitMemberEditor(event, form, m) {
  event.preventDefault();
  clearError();
  const button = form.querySelector('button[type="submit"]');
  const mid = m.member_id || m.id;
  if (button) { button.disabled = true; button.textContent = '保存中…'; }
  try {
    if (!room) throw new Error('请先选一个房间');
    const body = memberBodyFromForm(form, true);
    await api(`/${encodeURIComponent(room)}/members/${encodeURIComponent(mid)}`,
      { method: 'PATCH', body });
    await select(room);
    setNotice(`@${m.display_name || ''} 的设置已保存。`);
  } catch (err) {
    showError(err);
  } finally {
    if (button) { button.disabled = false; button.textContent = button.dataset.submitLabel || '保存修改'; }
  }
}

/** 构造一张成员卡片的摘要行（名字/徽标/状态），点击 header 即展开详情。 */
function memberCardSummary(m, cardId) {
  const head = el('summary', 'member-card-head');
  head.appendChild(el('span', 'member-card-name', '@' + m.display_name));
  // 输入方式徽标：这个角色怎么说话，弱化处理。
  head.appendChild(el('span', 'badge', m.is_host ? '主持人' : INPUT_MODE_LABELS[inputModeOf(m)] || inputModeOf(m)));
  if (m.muted) head.appendChild(el('span', 'badge badge-muted', '已禁言'));
  const st = memberStatus(m);
  const status = el('span', 'member-status', st.label);
  status.dataset.status = st.key;
  head.appendChild(status);
  // 消费游标：被打断时这个 #N 不动，就是"增量边界没回退"的证据。
  const cursor = el('span', 'muted', `已消费至 #${Number(m.last_input_seq || 0)}`);
  head.appendChild(cursor);
  if (m.tts_engine || m.tts_voice) {
    head.appendChild(el('span', 'muted member-voice',
      `🔊 ${m.tts_engine || '默认'}${m.tts_voice ? ' · ' + m.tts_voice : ''}`));
  }
  return head;
}

/** 生成一张完整的成员卡片（<li> 包 <details>：摘要 + 独立编辑表单）。 */
function buildMemberCard(m) {
  const li = el('li', 'member-card-wrap');
  li.dataset.memberId = m.member_id || m.id;
  const card = el('details', 'member-card');
  card.appendChild(memberCardSummary(m));
  const body = el('div', 'member-card-body');
  const form = cloneMemberEditor(m);
  if (form) body.appendChild(form);
  // 卡片内的动作：禁言/移除。主持人自己不在这里出现，所以禁言恒可用。
  const actions = el('div', 'member-card-actions');
  const mute = el('button', 'link member-mute', m.muted ? '解除禁言' : '禁言');
  mute.type = 'button';
  mute.setAttribute('aria-pressed', m.muted ? 'true' : 'false');
  mute.title = m.muted ? '解除禁言：下次被点名会补齐未读内容' : '禁言：他不再读取房间内容，也不再被投递';
  mute.onclick = (e) => { e.preventDefault(); setMemberMuted(m, !m.muted).catch(showError); };
  actions.appendChild(mute);
  const remove = el('button', 'link', '移除');
  remove.type = 'button';
  remove.onclick = (e) => { e.preventDefault(); removeMember(m).catch(showError); };
  actions.appendChild(remove);
  body.appendChild(actions);
  card.appendChild(body);
  li.appendChild(card);
  return li;
}

function renderMembers() {
  const list = $('members');
  list.replaceChildren();
  // 主持人独立成区，不再混在成员列表里。
  const agents = members.filter((m) => !m.is_host);
  $('members-empty').hidden = agents.length > 0;
  for (const m of agents) list.appendChild(buildMemberCard(m));
  // 对话框不再显示「可寻址：@a、@b…」清单：点主屏幕上的头像就是点名，
  // 名字只在图标栏里出现一次（见 requestSpeech / renderLiveRail）。
  renderHostAgent();
}

/** 主持人（最多一个）单独渲染在「主持人」区；没配主持人成员就给一句提示。 */
function renderHostAgent() {
  const slot = $('host-agent-slot');
  if (!slot) return;
  slot.replaceChildren();
  const host = hostMember();
  if (!host) {
    slot.appendChild(el('p', 'muted', '还没有主持人成员。要让人对着对话框/话筒主持，添加角色时勾「设为主持人」。'));
    return;
  }
  slot.appendChild(buildMemberCard(host));
}

/** 从 profile_json 里取回该成员绑定的外部音源设备（编辑时回填）。 */
function memberAudioDevice(m) {
  if (!m) return '';
  try {
    const p = typeof m.profile_json === 'string'
      ? JSON.parse(m.profile_json || '{}') : (m.profile_json || {});
    return (p && p.audio_device) || m.audio_device || '';
  } catch (e) { return m.audio_device || ''; }
}

/** 编辑已有角色时，保证模型下拉里有它的当前值。
 *  库里找不到就补一个 option —— 绝不把已有配置悄悄清成"空"。
 */
function ensureModelOption(value) {
  const sel = $('member-model');
  if (!sel || !value) return;
  if (Array.from(sel.options).some((o) => o.value === value)) {
    sel.value = value;
    return;
  }
  let customOpt = null;
  for (const o of sel.options) if (o.value === MODEL_CUSTOM) customOpt = o;
  const o = el('option');
  o.value = value;
  o.textContent = `${value}（当前设置，模型库里没找到）`;
  sel.insertBefore(o, customOpt);
  sel.value = value;
}

/** 编辑已有角色：载回表单，标题/按钮切成「保存修改」，提交改走 PATCH。 */
function startEditMember(m) {
  const form = $('member');
  if (!form || !m) return;
  editingMemberId = m.member_id || m.id;
  const set = (name, value) => {
    const f = form.elements[name];
    if (!f) return;
    if (f.type === 'checkbox') f.checked = !!value;
    else f.value = value == null ? '' : String(value);
  };
  set('display_name', m.display_name);
  set('input_mode', inputModeOf(m));
  set('is_host', !!m.is_host);
  set('character', m.character);
  set('background', m.background);
  set('session_key', m.session_key);
  // 安卓 App 专属字段（android_app 成员编辑时也要回填，否则保存会清空包名）。
  set('android_app_package', m.android_app_package);
  set('adb_device_id', m.adb_device_id);
  set('android_app_config_json', m.android_app_config_json);
  // 模型可能是链接里的旧值，也可能是库里没有的自定义值：先补 option 再选，
  // 否则这次编辑会把 model 悄悄写成空（下拉里没有那个 value）。
  // android_app 成员改用 android:<key> 回填，别让旧 model 值覆盖平板 App 选择。
  const androidModel = androidModelForPackage(m.android_app_package);
  if (inputModeOf(m) === 'android_app' && androidModel) {
    ensureModelOption(androidModel);
  } else {
    ensureModelOption(m.model);
  }
  set('tts_engine', m.tts_engine);
  set('tts_voice', m.tts_voice);
  // 下拉里可能没有当前值（音色列表按"第一个可用引擎"填、不可用引擎被禁用、
  // 设备被拔走）：补一个 option，否则编辑保存时会把已有配置悄悄清成空。
  const ensureOption = (sel, value, label) => {
    if (!sel || !value) return;
    if (!Array.from(sel.options).some((o) => o.value === value)) {
      const o = el('option');
      o.value = value;
      o.textContent = label || value;
      sel.appendChild(o);
    }
    sel.value = value;
  };
  ensureOption($('tts-engine'), m.tts_engine, `${m.tts_engine}（当前设置）`);
  ensureOption($('tts-voice'), m.tts_voice, `${m.tts_voice}（当前设置）`);
  ensureOption($('audio-device-select'), audioInputDeviceId, '（当前绑定的设备）');
  // 音源设备列表是异步枚举的：先记住 id，refreshAudioDevices 完成后会按 id 选中。
  audioInputDeviceId = memberAudioDevice(m);
  const audioSel = $('audio-device-select');
  if (audioSel && audioInputDeviceId) audioSel.value = audioInputDeviceId;
  syncSessionField();
  syncModelField();
  const title = $('member-form-title');
  if (title) title.textContent = `编辑角色 @${m.display_name || ''}`;
  const submit = $('member-submit');
  if (submit) { submit.textContent = '保存修改'; submit.dataset.submitLabel = '保存修改'; }
  const cancel = $('member-cancel-edit');
  if (cancel) cancel.hidden = false;
  applyMemberFormLocks();
  setNotice(`正在编辑 @${m.display_name || ''}：改完点「保存修改」，或点「取消编辑」放弃。`);
  if (form.scrollIntoView) form.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

/** 放弃编辑，回到「添加角色」形态。 */
function cancelEditMember() {
  editingMemberId = null;
  const form = $('member');
  if (form) form.reset();
  const title = $('member-form-title');
  if (title) title.textContent = '添加角色';
  const submit = $('member-submit');
  if (submit) { submit.textContent = '添加角色'; submit.dataset.submitLabel = '添加角色'; }
  const cancel = $('member-cancel-edit');
  if (cancel) cancel.hidden = true;
  audioInputDeviceId = '';
  syncSessionField();
  syncModelField();
  applyMemberFormLocks();
}

function displayOf(mid) {
  const m = members.find((x) => x.member_id === mid);
  return m ? m.display_name : mid;
}

/** 渲染发言顺序表与控制按钮。只有 rollcall 房间才显示。 */
function renderSpeakOrder() {
  const box = $('speak-controls');
  if (!roomData || (roomData.respond_policy || '') !== 'rollcall') {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  const ol = $('speak-order');
  ol.replaceChildren();
  const order = roomData.speak_order || [];
  const emptyHint = $('speak-order-empty');
  emptyHint.hidden = order.length > 0;
  if (!order.length) {
    // 两种空要分开说：没有可发言的角色 vs 有角色但没排进顺序。
    // 混成一句"还没安排顺序"会让人以为房间坏了。
    emptyHint.textContent = members.some((m) => inputModeOf(m) === 'model')
      ? '发言顺序还是空的：用上面的「加入顺序」把模型角色排进来，然后点「下一位」。'
      : '这个房间还没有能发言的模型角色：先在「房间设置 → 添加角色」里加几个（第一个建议设为主持人）。';
  }

  const add = $('speak-order-add');
  add.replaceChildren();
  for (const m of members) {
    // 顺序表只放模型成员：话筒/外部音源是人在说话，不参与轮次。
    if (inputModeOf(m) !== 'model') continue;
    const opt = el('option');
    opt.value = m.member_id;
    opt.textContent = '@' + m.display_name;
    add.appendChild(opt);
  }

  const cursor = Number(roomData.speak_cursor || 0);
  for (let i = 0; i < order.length; i++) {
    const mid = order[i];
    const m = members.find((x) => x.member_id === mid);
    const li = el('li', 'speak-order-item');
    li.dataset.memberId = mid;
    if (i === cursor && roomData.speak_state !== 'round_done') li.classList.add('current');
    li.appendChild(el('span', 'speak-order-name', '@' + (m ? m.display_name : mid)));
    const up = el('button', 'link', '↑');
    up.type = 'button';
    up.title = '上移';
    up.disabled = i === 0;
    up.onclick = () => moveSpeakOrder(i, -1);
    const down = el('button', 'link', '↓');
    down.type = 'button';
    down.title = '下移';
    down.disabled = i === order.length - 1;
    down.onclick = () => moveSpeakOrder(i, 1);
    const rm = el('button', 'link', '移除');
    rm.type = 'button';
    rm.onclick = () => removeSpeakOrder(i);
    li.appendChild(up);
    li.appendChild(down);
    li.appendChild(rm);
    ol.appendChild(li);
  }
  const next = $('speak-next');
  next.textContent = roomData.speak_state === 'round_done' ? '再来一轮' : '下一位';
  // 顺序表为空时「下一位」在后端必定 409（speak-order-empty）。
  // 这是新房间的第一屏必然状态，所以直接在本地禁用 + 说明下一步，
  // 别让用户点下去才看到一条红色错误（他们只会以为"房间没建成"）。
  const noOrder = order.length === 0;
  next.disabled = noOrder;
  next.title = noOrder
    ? (members.some((m) => inputModeOf(m) === 'model')
      ? '先把角色加入发言顺序，再点这里'
      : '先添加角色（至少一个主持人 + 一个模型角色），再安排发言顺序')
    : '叫下一位发言';
  $('speak-skip').disabled = roomData.speak_state !== 'awaiting';
  // 打断只在真有人在发言时可点：没对象时按下去只会拿一个 409。
  $('speak-interrupt').disabled = roomData.speak_state !== 'awaiting';
  $('speak-state').textContent =
    `轮次：${roomData.speak_state || 'idle'} · 指针 #${cursor}`
    + (roomData.speak_awaiting_member_id
      ? ` · 发言中 @${displayOf(roomData.speak_awaiting_member_id)}` : '');
}

async function patchSpeakOrder(order) {
  if (!room) return;
  await api('/' + encodeURIComponent(room), {
    method: 'PATCH', body: { speak_order: order },
  });
  await select(room);
}

async function moveSpeakOrder(i, delta) {
  const order = ((roomData && roomData.speak_order) || []).slice();
  const j = i + delta;
  if (j < 0 || j >= order.length) return;
  [order[i], order[j]] = [order[j], order[i]];
  await patchSpeakOrder(order);
}

async function removeSpeakOrder(i) {
  const order = ((roomData && roomData.speak_order) || []).slice();
  if (i < 0 || i >= order.length) return;
  order.splice(i, 1);
  await patchSpeakOrder(order);
}

async function postSpeak(action) {
  if (!room) return;
  // 空顺序时后端一定回 409（speak-order-empty）：本地先拦一道，
  // 把"房间没建成"的错觉换成一句能照着做的提示。
  if (action === 'next' && !((roomData && roomData.speak_order) || []).length) {
    showError(new Error('这个房间还没有发言顺序：先添加角色，再用「加入顺序」把它们排进来。'));
    return;
  }
  const btn = $('speak-' + action);
  const label = btn ? btn.textContent : '';
  if (btn) btn.disabled = true;
  try {
    const out = await api(`/${encodeURIComponent(room)}/speak/${action}`, {
      method: 'POST', body: { actor: hostAuthorName() },
    });
    if (out.delivered && out.delivered.state === 'skipped') {
      showError(new Error(out.delivered.reason || '发言未投递'));
    }
    // 「下一位」会懒跳过被禁言/已移除/非模型输入的成员：跳过了谁要说出来，
    // 否则主持人只会看到"怎么换了个人"、以为顺序表坏了。
    if (Array.isArray(out.skipped) && out.skipped.length) {
      setNotice(`「下一位」跳过了：${out.skipped.map((n) => '@' + n).join('、')}`
        + '（被禁言 / 已移除 / 非模型输入，都不在本轮发言）。');
    }
    await select(room);
  } finally {
    // 恢复文案，但**不要**无条件把 disabled 解开：
    // 「下一位」在顺序为空时必须是禁用的，交给 renderSpeakOrder 统一裁决。
    if (btn) btn.textContent = label;
    renderSpeakOrder();
  }
}

/** 填模型下拉：从成果台自己的 /api/artifacts/models 取 PilotV 已配置的模型库。
 *
 * 为什么不再用 /api/models：那条路由在 webui（3001）上，成果台（8799）没有，
 * 于是 datalist 永远是空的，用户只能手打 provider/model。现在走 gateway 的
 * model_catalog_list，下拉里就是 pilotdeck.yaml 里真实存在、且可用的模型。
 * 仍然保留 datalist 供「自定义」兜底：拉不到也不至于没法输入。
 */
const MODEL_CUSTOM = '__custom__';
// 模型/引擎清单缓存：编辑表单是多份克隆，加载一次后各副本共用这些数据填下拉。
let modelCatalogCache = null;
let engineCatalogCache = null;
let audioDeviceCache = null;

async function loadModels() {
  const sel = $('member-model');
  const dl = $('model-options');
  const hint = $('member-model-hint');
  try {
    const resp = await fetch('/api/artifacts/models?includeAuto=true', {
      credentials: 'same-origin', cache: 'no-store',
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();
    const items = (data.items || []).filter((item) => item && item.id);
    modelCatalogCache = data;
    if (sel) {
      const keep = sel.value;
      sel.replaceChildren();
      const none = el('option');
      none.value = '';
      none.textContent = data.default
        ? `（不指定：用会话默认模型 ${data.default}）`
        : '（不指定：用该会话自己的默认模型）';
      sel.appendChild(none);
      let usable = 0;
      for (const item of items) {
        const o = el('option');
        o.value = String(item.id);
        // 文案给出 displayName + id：id 才是真正写进配置的值，两个都要看见。
        const label = item.label && item.label !== item.id
          ? `${item.label} · ${item.id}` : String(item.id);
        o.textContent = item.available === false ? `${label}（不可用）` : label;
        if (item.available === false) o.disabled = true;
        else usable += 1;
        sel.appendChild(o);
      }
      // 平板 App 与本地模型并列，和选本地模型同一个下拉入口。
      appendAndroidApps(sel);
      const custom = el('option');
      custom.value = MODEL_CUSTOM;
      custom.textContent = '✎ 自定义（库里没有的模型，手动输入）';
      sel.appendChild(custom);
      // 重填后必须保住原来的选择：加载是异步的，用户可能已经在编辑某个角色，
      // 也可能是"库里没有的自定义模型"——那种值会被 replaceChildren 抹掉，
      // 不补回来的话下一次保存就把已配的模型悄悄清空了。
      if (keep === MODEL_CUSTOM) sel.value = MODEL_CUSTOM;
      else if (keep) ensureModelOption(keep);
      if (hint) {
        hint.textContent = usable
          ? `已从模型库读到 ${usable} 个可用模型`
          : '模型库是空的：检查 pilotdeck.yaml 的 model.providers';
      }
    }
    if (dl) {
      dl.replaceChildren();
      for (const item of items) {
        if (item.available === false) continue;
        const id = String(item.id || '').trim();
        if (!id) continue;
        const opt = el('option');
        opt.value = id;
        opt.textContent = item.label || id;
        dl.appendChild(opt);
      }
    }
  } catch (e) {
    // 模型目录是增强信息，失败不该挡住成员表单的自由输入。
    if (hint) hint.textContent = '读不到模型库（gateway 未连接）：可选「自定义」手输';
  }
  syncModelField();
  // 编辑表单可能比模型库先渲染：数据到位后给所有副本补下拉。
  refreshEditorSelects();
}

/** 选了「自定义…」才露出文本框；其它情况把下拉值镜像进隐藏输入。 */
function syncModelField() {
  const sel = $('member-model');
  const field = $('model-custom-field');
  const input = field ? field.querySelector('input[name=model_custom]') : null;
  if (!sel) return;
  const modeSel = $('member-input-mode');
  if (modeSel) {
    const isAndroid = !!androidAppByModel(sel.value);
    if (isAndroid) modeSel.value = 'android_app';
    else if (modeSel.value === 'android_app') modeSel.value = 'model';
  }
  const custom = sel.value === MODEL_CUSTOM;
  if (field) field.hidden = !custom;
  if (input && custom && !input.value) input.value = '';
  if (input) input.required = false;
}

/** SSE 事件到来时只重拉数据，不重连 SSE（select 会关闭连接）。 */
async function refreshRoom() {
  if (!room) return;
  const id = room;
  const rev = revision;
  const data = await api('/' + encodeURIComponent(id));
  if (rev !== revision || id !== room) return;
  members = data.members || [];
  roomData = data.room || null;
  recentDeliveries = data.deliveries || [];
  // 输出窗口没有「语音」按钮：开关完全跟随后端（手动贴 URL 打开、父页已关掉
  // 的情况下，也得跟得上；只读不写，控制页的乐观状态不受影响）。
  if (outputMode && roomData) {
    const v = roomData.voice_enabled !== 0;
    if (v !== voiceEnabled) {
      voiceEnabled = v;
      autoplayAgent = v;
      if (!v) { voiceQueue = []; stopVoice(); }
    }
  }
  renderMembers();
  renderSpeakOrder();
  // 状态（发言中/被跳过/被打断/排队等待）变了，头像条也得跟着变 —— 它是主视觉。
  renderStage();
  pumpSpeechQueue();
  await loadTranscript();
}

/** 拉全量转录。游标用 seq，不用条数：房间里可能正有人在发言。
 *
 *  正在刷新时**不丢请求**：发送成功、SSE 事件、10 秒轮询几乎会同时来，
 *  老实现直接 return，于是"刚发出去的消息"要等下一次轮询才出现 ——
 *  用户看到的是发了却没了。这里改成排队重跑一次。 */
async function loadTranscript() {
  if (!room) return;
  if (refreshing) { refreshQueued = true; return; }
  refreshing = true;
  const id = room;
  const rev = revision;
  try {
    let cursor = 0;
    const all = [];
    let more = true;
    while (more) {
      const data = await api(`/${encodeURIComponent(id)}/messages?after_seq=${cursor}&limit=200`);
      all.push(...(data.messages || []));
      more = !!data.has_more;
      if (more && data.next_seq <= cursor) throw new Error('分页游标没有前进，已停止翻页');
      cursor = data.next_seq;
    }
    if (rev !== revision || id !== room) return;
    const box = $('messages');
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
    box.replaceChildren();
    $('messages-empty').hidden = all.length > 0;
    for (const m of all) box.appendChild(renderMessage(m));
    if (nearBottom) box.scrollTop = box.scrollHeight;
    renderCaption(all);
    syncVoiceQueue(all);
  } finally {
    refreshing = false;
    if (refreshQueued) {
      refreshQueued = false;
      loadTranscript().catch(() => { /* 下一轮轮询会补 */ });
    }
  }
}

/** 发言者显示名：author 优先，其次按 member_id 回查成员显示名，
 *  人发言却没署名时用主持人名称兜底。绝不回退到 role —— role 是内部字段，
 *  直接显示出来就是用户看到的「user」。 */
function captionAuthorOf(m) {
  if (!m) return '发言';
  if (m.author) return m.author;
  if (m.member_id) {
    const mem = members.find((x) => x.member_id === m.member_id);
    if (mem && mem.display_name) return mem.display_name;
  }
  if (m.role === 'user') return hostAuthorName();
  return '发言';
}

/** 直播文字框：把最近的对话按行铺进 #caption-lines，框内自动滚到最新一条。
 *
 * 为什么不再是"只显示最后一句"：自由布局里这是一个可以拖大拖小的**文字框**，
 * 用户要的是"设定好区域，文字在里面滚动、实时看到最新内容"。只留一句的话，
 * 把这个框拖大也只是白底一片，等于没做。
 * 仍然只用 textContent —— 外部文本不进 innerHTML。
 */
const CAPTION_MAX_LINES = 16;

function captionBox() {
  return $('caption-lines');
}

function captionScrollToBottom() {
  const box = captionBox();
  if (box) box.scrollTop = box.scrollHeight;
}

/** 一行字幕：署名 + 正文（live 行额外带打字光标）。 */
function captionLineNode(author, text, opts) {
  const opt = opts || {};
  const line = el('div', 'caption-line');
  if (opt.live) line.classList.add('is-live');
  if (opt.final) line.classList.add('is-final');
  if (author) line.appendChild(el('span', 'caption-author', author + '：'));
  line.appendChild(el('span', 'caption-text', text));
  if (opt.live && !opt.final) line.appendChild(el('span', 'caption-caret', ''));
  return line;
}

/** 字幕框的显隐：控制页永远显示（空框也要能选中、能拖），
 *  输出窗口是给观众看的画面，没字就整块不出现。 */
function setCaptionVisible(hasLines) {
  const cap = $('stage-caption');
  if (!cap) return;
  cap.classList.toggle('is-empty', !hasLines);
  cap.hidden = !hasLines && (outputMode || !stageFree);
}

function renderCaption(all) {
  const cap = $('stage-caption');
  const box = captionBox();
  if (!cap || !box) return;
  // 实时识别/输入预览正占据舞台时不要覆盖它：用户正看到的就是"正在说的话"，
  // 被一条落库消息顶掉会显得话没说完就消失。发送成功后会显式 clearLiveCaption()。
  if (liveCaptionOn) return;
  const recent = (all || []).filter((m) => (m.text || '').trim())
    .slice(-CAPTION_MAX_LINES);
  box.replaceChildren();
  for (const m of recent) {
    box.appendChild(captionLineNode(captionAuthorOf(m), m.text));
  }
  cap.classList.remove('is-live', 'is-final');
  setCaptionVisible(recent.length > 0);
  captionScrollToBottom();
}

function renderMessage(m) {
  const article = el('article', 'message');
  article.dataset.seq = String(m.seq);
  // 归属标记：打断时需要按成员停掉正在播的音频（见 onSpeakEvent）。
  article.dataset.memberId = m.member_id || '';
  const meta = el('small', 'meta');
  // 说话的人是谁要标出来：主持人 / 话筒 / agent。
  // 用 is_host + input_mode 判断，role 只是派生镜像。
  const authorMember = members.find((x) => x.display_name === m.author);
  let roleTag = 'agent';
  if (authorMember) {
    if (authorMember.is_host) roleTag = '主持人';
    else if (inputModeOf(authorMember) === 'microphone') roleTag = '话筒';
    else if (inputModeOf(authorMember) === 'external_audio') roleTag = '外部音源';
  } else if (m.role === 'user') {
    roleTag = '人';
  }
  meta.textContent = `#${m.seq} · ${captionAuthorOf(m)} · ${roleTag} · ${m.at || ''} · 来源 ${m.source || '?'}`;
  article.appendChild(meta);
  const body = el('p', 'body');
  renderText(body, m.text);
  article.appendChild(body);

  // 语音不在消息里播：统一交给串行播放队列（见 enqueueVoice）。
  // 以前每条消息挂一个 <audio> 并各自自动播，转录一刷新就整批重播，
  // 多个 agent 同时出声时更是直接叠在一起 —— 那正是"循环念 + 多声叠音"的来源。

  const status = el('small', 'delivery');
  const list = m.deliveries || [];
  if (!list.length) {
    status.textContent = '无自动投递（没有 @ 接收者，或策略为 off）';
  } else {
    status.textContent = list
      .map((d) => `${d.display_name || d.member_id}：${d.state}${d.reason ? '（' + d.reason + '）' : ''}`)
      .join('　|　');
  }
  article.appendChild(status);
  return article;
}

async function select(id) {
  revision += 1;
  room = id;
  if (stream) { stream.close(); stream = null; }
  const data = await api('/' + encodeURIComponent(id));
  members = data.members || [];
  roomData = data.room || null;
  recentDeliveries = data.deliveries || [];
  // 自由布局按房间独立记忆：换房间就把这一间自己的几何信息读出来。
  stageLayout = readStageLayout(id);
  // 这间房存的是"另一方向的默认构图"（没人拖过）时，跟着当前横竖屏换一套。
  syncOrientationPreset();
  applyStageLayout();
  fitStage();
  $('title').textContent = data.room.name;
  $('room-id').textContent = data.room.id;
  $('bulletin').textContent = data.room.bulletin || '';
  $('room-empty').hidden = true;
  $('room-detail').hidden = false;
  // 语音开关是房间级状态：进房间先跟后端对齐，别拿上一个房间的开关继续用。
  voiceEnabled = (roomData && roomData.voice_enabled) !== 0;
  autoplayAgent = voiceEnabled;
  // 主位偏好也是房间级的：切房间要换回这间房记住的主位（可能是 null = 主持人）。
  pinnedMemberId = loadPin(id);
  renderMembers();
  renderSpeakOrder();
  // 语音队列同样按房间隔离：上一间没播完的直接丢掉，新房间历史不补播。
  resetVoice();
  // 视频设备也是按房间记忆的：换房间先关掉上一间的流，再把这间房
  // 上次选过的设备带出来（没选过就停在占位项，由主持人明确选）。
  stopVideo();
  loadVideoDevices().catch(() => {});
  // 队列按房间隔离：切房间清掉上一间没说完的排队；输出窗口读控制页同步的状态。
  if (!outputMode) {
    speechQueue = [];
    speechActiveId = '';
    speechAwaitingSeen = false;
    writeSpeechQueueState();
  } else {
    syncSpeechFromStorage();
  }
  renderStage();
  pumpSpeechQueue();
  if (settingsOpen) fillRoomSettingsForm();
  try { localStorage.setItem('pilotv-room-last', id); } catch (e) { /* 忽略 */ }
  // 窄屏：选了房间就把房间抽屉收起来（否则它一直盖着刚打开的舞台）。
  if (document.documentElement.classList.contains('rooms-open')) setRoomsOpen(false);
  // 控制页切房间：输出窗口跟着切（它自己也会重接视频流）。
  notifyOutput({ room: id });
  // 引擎/模型列表只拉一次，但要等成员渲染完再拉：
  // fillVoices 依赖下拉框已经在 DOM 里。
  loadEngines().catch(showError);
  loadModels().catch(showError);
  if (!embedMode) await loadRooms();
  await loadTranscript();
  connectStream(id);
  // 初始化自动发送功能
  setupAutoSend();
  // 所有块都渲染完再排一次：这一遍才是"最终尺寸"（刷新前后必须一致）。
  scheduleFit();
}

/** 停掉某个成员正在播的语音（打断时用）。
 *  服务端合成的文件不删：他接着说的时候会合成新的，旧的留着可查。 */
function stopMemberAudio(mid) {
  stopVoice(mid);
}

/** room.speak 事件：先处理「打断/换人」的播放语义，再刷新数据。 */
function onSpeakEvent(event) {
  let payload = {};
  try { payload = JSON.parse((event && event.data) || '{}'); } catch (e) { payload = {}; }
  if (payload.state === 'interrupted') {
    const mid = payload.member_id || '';
    if (mid) suppressedAutoplay.add(mid);   // 本轮不再自动播它
    stopMemberAudio(mid);
  } else if (payload.state === 'awaiting') {
    // 「本轮」的边界是换人发言，不是换轮次：别人上位时清掉上一批抑制，
    // 但不清当前发言人自己（他正要播）。
    for (const mid of Array.from(suppressedAutoplay)) {
      if (mid !== payload.member_id) suppressedAutoplay.delete(mid);
    }
  }
  refreshRoom().catch(showError);
}

function connectStream(id) {
  if (stream) stream.close();
  stream = new EventSource(`${API}/${encodeURIComponent(id)}/events`);
  stream.onopen = () => {
    $('connection').textContent = '实时连接已建立';
    $('connection').dataset.state = 'live';
    loadTranscript().catch(showError);
  };
  stream.onerror = () => {
    $('connection').textContent = '实时连接中断，正在自动重连（并有定时刷新保底）';
    $('connection').dataset.state = 'down';
  };
  stream.addEventListener('room.speak', (event) => {
    // 有人开始发言：输入框的草稿预览该让位了（识别中的字幕不动）。
    clearMirrorDraft();
    onSpeakEvent(event);
  });
  stream.addEventListener('room.message', (event) => {
    clearMirrorDraft();
    // 主持人真的插话就让正在播的 agent 语音让路：后端也会打断（room.speak
    // interrupted），但那条事件要绕一圈；这里先静音，观众不会听到"两个人同时说"。
    // 但"随口附和"（嗯 / 对 / 好的…）不算插话：后端没打断，这里更不能掐声音，
    // 否则 agent 一句话说到一半就被切断，听起来正是"断断续续"。
    let payload = null;
    try { payload = JSON.parse((event && event.data) || '{}'); } catch (e) { payload = null; }
    const m = payload && payload.message;
    if (m && voicePlaying && (m.source || '') !== 'agent' && (m.role || '') !== 'bot'
        && !isCasualAck(m.text)) {
      stopVoice();
    }
    refreshRoom().catch(showError);
  });
  stream.addEventListener('room.delivery', () => {
    clearMirrorDraft();
    refreshRoom().catch(showError);
  });
  // 别的窗口（或 CLI）清屏后，本窗口也立刻清干净：不清的话字幕还挂在
  // 屏幕上，主持人以为没生效，又点一次按钮。
  stream.addEventListener('room.messages_cleared', () => {
    revision += 1;
    clearLiveCaption();
    resetVoice();
    stopVoice();
    loadTranscript().catch(showError);
    refreshRoom().catch(showError);
  });
}

async function removeMember(m) {
  if (!room) return;
  await api(`/${encodeURIComponent(room)}/members/${encodeURIComponent(m.member_id)}`, { method: 'DELETE' });
  // 被移除的人如果正占着主视频位，主位要跟着复位，否则主位指向一个不存在的成员。
  if (pinnedMemberId === m.member_id) {
    pinnedMemberId = null;
    writePin(room, null);
  }
  await select(room);
}

/** 禁言 / 解除禁言。
 *  后端会顺带把"正在进行的发言"掐掉并把游标越过他（见 orchestrator.speak_mute），
 *  所以这里只要 PATCH 完刷新就够，不需要前端自己补状态。
 */
async function setMemberMuted(m, muted) {
  if (!room || !m) return;
  const want = !!muted;
  await api(`/${encodeURIComponent(room)}/members/${encodeURIComponent(m.member_id)}`, {
    method: 'PATCH', body: { muted: want ? 1 : 0 },
  });
  setNotice(want
    ? `已禁言 @${m.display_name}：他不再读取房间内容，也不再被投递；`
      + '解除禁言后下次被点名会补齐禁言期间的未读内容。'
    : `已解除 @${m.display_name} 的禁言：下次被点名会读到禁言期间的全部未读内容。`);
  await select(room);
}

// ---------------------------------------------------------------- 语音

/** 拉 TTS 引擎与音色，填成员表单的两个下拉框。 */
async function loadEngines() {
  if (enginesLoaded) return;
  let data;
  try {
    const resp = await fetch('/api/artifacts/voice/engines', { credentials: 'same-origin', cache: 'no-store' });
    if (!resp.ok) return;  // 拉不到就算了，成员表单仍有默认值可用
    data = await resp.json();
  } catch (e) {
    return;  // 引擎列表是增强信息，失败不该挡住添加成员
  }
  enginesLoaded = true;
  engineCatalogCache = data;
  const engineSel = $('tts-engine');
  const voiceSel = $('tts-voice');
  for (const eng of (data.engines || [])) {
    const opt = el('option');
    opt.value = eng.id;
    opt.textContent = eng.available
      ? `${eng.label}${eng.voices.length ? '（' + eng.voices.length + ' 个音色）' : ''}`
      : `${eng.label}（不可用：${eng.unavailable_reason || '原因未知'}）`;
    if (!eng.available) opt.disabled = true;
    engineSel.appendChild(opt);
  }
  // 音色下拉：引擎切换时重填。这里先按第一个可用引擎填一次。
  const first = (data.engines || []).find((e) => e.available);
  if (first) fillVoices(first);
  engineSel.onchange = () => {
    const picked = (data.engines || []).find((e) => e.id === engineSel.value);
    if (picked) fillVoices(picked);
  };

  function fillVoices(eng) {
    voiceSel.replaceChildren();
    const def = el('option');
    def.value = '';
    def.textContent = eng.default_voice ? `（默认 ${eng.default_voice}）` : '（引擎默认）';
    voiceSel.appendChild(def);
    for (const v of (eng.voices || [])) {
      const id = typeof v === 'string' ? v : v.id;
      const label = typeof v === 'string' ? v : (v.label || v.id);
      const opt = el('option');
      opt.value = id;
      opt.textContent = label;
      voiceSel.appendChild(opt);
    }
  }
  // 编辑表单的引擎/音色下拉也用这批数据补齐。
  refreshEditorSelects();
}

/* ========================== 实时语音输入 ==========================
 * 目标是「边说边出字」，不是「说完再等两三秒」。三条链路，设置里可切：
 *
 *   · browser      Edge/Chrome 的 SpeechRecognition（走微软/Google 语音云）。
 *                  唯一真正逐字上屏的方案，实测延迟 0.3–1s，中文准确率高。
 *                  默认档 —— 用户的痛点是延迟，先把延迟打下来。
 *   · qwen3-remote leo-mac 上的 Qwen3-ASR（mlx-audio，OpenAI 兼容）。
 *                  单句转写 0.2–0.3s，但跨公网往返 1–3s，所以按 VAD
 *                  静音断句、逐句送，出来一句显示一句。数据只在自有机群间流转。
 *   · local        本机 FunASR SenseVoice。纯离线，但批式 + CPU 要 2–4s，
 *                  只作「断网也要有字」的兜底。
 *
 * 三条链路共用同一个出口：文字先写**直播舞台字幕**（#stage-caption 的实时预览，
 * 不落库），定稿部分再追加进对话框 textarea。点「发送」才真正进房间记录 ——
 * 预览是预览、消息是消息，两者不混。
 *
 * 另外对话框本身也做了「实时上屏」：任何输入法（含豆包输入法这类系统 IME）
 * 往 textarea 里打字/语音上屏时，字幕跟着走。豆包是 TSF 输入法，只能往焦点
 * 输入框上屏，网页拿不到它的语音流 —— 能做的就是把输入框内容实时镜像过去。
 */

const ASR_ENGINE_KEY = 'pilotv-asr-engine';
const ASR_MIRROR_KEY = 'pilotv-asr-mirror';
const ASR_ENGINES = {
  'local-input': { label: '本地输入法', hint: '系统 IME 语音输入（豆包/微软拼音等）' },
  'edge-tts': { label: 'Edge TTS', hint: '微软语音识别 · 逐字上屏' },
  'qwen4-asr': { label: 'Qwen4 ASR', hint: '通义千问语音 · 整句出字' },
};
let asrEngine = 'local-input';   // 当前引擎，默认本地输入法
let asrRunning = false;      // 是否正在采集/识别
let asrText = '';            // 本次会话已定稿的文字（不含输入框原有内容）
let asrBase = '';            // 开始识别时输入框里已有的内容
let liveCaptionOn = false;   // 实时字幕是否占据舞台（renderCaption 据此让位）
let mirrorOn = true;         // 输入框实时上屏（豆包等系统输入法）

function loadAsrPrefs() {
  try {
    const e = localStorage.getItem(ASR_ENGINE_KEY);
    if (e && ASR_ENGINES[e]) asrEngine = e;
    const m = localStorage.getItem(ASR_MIRROR_KEY);
    if (m === '0') mirrorOn = false;
  } catch (e) { /* 隐私模式：用默认值 */ }
}

function saveAsrEngine(value) {
  if (!ASR_ENGINES[value]) return;
  asrEngine = value;
  try { localStorage.setItem(ASR_ENGINE_KEY, value); } catch (e) { /* 忽略 */ }
  syncAsrEngineUi();
}

function syncAsrEngineUi() {
  const sel = $('asr-engine');
  if (sel && sel.value !== asrEngine) sel.value = asrEngine;
  const hint = $('asr-engine-hint');
  const info = ASR_ENGINES[asrEngine] || ASR_ENGINES['local-input'];
  if (hint) hint.textContent = info.hint;
  const mirror = $('asr-mirror');
  if (mirror) mirror.checked = mirrorOn;
}

/* ---- 直播舞台上的实时字幕 ---- */

/** 实时字幕：和落库消息共用文字框，但那一行加 .is-live 标记。
 *  进行中带跳动光标；结束时转 .is-final 留在框里给观众看。
 *  历史行不因为来了实时行就消失 —— 框里的内容是"滚动的最新几条"。 */
function renderLiveCaption(text, opts) {
  const cap = $('stage-caption');
  const box = captionBox();
  const body = String(text == null ? '' : text);
  if (!body.trim()) { clearLiveCaption(); return; }
  liveCaptionOn = true;
  if (!cap || !box) return;
  for (const old of Array.from(box.querySelectorAll('.caption-line.is-live'))) old.remove();
  const who = (opts && opts.author) || hostAuthorName();
  const final = !!(opts && opts.final);
  box.appendChild(captionLineNode(who, body, { live: true, final }));
  cap.classList.add('is-live');
  cap.classList.toggle('is-final', final);
  setCaptionVisible(true);
  captionScrollToBottom();
}

function clearLiveCaption() {
  const cap = $('stage-caption');
  const box = captionBox();
  liveCaptionOn = false;
  if (cap) cap.classList.remove('is-live', 'is-final');
  if (box) {
    for (const old of Array.from(box.querySelectorAll('.caption-line.is-live'))) old.remove();
  }
  setCaptionVisible(box ? box.children.length > 0 : false);
}

/** 字幕的当前文字（给"停止时是否要清空"判断用）。 */
function liveCaptionText() {
  const box = captionBox();
  const span = box && box.querySelector('.caption-line.is-live .caption-text');
  return span ? (span.textContent || '') : '';
}

/* ---- 输出出口：字幕 + 输入框 ---- */

/** 把一句**已定稿**的文字并进会话累积，并同步到字幕与输入框。
 *  输入框只写定稿部分 —— 未定稿的猜测文字浮在字幕上，不往 textarea 里塞，
 *  否则每来一个 interim 就要改写用户正在看的内容，光标会跳。 */
function commitAsrText(text) {
  const piece = String(text || '').trim();
  if (!piece) return;
  asrText = asrText ? `${asrText} ${piece}` : piece;
  const ta = $('send').elements.text;
  if (ta) ta.value = asrBase ? `${asrBase} ${asrText}` : asrText;
  renderLiveCaption(asrText);
}

/** 字幕上显示「已定稿 + 正在猜」的合并结果，但不写输入框。（保留给外部调用） */
function previewAsrText(pending) {
  const tail = String(pending || '').trim();
  const shown = [asrText, tail].filter(Boolean).join(' ');
  if (!shown) { renderLiveCaption('', { final: false }); return; }
  renderLiveCaption(shown, { final: false });
}

/* ---- 共同的状态与停止 ---- */

function setAsrUi(on) {
  const btn = $('record');
  const state = $('record-state');
  const info = ASR_ENGINES[asrEngine] || ASR_ENGINES['local-input'];
  if (btn) {
    btn.classList.toggle('recording', on);
    btn.setAttribute('aria-pressed', String(on));
    btn.title = on ? '停止实时语音输入' : '语音输入：实时转写到直播字幕';
  }
  if (state) {
    state.textContent = on
      ? `● 实时识别中 · ${info.label}${asrEngine === 'edge-tts' ? '（说完直接落字）' : '（整句出字）'}`
      : (asrText ? `已转写 ${asrText.length} 字` : '');
  }
  document.body.classList.toggle('asr-live', on);
}

/** 所有链路共用的收尾：停采集 → 留最后一句字幕在屏上。 */
function finishAsr(keepLast) {
  asrRunning = false;
  setAsrUi(false);
  setMicLive(false, 0);
  if (asrText) renderLiveCaption(asrText, { final: true });
  else if (!keepLast) clearLiveCaption();
}

/* ---- 链路一：浏览器内置识别（逐字） ---- */

let speechRec = null;
let speechWanted = false;
let speechFinalText = '';
let speechInterimText = '';
let speechRestartTimer = null;

function speechSupported() {
  return !!(window.SpeechRecognition || window.webkitSpeechRecognition);
}

function startBrowserAsr() {
  if (!speechSupported()) {
    showError(new Error('这个浏览器不支持实时识别（Edge/Chrome 才行）'));
    return false;
  }
  asrBase = ($('send').elements.text.value || '').trim();
  asrText = '';
  speechFinalText = '';
  speechInterimText = '';
  speechWanted = true;
  asrRunning = true;
  setAsrUi(true);
  newSpeechRec();
  return true;
}

function newSpeechRec() {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SR) return;
  const rec = new SR();
  rec.lang = 'zh-CN';
  rec.continuous = true;
  // interimResults：拿「还没定稿」的猜测字，这是能逐字上屏的前提。
  rec.interimResults = true;
  rec.maxAlternatives = 1;
  rec.onresult = onSpeechResult;
  rec.onerror = onSpeechError;
  // 浏览器识别这条路没有 VAD 采样，用它自己的"开口/停口"事件驱动画面提示。
  rec.onspeechstart = () => setMicLive(true, 0.6);
  rec.onspeechend = () => setMicLive(false, 0);
  rec.onend = () => {
    if (speechRec === rec) speechRec = null;
    // end 之前可能还有已定稿的尾巴：先并入跨实例累积，再决定要不要续一棒。
    // 不做这一步，每次自动重启都会把前面说的话从字幕里抹掉。
    flushSpeechInstance();
    if (!speechWanted) { finishAsr(true); return; }
    // continuous 模式在静音一两分钟后也会 end：自动续一棒，用户不用再点。
    if (speechRestartTimer) clearTimeout(speechRestartTimer);
    speechRestartTimer = setTimeout(() => {
      speechRestartTimer = null;
      if (speechWanted && !speechRec) {
        newSpeechRec();
        try { speechRec.start(); } catch (e) { /* 极端情况下已在运行 */ }
      }
    }, 250);
  };
  speechRec = rec;
  try { rec.start(); } catch (e) { /* 重复 start 会抛，忽略 */ }
}

/** "甲 + 乙" 两段文字拼接：任一侧为空就只留另一侧，不留前导空格。 */
function joinText(a, b) {
  const left = String(a || '').trim();
  const right = String(b || '').trim();
  if (!left) return right;
  if (!right) return left;
  return `${left} ${right}`;
}

/** 把当前识别实例的定稿文字并入跨实例累积，然后清空实例状态。
 *  浏览器会在静音后结束一次识别（我们随即重启），不 merge 就会丢话。 */
function flushSpeechInstance() {
  const piece = String(speechFinalText || '').trim();
  if (piece) asrText = joinText(asrText, piece);
  speechFinalText = '';
  speechInterimText = '';
}

function onSpeechResult(event) {
  let settled = '';
  let pending = '';
  // continuous 模式下 results 是「本次会话全量」，从 0 累加最省心；
  // 只认最新那段（resultIndex 起）在部分实现上会丢前半句。
  for (let i = 0; i < event.results.length; i += 1) {
    const r = event.results[i];
    const txt = (r[0] && r[0].transcript) || '';
    if (r.isFinal) settled += txt;
    else pending += txt;
  }
  speechFinalText = settled;
  speechInterimText = pending;
  // 输入框只放**已定稿**：asrText 是之前几轮实例的，settled 是本轮的。
  const full = joinText(asrText, settled);
  const ta = $('send').elements.text;
  if (ta) ta.value = joinText(asrBase, full);
  const shown = joinText(full, pending);
  if (shown) renderLiveCaption(shown, { final: false });
  else clearLiveCaption();
}

function onSpeechError(event) {
  const kind = (event && event.error) || '';
  // 静音/被打断是常态，不是错误 —— 让 onend 去续下一棒。
  if (kind === 'no-speech' || kind === 'aborted') return;
  speechWanted = false;
  if (kind === 'not-allowed' || kind === 'service-not-allowed') {
    showError(new Error('浏览器拒绝了麦克风或语音服务权限：检查地址栏的麦克风授权'));
    finishAsr(false);
    return;
  }
  // network / audio-capture / language-not-supported：换能用的链路，别让用户干等。
  if (kind === 'audio-capture') {
    showError(new Error('拿不到麦克风：设备被别的程序占用，或没有默认输入设备'));
    finishAsr(false);
    return;
  }
  const fallback = asrEngine === 'edge-tts' ? 'qwen4-asr' : 'local-input';
  console.warn('[asr] 浏览器识别失败，降级到', fallback, kind);
  showError(new Error(`浏览器语音服务不可用（${kind}），已切到 ${ASR_ENGINES[fallback].label} 重试`));
  asrEngine = fallback;
  syncAsrEngineUi();
  startVadAsr();
}

function stopBrowserAsr() {
  speechWanted = false;
  if (speechRestartTimer) { clearTimeout(speechRestartTimer); speechRestartTimer = null; }
  const rec = speechRec;
  speechRec = null;
  if (rec) { try { rec.stop(); } catch (e) { /* 已停 */ } }
  // 主动停止时 onend 可能不触发（部分实现），这里自己收尾，别等它。
  flushSpeechInstance();
  finishAsr(true);
}

/* ---- 链路二/三：VAD 分句 + 逐句转写（qwen3-remote / local） ---- */

const VAD_FRAME = 2048;        // 16k 下 128ms 一帧
const VAD_ONSET_FRAMES = 2;    // 连续有声 ~256ms 才算开口
const VAD_SILENCE_FRAMES = 4;  // 连续静音 ~512ms 算一句说完
const VAD_MAX_SECONDS = 12;    // 一直说不停时强制切句，别攒一条无穷长的

let vadStream = null;
let vadCtx = null;
let vadSrc = null;
let vadNode = null;
let vadBuf = [];               // Float32Array[]
let vadBufFrames = 0;
let vadSpeaking = false;
let vadLoud = 0;
let vadSilence = 0;
let vadNoise = 0.006;          // 噪声底（自适应）
let vadQueue = Promise.resolve();
let vadPending = 0;            // 排队中/在途的句子数

async function startVadAsr() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showError(new Error('这个浏览器不支持录音（需要 getUserMedia）'));
    return;
  }
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Ctx) { showError(new Error('这个浏览器没有 WebAudio，无法分句')); return; }
  // 外部音源身份用绑定的设备（线路输入/虚拟声卡）；主持人用系统默认话筒。
  const isExternal = voiceSourceMode !== 'host';
  const audioConstraints = (isExternal && audioInputDeviceId)
    ? { audio: { deviceId: { exact: audioInputDeviceId } } }
    : { audio: true };
  try {
    vadStream = await navigator.mediaDevices.getUserMedia(audioConstraints);
  } catch (err) {
    showError(new Error((isExternal ? '拿不到所选音源设备' : '拿不到麦克风')
      + '：' + ((err && err.message) || err)));
    return;
  }
  // 让浏览器直接给 16k：省掉自己重采样，模型也只吃这个采样率。
  try {
    vadCtx = new Ctx({ sampleRate: 16000 });
  } catch (e) {
    vadCtx = new Ctx();
  }
  asrBase = ($('send').elements.text.value || '').trim();
  asrText = '';
  vadBuf = [];
  vadBufFrames = 0;
  vadSpeaking = false;
  vadLoud = 0;
  vadSilence = 0;
  vadPending = 0;
  vadQueue = Promise.resolve();
  asrRunning = true;
  vadSrc = vadCtx.createMediaStreamSource(vadStream);
  vadNode = vadCtx.createScriptProcessor(VAD_FRAME, 1, 1);
  vadNode.onaudioprocess = onVadFrame;
  // ScriptProcessor 必须接到 destination 才会被驱动；用一个静音增益
  // 把它接出去，避免把麦克风原声回放成啸叫。
  const mute = vadCtx.createGain();
  mute.gain.value = 0;
  vadSrc.connect(vadNode);
  vadNode.connect(mute);
  mute.connect(vadCtx.destination);
  setAsrUi(true);
}

function stopVadAsr() {
  const finish = () => {
    if (vadBufFrames > 0) flushVadSentence();
    if (vadStream) vadStream.getTracks().forEach((t) => t.stop());
    if (vadNode) { try { vadNode.disconnect(); } catch (e) { /* 已断 */ } }
    if (vadSrc) { try { vadSrc.disconnect(); } catch (e) { /* 已断 */ } }
    if (vadCtx) { try { vadCtx.close(); } catch (e) { /* 已关 */ } }
    vadStream = null; vadCtx = null; vadSrc = null; vadNode = null;
    // 队列里最后几句还在转写：等它们回来再收尾，别把字吞掉。
    vadQueue.finally(() => finishAsr(true));
  };
  finish();
}

function rmsOf(frame) {
  let sum = 0;
  for (let i = 0; i < frame.length; i += 1) sum += frame[i] * frame[i];
  return Math.sqrt(sum / frame.length);
}

function onVadFrame(event) {
  if (!asrRunning) return;
  const input = event.inputBuffer.getChannelData(0);
  const frame = new Float32Array(input.length);
  frame.set(input);
  const rms = rmsOf(frame);
  // 噪声底慢速跟随（只在非说话时更新），阈值随环境自动抬高/降低：
  // 安静房间能捕捉气声，嘈杂环境不会把底噪当说话。
  if (!vadSpeaking) vadNoise = vadNoise * 0.95 + rms * 0.05;
  const threshold = Math.max(0.008, vadNoise * 3);
  const loud = rms > threshold;

  // 话筒输入 → 画面提示：onset 还差一帧时就先亮（比 VAD 判定快 128ms，
  // 观众不会觉得"人都开口了画面还没反应"）；`vadSpeaking` 覆盖整句（含换气停顿）。
  setMicLive(vadSpeaking || (loud && vadLoud + 1 >= VAD_ONSET_FRAMES),
    Math.min(1, rms / 0.18));

  if (!vadSpeaking) {
    if (loud) {
      vadLoud += 1;
      if (vadLoud >= VAD_ONSET_FRAMES) {
        vadSpeaking = true;
        vadSilence = 0;
        vadBuf = [frame];
        vadBufFrames = 1;
      }
    } else {
      vadLoud = 0;
    }
    return;
  }

  vadBuf.push(frame);
  vadBufFrames += 1;
  if (loud) vadSilence = 0; else vadSilence += 1;
  const seconds = (vadBufFrames * VAD_FRAME) / (vadCtx ? vadCtx.sampleRate : 16000);
  if (vadSilence >= VAD_SILENCE_FRAMES || seconds >= VAD_MAX_SECONDS) {
    vadSpeaking = false;
    vadLoud = 0;
    flushVadSentence();
  }
}

/** 把当前缓冲切成一句送转写，然后清空缓冲准备下一句。 */
function flushVadSentence() {
  const chunks = vadBuf;
  vadBuf = [];
  vadBufFrames = 0;
  if (!chunks.length) return;
  const rate = vadCtx ? vadCtx.sampleRate : 16000;
  const blob = pcmToWav(chunks, rate);
  // 太短（<200ms）多半是咳嗽/键盘声，送给模型只会得到一句幻觉。
  if (blob.size < 44 + rate * 0.2 * 2) return;
  vadPending += 1;
  const engine = asrEngine;
  vadQueue = vadQueue.then(async () => {
    try {
      const text = await transcribeBlob(blob, 'chunk.wav', engine);
      commitAsrText(text);
    } catch (err) {
      showError(err);
    } finally {
      vadPending -= 1;
    }
  }).catch(() => { vadPending -= 1; });
}

/** Float32 PCM 分片 → 16-bit 单声道 WAV。 */
function pcmToWav(chunks, rate) {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const view = new DataView(new ArrayBuffer(44 + total * 2));
  const tag = (at, text) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(at + i, text.charCodeAt(i));
  };
  tag(0, 'RIFF');
  view.setUint32(4, 36 + total * 2, true);
  tag(8, 'WAVE');
  tag(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);          // PCM
  view.setUint16(22, 1, true);          // 单声道
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);   // 字节率
  view.setUint16(32, 2, true);          // 块对齐
  view.setUint16(34, 16, true);         // 位深
  tag(36, 'data');
  view.setUint32(40, total * 2, true);
  let at = 44;
  for (const c of chunks) {
    for (let i = 0; i < c.length; i += 1) {
      const s = Math.max(-1, Math.min(1, c[i]));
      view.setInt16(at, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      at += 2;
    }
  }
  return new Blob([view], { type: 'audio/wav' });
}

/* ---- 统一开关 ---- */

/** 语音输入开关：点一下开始实时转写，再点停止。 */
async function toggleRecord() {
  clearError();
  if (asrRunning) {
    if (asrEngine === 'browser') stopBrowserAsr();
    else stopVadAsr();
    return;
  }
  if (!hostMicOn()) {
    showError(new Error('话筒已静音：先在设置里开启话筒'));
    return;
  }
  if (!room) { showError(new Error('请先选一个房间')); return; }
  // 录音前把输入框聚焦：豆包这类系统输入法要往焦点框里上屏，
  // 聚焦之后它的语音输入才会落到我们这张表单里。
  try { $('send').elements.text.focus(); } catch (e) { /* 忽略 */ }
  if (asrEngine === 'edge-tts') {
    if (startBrowserAsr()) return;
    asrEngine = 'qwen4-asr';
    syncAsrEngineUi();
  }
  await startVadAsr();
}

/** 浏览器录音（webm/opus、mp4/aac）→ 16kHz 单声道 WAV。
 *
 *  为什么必须在客户端转：本机 FunASR(SenseVoice) 只认 wav/mp3/flac，而
 *  MediaRecorder 只会吐 webm/opus（Chrome/Edge）或 mp4/aac（Safari）。
 *  直接上传的结局是 `read audio failed`，用户按着话筒说半天一个字都没有，
 *  界面上只剩一句"转写失败" —— 看起来就像房间不回话。
 *
 *  做法：WebAudio 解码成 PCM → OfflineAudioContext 重采样到 16k 单声道
 *  （引擎要的就是这个采样率）→ 手写 44 字节头 + 16-bit PCM。
 *  不支持这些 API 或解码失败时返回 null，调用方原样上传。
 */
async function blobToWav16k(blob) {
  const Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const Ctx = window.AudioContext || window.webkitAudioContext;
  if (!Offline || !Ctx || typeof blob.arrayBuffer !== 'function') return null;
  const bytes = await blob.arrayBuffer();
  const probe = new Ctx();
  let decoded;
  try {
    decoded = await new Promise((resolve, reject) => {
      const p = probe.decodeAudioData(bytes, resolve, reject);
      // 老 Safari 只支持回调式：没有返回值时不要再去 await undefined。
      if (p && typeof p.then === 'function') p.then(resolve, reject);
    });
  } catch (e) {
    return null;
  } finally {
    try { probe.close(); } catch (e) { /* 忽略 */ }
  }
  const rate = 16000;
  const frames = Math.max(1, Math.ceil(decoded.duration * rate));
  const offline = new Offline(1, frames, rate);
  const src = offline.createBufferSource();
  src.buffer = decoded;
  src.connect(offline.destination);
  src.start();
  const pcm = (await offline.startRendering()).getChannelData(0);

  const view = new DataView(new ArrayBuffer(44 + pcm.length * 2));
  const tag = (at, text) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(at + i, text.charCodeAt(i));
  };
  tag(0, 'RIFF');
  view.setUint32(4, 36 + pcm.length * 2, true);
  tag(8, 'WAVE');
  tag(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);          // PCM
  view.setUint16(22, 1, true);          // 单声道
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);   // 字节率
  view.setUint16(32, 2, true);          // 块对齐
  view.setUint16(34, 16, true);         // 位深
  tag(36, 'data');
  view.setUint32(40, pcm.length * 2, true);
  for (let i = 0, at = 44; i < pcm.length; i += 1, at += 2) {
    const s = Math.max(-1, Math.min(1, pcm[i]));
    view.setInt16(at, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([view], { type: 'audio/wav' });
}

// UI 下拉是给人看的，后端只认 ""（自动：本地优先、失败回远端）/ local /
// qwen3-remote。以前把 local-input、qwen4-asr 原样上传，结果 qwen4-asr
// 走不到远端、还把本地失败后的回退关掉，只报「FunASR 没有产出片段」。
// 后端也做了同样的别名归一化（兼容老客户端），这里再显式翻一次，契约清楚。
const ASR_BACKEND_ENGINE = {
  'local-input': '',            // 默认：交给后端挑，本地不行就用远端
  'edge-tts': '',               // 浏览器识别走前端；真上传也按自动处理
  'qwen4-asr': 'qwen3-remote',
};

/** 把一个音频 blob 送去转写，返回文字。engine 不给就交给后端挑（本地优先）。 */
async function transcribeBlob(blob, filename, engine) {
  const form = new FormData();
  // 字段名必须是 audio —— 后端 _read_voice_upload 认的就是这个。
  form.append('audio', blob, filename || 'room-voice.webm');
  const backendEngine = ASR_BACKEND_ENGINE[engine] || '';
  if (backendEngine) form.append('engine', backendEngine);
  const resp = await fetch('/api/artifacts/voice/transcribe', {
    method: 'POST', credentials: 'same-origin', body: form,
  });
  if (!resp.ok) {
    // 后端失败时给的是 JSON（{"error":...}）。原样拼进去等于让用户读 JSON，
    // 统一走 roomErrorText 翻成一句人话。
    let body = null;
    try { body = await resp.json(); } catch (e) { body = null; }
    throw new Error('转写失败：' + roomErrorText(resp.status, body));
  }
  const data = await resp.json();
  if (!data.text) throw new Error('转写没有返回文字');
  return data.text;
}

/* ---- 输入框实时上屏：任意输入法（含豆包输入法）----
 * 豆包输入法是 TSF 输入法，只能把字上屏到**焦点输入框**，网页拿不到它的
 * 语音流。所以"用豆包边说边出字"的落地方式就是：盯着 textarea 的变化，
 * 实时镜像到直播字幕。任何输入法（微软拼音、搜狗、豆包）都因此受益。
 *
 * 这是**草稿**预览，不是消息：8 秒没有新输入就自动撤下，否则它会一直
 * 霸着字幕位、把别人的新消息挡掉（renderCaption 见到 liveCaptionOn 会让位）。 */
let mirrorTimer = null;
let mirrorExpire = null;

function clearMirrorDraft() {
  if (mirrorTimer) { clearTimeout(mirrorTimer); mirrorTimer = null; }
  if (mirrorExpire) { clearTimeout(mirrorExpire); mirrorExpire = null; }
  if (!asrRunning) clearLiveCaption();
}

function onComposerInput() {
  if (!mirrorOn) return;
  const ta = $('send').elements.text;
  if (!ta) return;
  if (asrRunning) return;   // 识别中：以识别结果为准，别跟它抢字幕
  if (mirrorTimer) clearTimeout(mirrorTimer);
  mirrorTimer = setTimeout(() => {
    mirrorTimer = null;
    const text = (ta.value || '').trim();
    if (!text) { clearLiveCaption(); return; }
    renderLiveCaption(text, { final: true, author: hostAuthorName() });
    if (mirrorExpire) clearTimeout(mirrorExpire);
    mirrorExpire = setTimeout(() => {
      mirrorExpire = null;
      // 用户可能只是打了一半去干别的：撤下草稿，让位给真实消息。
      if (!asrRunning) clearLiveCaption();
    }, 8000);
  }, 220);
}

$('record').onclick = () => toggleRecord().catch(showError);

// 语音开关取代了原来独立的「自动播放」小按钮：语音室开/关本身就是这件事，
// 摆两个语义重叠的开关只会让人不知道该点哪个。

function onForm(id, handler) {
  $(id).onsubmit = async (event) => {
    event.preventDefault();
    clearError();
    const button = event.target.querySelector('button[type=submit]');
    // dataset.submitLabel 让"添加角色/保存修改"这类可变文案在提交后仍正确恢复：
    // 编辑态切换会改按钮文字，不能用提交那一刻的快照把它盖回去。
    const label = button ? (button.dataset.submitLabel || button.textContent) : '';
    if (button) { button.disabled = true; button.textContent = '处理中…'; }
    try {
      await handler(Object.fromEntries(new FormData(event.target)));
    } catch (err) {
      showError(err);
    } finally {
      if (button) { button.disabled = false; button.textContent = button.dataset.submitLabel || label; }
      // 恢复文案后再让"客观条件"说了算：人数满 / 话筒静音时按钮必须重新禁上，
      // 否则上面那行 disabled=false 会把闸门顺手拆掉。
      applyComposerLocks();
      applyMemberFormLocks();
    }
  };
}

onForm('create', async (data) => {
  const out = await api('', {
    method: 'POST',
    body: {
      name: data.name,
      bulletin: data.bulletin || '',
      // 语音室默认点名制：别的策略会让角色自转，用户明确要求"只有主持人点名才能说"。
      respond_policy: data.respond_policy || 'rollcall',
      // 人数上限（1..9，含主持人）：建的时候就能定，省得建完再进设置改。
      capacity: Number(data.capacity) || 6,
    },
  });
  $('create').reset();
  await loadRooms();
  await select(out.room.id);
  // 新建出来的是空房间：直接把下一步说清楚，并把焦点送到「添加角色」。
  // 不这么做，用户会停在空白房间里点「下一位」，拿到一个 409 以为房间没建成。
  setNotice(`房间「${out.room.name}」已创建。下一步：在「房间设置」里加成员`
    + `（第一个建议勾「设为主持人」），再把模型角色加入发言顺序。`);
  // 添加角色的表单现在收在设置抽屉的「成员」区：创建完把抽屉和添加面板一起打开，
  // 焦点落到显示名，让"创建完下一步加人"这条路径一步到位。
  setSettingsOpen(true);
  const panel = $('add-member-panel');
  if (panel) panel.open = true;
  const nameInput = $('member') && $('member').querySelector('input[name=display_name]');
  if (nameInput) nameInput.focus({ preventScroll: true });
});

/** 输入方式与表单字段的联动。
 *  设置界面只留用户要选的：模型下拉只有 model 成员显示；session key 由后端
 *  自动生成（字段始终隐藏）；话筒/外部音源不背"会话必填"的校验。
 */
function syncSessionField() {
  const mode = ($('member-input-mode') || {}).value || 'model';
  // 模型选择只有 model 成员需要。
  const modelLabel = document.querySelector('#member [data-f="model-field"]');
  if (modelLabel) modelLabel.hidden = mode !== 'model';
  // 平板 App 也从模型下拉选：android_app 模式同样显示它。
  if (modelLabel && mode === 'android_app') modelLabel.hidden = false;
  if (mode !== 'model') {
    const custom = $('model-custom-field');
    if (custom) custom.hidden = true;
  }
  const field = $('session-field');
  if (field) field.hidden = true; // 后端自动生成，界面永不显示
  const input = field ? field.querySelector('input[name=session_key]') : null;
  if (input) input.required = false;
  // 外部音源才显示设备选择：线路输入/虚拟声卡/其它 app 路由进来的音源。
  const audioField = $('audio-device-field');
  if (audioField) audioField.hidden = mode !== 'external_audio';
  const audioSel = $('audio-device-select');
  if (audioSel) audioSel.required = mode === 'external_audio';

  // 安卓 App 专用字段
  const androidAppField = $('android-app-field');
  if (androidAppField) androidAppField.hidden = mode !== 'android_app';
  const androidAppInput = androidAppField ? androidAppField.querySelector('input[name=android_app_package]') : null;
  if (androidAppInput) androidAppInput.required = mode === 'android_app';

  const adbDeviceField = $('adb-device-field');
  if (adbDeviceField) adbDeviceField.hidden = mode !== 'android_app';
  const androidConfigField = $('android-config-field');
  if (androidConfigField) androidConfigField.hidden = mode !== 'android_app';
}

if ($('member-input-mode')) {
  $('member-input-mode').onchange = syncSessionField;
  syncSessionField();
}
if ($('member-model')) {
  $('member-model').onchange = () => { syncModelField(); syncSessionField(); };
  syncModelField();
}

/** 从一张成员表单（添加表单或编辑副本）组装提交 body。
 *  editing=true 时保留人格/背景的空串（显式清空），并沿用会话/模型旧值口径。
 */
function memberBodyFromForm(form, editing) {
  const data = Object.fromEntries(new FormData(form));
  // 模型取值：下拉选的是库里的 id；选「自定义」才读文本框。
  // 空值 = 不指定（用会话默认模型），由下面的"空值删除"循环剔掉。
  const pickedModel = (data.model || '').trim();
  const model = pickedModel === MODEL_CUSTOM
    ? (data.model_custom || '').trim()
    : pickedModel;
  // 模型下拉里选了平板 App（android:*）→ 自动切到 android_app 通道并填包名，
  // 复用后端既有 ADB 链路。model 字段清空：android_app 成员不靠它选模型。
  const androidApp = androidAppByModel(pickedModel);
  const effectiveMode = androidApp ? 'android_app' : (data.input_mode || 'model');
  const effectivePackage = androidApp ? androidApp.package : (data.android_app_package || '').trim();
  const body = {
    display_name: data.display_name,
    input_mode: effectiveMode,
    // ★ is_host 恒发 0/1：0 是"不是主持/取消主持"的有效值，绝不能省。
    //   放进下面的"空值删除"循环会让它永远发不出去，主持人也就取消不掉。
    is_host: data.is_host ? 1 : 0,
    character: (data.character || '').trim(),
    background: (data.background || '').trim(),
    session_key: (data.session_key || '').trim(),
    model,
    tts_engine: (data.tts_engine || '').trim(),
    tts_voice: (data.tts_voice || '').trim(),
    // 安卓 App 专用字段（模型下拉选平板 App 时用自动翻译出的包名）
    android_app_package: effectivePackage,
    adb_device_id: (data.adb_device_id || '').trim(),
    android_app_config_json: (data.android_app_config_json || '').trim(),
  };
  if (androidApp) body.model = ''; // android_app 不靠 model 字段选模型
  // 外部音源成员把绑定的设备塞进 profile_json（后端把它当自由 JSON 字符串存取），
  // 这样不必为音源设备单开一列；编辑时即使清空设备也显式写空对象，覆盖旧绑定。
  if (data.input_mode === 'external_audio') {
    body.profile_json = JSON.stringify({ audio_device: data.audio_device || '' });
  }
  // 其余字符串字段"空串即不传"：store 里 None 和 '' 是两回事，
  // 发了空串会把「没配」写成「配了个空值」。
  // 编辑态例外：人格/背景显式发空串 = 清空；会话/模型/音色仍沿用旧值，
  // 免得编辑时手一滑把 model 成员必需的 session_key 抹掉。
  for (const k of ['session_key', 'model', 'tts_engine', 'tts_voice']) {
    if (!body[k]) delete body[k];
  }
  if (!editing) {
    for (const k of ['character', 'background']) if (!body[k]) delete body[k];
  }
  return body;
}

onForm('member', async (data) => {
  if (!room) throw new Error('请先选一个房间');
  // 现在的 #member 表单只用于「添加角色」；编辑走各卡片里的克隆副本。
  // editingMemberId 仍保留兼容旧入口（若外部仍调用 startEditMember 也能工作）。
  const editing = editingMemberId;
  const form = $('member');
  const body = memberBodyFromForm(form, !!editing);
  if (editing) {
    await api(`/${encodeURIComponent(room)}/members/${encodeURIComponent(editing)}`,
      { method: 'PATCH', body });
  } else {
    await api(`/${encodeURIComponent(room)}/members`, { method: 'POST', body });
  }
  cancelEditMember(); // 清编辑态、reset 表单、恢复「添加角色」文案
  // 添加表单收进 details：加完就合上，避免它一直占着抽屉。
  const panel = $('add-member-panel');
  if (panel) panel.open = false;
  await select(room);
  setNotice(editing ? '角色设置已保存。' : '角色已添加。');
});

// 「取消编辑」：放弃当前载入的角色，回到添加形态。
if ($('member-cancel-edit')) $('member-cancel-edit').onclick = cancelEditMember;

$('speak-order-add-btn').onclick = () => {
  const mid = $('speak-order-add').value;
  if (!mid || !room) return;
  const order = ((roomData && roomData.speak_order) || []).slice();
  if (order.includes(mid)) return;
  order.push(mid);
  patchSpeakOrder(order).catch(showError);
};

// 一键把全部模型角色按成员顺序排进来：房间刚建好时最常做的事，
// 一个个加太慢，也最容易剩下一个空顺序然后点「下一位」拿 409。
$('speak-order-add-all').onclick = () => {
  if (!room) return;
  const order = ((roomData && roomData.speak_order) || []).slice();
  let added = 0;
  for (const m of members) {
    if (inputModeOf(m) !== 'model') continue;
    if (order.includes(m.member_id)) continue;
    order.push(m.member_id);
    added += 1;
  }
  if (!added) {
    showError(new Error(order.length
      ? '所有模型角色都已经在发言顺序里了。'
      : '还没有模型角色：先在下方「添加角色」里加几个（输入方式选 model）。'));
    return;
  }
  clearError();
  patchSpeakOrder(order).catch(showError);
};

$('speak-next').onclick = () => {
  // 一轮走完显示「再来一轮」：先显式 restart（只重置轮次），再推进下一位。
  if (roomData && roomData.speak_state === 'round_done') {
    postSpeak('restart').then(() => postSpeak('next')).catch(showError);
  } else {
    postSpeak('next').catch(showError);
  }
};

$('speak-skip').onclick = () => postSpeak('skip').catch(showError);

// 打断：让正在发言的角色立刻停（游标不动，主持人可以直接说「继续」把它叫回来）。
$('speak-interrupt').onclick = () => postSpeak('interrupt').catch(showError);

// 清除对话历史按钮（composer 上的快捷入口，与设置抽屉里的 clear-transcript 等价）
$('clear-history').onclick = async () => {
  if (!room) { setNotice('请先选一个房间'); return; }
  if (!window.confirm('清除本房间的全部发言历史？字幕、排队语音和点名队列都会清空；成员与设置保留。')) return;
  const btn = $('clear-history');
  btn.disabled = true;
  try {
    const out = await api('/' + encodeURIComponent(room) + '/messages',
      { method: 'DELETE' });
    // 本地立刻清，不等 SSE / 10 秒轮询，点完立刻看到干净画面。
    revision += 1;                       // 让在途的 loadTranscript 结果作废
    $('messages').replaceChildren();
    $('messages-empty').hidden = false;
    renderCaption([]);
    clearLiveCaption();
    asrText = '';
    cancelAutoSend();                    // 输入框里可能有待触发的自动发送，一并取消
    const textEl = $('send').elements.text;
    textEl.value = '';
    asrBase = '';                        // 清屏后输入基线归零，避免 ASR 拼接错位
    resetVoice();
    stopVoice();
    if (!outputMode) {
      speechQueue = [];
      speechActiveId = '';
      speechAwaitingSeen = false;
      writeSpeechQueueState();
    }
    setNotice(`已清空 ${Number(out && out.removed) || 0} 条发言记录；成员与设置保留。`);
    await loadTranscript();
    refreshRoom().catch(showError);
  } catch (err) {
    showError(err);
  } finally {
    btn.disabled = false;
  }
};

// 输入即发送：监听输入框的 input 事件，实现自动发送。
// setupAutoSend() 每次选房间都会调（textarea 元素可能被重建），必须幂等：
// 重复挂 listener 会让一次 input 触发 N 个定时器/处理器（手机长文卡死、偶发重复消息的元凶）。
let autoSendTimer = null;
const AUTO_SEND_DELAY = 800; // 延迟 800ms 发送，避免频繁触发

/** 取消待触发的自动发送（手动 Enter / 清屏时用）。 */
function cancelAutoSend() {
  if (autoSendTimer) {
    clearTimeout(autoSendTimer);
    autoSendTimer = null;
  }
}

/** 把输入框内容立刻发出（Enter / 自动发送共用）。opts.quiet=true 时失败只记 console。 */
async function sendComposerText(textarea, opts = {}) {
  const quiet = !!opts.quiet;
  if (!room) { if (!quiet) showError(new Error('请先选一个房间')); return false; }
  const text = (textarea.value || '').trim();
  if (!text) return false;

  if (!hostMicOn()) {
    if (!quiet) showError(new Error("话筒已静音：在设置里开启话筒后才能发言"));
    return false;
  }

  const author = hostAuthorName();
  const signature = JSON.stringify([room, author, text]);

  // 幂等键：同一条消息重试（网络抖动、按钮连点）只落一条。
  if (!pendingSend || pendingSend.signature !== signature) {
    pendingSend = { signature, key: crypto.randomUUID() };
  }

  try {
    await api(`/${encodeURIComponent(room)}/messages`, {
      method: 'POST',
      body: {
        text: text,
        author,
        role: 'user',
        source: 'human',
        idempotency_key: pendingSend.key,
      },
    });
    pendingSend = null;
    textarea.value = '';
    // 发送成功：预览让位给落库消息。不清这一下，renderCaption 会因为
    // liveCaptionOn 一直早退，新消息永远上不了字幕。
    clearLiveCaption();
    asrText = '';
    await loadTranscript();
    return true;
  } catch (err) {
    // 自动发送失败时不显示错误，避免干扰用户输入（回车手动发送则照常弹错）。
    if (quiet) console.warn('[AutoSend] 发送失败:', err);
    else showError(err);
    return false;
  }
}

function setupAutoSend() {
  const textarea = $('send').elements.text;
  if (!textarea) return;
  if (textarea.dataset.autosendReady === '1') return; // 幂等：同一元素只挂一次
  textarea.dataset.autosendReady = '1';

  textarea.addEventListener('input', () => {
    // 清除之前的定时器
    if (autoSendTimer) {
      clearTimeout(autoSendTimer);
    }

    // 设置新的定时器
    autoSendTimer = setTimeout(() => { sendComposerText(textarea, { quiet: true }); }, AUTO_SEND_DELAY);
  });

  // 监听回车键（Shift+Enter 换行，Enter 立即发送）
  textarea.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' || e.shiftKey) return;
    const text = (textarea.value || '').trim();
    if (!text) return; // 空内容不拦截，让浏览器默认行为（提交空表单由 required 挡住）
    e.preventDefault();
    // 清除定时器，避免 800ms 后再发一遍旧内容
    if (autoSendTimer) {
      clearTimeout(autoSendTimer);
      autoSendTimer = null;
    }
    sendComposerText(textarea, { quiet: false });
  });
}

// 保留原有的表单提交处理（用于兼容性和回退）
onForm('send', async (data) => {
  if (!room) throw new Error('请先选一个房间');
  // 对话框就是主持发言：静音守卫不能只靠 disabled
  //（回车提交/脚本触发会绕过它，后端还有 409 兜底）。
  if (!hostMicOn()) throw new Error('话筒已静音：在设置里开启话筒后才能发言');
  if (!(data.text || '').trim()) throw new Error('消息正文不能为空');

  // 署名取设置里配的主持人显示名，不在对话框里手填。
  const author = hostAuthorName();
  const signature = JSON.stringify([room, author, data.text]);
  // 幂等键：同一条消息重试（网络抖动、按钮连点）只落一条。
  if (!pendingSend || pendingSend.signature !== signature) {
    pendingSend = { signature, key: crypto.randomUUID() };
  }
  await api(`/${encodeURIComponent(room)}/messages`, {
    method: 'POST',
    body: {
      text: data.text,
      author,
      role: 'user',
      source: 'human',
      idempotency_key: pendingSend.key,
    },
  });
  pendingSend = null;
  $('send').elements.text.value = '';
  // 发送成功：预览让位给落库消息。不清这一下，renderCaption 会因为
  // liveCaptionOn 一直早退，新消息永远上不了字幕。
  clearLiveCaption();
  asrText = '';
  await loadTranscript();
});

$('refresh').onclick = () => loadRooms().then(() => (room ? select(room) : null)).catch(showError);

// ---------------------------------------------------------------- 舞台开关

$('toggle-voice').onclick = () => {
  // 用户手动切开关 = 明确意图：清掉"本轮不自动播"的抑制。
  suppressedAutoplay.clear();
  setVoiceEnabled(!voiceEnabled).catch(showError);
};

$('toggle-video').onclick = () => {
  if (videoStream) stopVideo();
  else startVideo().catch(showError);
};

$('toggle-transparent').onclick = () => applyTransparent(!transparentMode);

$('open-settings').onclick = () => setSettingsOpen(!settingsOpen);
$('close-settings').onclick = () => setSettingsOpen(false);

/** 主持话筒开关：静音 = 发不出内容（前端锁输入 + 后端 409 兜底）。
 *  失败要把按钮回滚 —— 界面上显示"已静音"而后端仍能发，比不许发更糟。
 */
$('mic-toggle').onclick = () => {
  if (!room) return;
  const next = !hostMicOn();
  const btn = $('mic-toggle');
  if (btn) {
    btn.disabled = true;
    btn.textContent = next ? '🎙 话筒开' : '🔇 话筒已静音';
    btn.setAttribute('aria-pressed', String(next));
  }
  (async () => {
    try {
      const out = await api('/' + encodeURIComponent(room), {
        method: 'PATCH', body: { host_mic_on: next ? 1 : 0 },
      });
      if (roomData && out && out.room) roomData.host_mic_on = out.room.host_mic_on;
      else if (roomData) roomData.host_mic_on = next ? 1 : 0;
      setNotice(next
        ? '话筒已开启：现在说话就是发言。'
        : '话筒已静音：主持人不再发送任何内容（输入与录音已锁住）。');
    } catch (err) {
      showError(err);
    } finally {
      renderLiveControls();
    }
  })();
};

/** 清屏：删掉房间全部发言历史。字幕、语音队列、点名队列一起清，
 *  但成员/人格/发言顺序都保留 —— 主持人只是把画面和记录重新开始。 */
if ($('clear-transcript')) {
  $('clear-transcript').onclick = () => {
    if (!room) { setNotice('请先选一个房间'); return; }
    if (!window.confirm('清除本房间的全部发言历史？字幕、排队语音和点名队列都会清空；成员与设置保留。')) return;
    const btn = $('clear-transcript');
    btn.disabled = true;
    (async () => {
      try {
        const out = await api('/' + encodeURIComponent(room) + '/messages',
          { method: 'DELETE' });
        // 本地立刻清，不等 SSE / 10 秒轮询，点完立刻看到干净画面。
        revision += 1;                       // 让在途的 loadTranscript 结果作废
        $('messages').replaceChildren();
        $('messages-empty').hidden = false;
        renderCaption([]);
        clearLiveCaption();
        asrText = '';
        cancelAutoSend();                    // 输入框里可能有待触发的自动发送，一并取消
        const textEl = $('send').elements.text;
        textEl.value = '';
        asrBase = '';                        // 清屏后输入基线归零，避免 ASR 拼接错位
        resetVoice();
        stopVoice();
        if (!outputMode) {
          speechQueue = [];
          speechActiveId = '';
          speechAwaitingSeen = false;
          writeSpeechQueueState();
        }
        setNotice(`已清空 ${Number(out && out.removed) || 0} 条发言记录；成员与设置保留。`);
        await loadTranscript();
        refreshRoom().catch(showError);
      } catch (err) {
        showError(err);
      } finally {
        btn.disabled = false;
      }
    })();
  };
}

/** 横屏 / 竖屏：切布局并默认打开独立输出窗口，状态记在 localStorage。 */
$('toggle-orientation').onclick = () => {
  applyOrientation(orientationMode === 'landscape' ? 'portrait' : 'landscape',
    { openOutput: true });
};

/** 画面缩放：只改控制页这块预览（输出窗口永远整窗铺满，OBS 构图不受影响）。 */
if ($('stage-zoom')) {
  $('stage-zoom').onchange = () => applyStageZoom($('stage-zoom').value);
}

/** 输出窗口：控制页弹出它；窗口内按钮是全屏和关闭。 */
$('open-output').onclick = openOutputWindow;

// 自由布局开关：三块图层可拖可缩放可调前后层（位置按房间记住）。
// 两个入口（🖥 显示菜单 / 设置 → 画面与舞台）共用同一个状态，按哪个都一样。
if ($('toggle-free-layout')) {
  $('toggle-free-layout').onclick = () => {
    applyStageFree(!stageFree);
    closeStageMenus(null);
  };
}
if ($('stage-edit-settings')) {
  $('stage-edit-settings').onclick = () => applyStageFree(!stageFree);
}
$('output-fullscreen').onclick = toggleOutputFullscreen;
$('output-close').onclick = () => window.close();

/** 右上角下拉 + 跟随背景（对话框固定主持发言，不再有发言身份下拉）。 */
initStageMenus();
$('toggle-follow-bg').onclick = () => applyFollowBg(!followBgMode);
if ($('audio-input-device')) {
  $('audio-input-device').onchange = () => {
    audioInputDeviceId = $('audio-input-device').value || '';
  };
}
// 外部音源设备的枚举结果同时供"发言身份设备选择"和"添加角色表单"使用。
async function refreshAudioDevices() {
  const devices = await listAudioInputDevices();
  const items = devices.map((d, i) => ({
    value: d.deviceId,
    label: d.label || `音频输入 ${i + 1}`,
  }));
  audioDeviceCache = items;
  setSelectOptions($('audio-input-device'), items, '（默认设备）');
  setSelectOptions($('audio-device-select'), items, '（默认设备）');
  // 编辑表单的音源设备下拉也补齐（外部音源成员用）。
  for (const form of document.querySelectorAll('form.member-editor')) {
    setSelectOptions(formField(form, 'audio_device'), items, '（默认设备）');
  }
  if (audioInputDeviceId) {
    for (const id of ['audio-input-device', 'audio-device-select']) {
      const sel = $(id);
      if (sel && items.some((x) => x.value === audioInputDeviceId)) sel.value = audioInputDeviceId;
    }
  }
}

// 点主位本身 = 复位成主持人（和「回主持」同一个语义，两个入口都留着：
// 按钮显式，点主位顺手）。
$('live-main').onclick = () => {
  if (pinnedMemberId) setMainPin(null);
};
$('live-main-pin').onclick = (event) => {
  event.stopPropagation();
  setMainPin(null);
};

$('video-device').onchange = () => {
  videoDeviceId = $('video-device').value;
  rememberVideoDevice(videoDeviceId);
  if (!videoDeviceId) {
    // 选回占位项 = 明确取消设备：不能让已经开着的流继续冒充"选好了"。
    if (videoStream) stopVideo();
    setNotice('已取消视频设备选择：打开视频前需要重新选定摄像头 / 采集卡。');
    return;
  }
  // 换设备要重开流：getUserMedia 不能在已开的流上切设备。
  // 没开视频时只记住选择，等主持人从「显示 → 视频」明确启用。
  if (videoStream) startVideo().catch(showError);
  else setNotice('视频设备已选好：现在可以从「🖥 显示 → 🎥 视频」打开画面。');
};

/* ---- 主持人画面图：按钮选图 / 直接把图拖到画面上 ----
 * 摄像头优先：开着视频时这张图不显示（画面上是实时画面），关掉视频立刻换上它。
 * 只在控制页绑；输出窗口只显示画面，不接受操作。 */
async function useHostImageFile(file) {
  try {
    const url = await readStageImageFile(file);
    setHostStageImage(url);
    setNotice('主持人画面图已更新：开着摄像头时显示摄像头，关掉摄像头就显示这张图。');
  } catch (err) {
    showError(err);
  }
}

if ($('host-image-btn')) {
  $('host-image-btn').onclick = () => { const f = $('host-image-file'); if (f) f.click(); };
}
if ($('host-image-file')) {
  $('host-image-file').onchange = (event) => {
    const f = event.target.files && event.target.files[0];
    if (f) useHostImageFile(f);
    event.target.value = '';   // 同一张图再选一次也要触发 change
  };
}
if ($('host-image-clear')) {
  $('host-image-clear').onclick = () => {
    setHostStageImage('');
    setNotice('已清除主持人画面图：现在显示名字占位。');
  };
}
if (!outputMode && $('live-main')) {
  const mainBox = $('live-main');
  const hasFiles = (event) => !!(event.dataTransfer
    && Array.from(event.dataTransfer.types || []).includes('Files'));
  mainBox.addEventListener('dragover', (event) => {
    if (!hasFiles(event)) return;
    event.preventDefault();
    mainBox.classList.add('is-drop');
  });
  mainBox.addEventListener('dragleave', () => mainBox.classList.remove('is-drop'));
  mainBox.addEventListener('drop', (event) => {
    mainBox.classList.remove('is-drop');
    if (!hasFiles(event)) return;
    event.preventDefault();
    const f = event.dataTransfer.files && event.dataTransfer.files[0];
    if (f) useHostImageFile(f);
  });
}

// 插拔采集卡/摄像头/虚拟声卡后设备名会变，列表跟着刷新。
if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
  navigator.mediaDevices.addEventListener('devicechange', async () => {
    const before = videoDeviceId;
    await loadVideoDevices().catch(() => {});
    // 选中的设备被拔掉：立刻停流，不能让"视频还开着但画面冻住"骗过主持人。
    if (videoStream && videoDeviceId !== before) {
      stopVideo();
      setNotice('视频设备已断开：请重新选定摄像头 / 采集卡后再打开视频。');
    }
    refreshAudioDevices().catch(() => {});
  });
}
// 首次枚举：此时麦克风可能未授权、label 为空；用户点录音授权后会再触发 devicechange。
// 视频设备不等开视频才列 —— 设置抽屉一打开就要能看到并选择。
loadVideoDevices().catch(() => {});
refreshAudioDevices().catch(() => {});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && settingsOpen) setSettingsOpen(false);
});

// 房间信息（名称/公告/策略/人数上限）——侧栏右键「房间设置」打开的也是这块。
onForm('room-settings', async (data) => {
  if (!room) throw new Error('请先选一个房间');
  // 主持人名称是本机偏好，存在 localStorage，不进 PATCH body（后端房间表没有这一列）。
  setHostName(data.host_name);
  const body = {
    name: (data.name || '').trim(),
    bulletin: data.bulletin || '',
    respond_policy: data.respond_policy || 'rollcall',
  };
  // 人数上限：下拉框永远有值，直接透传（后端再校验一次 1..9）。
  if (data.capacity) body.capacity = Number(data.capacity);
  const out = await api('/' + encodeURIComponent(room), { method: 'PATCH', body });
  await select(room);
  // 上限调小到低于当前人数时，如实告诉用户现在是"超员"状态，
  // 而不是让他下一次点「添加角色」时才撞到一个红色错误。
  const cap = roomCapacity();
  if (members.length > cap) {
    setNotice(`房间信息已保存。注意：当前成员 ${members.length} 人，已超过上限 ${cap} 人`
      + '（上限调小不会自动移除成员）——移除成员后才能再添加。');
  } else {
    setNotice('房间信息已保存。');
  }
});

// 实时连接断了也要能继续读：定时拉一次。
setInterval(() => loadTranscript().catch(showError), 10000);

/* ---- 语音输入相关的设置与监听 ---- */
loadAsrPrefs();
syncAsrEngineUi();

if ($('asr-engine')) {
  $('asr-engine').onchange = (e) => {
    const next = e.target.value;
    // 正录着音还换引擎：先把当前链路收干净，否则两套采集会同时往字幕里写。
    if (asrRunning) {
      if (asrEngine === 'browser') stopBrowserAsr();
      else stopVadAsr();
    }
    saveAsrEngine(next);
    setNotice(`语音输入引擎已切到「${ASR_ENGINES[next].label}」`);
  };
}
if ($('asr-mirror')) {
  $('asr-mirror').onchange = (e) => {
    mirrorOn = !!e.target.checked;
    try { localStorage.setItem(ASR_MIRROR_KEY, mirrorOn ? '1' : '0'); } catch (err) { /* 忽略 */ }
    if (!mirrorOn) clearMirrorDraft();
  };
}
if ($('send') && $('send').elements.text) {
  $('send').elements.text.addEventListener('input', onComposerInput);
}

// 画面图层显隐：视频没开时只留占位头像（铺满的摄像头由舞台布局接管）。
syncVideoWrap();

/** 启动：URL 指定的房间 > 上次打开的房间 > 列表第一个。
 *  嵌入模式下 URL 一定有 room（左侧栏点哪间就是哪间）；没有就停在空态，
 *  不去替用户猜他想进哪一间。
 */
(async function boot() {
  const initial = initStageMode();
  // 横竖屏要在第一帧就定好：晚了会先按竖屏画一遍再跳成横屏（页面抖一下）。
  initOrientation();
  // 窄屏抽屉 + 视口变化重排（含手机软键盘的抖动保护）。
  initResponsive();
  // 舞台布局必须在 initStageMode 之后：outputMode（?output=1）决定图层条是否
  // 出现 —— 输出窗口是给 OBS 采的干净画面，不能带编辑控件。
  stageFree = readStageFree();
  stageLayout = readStageLayout(room);
  // 存的是另一方向的默认构图（没人拖过）就先换成当前方向的默认，再算画布尺寸。
  syncOrientationPreset();
  fitStage();
  applyStageFree(stageFree, { silent: true });
  initLayerEditing();
  initIconEditing();
  try {
    if (initial) {
      await select(initial);
    } else if (!embedMode) {
      const rooms = await loadRooms();
      let last = '';
      try { last = localStorage.getItem('pilotv-room-last') || ''; } catch (e) { last = ''; }
      const target = rooms.find((r) => r.id === last) || rooms[0];
      if (target) await select(target.id);
      else $('room-empty').hidden = false;
    } else {
      $('room-empty').hidden = false;
    }
    $('connection').textContent = '就绪';
    $('connection').dataset.state = 'live';
    // 输出窗口的 <video> 要接控制页那个流：控制页在 startVideo 里开流，
    // 输出窗口是另一个文档，得在房间就绪后自己拉一次引用。
    if (outputMode) {
      const bar = $('output-bar');
      if (bar) bar.hidden = false;
      const outTitle = $('output-title');
      if (outTitle) outTitle.textContent = (roomData && roomData.name) ? roomData.name : '直播输出';
      syncOutputVideo();
    }
  } catch (err) {
    showError(err);
  }
})();
