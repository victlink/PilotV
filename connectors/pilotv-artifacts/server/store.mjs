/**
 * 成果台存储层 —— 零外部依赖，SQLite 走 Node 22 内置的 node:sqlite。
 *
 * 为什么自己实现而不复用仓库里的 artifacts_store.py：
 *   连接器要能在别人的机器上「装完即用」。Python + aiohttp 是一整套运行环境，
 *   官方市场里 567 个连接器走的都是 npm/pypi 单包分发，下载后不需要装运行时。
 *   这里用 node:sqlite 换来「只要有 node 18+ 就能跑」，且不需要编译原生模块。
 *
 * 与 Python 版保持同一套语义（状态机、字段名、流转规则），
 * 这样成果在两边来回搬不会出现「一边能读一边读不了」。
 */

import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const STATUSES = ['pending', 'ready', 'reviewing', 'approved', 'rework', 'rejected'];

// 合法流转：非法流转返回 409 而不是静默改状态 —— 状态被谁改的必须说得清。
export const ALLOWED_TRANSITIONS = {
  pending: new Set(['ready', 'rejected']),
  ready: new Set(['reviewing', 'approved', 'rework', 'rejected', 'pending']),
  reviewing: new Set(['approved', 'rework', 'rejected', 'ready']),
  rework: new Set(['ready', 'reviewing', 'rejected']),
  approved: new Set(['rework', 'reviewing', 'ready']),
  rejected: new Set(['ready', 'reviewing', 'rework']),
};

export const SEVERITIES = ['blocker', 'major', 'minor'];
export const SURFACES = ['image', 'page', 'model'];

const KINDS = ['page', 'image', 'video', 'drawing', 'model3d', 'doc'];

const MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.avif': 'image/avif',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mkv': 'video/x-matroska',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.txt': 'text/plain',
  '.json': 'application/json',
  '.csv': 'text/csv',
  '.tsv': 'text/tab-separated-values',
  '.log': 'text/plain',
  '.xml': 'application/xml',
  '.yaml': 'text/yaml',
  '.yml': 'text/yaml',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.stl': 'model/stl',
  '.step': 'model/step',
  '.stp': 'model/step',
  '.iges': 'model/iges',
  '.igs': 'model/iges',
  '.fcstd': 'application/vnd.freecad',
  '.obj': 'model/obj',
  '.3mf': 'model/3mf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.zip': 'application/zip',
};

export function guessMime(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  return MIME_BY_EXT[ext] || 'application/octet-stream';
}

/** 扩展名 → 成果类型。认不出来的一律当 doc：宁可分类粗一点，也不要丢。 */
export function guessKind(filePath, mime) {
  const ext = path.extname(String(filePath || '')).toLowerCase();
  const m = String(mime || '').toLowerCase();
  if (['.glb', '.gltf', '.stl', '.step', '.stp', '.iges', '.igs', '.fcstd', '.obj', '.3mf'].includes(ext)) return 'model3d';
  if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp', '.svg', '.ico', '.avif'].includes(ext)) return 'image';
  if (['.pdf'].includes(ext)) return 'drawing';
  if (['.mp4', '.webm', '.mov', '.mkv', '.avi'].includes(ext)) return 'video';
  if (['.html', '.htm'].includes(ext)) return 'page';
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('video/')) return 'video';
  if (m.startsWith('text/') || m.includes('json') || m.includes('xml') || m.includes('yaml')) return 'doc';
  return 'doc';
}

const nowIso = () => new Date().toISOString();

