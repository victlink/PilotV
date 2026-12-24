import { describe, expect, it, vi, beforeEach } from 'vitest';

const mocks = vi.hoisted(() => ({ authenticatedFetch: vi.fn() }));

vi.mock('../utils/api', () => ({ authenticatedFetch: mocks.authenticatedFetch }));

import {
    fetchProjectTeam,
    isProjectTeamUnsupported,
    ProjectTeamRequestError,
    sessionAgentBinding,
} from './projectTeamApi';

function jsonResponse(status: number, body: unknown): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'Content-Type': 'application/json' },
    });
}

describe('projectTeamApi error detail', () => {
    beforeEach(() => {
        mocks.authenticatedFetch.mockReset();
    });

    it('renders nested error objects instead of [object Object]', async () => {
        mocks.authenticatedFetch.mockResolvedValue(jsonResponse(404, {
            error: { code: 'API_ROUTE_NOT_FOUND', message: 'API route not found: GET /api/project-team' },
        }));

        await expect(fetchProjectTeam('/tmp/project')).rejects.toThrow(/API route not found/);
        await expect(fetchProjectTeam('/tmp/project')).rejects.not.toThrow(/\[object Object\]/);
    });

    it('keeps plain string error bodies readable', async () => {
        mocks.authenticatedFetch.mockResolvedValue(jsonResponse(400, { error: 'projectRoot is required.' }));

        await expect(fetchProjectTeam('')).rejects.toThrow(/projectRoot is required\./);
    });

    it('flags 404 route-missing responses as unsupported backends', async () => {
        mocks.authenticatedFetch.mockResolvedValue(jsonResponse(404, {
            error: { code: 'API_ROUTE_NOT_FOUND', message: 'API route not found' },
        }));

        const error = await sessionAgentBinding('/tmp/project', 's-1').catch((e) => e);
        expect(error).toBeInstanceOf(ProjectTeamRequestError);
        expect(error.status).toBe(404);
        expect(error.code).toBe('API_ROUTE_NOT_FOUND');
        expect(isProjectTeamUnsupported(error)).toBe(true);
    });

    it('does not treat ordinary failures as unsupported backends', async () => {
        mocks.authenticatedFetch.mockResolvedValue(jsonResponse(500, { error: 'boom' }));

        const error = await sessionAgentBinding('/tmp/project', 's-1').catch((e) => e);
        expect(isProjectTeamUnsupported(error)).toBe(false);
    });
});
