import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { render } from 'svelte/server';
import type { BuildManifest } from '$lib/types/manifest';
import Page from './+page.svelte';

/**
 * The public build page used to print a green "Importable" chip from the saved
 * requirement flags, right under a share code nobody had verified. These render
 * the real page and assert on what a visitor is actually told.
 */
const noBlockers = { missingBudgets: false, missingRooms: false, missingDecor: false, factionMismatch: false, rawFlags: 0 };

function pageHtml(codeStatus: string, blockingRequirements: BuildManifest['blockingRequirements']): string {
	const manifest: BuildManifest = {
		shareCode: 'SHARE-CODE-1',
		blueprintType: 'House',
		contentGroups: [{ contentType: 3, entries: [{ itemID: 101, total: 2, name: 'Chair' }] }],
		budgetInfo: null,
		blockingRequirements
	};
	const data = {
		build: {
			id: 'build-1',
			shareCode: manifest.shareCode,
			codeStatus,
			blueprintType: 'House',
			blueprintScope: null,
			faction: null,
			title: 'Test Cottage',
			description: '',
			authorName: 'Builder',
			manifest,
			placementData: null,
			lastVerifiedAt: new Date(0),
			createdAt: new Date(0),
			likeCount: 0,
			liked: false
		},
		items: [{ key: 'item-101', name: 'Chair', icon: null, count: 2 }],
		screenshots: [],
		tagsAvailable: false
	};
	const { body } = render(Page, { props: { data: data as any } });
	// Drop Svelte's scoped-style hashes so assertions read like the markup.
	return body.replace(/\s?svelte-[a-z0-9]+/g, '').replace(/ class=""/g, '');
}

function tagWith(html: string, marker: string): string {
	const match = html.match(new RegExp(`<[^>]*${marker}[^>]*>`));
	if (!match) throw new Error(`no element matching ${marker}`);
	return match[0];
}

/** Visible text of every requirement chip, with the tone class it was given. */
function chips(html: string): { tone: string; text: string }[] {
	const list = html.match(/<ul class="reqs[^"]*">([\s\S]*?)<\/ul>/);
	if (!list) return [];
	return [...list[1].matchAll(/<li class="([^"]*)">([^<]*)<\/li>/g)].map((m) => ({ tone: m[1].split(' ')[0], text: m[2] }));
}

describe('build page: unverified code with saved requirements', () => {
	const html = pageHtml('unverified', noBlockers);

	it('still shows the code', () => {
		expect(html).toContain('<code>SHARE-CODE-1</code>');
	});

	it('does not render an "Importable" label anywhere', () => {
		expect(html).not.toMatch(/>\s*Importable\s*</);
		expect(html).not.toMatch(/class="[^"]*\bgood\b/);
	});

	it('says next to the code that it is not verified', () => {
		expect(tagWith(html, 'class="code-status')).toBe('<p class="code-status caution" data-code-state="unverified">');
		expect(tagWith(html, 'class="status')).toBe('<span class="status" data-code-state="unverified">');
		expect(html).toContain('<strong>Code not verified.</strong>');
		expect(html).toContain('KwikShack has not confirmed that the blueprint code is still importable.');
	});

	it('shows the saved requirements as a neutral, separate fact', () => {
		expect(html).toContain('data-requirements="saved"');
		expect(html).toContain('They are not a check that the code imports.');
		expect(chips(html)).toEqual([{ tone: 'neutral', text: 'No blockers saved' }]);
	});
});

describe('build page: positive styling follows code verification only', () => {
	const requirementStates: [string, BuildManifest['blockingRequirements']][] = [
		['none saved', null],
		['no blockers', noBlockers],
		['missing decor', { ...noBlockers, missingDecor: true, rawFlags: 8 }],
		['missing rooms', { ...noBlockers, missingRooms: true, rawFlags: 2 }]
	];

	it.each(requirementStates)('unverified and expired codes get no positive tone (%s)', (_name, requirements) => {
		for (const codeStatus of ['unverified', 'expired', 'something-new']) {
			const html = pageHtml(codeStatus, requirements);
			expect(html).not.toMatch(/class="code-status[^"]*\bpositive\b/);
			expect(html).not.toMatch(/class="status[^"]*\bverified\b/);
			expect(chips(html).map((chip) => chip.tone)).not.toContain('positive');
			expect(html).not.toMatch(/>\s*Importable\s*</);
		}
	});

	it.each(requirementStates)('a verified code is the one positive label (%s)', (_name, requirements) => {
		const html = pageHtml('active', requirements);
		expect(html).toMatch(/class="code-status[^"]*\bpositive\b[^"]*"[^>]*data-code-state="verified"/);
		expect(html).toContain('<strong>Code verified.</strong>');
		// Requirements stay neutral even then: they are a different fact.
		expect(chips(html).map((chip) => chip.tone)).not.toContain('positive');
	});

	it('marks an expired code unavailable beside the code', () => {
		const html = pageHtml('expired', noBlockers);
		expect(html).toContain('<strong>Code unavailable.</strong>');
		expect(html).toMatch(/class="code-status[^"]*\bnegative\b/);
	});

	it('says so when no requirements were saved', () => {
		const html = pageHtml('unverified', null);
		expect(html).toContain('data-requirements="not-saved"');
		expect(html).toContain('No import requirements were saved with this build.');
		expect(chips(html)).toEqual([]);
	});

	it('keeps saved blockers visible for an unverified code', () => {
		const html = pageHtml('unverified', { ...noBlockers, missingRooms: true, missingDecor: true, rawFlags: 10 });
		expect(chips(html)).toEqual([
			{ tone: 'negative', text: 'Rooms not unlocked' },
			{ tone: 'caution', text: 'Missing decor (not a blocker)' }
		]);
	});

	it('does not say "No blockers saved" when the saved bitmask records one', () => {
		const rawOnly = pageHtml('unverified', { rawFlags: 3 } as BuildManifest['blockingRequirements']);
		expect(chips(rawOnly)).toEqual([
			{ tone: 'negative', text: 'Rooms not unlocked' },
			{ tone: 'negative', text: 'Not enough placement budget' }
		]);
		const unnamed = pageHtml('unverified', { ...noBlockers, rawFlags: 4 });
		expect(chips(unnamed)).toEqual([{ tone: 'caution', text: 'Other requirement flags saved' }]);
	});
});

describe('other surfaces', () => {
	const src = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

	function svelteFiles(dir: string): string[] {
		return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
			const path = join(dir, entry.name);
			if (entry.isDirectory()) return svelteFiles(path);
			return entry.name.endsWith('.svelte') ? [path] : [];
		});
	}

	it('no component or route hardcodes an "Importable" label', () => {
		const offenders = svelteFiles(src).filter((path) => />\s*Importable\s*</.test(readFileSync(path, 'utf8')));
		expect(offenders).toEqual([]);
	});
});
