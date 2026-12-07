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

let room = null;          // 当前房间 id
let members = [];         // 当前房间成员
let stream = null;        // SSE
let revision = 0;         // 切房间时自增，丢弃过期的异步结果
let refreshing = false;
let pendingSend = null;   // 同一条消息重试时复用同一个幂等键
let recorder = null;      // MediaRecorder（录音中）
let recorderChunks = [];  // 录音分片
let autoplayAgent = true; // agent 发言是否自动播放
let enginesLoaded = false;

function showError(err) {
  const box = $('error');
  const text = String((err && err.message) || err || '');
  if (!text) { box.hidden = true; box.textContent = ''; return; }
  box.hidden = false;
  box.textContent = text;
}

function clearError() { showError(''); }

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
    let detail = '';
    try { detail = (await resp.text()).slice(0, 300); } catch (e) { /* 忽略 */ }
    let msg = `请求失败 ${resp.status}`;
    if (resp.status === 401 || resp.status === 403) {
      msg = '未通过鉴权：请在 PilotV 里登录后再打开本页（回环直连时需要带令牌）。';
    } else if (detail) {
      msg += `：${detail}`;
    }
    throw new Error(msg);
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
    box.appendChild(b);
  }
  return data.rooms || [];
}

function renderMembers() {
  const list = $('members');
  list.replaceChildren();
  $('members-empty').hidden = members.length > 0;
  for (const m of members) {
    const li = el('li', 'member');
    li.appendChild(el('span', 'member-name', '@' + m.display_name));
    // host 单独给个 badge 类：点名制下「谁是主持人」决定谁在主导对话，
    // 混在 worker 里看不出房间的节奏。
    li.appendChild(el('span', m.role === 'host' ? 'badge badge-host' : 'badge', m.role));
    li.appendChild(el('code', 'muted', m.session_key || '（无会话）'));
    // 有 TTS 配置就把引擎/音色标出来：房间里每个人该用什么声音读，
    // 不看成员表单根本不知道。
    if (m.tts_engine || m.tts_voice) {
      const voice = el('span', 'muted member-voice',
        `🔊 ${m.tts_engine || '默认'}${m.tts_voice ? ' · ' + m.tts_voice : ''}`);
      li.appendChild(voice);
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
  const meta = el('small', 'meta');
  // host 的发言要标出来：语音聊天室里「主持人说了什么」决定谁该开口。
  const authorMember = members.find((x) => x.display_name === m.author);
  const roleTag = (authorMember && authorMember.role === 'host')
    ? `${m.role}·主持人` : m.role;
  meta.textContent = `#${m.seq} · ${m.author || m.role} · ${roleTag} · ${m.at || ''} · 来源 ${m.source || '?'}`;
  article.appendChild(meta);
  const body = el('p', 'body');
  renderText(body, m.text);
  article.appendChild(body);

  // 语音消息：有音频就播出来。
  // 刻意**不**自动播放所有消息 —— 房间里同时来好几条时会自动打架，
  // 只给「有音频文件」的消息自动播放，且受顶部开关控制。
  if (m.audio_path) {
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
  // 主持人自己的语音没必要自动放一遍。
  if (autoplayAgent && m.source === 'agent') {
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
  $('title').textContent = data.room.name;
  $('room-id').textContent = data.room.id;
  $('bulletin').textContent = data.room.bulletin || '';
  $('room-empty').hidden = true;
  $('room-detail').hidden = false;
  renderMembers();
  // 引擎列表只拉一次，但要等成员渲染完再拉：
  // fillVoices 依赖下拉框已经在 DOM 里。
  loadEngines().catch(showError);
  await loadRooms();
  await loadTranscript();
  connectStream(id);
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
  for (const name of ['room.message', 'room.delivery']) {
    stream.addEventListener(name, () => loadTranscript().catch(showError));
  }
}

async function removeMember(m) {
  if (!room) return;
  await api(`/${encodeURIComponent(room)}/members/${encodeURIComponent(m.member_id)}`, { method: 'DELETE' });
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
  try {
    streamLocal = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (err) {
    showError(new Error('拿不到麦克风：' + ((err && err.message) || err)));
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
      const text = await transcribeBlob(blob);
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

/** 把一个音频 blob 送去转写，返回文字。 */
async function transcribeBlob(blob) {
  const form = new FormData();
  // 字段名必须是 audio —— 后端 _read_voice_upload 认的就是这个。
  form.append('audio', blob, 'room-voice.webm');
  const resp = await fetch('/api/artifacts/voice/transcribe', {
    method: 'POST', credentials: 'same-origin', body: form,
  });
  if (!resp.ok) {
    let detail = '';
    try { detail = (await resp.text()).slice(0, 300); } catch (e) { /* 忽略 */ }
    throw new Error(`转写失败 ${resp.status}${detail ? '：' + detail : ''}`);
  }
  const data = await resp.json();
  if (!data.text) throw new Error('转写没有返回文字');
  return data.text;
}

$('record').onclick = () => toggleRecord().catch(showError);

$('autoplay').onclick = () => {
  autoplayAgent = !autoplayAgent;
  const btn = $('autoplay');
  btn.textContent = `🔊 agent 回复自动播放：${autoplayAgent ? '开' : '关'}`;
  btn.setAttribute('aria-pressed', String(autoplayAgent));
};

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
    }
  };
}

onForm('create', async (data) => {
  const out = await api('', {
    method: 'POST',
    body: {
      name: data.name,
      bulletin: data.bulletin || '',
      respond_policy: data.respond_policy || 'mentions',
    },
  });
  $('create').reset();
  await loadRooms();
  await select(out.room.id);
});

onForm('member', async (data) => {
  if (!room) throw new Error('请先选一个房间');
  const body = {
    display_name: data.display_name,
    role: data.role,
    session_key: (data.session_key || '').trim(),
    model: (data.model || '').trim(),
    tts_engine: (data.tts_engine || '').trim(),
    tts_voice: (data.tts_voice || '').trim(),
  };
  // 空字符串不要发：store 里 None 和 '' 是两回事，
  // 发了空串会把「没配」写成「配了个空值」。
  for (const k of ['session_key', 'model', 'tts_engine', 'tts_voice']) {
    if (!body[k]) delete body[k];
  }
  await api(`/${encodeURIComponent(room)}/members`, { method: 'POST', body });
  $('member').reset();
  await select(room);
});

onForm('send', async (data) => {
  if (!room) throw new Error('请先选一个房间');
  const signature = JSON.stringify([room, data.author, data.text]);
  // 幂等键：同一条消息重试（网络抖动、按钮连点）只落一条。
  if (!pendingSend || pendingSend.signature !== signature) {
    pendingSend = { signature, key: crypto.randomUUID() };
  }
  await api(`/${encodeURIComponent(room)}/messages`, {
    method: 'POST',
    body: {
      text: data.text,
      author: data.author,
      role: 'user',
      source: 'human',
      idempotency_key: pendingSend.key,
    },
  });
  pendingSend = null;
  $('send').elements.text.value = '';
  await loadTranscript();
});

$('refresh').onclick = () => loadRooms().then(() => (room ? select(room) : null)).catch(showError);

// 实时连接断了也要能继续读：定时拉一次。
setInterval(() => loadTranscript().catch(showError), 10000);

loadRooms()
  .then(() => {
    $('connection').textContent = '就绪';
    $('connection').dataset.state = 'live';
  })
  .catch(showError);
