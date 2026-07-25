// Mock-ModApi test for Threadline.ts — exercises every registered surface
// deterministically: tool, commands, renderers, hook, persistence + hydration.
import assert from 'node:assert/strict';
import mod from '../Threadline.ts';

const strip = s => s.replace(/\x1b\[[0-9;]*m/g, '');

function makeSession(seed = []) {
	const entries = [...seed];
	return {
		appendCustomEntry: e => entries.push(e),
		getCustomEntries: ({customType}) =>
			entries.filter(e => e.customType === customType),
		entries,
	};
}

function makeCmd(seedEntries = []) {
	const captured = {
		tools: new Map(),
		commands: new Map(),
		renderers: new Map(),
		hooks: [],
		events: new Map(),
		shown: [],
		session: makeSession(seedEntries),
	};
	const cmd = {
		session: captured.session,
		addTool: t => captured.tools.set(t.schema.name, t),
		addCommand: c => captured.commands.set(c.name, c),
		addRenderer: (type, fn) => captured.renderers.set(type, fn),
		hooks: h => captured.hooks.push(h),
		on: (ev, fn) => captured.events.set(ev, fn),
		showEntry: (type, data) => captured.shown.push({type, data}),
	};
	return {cmd, captured};
}

let passed = 0;
function check(name, fn) {
	fn();
	passed += 1;
	console.log(`ok ${passed} - ${name}`);
}

// --- registration surface ------------------------------------------------
const {cmd, captured} = makeCmd();
mod(cmd);

check('registers tool, 7 commands, 3 renderers, hook, session listener', () => {
	assert.ok(captured.tools.has('threadline_update'));
	for (const name of [
		'threadline:where',
		'threadline:park',
		'threadline:parked',
		'threadline:unpark',
		'threadline:pop',
		'threadline:history',
		'threadline:reset',
	])
		assert.ok(captured.commands.has(name), `missing /${name}`);
	assert.ok(captured.renderers.has('threadline/card'));
	assert.ok(captured.renderers.has('threadline/parked'));
	assert.ok(captured.renderers.has('threadline/history'));
	assert.equal(typeof captured.hooks[0].appendSystemPrompt, 'function');
	assert.ok(captured.events.has('session_start'));
});

check('appendSystemPrompt is byte-stable and has start-task + pop guidance', () => {
	const fn = captured.hooks[0].appendSystemPrompt;
	const a = fn({state: {}});
	const b = fn({state: {}});
	assert.equal(a, b);
	assert.match(a, /START working on a task/);
	assert.match(a, /threadline:pop/);
	assert.match(a, /Do NOT call it after routine/);
});

// --- tool behaviour -------------------------------------------------------
const tool = captured.tools.get('threadline_update');
const renderCard = captured.renderers.get('threadline/card');

check('tool readOnly, all four fields in schema', () => {
	assert.equal(tool.readOnly, true);
	for (const f of ['goal', 'just_done', 'next', 'needs_user'])
		assert.ok(tool.schema.input_schema.properties[f], `missing ${f}`);
});

await check('full update stamps timestamps on every touched field', async () => {
	const res = await tool.run({
		input: {
			goal: 'Ship the login fix',
			just_done: 'Reproduced the redirect loop',
			next: 'Add a regression test',
		},
	});
	assert.equal(res.ok, true);
	const shown = captured.shown.at(-1);
	const ts = shown.data.at;
	assert.ok(ts.goal);
	assert.ok(ts.justDone);
	assert.ok(ts.next);
	assert.equal(ts.needsUser, undefined);
	const text = strip(renderCard(shown.data).join('\n'));
	assert.match(text, /Goal/);
	assert.match(text, /Ship the login fix/);
	assert.match(text, /\d+m ago|\d+s ago|just now/, 'must show relative time');
	assert.ok(!text.includes('Needs you'), 'empty field must not render');
});

await check('partial update only stamps changed fields and merges timestamps', async () => {
	const prevTs = captured.shown.at(-1).data.at.goal;
	const res = await tool.run({input: {needs_user: 'Confirm the redirect URL'}});
	assert.equal(res.ok, true);
	const shown = captured.shown.at(-1);
	assert.equal(shown.data.goal, 'Ship the login fix');
	assert.equal(shown.data.at.goal, prevTs, 'unchanged field keeps old timestamp');
	assert.ok(shown.data.at.needsUser, 'changed field gets new timestamp');
	assert.notEqual(
		shown.data.at.needsUser,
		prevTs,
		'new timestamp differs from old',
	);
	const text = strip(renderCard(shown.data).join('\n'));
	assert.match(text, /Needs you/);
});

await check('empty string clears field and its timestamp; empty update errors', async () => {
	const cleared = await tool.run({input: {needs_user: ''}});
	assert.equal(cleared.ok, true);
	const shown = captured.shown.at(-1);
	assert.equal(shown.data.needsUser, undefined);
	assert.equal(shown.data.at.needsUser, undefined);
	const text = strip(renderCard(shown.data).join('\n'));
	assert.ok(!text.includes('Needs you'));
	const empty = await tool.run({input: {}});
	assert.equal(empty.ok, false);
	const wipe = await tool.run({input: {goal: '', just_done: '', next: ''}});
	assert.equal(wipe.ok, false, 'wiping every field must be rejected');
});

check('stale fields show an asterisk after 10 minutes', () => {
	const old = new Date(Date.now() - 20 * 60 * 1000).toISOString();
	const staleCard = {
		goal: 'Stale goal',
		at: {goal: old},
	};
	const text = strip(renderCard(staleCard).join('\n'));
	assert.match(text, /\*/, 'stale field must show asterisk');
});

check('fresh fields do not show an asterisk', () => {
	const freshCard = {
		goal: 'Fresh goal',
		at: {goal: new Date().toISOString()},
	};
	const text = strip(renderCard(freshCard).join('\n'));
	assert.ok(!text.includes('*'), 'fresh field must not have asterisk');
});

check('every update persisted as a session custom entry', () => {
	const cards = captured.session.getCustomEntries({
		customType: 'threadline/card',
	});
	assert.equal(cards.length, 3);
	assert.deepEqual(cards.at(-1).data, captured.shown.at(-1).data);
});

// --- slash commands -------------------------------------------------------
const cmdWhere = captured.commands.get('threadline:where');
const cmdPark = captured.commands.get('threadline:park');
const cmdParked = captured.commands.get('threadline:parked');
const cmdUnpark = captured.commands.get('threadline:unpark');
const cmdPop = captured.commands.get('threadline:pop');
const cmdHistory = captured.commands.get('threadline:history');

check('/where re-renders the latest card', () => {
	const before = captured.shown.length;
	const out = cmdWhere.handler({args: ''});
	assert.equal(out, undefined);
	assert.equal(captured.shown.length, before + 1);
	assert.equal(captured.shown.at(-1).type, 'threadline/card');
});

check('/park persists a snapshot without touching the card', () => {
	const cardsBefore = captured.session.getCustomEntries({
		customType: 'threadline/card',
	}).length;
	const out = cmdPark.handler({args: '  investigate flaky CI cache  '});
	assert.match(out.message, /Parked \(1 set aside\)/);
	const parked = captured.session.getCustomEntries({
		customType: 'threadline/parked',
	});
	assert.equal(parked.length, 1);
	assert.equal(parked[0].data.items.length, 1);
	assert.equal(parked[0].data.items[0].text, 'investigate flaky CI cache');
	assert.equal(
		captured.session.getCustomEntries({customType: 'threadline/card'}).length,
		cardsBefore,
		'park must not append a card entry',
	);
	const usage = cmdPark.handler({args: '   '});
	assert.match(usage.message, /Usage: \/threadline:park/);
});

check('/parked lists tangents via the custom renderer', () => {
	cmdPark.handler({args: 'try the new diff viewer'});
	const out = cmdParked.handler({args: ''});
	assert.equal(out, undefined);
	const shown = captured.shown.at(-1);
	assert.equal(shown.type, 'threadline/parked');
	const text = strip(
		captured.renderers.get('threadline/parked')(shown.data).join('\n'),
	);
	assert.match(text, /1\. investigate flaky CI cache/);
	assert.match(text, /2\. try the new diff viewer/);
});

check('/unpark removes by number and persists a snapshot', () => {
	const out = cmdUnpark.handler({args: '1'});
	assert.match(out.message, /Unparked \(1 left\): investigate flaky CI cache/);
	const snaps = captured.session.getCustomEntries({
		customType: 'threadline/parked',
	});
	assert.deepEqual(
		snaps.at(-1).data.items.map(i => i.text),
		['try the new diff viewer'],
	);
});

check('/unpark validates its input', () => {
	assert.match(
		cmdUnpark.handler({args: ''}).message,
		/Usage: \/threadline:unpark/,
	);
	assert.match(cmdUnpark.handler({args: '9'}).message, /No parked tangent #9/);
	assert.match(
		cmdUnpark.handler({args: 'abc'}).message,
		/No parked tangent #abc/,
	);
	assert.match(
		cmdUnpark.handler({args: '01'}).message,
		/No parked tangent #01/,
	);
});

check('/unpark all clears the list', () => {
	const out = cmdUnpark.handler({args: 'ALL'});
	assert.match(out.message, /Cleared 1 parked tangent\./);
	assert.match(cmdUnpark.handler({args: '2'}).message, /Nothing parked/);
	const snaps = captured.session.getCustomEntries({
		customType: 'threadline/parked',
	});
	assert.deepEqual(snaps.at(-1).data.items, []);
});

// --- pop with re-park ----------------------------------------------------
check('/threadline:pop with re-park: old Next is parked', () => {
	// Current card: Next = "Confirm the redirect URL" (from earlier updates)
	cmdPark.handler({args: 'fix the CI cache'});
	cmdPark.handler({args: 'review the new API docs'});

	const parkedBefore = captured.session
		.getCustomEntries({customType: 'threadline/parked'})
		.length;

	const out = cmdPop.handler({args: ''});
	assert.match(out.message, /Popped: review the new API docs/);
	assert.match(
		out.message,
		/Old Next \(Add a regression test\) re-parked/,
	);
	assert.match(out.message, /\. 2 parked\./);

	const snaps = captured.session.getCustomEntries({
		customType: 'threadline/parked',
	});
	assert.equal(snaps.length, parkedBefore + 1);
	const items = snaps.at(-1).data.items.map(i => i.text);
	assert.deepEqual(items, [
		'fix the CI cache',
		'Add a regression test',
	]);

	// The popped text was "review the new API docs" — it becomes Next.
	// Old Next was "Add a regression test" → re-parked.
	assert.ok(items.includes('Add a regression test'), 'old Next must be re-parked');
	assert.ok(!items.includes('review the new API docs'), 'popped item must be removed');

	const cards = captured.session.getCustomEntries({
		customType: 'threadline/card',
	});
	assert.equal(cards.at(-1).data.next, 'review the new API docs');
});

check('/threadline:pop does not re-park when Next matches the popped item', () => {
	// Set Next to match what we will pop, so no re-park.
	tool.run({
		input: {next: 'fix the CI cache'},
	});

	// The parked list now has the old Next re-parked, plus "fix the CI cache" (original parked).
	// Last popped: check remaining items.  Parked should currently be:
	// [fix the CI cache, Confirm the redirect URL]
	// Pop the latest (Confirm the redirect URL).  Next is "fix the CI cache" — no match, re-parks.
	// Actually let's just do a clean test: set Next explicitly, then pop the matching item.
	cmdPark.handler({args: 'write the release notes'});
	// Parked: [fix the CI cache, Confirm the redirect URL, write the release notes]
	tool.run({input: {next: 'write the release notes'}});
	// Next now matches the latest parked.
	const out = cmdPop.handler({args: ''});
	assert.match(out.message, /Popped: write the release notes/);
	assert.ok(!out.message.includes('re-parked'), 'same item must not re-park');
	assert.equal(
		captured.session.getCustomEntries({customType: 'threadline/card'}).at(-1).data.next,
		'write the release notes',
	);
});

check('/threadline:pop validates its input', () => {
	assert.match(cmdPop.handler({args: '99'}).message, /No parked tangent #99/);
	assert.match(cmdPop.handler({args: 'abc'}).message, /No parked tangent #abc/);
});

// --- reset ----------------------------------------------------------------
check('/threadline:reset clears card and parked list', () => {
	const out = captured.commands.get('threadline:reset').handler({args: ''});
	assert.match(
		out.message,
		/Threadline card and parked tangents cleared/,
	);

	const parkedSnaps = captured.session.getCustomEntries({
		customType: 'threadline/parked',
	});
	assert.deepEqual(parkedSnaps.at(-1).data.items, []);

	// /where should show no card
	const whereMsg = captured.commands.get('threadline:where').handler({args: ''});
	assert.match(whereMsg.message, /No Threadline card yet/);
});

check('/threadline:reset is idempotent', () => {
	const out = captured.commands.get('threadline:reset').handler({args: ''});
	assert.match(
		out.message,
		/Threadline card and parked tangents cleared/,
	);
});

// --- history --------------------------------------------------------------
check('/threadline:history renders a timeline of the last cards', () => {
	const cards = captured.session.getCustomEntries({
		customType: 'threadline/card',
	});
	assert.ok(cards.length >= 4, 'need multiple cards for history');

	const out = cmdHistory.handler({args: ''});
	assert.equal(out, undefined);
	const shown = captured.shown.at(-1);
	assert.equal(shown.type, 'threadline/history');
	assert.ok(
		Array.isArray(shown.data.entries),
		'history data must contain entries array',
	);
	assert.ok(shown.data.entries.length >= 4);

	const text = strip(
		captured.renderers.get('threadline/history')(shown.data).join('\n'),
	);
	assert.match(text, /HISTORY/);
});

check('/threadline:history with one card shows friendly message', () => {
	const {cmd: cmdS, captured: cs} = makeCmd([
		{
			customType: 'threadline/card',
			data: {goal: 'Only card', at: {goal: new Date().toISOString()}},
		},
	]);
	mod(cmdS);
	const out = cs.commands.get('threadline:history').handler({args: ''});
	assert.match(out.message, /Only one Threadline card so far/);
});

// --- resume / branch hydration -------------------------------------------
const seed = captured.session.entries;
const {cmd: cmd2, captured: captured2} = makeCmd(seed);
mod(cmd2);

check('fresh load hydrates card + at + parked from session entries', () => {
	const out = captured2.commands.get('threadline:where').handler({args: ''});
	assert.equal(out, undefined);
	const shownCard = captured2.shown.at(-1);
	assert.equal(shownCard.type, 'threadline/card');
	assert.equal(shownCard.data.goal, 'Ship the login fix');
	assert.ok(shownCard.data.at.goal, 'goal timestamp must survive hydration');
	assert.equal(shownCard.data.needsUser, undefined);
});

check('session start re-shows the latest card with a pickup note', () => {
	const {cmd: cmdS, captured: cs} = makeCmd(seed);
	mod(cmdS);
	cs.events.get('session_start')();
	const shown = cs.shown.at(-1);
	assert.equal(shown.type, 'threadline/card');
	assert.equal(shown.data.goal, 'Ship the login fix');
	assert.equal(shown.data.note, 'Picked up where you left off');
	const text = strip(cs.renderers.get('threadline/card')(shown.data).join('\n'));
	assert.match(text, /Picked up where you left off/);
});

check('session start with no card shows nothing', () => {
	const {cmd: cmdF, captured: cf} = makeCmd();
	mod(cmdF);
	cf.events.get('session_start')();
	assert.equal(cf.shown.length, 0);
});

check('hydration merges legacy item entries with snapshots', () => {
	const legacy = [
		{customType: 'threadline/parked', data: {text: 'old tangent one', at: 'x'}},
		{customType: 'threadline/parked', data: {text: 'old tangent two', at: 'x'}},
		{
			customType: 'threadline/parked',
			data: {items: [{text: 'after cleanup', at: 'y'}]},
		},
	];
	const {cmd: cmdH, captured: ch} = makeCmd(legacy);
	mod(cmdH);
	ch.commands.get('threadline:parked').handler({args: ''});
	const shown = ch.shown.at(-1);
	assert.deepEqual(
		shown.data.items.map(i => i.text),
		['after cleanup'],
		'latest snapshot wins over legacy entries',
	);
});

check('empty states return friendly messages', () => {
	const {cmd: cmd3, captured: c3} = makeCmd();
	mod(cmd3);
	assert.match(
		c3.commands.get('threadline:where').handler({args: ''}).message,
		/No Threadline card yet/,
	);
	assert.match(
		c3.commands.get('threadline:parked').handler({args: ''}).message,
		/Nothing parked/,
	);
});

console.log(`\n${passed} checks passed`);

// --- visual sample ---------------------------------------------------------
const sample = renderCard({
	goal: 'Ship the login fix',
	justDone: 'Reproduced the redirect loop',
	next: 'Add a regression test',
	needsUser: 'Confirm the redirect URL',
	at: {
		goal: new Date(Date.now() - 25 * 60 * 1000).toISOString(),
		justDone: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
		next: new Date(Date.now() - 30 * 1000).toISOString(),
		needsUser: new Date(Date.now() - 2 * 60 * 1000).toISOString(),
	},
});
console.log('\n--- sample card (ansi stripped) ---');
console.log(strip(sample.join('\n')));
