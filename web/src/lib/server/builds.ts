import { db } from './db';
import { blueprintAuditEvents, builds, decorItems, indexedBlueprints, likes, screenshots, users } from './db/schema';
import { asc, desc, eq, inArray, like, and, or, isNull, count } from 'drizzle-orm';
import type { BlueprintScope, BuildManifest, PlacementData } from '$lib/types/manifest';
import { lookupCanonical } from './decor-canonical';

export interface BuildRecord {
	id: string;
	shareCode: string;
	codeStatus: string;
	blueprintType: string;
	blueprintScope: BlueprintScope | null;
	faction: string | null;
	title: string;
	description: string | null;
	authorName: string | null;
	manifest: BuildManifest;
	placementData: PlacementData | null;
	/** When the share code was confirmed importable. Always null unless `codeStatus` is `active`. */
	lastVerifiedAt: Date | null;
	createdAt: Date;
	likeCount: number;
	liked: boolean;
	tags?: string[];
	primaryScreenshot: string | null;
}

export type FeaturedBuildRecord = BuildRecord;

export type BuildSort = 'newest' | 'most_items' | 'most_liked';

/** Create-or-get a user by display name (v0: no auth, name is a label). */
function ensureUser(name: string): string | null {
	if (!name) return null;
	const existing = db.select({ id: users.id }).from(users).where(eq(users.name, name)).get();
	if (existing) return existing.id;
	const id = crypto.randomUUID();
	db.insert(users).values({ id, name }).run();
	return id;
}

/**
 * Self-learning recordID→itemID map. The static catalog only knows recordIDs
 * for crafted items; manifests resolved by the addon carry BOTH recordID and
 * itemID. Learn from each submission so recordID-only builds (like the probe
 * builds) can resolve icons/names on later lookups.
 */
export function ingestRecordPairs(manifest: BuildManifest): void {
	for (const group of manifest.contentGroups ?? []) {
		const ct = group.contentType ?? group.groupType;
		if (ct !== 3) continue; // decor only
		for (const entry of group.entries ?? []) {
			const recordID = typeof entry.recordID === 'number' ? entry.recordID : null;
			const itemID = typeof entry.itemID === 'number' ? entry.itemID : null;
			if (recordID === null || itemID === null) continue;
			// Backfill record_id on an existing catalog row (if not yet known)
			db.update(decorItems)
				.set({ recordID })
				.where(and(eq(decorItems.itemID, itemID), isNull(decorItems.recordID)))
				.run();
			// Insert a stub row for items the catalog hasn't seen (name + recordID)
			db.insert(decorItems)
				.values({
					itemID,
					recordID,
					name: typeof entry.name === 'string' ? entry.name : `Item ${itemID}`
				})
				.onConflictDoNothing()
				.run();
		}
	}
}

/**
 * Reconcile a native submission with an indexed listing for the same share code.
 *
 * Both directions of this collision now have a defined outcome. `indexBlueprint`
 * already refuses a code a native build owns; this closes the reverse, where a
 * native submission takes a code that was already indexed.
 *
 * That happens for two very different reasons which are indistinguishable at
 * this endpoint:
 *
 *   1. The genuine creator submits their own build, which we had also indexed
 *      from their public post. Architecture says native wins.
 *   2. An operator points the companion at a third-party code to "resolve" it.
 *      This is misuse — the supported path is the admin ?/resolve form — but it
 *      is one wrong tool away and used to corrupt three things silently.
 *
 * So the outcome is made safe for both, without guessing which one occurred:
 *
 *   * The records are LINKED, so one blueprint is never two unrelated entries.
 *   * A PUBLISHED listing is archived — native takes precedence in presentation.
 *     A draft is left alone: archiving curated review work would destroy it for
 *     no visitor-facing benefit, since a draft is not public anyway.
 *   * The caller skips catalog learning entirely (see createBuild). We have
 *     positive evidence this code came from someone else's public share, and
 *     submission is not proof the submitter authored it — that is what claiming
 *     is for. `attachResolvedManifest` never taught the catalog; now neither
 *     does this path.
 *   * An audit event records the collision so an operator can see it happened.
 *
 * Uses the tables directly rather than importing blueprint-index, which imports
 * from this module.
 *
 * @returns true when the code was already indexed
 */
