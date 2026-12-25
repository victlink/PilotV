import { randomUUID } from 'node:crypto';

const DEFAULT_INTERVAL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_INITIAL_DELAY_MS = 5 * 60 * 1000;

function readDelay(value, fallback) {
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/**
 * 电脑端自动升级循环。
 *
 * 只有在模式为 auto 时才做检查；发现可更新版本后调用 webUpdateService.apply()
 * 准备新版本，成功后调用 restart() 重启服务。任何失败都只写日志，不抛到调度器里，
 * 并且同时只允许一个检查/更新流程在跑。
 */
export function createUpdateAutoLoop({
    service,
    getMode,
    restart,
    intervalMs,
    initialDelayMs,
    log = (message) => console.log('[update-auto]', message),
    createId = () => randomUUID(),
    setTimeoutImpl = setTimeout,
    clearTimeoutImpl = clearTimeout,
    setIntervalImpl = setInterval,
    clearIntervalImpl = clearInterval,
    env = process.env,
} = {}) {
    const interval = readDelay(intervalMs ?? env.PILOTV_UPDATE_CHECK_INTERVAL_MS, DEFAULT_INTERVAL_MS);
    const initialDelay = readDelay(initialDelayMs ?? env.PILOTV_UPDATE_INITIAL_DELAY_MS, DEFAULT_INITIAL_DELAY_MS);
    let started = false;
    let running = false;
    let initialTimer = null;
    let repeatingTimer = null;

    const tick = async () => {
        if (running) return;
        if (getMode() !== 'auto') return;
        const status = service.status?.() || {};
        if (status.updateInProgress) return;
        if (status.lastUpdateResult?.needsRestart) {
            log('新版本已准备好但尚未重启，跳过自动检查');
            return;
        }
        running = true;
        try {
            log('自动检查电脑端更新…');
            const check = await service.check();
            if (!check?.hasUpdate || !check?.canUpdate || !check?.latest) {
                if (check?.hasUpdate && check?.reason) {
                    log(`发现新版本但无法自动更新：${check.reason}`);
                }
                return;
            }
            log(`发现新版本 ${check.latest.tagName || check.latest.sourceSha}，开始自动更新`);
            await service.apply(
                check.latest,
                (message) => log(message),
                createId(),
            );
            log(`新版本 ${check.latest.tagName || check.latest.sourceSha} 已准备好，正在重启服务`);
            if (typeof restart === 'function') await restart();
        } catch (error) {
            log(`自动更新失败：${error?.reason || error?.message || error}`);
        } finally {
            running = false;
        }
    };

    const start = () => {
        if (started) return;
        started = true;
        initialTimer = setTimeoutImpl(() => {
            initialTimer = null;
            void tick();
        }, initialDelay);
        initialTimer?.unref?.();
        repeatingTimer = setIntervalImpl(() => { void tick(); }, interval);
        repeatingTimer?.unref?.();
    };

    const stop = () => {
        started = false;
        if (initialTimer) {
            clearTimeoutImpl(initialTimer);
            initialTimer = null;
        }
        if (repeatingTimer) {
            clearIntervalImpl(repeatingTimer);
            repeatingTimer = null;
        }
    };

    /** 模式刚切到 auto 时立即检查一次，不必等第一个定时器。 */
    const kick = () => {
        if (!started) return;
        if (initialTimer) {
            clearTimeoutImpl(initialTimer);
            initialTimer = null;
        }
        void tick();
    };

    return { start, stop, kick, tick };
}
