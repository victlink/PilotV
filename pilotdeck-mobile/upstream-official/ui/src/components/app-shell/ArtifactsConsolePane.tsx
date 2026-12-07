import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  artifactTypeFacets,
  loadSessionArtifacts,
  loadWorkspaceTree,
  mediaType,
  scopeArtifacts,
  scopeCounts,
  type Artifact,
  type ArtifactScope,
  type MediaType,
  type ScopeCounts,
  type ScopedArtifact,
  type WorkspaceProject,
} from './artifactsMedia';
import { finalArtifacts } from './artifactRounds';
import {
  annotationPart,
  createAnnotation,
  deleteAnnotation,
  fetchArtifactDetail,
  setAnnotationStatus,
  type Annotation,
} from './artifactAnnotations';
import ArtifactStage, { type Draft } from './ArtifactStage';
import { appendInkToComposer, appendToComposer, attachInkAndSubmit, buildComposerText } from './artifactFeedback';

function notePosition(notes: Annotation[]): number {
  const seqs = notes.map(note => Number(note.seq) || 0);
  return seqs.length ? Math.max(...seqs) + 1 : 1;
}

/**
 * 类型筛选的初始值：**永远是「全部」**。
 *
 * 早先这里从 localStorage 恢复上次选的类型，理由是「成果一多，每次进来都要
 * 重挑一遍是白费事」。但真实反馈是相反的：用户点过一次「三维模型」之后，
 * 以后每次打开成果台都只看得到三维模型 —— 图纸、图片、文档明明都在库里，
 * 界面上就是不出现，用户以为成果丢了。
 *
 * 筛选是随手的临时动作，不该变成会跨会话生效的持久设定。所以：
 *   - 打开就是全部；
 *   - 当次选了照常筛，关掉重开回到全部。
 *
 * 旧版本留下的 'pdconsole.artifacttype.v1' 不再读取，等于自动帮老用户解卡。
 */
const TYPE_FILTER_KEY = 'pdconsole.artifacttype.v1';

function readStoredType(): string {
  // 仍清掉旧值：不读它，但也别让它在 localStorage 里留着误导以后的人。
  try {
    if (typeof window !== 'undefined') window.localStorage.removeItem(TYPE_FILTER_KEY);
  } catch { /* 隐私模式下不让动就算了 */ }
  return '';
}

async function readJson(response: Response, what: string): Promise<any> {
  if (!response.ok) {
    let detail = '';
    try { detail = (await response.json())?.error || ''; } catch { detail = ''; }
    throw new Error(`${what}（HTTP ${response.status}${detail ? `：${detail}` : ''}）`);
  }
  return response.json();
}

/**
 * A session with nothing published still has to be annotatable, so the first
 * stroke creates the sheet it is drawn on. `deliverable: "aux"` is required:
 * api_create runs every incoming artifact through the classifier, which rejects
 * a file-less record as "not an independent final deliverable", and a sketch pad
 * is exactly that. No source path means _stage_file stores nothing, which is
 * fine — the ink lives in the annotations, not in the file.
 */
async function createWhiteboard(sessionId: string): Promise<string> {
  const data = await readJson(await fetch('/api/artifacts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      kind: 'drawing',
      title: `手绘草稿 ${new Date().toLocaleString('zh-CN', { hour12: false })}`,
      run_id: sessionId,
      agent: 'pilotv-reviewer',
      deliverable: 'aux',
      status: 'ready',
      meta: { whiteboard: true },
    }),
  }), '空白手绘页创建失败');
  const id = data?.artifact?.id || data?.id;
  if (!id) throw new Error('空白手绘页创建失败：返回里没有成果 id');
  return String(id);
}

/** 成果范围。'sketch' 是没选中对话时的草稿纸，不是成果列表的一种范围。 */
type PaneScope = ArtifactScope | 'sketch';

