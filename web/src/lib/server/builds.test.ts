import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import type { BuildManifest } from '$lib/types/manifest';

const testDatabase = vi.hoisted(() => ({
	path: `/tmp/kwikshack-vitest-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.db`
}));

vi.mock('$app/environment', () => ({ building: true }));
vi.mock('$env/dynamic/private', () => ({ env: { DATABASE_URL: testDatabase.path } }));

import {
	buildSummary,
	buildTags,
	createBuild,
	distinctDecorItemCount,
	enrichItems,
	getBuild,
	getBuildLikeState,
	listBuilds,
	listTags,
	toggleBuildLike
} from './builds';
import { searchDecorItems } from './decor';
import { migrateTestDatabase, removeTestDatabase } from './test-db';

const compactManifest: BuildManifest = {
	shareCode: 'compact-code',
	blueprintType: 'House',
	contentGroups: [{ contentType: 3, entries: [{ itemID: 101, total: 2 }] }],
	budgetInfo: null,
	blockingRequirements: null
};

/** The raw `last_verified_at` column (epoch seconds), bypassing every read path. */
function storedVerifiedAt(shareCode: string): number | null {
	const sqlite = new Database(testDatabase.path);
	const row = sqlite.prepare('SELECT last_verified_at FROM builds WHERE share_code = ?').get(shareCode) as
		| { last_verified_at: number | null }
		| undefined;
	sqlite.close();
	if (!row) throw new Error(`no build with share code ${shareCode}`);
	return row.last_verified_at;
}

/** Put a row into a stored state no write path in this module produces. */
function setStoredVerification(shareCode: string, codeStatus: string, verifiedAt: number | null): void {
	const sqlite = new Database(testDatabase.path);
	sqlite.prepare('UPDATE builds SET code_status = ?, last_verified_at = ? WHERE share_code = ?').run(codeStatus, verifiedAt, shareCode);
	sqlite.close();
}

beforeAll(() => {
	// Build the schema from the real migrations rather than restating it here.
	// A hand-written copy of the schema in tests is the same drift mechanism that
	// bit the deployed database.
	migrateTestDatabase(testDatabase.path);
	const sqlite = new Database(testDatabase.path);
	const insert = sqlite.prepare(
		'INSERT INTO decor_items (item_id, record_id, name, icon, updated_at) VALUES (?, ?, ?, ?, ?)'
	);
	insert.run(100, 200, 'Catalog Chair', '123456', 1);
	insert.run(101, null, 'Compact Table', '654321', 1);
	sqlite.prepare("UPDATE decor_items SET category = 'Seating' WHERE item_id = 100").run();
	sqlite.prepare('UPDATE decor_items SET tags = ? WHERE item_id = 100').run(JSON.stringify(['cozy', 'human', 'small']));
	sqlite.prepare('UPDATE decor_items SET tags = ? WHERE item_id = 101').run(JSON.stringify(['rustic', 'cozy']));
	sqlite.close();
});

afterAll(() => {
	removeTestDatabase(testDatabase.path);
});

describe('enrichItems', () => {
	it('enriches compact itemID entries and live recordID entries', () => {
		const manifest: BuildManifest = {
			shareCode: 'mixed-code',
			blueprintType: 'House',
			contentGroups: [
				{
					contentType: 3,
					entries: [
						{ itemID: 101, total: 2 },
						{ recordID: 200, total: 3, name: 'Payload Chair' },
						{ recordID: 999, total: 1, name: 'Unmapped Decor' }
					]
				}
			],
			budgetInfo: null,
			blockingRequirements: null
		};

		// No canonical decor is synced in this suite, so every entry falls back to
		// the legacy catalog and then to the submitted name — and none is marked
		// canonical. Canonical-wins behaviour is covered in decor-canonical.test.ts.
		expect(enrichItems(manifest)).toEqual([
			{ key: 101, itemID: 101, recordID: null, name: 'Compact Table', icon: '654321', count: 2, decorId: null, canonical: false, category: '' },
			{ key: 200, itemID: 100, recordID: 200, name: 'Catalog Chair', icon: '123456', count: 3, decorId: null, canonical: false, category: 'Seating' },
			{ key: 999, itemID: null, recordID: 999, name: 'Unmapped Decor', icon: null, count: 1, decorId: null, canonical: false, category: null }
		]);
	});
});