function reconcileWithIndexedListing(buildId: string, shareCode: string): boolean {
	const listing = db
		.select()
		.from(indexedBlueprints)
		.where(eq(indexedBlueprints.shareCode, shareCode))
		.get();
	if (!listing) return false;

	const now = new Date();
	db.transaction((tx) => {
		tx.update(indexedBlueprints)
			.set({
				nativeBuildId: buildId,
				publication: listing.publication === 'published' ? 'archived' : listing.publication,
				updatedAt: now
			})
			.where(eq(indexedBlueprints.id, listing.id))
			.run();
		tx.insert(blueprintAuditEvents)
			.values({
				id: crypto.randomUUID(),
				blueprintId: listing.id,
				event: 'native_build_submitted',
				actorAccountId: null,
				detail: {
					buildId,
					previousPublication: listing.publication,
					catalogLearningSkipped: true
				},
				createdAt: now
			})
			.run();
	});
	return true;
}

export function createBuild(input: {
	shareCode: string;
	title: string;
	description?: string;
	blueprintType: string;
	blueprintScope?: BlueprintScope | null;
	faction: string | null;
	authorName?: string;
	manifest: BuildManifest;
	placementData?: PlacementData | null;
	screenshotUrls?: string[];
	overwriteExisting?: boolean;
}): BuildRecord {
	if (!input.overwriteExisting) {
		const existing = getBuildByCode(input.shareCode);
		if (existing) return existing;
	}
	const id = crypto.randomUUID();
	const authorId = input.authorName ? ensureUser(input.authorName) : null;
	const insert = db.insert(builds)
		.values({
			id,
			shareCode: input.shareCode,
			codeStatus: 'unverified',
			blueprintType: input.blueprintType,
			blueprintScope: input.blueprintScope ?? null,
			faction: input.faction,
			title: input.title,
			description: input.description ?? '',
			authorId,
			manifest: input.manifest,
			placementData: input.placementData ?? null,
			// A submission is not a verification. Nothing here confirmed the code
			// imports, so there is no verified date to record.
			lastVerifiedAt: null
		});
	if (input.overwriteExisting) {
		insert.onConflictDoUpdate({
			target: builds.shareCode,
			set: {
				codeStatus: 'unverified',
				blueprintType: input.blueprintType,
				blueprintScope: input.blueprintScope ?? null,
				faction: input.faction,
				title: input.title,
				description: input.description ?? '',
				authorId,
				manifest: input.manifest,
				placementData: input.placementData ?? null,
				// The overwrite resets code_status to unverified, so any earlier
				// verified date no longer describes this row.
				lastVerifiedAt: null,
				updatedAt: new Date()
			}
		}).run();
	} else {
		insert.onConflictDoNothing().run();
	}
	// Resolve the persisted row — new id on insert, existing id on conflict.
	const record = getBuildByCode(input.shareCode)!;
	// A concurrent create may have won the unique-key race. Never let this
	// public create path mutate that winner's catalog associations or images.
	if (!input.overwriteExisting && record.id !== id) return record;

	// This code may already exist as an indexed third-party blueprint. If it
	// does, reconcile the two records and — importantly — do NOT let this
	// manifest teach the decor catalog. See reconcileWithIndexedListing.
	const wasAlreadyIndexed = reconcileWithIndexedListing(record.id, input.shareCode);
	if (!wasAlreadyIndexed) {
		// Learn recordID↔itemID pairs from this manifest (self-healing catalog map)
		ingestRecordPairs(input.manifest);
	}
	// Replace screenshots when the submission carries any (idempotent on re-submit).
	if (input.screenshotUrls?.length) {
		db.delete(screenshots).where(eq(screenshots.buildId, record.id)).run();
		for (let i = 0; i < input.screenshotUrls.length; i++) {
			db.insert(screenshots)
				.values({
					id: crypto.randomUUID(),
					buildId: record.id,
					url: input.screenshotUrls[i],
					caption: '',
					isPrimary: i === 0,
					sortOrder: i
				})
				.run();
		}
	}
	return record;
}

