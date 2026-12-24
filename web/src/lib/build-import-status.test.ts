import { describe, expect, it } from 'vitest';
import { buildImportStatus, codeVerification, codeVerificationState, savedRequirements } from './build-import-status';

const noBlockers = { missingBudgets: false, missingRooms: false, missingDecor: false, factionMismatch: false, rawFlags: 0 };

// Every value `builds.code_status` can hold, plus values it should never hold.
const CODE_STATUSES: [unknown, 'verified' | 'unverified' | 'unavailable'][] = [
	['active', 'verified'],
	['expired', 'unavailable'],
	['unverified', 'unverified'],
	['', 'unverified'],
	['ACTIVE', 'unverified'],
	['verified', 'unverified'],
	['importable', 'unverified'],
	[null, 'unverified'],
	[undefined, 'unverified'],
	[1, 'unverified'],
	[true, 'unverified']
];

const REQUIREMENT_STATES: [string, unknown][] = [
	['null', null],
	['undefined', undefined],
	['empty object (addon default)', {}],
	['empty array (Lua empty table)', []],
	['string', 'importable'],
	['no blockers', noBlockers],
	['missing decor only', { ...noBlockers, missingDecor: true, rawFlags: 8 }],
	['missing rooms', { ...noBlockers, missingRooms: true, rawFlags: 2 }],
	['missing budgets', { ...noBlockers, missingBudgets: true, rawFlags: 1 }],
	['faction mismatch', { ...noBlockers, factionMismatch: true, rawFlags: 32 }],
	['everything', { missingBudgets: true, missingRooms: true, missingDecor: true, factionMismatch: true, rawFlags: 43 }],
	['rawFlags only', { rawFlags: 3 }],
	['unnamed flag', { ...noBlockers, rawFlags: 4 }]
];

describe('codeVerificationState', () => {
	it.each(CODE_STATUSES)('maps code_status %j to %s', (codeStatus, expected) => {
		expect(codeVerificationState(codeStatus)).toBe(expected);
	});
});

describe('codeVerification', () => {
	it('gives each state its own label, badge and tone', () => {
		expect(codeVerification('active')).toMatchObject({ badge: 'Verified', label: 'Code verified', tone: 'positive' });
		expect(codeVerification('unverified')).toMatchObject({
			badge: 'Community submission',
			label: 'Code not verified',
			tone: 'caution'
		});
		expect(codeVerification('expired')).toMatchObject({
			badge: 'Code unavailable',
			label: 'Code unavailable',
			tone: 'negative'
		});
	});

	it('never states that an unconfirmed code works', () => {
		for (const codeStatus of ['unverified', 'expired', null, 'anything-else']) {
			const display = codeVerification(codeStatus);
			expect(display.tone).not.toBe('positive');
			expect(['Verified', 'Code verified']).not.toContain(display.badge);
			expect(['Verified', 'Code verified']).not.toContain(display.label);
			expect(`${display.badge} ${display.label}`).not.toMatch(/importable/i);
		}
	});
});

