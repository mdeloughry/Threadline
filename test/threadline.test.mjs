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

check('registers tool, 3 commands, 2 renderers, hook, session listener', () => {
	assert.ok(captured.tools.has('threadline_update'));
	for (const name of ['where', 'park', 'parked'])
		assert.ok(captured.commands.has(name), `missing /${name}`);
	assert.ok(captured.renderers.has('threadline/card'));
	assert.ok(captured.renderers.has('threadline/parked'));
	assert.equal(typeof captured.hooks[0].appendSystemPrompt, 'function');
	assert.ok(captured.events.has('session_start'));
});

check('appendSystemPrompt is byte-stable and throttles tool usage', () => {
	const fn = captured.hooks[0].appendSystemPrompt;
	const a = fn({state: {}});
	const b = fn({state: {}});
	assert.equal(a, b);
	assert.match(a, /materially changes/);
	assert.match(a, /Do NOT call it after routine tool calls/);
});

// --- tool behaviour -------------------------------------------------------
const tool = captured.tools.get('threadline_update');
const renderCard = captured.renderers.get('threadline/card');

check('tool readOnly, all four fields in schema', () => {
	assert.equal(tool.readOnly, true);
	for (const f of ['goal', 'just_done', 'next', 'needs_user'])
		assert.ok(tool.schema.input_schema.properties[f], `missing ${f}`);
});

await check('full update renders card with no empty fields', async () => {
	const res = await tool.run({
		input: {
			goal: 'Ship the login fix',
			just_done: 'Reproduced the redirect loop',
			next: 'Add a regression test',
		},
	});
	assert.equal(res.ok, true);
	const shown = captured.shown.at(-1);
	assert.equal(shown.type, 'threadline/card');
	const text = strip(renderCard(shown.data).join('\n'));
	assert.match(text, /Goal/);
	assert.match(text, /Ship the login fix/);
	assert.match(text, /Just did/);
	assert.match(text, /Next/);
	assert.ok(!text.includes('Needs you'), 'empty field must not render');
});

await check('partial update merges with previous card', async () => {
	const res = await tool.run({input: {needs_user: 'Confirm the redirect URL'}});
	assert.equal(res.ok, true);
	const shown = captured.shown.at(-1);
	assert.equal(shown.data.goal, 'Ship the login fix');
	assert.equal(shown.data.needsUser, 'Confirm the redirect URL');
	const text = strip(renderCard(shown.data).join('\n'));
	assert.match(text, /Needs you/);
});

await check('empty string clears a field; empty update errors', async () => {
	const cleared = await tool.run({input: {needs_user: ''}});
	assert.equal(cleared.ok, true);
	const shown = captured.shown.at(-1);
	assert.equal(shown.data.needsUser, undefined);
	const text = strip(renderCard(shown.data).join('\n'));
	assert.ok(!text.includes('Needs you'));
	const empty = await tool.run({input: {}});
	assert.equal(empty.ok, false);
	const wipe = await tool.run({input: {goal: '', just_done: '', next: ''}});
	assert.equal(wipe.ok, false, 'wiping every field must be rejected');
});

check('every update persisted as a session custom entry', () => {
	const cards = captured.session.getCustomEntries({
		customType: 'threadline/card',
	});
	assert.equal(cards.length, 3);
	assert.deepEqual(cards.at(-1).data, captured.shown.at(-1).data);
});

// --- slash commands -------------------------------------------------------
const cmdWhere = captured.commands.get('where');
const cmdPark = captured.commands.get('park');
const cmdParked = captured.commands.get('parked');

check('/where re-renders the latest card', () => {
	const before = captured.shown.length;
	const out = cmdWhere.handler({args: ''});
	assert.equal(out, undefined);
	assert.equal(captured.shown.length, before + 1);
	assert.equal(captured.shown.at(-1).type, 'threadline/card');
});

check('/park persists a tangent without touching the card', () => {
	const cardsBefore = captured.session.getCustomEntries({
		customType: 'threadline/card',
	}).length;
	const out = cmdPark.handler({args: '  investigate flaky CI cache  '});
	assert.match(out.message, /Parked \(1 set aside\)/);
	const parked = captured.session.getCustomEntries({
		customType: 'threadline/parked',
	});
	assert.equal(parked.length, 1);
	assert.equal(parked[0].data.text, 'investigate flaky CI cache');
	assert.equal(
		captured.session.getCustomEntries({customType: 'threadline/card'}).length,
		cardsBefore,
		'park must not append a card entry',
	);
	const usage = cmdPark.handler({args: '   '});
	assert.match(usage.message, /Usage: \/park/);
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

// --- resume / branch hydration -------------------------------------------
const seed = captured.session.entries;
const {cmd: cmd2, captured: captured2} = makeCmd(seed);
mod(cmd2);

check('fresh load hydrates card + parked from session entries', () => {
	const out = captured2.commands.get('where').handler({args: ''});
	assert.equal(out, undefined);
	const shownCard = captured2.shown.at(-1);
	assert.equal(shownCard.type, 'threadline/card');
	assert.equal(shownCard.data.goal, 'Ship the login fix');
	assert.equal(shownCard.data.needsUser, undefined);
	captured2.commands.get('parked').handler({args: ''});
	const shownParked = captured2.shown.at(-1);
	assert.equal(shownParked.data.items.length, 2);
});

check('empty states return friendly messages', () => {
	const {cmd: cmd3, captured: c3} = makeCmd();
	mod(cmd3);
	assert.match(
		c3.commands.get('where').handler({args: ''}).message,
		/No Threadline card yet/,
	);
	assert.match(
		c3.commands.get('parked').handler({args: ''}).message,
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
});
console.log('\n--- sample card (ansi stripped) ---');
console.log(strip(sample.join('\n')));