export function listBuilds(
	opts: {
		limit?: number;
		offset?: number;
		type?: string;
		faction?: string;
		q?: string;
		author?: string;
		tag?: string;
		itemIDs?: number[];
		sort?: BuildSort;
		clientId?: string;
	} = {}
): BuildRecord[] {
	const { limit = 24, offset = 0, type, faction, q, author, tag, itemIDs, sort = 'newest', clientId } = opts;
	const where = [];
	if (type) where.push(eq(builds.blueprintType, type));
	if (faction) where.push(eq(builds.faction, faction));
	if (q) where.push(or(like(builds.title, `%${q}%`), like(builds.description, `%${q}%`), like(users.name, `%${q}%`))!);
	if (author) where.push(eq(users.name, author));

	const rows = db
		.select({
			build: builds,
			author: users.name
		})
		.from(builds)
		.leftJoin(users, eq(builds.authorId, users.id))
		.where(where.length ? and(...where) : undefined)
		.all();

	let records = withLikeState(rows.map((r) => toBuildRecord(r.build, r.author)), clientId);
	if (itemIDs?.length) {
		const wantedItemIDs = new Set(itemIDs);
		const wantedRecordIDs = new Set(
			db
				.select({ recordID: decorItems.recordID })
				.from(decorItems)
				.where(inArray(decorItems.itemID, itemIDs))
				.all()
				.flatMap((row) => (row.recordID === null ? [] : [row.recordID]))
		);
		records = records.filter((record) =>
			manifestDecorIdentifiers(record.manifest).some(
				(identifier) =>
					(identifier.itemID !== null && wantedItemIDs.has(identifier.itemID)) ||
					(identifier.recordID !== null && wantedRecordIDs.has(identifier.recordID))
			)
		);
	}
	if (tag && records.some((record) => Array.isArray(record.tags))) {
		records = records.filter((record) => record.tags?.includes(tag));
	}

	records.sort((a, b) => {
		if (sort === 'most_liked') {
			const likeDifference = b.likeCount - a.likeCount;
			if (likeDifference !== 0) return likeDifference;
		}
		if (sort === 'most_items') {
			const countDifference = distinctDecorItemCount(b.manifest) - distinctDecorItemCount(a.manifest);
			if (countDifference !== 0) return countDifference;
		}
		return b.createdAt.getTime() - a.createdAt.getTime();
	});

	const start = Math.max(0, offset);
	return withPrimaryScreenshots(records.slice(start, start + Math.max(0, limit)));
}

export function getFeaturedBuild(): FeaturedBuildRecord | null {
	const rows = db
		.select({ build: builds, author: users.name })
		.from(builds)
		.leftJoin(users, eq(builds.authorId, users.id))
		.all();
	if (rows.length === 0) return null;

	const records = withPrimaryScreenshots(withLikeState(rows.map((row) => toBuildRecord(row.build, row.author))));
	const buildsWithImages = records.filter((record) => record.primaryScreenshot);
	const pool = buildsWithImages.length ? buildsWithImages : records;
	return pool[Math.floor(Math.random() * pool.length)];
}

export function getBuild(id: string, clientId?: string): BuildRecord | null {
	const row = db
		.select({ build: builds, author: users.name })
		.from(builds)
		.leftJoin(users, eq(builds.authorId, users.id))
		.where(eq(builds.id, id))
		.get();
	return row ? withPrimaryScreenshots(withLikeState([toBuildRecord(row.build, row.author)], clientId))[0] : null;
}

export function getBuildByCode(shareCode: string): BuildRecord | null {
	const row = db
		.select({ build: builds, author: users.name })
		.from(builds)
		.leftJoin(users, eq(builds.authorId, users.id))
		.where(eq(builds.shareCode, shareCode))
		.get();
	return row ? withPrimaryScreenshots(withLikeState([toBuildRecord(row.build, row.author)]))[0] : null;
}

/**
 * The verified date a build may report, given its stored `code_status`.
 *
 * Only `active` is a confirmation that the share code imports. `createBuild`
 * used to stamp `last_verified_at` on every submission, so rows written before
 * that was fixed carry a timestamp nobody verified. Every read goes through
 * here, so those rows never surface a verified date — on a page or in the API —
 * whether or not the stored values are ever corrected.
 */
export function verifiedAtForCodeStatus(codeStatus: string, lastVerifiedAt: Date | null): Date | null {
	return codeStatus === 'active' ? lastVerifiedAt : null;
}