function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(4).toString('hex')}`;
}

/** 文本类内容能直接读出来给人看 —— 这正是「图纸/图片/文本看不到」里文本那一半的根因所在。 */
export function isTextual(mime, filePath) {
  const m = String(mime || '').toLowerCase();
  const ext = path.extname(String(filePath || '')).toLowerCase();
  if (m.startsWith('text/')) return true;
  if (m.includes('json') || m.includes('xml') || m.includes('yaml')) return true;
  if (['.md', '.markdown', '.txt', '.json', '.csv', '.tsv', '.log', '.yaml', '.yml', '.html', '.htm', '.xml'].includes(ext)) return true;
  return false;
}

export class ArtifactStore {
  /**
   * @param {string} dataDir 数据根目录（连接器安装后是 PLUGIN_DATA，升级插件也不会丢）
   */
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.filesDir = path.join(dataDir, 'files');
    this.thumbsDir = path.join(dataDir, 'thumbs');
    fs.mkdirSync(this.filesDir, { recursive: true });
    fs.mkdirSync(this.thumbsDir, { recursive: true });

    this.db = new DatabaseSync(path.join(dataDir, 'artifacts.db'));
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA foreign_keys = ON');
    this._migrate();
  }

  _migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS artifacts (
        id          TEXT PRIMARY KEY,
        run_id      TEXT,
        agent       TEXT,
        kind        TEXT NOT NULL,
        title       TEXT NOT NULL,
        sub         TEXT,
        version     INTEGER NOT NULL DEFAULT 1,
        parent_id   TEXT,
        status      TEXT NOT NULL DEFAULT 'ready',
        project     TEXT,
        stored_path TEXT,
        file_name   TEXT,
        mime        TEXT,
        size        INTEGER DEFAULT 0,
        thumb_path  TEXT,
        html_url    TEXT,
        meta_json   TEXT,
        source_json TEXT,
        ts          TEXT,
        updated_at  TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_art_ts ON artifacts(ts DESC);
      CREATE INDEX IF NOT EXISTS idx_art_kind ON artifacts(kind);
      CREATE INDEX IF NOT EXISTS idx_art_parent ON artifacts(parent_id);

      CREATE TABLE IF NOT EXISTS annotations (
        id           TEXT PRIMARY KEY,
        artifact_id  TEXT NOT NULL,
        seq          INTEGER NOT NULL,
        surface      TEXT DEFAULT 'image',
        severity     TEXT DEFAULT 'minor',
        body         TEXT,
        anchor_json  TEXT,
        status       TEXT DEFAULT 'open',
        carried_from TEXT,
        created_at   TEXT,
        updated_at   TEXT,
        author       TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_anno_art ON annotations(artifact_id, seq);

      CREATE TABLE IF NOT EXISTS audit (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        ts          TEXT,
        event       TEXT,
        artifact_id TEXT,
        actor       TEXT,
        payload_json TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_audit_art ON audit(artifact_id, id);
    `);
  }

  close() {
    try { this.db.close(); } catch { /* 已经关了就算了 */ }
  }

  _audit(event, artifactId, actor, payload) {
    this.db.prepare(
      'INSERT INTO audit (ts, event, artifact_id, actor, payload_json) VALUES (?,?,?,?,?)',
    ).run(nowIso(), event, artifactId || null, actor || 'system', JSON.stringify(payload || {}));
  }

  /* ------------------------------------------------------------- 读 */

  _rowToArtifact(row) {
    if (!row) return null;
    let source = {};
    let meta = {};
    try { source = JSON.parse(row.source_json || '{}'); } catch { source = {}; }
    try { meta = JSON.parse(row.meta_json || '{}'); } catch { meta = {}; }
    const storedPath = row.stored_path || null;
    // 没有文件内容 = 显示不出来。这是「只显示一部分」的另一半根因，
    // 所以在数据层就把话说清楚，前端不用猜。
    const displayable = Boolean(storedPath && fs.existsSync(storedPath));
    return {
      id: row.id,
      run_id: row.run_id,
      agent: row.agent,
      kind: row.kind,
      title: row.title,
      sub: row.sub,
      version: row.version,
      parent_id: row.parent_id,
      status: row.status,
      project: row.project,
      stored_path: storedPath,
      file_name: row.file_name,
      mime: row.mime,
      size: row.size,
      thumb_path: row.thumb_path,
      html_url: row.html_url,
      meta,
      source,
      ts: row.ts,
      updated_at: row.updated_at,
      displayable,
      displayable_reason: displayable ? '' : (row.file_name ? '文件已不在本地存储里' : '这份成果没有文件名，显示不出内容'),
      urls: {
        thumb: `/api/artifacts/${row.id}/thumb`,
        raw: `/api/artifacts/${row.id}/raw`,
        text: `/api/artifacts/${row.id}/text`,
        viewer: `/api/artifacts/${row.id}/viewer`,
      },
    };
  }

  get(id, { withAnnotations = false } = {}) {
    const row = this.db.prepare('SELECT * FROM artifacts WHERE id = ?').get(String(id));
    const art = this._rowToArtifact(row);
    if (!art) return null;
    if (withAnnotations) art.annotations = this.annotationsFor(id);
    return art;
  }

  list({ kind, status, project, limit = 100, offset = 0, q } = {}) {
    const where = [];
    const params = [];
    if (kind) { where.push('kind = ?'); params.push(String(kind)); }
    if (status) { where.push('status = ?'); params.push(String(status)); }
    if (project) { where.push('project = ?'); params.push(String(project)); }
    if (q) { where.push('(title LIKE ? OR file_name LIKE ?)'); params.push(`%${q}%`, `%${q}%`); }
    const sql = `SELECT * FROM artifacts ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ts DESC LIMIT ? OFFSET ?`;
    const rows = this.db.prepare(sql).all(...params, Math.min(Number(limit) || 100, 500), Number(offset) || 0);
    const items = rows.map((r) => this._rowToArtifact(r));
    const total = this.db.prepare(`SELECT COUNT(*) AS n FROM artifacts ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`).get(...params).n;
    return { items, total: Number(total) };
  }

  stats() {
    const byStatus = {};
    const byKind = {};
    for (const r of this.db.prepare('SELECT status, COUNT(*) AS n FROM artifacts GROUP BY status').all()) {
      byStatus[r.status] = Number(r.n);
    }
    for (const r of this.db.prepare('SELECT kind, COUNT(*) AS n FROM artifacts GROUP BY kind').all()) {
      byKind[r.kind] = Number(r.n);
    }
    const total = Number(this.db.prepare('SELECT COUNT(*) AS n FROM artifacts').get().n);
    return { total, by_status: byStatus, by_kind: byKind };
  }

  /* ------------------------------------------------------------- 写 */

  /**
   * 发布一件成果。
   *
   * 关键点：文件复制进插件自己的数据目录，而不是只记一个外部路径。
   * 只记外部路径的话，源文件一被移动/清理，成果就变成打不开的空壳 ——
   * 这正是「成果台里只显示一部分」最常见的成因。
   */
  create(payload = {}) {
    const kind = KINDS.includes(payload.kind) ? payload.kind : null;
    if (!kind) throw new Error(`kind 必须是 ${KINDS.join(' / ')} 之一`);
    const title = String(payload.title || '').trim();
    if (!title) throw new Error('title 不能为空');

    const srcPath = payload.path ? path.resolve(String(payload.path)) : null;
    if (!srcPath) throw new Error('path 不能为空');
    if (!fs.existsSync(srcPath)) throw new Error(`文件不存在：${srcPath}`);

    const stat = fs.statSync(srcPath);
    if (!stat.isFile()) throw new Error(`不是文件：${srcPath}`);

    const id = newId('art');
    const mime = payload.mime || guessMime(srcPath);
    const fileName = path.basename(srcPath);
    const destDir = path.join(this.filesDir, id);
    fs.mkdirSync(destDir, { recursive: true });
    const dest = path.join(destDir, fileName);
    fs.copyFileSync(srcPath, dest);

    // 父子链：新版本继承上一版的未解决标注。
    let version = 1;
    let parentId = payload.parent_id || null;
    if (parentId) {
      const parent = this.get(parentId);
      if (!parent) throw new Error(`parent_id 不存在：${parentId}`);
      version = Number(parent.version || 1) + 1;
    }

    const ts = nowIso();
    const meta = {
      ...(payload.meta || {}),
      materialization: 'inline',
    };
    const source = {
      path: srcPath,
      notes: payload.notes || '',
      ...(payload.source || {}),
    };

    this.db.prepare(`
      INSERT INTO artifacts
        (id, run_id, agent, kind, title, sub, version, parent_id, status, project,
         stored_path, file_name, mime, size, thumb_path, html_url, meta_json, source_json, ts, updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      id,
      payload.run_id || null,
      payload.agent || 'workbuddy',
      kind,
      title,
      payload.sub || null,
      version,
      parentId,
      'ready',
      payload.project || null,
      dest,
      fileName,
      mime,
      stat.size,
      null,
      payload.url || null,
      JSON.stringify(meta),
      JSON.stringify(source),
      ts,
      ts,
    );

    if (parentId) this._inheritAnnotations(parentId, id);

    this._audit('artifact.create', id, payload.agent || 'workbuddy', { kind, title, file_name: fileName });
    return this.get(id, { withAnnotations: true });
  }

  _inheritAnnotations(parentId, childId) {
    const parent = this.get(parentId);
    if (!parent) return;
    const open = this.annotationsFor(parentId).filter((a) => a.status === 'open');
    for (const a of open) {
      this.addAnnotation(childId, {
        surface: a.surface,
        severity: a.severity,
        body: a.body,
        anchor: a.anchor,
        author: a.author,
        carried_from: a.id,
      });
    }
  }

  setStatus(id, status, { actor = 'system', note = '' } = {}) {
    if (!STATUSES.includes(status)) throw new Error(`未知 status：${status}`);
    const art = this.get(id);
    if (!art) throw new Error(`成果不存在：${id}`);
    if (art.status === status) return art;
    if (!ALLOWED_TRANSITIONS[art.status]?.has(status)) {
      const err = new Error(`非法状态流转：${art.status} → ${status}`);
      err.statusCode = 409;
      throw err;
    }
    this.db.prepare('UPDATE artifacts SET status=?, updated_at=? WHERE id=?').run(status, nowIso(), id);
    this._audit('artifact.status', id, actor, { from: art.status, to: status, note });
    return this.get(id);
  }

  /* ------------------------------------------------------------ 标注 */

  annotationsFor(artifactId, status = null) {
    const rows = status
      ? this.db.prepare('SELECT * FROM annotations WHERE artifact_id=? AND status=? ORDER BY seq').all(String(artifactId), status)
      : this.db.prepare('SELECT * FROM annotations WHERE artifact_id=? ORDER BY seq').all(String(artifactId));
    return rows.map((r) => ({
      id: r.id,
      artifact_id: r.artifact_id,
      seq: Number(r.seq),
      surface: r.surface,
      severity: r.severity,
      body: r.body,
      anchor: safeJson(r.anchor_json, {}),
      status: r.status,
      carried_from: r.carried_from,
      created_at: r.created_at,
      updated_at: r.updated_at,
      author: r.author,
    }));
  }

  addAnnotation(artifactId, payload = {}) {
    const art = this.get(artifactId);
    if (!art) throw new Error(`成果不存在：${artifactId}`);
    const surface = SURFACES.includes(payload.surface) ? payload.surface : 'image';
    const severity = SEVERITIES.includes(payload.severity) ? payload.severity : 'minor';
    const body = String(payload.body || '').trim();
    if (!body) throw new Error('body 不能为空');
    const next = this.db.prepare('SELECT COALESCE(MAX(seq),0)+1 AS n FROM annotations WHERE artifact_id=?').get(String(artifactId)).n;
    const id = newId('anno');
    const ts = nowIso();
    this.db.prepare(`
      INSERT INTO annotations (id, artifact_id, seq, surface, severity, body, anchor_json, status, carried_from, created_at, updated_at, author)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    `).run(
      id, String(artifactId), Number(next), surface, severity, body,
      JSON.stringify(payload.anchor || {}), 'open', payload.carried_from || null, ts, ts,
      payload.author || 'human',
    );
    this._audit('annotation.create', artifactId, payload.author || 'human', { seq: Number(next), severity, surface });
    return this.annotationsFor(artifactId).find((a) => a.id === id);
  }

  resolveAnnotation(annotationId, status = 'resolved') {
    const row = this.db.prepare('SELECT * FROM annotations WHERE id=?').get(String(annotationId));
    if (!row) throw new Error(`标注不存在：${annotationId}`);
    this.db.prepare('UPDATE annotations SET status=?, updated_at=? WHERE id=?').run(status, nowIso(), String(annotationId));
    this._audit('annotation.status', row.artifact_id, 'human', { id: annotationId, status });
    return this.annotationsFor(row.artifact_id).find((a) => a.id === annotationId);
  }

  /**
   * 派发返工：把成果推到 rework 并留言。
   * agent 用 wait_artifact_rework 等的就是这个状态。
   */
  dispatch(artifactId, payload = {}) {
    const art = this.get(artifactId);
    if (!art) throw new Error(`成果不存在：${artifactId}`);
    const updated = this.setStatus(artifactId, 'rework', { actor: payload.actor || 'human', note: payload.note || 'dispatched' });
    if (payload.body) {
      this.addAnnotation(artifactId, {
        surface: payload.surface || 'image',
        severity: payload.severity || 'major',
        body: payload.body,
        anchor: payload.anchor || {},
        author: payload.author || 'human',
      });
    }
    this._audit('artifact.dispatch', artifactId, payload.actor || 'human', { note: payload.note || '' });
    return updated;
  }

  /**
   * 等待返工派发。
   *
   * 必须是 **异步** 的：早先用同步阻塞（Atomics.wait）轮询，结果把事件循环
   * 整个卡死 —— 同一个进程里的派发请求根本没法被处理，等待者永远等不到唤醒
   * （实测跑满 10 秒超时，woke 恒为 false）。改成异步让出事件循环后，
   * 派发一落地就能唤醒等待者。
   */
  async waitRework(artifactId, timeoutSeconds = 25) {
    const limit = Math.max(1, Math.min(Number(timeoutSeconds) || 25, 120));
    const deadline = Date.now() + limit * 1000;
    let woke = false;
    while (Date.now() < deadline) {
      const art = this.get(artifactId);
      if (art && art.status === 'rework') { woke = true; break; }
      // 让出事件循环：这 200ms 里 HTTP 服务才能处理派发请求。
      await new Promise((r) => setTimeout(r, 200));
    }
    const art = this.get(artifactId);
    const rework = art && art.status === 'rework' ? [art] : [];
    return {
      woke,
      rework: rework.map((a) => ({
        artifact_id: a.id,
        title: a.title,
        status: a.status,
        annotations: this.annotationsFor(a.id, 'open'),
      })),
    };
  }

  /** 读正文：文本类成果直接读出来，模型才能真正“看到”内容。 */
  readText(artifactId, maxChars = 200000) {
    const art = this.get(artifactId);
    if (!art) throw new Error(`成果不存在：${artifactId}`);
    if (!art.stored_path || !fs.existsSync(art.stored_path)) {
      return { artifact_id: art.id, available: false, reason: art.displayable_reason || '文件不存在', text: '' };
    }
    if (!isTextual(art.mime, art.stored_path)) {
      return {
        artifact_id: art.id,
        available: false,
        reason: `${art.mime || '未知类型'} 不是文本类型，用 raw 端点取原始文件`,
        text: '',
      };
    }
    let text = fs.readFileSync(art.stored_path, 'utf8');
    let truncated = false;
    if (text.length > maxChars) { text = text.slice(0, maxChars); truncated = true; }
    return { artifact_id: art.id, available: true, mime: art.mime, length: text.length, truncated, text };
  }

  /** 版本链：同一成果的历代版本。 */
  chain(artifactId) {
    const art = this.get(artifactId);
    if (!art) throw new Error(`成果不存在：${artifactId}`);
    const roots = [];
    // 往上找根
    let cur = art;
    const guard = new Set();
    while (cur && cur.parent_id && !guard.has(cur.parent_id)) {
      guard.add(cur.parent_id);
      cur = this.get(cur.parent_id);
    }
    const rootId = cur ? cur.id : art.id;
    const collect = (id) => {
      const row = this.db.prepare('SELECT id FROM artifacts WHERE id=? OR parent_id=? ORDER BY version').all(id, id);
      for (const r of row) roots.push(r.id);
    };
    collect(rootId);
    // 把中间层也带上（多级链）
    const all = new Set(roots);
    for (const id of [...all]) {
      const children = this.db.prepare('SELECT id FROM artifacts WHERE parent_id=? ORDER BY version').all(id);
      for (const c of children) all.add(c.id);
    }
    const items = [...all].map((id) => this.get(id)).filter(Boolean).sort((a, b) => Number(a.version) - Number(b.version));
    return { artifact_id: art.id, root_id: rootId, items };
  }

  /** 比较两个版本：哪些标注被解决、哪些还开着。 */
  diff(artifactId, fromId) {
    const to = this.get(artifactId);
    if (!to) throw new Error(`成果不存在：${artifactId}`);
    const chain = this.chain(artifactId);
    const from = fromId ? this.get(fromId) : chain.items[chain.items.length - 2];
    if (!from) throw new Error('找不到可比对的旧版本');
    const fromOpen = new Set(this.annotationsFor(from.id, 'open').map((a) => a.carried_from || a.id));
    const toAnnos = this.annotationsFor(to.id);
    const resolved = [];
    const keptOpen = [];
    for (const a of toAnnos) {
      if (a.status === 'resolved') resolved.push(a);
      else if (a.carried_from && fromOpen.has(a.carried_from)) keptOpen.push(a);
    }
    const toOpenIds = new Set(toAnnos.map((a) => a.carried_from || a.id));
    const droppedOpen = this.annotationsFor(from.id, 'open').filter((a) => !toOpenIds.has(a.carried_from || a.id));
    const newNotes = toAnnos.filter((a) => !a.carried_from);
    let source = { available: false };
    if (from.stored_path && to.stored_path && isTextual(from.mime, from.stored_path) && isTextual(to.mime, to.stored_path)) {
      const a = fs.readFileSync(from.stored_path, 'utf8').split('\n');
      const b = fs.readFileSync(to.stored_path, 'utf8').split('\n');
      source = { available: true, added: Math.max(0, b.length - a.length), removed: Math.max(0, a.length - b.length) };
    }
    return {
      diff: {
        from: from.id,
        to: to.id,
        status_changed: from.status !== to.status,
        resolved,
        kept_open: keptOpen,
        new_notes: newNotes,
        dropped_open: droppedOpen,
        source,
      },
    };
  }

  auditTrail(artifactId) {
    return this.db.prepare('SELECT * FROM audit WHERE artifact_id=? ORDER BY id').all(String(artifactId)).map((r) => ({
      ts: r.ts,
      event: r.event,
      actor: r.actor,
      payload: safeJson(r.payload_json, {}),
    }));
  }
}

function safeJson(raw, fallback) {
  try { return JSON.parse(raw || ''); } catch { return fallback; }
}