function SessionArtifacts({
  sessionId,
  projectName,
  scope,
  counts,
  sessionListed,
  autoScoped,
  onScopeChange,
}: {
  sessionId?: string;
  projectName?: string;
  scope: PaneScope;
  counts: ScopeCounts | null;
  sessionListed: number;
  autoScoped: boolean;
  onScopeChange: (scope: PaneScope, manual: boolean) => void;
}) {
  const [artifacts, setArtifacts] = useState<Artifact[]>([]);
  const [scopedItems, setScopedItems] = useState<ScopedArtifact[]>([]);
  const [index, setIndex] = useState(0);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const [notes, setNotes] = useState<Annotation[]>([]);
  const [draft, setDraft] = useState<Draft>(null);
  const [draftBody, setDraftBody] = useState('');
  const [activeNoteId, setActiveNoteId] = useState<string | null>(null);
  const [syncState, setSyncState] = useState('');
  const [noteError, setNoteError] = useState('');
  const [typeFilter, setTypeFilter] = useState<string>(readStoredType);
  const syncedNotes = useRef<Set<string>>(new Set());

  useEffect(() => {
    const controller = new AbortController();
    setArtifacts([]);
    setScopedItems([]);
    setIndex(0);
    setStatus('loading');
    setError('');
    if (scope === 'sketch') return () => controller.abort();
    if (scope === 'session' && sessionId) {
      // 当前会话：过滤在服务端做（?session=），别的会话的成果不进浏览器。
      void loadSessionArtifacts(sessionId, controller.signal).then(items => {
        if (controller.signal.aborted) return;
        // 一轮里发了好几份的，只给看最后一份；声明了对比组的整组留着。
        setArtifacts(finalArtifacts(items));
        setStatus('ready');
      }).catch(cause => {
        if (controller.signal.aborted) return;
        setStatus('error');
        setError(cause instanceof Error ? cause.message : '成果列表请求失败');
      });
      return () => controller.abort();
    }
    // 本项目 / 全部对话：同一棵工作区树，切范围不再另外发请求。
    void loadWorkspaceTree(refresh > 0).then(tree => {
      if (controller.signal.aborted) return;
      const picked = scopeArtifacts(tree, scope, { sessionId, projectName });
      setScopedItems(picked);
      // 这里不做「一轮只留最后一份」的折叠：那是会话内时间线的规矩，套到全库上
      // 会把同一秒批量发布的几十份真成果收成一份，用户又该说成果丢了。归档视图
      // 每份都在，下拉上的条数也正好是列表长度。
      setArtifacts(picked.map(item => item.artifact));
      setStatus('ready');
    }).catch(cause => {
      if (controller.signal.aborted) return;
      setStatus('error');
      setError(cause instanceof Error ? cause.message : '成果列表请求失败');
    });
    return () => controller.abort();
  }, [sessionId, projectName, scope, refresh]);

  // 当前会话空空如也时，先把本项目（再不行就全库）的成果摆出来。
  // 停在「当前会话还没有成果」这一句上，用户会以为成果丢了——成果其实在别的
  // 对话里。没被用户手动改过范围时才自动让位，手动选过的范围不动。
  useEffect(() => {
    if (scope !== 'session' || status !== 'ready' || artifacts.length > 0 || !counts) return;
    if (counts.project > 0) onScopeChange('project', false);
    else if (counts.all > 0) onScopeChange('all', false);
  }, [scope, status, artifacts.length, counts, onScopeChange]);

  // 类型筛选只在这一批成果里生效：记住的类型在这个会话没有对应成果时，
  // 悄悄退回「全部」，而不是给一块空白画面 + 一句「没有成果」。这样 activeType
  // 一定至少命中一份成果，下面也不需要「筛空了」的兜底画面。
  const facets = useMemo(() => artifactTypeFacets(artifacts), [artifacts]);
  const activeType: MediaType | '' = facets.some(facet => facet.value === typeFilter)
    ? typeFilter as MediaType : '';
  const visible = useMemo(
    () => (activeType ? artifacts.filter(item => mediaType(item) === activeType) : artifacts),
    [artifacts, activeType],
  );

  // 跨会话看成果时，每份成果标出它属于哪个对话：不然同名的图分不清是谁的。
  const ownerTitle = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of scopedItems) map.set(item.artifact.id, item.sessionTitle);
    return map;
  }, [scopedItems]);

  // 刻意不持久化类型筛选：记住它会让用户下次打开只看到某一类成果，
  // 看起来就像别的成果全丢了。筛选只在本次页面生命周期内生效。

  // 刷新后列表可能变短（新一轮的中间过程被收起来了），别停在空位上。
  useEffect(() => {
    setIndex(current => Math.min(current, Math.max(visible.length - 1, 0)));
  }, [visible.length]);

  const selected = visible[Math.min(index, Math.max(visible.length - 1, 0))];

  // Notes live on the artifact record, so one read covers new and resolved notes.
  useEffect(() => {
    setNotes([]);
    setDraft(null);
    setDraftBody('');
    setActiveNoteId(null);
    setNoteError('');
    if (!selected?.id) return;
    const controller = new AbortController();
    void fetchArtifactDetail(selected.id, controller.signal)
      .then(detail => { if (!controller.signal.aborted) setNotes(detail.annotations || []); })
      .catch(() => { if (!controller.signal.aborted) setNoteError('标注读取失败'); });
    return () => controller.abort();
  }, [selected?.id]);

  // Push new reviewer notes into this conversation's composer so a rework request
  // never has to be retyped. Notes already synced are remembered per artifact.
  useEffect(() => {
    if (!selected?.id) return;
    const open = notes.filter(note => note.status !== 'resolved' && !syncedNotes.current.has(note.id));
    if (!open.length) return;
    const title = selected.title || selected.file_name || selected.id;
    if (!appendToComposer(buildComposerText(title, open))) {
      setSyncState('未找到对话输入框，标注未同步');
      return;
    }
    open.forEach(note => syncedNotes.current.add(note.id));
    setSyncState(`已把 ${open.length} 条标注同步到对话输入`);
  }, [notes, selected?.id, selected?.title, selected?.file_name]);

  const submitDraft = useCallback(async () => {
    const body = draftBody.trim();
    if (!body) { setNoteError('标注内容不能为空'); return; }
    const strokes = draft?.strokes || null;
    const rect = draft?.rect || null;
    if (!rect && !strokes?.length) { setNoteError('先框选一块区域，或切到手绘画一笔'); return; }
    setNoteError('');
    try {
      // An empty session has no artifact to hang the note on yet.
      // 跨会话范围里没有「当前对话」可挂靠，标注得先回到当前会话再存。
      const targetId = selected?.id || (sessionId ? await createWhiteboard(sessionId) : '');
      if (!targetId) { setNoteError('这个范围里没有可挂靠的对话，先切回「当前会话」再保存'); return; }
      await createAnnotation(targetId, { rect, strokes, body, t: draft?.t ?? null, part: draft?.part ?? null });
      if (targetId !== selected?.id) {
        setSyncState('已在空白手绘页上保存，并新建了白板成果');
        setRefresh(value => value + 1);
        setDraft(null);
        setDraftBody('');
        return;
      }
      const detail = await fetchArtifactDetail(targetId);
      setNotes(detail.annotations || []);
      setDraft(null);
      setDraftBody('');
    } catch (cause) {
      setNoteError(cause instanceof Error ? cause.message : '标注保存失败');
    }
  }, [draft, draftBody, selected?.id, sessionId]);

  const sendInk = useCallback((blob: Blob) => {
    const title = selected?.title || selected?.file_name || '空白手绘页';
    const strokes = draft?.strokes?.length || 0;
    const text = `请参考这张手绘标注修改「${title}」${strokes ? `（${strokes} 笔）` : ''}：`;
    setSyncState(appendInkToComposer(blob, text)
      ? '手绘图片已附到对话输入，并附上说明'
      : '未找到对话输入框，手绘未同步');
  }, [selected?.title, selected?.file_name, draft?.strokes]);

  const act = useCallback(async (action: () => Promise<void>) => {
    setNoteError('');
    try { await action(); } catch (cause) { setNoteError(cause instanceof Error ? cause.message : '操作失败'); }
  }, []);

  const resolveNote = (note: Annotation) => {
    if (!selected?.id) return;
    void act(async () => {
      await setAnnotationStatus(selected.id, note.id, note.status === 'resolved' ? 'open' : 'resolved');
      setNotes(await fetchArtifactDetail(selected.id).then(detail => detail.annotations || []));
    });
  };

  const removeNote = (note: Annotation) => {
    if (!selected?.id) return;
    void act(async () => {
      await deleteAnnotation(selected.id, note.id);
      setNotes(await fetchArtifactDetail(selected.id).then(detail => detail.annotations || []));
    });
  };

  const syncOpenNotes = () => {
    const open = notes.filter(note => note.status !== 'resolved');
    if (!open.length) { setSyncState('当前没有未解决的标注'); return; }
    // 用 buildComposerText 而不是裸的 formatNotes：同步块要带上“改什么”的
    // 抬头，否则 Agent 只收到一串条目，不知道该拿它做什么。
    const title = selected ? (selected.title || selected.file_name || selected.id) : '手绘草稿';
    setSyncState(appendToComposer(buildComposerText(title, open)) ? '已把标注同步到对话输入' : '未找到对话输入框，标注未同步');
  };

  const move = (direction: number) => setIndex(current => Math.min(visible.length - 1, Math.max(0, current + direction)));

  const pickType = (value: string) => { setTypeFilter(value); setIndex(0); };

  // No artifact yet is a normal state, not an error: the stage renders a blank
  // sheet and the first stroke creates the whiteboard it is saved on.
  const showStage = status === 'ready' && (selected || artifacts.length === 0);

  return <section aria-label="当前会话成果" className="flex h-full min-h-0 flex-col" onKeyDown={event => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
        (event.target instanceof Element && event.target.closest('input, textarea, select, [contenteditable="true"]'))) return;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      move(event.key === 'ArrowLeft' ? -1 : 1);
    }
  }}>
    {/* 成果展示上方只有标题栏：标题同时就是成果切换器。
        翻页／刷新／工具都浮在画面上沿（ArtifactStage），不再往顶栏塞第二排控件，
        手机上也不会和「对话/成果」那一行叠在一起。 */}
    <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1.5">
      {/* 范围是成果台的第一件事：当前会话没有成果时，用户得能一眼看到
          「成果在哪个范围里」，而不是只看到一句「当前会话还没有成果」。 */}
      <label className="shrink-0"><span className="sr-only">成果范围</span>
        <select aria-label="成果范围" value={scope} onChange={event => onScopeChange(event.target.value as PaneScope, true)}
          className="max-w-44 rounded border border-border bg-background px-1.5 py-1 text-xs">
          {sessionId && <option value="session">当前会话（{sessionListed}）</option>}
          <option value="project">本项目（{counts?.project ?? 0}）</option>
          <option value="all">全部对话（{counts?.all ?? 0}）</option>
          {!sessionId && <option value="sketch">草稿纸</option>}
        </select>
      </label>
      {artifacts.length ? (
        <>
          <label className="shrink-0"><span className="sr-only">按类型筛选</span>
            <select aria-label="按类型筛选" value={activeType} onChange={event => pickType(event.target.value)}
              className="max-w-40 rounded border border-border bg-background px-1.5 py-1 text-xs">
              <option value="">全部类型（{artifacts.length}）</option>
              {facets.map(facet => <option key={facet.value} value={facet.value}>{facet.label}（{facet.count}）</option>)}
            </select>
          </label>
          <label className="min-w-0 flex-1"><span className="sr-only">选择成果</span>
            <select aria-label="选择成果" className="w-full truncate rounded border border-border bg-background px-2 py-1 text-xs"
              value={selected?.id || ''} onChange={event => setIndex(visible.findIndex(item => item.id === event.target.value))}>
              {visible.map((item, position) => <option key={`${item.id}-${position}`} value={item.id}>{position + 1}. {item.title || item.file_name || item.id}{scope === 'session' ? '' : ` · ${ownerTitle.get(item.id) || '未知对话'}`}</option>)}
            </select>
          </label>
        </>
      ) : (
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
          {status === 'loading' ? '正在加载成果…' : status === 'error' ? error
            : scope === 'project' ? '本项目还没有成果'
              : scope === 'all' ? '还没有任何成果'
                : '当前会话还没有成果'}
        </span>
      )}
    </div>
    {autoScoped && scope !== 'session' && <p role="status" className="shrink-0 px-3 py-1 text-xs text-muted-foreground">
      当前会话还没有成果，这里先摆出{scope === 'project' ? '本项目' : '全库'}的成果；上面可以随时切回当前会话。
    </p>}
    {/* 工具和翻页浮在成果画面上沿。不做滑动翻页：框选／手绘都靠拖动手势，
        滑动切页和它们抢同一个手势，误触比多按一次更烦。 */}
    {status === 'loading' && artifacts.length === 0 && <p role="status" className="p-4">正在加载成果…</p>}
    {status === 'error' && <p role="alert" className="p-4">{error}。请检查成果 API 是否可用后刷新。</p>}

    {showStage && <div className="flex min-h-0 flex-1 flex-col xl:flex-row">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col p-2">
        <ArtifactStage artifact={selected ?? null} annotations={notes} draft={draft} activeNoteId={activeNoteId}
          draftBody={draftBody} draftError={noteError}
          navigation={<>
            <span aria-hidden="true" className="mx-0.5 h-5 w-px bg-border" />
            <button type="button" className="min-h-9 rounded-full border border-transparent px-2.5 text-xs hover:bg-muted disabled:opacity-40" disabled={status !== 'ready' || index <= 0} onClick={() => move(-1)}>上一步</button>
            {/* 筛着看时补上总数，免得「2 / 3」被当成整个会话只有 3 份成果。 */}
            <span className="whitespace-nowrap text-xs tabular-nums text-muted-foreground" aria-live="polite">
              {visible.length ? `${Math.min(index, visible.length - 1) + 1} / ${visible.length}` : '0 / 0'}
              {activeType ? `（共 ${artifacts.length}）` : ''}
            </span>
            <button type="button" className="min-h-9 rounded-full border border-transparent px-2.5 text-xs hover:bg-muted disabled:opacity-40" disabled={status !== 'ready' || index >= visible.length - 1} onClick={() => move(1)}>下一步</button>
            <button type="button" className="min-h-9 rounded-full border border-transparent px-2.5 text-xs hover:bg-muted" onClick={() => setRefresh(value => value + 1)}>刷新</button>
          </>}
          onDraft={setDraft} onDraftBody={setDraftBody} onSaveDraft={() => { void submitDraft(); }}
          onCancelDraft={() => { setDraft(null); setDraftBody(''); setNoteError(''); }}
          onPickNote={setActiveNoteId} onSendInk={sendInk} />
      </div>
      <aside aria-label="标注" className="flex min-h-0 shrink-0 flex-col gap-2 border-t border-border p-2 xl:w-[320px] xl:border-l xl:border-t-0">
        {noteError && !draft && <p role="alert" className="text-xs text-destructive">{noteError}</p>}
        <div className="flex shrink-0 items-center gap-2 text-xs">
          <span>标注 {notes.filter(note => note.status !== 'resolved').length} 条待处理 / 共 {notes.length} 条</span>
          <button type="button" className="ml-auto min-h-11 rounded border border-border px-2" onClick={syncOpenNotes}>同步到对话输入</button>
        </div>
        <ul className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto text-sm">
          {notes.map(note => <li key={note.id} className={`rounded border border-border p-2 ${note.status === 'resolved' ? 'opacity-60' : ''} ${activeNoteId === note.id ? 'ring-1 ring-ring' : ''}`}>
            <button type="button" className="min-h-9 w-full text-left" onClick={() => setActiveNoteId(note.id)}>
              <span className="font-medium">{note.seq}. {note.body}</span>
              {annotationPart(note) && <span className="ml-1 text-xs text-muted-foreground">（零件 {annotationPart(note)?.name || annotationPart(note)?.id}）</span>}
              {typeof note.anchor?.t === 'number' && <span className="ml-1 text-xs text-muted-foreground">{Math.round(note.anchor.t)} 秒处</span>}
              {!note.anchor?.rect && !note.anchor?.strokes?.length && <span className="ml-1 text-xs text-muted-foreground">（无位置）</span>}
            </button>
            <div className="mt-1 flex gap-1 text-xs">
              <button type="button" className="min-h-9 rounded border border-border px-2" onClick={() => resolveNote(note)}>{note.status === 'resolved' ? '重新打开' : '标记已解决'}</button>
              <button type="button" className="min-h-9 rounded border border-border px-2" onClick={() => removeNote(note)}>删除</button>
            </div>
          </li>)}
          {!notes.length && <li className="text-xs text-muted-foreground">
            {selected ? '还没有标注：选「框选」拖一块区域，或选「手绘」画一笔。' : '这是空白手绘页，画一笔再加说明就能保存；保存时会自动为本会话建一张白板成果。'}
          </li>}
        </ul>
        {syncState && <p role="status" className="shrink-0 text-xs text-muted-foreground">{syncState}</p>}
      </aside>
    </div>}
  </section>;
}