function toBuildRecord(b: typeof builds.$inferSelect, authorName: string | null): BuildRecord {
	return {
		id: b.id,
		shareCode: b.shareCode,
		codeStatus: b.codeStatus,
		blueprintType: b.blueprintType,
		blueprintScope: b.blueprintScope,
		faction: b.faction,
		title: b.title,
		description: b.description,
		authorName,
		manifest: b.manifest as unknown as BuildManifest,
		placementData: b.placementData as unknown as PlacementData | null,
		lastVerifiedAt: verifiedAtForCodeStatus(b.codeStatus, b.lastVerifiedAt),
		createdAt: b.createdAt,
		likeCount: 0,
		liked: false,
		tags: buildTags(b.manifest as unknown as BuildManifest),
		primaryScreenshot: null
	};
}

function withPrimaryScreenshots(records: BuildRecord[]): BuildRecord[] {
	if (records.length === 0) return records;
	const buildIds = records.map((record) => record.id);
	const rows = db
		.select({ buildId: screenshots.buildId, url: screenshots.url })
		.from(screenshots)
		.where(inArray(screenshots.buildId, buildIds))
		.orderBy(desc(screenshots.isPrimary), asc(screenshots.sortOrder))
		.all();
	const firstByBuild = new Map<string, string>();
	for (const row of rows) {
		if (!firstByBuild.has(row.buildId)) firstByBuild.set(row.buildId, row.url);
	}
	return records.map((record) => ({ ...record, primaryScreenshot: firstByBuild.get(record.id) ?? null }));
}

function withLikeState(records: BuildRecord[], clientId?: string): BuildRecord[] {
	if (records.length === 0) return records;
	const buildIds = records.map((record) => record.id);
	const counts = new Map(
		db
			.select({ buildId: likes.buildId, value: count() })
			.from(likes)
			.where(inArray(likes.buildId, buildIds))
			.groupBy(likes.buildId)
			.all()
			.map((row) => [row.buildId, row.value])
	);
	const likedBuildIds = clientId
		? new Set(
				db
					.select({ buildId: likes.buildId })
					.from(likes)
					.where(and(inArray(likes.buildId, buildIds), eq(likes.clientId, clientId)))
					.all()
					.map((row) => row.buildId)
			)
		: new Set<string>();

	return records.map((record) => ({
		...record,
		likeCount: counts.get(record.id) ?? 0,
		liked: likedBuildIds.has(record.id)
	}));
}

export function getBuildLikeState(buildId: string, clientId?: string): { likeCount: number; liked: boolean } {
	const likeCount = db.select({ value: count() }).from(likes).where(eq(likes.buildId, buildId)).get()?.value ?? 0;
	const liked = clientId
		? Boolean(
				db
					.select({ buildId: likes.buildId })
					.from(likes)
					.where(and(eq(likes.buildId, buildId), eq(likes.clientId, clientId)))
					.get()
			)
		: false;
	return { likeCount, liked };
}

export function toggleBuildLike(buildId: string, clientId: string): { likeCount: number; liked: boolean } {
	return db.transaction((tx) => {
		const existing = tx
			.select({ buildId: likes.buildId })
			.from(likes)
			.where(and(eq(likes.buildId, buildId), eq(likes.clientId, clientId)))
			.get();
		if (existing) {
			tx.delete(likes).where(and(eq(likes.buildId, buildId), eq(likes.clientId, clientId))).run();
		} else {
			tx.insert(likes).values({ buildId, clientId }).run();
		}
		const likeCount = tx.select({ value: count() }).from(likes).where(eq(likes.buildId, buildId)).get()?.value ?? 0;
		return { likeCount, liked: !existing };
	});
}

/** Count placed decor quantity and room entries in a manifest. */
export function buildSummary(manifest: BuildManifest): { decorCount: number; roomCount: number } {
	let decorCount = 0;
	let roomCount = 0;
	for (const group of manifest.contentGroups ?? []) {
		const ct = group.contentType ?? group.groupType;
		if (ct === 3) {
			for (const entry of group.entries ?? []) {
				decorCount += typeof entry.total === 'number' ? entry.total : typeof entry.count === 'number' ? entry.count : 1;
			}
		} else if (ct === 2) {
			roomCount += group.entries?.length ?? 0;
		}
	}
	return { decorCount, roomCount };
}

