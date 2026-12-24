import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import type { BuildManifest } from '$lib/types/manifest';

const testDatabase = vi.hoisted(() => ({
	path: `/tmp/kwikshack-vitest-verified-at-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.db`
}));

vi.mock('$app/environment', () => ({ building: true, dev: true }));
vi.mock('$env/dynamic/private', () => ({ env: { DATABASE_URL: testDatabase.path } }));

import { createBuild } from '$lib/server/builds';
import { migrateTestDatabase, removeTestDatabase } from '$lib/server/test-db';
import { GET as listBuildsApi, POST as submitBuildApi } from './+server';
import { GET as getBuildApi } from './[id]/+server';
import { load as loadBuildPage } from '../../builds/[id]/+page.server';
import { load as loadHomePage } from '../../+page.server';

/**
 * `last_verified_at` used to be stamped on every submission, so stored rows
 * carry a timestamp beside a code nobody verified. These drive the real route
 * handlers and loaders against such rows and assert on what leaves the server.
 */
const STAMP = 1_800_000_000;
const STAMP_ISO = new Date(STAMP * 1000).toISOString();

const ids: Record<'legacy' | 'expired' | 'verified', string> = { legacy: '', expired: '', verified: '' };

function manifest(shareCode: string): BuildManifest {
	return {
		shareCode,
		blueprintType: 'House',
		contentGroups: [{ contentType: 3, entries: [{ itemID: 101, total: 2 }] }],
		budgetInfo: null,
		blockingRequirements: null
	};
}

// Stands in for SvelteKit's fetch; the loaders only use it to ask for tags.
const noTags = (async () => new Response('[]', { headers: { 'content-type': 'application/json' } })) as typeof fetch;

beforeAll(() => {
	migrateTestDatabase(testDatabase.path);
	const states = { legacy: 'unverified', expired: 'expired', verified: 'active' } as const;
	for (const key of Object.keys(states) as (keyof typeof states)[]) {
		ids[key] = createBuild({
			shareCode: `${key}-code`,
			title: `Route ${key}`,
			blueprintType: 'House',
			faction: null,
			manifest: manifest(`${key}-code`)
		}).id;
	}
	const sqlite = new Database(testDatabase.path);
	const update = sqlite.prepare('UPDATE builds SET code_status = ?, last_verified_at = ? WHERE id = ?');
	for (const key of Object.keys(states) as (keyof typeof states)[]) update.run(states[key], STAMP, ids[key]);
	sqlite.close();
});

afterAll(() => {
	removeTestDatabase(testDatabase.path);
});

describe('GET /api/builds', () => {
	it('returns a verified date only for builds whose code is verified', async () => {
		const response = await listBuildsApi({ url: new URL('http://localhost/api/builds?q=Route') } as never);
		const body = (await response.json()) as { builds: { id: string; codeStatus: string; lastVerifiedAt: string | null }[] };
		const byId = new Map(body.builds.map((build) => [build.id, build]));

		expect(byId.get(ids.legacy)).toMatchObject({ codeStatus: 'unverified', lastVerifiedAt: null });
		expect(byId.get(ids.expired)).toMatchObject({ codeStatus: 'expired', lastVerifiedAt: null });
		expect(byId.get(ids.verified)).toMatchObject({ codeStatus: 'active', lastVerifiedAt: STAMP_ISO });
	});
});

describe('GET /api/builds/:id', () => {
	async function fetchBuild(id: string): Promise<{ codeStatus: string; lastVerifiedAt: string | null }> {
		const response = await getBuildApi({ params: { id }, url: new URL(`http://localhost/api/builds/${id}`) } as never);
		return (await response.json()) as { codeStatus: string; lastVerifiedAt: string | null };
	}

	it('does not return a verified date for an unverified build that has one stored', async () => {
		expect(await fetchBuild(ids.legacy)).toMatchObject({ codeStatus: 'unverified', lastVerifiedAt: null });
		expect(await fetchBuild(ids.expired)).toMatchObject({ codeStatus: 'expired', lastVerifiedAt: null });
	});

	it('returns the verified date for a verified build', async () => {
		expect(await fetchBuild(ids.verified)).toMatchObject({ codeStatus: 'active', lastVerifiedAt: STAMP_ISO });
	});
});

describe('POST /api/builds', () => {
	it('stores no verified date for a new submission', async () => {
		const response = await submitBuildApi({
			getClientAddress: () => '127.0.0.1',
			request: new Request('http://localhost/api/builds', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ shareCode: 'posted-code', title: 'Route posted', manifest: manifest('posted-code') })
			})
		} as never);
		expect(response.status).toBe(201);
		const { id } = (await response.json()) as { id: string };

		const sqlite = new Database(testDatabase.path);
		const row = sqlite.prepare('SELECT code_status, last_verified_at FROM builds WHERE id = ?').get(id);
		sqlite.close();
		expect(row).toEqual({ code_status: 'unverified', last_verified_at: null });
	});
});

describe('page loaders', () => {
	it('build page data carries a verified date only for a verified build', async () => {
		const load = (id: string) =>
			loadBuildPage({ params: { id }, fetch: noTags } as never) as Promise<{ build: { lastVerifiedAt: Date | null } }>;

		expect((await load(ids.legacy)).build.lastVerifiedAt).toBeNull();
		expect((await load(ids.expired)).build.lastVerifiedAt).toBeNull();
		expect((await load(ids.verified)).build.lastVerifiedAt).toEqual(new Date(STAMP * 1000));
	});

	it('home page data carries a verified date only for a verified build', async () => {
		const data = (await loadHomePage({ url: new URL('http://localhost/?q=Route'), fetch: noTags } as never)) as {
			builds: { id: string; lastVerifiedAt: Date | null }[];
		};
		const byId = new Map(data.builds.map((build) => [build.id, build.lastVerifiedAt]));

		expect(byId.get(ids.legacy)).toBeNull();
		expect(byId.get(ids.expired)).toBeNull();
		expect(byId.get(ids.verified)).toEqual(new Date(STAMP * 1000));
	});
});