/**
 * 没有选中对话时，成果页不是空提示，而是一张可以直接画的草稿纸。
 *
 * 笔迹走输入框的附件通道发送：新建的对话由对话输入自己创建（后端收到第一条
 * 消息才建会话），所以这里只需要先把项目切到「新对话」态，再把图片贴进去并
 * 按下发送。发送失败时留在输入框里，宁可让用户自己按一次发送，也不要把草图丢掉。
 */
function NewConversationSketch({
  onStartNewConversation,
  counts,
  onOpenScope,
}: {
  onStartNewConversation?: () => void;
  counts: ScopeCounts | null;
  onOpenScope: (scope: PaneScope) => void;
}) {
  const [draft, setDraft] = useState<Draft>(null);
  const [noteError, setNoteError] = useState('');
  const [state, setState] = useState('');
  const [busy, setBusy] = useState(false);

  const sendSketch = useCallback(async (blob: Blob) => {
    if (busy) return;
    setBusy(true);
    setNoteError('');
    setState('正在新建对话并发送草图…');
    try {
      onStartNewConversation?.();
      const sent = await attachInkAndSubmit(blob, '这是我的手绘草图，请按这张图开始做：');
      setState(sent ? '已发送到新对话。' : '草图已放进对话输入框，附件还在上传，按发送即可发出。');
    } catch (cause) {
      setState('');
      setNoteError(cause instanceof Error ? cause.message : '草图发送失败');
    } finally {
      setBusy(false);
    }
  }, [busy, onStartNewConversation]);

  return <section aria-label="当前会话成果" className="flex h-full min-h-0 flex-col">
    <div className="flex shrink-0 items-center gap-2 border-b border-border px-3 py-1.5">
      <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">没有选中对话 · 画完直接发到新对话</span>
      {/* 草稿纸不该是成果台唯一的样子：没选中对话时也把成果指出来，
          否则用户以为这里本来就是空的。 */}
      {(counts?.project || counts?.all) ? (
        <button type="button" onClick={() => onOpenScope(counts?.project ? 'project' : 'all')}
          className="shrink-0 rounded border border-border px-2 py-1 text-xs hover:bg-muted">
          查看本项目成果（{counts?.project || 0}）
        </button>
      ) : null}
    </div>
    <div className="flex min-h-0 min-w-0 flex-1 flex-col p-2">
      <ArtifactStage artifact={null} annotations={[]} draft={draft} activeNoteId={null}
        draftBody="" draftError={noteError}
        sketchOnly
        sendLabel={busy ? '正在发送…' : '发送到新对话'}
        onDraft={setDraft} onDraftBody={() => {}} onSaveDraft={() => {}}
        onCancelDraft={() => { setDraft(null); setNoteError(''); }}
        onPickNote={() => {}} onSendInk={blob => { void sendSketch(blob); }} />
    </div>
    {state && <p role="status" className="shrink-0 px-3 py-2 text-xs text-muted-foreground">{state}</p>}
  </section>;
}

