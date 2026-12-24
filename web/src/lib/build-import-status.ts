// What a native build listing may say about importing its blueprint code.
//
// Two facts, kept apart on purpose:
//
//  1. Code verification — `builds.code_status`. Whether KwikShack confirmed the
//     share code imports in-game. Only `active` is a confirmation.
//  2. Saved requirements — `manifest.blockingRequirements`. Flags stored with
//     the submission. They describe what was recorded when the build was
//     shared; they say nothing about whether the code works today.
//
// The requirement flags used to render a green "Importable" chip next to codes
// nobody had verified. Every surface now derives its wording and tone here, and
// the only route to a positive tone is a verified code.

export type CodeVerificationState = 'verified' | 'unverified' | 'unavailable';
export type StatusTone = 'positive' | 'caution' | 'negative' | 'neutral';

export interface CodeVerificationDisplay {
	state: CodeVerificationState;
	tone: Exclude<StatusTone, 'neutral'>;
	/** Listing badge shown on cards and in the page header. */
	badge: string;
	/** Short statement shown next to the code itself. */
	label: string;
	description: string;
}

export type RequirementKey = 'factionMismatch' | 'missingRooms' | 'missingBudgets' | 'missingDecor' | 'other' | 'none';

export interface RequirementNote {
	key: RequirementKey;
	label: string;
	tone: Exclude<StatusTone, 'positive'>;
}

export interface SavedRequirementsDisplay {
	saved: boolean;
	label: string;
	description: string;
	notes: RequirementNote[];
}

export interface BuildImportStatus {
	code: CodeVerificationDisplay;
	requirements: SavedRequirementsDisplay;
}

const CODE_DISPLAYS: Record<CodeVerificationState, CodeVerificationDisplay> = {
	verified: {
		state: 'verified',
		tone: 'positive',
		badge: 'Verified',
		label: 'Code verified',
		description: 'This blueprint code was confirmed importable in-game.'
	},
	unverified: {
		state: 'unverified',
		tone: 'caution',
		badge: 'Community submission',
		label: 'Code not verified',
		description:
			'Build details were submitted by the community. KwikShack has not confirmed that the blueprint code is still importable.'
	},
	unavailable: {
		state: 'unavailable',
		tone: 'negative',
		badge: 'Code unavailable',
		label: 'Code unavailable',
		description: 'The build is still browsable, but its blueprint code is no longer available to import.'
	}
};

/**
 * Map a stored `code_status` to a verification state. Anything that is not an
 * explicit confirmation — including null and values this code does not know —
 * is treated as unverified.
 */
export function codeVerificationState(codeStatus: unknown): CodeVerificationState {
	if (codeStatus === 'active') return 'verified';
	if (codeStatus === 'expired') return 'unavailable';
	return 'unverified';
}

export function codeVerification(codeStatus: unknown): CodeVerificationDisplay {
	return CODE_DISPLAYS[codeVerificationState(codeStatus)];
}

const REQUIREMENT_FLAGS = ['factionMismatch', 'missingRooms', 'missingBudgets', 'missingDecor'] as const;

const REQUIREMENT_NOTES: Record<(typeof REQUIREMENT_FLAGS)[number], RequirementNote> = {
	factionMismatch: { key: 'factionMismatch', label: 'Opposite faction house required', tone: 'negative' },
	missingRooms: { key: 'missingRooms', label: 'Rooms not unlocked', tone: 'negative' },
	missingBudgets: { key: 'missingBudgets', label: 'Not enough placement budget', tone: 'negative' },
	missingDecor: { key: 'missingDecor', label: 'Missing decor (not a blocker)', tone: 'caution' }
};

// Bit values the addon decodes `rawFlags` with (addon/BlueprintManifest.lua).
const REQUIREMENT_BITS: Record<(typeof REQUIREMENT_FLAGS)[number], number> = {
	missingBudgets: 1,
	missingRooms: 2,
	missingDecor: 8,
	factionMismatch: 32
};

// A saved flag this code cannot name. It may or may not be a blocker, so it is
// shown as a caution and it withholds the "No blockers saved" note.
const OTHER_FLAGS_NOTE: RequirementNote = { key: 'other', label: 'Other requirement flags saved', tone: 'caution' };

const NO_BLOCKERS_NOTE: RequirementNote = { key: 'none', label: 'No blockers saved', tone: 'neutral' };

const REQUIREMENTS_SAVED_DESCRIPTION =
	'Saved with this build when it was submitted. They are not a check that the code imports.';
const REQUIREMENTS_NOT_SAVED_DESCRIPTION = 'No import requirements were saved with this build.';

/**
 * Requirements count as saved only when the stored value actually carries
 * flags. The addon writes an empty table when the game reported none, and that
 * must not read as "nothing blocks this".
 */
export function savedRequirements(blockingRequirements: unknown): SavedRequirementsDisplay {
	const flags =
		typeof blockingRequirements === 'object' && blockingRequirements !== null && !Array.isArray(blockingRequirements)
			? (blockingRequirements as Record<string, unknown>)
			: null;
	const saved =
		flags !== null && (typeof flags.rawFlags === 'number' || REQUIREMENT_FLAGS.some((key) => typeof flags[key] === 'boolean'));
	if (!flags || !saved) {
		return { saved: false, label: 'No requirements saved', description: REQUIREMENTS_NOT_SAVED_DESCRIPTION, notes: [] };
	}

	// `rawFlags` is the bitmask the booleans were decoded from. A record can
	// carry it without the booleans, or with bits no boolean covers, so it is
	// read too: a flag counts as set when either form says so.
	const rawFlags = typeof flags.rawFlags === 'number' ? flags.rawFlags : null;
	const rawFlagsReadable = rawFlags !== null && Number.isSafeInteger(rawFlags) && rawFlags >= 0;
	const rawBit = (bit: number) => rawFlagsReadable && Math.floor(rawFlags / bit) % 2 === 1;
	const unnamedBits = rawFlagsReadable
		? REQUIREMENT_FLAGS.reduce((rest, key) => (rawBit(REQUIREMENT_BITS[key]) ? rest - REQUIREMENT_BITS[key] : rest), rawFlags)
		: 0;

	const notes = REQUIREMENT_FLAGS.filter((key) => flags[key] === true || rawBit(REQUIREMENT_BITS[key])).map(
		(key) => REQUIREMENT_NOTES[key]
	);
	const otherFlags = rawFlags !== null && (!rawFlagsReadable || unnamedBits !== 0);
	if (otherFlags) notes.push(OTHER_FLAGS_NOTE);
	// Missing decor never blocked an import, so it does not count as a blocker.
	if (!otherFlags && !notes.some((note) => note.tone === 'negative')) notes.push(NO_BLOCKERS_NOTE);
	return { saved: true, label: 'Requirements saved', description: REQUIREMENTS_SAVED_DESCRIPTION, notes };
}

export function buildImportStatus(input: { codeStatus: unknown; blockingRequirements: unknown }): BuildImportStatus {
	return {
		code: codeVerification(input.codeStatus),
		requirements: savedRequirements(input.blockingRequirements)
	};
}