describe('savedRequirements', () => {
	it.each(REQUIREMENT_STATES.slice(0, 5))('treats %s as not saved', (_name, value) => {
		expect(savedRequirements(value)).toEqual({
			saved: false,
			label: 'No requirements saved',
			description: 'No import requirements were saved with this build.',
			notes: []
		});
	});

	it('reports saved flags with no blockers in neutral terms', () => {
		const display = savedRequirements(noBlockers);
		expect(display.saved).toBe(true);
		expect(display.label).toBe('Requirements saved');
		expect(display.notes).toEqual([{ key: 'none', label: 'No blockers saved', tone: 'neutral' }]);
	});

	it('keeps missing decor a caution that is not a blocker', () => {
		expect(savedRequirements({ ...noBlockers, missingDecor: true }).notes).toEqual([
			{ key: 'missingDecor', label: 'Missing decor (not a blocker)', tone: 'caution' },
			{ key: 'none', label: 'No blockers saved', tone: 'neutral' }
		]);
	});

	it.each([
		['missingRooms', 'Rooms not unlocked'],
		['missingBudgets', 'Not enough placement budget'],
		['factionMismatch', 'Opposite faction house required']
	])('lists %s as a blocker and drops the no-blockers note', (key, label) => {
		const notes = savedRequirements({ ...noBlockers, [key]: true }).notes;
		expect(notes).toEqual([{ key, label, tone: 'negative' }]);
	});

	it('lists every saved flag when all are set', () => {
		const notes = savedRequirements({ ...noBlockers, missingBudgets: true, missingRooms: true, missingDecor: true, factionMismatch: true }).notes;
		expect(notes.map((note) => note.key)).toEqual(['factionMismatch', 'missingRooms', 'missingBudgets', 'missingDecor']);
	});

	it('counts flags as saved when only rawFlags survived', () => {
		expect(savedRequirements({ rawFlags: 0 }).saved).toBe(true);
		expect(savedRequirements({ rawFlags: 0 }).notes).toEqual([{ key: 'none', label: 'No blockers saved', tone: 'neutral' }]);
	});

	it.each([
		[1, ['missingBudgets']],
		[2, ['missingRooms']],
		[3, ['missingRooms', 'missingBudgets']],
		[8, ['missingDecor', 'none']],
		[32, ['factionMismatch']],
		[43, ['factionMismatch', 'missingRooms', 'missingBudgets', 'missingDecor']]
	])('reads blockers from rawFlags %i when the booleans are absent', (rawFlags, keys) => {
		expect(savedRequirements({ rawFlags }).notes.map((note) => note.key)).toEqual(keys);
	});

	it('keeps a blocker that only rawFlags records', () => {
		expect(savedRequirements({ ...noBlockers, rawFlags: 2 }).notes).toEqual([
			{ key: 'missingRooms', label: 'Rooms not unlocked', tone: 'negative' }
		]);
	});

	it.each([4, 16, 64, 4 + 8, -1, 1.5])('does not say "No blockers saved" for unnamed rawFlags %j', (rawFlags) => {
		const notes = savedRequirements({ ...noBlockers, rawFlags }).notes;
		expect(notes).toContainEqual({ key: 'other', label: 'Other requirement flags saved', tone: 'caution' });
		expect(notes.map((note) => note.key)).not.toContain('none');
	});

	it('names the known flags alongside unnamed ones', () => {
		expect(savedRequirements({ rawFlags: 2 + 4 }).notes.map((note) => note.key)).toEqual(['missingRooms', 'other']);
	});
});

describe('buildImportStatus matrix', () => {
	const cases = CODE_STATUSES.flatMap(([codeStatus, state]) =>
		REQUIREMENT_STATES.map(([name, blockingRequirements]) => ({ codeStatus, state, name, blockingRequirements }))
	);

	it.each(cases)('code_status $codeStatus × requirements $name', ({ codeStatus, state, blockingRequirements }) => {
		const status = buildImportStatus({ codeStatus, blockingRequirements });

		// The two facts are independent: neither changes the other.
		expect(status.code).toEqual(codeVerification(codeStatus));
		expect(status.requirements).toEqual(savedRequirements(blockingRequirements));
		expect(status.code.state).toBe(state);

		// Requirements never carry a positive tone or a promise that the code works.
		const requirementTones: string[] = status.requirements.notes.map((note) => note.tone);
		expect(requirementTones).not.toContain('positive');
		const requirementCopy = [status.requirements.label, status.requirements.description, ...status.requirements.notes.map((note) => note.label)].join(' ');
		expect(requirementCopy).not.toMatch(/importable|verified|ready to import|will import/i);

		// The only positive tone anywhere comes from a verified code.
		const tones = [status.code.tone, ...requirementTones];
		expect(tones.includes('positive')).toBe(codeStatus === 'active');
	});
});
