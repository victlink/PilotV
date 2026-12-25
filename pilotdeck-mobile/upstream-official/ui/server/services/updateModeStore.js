import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { resolvePilotHome } from '../utils/pilotPaths.js';

export const UPDATE_MODES = ['manual', 'auto'];
export const DEFAULT_UPDATE_MODE = 'manual';

export function normalizeUpdateMode(value) {
    const mode = String(value || '').trim().toLowerCase();
    return UPDATE_MODES.includes(mode) ? mode : null;
}

/**
 * 电脑端升级模式的持久化存储。
 *
 * 存在 ~/.pilotdeck/update-settings.json，重启服务后仍然保留；默认 manual，
 * 避免老部署未经同意在后台自动重启。写入用临时文件 + rename，避免掉电写坏。
 */
export function createUpdateModeStore({ filePath } = {}) {
    const resolvePath = () => {
        if (typeof filePath === 'function') return filePath();
        if (filePath) return filePath;
        return path.join(resolvePilotHome(), 'update-settings.json');
    };
    let cached = null;
    let cachedPath = '';

    const getMode = () => {
        const target = resolvePath();
        if (cached && cachedPath === target) return cached;
        let mode = DEFAULT_UPDATE_MODE;
        try {
            const parsed = JSON.parse(fs.readFileSync(target, 'utf8'));
            mode = normalizeUpdateMode(parsed?.mode) || DEFAULT_UPDATE_MODE;
        } catch { /* 文件不存在或损坏：回落到默认手动模式 */ }
        cached = mode;
        cachedPath = target;
        return mode;
    };

    const setMode = (value) => {
        const mode = normalizeUpdateMode(value);
        if (!mode) {
            const error = new Error('Update mode must be "manual" or "auto".');
            error.reason = 'invalidMode';
            throw error;
        }
        const target = resolvePath();
        fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
        const temp = `${target}.${process.pid}.${randomUUID()}.tmp`;
        fs.writeFileSync(temp, `${JSON.stringify({ version: 1, mode }, null, 2)}\n`, { mode: 0o600 });
        fs.renameSync(temp, target);
        cached = mode;
        cachedPath = target;
        return mode;
    };

    return { getMode, setMode };
}
