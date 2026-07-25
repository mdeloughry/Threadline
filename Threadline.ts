// Threadline — an orientation aid for long coding sessions.
//
// Built for dyslexic users who lose their place: the agent keeps one short
// card current (goal / just did / next / needs you), rendered as a
// well-spaced custom feed entry. Tangents are parked with /threadline:park and
// revisited with /threadline:parked. Cards and parked items persist as session
// custom entries, so they survive resume and session branching. Fully local
// and deterministic — the mod never makes model requests of its own.

import type {ModApi} from '@commandcode/harness';

const CARD_TYPE = 'threadline/card';
const PARKED_TYPE = 'threadline/parked';
const HISTORY_TYPE = 'threadline/history';

const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const CYAN = '\x1b[36m';
const YELLOW = '\x1b[33m';
const RESET = '\x1b[0m';

interface CardData {
	goal?: string;
	justDone?: string;
	next?: string;
	needsUser?: string;
	at?: {
		goal?: string;
		justDone?: string;
		next?: string;
		needsUser?: string;
	};
}

interface ParkedItem {
	text: string;
	at: string;
}

function relativeTime(iso: string): string {
	const ms = Date.now() - new Date(iso).getTime();
	const s = Math.floor(ms / 1000);
	if (s < 60) return 'just now';
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m ago`;
	const h = Math.floor(m / 60);
	if (h < 24) return `${h}h ago`;
	return `${Math.floor(h / 24)}d ago`;
}

const CARD_FIELDS = [
	['goal', 'Goal'],
	['justDone', 'Just did'],
	['next', 'Next'],
	['needsUser', 'Needs you'],
] as const;

const INPUT_TO_FIELD = [
	['goal', 'goal'],
	['just_done', 'justDone'],
	['next', 'next'],
	['needs_user', 'needsUser'],
] as const;

function clean(value: unknown): string | undefined {
	if (typeof value !== 'string') return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function header(title: string): string {
	const rule = '─'.repeat(Math.max(4, 26 - title.length));
	return `  ${BOLD}${CYAN}── ${title} ${rule}${RESET}`;
}

// Short lines, one idea per line, bold labels, generous blank lines. Each
// field shows how long ago it was set (dim, right-padded). A field stale
// for over 10 minutes gets an asterisk so you can spot where you're stuck.
function renderCard(data: unknown): readonly string[] {
	const {note, at, ...card} = (data ?? {}) as CardData & {note?: string};
	const lines: string[] = ['', header('THREADLINE'), ''];
	const pickup = clean(note);
	if (pickup) lines.push(`    ${DIM}${pickup}${RESET}`, '');
	for (const [key, label] of CARD_FIELDS) {
		const value = clean(card[key]);
		if (!value) continue;
		const accent = key === 'needsUser' ? YELLOW : DIM;
		const ts = at?.[key];
		let age = '';
		let stale = '';
		if (ts) {
			const ago = relativeTime(ts);
			age = `  ${DIM}${ago}${RESET}`;
			const ms = Date.now() - new Date(ts).getTime();
			if (ms > 10 * 60 * 1000) stale = ' *';
		}
		lines.push(
			`    ${BOLD}${accent}${label}${stale}${age}${RESET}`,
			`    ${value}`,
			'',
		);
	}
	return lines;
}

function renderParked(data: unknown): readonly string[] {
	const {items} = (data ?? {}) as {items?: unknown};
	const list = Array.isArray(items) ? items : [];
	const lines: string[] = ['', header('PARKED'), ''];
	list.forEach((item, index) => {
		const text = clean((item as ParkedItem | undefined)?.text) ?? '';
		if (text) lines.push(`    ${BOLD}${DIM}${index + 1}.${RESET} ${text}`, '');
	});
	return lines;
}

function renderHistory(data: unknown): readonly string[] {
	const {entries} = (data ?? {}) as {entries?: CardData[]};
	const list = Array.isArray(entries) ? entries : [];
	const lines: string[] = ['', header('HISTORY'), ''];
	const count = Math.min(list.length, 8);
	for (let i = list.length - count; i < list.length; i++) {
		const card = list[i];
		const ts = card.at ? Object.values(card.at).find(v => v) : undefined;
		const age = ts
			? `  ${DIM}${relativeTime(ts as string)}${RESET}`
			: '';
		const snapshot: string[] = [];
		for (const [key, label] of CARD_FIELDS) {
			const v = clean(card[key]);
			if (v) snapshot.push(`${BOLD}${DIM}${label}${RESET} ${v}`);
		}
		lines.push(
			`    ${BOLD}${DIM}${i + 1}.${age}${RESET}`,
			...snapshot.map(s => `        ${s}`),
			'',
		);
	}
	return lines;
}

const SYSTEM_PROMPT = [
	'The user keeps their place with Threadline, a persistent orientation card for dyslexic users (goal / just did / next / needs you). Keep it current with the threadline_update tool.',
	'',
	'Call threadline_update when something material changes. Be proactive — update Next when you START working on a task, not only when you finish one. The user uses the card to see what is happening right now.',
	'',
	'Update the card when:',
	'1. The overall goal changes.',
	'2. You finish a step — set just_done to what you completed.',
	'3. You begin the next step — set next to what you are about to do.',
	'4. You need a decision from the user — set needs_user. Clear it to empty once answered.',
	'',
	'The user can also /threadline:pop a parked tangent — when they do, the Next field updates. Read the card back from the feed and trust whatever it says.',
	'',
	'Do NOT call it after routine tool calls or every small step. Send only the fields that changed: omit a field to keep its previous value, and pass an empty string to clear a field. Keep every field to one short line.',
].join('\n');

export default function (cmd: ModApi): void {
	let latestCard: CardData | undefined;
	let parked: ParkedItem[] = [];
	let hydrated = false;

	function entryData<T>(entry: unknown): T | undefined {
		if (entry && typeof entry === 'object' && 'data' in entry) {
			return (entry as {data?: T}).data;
		}
		return entry as T | undefined;
	}

	function hydrate(): void {
		if (hydrated) return;
		hydrated = true;
		const session = cmd.session;
		if (!session) return;
		const cards = session.getCustomEntries({customType: CARD_TYPE});
		const last =
			cards.length > 0 ? entryData<CardData>(cards[cards.length - 1]) : undefined;
		if (last) latestCard = last;
		parked = [];
		for (const entry of session.getCustomEntries({customType: PARKED_TYPE})) {
			const data = entryData<ParkedItem & {items?: ParkedItem[]}>(entry);
			if (!data) continue;
			if (Array.isArray(data.items)) {
				// Snapshot entry (current format) — replaces the list.
				parked = data.items.filter(
					item => item && typeof item.text === 'string' && item.text.length > 0,
				);
			} else if (typeof data.text === 'string' && data.text.length > 0) {
				// Legacy single-item entry — accumulate.
				parked = [
					...parked,
					{text: data.text, at: typeof data.at === 'string' ? data.at : ''},
				];
			}
		}
	}

	// A session switch or branch re-binds cmd.session — re-read from the new branch,
	// and put the latest card back on screen so you know where you were.
	cmd.on('session_start', () => {
		hydrated = false;
		latestCard = undefined;
		parked = [];
		hydrate();
		if (latestCard) {
			cmd.showEntry(CARD_TYPE, {
				...latestCard,
				note: 'Picked up where you left off',
			});
		}
	});

	cmd.addRenderer(CARD_TYPE, renderCard);
	cmd.addRenderer(PARKED_TYPE, renderParked);
	cmd.addRenderer(HISTORY_TYPE, renderHistory);

	cmd.hooks({
		appendSystemPrompt: () => SYSTEM_PROMPT,
	});

	cmd.addTool({
		schema: {
			name: 'threadline_update',
			description:
				"Update the user's Threadline orientation card. Call only when the goal, progress, next action, or required user input materially changes — never after routine tool calls. Send only the fields that changed: omit a field to keep its previous value; pass an empty string to clear a field that no longer applies.",
			input_schema: {
				type: 'object',
				properties: {
					goal: {
						type: 'string',
						description: 'The current overall goal, one short sentence.',
					},
					just_done: {
						type: 'string',
						description:
							'The step just completed, past tense, one short sentence.',
					},
					next: {
						type: 'string',
						description: 'The single next action, one short sentence.',
					},
					needs_user: {
						type: 'string',
						description:
							'What the user must answer or decide before work can continue. Clear with an empty string once answered.',
					},
				},
				required: [],
			},
		},
		readOnly: true,
		run: async ({input}) => {
			hydrate();
			const merged: CardData = {
				...latestCard,
				at: {...latestCard?.at},
			};
			const now = new Date().toISOString();
			let touched = false;
			for (const [inputKey, field] of INPUT_TO_FIELD) {
				const raw = input[inputKey];
				if (typeof raw !== 'string') continue;
				touched = true;
				const value = clean(raw);
				if (value) {
					merged[field] = value;
					merged.at![field] = now;
				} else {
					delete merged[field];
					if (merged.at) delete merged.at[field];
				}
			}
			if (!touched) {
				return {
					ok: false,
					error:
						'Provide at least one field to update: goal, just_done, next, or needs_user.',
				};
			}
			if (!CARD_FIELDS.some(([key]) => clean(merged[key]))) {
				return {
					ok: false,
					error: 'The card would be empty — keep at least one field set.',
				};
			}
			latestCard = merged;
			cmd.session?.appendCustomEntry({customType: CARD_TYPE, data: latestCard});
			cmd.showEntry(CARD_TYPE, latestCard);
			return {
				ok: true,
				content: [{type: 'text', text: 'Threadline card updated.'}],
			};
		},
	});

	cmd.addCommand({
		name: 'threadline:where',
		description: 'Show the latest Threadline card',
		handler: () => {
			hydrate();
			if (!latestCard) {
				return {
					message:
						'No Threadline card yet. The agent creates one with threadline_update as work begins.',
				};
			}
			cmd.showEntry(CARD_TYPE, latestCard);
			return undefined;
		},
	});

	cmd.addCommand({
		name: 'threadline:park',
		description: 'Park a tangent to come back to later',
		argumentHint: '<text>',
		handler: ({args}) => {
			hydrate();
			const text = args.trim();
			if (!text) {
				return {message: 'Usage: /threadline:park <tangent to park>'};
			}
			const item: ParkedItem = {text, at: new Date().toISOString()};
			parked = [...parked, item];
			// Entries are append-only, so each change persists the full list as a snapshot.
			cmd.session?.appendCustomEntry({
				customType: PARKED_TYPE,
				data: {items: parked},
			});
			return {message: `Parked (${parked.length} set aside): ${text}`};
		},
	});

	cmd.addCommand({
		name: 'threadline:parked',
		description: 'List parked tangents',
		handler: () => {
			hydrate();
			if (parked.length === 0) {
				return {
					message:
						'Nothing parked. Use /threadline:park <text> to set a tangent aside.',
				};
			}
			cmd.showEntry(PARKED_TYPE, {items: parked});
			return undefined;
		},
	});

	cmd.addCommand({
		name: 'threadline:unpark',
		description: 'Remove a parked tangent by number, or all of them',
		argumentHint: '<n|all>',
		handler: ({args}) => {
			hydrate();
			if (parked.length === 0) {
				return {
					message:
						'Nothing parked. Use /threadline:park <text> to set a tangent aside.',
				};
			}
			const arg = args.trim().toLowerCase();
			if (!arg) {
				return {
					message: `Usage: /threadline:unpark <number> or /threadline:unpark all — ${parked.length} parked (see /threadline:parked).`,
				};
			}
			if (arg === 'all') {
				const count = parked.length;
				parked = [];
				cmd.session?.appendCustomEntry({
					customType: PARKED_TYPE,
					data: {items: parked},
				});
				return {
					message: `Cleared ${count} parked tangent${count === 1 ? '' : 's'}.`,
				};
			}
			const n = Number.parseInt(arg, 10);
			if (!Number.isInteger(n) || String(n) !== arg || n < 1 || n > parked.length) {
				return {
					message: `No parked tangent #${arg}. You have ${parked.length} parked (see /threadline:parked).`,
				};
			}
			const removed = parked[n - 1];
			parked = parked.filter((_, index) => index !== n - 1);
			cmd.session?.appendCustomEntry({
				customType: PARKED_TYPE,
				data: {items: parked},
			});
			return {message: `Unparked (${parked.length} left): ${removed.text}`};
		},
	});

	cmd.addCommand({
		name: 'threadline:pop',
		description:
			'Pop the latest parked tangent (or pick one by number) onto your Next',
		argumentHint: '[n]',
		handler: ({args}) => {
			hydrate();
			if (parked.length === 0) {
				return {
					message:
						'Nothing parked. Use /threadline:park <text> to set a tangent aside.',
				};
			}
			const arg = args.trim();
			let index: number;
			if (!arg) {
				index = parked.length - 1;
			} else {
				const n = Number.parseInt(arg, 10);
				if (
					!Number.isInteger(n) ||
					String(n) !== arg ||
					n < 1 ||
					n > parked.length
				) {
					return {
						message: `No parked tangent #${arg}. You have ${parked.length} parked (see /threadline:parked).`,
					};
				}
				index = n - 1;
			}
			const popped = parked[index];
			const poppedText = popped.text;
			const oldNext = clean(latestCard?.next);
			parked = parked.filter((_, idx) => idx !== index);

			// Re-park: the current Next (if any) gets pushed onto the parked list
			// so you never lose where you were.
			if (oldNext && oldNext !== poppedText) {
				parked = [
					...parked,
					{text: oldNext, at: new Date().toISOString()},
				];
			}
			cmd.session?.appendCustomEntry({
				customType: PARKED_TYPE,
				data: {items: parked},
			});

			const now = new Date().toISOString();
			latestCard = {
				...latestCard,
				next: poppedText,
				at: {...latestCard?.at, next: now},
			};
			cmd.session?.appendCustomEntry({
				customType: CARD_TYPE,
				data: latestCard,
			});
			cmd.showEntry(CARD_TYPE, latestCard);

			const reparked = oldNext && oldNext !== poppedText;
			const reparkNote = reparked
				? ` Old Next (${oldNext}) re-parked.`
				: '';
			return {
				message: `Popped: ${poppedText}${reparkNote}${parked.length ? `. ${parked.length} parked.` : ' — nothing left parked.'}`,
			};
		},
	});

	cmd.addCommand({
		name: 'threadline:history',
		description: 'Show the last few Threadline cards as a timeline',
		handler: () => {
			hydrate();
			const session = cmd.session;
			if (!session) {
				return {message: 'No session store available.'};
			}
			const cards = session.getCustomEntries({customType: CARD_TYPE});
			const entries = cards
				.map(e => entryData<CardData>(e))
				.filter((c): c is CardData => !!c);
			if (entries.length <= 1) {
				return {
					message:
						'Only one Threadline card so far — no history yet. Keep working and the timeline builds up.',
				};
			}
			cmd.showEntry(HISTORY_TYPE, {entries});
			return undefined;
		},
	});

	cmd.addCommand({
		name: 'threadline:reset',
		description:
			'Clear the current Threadline card and all parked tangents',
		handler: () => {
			hydrate();
			latestCard = undefined;
			parked = [];
			cmd.session?.appendCustomEntry({
				customType: PARKED_TYPE,
				data: {items: parked},
			});
			return {
				message:
					'Threadline card and parked tangents cleared. The agent will create a fresh card as work begins.',
			};
		},
	});
}