/** Collect every distinct decor itemID used in a manifest's content groups. */
export function manifestItemIDs(manifest: BuildManifest): number[] {
	const seen = new Set<number>();
	for (const group of manifest.contentGroups ?? []) {
		for (const entry of group.entries ?? []) {
			if (typeof entry.itemID === 'number') seen.add(entry.itemID);
		}
	}
	return [...seen];
}

function manifestDecorIdentifiers(manifest: BuildManifest): { itemID: number | null; recordID: number | null }[] {
	const identifiers: { itemID: number | null; recordID: number | null }[] = [];
	for (const group of manifest.contentGroups ?? []) {
		const contentType = group.contentType ?? group.groupType;
		if (contentType !== 3) continue;
		for (const entry of group.entries ?? []) {
			identifiers.push({
				itemID: typeof entry.itemID === 'number' ? entry.itemID : null,
				recordID: typeof entry.recordID === 'number' ? entry.recordID : null
			});
		}
	}
	return identifiers;
}

/** Count distinct decor entries, preferring stable catalog identifiers. */
export function distinctDecorItemCount(manifest: BuildManifest): number {
	const seen = new Set<string>();
	let anonymousIndex = 0;
	for (const group of manifest.contentGroups ?? []) {
		const contentType = group.contentType ?? group.groupType;
		if (contentType !== 3) continue;
		for (const entry of group.entries ?? []) {
			if (typeof entry.itemID === 'number') seen.add(`item:${entry.itemID}`);
			else if (typeof entry.recordID === 'number') seen.add(`record:${entry.recordID}`);
			else if (typeof entry.name === 'string' && entry.name) seen.add(`name:${entry.name}`);
			else seen.add(`anonymous:${anonymousIndex++}`);
		}
	}
	return seen.size;
}

export interface TagCount {
	tag: string;
	count: number;
}

/**
 * Derive style/facet tags for a build: the union of catalog `tags` across the
 * build's decor items, deduped and ordered by frequency (ties broken
 * alphabetically). Capped at `maxTags` so an item-heavy build doesn't carry a
 * wall of noise — the top-N tags by frequency win.
 */
export function buildTags(manifest: BuildManifest, maxTags = 30): string[] {
	const itemIDs = new Set<number>();
	const recordIDs = new Set<number>();
	for (const group of manifest.contentGroups ?? []) {
		const contentType = group.contentType ?? group.groupType;
		if (contentType !== 3) continue;
		for (const entry of group.entries ?? []) {
			if (typeof entry.itemID === 'number') itemIDs.add(entry.itemID);
			else if (typeof entry.recordID === 'number') recordIDs.add(entry.recordID);
		}
	}

	const rows = [
		...(itemIDs.size
			? db.select().from(decorItems).where(inArray(decorItems.itemID, [...itemIDs])).all()
			: []),
		...(recordIDs.size
			? db.select().from(decorItems).where(inArray(decorItems.recordID, [...recordIDs])).all()
			: [])
	];

	const freq = new Map<string, number>();
	for (const row of rows) {
		for (const tag of row.tags ?? []) freq.set(tag, (freq.get(tag) ?? 0) + 1);
	}
	return [...freq.entries()]
		.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
		.slice(0, maxTags)
		.map(([tag]) => tag);
}

/**
 * Distinct tags with usage counts across all stored builds (for GET /api/tags).
 * A tag's count is the number of builds whose decor items carry it.
 */
