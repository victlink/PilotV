import express from 'express';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPilotVUpdateModeRouter } from './pilotv-update-mode.js';
import { createUpdateModeStore, DEFAULT_UPDATE_MODE } from '../services/updateModeStore.js';

const tempDirs = [];

async function createStoreAndFile() {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pilotv-update-mode-'));
    tempDirs.push(dir);
    const filePath = path.join(dir, 'update-settings.json');
    return { store: createUpdateModeStore({ filePath }), filePath };
}

afterEach(async () => {
    await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function request(store, pathname, init) {
    const onModeChanged = vi.fn();
    const app = express();
    app.use(express.json());
    app.use('/api/pilotv/update-mode', createPilotVUpdateModeRouter({ store, onModeChanged }));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.on('listening', resolve));
    try {
        const response = await fetch(`http://127.0.0.1:${server.address().port}${pathname}`, init);
        return { status: response.status, body: await response.json(), onModeChanged };
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
}

describe('PC update mode API', () => {
    it('defaults to manual and persists a mode change', async () => {
        const { store, filePath } = await createStoreAndFile();
        const initial = await request(store, '/api/pilotv/update-mode');
        expect(initial.status).toBe(200);
        expect(initial.body).toEqual({ mode: DEFAULT_UPDATE_MODE, modes: ['manual', 'auto'] });

        const saved = await request(store, '/api/pilotv/update-mode', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ mode: 'auto' }),
        });
        expect(saved.status).toBe(200);
        expect(saved.body).toEqual({ mode: 'auto' });
        expect(saved.onModeChanged).toHaveBeenCalledWith('auto');

        // A fresh store instance reads the persisted file after a restart.
        const reloaded = createUpdateModeStore({ filePath });
        expect(reloaded.getMode()).toBe('auto');
    });

    it('rejects unknown modes', async () => {
        const { store } = await createStoreAndFile();
        const result = await request(store, '/api/pilotv/update-mode', {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ mode: 'silent' }),
        });
        expect(result.status).toBe(400);
        expect(result.body.error).toBe('invalidMode');
        expect(result.onModeChanged).not.toHaveBeenCalled();
        expect(store.getMode()).toBe(DEFAULT_UPDATE_MODE);
    });
});