describe('buildSummary', () => {
	it('counts decor and room entries across both group field shapes', () => {
		const manifest: BuildManifest = {
			...compactManifest,
			contentGroups: [
				{ contentType: 3, entries: [{ itemID: 1 }, { itemID: 2 }] },
				{ groupType: 3, entries: [{ itemID: 3 }] },
				{ contentType: 2, entries: [{ recordID: 4 }, { recordID: 5 }] },
				{ contentType: 1, entries: [{ recordID: 6 }] }
			]
		};

		expect(buildSummary(manifest)).toEqual({ decorCount: 3, roomCount: 2 });
	});

	it('uses manifest quantities for the placed decor count', () => {
		expect(buildSummary(compactManifest)).toEqual({ decorCount: 2, roomCount: 0 });
	});

	it('counts distinct decor identities and ignores structural entries', () => {
		const manifest: BuildManifest = {
			...compactManifest,
			contentGroups: [
				{ contentType: 3, entries: [{ itemID: 1 }, { itemID: 1 }, { recordID: 2 }] },
				{ contentType: 2, entries: [{ itemID: 3 }] }
			]
		};

		expect(distinctDecorItemCount(manifest)).toBe(2);
	});
});

describe('searchDecorItems', () => {
	it('searches names and categories', () => {
		expect(searchDecorItems('table')).toEqual([
			{ itemID: 101, recordID: null, name: 'Compact Table', icon: '654321', category: '' }
		]);
		expect(searchDecorItems('seating')).toEqual([
			{ itemID: 100, recordID: 200, name: 'Catalog Chair', icon: '123456', category: 'Seating' }
		]);
	});
});

describe('buildTags and listTags', () => {
	it('unions deduped catalog tags across a build decor items, most frequent first', () => {
		const manifest: BuildManifest = {
			...compactManifest,
			contentGroups: [
				{ contentType: 3, entries: [{ itemID: 100 }, { itemID: 101 }] },
				{ contentType: 2, entries: [{ itemID: 999 }] } // structural, ignored
			]
		};
		expect(buildTags(manifest)).toEqual(['cozy', 'human', 'rustic', 'small']);
	});

	it('lists distinct tags with usage counts across builds', () => {
		createBuild({
			shareCode: 'tagged-code',
			title: 'Tagged Build',
			blueprintType: 'House',
			faction: null,
			manifest: {
				...compactManifest,
				shareCode: 'tagged-code',
				contentGroups: [{ contentType: 3, entries: [{ itemID: 100 }] }]
			}
		});
		const counts = new Map(listTags().map((t) => [t.tag, t.count]));
		expect(counts.get('cozy')).toBe(1);
		expect(counts.get('human')).toBe(1);
		expect(counts.get('small')).toBe(1);
		expect(counts.get('rustic')).toBeUndefined();
	});
	it('populates tags on listBuilds records (not just listTags)', () => {
		createBuild({
			shareCode: 'tags-on-record',
			title: 'Tags On Record',
			blueprintType: 'House',
			faction: null,
			manifest: {
				...compactManifest,
				shareCode: 'tags-on-record',
				contentGroups: [{ contentType: 3, entries: [{ itemID: 100 }] }]
			}
		});
		const record = listBuilds({ tag: 'cozy' }).find((b) => b.shareCode === 'tags-on-record');
		expect(record?.tags).toContain('cozy');
	});
});

