import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { SlidersHorizontal } from 'lucide-react';
import { artifactModelSourceUrl, artifactRawUrl, artifactAvailability, isCadArtifact, isEditableDocument, isOversizedEditableDocument, isUnconvertible3d, mediaType, type Artifact } from './artifactsMedia';
import {
  annotationPart,
  annotationRect,
  annotationStrokes,
  isDrag,
  rectAt,
  rectFromDrag,
  type Annotation,
  type AnchorPart,
  type Rect,
} from './artifactAnnotations';
import InkOverlay from './InkOverlay';
import { exportStagePng, type InkStroke } from './artifactInk';
import ArtifactDocumentEditor from './ArtifactDocumentEditor';
import type { ArtifactModelViewerHandle } from './ArtifactModelViewer';
// 三维展示台带着整个 three 引擎（约 600 kB）：只有真打开三维成果时才需要它，
// 所以单独切一块按需加载 —— 看图纸、看图片的人不该为此多等一秒。
const ArtifactModelViewer = lazy(() => import('./ArtifactModelViewer'));
import {
  MAX_ZOOM,
  MIN_ZOOM,
  canPan,
  clampPan,
  clampZoom,
  formatZoom,
  panBy,
  pinchZoom,
  touchDistance,
  touchMidpoint,
  zoomAt,
  type PinchStart,
  type StageViewport,
} from './artifactStageViewport';

export type Draft = {
  rect?: Rect | null;
  strokes?: InkStroke[] | null;
  t?: number | null;
  /** 三维零件标注：这条说明挂在哪个零件上。 */
  part?: AnchorPart | null;
} | null;

/** 框选 keeps an exact region and a video timestamp; 手绘 takes pen or finger. */
export type Tool = 'box' | 'ink' | 'browse';

// 笔迹默认红色，但单一颜色在深色成果和截图上经常看不见，所以给一排可切换的
// 常用色：颜色只影响之后新画的笔，已经保存的笔迹各自带着自己的颜色。
const INK_COLORS: Array<{ value: string; label: string }> = [
  { value: '#e5484d', label: '红' },
  { value: '#f76b15', label: '橙' },
  { value: '#f5d90a', label: '黄' },
  { value: '#30a46c', label: '绿' },
  { value: '#0091ff', label: '蓝' },
  { value: '#1c2024', label: '黑' },
  { value: '#ffffff', label: '白' },
];
const INK_COLOR = INK_COLORS[0].value;
const INK_WIDTH = 0.005;

function formatTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const hours = Math.floor(total / 3600);
  const rest = total % 3600;
  // 过了钟头就别再报「142:07」——那读起来像 142 分钟，不是 2 小时 22 分。
  const clock = `${Math.floor(rest / 60)}:${String(rest % 60).padStart(2, '0')}`;
  return hours ? `${hours}:${clock}` : clock;
}

/**
 * 元素真正可用的总时长。
 *
 * duration 在元数据读出来之前是 NaN，媒体流（没封口的 webm、边录边传）是
 * Infinity —— 两者都不能直接当总时长用：NaN 会让 max 属性变成非数（浏览器
 * 退回默认 100），Infinity 会让滑块彻底失去意义。宁可当「还不知道」。
 */
function playableDuration(video: HTMLVideoElement | null): number {
  const value = video?.duration;
  return value && Number.isFinite(value) && value > 0 ? value : 0;
}

