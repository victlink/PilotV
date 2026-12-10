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
function initStageMenus() {
  const dBtn = $('display-menu-btn');
  const lBtn = $('layout-menu-btn');
  if (dBtn) dBtn.onclick = () => toggleStageMenu('display-menu', 'display-menu-btn');
  if (lBtn) lBtn.onclick = () => toggleStageMenu('layout-menu', 'layout-menu-btn');
  document.addEventListener('click', (event) => {
    const sw = $('stage-switches');
    if (sw && !sw.contains(event.target)) closeStageMenus(null);
  });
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

/** 渲染「发言身份」下拉：主持人 + 所有 external_audio 成员。
 *  话筒（microphone）只给主持人；其它 agent 走外部音源，不占用话筒。 */
function renderVoiceSources() {
  const sel = $('voice-source');
  if (!sel) return;
  const items = [{ value: 'host', label: '主持人（话筒）' }];
  for (const m of members) {
    if (inputModeOf(m) === 'external_audio') {
      items.push({ value: m.member_id || m.id, label: `${m.display_name}（外部音源）` });
    }
  }
  const current = items.some((i) => i.value === voiceSourceMode) ? voiceSourceMode : 'host';
  voiceSourceMode = current;
  setSelectOptions(sel, items, '');
  sel.value = current;
  applyVoiceSourceDevice();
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

/** 主位是否该显示视频：视频开着、且主位就是主持人（远端没有流）。 */
function shouldShowMainVideo() {
  return !!videoStream && isHostMain();
}

/** 主位头像占位：首字母大圆 + 名字 + 状态 + 身份徽标。 */
function renderLiveMain() {
  const main = mainMember();
  const video = $('stage-video');
  const ph = $('live-main-ph');
  const avatar = $('live-main-avatar');
  const name = $('live-main-name');
  const status = $('live-main-status');
  const badges = $('live-main-badges');
  const pinBtn = $('live-main-pin');
  const box = $('live-main');
  if (badges) badges.replaceChildren();
  if (!main) {
    if (video) video.hidden = true;
    if (ph) ph.hidden = false;
    if (avatar) { avatar.textContent = '?'; avatar.style.background = 'var(--panel-2)'; }
    if (name) name.textContent = '这个房间还没有角色';
    if (status) status.textContent = '在「房间设置 → 添加角色」里加一个主持人';
    if (pinBtn) pinBtn.hidden = true;
    return;
  }
  const showVideo = shouldShowMainVideo();
  if (video) video.hidden = !showVideo;
  if (ph) ph.hidden = showVideo;
  if (avatar) {
    avatar.textContent = avatarInitials(main.display_name);
    avatar.style.background = avatarColor(main.member_id);
  }
  if (name) {
    name.textContent = main.display_name;
    name.title = main.display_name
      + (main.character ? `\n人格：${main.character}` : '')
      + (main.background ? `\n知识背景：${main.background}` : '');
  }
  if (status) {
    // 主位说清楚"为什么没有画面"：不是坏了，是他本来就没有视频流。
    const st = memberStatus(main);
    let text = st.label;
    if (!showVideo) {
      text += isHostMain()
        ? '（未开视频）'
        : '（远端成员：无画面）';
    }
    status.textContent = text;
    status.dataset.status = st.key;
  }
  if (badges) {
    badges.appendChild(el('span', 'live-badge live-badge-host',
      main.is_host ? '主持' : (INPUT_MODE_LABELS[inputModeOf(main)] || inputModeOf(main))));
    if (main.muted) badges.appendChild(el('span', 'live-badge live-badge-muted', '已禁言'));
    if (pinnedMemberId) badges.appendChild(el('span', 'live-badge', '已切主位'));
  }
  if (pinBtn) pinBtn.hidden = !pinnedMemberId;
  if (box) box.dataset.status = memberStatus(main).key;
}

/** 图标栏：除主位之外的每个人一个图标块（头像圆 + 名字 + 状态 + 禁言按钮）。 */
function renderLiveRail() {
  const box = $('stage-roster');
  if (!box) return;
  box.replaceChildren();
  const main = mainMember();
  const mainId = main ? main.member_id : '';
  const others = members.filter((m) => m.member_id !== mainId);
  if (!others.length) {
    const hint = el('p', 'live-rail-empty muted',
      members.length ? '只有主位一个人（把人数上限调到 1 时就是这个形态）'
        : '还没有其他成员');
    box.appendChild(hint);
    return;
  }
  for (const m of others) {
    const st = memberStatus(m);
    const tile = el('div', 'live-tile');
    tile.dataset.status = st.key;
    tile.dataset.memberId = m.member_id;
    if (m.muted) tile.classList.add('is-muted');
    // 切主位用 button（可聚焦、可回车），禁言按钮是它的兄弟节点 ——
    // 不能把按钮套在按钮里，HTML 不允许，点击语义也会打架。
    const pin = el('button', 'tile-pin');
    pin.type = 'button';
    pin.title = `把 @${m.display_name} 切到主视频位`;
    const av = el('span', 'tile-avatar', avatarInitials(m.display_name));
    av.style.background = avatarColor(m.member_id);
    av.appendChild(el('span', 'tile-dot'));
    pin.appendChild(av);
    pin.appendChild(el('span', 'tile-name', m.display_name));
    pin.appendChild(el('span', 'tile-status', st.label));
    pin.onclick = () => setMainPin(m.member_id);
    tile.appendChild(pin);
    if (!m.is_host) {
      // 主持人不能禁言自己：他自己的开关是「话筒」。
      const mute = el('button', 'tile-mute', m.muted ? '解除' : '禁言');
      mute.type = 'button';
      mute.setAttribute('aria-pressed', m.muted ? 'true' : 'false');
      mute.title = m.muted
        ? `解除 @${m.display_name} 的禁言（解除后他会读到禁言期间的未读内容）`
        : `禁言 @${m.display_name}：他不再读取房间内容`;
      mute.onclick = (event) => {
        // 图标块整体也是可点的（切主位）：禁言绝不能顺手把主位也切走。
        event.stopPropagation();
        setMemberMuted(m, !m.muted).catch(showError);
      };
      tile.appendChild(mute);
    }
    box.appendChild(tile);
  }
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
    btn.textContent = on ? '🎙' : '🔇';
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
}

/** 人数上限（后端已归一成 1..9，这里再兜一次底）。 */
function roomCapacity() {
  const raw = roomData ? Number(roomData.capacity) : NaN;
  return (Number.isFinite(raw) && raw >= 1 && raw <= 9) ? raw : 6;
}

function hostMicOn() {
  return !roomData || Number(roomData.host_mic_on) !== 0;
}

/** 话筒静音时锁住主持人的录音与输入；外部音源（线路/虚拟声卡）发言不受主持话筒影响。
 *  不能只靠后端 409，那样用户会以为页面坏了。 */
function applyComposerLocks() {
  const isHost = voiceSourceMode === 'host';
  const on = isHost ? hostMicOn() : true;
  const record = $('record');
  if (record) {
    record.disabled = !on;
    record.title = !isHost
      ? '外部音源录音：用该成员绑定的线路输入/虚拟声卡说话'
      : (on ? '语音输入：点一下开始录音，再点结束并转写'
            : '话筒已静音：开启话筒后才能录音');
  }
  // 话筒开关始终可见；是否禁用由 renderLiveControls 按"主持是不是模型"决定。
  const form = $('send');
  if (!form) return;
  const text = form.elements.text;
  const submit = form.querySelector('button[type="submit"]');
  if (text) {
    text.disabled = !on;
    text.placeholder = !isHost
      ? '外部音源成员发言（线路输入/虚拟声卡）'
      : (on ? '' : '话筒已静音：开启话筒后才能发言');
  }
  if (submit) submit.disabled = !on;
}

/** 人数满时禁用「添加角色」并给出可照做的提示（不静默失败）。 */
function applyMemberFormLocks() {
  const form = $('member');
  if (!form) return;
  const full = members.length >= roomCapacity();
  const submit = form.querySelector('button[type="submit"]');
  if (submit) {
    submit.disabled = full;
    submit.title = full
      ? '人数已达上限：先在「房间信息 → 人数上限」调大，或移除成员'
      : '添加角色';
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
  // 提示要说出原因，别让人反复点一个死按钮。
  const nameInput = form.querySelector('input[name="display_name"]');
  if (nameInput) nameInput.disabled = full;
}

function renderStage() {
  const switches = $('stage-switches');
  if (switches) switches.hidden = false;
  renderLiveMain();
  renderLiveRail();
  renderLiveControls();
  const vbtn = $('toggle-voice');
  if (vbtn) vbtn.setAttribute('aria-pressed', String(voiceEnabled));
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
    // 按钮文案是「点了会发生什么」；aria-pressed 表示当前是否横屏。
    btn.textContent = landscape ? '⇵ 竖屏' : '⇋ 横屏';
    btn.setAttribute('aria-pressed', String(landscape));
    btn.title = landscape
      ? '当前横屏：点一下切回竖屏'
      : '当前竖屏：点一下切到横屏（主视频变宽，图标栏移到右侧）';
  }
  try { localStorage.setItem('pilotv-room-orientation', orientationMode); } catch (e) { /* 忽略 */ }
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
    if (state) state.textContent = '输出中；在控制页用「🎥 视频」开关画面';
    video.play().catch(() => { /* 静音 video 自动播放失败不致命 */ });
  } else {
    video.srcObject = null;
    video.hidden = true;
    if (state) state.textContent = '控制页未开视频（在控制页点「🎥 视频」）';
  }
  if (outState) outState.textContent = stream ? '画面已连接' : '等待控制页开播';
  videoStream = stream;
  renderLiveMain();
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
/** 视频设备列表：采集卡与摄像头都是 videoinput，这里不做区分，让用户自己选。 */
async function loadVideoDevices() {
  const sel = $('video-device');
  if (!sel || !navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
  let devices = [];
  try { devices = await navigator.mediaDevices.enumerateDevices(); } catch (e) { return; }
  const cams = devices.filter((d) => d.kind === 'videoinput');
  sel.replaceChildren();
  if (!cams.length) {
    const opt = el('option');
    opt.value = '';
    opt.textContent = '没有可用的视频设备';
    sel.appendChild(opt);
    sel.disabled = true;
    return;
  }
  sel.disabled = false;
  for (const d of cams) {
    const opt = el('option');
    opt.value = d.deviceId;
    opt.textContent = d.label || `视频设备 ${sel.options.length + 1}`;
    if (d.deviceId === videoDeviceId) opt.selected = true;
    sel.appendChild(opt);
  }
  // 没有任何选择时默认第一台：用户点开视频就该看到画面，而不是先选设备。
  if (!videoDeviceId) videoDeviceId = cams[0].deviceId;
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
  }
  const state = $('stage-media-state');
  if (state) state.textContent = '未连接';
  setVideoSwitch(false);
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
  stopVideo();
  const constraints = {
    video: videoDeviceId ? { deviceId: { exact: videoDeviceId } } : true,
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
  if (state) state.textContent = '画面已连接';
  setVideoSwitch(true);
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
  if (!next) {
    document.querySelectorAll('#messages audio').forEach((a) => {
      try { a.pause(); } catch (e) { /* 忽略 */ }
    });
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
    showError(err);
    return;
  }
  await loadTranscript();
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
  }
});

// 同源窗口间 localStorage 改动会触发 storage 事件：主位/横竖屏/主题在这边自动跟随。
window.addEventListener('storage', (event) => {
  if (event.origin !== location.origin || !outputMode) return;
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
// 被主持人打断的成员：本轮不再自动播它的音频（"本轮"边界 = 换人发言）。
// 服务端已合成的音频文件保留，只是不自动播 —— 用户还能手动点播放器。
const suppressedAutoplay = new Set();

function showError(err) {
  const box = $('error');
  const text = String((err && err.message) || err || '');
  if (!text) { box.hidden = true; box.textContent = ''; return; }
  box.hidden = false;
  box.textContent = text;
}

function clearError() { showError(''); }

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
};

function inputModeOf(m) {
  return (m && m.input_mode) || 'model';
}

function renderMembers() {
  const list = $('members');
  list.replaceChildren();
  $('members-empty').hidden = members.length > 0;
  for (const m of members) {
    const li = el('li', 'member');
    li.appendChild(el('span', 'member-name', '@' + m.display_name));
    // 主持人单独给个 badge 类：点名制下「谁是主持人」决定谁在主导对话；
    // 输入方式是「这个角色怎么说话」，用弱化的第二枚徽标，别和主持人抢注意力。
    // 注意：role 只是派生镜像，这里一律用 is_host / input_mode 判断。
    li.appendChild(el('span', m.is_host ? 'badge badge-host' : 'badge',
      m.is_host ? '主持人' : INPUT_MODE_LABELS[inputModeOf(m)] || inputModeOf(m)));
    // 禁言徽标：这一行的状态一眼可见，不用去点开才知道他为什么不动。
    if (m.muted) li.appendChild(el('span', 'badge badge-muted', '已禁言'));
    // 语音室状态徽标：让观众一眼看出谁在说、谁在听、谁被跳过/打断。
    const st = memberStatus(m);
    const status = el('span', 'member-status', st.label);
    status.dataset.status = st.key;
    li.appendChild(status);
    // 增量边界可观测：该成员已消费到哪条 seq（被打断时这个 N 不动，就是证据）。
    li.appendChild(el('code', 'muted', `已消费至 #${Number(m.last_input_seq || 0)}`));
    // 会话只对模型成员有意义；话筒成员显示「话筒输入」，否则看起来像配置漏了。
    li.appendChild(el('code', 'muted', inputModeOf(m) === 'model'
      ? (m.session_key || '（无会话）') : '话筒输入（无会话）'));
    // 人格摘要挂在 title 上：房间里字太多会盖过转录，不做展开。
    if (m.character) {
      const persona = el('code', 'muted', `人格：${String(m.character).slice(0, 12)}…`);
      persona.title = m.character + (m.background ? `\n\n知识背景：${m.background}` : '');
      li.appendChild(persona);
    }
    // 有 TTS 配置就把引擎/音色标出来：房间里每个人该用什么声音读，
    // 不看成员表单根本不知道。
    if (m.tts_engine || m.tts_voice) {
      const voice = el('span', 'muted member-voice',
        `🔊 ${m.tts_engine || '默认'}${m.tts_voice ? ' · ' + m.tts_voice : ''}`);
      li.appendChild(voice);
    }
    // 禁言/解除：主持人不能禁言自己（他自己的开关是「话筒」）。
    if (!m.is_host) {
      const mute = el('button', 'link member-mute', m.muted ? '解除禁言' : '禁言');
      mute.type = 'button';
      mute.setAttribute('aria-pressed', m.muted ? 'true' : 'false');
      mute.title = m.muted
        ? '解除禁言：下次被点名会补齐禁言期间的未读内容'
        : '禁言：他不再读取房间内容，也不再被投递';
      mute.onclick = () => setMemberMuted(m, !m.muted).catch(showError);
      li.appendChild(mute);
    }
    const remove = el('button', 'link', '移除');
    remove.type = 'button';
    remove.onclick = () => removeMember(m).catch(showError);
    li.appendChild(remove);
    list.appendChild(li);
  }
  const names = members.map((m) => '@' + m.display_name).join('、');
  $('mention-hint').textContent = names ? `可寻址：${names}` : '';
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
      method: 'POST', body: { actor: ($('send').elements.author || {}).value || '' },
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

/** 拉 /api/models 填 datalist（保留自由输入；拉不到就静默跳过）。 */
async function loadModels() {
  try {
    const resp = await fetch('/api/models?includeAuto=true', {
      credentials: 'same-origin', cache: 'no-store',
    });
    if (!resp.ok) return;
    const data = await resp.json();
    const dl = $('model-options');
    dl.replaceChildren();
    for (const item of (data.items || [])) {
      if (item.available === false) continue;
      const id = String(item.id || '').trim();
      if (!id) continue;
      const opt = el('option');
      opt.value = id;
      opt.textContent = item.label || id;
      dl.appendChild(opt);
    }
  } catch (e) {
    // 模型目录是增强信息，失败不该挡住成员表单自由输入。
  }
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
  renderMembers();
  renderSpeakOrder();
  // 状态（发言中/被跳过/被打断）变了，头像条也得跟着变 —— 它是房间的主视觉。
  renderStage();
  await loadTranscript();
}

/** 拉全量转录。游标用 seq，不用条数：房间里可能正有人在发言。 */
async function loadTranscript() {
  if (!room || refreshing) return;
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
  } finally {
    refreshing = false;
  }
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
  meta.textContent = `#${m.seq} · ${m.author || m.role} · ${roleTag} · ${m.at || ''} · 来源 ${m.source || '?'}`;
  article.appendChild(meta);
  const body = el('p', 'body');
  renderText(body, m.text);
  article.appendChild(body);

  // 语音消息：有音频就播出来。
  // 刻意**不**自动播放所有消息 —— 房间里同时来好几条时会自动打架，
  // 只给「有音频文件」的消息自动播放，且受语音开关控制。
  // 语音关掉（文字聊天室）时连播放器都不渲染：那是另一套形态。
  if (m.audio_path && voiceEnabled) {
    article.appendChild(renderAudio(m));
  }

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

/** 给一条带音频的消息渲染播放器。 */
function renderAudio(m) {
  const wrap = el('div', 'audio-row');
  const audio = el('audio');
  audio.controls = true;
  audio.preload = 'metadata';
  // audio_path 存的是站内 URL（/api/artifacts/voice/audio/xxx.mp3），
  // 直接当 src 用。不用 innerHTML，避免音频 URL 里的引号搞坏结构。
  audio.src = m.audio_path;
  wrap.appendChild(audio);
  const who = el('span', 'muted');
  who.textContent = `${m.audio_engine || '默认引擎'}${m.audio_voice ? ' · ' + m.audio_voice : ''}`;
  wrap.appendChild(who);
  // agent 发言自动播放（可关）。只在「这条是 agent 写的」时自动播，
  // 主持人自己的语音没必要自动放一遍。被主持人打断的成员本轮不再自动播。
  if (voiceEnabled && autoplayAgent && m.source === 'agent' && !suppressedAutoplay.has(m.member_id)) {
    audio.addEventListener('loadedmetadata', () => {
      audio.play().catch(() => {
        // 浏览器 autoplay 策略可能拦（没有用户手势时）。
        // 拦了就静默：播放器还在，用户点一下就能听，不必弹错误。
      });
    }, { once: true });
  }
  return wrap;
}

async function select(id) {
  revision += 1;
  room = id;
  if (stream) { stream.close(); stream = null; }
  const data = await api('/' + encodeURIComponent(id));
  members = data.members || [];
  roomData = data.room || null;
  recentDeliveries = data.deliveries || [];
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
  renderStage();
  if (settingsOpen) fillRoomSettingsForm();
  try { localStorage.setItem('pilotv-room-last', id); } catch (e) { /* 忽略 */ }
  // 控制页切房间：输出窗口跟着切（它自己也会重接视频流）。
  notifyOutput({ room: id });
  // 引擎/模型列表只拉一次，但要等成员渲染完再拉：
  // fillVoices 依赖下拉框已经在 DOM 里。
  loadEngines().catch(showError);
  loadModels().catch(showError);
  if (!embedMode) await loadRooms();
  await loadTranscript();
  connectStream(id);
}

/** 停掉某个成员正在播的音频（打断时用）。
 *  音频元素在消息文章里，靠 data-member-id 定位；服务端合成的文件不删，
 *  用户仍可手动点播放。
 */
function stopMemberAudio(mid) {
  if (!mid) return;
  const esc = (window.CSS && CSS.escape) ? CSS.escape(String(mid))
    : String(mid).replace(/["\\]/g, '');
  const nodes = document.querySelectorAll(
    `#messages article[data-member-id="${esc}"] audio`);
  nodes.forEach((a) => {
    try { a.pause(); a.currentTime = 0; } catch (e) { /* 忽略 */ }
  });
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
  stream.addEventListener('room.speak', onSpeakEvent);
  for (const name of ['room.message', 'room.delivery']) {
    stream.addEventListener(name, () => refreshRoom().catch(showError));
  }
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
}

/** 录音：按住说话 → 松手转写 → 文字填进输入框。 */
async function toggleRecord() {
  const btn = $('record');
  const state = $('record-state');
  if (recorder && recorder.state === 'recording') {
    recorder.stop();
    return;
  }
  clearError();
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showError(new Error('这个浏览器不支持录音（需要 getUserMedia）'));
    return;
  }
  let streamLocal;
  // 外部音源身份用绑定的设备（线路输入/虚拟声卡）；主持人用系统默认话筒。
  const isExternal = voiceSourceMode !== 'host';
  const audioConstraints = (isExternal && audioInputDeviceId)
    ? { audio: { deviceId: { exact: audioInputDeviceId } } }
    : { audio: true };
  try {
    streamLocal = await navigator.mediaDevices.getUserMedia(audioConstraints);
  } catch (err) {
    showError(new Error((isExternal ? '拿不到所选音源设备' : '拿不到麦克风')
      + '：' + ((err && err.message) || err)));
    return;
  }
  recorderChunks = [];
  // 优先 webm/opus（浏览器原生支持、体积小）；不支持就用默认。
  const types = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'];
  const mimeType = types.find((t) => window.MediaRecorder && MediaRecorder.isTypeSupported(t)) || '';
  recorder = mimeType ? new MediaRecorder(streamLocal, { mimeType }) : new MediaRecorder(streamLocal);
  recorder.ondataavailable = (e) => { if (e.data && e.data.size) recorderChunks.push(e.data); };
  recorder.onstop = async () => {
    // 关掉麦克风，别让指示灯一直亮着。
    streamLocal.getTracks().forEach((t) => t.stop());
    const blob = new Blob(recorderChunks, { type: recorder.mimeType || 'audio/webm' });
    recorder = null;
    btn.textContent = '🎙 按住说话';
    btn.classList.remove('recording');
    if (!blob.size) { state.textContent = ''; return; }
    state.textContent = '转写中…';
    try {
      // 先转成引擎能吃的格式再上传。失败就原样上传，让后端给出明确错误，
      // 不要在这里假装"什么都没发生"。
      let upload = blob;
      let filename = 'room-voice.webm';
      if (!/wav/i.test(blob.type || '')) {
        const wav = await blobToWav16k(blob).catch(() => null);
        if (wav && wav.size) { upload = wav; filename = 'room-voice.wav'; }
      }
      const text = await transcribeBlob(upload, filename);
      const ta = $('send').elements.text;
      // 转写结果**追加**而不是覆盖：用户可能已经打了一半字。
      ta.value = ta.value ? `${ta.value} ${text}` : text;
      ta.focus();
      state.textContent = `已转写 ${text.length} 字`;
    } catch (err) {
      showError(err);
      state.textContent = '转写失败';
    }
  };
  recorder.start();
  btn.textContent = '⏹ 点击停止';
  btn.classList.add('recording');
  state.textContent = '录音中…';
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

/** 把一个音频 blob 送去转写，返回文字。 */
async function transcribeBlob(blob, filename) {
  const form = new FormData();
  // 字段名必须是 audio —— 后端 _read_voice_upload 认的就是这个。
  form.append('audio', blob, filename || 'room-voice.webm');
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

$('record').onclick = () => toggleRecord().catch(showError);

// 语音开关取代了原来独立的「自动播放」小按钮：语音室开/关本身就是这件事，
// 摆两个语义重叠的开关只会让人不知道该点哪个。

function onForm(id, handler) {
  $(id).onsubmit = async (event) => {
    event.preventDefault();
    clearError();
    const button = event.target.querySelector('button[type=submit]');
    const label = button ? button.textContent : '';
    if (button) { button.disabled = true; button.textContent = '处理中…'; }
    try {
      await handler(Object.fromEntries(new FormData(event.target)));
    } catch (err) {
      showError(err);
    } finally {
      if (button) { button.disabled = false; button.textContent = label; }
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
  // 添加角色的表单现在收在设置抽屉里：创建完直接把抽屉打开，焦点落到显示名。
  setSettingsOpen(true);
  const nameInput = $('member') && $('member').querySelector('input[name=display_name]');
  if (nameInput) nameInput.focus({ preventScroll: true });
});

/** 输入方式与"会话是否必填"的联动。
 *  model 必须有会话（模型要一个自己独占的 sessionKey）；
 *  话筒/外部音源是人在说话，没有会话，也**不能**把必填校验压在他们头上。
 */
function syncSessionField() {
  const mode = ($('member-input-mode') || {}).value || 'model';
  const field = $('session-field');
  const input = field ? field.querySelector('input[name=session_key]') : null;
  const hint = $('session-hint');
  const needSession = mode === 'model';
  if (field) field.hidden = !needSession;
  if (input) {
    input.required = needSession;
    if (!needSession) input.value = '';
  }
  if (hint) {
    hint.textContent = needSession ? 'model 必填' : '话筒/外部音源不需要会话';
  }
  // 外部音源才显示设备选择：线路输入/虚拟声卡/其它 app 路由进来的音源。
  const audioField = $('audio-device-field');
  if (audioField) audioField.hidden = mode !== 'external_audio';
  const audioSel = $('audio-device-select');
  if (audioSel) audioSel.required = mode === 'external_audio';
}

if ($('member-input-mode')) {
  $('member-input-mode').onchange = syncSessionField;
  syncSessionField();
}

onForm('member', async (data) => {
  if (!room) throw new Error('请先选一个房间');
  const body = {
    display_name: data.display_name,
    input_mode: data.input_mode || 'model',
    // ★ is_host 恒发 0/1：0 是"不是主持/取消主持"的有效值，绝不能省。
    //   放进下面的"空值删除"循环会让它永远发不出去，主持人也就取消不掉。
    is_host: data.is_host ? 1 : 0,
    character: (data.character || '').trim(),
    background: (data.background || '').trim(),
    session_key: (data.session_key || '').trim(),
    model: (data.model || '').trim(),
    tts_engine: (data.tts_engine || '').trim(),
    tts_voice: (data.tts_voice || '').trim(),
  };
  // 外部音源成员把绑定的设备塞进 profile_json（后端把它当自由 JSON 字符串存取），
  // 这样不必为音源设备单开一列；主持人/模型成员不带这个字段。
  if (data.input_mode === 'external_audio' && data.audio_device) {
    body.profile_json = JSON.stringify({ audio_device: data.audio_device });
  }
  // 其余字符串字段"空串即不传"：store 里 None 和 '' 是两回事，
  // 发了空串会把「没配」写成「配了个空值」。
  for (const k of ['character', 'background', 'session_key', 'model',
                   'tts_engine', 'tts_voice']) {
    if (!body[k]) delete body[k];
  }
  await api(`/${encodeURIComponent(room)}/members`, { method: 'POST', body });
  $('member').reset();
  syncSessionField();
  await select(room);
});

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

onForm('send', async (data) => {
  if (!room) throw new Error('请先选一个房间');
  // 外部音源成员用线路/虚拟声卡发言，不受主持人话筒静音影响；
  // 主持人自己发言仍要守住静音（回车提交/脚本触发会绕过 disabled，后端还有 409 兜底）。
  const isHost = voiceSourceMode === 'host';
  if (isHost && !hostMicOn()) throw new Error('话筒已静音：开启话筒后才能发言');
  if (!(data.text || '').trim()) throw new Error('消息正文不能为空');

  let author = data.author;
  let memberId = null;
  if (!isHost) {
    const m = members.find((x) => (x.member_id || x.id) === voiceSourceMode);
    if (!m) throw new Error('发言身份对应的成员已不存在，请重新选择');
    author = m.display_name; // 后端静音闸门按 display_name 判断，外部音源用成员自己的名字
    memberId = m.member_id || m.id;
  }

  const signature = JSON.stringify([room, voiceSourceMode, author, data.text]);
  // 幂等键：同一条消息重试（网络抖动、按钮连点）只落一条。
  if (!pendingSend || pendingSend.signature !== signature) {
    pendingSend = { signature, key: crypto.randomUUID() };
  }
  const body = {
    text: data.text,
    author,
    role: 'user',
    source: isHost ? 'human' : 'external_audio',
    idempotency_key: pendingSend.key,
  };
  if (memberId) body.member_id = memberId;
  await api(`/${encodeURIComponent(room)}/messages`, { method: 'POST', body });
  pendingSend = null;
  $('send').elements.text.value = '';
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
    btn.textContent = next ? '🎙' : '🔇';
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

/** 横屏 / 竖屏：切布局并默认打开独立输出窗口，状态记在 localStorage。 */
$('toggle-orientation').onclick = () => {
  applyOrientation(orientationMode === 'landscape' ? 'portrait' : 'landscape',
    { openOutput: true });
};

/** 输出窗口：控制页弹出它；窗口内按钮是全屏和关闭。 */
$('open-output').onclick = openOutputWindow;
$('output-fullscreen').onclick = toggleOutputFullscreen;
$('output-close').onclick = () => window.close();

/** 右上角下拉 + 跟随背景 + 发言身份/音源设备选择。 */
initStageMenus();
$('toggle-follow-bg').onclick = () => applyFollowBg(!followBgMode);
if ($('voice-source')) {
  $('voice-source').onchange = () => {
    voiceSourceMode = $('voice-source').value || 'host';
    applyVoiceSourceDevice();
    applyComposerLocks();
  };
}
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
  setSelectOptions($('audio-input-device'), items, '（默认设备）');
  setSelectOptions($('audio-device-select'), items, '（默认设备）');
  if (audioInputDeviceId) {
    const sel = $('audio-input-device');
    if (sel && items.some((x) => x.value === audioInputDeviceId)) sel.value = audioInputDeviceId;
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
  // 换设备要重开流：getUserMedia 不能在已开的流上切设备。
  if (videoStream) startVideo().catch(showError);
};

// 插拔采集卡/摄像头/虚拟声卡后设备名会变，列表跟着刷新。
if (navigator.mediaDevices && navigator.mediaDevices.addEventListener) {
  navigator.mediaDevices.addEventListener('devicechange', () => {
    if (videoStream) loadVideoDevices().catch(() => {});
    refreshAudioDevices().catch(() => {});
  });
}
// 首次枚举：此时麦克风可能未授权、label 为空；用户点录音授权后会再触发 devicechange。
refreshAudioDevices().catch(() => {});

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && settingsOpen) setSettingsOpen(false);
});

// 房间信息（名称/公告/策略/人数上限）——侧栏右键「房间设置」打开的也是这块。
onForm('room-settings', async (data) => {
  if (!room) throw new Error('请先选一个房间');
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

/** 启动：URL 指定的房间 > 上次打开的房间 > 列表第一个。
 *  嵌入模式下 URL 一定有 room（左侧栏点哪间就是哪间）；没有就停在空态，
 *  不去替用户猜他想进哪一间。
 */
(async function boot() {
  const initial = initStageMode();
  // 横竖屏要在第一帧就定好：晚了会先按竖屏画一遍再跳成横屏（页面抖一下）。
  initOrientation();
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
