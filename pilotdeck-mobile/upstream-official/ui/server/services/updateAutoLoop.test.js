import { describe, expect, it, vi } from 'vitest';
import { createUpdateAutoLoop } from './updateAutoLoop.js';

function createLoop({ mode = 'auto', check, status = { updateInProgress: false, lastUpdateResult: null }, apply, restart } = {}) {
    const log = vi.fn();
    const service = {
        check: check || vi.fn(async () => ({ hasUpdate: false, canUpdate: false, reason: 'upToDate' })),
        apply: apply || vi.fn(async () => ({ success: true, needsRestart: true })),
        status: () => status,
    };
    const loop = createUpdateAutoLoop({
        service,
        getMode: () => mode,
        restart: restart || vi.fn(async () => {}),
        createId: () => 'test-update-id',
        log,
    });
    return { loop, service, log };
}

describe('PC auto update loop', () => {
    it('does nothing in manual mode', async () => {
        const { loop, service } = createLoop({ mode: 'manual' });
        await loop.tick();
        expect(service.check).not.toHaveBeenCalled();
        expect(service.apply).not.toHaveBeenCalled();
    });

    it('applies an eligible update and restarts', async () => {
        const latest = { tagName: 'v2026.12.25', sourceSha: 'a'.repeat(40) };
        const apply = vi.fn(async (_target, progress) => {
            progress('building');
            return { success: true, needsRestart: true };
        });
        const restart = vi.fn(async () => {});
        const { loop, log } = createLoop({
            check: vi.fn(async () => ({ hasUpdate: true, canUpdate: true, reason: null, latest })),
            apply,
            restart,
        });
        await loop.tick();
        expect(apply).toHaveBeenCalledWith(latest, expect.any(Function), 'test-update-id');
        expect(restart).toHaveBeenCalledTimes(1);
        expect(log).toHaveBeenCalledWith('building');
    });

    it('skips updates that cannot be applied automatically', async () => {
        const apply = vi.fn();
        const restart = vi.fn();
        const { loop, log } = createLoop({
            check: vi.fn(async () => ({ hasUpdate: true, canUpdate: false, reason: 'localChanges' })),
            apply,
            restart,
        });
        await loop.tick();
        expect(apply).not.toHaveBeenCalled();
        expect(restart).not.toHaveBeenCalled();
        expect(log).toHaveBeenCalledWith(expect.stringContaining('localChanges'));
    });

    it('does not re-enter while an update is already prepared for restart', async () => {
        const { loop, service } = createLoop({
            status: { updateInProgress: false, lastUpdateResult: { success: true, needsRestart: true } },
        });
        await loop.tick();
        expect(service.check).not.toHaveBeenCalled();
    });

    it('swallows apply failures and keeps the loop alive', async () => {
        const restart = vi.fn();
        const { loop, log } = createLoop({
            check: vi.fn(async () => ({ hasUpdate: true, canUpdate: true, latest: { tagName: 'v1', sourceSha: 'b'.repeat(40) } })),
            apply: vi.fn(async () => { throw Object.assign(new Error('boom'), { reason: 'buildFailed' }); }),
            restart,
        });
        await expect(loop.tick()).resolves.toBeUndefined();
        expect(restart).not.toHaveBeenCalled();
        expect(log).toHaveBeenCalledWith(expect.stringContaining('buildFailed'));
    });
});
