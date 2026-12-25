import express from 'express';
import { UPDATE_MODES, normalizeUpdateMode } from '../services/updateModeStore.js';

/**
 * 电脑端（宿主）升级模式接口：GET 读取当前模式，PUT 切换 manual / auto。
 *
 * 挂在 /api/pilotv/update-mode，与 /api/pilotv/pair/* 一样由前端直连后端；
 * 网关必须把该路径透传给后端，不能当成设备清单接口拦下来。
 */
export function createPilotVUpdateModeRouter({ store, onModeChanged = () => {} }) {
    const router = express.Router();

    router.get('/', (_req, res) => {
        res.json({ mode: store.getMode(), modes: UPDATE_MODES });
    });

    router.put('/', (req, res) => {
        const mode = normalizeUpdateMode(req.body?.mode);
        if (!mode) {
            return res.status(400).json({
                error: 'invalidMode',
                message: '升级模式只能是 manual 或 auto',
            });
        }
        try {
            const saved = store.setMode(mode);
            if (saved === 'auto') onModeChanged(saved);
            return res.json({ mode: saved });
        } catch (error) {
            return res.status(500).json({ error: 'saveFailed', message: error.message });
        }
    });

    return router;
}