export default function ArtifactsConsolePane({
  sessionId,
  projectName,
  onStartNewConversation,
}: {
  sessionId?: string;
  projectName?: string;
  onStartNewConversation?: () => void;
}) {
  const scopeKey = sessionId || '';
  const [view, setView] = useState<{ key: string; scope: PaneScope; auto: boolean }>(() => ({
    key: scopeKey,
    scope: scopeKey ? 'session' : 'sketch',
    auto: false,
  }));
  const [counts, setCounts] = useState<ScopeCounts | null>(null);
  // 用户手动选过范围，就不再自动让位：这个标记跟着对话走。
  const pinnedRef = useRef<{ key: string; pinned: boolean }>({ key: scopeKey, pinned: false });

  // 换对话就回到「当前会话」：范围是跟着对话走的。
  const scope: PaneScope = view.key === scopeKey ? view.scope : (scopeKey ? 'session' : 'sketch');
  const autoScoped = view.key === scopeKey ? view.auto : false;

  // 范围下拉里的数字：侧栏徽标已经在拉同一棵树，这里复用，不额外发请求。
  const [tree, setTree] = useState<WorkspaceProject[] | null>(null);
  useEffect(() => {
    let alive = true;
    void loadWorkspaceTree().then(loaded => {
      if (!alive) return;
      setTree(loaded);
      setCounts(scopeCounts(loaded, { sessionId, projectName }));
    }).catch(() => { if (alive) setCounts({ session: 0, project: 0, all: 0 }); });
    return () => { alive = false; };
  }, [sessionId, projectName]);

  // 当前会话真正会列出多少条：会话里同一秒发的好几份只给看最后一份（上游规矩），
  // 所以条数不是树上的原始条数。下拉上写的是这个数，列表才和它对得上。
  const sessionListed = useMemo(() => {
    if (!tree || !sessionId) return 0;
    const raw = scopeArtifacts(tree, 'session', { sessionId }).map(item => item.artifact);
    return finalArtifacts(raw).length;
  }, [tree, sessionId]);

  const changeScope = useCallback((next: PaneScope, manual: boolean) => {
    if (manual) {
      pinnedRef.current = { key: scopeKey, pinned: true };
      setView({ key: scopeKey, scope: next, auto: false });
      return;
    }
    if (pinnedRef.current.key === scopeKey && pinnedRef.current.pinned) return;
    setView({ key: scopeKey, scope: next, auto: true });
  }, [scopeKey]);

  if (!sessionId && scope === 'sketch') {
    return <NewConversationSketch onStartNewConversation={onStartNewConversation} counts={counts}
      onOpenScope={next => changeScope(next, true)} />;
  }
  // Keying the subtree drops both selection and data before a new session's first render.
  return <SessionArtifacts key={scopeKey || 'scope'} sessionId={sessionId} projectName={projectName}
    scope={scope} counts={counts} sessionListed={sessionListed} autoScoped={autoScoped} onScopeChange={changeScope} />;
}