/** 服务端 ffprobe 探到的时长（entry.meta.duration），浏览器还没读出来时的底。 */
function probedDuration(artifact: Artifact | null): number {
  const value = Number((artifact?.entry?.meta as { duration?: unknown } | null | undefined)?.duration);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

type Props = {
  artifact: Artifact | null;
  annotations: Annotation[];
  draft: Draft;
  activeNoteId: string | null;
  draftBody: string;
  draftError: string;
  onDraft: (draft: Draft) => void;
  onDraftBody: (body: string) => void;
  onSaveDraft: () => void;
  onCancelDraft: () => void;
  onPickNote: (noteId: string) => void;
  onSendInk: (blob: Blob) => void;
  /** 浮动按键条右侧的翻页／刷新等控件，由外层按当前成果列表填。 */
  navigation?: ReactNode;
  /** 没有选中对话时这是一张草稿纸：没有成果可标注，也不该出现「保存标注」。 */
  sketchOnly?: boolean;
  sendLabel?: string;
};

const mergeRefs = <T,>(...refs: Array<{ current: T | null }>) => (node: T | null) => {
  refs.forEach(ref => { ref.current = node; });
};

const mediaWidth = (media: HTMLElement) => (
  media instanceof HTMLImageElement ? media.naturalWidth
    : media instanceof HTMLVideoElement ? media.videoWidth
      : media.clientWidth || 1);

const mediaHeight = (media: HTMLElement) => (
  media instanceof HTMLImageElement ? media.naturalHeight
    : media instanceof HTMLVideoElement ? media.videoHeight
      : media.clientHeight || 1);

export default function ArtifactStage({
  artifact, annotations, draft, activeNoteId, draftBody, draftError,
  onDraft, onDraftBody, onSaveDraft, onCancelDraft, onPickNote, onSendInk,
  navigation, sketchOnly = false, sendLabel = '手绘发到对话',
}: Props) {
  const stageRef = useRef<HTMLDivElement | null>(null);
  // 全屏要铺满的是「整块成果区」，不只是画面本身：工具浮条、时间线、
  // 标注条都得跟着进来，否则全屏后按钮留在全屏外面，人就只能 Esc 出来。
  const shellRef = useRef<HTMLDivElement | null>(null);
  const scrollerRef = useRef<HTMLDivElement | null>(null);
  const mediaRef = useRef<HTMLElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const inkCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const modelRef = useRef<ArtifactModelViewerHandle | null>(null);
  const dragRef = useRef<{ fromX: number; fromY: number } | null>(null);
  // 媒体在 1 倍下的实际显示尺寸。上面那个 fit() 算出来的 fitted 与倍率无关，
  // 但它写进 media.style.width 之后就变成了「已乘过倍率」的大小；夹取平移范围
  // 时再乘一次 next.zoom 等于把内容当成 zoom² 大，4 倍时边界宽出 4 倍 —— 图被拖
  // 出画面边缘也拉不回来。夹取要用这个基准尺寸自己乘倍率。
  const fitBaseRef = useRef<{ width: number; height: number } | null>(null);
  const [viewerError, setViewerError] = useState('');
  const [videoTime, setVideoTime] = useState(0);
  const [videoLength, setVideoLength] = useState(0);
  const [videoPlaying, setVideoPlaying] = useState(false);
  // 默认就是浏览。看成果是只读动作，不该一进来就带着一支随时会落下的笔；
  // 要标注的人自己点「框选」或「手绘」。
  const [tool, setTool] = useState<Tool>('browse');
  const [inkColor, setInkColor] = useState(INK_COLOR);
  const [sending, setSending] = useState(false);
  // 文档类成果（markdown / HTML / 纯文本）多一档：编辑。默认仍然是预览 ——
  // 看成果是只读动作，一进来就摆着编辑器只会让人以为这份东西等着被改。
  const [editing, setEditing] = useState(false);
  // 画面缩放和平移。只有图片／视频走这套：iframe 和三维模型自带手势，
  // 抢它们的手只会让两边都不灵。
  const [viewport, setViewport] = useState<StageViewport>({ zoom: MIN_ZOOM, panX: 0, panY: 0 });
  const pinchRef = useRef<PinchStart | null>(null);
  const panTouchRef = useRef<{ x: number; y: number; zoom: number; panX: number; panY: number } | null>(null);
  // 布局态全屏：浏览器拒绝 requestFullscreen（iframe 未授权、iOS Safari 没有
  // 元素级全屏）时还要有一个「铺满窗口」的退路，否则按钮点下去毫无反应。
  const [fullscreen, setFullscreen] = useState(false);
  // 成果台工具条：可以收成一个图标。工具条一长就把成果挡掉一半，全屏时更该
  // 只剩模型，所以进全屏自动收起。
  const [toolsOpen, setToolsOpen] = useState(true);
  // 三维自动旋转：讲解一个装配体时手不动也能看清各面，比反复拖拽省事。
  const [autoRotate, setAutoRotate] = useState(false);

  // 这份成果现在能不能显示内容，以及不能的话为什么。
  //
  // 以前这里没有这一步：所有类型都直接进各自的渲染分支，于是「库里没有
  // 文件内容」的空壳记录也去渲染一张图 —— 浏览器拿到 404，图裂开，
  // 用户看到的是一块白板（或「暂时无法预览」），像是成果台坏了。
  // 服务端其实早就把 displayable / displayable_reason 算好了，前端没用。
  const availability = artifactAvailability(artifact);
  // 没有内容可显示时，不进任何渲染分支：直接说清楚原因。
  const unavailable = availability.state === 'missing';

  // A session with no artifact gets a sheet of paper instead of a media viewer.
  const blank = !artifact;
  const type = artifact ? mediaType(artifact) : 'image';
  const rawUrl = artifact ? artifactRawUrl(artifact) : '';
  // 三维成果统一从成果台自己的 /viewer 口出：CAD 会现转成 glb，glTF 原样回传。
  // 「所有三维都走同一个口子」是成果台集成功能的一部分 —— 后面那个统一的
  // 三维展示台（拆解 / 隐藏 / 移动零件 / 透明 / 行程）要靠它拿到可改的模型。
  const model3dUrl = artifact ? artifactModelSourceUrl(artifact) : '';
  const cadModel = Boolean(artifact && isCadArtifact(artifact));
  const label = artifact ? (artifact.title || artifact.file_name || artifact.id) : '空白手绘页';
  // 时间条要显示的总时长。三个来源按可信度排：
  //   1. videoLength —— 元数据事件抄进 state 的实测值；
  //   2. 直接读元素 —— 换 src 时浏览器可能在本轮 effect 之前就把新的
  //      loadedmetadata 派发掉了（资源多半是缓存命中），那一次事件已经错过，
  //      state 未必跟得上，读元素是唯一不会漏的兜底；
  //   3. 服务端 ffprobe 的探测量 —— 浏览器压根报不出 duration 时（媒体流、
  //      没封口的 webm）至少让总时长显示成真的，而不是 0:00。
  // 三处都没有就是「还不知道」，这时如实显示 --:-- 并把滑块禁用，
  // 比摆一条 max=0.1 秒的假时间条强。
  const totalLength = videoLength || playableDuration(videoRef.current) || probedDuration(artifact);
  // 文档类成果（markdown / HTML / 纯文本）走自己那条路：markdown 渲染、
  // HTML 沙箱 iframe、纯文本照原样，而不是落进下面那个通用 iframe 分支
  // （那里 markdown 只会显示成源码）。
  // markdown 无条件走这边：万一后缀认不出来、只有 mime=text/markdown，
  // 落回通用分支的结果是一块什么都没有的白板。
  // 超过就地编辑上限的 HTML 不走文档编辑器，直接交给沙箱 iframe：编辑器为了
  // 拿一份用不上的正文要传两兆 JSON，而它本来就在浏览器里渲染，iframe 更像原件。
  // markdown 反过来 —— 它没有 iframe 这条路可退，只能靠正文渲染。
  const documentArtifact = artifact && (type === 'markdown'
    || (isEditableDocument(artifact) && !(type === 'iframe' && isOversizedEditableDocument(artifact))))
    ? artifact : null;
  // 「编辑」入口另算：后缀不在可编辑清单里的文档照样能看，只是别摆出一个
  // 按下去必然吃 415 的按钮；超过体积上限的也一样（后端只读预览）。
  const documentEditable = Boolean(documentArtifact && isEditableDocument(documentArtifact)
    && !isOversizedEditableDocument(documentArtifact));
  // 编辑时同样占满：编辑器要的是整块可用区域，不是按内容缩放的一张小图。
  const fill = !blank && (editing || type === 'markdown' || type === 'iframe' || type === 'model3d'
    || type === 'audio' || type === 'drawing' || type === 'unsupported');
  /**
   * 占满型成果里，除了三维，其余（PDF/HTML/markdown/图纸）都没有自己的相机。
   * 它们要「放大看细节」只能整体缩放：改媒体宽度只会让文档重排，页面并不会
   * 变大，所以这类走 transform: scale（配上平移），和图片那条 width 缩放分开。
   * 三维不在此列 —— model-viewer 的视场角才是它真正的缩放，拉伸画布只会糊。
   */
  const cssZoomable = fill && type !== 'model3d';
  // 双指捏合在所有工具下都该能用：要求先切到浏览才能放大太反直觉，而且
  // 用户看成果时的第一反应就是「放大看细节」。
  // iframe 和三维不接管触摸：它们内部有自己的滚动与相机手势，父级抢走只会
  // 两边都不灵。这两种改由浮条上的 ＋／− 控制（三维另有复位与自动旋转）。
  const pinchable = !fill;
  // 单指平移只在浏览工具下接管，否则会和框选、手绘抢同一块触屏。
  const pannable = !fill && tool === 'browse';

  const savedStrokes = useMemo(() => annotations.flatMap(annotationStrokes), [annotations]);
  const draftStrokes = useMemo(() => draft?.strokes || [], [draft]);
  // 画布上要画的不只是已保存的笔：刚落下还没保存的草稿笔也算。
  // 只把 savedStrokes 交给 InkOverlay 时，落笔那一瞬间的墨迹会跟着 live stroke
  // 一起被清掉，而草稿笔迹又不会被补画回来 —— 空白页上表现为「画完什么都没有」。
  const visibleStrokes = useMemo(() => [...savedStrokes, ...draftStrokes], [savedStrokes, draftStrokes]);
  const unplaced = useMemo(() => annotations.filter(note => !annotationRect(note)), [annotations]);

  /**
   * 总时长只认「元素实测」和「服务端探测」两个来源，且只收有限正值。
   * 元素为准 —— 它随播放头修正；探测量只在浏览器还没报 duration 时兜底。
   */
  const syncVideoLength = useCallback(() => {
    const measured = playableDuration(videoRef.current);
    if (measured) setVideoLength(measured);
  }, []);

  useEffect(() => {
    setVideoTime(0);
    // 这里绝对不能写 setVideoLength(0)。
    // 换档时 React 复用的是同一个 <video> 节点，只换了 src；资源多半是缓存命中，
    // 浏览器会在本次 effect 之前就把新的 loadedmetadata 派发掉了。等这里再清零，
    // 下一个 loadedmetadata 永远不会来 —— 总时长就永久停在 0:00，滑块 max 掉到
    // 0.1 秒，怎么拖都没反应（实测：切一次成果就再也回不来）。
    // 该清的是「这一刻」，所以清完立刻按元素实况重新对一次。
    setVideoLength(0);
    syncVideoLength();
    setVideoPlaying(false);
    setViewerError('');
    // 换一份成果就回到「适应屏幕」：上一份的倍率对这份没有意义，
    // 而且倍率留在那儿会让新内容被推到屏幕外，看起来像没加载出来。
    setViewport({ zoom: MIN_ZOOM, panX: 0, panY: 0 });
    // 基准尺寸也跟着清掉：留上一页的会让夹取范围按别人的长宽比算。
    fitBaseRef.current = null;
    // 看成果默认就是浏览：一看就带着一支随时会落下的笔不是好默认，要标注的人
    // 自己点「框选」或「手绘」。唯一例外是空纸 —— 那张纸本来就是用来画的。
    setTool(blank ? 'ink' : 'browse');
    // 换一份成果就退出编辑：下一份可能压根不是文本（图片、视频），
    // 还挂着编辑器只会让人以为它在等保存。
    setEditing(false);
    onDraft(null);
  }, [blank, artifact?.id, onDraft]);

  // 图片和视频按 contain 缩进可用区域。
  // 为什么不用 CSS 的 max-h-full：百分比高度要等父级高度定下来，而父级高度又
  // 取决于图片自身，是个循环 —— 浏览器只能当它无效，于是图片按原始尺寸溢出，
  // 标注框却还按容器算，点 A 记到 B。这里直接量出可用区域，按比例定死像素尺寸，
  // 媒体盒子就和 stage 完全重合，坐标不会错位。
  useEffect(() => {
    if (fill) return;
    const scroller = scrollerRef.current;
    const media = mediaRef.current;
    if (!scroller || !media) return;
    const fit = () => {
      const ratio = mediaWidth(media) / mediaHeight(media);
      if (!Number.isFinite(ratio) || ratio <= 0) return;
      const availableWidth = Math.max(scroller.clientWidth - 8, 40);
      const availableHeight = Math.max(scroller.clientHeight - 8, 40);
      // 宽高各自都不能超：图比框「瘦」就按宽贴，图比框「胖」就按高贴。
      // zoom=1 时就是原来的「适应屏幕」；放大之后按倍率放大，画面就真的变大了。
      const fitted = ratio > availableWidth / availableHeight ? availableWidth : availableHeight * ratio;
      // 记下 1 倍下的尺寸：夹取平移范围要用它，不能回头去量已经乘过倍率的 media。
      fitBaseRef.current = { width: fitted, height: fitted / ratio };
      const width = fitted * viewport.zoom;
      media.style.width = `${Math.max(Math.floor(width), 40)}px`;
      media.style.height = `${Math.max(Math.floor(width / ratio), 40)}px`;
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(scroller);
    // 媒体也得盯着：图片是加载完才有原始尺寸的，那一下不会触发 scroller 的变化。
    observer.observe(media);
    return () => observer.disconnect();
  }, [artifact?.id, fill, videoLength, viewport.zoom]);

  // 三维成果的格式劝退：3ds/dae/3mf/blend 这类本机没有转换器，不是加载失败，
  // 是压根没打算渲染，直接给下载链接，别让人对着空白反复刷新。
  useEffect(() => {
    if (type !== 'model3d') return;
    if (artifact && isUnconvertible3d(artifact)) {
      setViewerError('浏览器不能直接显示这种三维格式，请用上方「下载原文件」');
      return;
    }
    setViewerError('');
  }, [type, artifact?.id]);

  const pointerPosition = (event: React.PointerEvent) => {
    const box = stageRef.current?.getBoundingClientRect();
    if (!box || box.width <= 0 || box.height <= 0) return null;
    return {
      box,
      x: Math.min(Math.max((event.clientX - box.left) / box.width, 0), 1),
      y: Math.min(Math.max((event.clientY - box.top) / box.height, 0), 1),
    };
  };

  const stamp = () => (type === 'video' ? videoRef.current?.currentTime ?? 0 : null);

  /** TouchList 在这个 tsconfig 下没有迭代器声明，只有两个点，直接按索引取。 */
  const touchPoints = (touches: React.TouchList): Array<{ clientX: number; clientY: number }> => [
    { clientX: touches[0].clientX, clientY: touches[0].clientY },
    ...(touches[1] ? [{ clientX: touches[1].clientX, clientY: touches[1].clientY }] : []),
  ];

  /** 把触点换算成 scroller 的局部坐标，手势起点才能和 pan 对得上。 */
  const localPoint = (clientX: number, clientY: number): { x: number; y: number } => {
    const box = scrollerRef.current?.getBoundingClientRect();
    if (!box) return { x: 0, y: 0 };
    return { x: clientX - box.left, y: clientY - box.top };
  };

  /** 平移后要把画面拉回可视范围：放大之后总得留一条边能摸到。 */
  const settleViewport = useCallback((next: StageViewport): StageViewport => {
    // 占满型成果（文档／三维）不做夹取：它们的内容尺寸由文档或相机决定，
    // 拿媒体像素去算边界只会把画面锁死在中心，看起来像缩放没生效。
    if (fill) return next;
    const frame = scrollerRef.current;
    // 量不到尺寸时不能夹取：那会把平移锁死在中心，画面看起来像卡住不动。
    if (!frame || !frame.clientWidth || !frame.clientHeight) return next;
    // media.clientWidth 已经乘过当前倍率（fit() 直接写 style.width），再乘
    // next.zoom 就是按 zoom² 算边界，图会被拖到画面外还拉不回来。有基准尺寸
    // 就用它自己乘；刚挂上还没量出来时退回原来的量法。
    const base = fitBaseRef.current;
    const content = base && base.width > 0 && base.height > 0
      ? { width: base.width * next.zoom, height: base.height * next.zoom }
      : {
        width: (mediaRef.current?.clientWidth ?? 0) * next.zoom,
        height: (mediaRef.current?.clientHeight ?? 0) * next.zoom,
      };
    return clampPan(next, content, { width: frame.clientWidth, height: frame.clientHeight });
  }, [fill]);

  const zoomBy = useCallback((factor: number, center?: { x: number; y: number }) => {
    setViewport(current => settleViewport(zoomAt(
      current,
      factor,
      center ?? {
        x: (scrollerRef.current?.clientWidth ?? 0) / 2,
        y: (scrollerRef.current?.clientHeight ?? 0) / 2,
      },
    )));
  }, [settleViewport]);

  const resetViewport = useCallback(() => {
    pinchRef.current = null;
    panTouchRef.current = null;
    setViewport({ zoom: MIN_ZOOM, panX: 0, panY: 0 });
  }, []);

  /** 三维复位：相机回到默认轨道，顺带清掉整体放大与平移。 */
  const resetModelView = useCallback(() => {
    // 相机归 three 管了：这里只发一句「回到默认视角」。
    modelRef.current?.resetView();
    resetViewport();
  }, [resetViewport]);

  /**
   * 全屏。先试元素级全屏；浏览器拒绝（沙箱 iframe、iOS Safari 不支持元素
   * 全屏），或者请求一直挂着（窗口没有焦点时 Chrome 会把请求挂着，既不
   * 成功也不失败）时，退回布局态全屏 —— 铺满窗口总比按钮点下去毫无反应强。
   */
  const toggleFullscreen = useCallback(() => {
    const shell = shellRef.current;
    if (!shell) return;
    if (document.fullscreenElement || fullscreen) {
      void document.exitFullscreen?.();
      setFullscreen(false);
      return;
    }
    const request = shell.requestFullscreen?.bind(shell);
    if (!request) { setFullscreen(true); return; }
    let settled = false;
    const fallback = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      setFullscreen(true);
    }, 600);
    void request()
      .then(() => { settled = true; window.clearTimeout(fallback); })
      .catch(() => {
        settled = true;
        window.clearTimeout(fallback);
        setFullscreen(true);
      });
  }, [fullscreen]);

  // 用户按 Esc 或浏览器自己退出全屏时，按钮文案要跟着回到「全屏」。
  useEffect(() => {
    const sync = () => setFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', sync);
    return () => document.removeEventListener('fullscreenchange', sync);
  }, []);

  // 三维的缩放走相机距离：倍率越大站得越近，画面就更靠近。
  useEffect(() => {
    if (type !== 'model3d') return;
    modelRef.current?.setZoom(viewport.zoom);
  }, [type, viewport.zoom, artifact?.id]);

  // 自动旋转是 three 的相机参数，React 接不到它的事件，只能写回去。
  useEffect(() => {
    if (type !== 'model3d') return;
    modelRef.current?.setAutoRotate(autoRotate);
  }, [type, autoRotate, artifact?.id]);

  // 全屏：工具条收成一个图标（用户要的是「只显示模型」），三维台的面板同理。
  useEffect(() => { setToolsOpen(!fullscreen); }, [fullscreen]);

  // 三维零件标注：在零件上写说明。零件会被挪来挪去，所以除了屏幕上的位置，
  // 还要把零件本身记进草稿 —— 标注存的是零件，不是那一小块画面。
  const onAnnotatePart = useCallback((target: { id: string; name: string; rect: Rect }) => {
    setTool('browse');
    onDraft({ rect: target.rect, part: { id: target.id, name: target.name }, t: null });
  }, [onDraft]);

  // 点开一条零件标注，就把那个零件重新选中（零件挪走了也能找回来）。
  const focusedPart = useMemo(() => {
    if (!activeNoteId) return null;
    const note = annotations.find(item => item.id === activeNoteId);
    return note ? annotationPart(note)?.id ?? null : null;
  }, [activeNoteId, annotations]);

  const onViewportTouchStart = useCallback((event: React.TouchEvent) => {
    if (!pinchable) return;
    const points = touchPoints(event.touches);
    if (points.length >= 2) {
      // 第二根手指落下就算捏合，把当前倍率和中点冻住作为基准。
      const center = touchMidpoint(points.map(point => localPoint(point.clientX, point.clientY)));
      pinchRef.current = {
        distance: touchDistance(points.map(point => localPoint(point.clientX, point.clientY))),
        zoom: viewport.zoom,
        panX: viewport.panX,
        panY: viewport.panY,
        centerX: center.x,
        centerY: center.y,
      };
      panTouchRef.current = null;
      return;
    }
    if (points.length === 1 && pannable && canPan(viewport)) {
      const point = localPoint(points[0].clientX, points[0].clientY);
      // 起手这一刻的倍率和平移要冻住：平移是「相对起手点」的位移，
      // 中途每一帧都拿它当基准，画面才真正跟着手指走。
      panTouchRef.current = { x: point.x, y: point.y, zoom: viewport.zoom, panX: viewport.panX, panY: viewport.panY };
    }
  }, [pinchable, pannable, viewport]);

  const onViewportTouchMove = useCallback((event: React.TouchEvent) => {
    if (!pinchable) return;
    const points = touchPoints(event.touches);
    const pinch = pinchRef.current;
    if (points.length >= 2 && pinch) {
      const local = points.map(point => localPoint(point.clientX, point.clientY));
      setViewport(current => settleViewport(pinchZoom(pinch, touchDistance(local), touchMidpoint(local))));
      return;
    }
    const pan = panTouchRef.current;
    if (points.length === 1 && pan) {
      const point = localPoint(points[0].clientX, points[0].clientY);
      // 基准必须是起手时冻住的那份，不能是 current：point.x - pan.x 算的是
      // 「从落手到此刻」的累计位移，叠在已经被推走的 current 上会一次比一次跑得
      // 远（1 倍、2 倍、3 倍…），手指还在画面中间，图已经飞到边上卡住了。
      setViewport(() => settleViewport({
        zoom: pan.zoom,
        panX: pan.panX + (point.x - pan.x),
        panY: pan.panY + (point.y - pan.y),
      }));
    }
  }, [pinchable, settleViewport]);

  const onViewportTouchEnd = useCallback(() => {
    pinchRef.current = null;
    panTouchRef.current = null;
  }, []);

  // 桌面上没有捏合：Ctrl/⌘ + 滚轮缩放，普通滚轮平移。
  const onViewportWheel = useCallback((event: React.WheelEvent) => {
    if (!pinchable) return;
    const center = localPoint(event.clientX, event.clientY);
    if (event.ctrlKey || event.metaKey) {
      setViewport(current => settleViewport(zoomAt(current, Math.exp(-event.deltaY / 240), center)));
      return;
    }
    if (!pannable || !canPan(viewport)) return;
    setViewport(current => settleViewport(panBy(current, -event.deltaX, -event.deltaY)));
  }, [pinchable, pannable, viewport, settleViewport]);

  const onPointerDown = useCallback((event: React.PointerEvent) => {
    if (tool !== 'box' || event.button !== 0) return;
    const position = pointerPosition(event);
    if (!position) return;
    dragRef.current = { fromX: event.clientX, fromY: event.clientY };
    (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
    onDraft({ rect: rectAt(position.x, position.y), t: stamp() });
  }, [tool, type, onDraft]);

  const onPointerMove = useCallback((event: React.PointerEvent) => {
    const start = dragRef.current;
    if (!start) return;
    const position = pointerPosition(event);
    if (!position) return;
    const points = { fromX: start.fromX, fromY: start.fromY, toX: event.clientX, toY: event.clientY };
    if (!isDrag(points)) return;
    onDraft({ rect: rectFromDrag(points, position.box), t: stamp() });
  }, [type, onDraft]);

  const onPointerUp = useCallback((event: React.PointerEvent) => {
    const start = dragRef.current;
    dragRef.current = null;
    (event.currentTarget as HTMLElement).releasePointerCapture?.(event.pointerId);
    if (!start) return;
    const position = pointerPosition(event);
    if (!position) return;
    const points = { fromX: start.fromX, fromY: start.fromY, toX: event.clientX, toY: event.clientY };
    // A click that never became a drag replaces the draft instead of keeping a box.
    onDraft(isDrag(points)
      ? { rect: rectFromDrag(points, position.box), t: stamp() }
      : { rect: rectAt(position.x, position.y), t: stamp() });
  }, [type, onDraft]);

  const commitStroke = useCallback((stroke: InkStroke) => {
    // In ink mode every stroke joins one pending note, so the whole drawing is
    // saved or discarded as a unit and can be sent to the chat as one image.
    onDraft({ strokes: [...draftStrokes, stroke], t: stamp() });
  }, [draftStrokes, type, onDraft]);

  const undoStroke = useCallback(() => {
    const next = draftStrokes.slice(0, -1);
    onDraft(next.length ? { strokes: next, t: stamp() } : null);
  }, [draftStrokes, type, onDraft]);

  const togglePlay = useCallback(() => {
    const video = videoRef.current;
    if (!video) return;
    if (video.paused) { void video.play(); setVideoPlaying(true); } else { video.pause(); setVideoPlaying(false); }
  }, []);

  const seek = useCallback((value: number) => {
    const video = videoRef.current;
    if (!video) return;
    video.currentTime = value;
    setVideoTime(value);
  }, []);

  const sendInkToChat = useCallback(async () => {
    const canvas = inkCanvasRef.current;
    const ink = visibleStrokes;
    if (!canvas || !ink.length) return;
    setSending(true);
    try {
      // The blank sheet has nothing behind the ink, so a transparent export
      // would arrive in chat as an image the agent cannot read strokes off.
      const blob = await exportStagePng(canvas, ink, { background: '#ffffff' });
      if (blob) onSendInk(blob);
      else setViewerError('这一页没法导出成图片，已保留笔迹');
    } finally {
      setSending(false);
    }
  }, [visibleStrokes, onSendInk]);

  const showDraftBar = Boolean(draft && ((draft.rect && !draft.strokes) || draft.strokes?.length));
  const draftIsInk = Boolean(draft?.strokes?.length);
  // 零件标注要在条子上写清楚是哪个零件，否则用户不知道自己在给什么写说明。
  const draftPartName = draft?.part?.name || '';

  return <div ref={shellRef} className={`flex min-h-0 flex-1 flex-col gap-2 ${fullscreen ? 'fixed inset-0 z-[9999] bg-background p-3' : ''}`}>
    {/* 文档/图纸放大之后要能滚：溢出裁掉的话，放大后的正文有一半永远够不着。
        其余类型保持 hidden —— 图片是拖拽平移，多一条滚动条只会打架。 */}
    <div ref={scrollerRef} data-testid="artifact-frame"
      className={`relative flex min-h-0 flex-1 items-center justify-center rounded border border-border bg-muted/30 p-1 ${cssZoomable && viewport.zoom > MIN_ZOOM ? 'overflow-auto' : 'overflow-hidden'} ${fill || blank ? 'pt-12' : ''}`}
      // 容器不滚动时必须禁止浏览器接管手势，否则双指会被页面级缩放吃掉。
      style={pinchable ? { touchAction: 'none' } : undefined}
      onTouchStart={onViewportTouchStart}
      onTouchMove={onViewportTouchMove}
      onTouchEnd={onViewportTouchEnd}
      onTouchCancel={onViewportTouchEnd}
      onWheel={onViewportWheel}>
      {/* 工具／翻页按键浮在成果上沿，不占版面：上方只留标题栏。
          pointer-events 由内层按键条自己接住，否则整条浮条会把框选和手绘吃掉 ——
          外层用 onPointerDown 停止冒泡，免得按一下工具先在成果上画一笔。

          全屏时整条浮条收起来：用户要的是「只显示模型」。退出全屏留一个
          右上角的小按钮（Esc 也管用），不然布局态全屏就出不来了。 */}
      <div className="pointer-events-none absolute inset-x-0 top-0 z-30 flex justify-center px-2 pt-2">
        {/* 成果台工具：收起时只留一个图标，点它才展开。工具条一长就把成果
            挡掉一半（尤其在窄窗口里），全屏看模型时更是只该剩下模型。 */}
        {!toolsOpen && (
          <button type="button" onClick={() => setToolsOpen(true)} title="成果台工具" aria-label="成果台工具"
            className="pointer-events-auto flex min-h-9 items-center gap-1 rounded-full border border-border bg-background/90 px-3 text-xs shadow-sm backdrop-blur hover:bg-muted">
            <SlidersHorizontal className="h-3.5 w-3.5" aria-hidden />
            工具
          </button>
        )}
        {toolsOpen && (
        <div role="group" aria-label="成果操作" onPointerDown={event => event.stopPropagation()}
          className="pointer-events-auto flex max-w-full flex-wrap items-center justify-center gap-1 rounded-full border border-border bg-background/90 px-1.5 py-1 shadow-sm backdrop-blur">
          {([['box', '框选'], ['ink', '手绘'], ['browse', '浏览']] as Array<[Tool, string]>)
            // 草稿纸上没有成果可框，框选在这时候只会画出一个删不掉的空框。
            // 编辑时也收起来：那三支笔是给成果本体用的，编辑器上是废键，
            // 还不如把位置让给「编辑」这一个真正有用的动作。
            .filter(([value]) => !editing && !(sketchOnly && value !== 'ink'))
            .map(([value, text]) => (
            <button key={value} type="button" aria-pressed={tool === value} className="min-h-9 rounded-full border border-transparent px-2.5 text-xs hover:bg-muted aria-pressed:border-primary aria-pressed:bg-primary/10"
              onClick={() => setTool(value)}>{text}</button>
          ))}
          {/* 「编辑」只在可改的文档上出现，且只在预览态：编辑态下由编辑器自己
              顶上一排「保存 / 退出编辑」，这里再摆一个同名按钮只会让人分不清
              按的是退出还是保存。 */}
          {documentEditable && !editing && <>
            <span aria-hidden="true" className="mx-0.5 h-5 w-px bg-border" />
            <button type="button" className="min-h-9 rounded-full border border-transparent px-2.5 text-xs hover:bg-muted"
              onClick={() => setEditing(true)}>编辑</button>
          </>}
          {/* 颜色只在手绘时出现：框选和浏览都用不着它。放在浮条里是因为浮条已经
              接住了指针事件，色块不会再在成果上顺手画一笔。 */}
          {tool === 'ink' && <span role="group" aria-label="笔迹颜色" className="flex items-center gap-1 border-l border-border pl-1.5">
            {INK_COLORS.map(({ value, label }) => (
              <button key={value} type="button" aria-pressed={inkColor === value}
                aria-label={`笔迹颜色：${label}`} title={`笔迹颜色：${label}`}
                onClick={() => setInkColor(value)}
                className={`h-6 w-6 rounded-full ${inkColor === value
                  ? 'ring-2 ring-neutral-900 ring-offset-1 ring-offset-background dark:ring-white'
                  : 'ring-1 ring-neutral-300 dark:ring-neutral-600'}`}
                style={{ backgroundColor: value }} />
            ))}
          </span>}
          {/* 缩放对所有成果都可用：图片/视频改的是媒体尺寸，文档/图纸改整体变换，
              三维改的是相机视场角。放在同一个组里、位置固定，用户不用按类型找。 */}
          <span role="group" aria-label="成果缩放" className="flex items-center gap-1 border-l border-border pl-1.5">
            <button type="button" onClick={() => zoomBy(1 / 1.4)} disabled={viewport.zoom <= MIN_ZOOM}
              aria-label="缩小" className="min-h-9 rounded-full px-2 text-xs hover:bg-muted disabled:opacity-40">−</button>
            <button type="button" onClick={type === 'model3d' ? resetModelView : resetViewport} disabled={viewport.zoom <= MIN_ZOOM}
              title="适应屏幕" className="min-h-9 rounded-full px-2 text-xs tabular-nums hover:bg-muted disabled:opacity-40">
              {formatZoom(viewport.zoom)}
            </button>
            <button type="button" onClick={() => zoomBy(1.4)} disabled={viewport.zoom >= MAX_ZOOM}
              aria-label="放大" className="min-h-9 rounded-full px-2 text-xs hover:bg-muted disabled:opacity-40">＋</button>
          </span>
          {/* 三维的两个动作是别处没有的：转起来看各面，以及转乱了回默认视角。
              复位单独摆一个，不塞进倍率按钮 —— 视角被转过之后倍率可能还是 1.0，
              那个按钮是禁用的，人就退不回去了。 */}
          {type === 'model3d' && <>
            <span aria-hidden="true" className="mx-0.5 h-5 w-px bg-border" />
            <button type="button" aria-pressed={autoRotate} onClick={() => setAutoRotate(value => !value)}
              className="min-h-9 rounded-full border border-transparent px-2.5 text-xs hover:bg-muted aria-pressed:border-primary aria-pressed:bg-primary/10">
              {autoRotate ? '停止旋转' : '自动旋转'}
            </button>
            <button type="button" onClick={resetModelView} title="回到默认视角"
              className="min-h-9 rounded-full px-2.5 text-xs hover:bg-muted">复位视角</button>
          </>}
          {navigation}
          <button type="button" onClick={toggleFullscreen} aria-pressed={fullscreen}
            className="shrink-0 rounded-full border border-transparent px-2.5 py-2 text-xs hover:bg-muted aria-pressed:border-primary aria-pressed:bg-primary/10">
            {fullscreen ? '退出全屏' : '全屏'}
          </button>
          {artifact && <a className="shrink-0 rounded-full border border-transparent px-2.5 py-2 text-xs underline hover:bg-muted" href={rawUrl} target="_blank" rel="noopener noreferrer" download>下载</a>}
          <button type="button" onClick={() => setToolsOpen(false)} title="收起工具" aria-label="收起工具"
            className="shrink-0 rounded-full border border-transparent px-2.5 py-2 text-xs hover:bg-muted">收起</button>
        </div>
        )}
      </div>
      {/* 全屏时唯一留下的操作：退出。按 Esc 也行，但布局态全屏（浏览器拒绝
          requestFullscreen 时）没有 Esc，所以这个按钮不能省。 */}
      {fullscreen && (
        <button type="button" onClick={toggleFullscreen}
          className="absolute right-3 top-3 z-40 min-h-8 rounded-full border border-border bg-background/70 px-3 text-xs text-muted-foreground opacity-60 shadow-sm backdrop-blur transition-opacity hover:opacity-100">
          退出全屏
        </button>
      )}
      {/* stage 必须正好贴合媒体本体。标注存的是 0–1 相对坐标，用滚动容器去归一化，
          图片比容器高时标注会整体错位（点 A 记到 B）。滚动与留白都放到 stage 外面。 */}
      <div ref={stageRef} className={`relative shrink-0 ${fill || blank ? 'h-full w-full' : ''}`}
        style={cssZoomable
          // 文档/图纸没有自己的相机：用 CSS zoom 整体放大。选 zoom 而不是
          // transform:scale，是因为 zoom 会真实改变布局尺寸 —— 放大后外层才能
          // 出现滚动条，人可以把放大后看不见的那一半滚出来；scale 不占布局，
          // 放大出去的部分就永远够不着。
          ? { zoom: viewport.zoom }
          : canPan(viewport) ? { transform: `translate(${viewport.panX}px, ${viewport.panY}px)` } : undefined}>
        {blank && <div className="h-full w-full rounded bg-white" />}
        {/* 文档类成果（markdown / HTML / 纯文本）走自己的渲染与编辑路，
            预览和编辑共用同一个组件：切档时不卸载，正文和未保存的改动都留着。 */}
        {!blank && !unavailable && documentArtifact && <ArtifactDocumentEditor
          artifact={documentArtifact}
          mode={editing ? 'edit' : 'preview'}
          onExit={() => setEditing(false)} />}
        {!blank && !unavailable && type === 'image' && <img ref={mediaRef as { current: HTMLImageElement | null }} src={rawUrl} alt={label} className="block object-contain" draggable={false} />}
        {!blank && !unavailable && type === 'video' && <video ref={mergeRefs(videoRef, mediaRef as { current: HTMLVideoElement | null })} src={rawUrl} className="block object-contain" playsInline
          onTimeUpdate={event => setVideoTime(event.currentTarget.currentTime)}
          onLoadedMetadata={event => setVideoLength(playableDuration(event.currentTarget))}
          onDurationChange={event => setVideoLength(playableDuration(event.currentTarget))}
          onPlay={() => setVideoPlaying(true)} onPause={() => setVideoPlaying(false)} />}
        {!blank && !unavailable && type === 'audio' && <audio src={rawUrl} controls className="w-full" />}
        {/* 页面成果靠自身滚动看下面的内容。之前那个 min-h-[420px] 在矮容器里
            会被 overflow-hidden 直接切掉，看上去就是「显示不完整」。

            sandbox 不是可选项：成果正文是用户上传 / 智能体生成的 HTML，而
            rawUrl 指向同源的 /api/artifacts/{id}/raw。不隔离，成果里的脚本
            就以 PilotV 的身份执行 —— 能调成果 API、能读同源会话数据。

            刻意不给 allow-same-origin：它和 allow-scripts 同时存在等于没沙箱
            （成果脚本可以从父页面把 sandbox 属性摘掉再 reload）。少了它文档
            落在「不透明源」，脚本照常跑但碰不到 PilotV 的源。
            服务端 artifacts_console.py 的 CSP sandbox 头是同一道锁的另一半，
            两边都要有 —— 任何一边单独被改回去都不至于失守。

            能改成文本的 HTML 不再走这里，而是交给 ArtifactDocumentEditor：
            预览仍然是同样隔离的 iframe（HtmlDocumentPreview，少一个
            allow-downloads），多出来的是同一个页面里就能改、能存。 */}
        {!blank && !unavailable && type === 'iframe' && !documentArtifact && <iframe src={rawUrl} title={label} className="h-full w-full border-0 bg-background"
          sandbox="allow-scripts allow-forms allow-popups allow-modals allow-downloads" />}
        {/* 三维成果走统一的展示台（ArtifactModelViewer）：
            旋转 / 平移 / 缩放 / 全屏由 three 的 OrbitControls 与外层工具条负责；
            拆解、隐藏与移动零件、颜色、透明度、行程动画、爆炸图都在那个组件里。

            CAD 与网格（STEP/IGES/STL/OBJ/PLY）走 /viewer（成果台转好的 glb），
            glTF/GLB 也统一走 /viewer —— 所有三维成果从同一个口子出。

            全屏时把操作面板收起来：只留模型，Esc 或右上角那个小按钮退出。 */}
        {!blank && !unavailable && type === 'model3d' && <Suspense fallback={
          <p className="p-4 text-sm text-muted-foreground">正在载入三维展示台…</p>
        }>
          <ArtifactModelViewer
            src={model3dUrl}
            alt={label}
            viewerRef={modelRef}
            gesturesEnabled={tool === 'browse'}
            fullscreen={fullscreen}
            focusPart={focusedPart}
            onAnnotatePart={onAnnotatePart}
            onError={setViewerError}
          />
        </Suspense>}
        {/* 没有文件内容可显示：说清为什么，而不是留一块白板。
            之前这类成果（空文件名 / 0 字节 / 已清理）会照常走渲染分支，
            浏览器拿到 404，图裂开，用户像是成果丢了。 */}
        {!blank && unavailable && <div className="flex h-full w-full flex-col items-center justify-center gap-2 p-6 text-center">
          <p className="text-sm text-muted-foreground">{availability.reason}</p>
          {artifact.source?.path && <p className="max-w-full break-all text-xs text-muted-foreground/80">
            来源：{artifact.source.path}
          </p>}
        </div>}
        {!blank && !unavailable && (type === 'drawing' || type === 'unsupported') && <p className="p-4 text-sm text-muted-foreground">
          这个格式（{artifact.file_name || artifact.kind || '未知'}）暂时无法在页面里预览，可用上方「下载原文件」查看。
        </p>}
        {viewerError && <p role="alert" className="absolute inset-x-2 bottom-2 z-20 rounded bg-destructive/90 p-2 text-xs text-destructive-foreground">{viewerError}</p>}
        {/* 还在物化（服务端在生成缩略图/元信息）：说清这是在等，而不是坏了。
            正文和原文件通常已经能取到，所以这里只是提示，不挡住内容。 */}
        {!blank && availability.state === 'pending' && <p role="status" className="absolute inset-x-2 top-14 z-20 rounded bg-background/90 px-2 py-1 text-[11px] text-muted-foreground">
          {availability.reason}
        </p>}

        {/* Ink sits above the marker layer: numbered notes stay readable on top
            of a busy drawing via z-index, while the canvas wins hit-testing so a
            stroke can cross a marker instead of being swallowed by it. Live
            strokes are painted by InkOverlay itself until they commit.

            编辑时两层都撤掉：标注框是按成果本体的位置存的，浮在编辑器上只会
            指着一段不相干的文字；而墨层会整块盖住光标。 */}
        {tool === 'ink' && !editing && <div className="absolute inset-0 z-10">
          <InkOverlay strokes={visibleStrokes} color={inkColor} width={INK_WIDTH}
            onCanvas={canvas => { inkCanvasRef.current = canvas; }}
            onStroke={() => undefined}
            onCommit={commitStroke} label={`在 ${label} 上手绘标注`} />
        </div>}

        {!editing && <div className={`absolute inset-0 ${tool === 'box' ? '' : 'z-20 pointer-events-none'}`}
          style={tool === 'box' ? { touchAction: 'none', cursor: 'crosshair' } : undefined}
          onPointerDown={tool === 'box' ? onPointerDown : undefined}
          onPointerMove={tool === 'box' ? onPointerMove : undefined}
          onPointerUp={tool === 'box' ? onPointerUp : undefined}>
          {annotations.map(note => {
            const rect = annotationRect(note);
            const resolved = note.status === 'resolved';
            const tint = resolved ? 'border-muted-foreground/60 bg-muted/60' : 'border-destructive bg-destructive/20';
            const picked = activeNoteId === note.id ? 'ring-2 ring-ring' : '';
            const label = `标注 ${note.seq ?? ''}：${note.body ?? ''}`;
            // A note with no rect anywhere still has to be visible — it exists,
            // it is in the list, and dropping it here is what made saved
            // annotations look like they had never been created.
            if (!rect) {
              const orphan = `absolute left-1 top-1 rounded border border-dashed border-destructive px-1 text-[9px] leading-none text-destructive ${picked}`;
              return tool === 'box'
                ? <button key={note.id} type="button" aria-label={`${label}（无位置）`} onClick={() => onPickNote(note.id)} className={orphan}>{note.seq ?? '?'} 无位置</button>
                : <span key={note.id} className={orphan}>{note.seq ?? '?'} 无位置</span>;
            }
            const box = { left: `${rect.x * 100}%`, top: `${rect.y * 100}%`, width: `${Math.max(rect.w * 100, 1.6)}%`, height: `${Math.max(rect.h * 100, 1.6)}%` };
            // Outside 框选 mode a marker must not be a <button>: the app stylesheet
            // forces `pointer-events: auto !important` on every button, so a
            // marker rendered as one silently swallows strokes on the ink canvas
            // and rotate/zoom gestures on the 3D viewer.
            return tool === 'box'
              ? <button key={note.id} type="button" aria-label={label} onClick={() => onPickNote(note.id)}
                className={`absolute rounded border-2 text-[10px] leading-none ${tint} ${picked}`} style={box}>
                <span className="absolute -left-1.5 -top-1.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-destructive px-1 text-[9px] text-destructive-foreground">{note.seq ?? '?'}</span>
              </button>
              : <span key={note.id} aria-label={label} className={`absolute rounded border-2 text-[10px] leading-none ${tint} ${picked}`} style={box}>
                <span className="absolute -left-1.5 -top-1.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-destructive px-1 text-[9px] text-destructive-foreground">{note.seq ?? '?'}</span>
              </span>;
          })}
          {draft?.rect && !draft.strokes && <div aria-hidden
            className="pointer-events-none absolute rounded border-2 border-primary bg-primary/20"
            style={{ left: `${draft.rect.x * 100}%`, top: `${draft.rect.y * 100}%`, width: `${Math.max(draft.rect.w * 100, 0.8)}%`, height: `${Math.max(draft.rect.h * 100, 0.8)}%` }} />}
        </div>}

        {/* The editor rides on the stage instead of the side panel. On a phone
            the panel stacks under a full-height viewer and the save button sat
            below the fold, so a box got drawn and could never be committed.
            没有选中对话时是草稿纸：不写说明、不存标注，只有清空、撤销和发到新对话。
            编辑文档时收起：标注条是给成果本体的，它压在编辑器底部会挡住最后几行。 */}
        {showDraftBar && !editing && <div className="absolute inset-x-0 bottom-0 z-20 flex flex-col gap-1 border-t border-border bg-background/95 p-2 backdrop-blur">
          {!sketchOnly && <>
            <label className="text-xs" htmlFor="artifact-note-draft">
              新标注（{draftPartName ? `零件 ${draftPartName}` : draftIsInk ? `${draftStrokes.length} 笔` : '框选'}）
            </label>
            <input id="artifact-note-draft" className="w-full rounded border border-border bg-background p-2 text-sm"
              value={draftBody} placeholder="说明这里要怎么改" autoFocus
              onChange={event => onDraftBody(event.target.value)}
              onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); onSaveDraft(); } }} />
          </>}
          <div className="flex flex-wrap gap-1">
            {!sketchOnly && <button type="button" className="min-h-11 rounded border border-border px-3 text-sm" onClick={() => { onSaveDraft(); }}>保存标注</button>}
            <button type="button" className="min-h-11 rounded border border-border px-3 text-sm" onClick={() => { onCancelDraft(); }}>{sketchOnly ? '清空' : '取消'}</button>
            {draftIsInk && <button type="button" className="min-h-11 rounded border border-border px-3 text-sm" disabled={sending || !inkCanvasRef.current}
              onClick={() => { void sendInkToChat(); }}>{sendLabel}</button>}
            {draftIsInk && draftStrokes.length > 1 && <button type="button" className="min-h-11 rounded border border-border px-3 text-sm" onClick={undoStroke}>撤销一笔</button>}
          </div>
          {draftError && <p role="alert" className="text-xs text-destructive">{draftError}</p>}
        </div>}
      </div>

      {unplaced.length > 0 && <p role="status" className="absolute right-2 top-14 z-20 rounded bg-background/90 px-2 py-1 text-[11px] text-muted-foreground">
        {unplaced.length} 条标注没有位置信息，已列在右侧
      </p>}
    </div>

    {type === 'video' && <div className="flex shrink-0 items-center gap-2 px-1 text-xs">
      <button type="button" className="min-h-9 rounded border border-border px-3" onClick={togglePlay} disabled={!totalLength}>{videoPlaying ? '暂停' : '播放'}</button>
      {/* step="any"：定时步长会把 max 砍到最后一个整步（142.067 → 141.95），
          拖到底也差着一截，看着就像「拖不到最后」。媒体进度条本来要连续。 */}
      <input type="range" className="min-w-0 flex-1" aria-label="时间线" min={0} max={totalLength || 1} step="any" disabled={!totalLength}
        value={totalLength ? Math.min(Math.max(videoTime, 0), totalLength) : 0}
        onChange={event => seek(Number(event.target.value))} />
      <span className="tabular-nums whitespace-nowrap">{formatTime(videoTime)} / {totalLength ? formatTime(totalLength) : '--:--'}</span>
    </div>}
  </div>;
}