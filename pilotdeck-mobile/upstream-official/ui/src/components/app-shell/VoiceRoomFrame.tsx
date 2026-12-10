import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { LayoutGrid } from 'lucide-react';
import { useTheme } from '../../contexts/ThemeContext';

/** 语音室 FAB 能跳去的栏目 —— 与主 UI 的顶层页签一一对应。 */
export type VoiceRoomPaneView = 'chat' | 'files' | 'artifacts' | 'windows';

type Props = {
  /** 用户在 FAB 菜单里选了别的栏目。由 MainArea 负责真正切页签。 */
  onNavigate: (view: VoiceRoomPaneView) => void;
  /** 左侧栏选中的房间；null = 还没选，iframe 停在"选一个房间"的空态。 */
  roomId?: string | null;
  /** 递增触发一次「打开房间设置抽屉」（右键菜单）。 */
  settingsNonce?: number;
};

/**
 * 语音聊天室的 React 容器：一个 iframe + 一个浮在它上面的栏目切换按钮。
 *
 * 为什么 FAB 在 iframe 之外：iframe 是独立文档，里面画的 fixed 元素只相对
 * iframe 视口定位（视觉上会随 iframe 缩放），而且点「对话」要跨文档通信改路由。
 * 裁决：FAB 放 React 层，iframe 只负责房间本身。
 *
 * 为什么主题要双通道：
 *   · `?theme=` 解决首帧闪白/闪黑 —— iframe 首次加载时 postMessage 还没到；
 *   · `postMessage` 解决「父页切深色时 iframe 不重载也变深色」。
 *   两者缺一都不完整，所以 src 里的 theme 只在**首次挂载**时取一次值：
 *   若跟着 isDarkMode 变，React 改 src 会让 iframe 整页重载，反而更闪。
 */
export default function VoiceRoomFrame({ onNavigate, roomId = null, settingsNonce = 0 }: Props) {
  const { t } = useTranslation();
  const { isDarkMode } = useTheme();
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [menuOpen, setMenuOpen] = useState(false);
  const theme = isDarkMode ? 'dark' : 'light';
  // 只取首帧的主题：后续变更走 postMessage，避免 iframe 重载。
  const [initialTheme] = useState(() => (isDarkMode ? 'dark' : 'light'));

  const pushTheme = useCallback(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    // 必须显式 targetOrigin：'*' 等于把主题指令广播给任何来源。
    win.postMessage({ type: 'pilotv-room-theme', value: theme }, window.location.origin);
  }, [theme]);

  // 右键「房间设置」：不重载 iframe，一条消息让它把设置抽屉打开。
  const pushSettings = useCallback(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    win.postMessage({ type: 'pilotv-room-open-settings' }, window.location.origin);
  }, []);
  // 刚点房间 + 立刻右键设置时 iframe 可能还在加载：记一次待办，onLoad 后补发。
  const pendingSettingsRef = useRef(false);

  useEffect(() => {
    if (settingsNonce <= 0) return;
    pendingSettingsRef.current = true;
    pushSettings();
  }, [settingsNonce, pushSettings]);

  // 主题变化即推；iframe 重新加载后再补一次（onLoad）防丢。
  useEffect(() => { pushTheme(); }, [pushTheme]);

  const handleLoad = useCallback(() => {
    pushTheme();
    if (pendingSettingsRef.current) {
      pendingSettingsRef.current = false;
      pushSettings();
    }
  }, [pushSettings, pushTheme]);

  // 菜单打开时点空白处 / 按 Esc 关闭：FAB 是浮层，不能点不掉。
  useEffect(() => {
    if (!menuOpen) return undefined;
    const onPointerDown = (event: MouseEvent) => {
      if (!containerRef.current) return;
      if (containerRef.current.contains(event.target as Node)) return;
      setMenuOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [menuOpen]);

  const items: Array<{ view: VoiceRoomPaneView; label: string }> = [
    { view: 'chat', label: t('sidebar:voiceRoomMenu.chat', { defaultValue: '对话' }) as string },
    { view: 'files', label: t('sidebar:voiceRoomMenu.files', { defaultValue: '文件' }) as string },
    { view: 'artifacts', label: t('sidebar:voiceRoomMenu.artifacts', { defaultValue: '成果' }) as string },
    { view: 'windows', label: t('sidebar:voiceRoomMenu.windows', { defaultValue: '窗口' }) as string },
  ];

  return (
    <div className="relative flex min-h-0 w-full flex-1 flex-col">
      {/* 换房间 = 换 src 且换 key：房间页是无路由的静态页，重载最省事，
          也保证上一个房间的 SSE/录音/视频流全部释放。 */}
      <iframe
        ref={iframeRef}
        key={roomId || 'no-room'}
        src={`/rooms?theme=${initialTheme}&embed=1${roomId ? `&room=${encodeURIComponent(roomId)}` : ''}`}
        title={t('sidebar:explore.voiceRoom', { defaultValue: '语音室' }) as string}
        data-testid="voice-room-iframe"
        allow="camera; microphone; autoplay"
        onLoad={handleLoad}
        className="min-h-0 w-full flex-1 border-0"
      />
      {/* FAB 在 iframe 之外、z-index 更高；再加一点底部留白，避免盖住房间页自己的控件。 */}
      <div ref={containerRef} className="absolute bottom-4 right-4 z-[70]">
        <button
          type="button"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          aria-label={t('sidebar:voiceRoomMenu.aria', { defaultValue: '切换到其他栏目' }) as string}
          title={t('sidebar:voiceRoomMenu.aria', { defaultValue: '切换到其他栏目' }) as string}
          data-testid="voice-room-fab"
          onClick={() => setMenuOpen((open) => !open)}
          className="inline-flex h-10 w-10 items-center justify-center rounded-full border border-neutral-200 bg-white/95 text-neutral-700 shadow-lg backdrop-blur transition-colors hover:bg-neutral-100 dark:border-neutral-800 dark:bg-neutral-900/95 dark:text-neutral-200 dark:hover:bg-neutral-800"
        >
          <LayoutGrid className="h-4 w-4" aria-hidden />
        </button>
        {menuOpen ? (
          <div
            role="menu"
            aria-label={t('sidebar:voiceRoomMenu.aria', { defaultValue: '切换到其他栏目' }) as string}
            className="absolute bottom-12 right-0 w-40 overflow-hidden rounded-lg border border-neutral-200 bg-white py-1 shadow-xl dark:border-neutral-800 dark:bg-neutral-900"
          >
            {items.map(({ view, label }) => (
              <button
                key={view}
                type="button"
                role="menuitem"
                data-testid={`voice-room-nav-${view}`}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-neutral-700 hover:bg-neutral-100 dark:text-neutral-200 dark:hover:bg-neutral-800"
                onClick={() => { setMenuOpen(false); onNavigate(view); }}
              >
                {label}
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </div>
  );
}
