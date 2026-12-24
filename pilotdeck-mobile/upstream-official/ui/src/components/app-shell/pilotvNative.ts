// 安卓 App（WebView 壳）注入的原生能力。
//
// 手机浏览器没有可用的扫码配对通路（getUserMedia 在自签证书下常被拦死），
// App 壳在 WebView 上挂了 window.PilotVApp：扫码、配对、切宿主都由原生完成，
// Web 端只负责在「设备设置 → 增加设备」里放一个入口。浏览器里没有这个对象，
// 入口整块不渲染，不影响纯 Web 行为。

export interface PilotVNativeBridge {
  /** 调起原生扫码配对：扫电脑上的 PilotV 配对二维码，成功后 App 会自动切到新宿主。 */
  startScan?: () => void;
}

declare global {
  interface Window {
    PilotVApp?: PilotVNativeBridge;
  }
}

/** 当前是否跑在带原生扫码能力的 App 壳里。 */
export function nativeScanAvailable(): boolean {
  return typeof window !== 'undefined' && typeof window.PilotVApp?.startScan === 'function';
}

/** 调起原生扫码；浏览器里返回 false。 */
export function startNativeScan(): boolean {
  if (!nativeScanAvailable()) return false;
  try {
    window.PilotVApp?.startScan?.();
    return true;
  } catch {
    return false;
  }
}