describe('createBuild and listBuilds', () => {
	it.each(['full_house', 'interior', 'exterior', 'room'] as const)('round-trips blueprint scope %s', (blueprintScope) => {
		const record = createBuild({
			shareCode: `scope-${blueprintScope}`,
			title: `Scope ${blueprintScope}`,
			blueprintType: blueprintScope === 'full_house' ? 'House' : blueprintScope[0].toUpperCase() + blueprintScope.slice(1),
			blueprintScope,
			faction: null,
			manifest: { ...compactManifest, shareCode: `scope-${blueprintScope}` }
		});

		expect(getBuild(record.id)?.blueprintScope).toBe(blueprintScope);
	});

	it('round-trips a build through the isolated SQLite database', () => {
		const created = createBuild({
			shareCode: compactManifest.shareCode,
			title: 'Compact Build',
			description: 'Round-trip test',
			blueprintType: 'Interior',
			blueprintScope: 'room',
			faction: null,
			authorName: 'Builder',
			manifest: compactManifest,
			screenshotUrls: ['/uploads/test.png']
		});

		const listed = listBuilds({ q: 'Compact' });
		expect(listed).toHaveLength(1);
		expect(listed[0]).toMatchObject({
			id: created.id,
			shareCode: 'compact-code',
			title: 'Compact Build',
			description: 'Round-trip test',
			blueprintType: 'Interior',
			blueprintScope: 'room',
			authorName: 'Builder',
			manifest: compactManifest,
			primaryScreenshot: '/uploads/test.png'
		});
	});

	it('searches build descriptions and creator names as well as titles', () => {
		expect(listBuilds({ q: 'Round-trip' }).map((build) => build.title)).toContain('Compact Build');
		expect(listBuilds({ q: 'Builder' }).map((build) => build.title)).toContain('Compact Build');
	});

	it('upserts on duplicate shareCode instead of inserting a second row', () => {
		const first = createBuild({
			shareCode: 'upsert-code',
			title: 'Upsert First',
			blueprintType: 'House',
			faction: null,
			manifest: { ...compactManifest, shareCode: 'upsert-code' }
		});

		const second = createBuild({
			shareCode: 'upsert-code',
			title: 'Upsert Second',
			blueprintType: 'Interior',
			faction: null,
			manifest: { ...compactManifest, shareCode: 'upsert-code' },
			overwriteExisting: true
		});

		expect(second.id).toBe(first.id);
		// An overwrite is a resubmission, not a verification.
		expect(second.codeStatus).toBe('unverified');
		expect(second.lastVerifiedAt).toBeNull();
		expect(storedVerifiedAt('upsert-code')).toBeNull();

		const listed = listBuilds({ q: 'Upsert' });
		expect(listed).toHaveLength(1);
		expect(listed[0].id).toBe(first.id);
		expect(listed[0].title).toBe('Upsert Second');
		expect(listed[0].blueprintType).toBe('Interior');
	});

	it('leaves last_verified_at null when a build is submitted', () => {
		const record = createBuild({
			shareCode: 'unverified-submission',
			title: 'Unverified Submission',
			blueprintType: 'House',
			faction: null,
			manifest: { ...compactManifest, shareCode: 'unverified-submission' }
		});

		expect(record.codeStatus).toBe('unverified');
		expect(record.lastVerifiedAt).toBeNull();
		// The stored column, not just the record built from it.
		expect(storedVerifiedAt('unverified-submission')).toBeNull();
	});

	it('clears a verified date when an overwrite resets the code to unverified', () => {
		const first = createBuild({
			shareCode: 'verified-then-overwritten',
			title: 'Verified Then Overwritten',
			blueprintType: 'House',
			faction: null,
			manifest: { ...compactManifest, shareCode: 'verified-then-overwritten' }
		});
		setStoredVerification('verified-then-overwritten', 'active', 1_800_000_000);
		expect(getBuild(first.id)?.lastVerifiedAt).toEqual(new Date(1_800_000_000 * 1000));

		const second = createBuild({
			shareCode: 'verified-then-overwritten',
			title: 'Verified Then Overwritten',
			blueprintType: 'House',
			faction: null,
			manifest: { ...compactManifest, shareCode: 'verified-then-overwritten' },
			overwriteExisting: true
		});

		expect(second.codeStatus).toBe('unverified');
		expect(second.lastVerifiedAt).toBeNull();
		expect(storedVerifiedAt('verified-then-overwritten')).toBeNull();
	});

	it('reports a verified date only for a build whose code is verified', () => {
		const legacy = createBuild({
			shareCode: 'legacy-stamped',
			title: 'Verified Date Legacy',
			blueprintType: 'House',
			faction: null,
			manifest: { ...compactManifest, shareCode: 'legacy-stamped' }
		});
		const expired = createBuild({
			shareCode: 'expired-stamped',
			title: 'Verified Date Expired',
			blueprintType: 'House',
			faction: null,
			manifest: { ...compactManifest, shareCode: 'expired-stamped' }
		});
		const verified = createBuild({
			shareCode: 'verified-stamped',
			title: 'Verified Date Active',
			blueprintType: 'House',
			faction: null,
			manifest: { ...compactManifest, shareCode: 'verified-stamped' }
		});
		// Rows as the old createBuild left them: a timestamp beside a code nobody
		// verified. The stored value is deliberately left in place.
		setStoredVerification('legacy-stamped', 'unverified', 1_800_000_000);
		setStoredVerification('expired-stamped', 'expired', 1_800_000_000);
		setStoredVerification('verified-stamped', 'active', 1_800_000_000);

		expect(storedVerifiedAt('legacy-stamped')).toBe(1_800_000_000);
		expect(getBuild(legacy.id)?.lastVerifiedAt).toBeNull();
		expect(getBuild(expired.id)?.lastVerifiedAt).toBeNull();
		expect(getBuild(verified.id)?.lastVerifiedAt).toEqual(new Date(1_800_000_000 * 1000));

		const listed = new Map(listBuilds({ q: 'Verified Date' }).map((build) => [build.title, build.lastVerifiedAt]));
		expect(listed.get('Verified Date Legacy')).toBeNull();
		expect(listed.get('Verified Date Expired')).toBeNull();
		expect(listed.get('Verified Date Active')).toEqual(new Date(1_800_000_000 * 1000));
	});

	it('does not let the default public create path overwrite an existing share code', () => {
		const first = createBuild({
			shareCode: 'create-once-code',
			title: 'Original Build',
			blueprintType: 'House',
			faction: null,
			manifest: { ...compactManifest, shareCode: 'create-once-code' }
		});
		const duplicate = createBuild({
			shareCode: 'create-once-code',
			title: 'Replacement Build',
			blueprintType: 'Interior',
			faction: null,
			manifest: { ...compactManifest, shareCode: 'create-once-code' }
		});

		expect(duplicate.id).toBe(first.id);
		expect(getBuild(first.id)?.title).toBe('Original Build');
	});

	it('filters by manifest itemID before applying pagination', () => {
		createBuild({
			shareCode: 'item-match',
			title: 'Item Filter Match',
			blueprintType: 'House',
			faction: null,
			manifest: { ...compactManifest, shareCode: 'item-match', contentGroups: [{ contentType: 3, entries: [{ itemID: 701 }] }] }
		});
		createBuild({
			shareCode: 'item-miss',
			title: 'Item Filter Miss',
			blueprintType: 'House',
			faction: null,
			manifest: { ...compactManifest, shareCode: 'item-miss', contentGroups: [{ contentType: 3, entries: [{ itemID: 702 }] }] }
		});

		const listed = listBuilds({ q: 'Item Filter', itemIDs: [701], limit: 1 });
		expect(listed.map((build) => build.title)).toEqual(['Item Filter Match']);
	});

	it('matches decor filters against live recordID-only manifests', () => {
		createBuild({
			shareCode: 'record-filter-match',
			title: 'Record Filter Match',
			blueprintType: 'House',
			faction: null,
			manifest: {
				...compactManifest,
				shareCode: 'record-filter-match',
				contentGroups: [{ contentType: 3, entries: [{ recordID: 200, total: 1 }] }]
			}
		});

		expect(listBuilds({ itemIDs: [100] }).map((build) => build.title)).toContain('Record Filter Match');
	});

	it('sorts by distinct decor item count', () => {
		createBuild({
			shareCode: 'sort-sparse',
			title: 'Sort Spec Sparse',
			blueprintType: 'House',
			faction: null,
			manifest: { ...compactManifest, shareCode: 'sort-sparse', contentGroups: [{ contentType: 3, entries: [{ itemID: 801 }] }] }
		});
		createBuild({
			shareCode: 'sort-rich',
			title: 'Sort Spec Rich',
			blueprintType: 'House',
			faction: null,
			manifest: {
				...compactManifest,
				shareCode: 'sort-rich',
				contentGroups: [
					{ contentType: 3, entries: [{ itemID: 802 }, { itemID: 803 }, { itemID: 802 }] },
					{ contentType: 2, entries: [{ itemID: 804 }] }
				]
			}
		});

		const listed = listBuilds({ q: 'Sort Spec', sort: 'most_items' });
		expect(listed.map((build) => build.title)).toEqual(['Sort Spec Rich', 'Sort Spec Sparse']);
	});

	it('filters by exact author name', () => {
		const listed = listBuilds({ author: 'Builder' });
		expect(listed.map((build) => build.title)).toContain('Compact Build');
		expect(listed.every((build) => build.authorName === 'Builder')).toBe(true);
		expect(listBuilds({ author: 'builder' })).toEqual([]);
	});

	it('toggles one like per client and sorts by like count', () => {
		const [target] = listBuilds({ q: 'Sort Spec Sparse' });
		expect(getBuildLikeState(target.id, 'client-one')).toEqual({ likeCount: 0, liked: false });
		expect(toggleBuildLike(target.id, 'client-one')).toEqual({ likeCount: 1, liked: true });
		expect(getBuildLikeState(target.id, 'client-one')).toEqual({ likeCount: 1, liked: true });
		expect(toggleBuildLike(target.id, 'client-two')).toEqual({ likeCount: 2, liked: true });

		const sorted = listBuilds({ q: 'Sort Spec', sort: 'most_liked', clientId: 'client-one' });
		expect(sorted[0]).toMatchObject({ id: target.id, likeCount: 2, liked: true });
		expect(toggleBuildLike(target.id, 'client-one')).toEqual({ likeCount: 1, liked: false });
	});
});