export function listTags(): TagCount[] {
	const manifestRows = db.select({ manifest: builds.manifest }).from(builds).all();
	const counts = new Map<string, number>();
	for (const row of manifestRows) {
		for (const tag of buildTags(row.manifest as unknown as BuildManifest)) {
			counts.set(tag, (counts.get(tag) ?? 0) + 1);
		}
	}
	return [...counts.entries()]
		.map(([tag, count]) => ({ tag, count }))
		.sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

export interface EnrichedItem {
	// recordID (decor catalog ID) or itemID — whichever the payload carried
	key: number;
	itemID: number | null;
	recordID: number | null;
	name: string;
	icon: string | null;
	count: number;
	/** Blizzard's decor id, when this entry resolved to canonical data. */
	decorId?: number | null;
	/** True when the name/category came from Blizzard's Housing Decor API. */
	canonical?: boolean;
	category?: string | null;
}

/**
 * Enrich manifest entries with catalog metadata (icons, names).
 * Works with the live payload shape (recordID + name + total) and falls back
 * to itemID-based catalog lookup when the addon enriched the manifest.
 */
export function enrichItems(manifest: BuildManifest): EnrichedItem[] {
	interface Acc {
		name: string;
		icon: string | null;
		count: number;
		itemID: number | null;
		recordID: number | null;
	}
	const acc = new Map<string, Acc>();

	for (const group of manifest.contentGroups ?? []) {
		// Only decor groups (contentType/groupType 3) belong in the item grid.
		// House type (1), rooms (2), exterior fixtures (5) are structural and
		// shown separately (or omitted in v0).
		const isDecor = group.groupType === 3 || group.contentType === 3;
		if (!isDecor) continue;
		for (const entry of group.entries ?? []) {
			const itemID = typeof entry.itemID === 'number' ? entry.itemID : null;
			const recordID = typeof entry.recordID === 'number' ? entry.recordID : null;
			const id = itemID ?? recordID;
			if (id === null) continue;
			const key = itemID !== null ? `item:${itemID}` : `record:${recordID}`;
			// Count: live payload uses `total`; legacy uses `count`; default 1
			const n = typeof entry.total === 'number' ? entry.total : typeof entry.count === 'number' ? entry.count : 1;
			const cur = acc.get(key) ?? {
				name: typeof entry.name === 'string' ? entry.name : '',
				icon: null,
				count: 0,
				itemID,
				recordID
			};
			cur.count += n;
			if (!cur.name && typeof entry.name === 'string') cur.name = entry.name;
			acc.set(key, cur);
		}
	}

	// Catalog lookups for both compact itemID entries and live recordID entries.
	const ids = [...acc.values()].flatMap((a) => (a.itemID !== null ? [a.itemID] : []));
	const recordIDs = [...acc.values()].flatMap((a) => (a.itemID === null && a.recordID !== null ? [a.recordID] : []));
	const itemRows = ids.length ? db.select().from(decorItems).where(inArray(decorItems.itemID, ids)).all() : [];
	const recordRows = recordIDs.length ? db.select().from(decorItems).where(inArray(decorItems.recordID, recordIDs)).all() : [];
	const byItemID = new Map(itemRows.map((r) => [r.itemID, r]));
	const byRecordID = new Map(recordRows.flatMap((r) => (r.recordID === null ? [] : [[r.recordID, r] as const])));

	// Canonical decor from Blizzard's Housing Decor API wins over the legacy
	// catalog, which in turn wins over the name the submitter supplied. A missing
	// canonical row is normal and simply falls through — decor never disappears
	// from a build because a lookup came up empty.
	const canonical = lookupCanonical({
		itemIDs: [...acc.values()].flatMap((a) => (a.itemID !== null ? [a.itemID] : [])),
		recordIDs: [...acc.values()].flatMap((a) => (a.recordID !== null ? [a.recordID] : []))
	});

	return [...acc.values()].map((a) => {
		const cat = a.itemID !== null ? byItemID.get(a.itemID) : a.recordID !== null ? byRecordID.get(a.recordID) : undefined;
		const official =
			(a.itemID !== null ? canonical.byItemID.get(a.itemID) : undefined) ??
			(a.recordID !== null ? canonical.byRecordID.get(a.recordID) : undefined);
		const key = a.itemID ?? a.recordID!;
		return {
			key,
			itemID: official?.itemId ?? cat?.itemID ?? a.itemID,
			recordID: a.recordID,
			name: official?.name ?? cat?.name ?? a.name ?? (a.itemID !== null ? `Item ${a.itemID}` : `Decor ${key}`),
			// Blizzard's media reference is a URL; the legacy catalog stores a
			// FileDataID that the UI expands into a Wowhead icon path.
			icon: cat?.icon ?? null,
			count: a.count,
			decorId: official?.decorId ?? null,
			canonical: Boolean(official),
			category: official?.category ?? cat?.category ?? null
		};
	});
}
