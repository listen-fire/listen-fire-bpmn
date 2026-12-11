import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { initParser, storyAnalysisInRust, type CatalogSnapshot } from '@listen-fire/movement-lang';
import { describe, expect, it } from 'vitest';

import { RENDERER_VERSION, renderProgram, type RenderInput } from '../src/render.js';
import { vocabularyFromManifests } from '../src/vocabulary.js';
import { readBack, type Reading } from './check.js';

const PIN = '0.17.0';
const fixtures = join(import.meta.dirname, 'fixtures');

/** The catalog each fixture checks against: the handbook's captured catalog,
 *  or the snapshot scripts/project-catalog.sh writes (it connects Stripe). */
const CATALOGS: Record<string, string> = {
  batch_approval: 'handbook',
  deal_review: 'handbook',
  field_modes: 'handbook',
  fire_intake: 'handbook',
  github_triage: 'handbook',
  inbound_intake: 'handbook',
  payment_failed: 'project',
  shaping_loops: 'handbook',
  support_email_triage: 'handbook',
  who_takes_it: 'handbook',
};

async function snapshot(name: string): Promise<CatalogSnapshot> {
  const parsed: CatalogSnapshot = JSON.parse(await readFile(join(fixtures, 'catalogs', `${name}.json`), 'utf8'));
  return parsed;
}

async function analyse(source: string, catalog: string, languageVersion = PIN) {
  await initParser();
  return storyAnalysisInRust(source, await snapshot(catalog), { languageVersion });
}

async function render(name: string, options: Partial<RenderInput> = {}) {
  const source = await readFile(join(fixtures, `${name}.mvt`), 'utf8');
  const analysis = await analyse(source, CATALOGS[name] ?? 'handbook');
  const rendering = await renderProgram(source, { analysis, languageVersion: PIN, fileName: `${name}.mvt`, ...options });
  if (!rendering.ok) throw new Error(`${name} does not check: ${JSON.stringify(rendering.diagnostics)}`);
  return { ...rendering, reading: await readBack(rendering.xml) };
}

const names = (reading: Reading, type: string) => reading.nodes.filter((node) => node.type === type).map((node) => node.name);
const node = (reading: Reading, name: string) => reading.nodes.find((candidate) => candidate.name === name);

describe.each(Object.keys(CATALOGS))('%s', (name) => {
  it('re-reads cleanly: every node connected and drawn, no shape or label over another', async () => {
    const { reading, xml, warnings } = await render(name);
    expect(warnings).toEqual([]);
    expect(reading.warnings).toEqual([]);
    expect(reading.orphans).toEqual([]);
    expect(reading.undrawn).toEqual([]);
    expect(reading.overlaps).toEqual([]);
    expect(reading.labelClashes).toEqual([]);
    await expect(xml).toMatchFileSnapshot(join(import.meta.dirname, '..', 'examples', `${name}.bpmn`));
  });
});

describe('the mapping', () => {
  it('inbound intake: a start on the listen path, an AI extraction, a guarded write', async () => {
    const { reading } = await render('inbound_intake');
    expect(names(reading, 'bpmn:StartEvent')).toEqual(['On Email Emails\n→ e']);
    expect(names(reading, 'bpmn:ServiceTask')).toEqual(['Extract Company (AI)\n→ company', 'Write Attio Companies']);
    expect(names(reading, 'bpmn:EndEvent')).toEqual(['Fail: no company in ‹e.Subject›', 'Done']);
    expect(reading.participants).toEqual(['Intake', 'Email', 'Attio']);
    expect(reading.messageFlows).toEqual([
      { name: 'reads Emails', from: 'Email', to: 'On Email Emails\n→ e' },
      { name: 'writes Companies', from: 'Write Attio Companies', to: 'Attio' },
    ]);
  });

  it('payment failed: systems from connect, reads named by their results, branches on the plan', async () => {
    const { reading } = await render('payment_failed');
    expect(names(reading, 'bpmn:StartEvent')).toEqual(['On Stripe Invoices › Changes\n→ c']);
    expect(names(reading, 'bpmn:ServiceTask')).toEqual([
      'Read Stripe Invoice\n→ invoice',
      'Read Attio People\n→ person',
      'Write Gmail Messages',
      'Read Slack Channels\n→ channel',
      'Write Slack Messages',
    ]);
    expect(reading.participants).toEqual(['Payment Failed', 'Stripe', 'Attio', 'Gmail', 'Slack']);
  });

  it('github triage: a cron start reads its schedule from the path, a traversal block is a subprocess', async () => {
    const { reading, xml } = await render('github_triage');
    expect(names(reading, 'bpmn:StartEvent')[0]).toBe('On schedule 30 8 * * 1-5\n→ t');
    expect(xml).toContain('<bpmn:timeCycle xsi:type="bpmn:tFormalExpression">30 8 * * 1-5</bpmn:timeCycle>');
    expect(names(reading, 'bpmn:SubProcess')).toEqual(['For each GitHub Notification\n→ lines']);
    expect(names(reading, 'bpmn:ServiceTask')).toContain('Read GitHub Pull Request and Issue\n→ url');
    expect(names(reading, 'bpmn:EndEvent')).toContain('Fail: no #general channel');
    expect(reading.participants).toEqual(['triage', 'GitHub', 'Slack']);
  });

  it('batch approval: an ask is a user task, and its await a message wait on the Asks pool', async () => {
    const { reading } = await render('batch_approval');
    expect(names(reading, 'bpmn:UserTask')).toEqual(['Ask: Add ‹go.Text› to the pipeline?\n→ q']);
    expect(names(reading, 'bpmn:IntermediateCatchEvent')).toEqual(['Wait for Response on q\n→ a']);
    expect(reading.messageFlows).toContainEqual({ name: 'reads Response', from: 'Asks', to: 'Wait for Response on q\n→ a' });
    expect(names(reading, 'bpmn:StartEvent')).toEqual(['Started manually\n→ go']);
  });

  it('who takes it: a race of a reply and a timeout is an event-based gateway', async () => {
    const { reading } = await render('who_takes_it');
    expect(names(reading, 'bpmn:EventBasedGateway')).toHaveLength(1);
    expect(names(reading, 'bpmn:IntermediateCatchEvent')).toEqual(['Wait for Replies on msg\n→ reply', 'Wait 1 day']);
    expect(reading.sequenceFlows.map((flow) => flow.name)).toContain('reply.Message');
  });

  it('support triage: an AI extraction, then branches on its category', async () => {
    const { reading } = await render('support_email_triage');
    expect(names(reading, 'bpmn:ServiceTask')).toContain('Extract Verdict (AI)\n→ verdict');
    expect(reading.participants).toEqual(['triage', 'Email', 'Slack', 'Gmail']);
  });

  it('deal review: map, all, a call, two extractions and an until', async () => {
    const { reading } = await render('deal_review');
    expect(names(reading, 'bpmn:SubProcess')).toEqual(['For each Attio Companies (up to 4 at once, failures skipped)']);
    expect(names(reading, 'bpmn:ServiceTask')).toEqual(
      expect.arrayContaining(['Extract Risk (AI)\n→ risk', 'Extract Headline (AI)\n→ headline', 'Write Attio Notes']),
    );
    expect(names(reading, 'bpmn:CallActivity')).toEqual(['Notify owners']);
    expect(reading.participants).toContain('Notify owners');
    expect(names(reading, 'bpmn:IntermediateCatchEvent')).toEqual(['Wait until lead.Description != ""']);
    expect(names(reading, 'bpmn:ParallelGateway')).toHaveLength(2);
  });
});

describe('the legibility rules', () => {
  it('a null test is drawn as "no x" or "x found", and the condition keeps the program\'s text', async () => {
    const { reading } = await render('payment_failed');
    expect(reading.sequenceFlows).toContainEqual({ name: 'no invoice', condition: 'invoice == null' });
    expect(reading.sequenceFlows).toContainEqual({ name: 'no person', condition: 'person == null' });
    expect(reading.sequenceFlows).toContainEqual({ name: 'person.Plan == "monthly"', condition: 'person.Plan == "monthly"' });
    const { reading: deals } = await render('deal_review');
    expect(deals.sequenceFlows).toContainEqual({ name: 'ops found', condition: 'ops != null' });
  });

  it('each ${…} in a failure message is a marked blank', async () => {
    const { reading } = await render('payment_failed');
    expect(names(reading, 'bpmn:EndEvent')).toEqual(
      expect.arrayContaining([
        'Fail: payment_failed event ‹c.Id› has no invoice',
        'Fail: ‹email› not found in the CRM (invoice ‹invoice.Id›)',
        'Fail: ‹email› has no plan in the CRM (invoice ‹invoice.Id›)',
      ]),
    );
  });

  it('each message flow says what it reads or writes', async () => {
    const { reading } = await render('payment_failed');
    expect(reading.messageFlows.map((flow) => flow.name)).toEqual([
      'reads Invoices › Changes',
      'reads Invoice',
      'reads People',
      'writes Messages',
      'reads Channels',
      'writes Messages',
    ]);
  });

  it('colours each kind of step in the file, and marks its kind for the viewer', async () => {
    const { reading } = await render('inbound_intake');
    const extract = node(reading, 'Extract Company (AI)\n→ company');
    const write = node(reading, 'Write Attio Companies');
    const failure = node(reading, 'Fail: no company in ‹e.Subject›');
    expect([extract?.kind, write?.kind, failure?.kind]).toEqual(['ai', 'write', 'failure']);
    expect(reading.fills.get(extract?.id ?? '')).toBe('#f1eafe');
    expect(reading.fills.get(failure?.id ?? '')).toBe('#fdecec');
  });

  it('writes the program\'s arrows into the documentation unescaped', async () => {
    const { reading, xml } = await render('payment_failed');
    expect(xml).toContain('<bpmn:documentation>invoice = only(c-[:Invoice]->)</bpmn:documentation>');
    expect(node(reading, 'Read Stripe Invoice\n→ invoice')?.documentation).toBe('invoice = only(c-[:Invoice]->)');
  });
});

describe('what it refuses', () => {
  it('draws nothing for a program that does not check, and answers with its diagnostics', async () => {
    const source = (await readFile(join(fixtures, 'inbound_intake.mvt'), 'utf8')).replace('company.name', 'company.missing');
    const rendering = await renderProgram(source, { analysis: await analyse(source, 'handbook'), languageVersion: PIN });
    expect(rendering.ok).toBe(false);
    if (!rendering.ok) expect(rendering.diagnostics.map((d) => d.code)).toContain('MOV_UNKNOWN_PROPERTY');
  });

  it('refuses a pin of another compatibility key by name', async () => {
    const source = await readFile(join(fixtures, 'inbound_intake.mvt'), 'utf8');
    const rendering = await renderProgram(source, { analysis: await analyse(source, 'handbook'), languageVersion: '0.15.3' });
    expect(rendering.ok).toBe(false);
    if (!rendering.ok) {
      expect(rendering.diagnostics.map((d) => d.code)).toEqual(['MOV_LANGUAGE_VERSION_UNSUPPORTED']);
      expect(rendering.diagnostics[0]?.message).toContain('0.15.3');
    }
  });
});

describe('the vocabulary', () => {
  it('names each system, and carries its icon to the viewer', async () => {
    const { reading, xml } = await render('inbound_intake', {
      vocabulary: { attio: { name: 'Acme CRM', icon: 'https://example.com/attio.svg' }, email: { name: 'Intake inbox' } },
    });
    expect(reading.participants).toEqual(['Intake', 'Intake inbox', 'Acme CRM']);
    expect(xml).toContain('lf:icon="https://example.com/attio.svg"');
  });

  it('names a system by its adapter when the vocabulary has no words for it', async () => {
    const { reading } = await render('inbound_intake', { vocabulary: {} });
    expect(reading.participants).toEqual(['Intake', 'email', 'attio']);
  });
});

// The email module's declared wording (modules/email/manifest.ts, vocabulary.eventPhrase).
const EMAIL_EVENT_PHRASE = {
  default: [
    { template: 'When you send an email to {address}' },
    { template: 'When an email arrives tagged `{key}`' },
    { template: 'When an email arrives' },
  ],
};

describe('the start label from a module\'s event phrase', () => {
  it('is the first template whose slots fill; a path listen supplies none, so the bare one', async () => {
    const { reading } = await render('inbound_intake', { vocabulary: { email: { name: 'Email', eventPhrase: EMAIL_EVENT_PHRASE } } });
    expect(names(reading, 'bpmn:StartEvent')).toEqual(['When an email arrives\n→ e']);
  });

  it('fills a slot the host supplies', async () => {
    const { reading } = await render('inbound_intake', {
      vocabulary: { email: { name: 'Email', eventPhrase: EMAIL_EVENT_PHRASE, address: 'intake@example.com' } },
    });
    expect(names(reading, 'bpmn:StartEvent')).toEqual(['When you send an email to intake@example.com\n→ e']);
  });

  it('falls back to the derived label when no template renders', async () => {
    const { reading } = await render('inbound_intake', {
      vocabulary: { email: { name: 'Email', eventPhrase: { default: [{ template: 'When {who} writes' }] } } },
    });
    expect(names(reading, 'bpmn:StartEvent')).toEqual(['On Email Emails\n→ e']);
  });

  it('keeps the derived label when the vocabulary declares no phrase', async () => {
    const { reading } = await render('inbound_intake', { vocabulary: { email: { name: 'Email' } } });
    expect(names(reading, 'bpmn:StartEvent')).toEqual(['On Email Emails\n→ e']);
  });
});

describe('the package', () => {
  it('states the version it exports', async () => {
    const manifest: { version: string } = JSON.parse(await readFile(join(import.meta.dirname, '..', 'package.json'), 'utf8'));
    expect(RENDERER_VERSION).toBe(manifest.version);
  });
});

describe('the step facts', () => {
  it('maps each write to its own fields, by the element id in the XML', async () => {
    const { steps, xml } = await render('batch_approval');
    const messages = steps
      .filter((s) => s.kind === 'write')
      .flatMap((s) => s.sets ?? [])
      .filter((f) => f.field === 'Message')
      .map((f) => f.value);
    expect(messages).toEqual(['"Please decide: ${q.Url}"', '"Declined: ${go.Text}"']);
    for (const step of steps) expect(xml).toContain(`id="${step.id}"`);
    expect(new Set(steps.map((s) => s.id)).size).toBe(steps.length);
  });

  it('gives a write its system, lines and statement, and an extraction its fields', async () => {
    const { steps } = await render('inbound_intake', { vocabulary: { attio: { name: 'Attio', icon: 'data:image/svg+xml,x' }, email: { name: 'Email' } } });
    const write = steps.find((s) => s.kind === 'write');
    expect(write).toMatchObject({
      title: 'Write Attio Companies',
      lines: { start: 11, end: 14 },
      system: { name: 'Attio', icon: 'data:image/svg+xml,x' },
      sets: [{ field: 'Name', value: 'company.name', mode: 'replace' }],
    });
    expect(write?.source.startsWith('write crm-[:Companies]-> {')).toBe(true);
    expect(steps.find((s) => s.kind === 'ai')).toMatchObject({ result: 'company', extracts: [{ field: 'name', type: 'text' }] });
    expect(steps.find((s) => s.kind === 'decision')).toMatchObject({ branches: ['company == null'] });
  });

  it('lists the folded values a step uses, by name and source', async () => {
    const { steps } = await render('shaping_loops');
    const post = steps.find((s) => s.kind === 'write' && s.source.includes('Mentions:'));
    expect(post?.uses).toEqual([
      { name: 'lines', source: expect.stringMatching(/^lines = map\(gh-\[n:Notifications/), from: ['GitHub Notifications'] },
      { name: 'tags', source: expect.stringMatching(/^tags = map\(lines/), from: ['GitHub Notifications'] },
    ]);
    expect(steps.find((s) => s.kind === 'decision')).not.toHaveProperty('uses');
    expect(steps.filter((s) => s.uses === undefined).length).toBeGreaterThan(0);
  });

  it('reads each field operator into its mode', async () => {
    const { steps } = await render('field_modes');
    expect(steps.find((s) => s.kind === 'write')?.sets?.map((f) => f.mode)).toEqual(['replace', 'fill', 'append', 'append-missing']);
  });

  it('gives no facts to an element no statement drew', async () => {
    const { steps, reading } = await render('inbound_intake');
    const done = reading.nodes.find((e) => e.name === 'Done');
    expect(done).toBeDefined();
    expect(steps.some((s) => s.id === done?.id)).toBe(false);
  });
});

describe('manifest words', () => {
  const vocabulary = vocabularyFromManifests(
    [
      { adapterType: 'attio', displayName: 'Attio', vocabulary: { icon: { d: 'M0 0h24v24H0z' } } },
      { adapterType: 'email', displayName: 'Email' },
    ],
    { addresses: { email: 'in+x@acme.dev' } },
  );

  it('names each system and turns its mark into an image', () => {
    expect(vocabulary.attio?.name).toBe('Attio');
    expect(vocabulary.attio?.icon).toMatch(/^data:image\/svg\+xml,/);
    expect(vocabulary.email?.address).toBe('in+x@acme.dev');
  });

  it('draws the mark on the system pool, in the brand greys', async () => {
    const { xml } = await render('inbound_intake', { vocabulary });
    expect(xml).toMatch(/<bpmn:participant id="Participant_\d+" name="Attio" lf:kind="system" lf:icon="data:image\/svg\+xml,/);
    const attio = /<bpmndi:BPMNShape id="(Participant_\d+)_di"[^>]*>/g;
    const shapes = [...xml.matchAll(attio)].map((m) => m[0]);
    expect(shapes.some((shape) => shape.includes('bioc:stroke="#5b6275"') && shape.includes('bioc:fill="#f6f7f9"'))).toBe(true);
    expect(xml).not.toMatch(/#334155|#64748b/);
  });
});

describe('data shaping', () => {
  it('does not draw a loop whose body only returns a value', async () => {
    const { reading } = await render('shaping_loops');
    const loops = names(reading, 'bpmn:SubProcess').filter((name) => name.startsWith('For each'));
    expect(loops).toHaveLength(2);
    expect(loops.every((name) => !name.includes('Notification'))).toBe(true);
  });

  it("carries the loop's binding on the read it consumed", async () => {
    const { steps, reading } = await render('shaping_loops');
    const read = steps.find((step) => step.kind === 'read');
    expect(read?.result).toBe('lines');
    expect(steps.filter((step) => step.kind === 'read').map((step) => step.result)).toEqual(['lines', 'titles', 'channel']);
    expect(names(reading, 'bpmn:SubProcess').filter((name) => name.startsWith('For each'))).toHaveLength(2);
  });

  it('keeps the box for a loop that writes or can fail', async () => {
    const { reading } = await render('shaping_loops');
    const loops = reading.nodes.filter((n) => n.type === 'bpmn:SubProcess').map((n) => n.documentation).join('\n');
    expect(loops).toContain('posted');
    expect(loops).toContain('checked');
    expect(loops).not.toContain('collected into tags');
    expect(loops).not.toContain('collected into lines');
  });

  // Morning Recap's own line: `high_lines = map(hs-[h:Signals …]->, (h) => { return "…" }, { concurrency: 8 })`.
  const recapping = (walk: string, body: string) => `gh = connect \`@lf/github\` using my_github
chat = connect \`@lf/slack\` using team_workspace

function Go(run: <manual-[:Invocations]->>) {
  ${walk.startsWith('hs') ? 'hs = only(chat-[c:Channels WHERE c.Name == "dealflow"]->)\n  if (hs == null) { fail("no #dealflow channel") }\n  ' : ''}high_lines = map(${walk}, (h) => {
    ${body}
  }, { concurrency: 8 })
  ch = only(chat-[c:Channels WHERE c.Name == "general"]->)
  if (ch == null) { fail("no #general channel") }
  write ch-[:Messages]-> { Message: "\${Text.join(high_lines, "\\n")}" }
}

listen to manual-[:Invocations]-> fire Go
`;

  it.each([
    ['a connection', 'gh-[h:Notifications WHERE h.Reason == "mention" ORDER BY h.`Updated At` DESC]->', 'h.Title', 'GitHub', 'Read GitHub Notifications'],
    ['a record bound by only(…)', 'hs-[h:Messages ORDER BY h.Timestamp ASC]->', 'h.Message', 'Slack', 'Read Slack Messages'],
  ])('draws the read of a walk source rooted at %s, with the result, when the loop only reshapes', async (_, walk, field, system, read) => {
    const { reading, steps } = await renderImporting(recapping(walk, `return "[High] \${${field}}"`), undefined);
    expect(steps.find((step) => step.title === read)).toMatchObject({ kind: 'read', result: 'high_lines' });
    expect(names(reading, 'bpmn:SubProcess')).toEqual([]);
    expect(reading.participants).toContain(system);
    expect(reading.participants).not.toContain(`${system} (connected, unused)`);
  });

  it('keeps a walk source and its settings when the loop is kept', async () => {
    const { reading, steps } = await renderImporting(
      recapping('gh-[h:Notifications WHERE h.Reason == "mention" ORDER BY h.`Updated At` DESC]->', 'if (h.Title == "") { fail("untitled") }\n    return "[High] ${h.Title}"'),
      undefined,
    );
    expect(steps.find((step) => step.title === 'Read GitHub Notifications')).toMatchObject({ kind: 'read' });
    expect(names(reading, 'bpmn:SubProcess')).toEqual([expect.stringMatching(/^For each .* \(up to 8 at once\)\n→ high_lines$/)]);
  });
});

// Morning Recap's Evertrace chain: two hidden loops over reads, folded into
// one list, which a decision, a wait and a kept loop each use.
const BUILT_FROM = `gh = connect \`@lf/github\` using my_github
chat = connect \`@lf/slack\` using team_workspace

function Go(run: <manual-[:Invocations]->>) {
  hs = only(chat-[c:Channels WHERE c.Name == "dealflow"]->)
  if (hs == null) { fail("no #dealflow channel") }
  high_lines = map(hs-[h:Messages ORDER BY h.Timestamp ASC]->, (h) => {
    return "[High] \${h.Message}"
  }, { concurrency: 8 })
  general_lines = map(gh-[g:Notifications ORDER BY g.\`Updated At\` DESC]->, (g) => {
    return "[General] \${g.Title}"
  }, { concurrency: 8 })
  ev_lines = [...high_lines, ...general_lines]
  if (count(ev_lines) > 30) { fail("too many lines") }
  await until(() => {
    refresh hs
    return count(ev_lines) > 0 && hs.Name != ""
  }, { every: 1h })
  map(ev_lines, (line) => { write hs-[:Messages]-> { Message: line } }, { concurrency: 4 })
}

listen to manual-[:Invocations]-> fire Go
`;

describe('built from', () => {
  const evLines = { name: 'ev_lines', source: 'ev_lines = [...high_lines, ...general_lines]', from: ['Slack Messages', 'GitHub Notifications'] };

  it('names, on a kept loop, the reads a folded value was built from, through the values it folds', async () => {
    const { steps } = await renderImporting(BUILT_FROM, undefined);
    const loop = steps.find((step) => step.title.startsWith('For each'));
    expect(loop?.uses).toEqual([evLines]);
  });

  it('gives a decision and a wait the values they use', async () => {
    const { steps, reading } = await renderImporting(BUILT_FROM, undefined);
    expect(steps.find((step) => step.title === 'If count(ev_lines) > 30')?.uses).toEqual([evLines]);
    expect(steps.find((step) => step.title.startsWith('Wait until'))?.uses).toEqual([evLines]);
    const wait = reading.nodes.find((n) => n.type === 'bpmn:IntermediateCatchEvent');
    expect(wait?.documentation).toContain('where ev_lines = [...high_lines, ...general_lines]');
  });

  it('names the read a hidden loop consumed, not the read its walk starts from', async () => {
    const { steps } = await renderImporting(BUILT_FROM.replace('[...high_lines, ...general_lines]', '[...high_lines]'), undefined);
    expect(steps.find((step) => step.title === 'Read Slack Messages')).toMatchObject({ result: 'high_lines' });
    const loop = steps.find((step) => step.title.startsWith('For each'));
    expect(loop?.uses).toEqual([{ name: 'ev_lines', source: 'ev_lines = [...high_lines]', from: ['Slack Messages'] }]);
  });
});

// Libraries a program imports, as a catalog snapshot carries saved files: by
// import path. `Upsert Deal` writes Attio, then calls a helper of its own
// file and a movement it imports in turn.
const DEALS = `import { Notify } from "lib/common"
crm = connect \`@lf/attio\` using acme_main

function Tidy(name: <text>) {
  found = only(crm-[c:Companies WHERE c.Name == name]->)
  if (found == null) { fail("no company named \${name}") }
}

export function \`Upsert Deal\`(name: <text>) {
  write crm-[:Companies]-> { Name: name }
  Tidy(name)
  Notify(name)
}
`;

const COMMON = `chat = connect \`@lf/slack\` using team_workspace
gh = connect \`@lf/github\` using my_github

export function Notify(name: <text>) {
  ch = only(chat-[c:Channels WHERE c.Name == "deals"]->)
  if (ch != null) { write ch-[:Messages]-> { Message: "\${name} upserted" } }
}

export function Mentions(name: <text>) {
  found = only(gh-[n:Notifications WHERE n.Title == name]->)
  if (found == null) { fail("no notification \${name}") }
}

export function \`Deal Intake\`(run: <manual-[:Invocations]->>) {
  Notify(run.Text)
}

export function Shout(name: <text>) {
  return "\${name}!"
}
`;

const LIBRARIES = { 'lib/deals': { source: DEALS }, 'lib/common': { source: COMMON } };

async function withLibraries(files: CatalogSnapshot['files'] = LIBRARIES): Promise<CatalogSnapshot> {
  return { ...(await snapshot('handbook')), files };
}

/** Renders `source` checked against the handbook catalog and the libraries;
 *  the renderer is handed `drawWith` as its snapshot. */
async function renderImporting(source: string, drawWith: CatalogSnapshot | undefined) {
  await initParser();
  const analysis = storyAnalysisInRust(source, await withLibraries(), { languageVersion: PIN });
  const rendering = await renderProgram(source, { analysis, languageVersion: PIN, fileName: 'root.mvt', ...(drawWith === undefined ? {} : { snapshot: drawWith }) });
  if (!rendering.ok) throw new Error(`does not check: ${JSON.stringify(rendering.diagnostics)}`);
  return { ...rendering, reading: await readBack(rendering.xml) };
}

const processesIn = (xml: string) =>
  [...xml.matchAll(/<bpmn:process id="([^"]+)" name="([^"]+)"[^>]*>([\s\S]*?)<\/bpmn:process>/g)].map(([, id, name, body]) => ({ id, name, body: body ?? '' }));

const callsIn = (xml: string) =>
  [...xml.matchAll(/<bpmn:callActivity id="[^"]+" name="([^"]+)"(?: calledElement="([^"]+)")?/g)].map(([, name, calledElement]) => ({ name, calledElement }));

const lineOf = (source: string, text: string) => source.split('\n').findIndex((line) => line.includes(text)) + 1;

describe('imported movements', () => {
  it('draws an imported movement as its own process, called like a local one', async () => {
    const root = `import { \`Upsert Deal\` } from "lib/deals"

function Go(run: <manual-[:Invocations]->>) {
  \`Upsert Deal\`(run.Text)
}

listen to manual-[:Invocations]-> fire Go
`;
    const { xml, steps, warnings, reading } = await renderImporting(root, await withLibraries());
    expect(warnings).toEqual([]);
    expect(reading.orphans).toEqual([]);
    expect(reading.overlaps).toEqual([]);
    const upsert = processesIn(xml).find((process) => process.name === 'Upsert Deal');
    expect(upsert).toBeDefined();
    expect(callsIn(xml)).toContainEqual({ name: 'Upsert Deal', calledElement: upsert?.id });
    const write = steps.find((step) => step.kind === 'write' && step.source.startsWith('write crm-[:Companies]->'));
    const line = lineOf(DEALS, 'write crm-[:Companies]->');
    expect(write).toMatchObject({ file: 'lib/deals', lines: { start: line, end: line } });
    expect(upsert?.body).toContain(`id="${write?.id}"`);
    expect(steps.find((step) => step.title === 'Upsert Deal')).not.toHaveProperty('file');
    // The root connects nothing: the library's own connection is its pool.
    expect(reading.messageFlows).toContainEqual({ name: 'writes Companies', from: 'Write Attio Companies', to: 'Attio' });
  });

  it('follows an alias, and a movement the library calls in turn', async () => {
    const root = `import { \`Upsert Deal\` as upsert } from "lib/deals"

function Go(run: <manual-[:Invocations]->>) {
  upsert(run.Text)
}

listen to manual-[:Invocations]-> fire Go
`;
    const { xml, warnings } = await renderImporting(root, await withLibraries());
    expect(warnings).toEqual([]);
    const processes = processesIn(xml);
    const id = (name: string) => processes.find((process) => process.name === name)?.id;
    expect(processes.map((process) => process.name)).toEqual(['Go', 'Upsert Deal', 'Tidy', 'Notify']);
    expect(new Set(processes.map((process) => process.id)).size).toBe(4);
    expect(callsIn(xml)).toEqual([
      { name: 'upsert', calledElement: id('Upsert Deal') },
      { name: 'Tidy', calledElement: id('Tidy') },
      { name: 'Notify', calledElement: id('Notify') },
    ]);
    expect(xml).toContain('Function `Notify` in lib/common');
  });

  it('draws the call inside a map, as Morning Recap does', async () => {
    const root = `import { \`Upsert Deal\` as upsert } from "lib/deals"

function Go(run: <manual-[:Invocations]->>) {
  entries = [run.Text]
  map(entries, (e) => { upsert(e) }, { concurrency: 4, onError: "warn" })
}

listen to manual-[:Invocations]-> fire Go
`;
    const { xml, reading } = await renderImporting(root, await withLibraries());
    expect(names(reading, 'bpmn:SubProcess')).toEqual(['For each entries (up to 4 at once, failures skipped)']);
    const go = processesIn(xml).find((process) => process.name === 'Go');
    const upsert = processesIn(xml).find((process) => process.name === 'Upsert Deal');
    const loop = /<bpmn:subProcess[\s\S]*?<\/bpmn:subProcess>/.exec(go?.body ?? '')?.[0] ?? '';
    expect(callsIn(loop)).toEqual([{ name: 'upsert', calledElement: upsert?.id }]);
  });

  it('keeps two movements of one name apart', async () => {
    const root = `import { \`Upsert Deal\` } from "lib/deals"
chat = connect \`@lf/slack\` using team_workspace

function Notify(name: <text>) {
  ch = only(chat-[c:Channels WHERE c.Name == "general"]->)
  if (ch != null) { write ch-[:Messages]-> { Message: "\${name} arrived" } }
}

function Go(run: <manual-[:Invocations]->>) {
  Notify(run.Text)
  \`Upsert Deal\`(run.Text)
}

listen to manual-[:Invocations]-> fire Go
`;
    const { xml, reading, warnings } = await renderImporting(root, await withLibraries());
    expect(warnings).toEqual([]);
    const notifies = processesIn(xml).filter((process) => process.name === 'Notify');
    expect(notifies).toHaveLength(2);
    expect(notifies[0]?.id).not.toBe(notifies[1]?.id);
    expect(notifies.map((process) => process.body.includes('"general"'))).toEqual([true, false]);
    // One pool per system, though root and library each connect Slack.
    expect(reading.participants.filter((name) => name === 'Slack')).toHaveLength(1);
  });

  it("adds no pool for a library's connection that no drawn step touches", async () => {
    const root = `import { \`Upsert Deal\` } from "lib/deals"

function Go(run: <manual-[:Invocations]->>) {
  \`Upsert Deal\`(run.Text)
}

listen to manual-[:Invocations]-> fire Go
`;
    const { reading } = await renderImporting(root, await withLibraries());
    expect(reading.participants).toEqual(['Go', 'Upsert Deal', 'Tidy', 'Notify', 'Attio', 'Slack']);
  });

  it('draws a listen that fires an imported movement with its start, as a local one', async () => {
    const root = `import { \`Deal Intake\` as intake } from "lib/common"

listen to manual-[:Invocations]-> fire intake
`;
    const { xml, reading, warnings } = await renderImporting(root, await withLibraries());
    expect(warnings).toEqual([]);
    const processes = processesIn(xml);
    expect(processes.map((process) => [process.id, process.name])).toEqual([
      ['Process_lib_common_Deal_Intake', 'Deal Intake'],
      ['Process_lib_common_Notify', 'Notify'],
    ]);
    expect(names(reading, 'bpmn:StartEvent')).toEqual(['Started manually\n→ run', 'Called']);
    expect(processes[0]?.body).toContain('name="Started manually');
  });

  it('says which file a listen fires from when that file cannot be read', async () => {
    const root = `import { \`Deal Intake\` as intake } from "lib/common"

listen to manual-[:Invocations]-> fire intake
`;
    const cases: Array<[CatalogSnapshot | undefined, string]> = [
      [undefined, 'which no catalog snapshot was given to read'],
      [await withLibraries({ 'lib/deals': { source: DEALS } }), 'which the catalog snapshot does not hold'],
    ];
    for (const [drawWith, why] of cases) {
      const { warnings } = await renderImporting(root, drawWith);
      expect(warnings.filter((warning) => warning.startsWith('listen fires'))).toEqual([`listen fires \`intake\`, imported from \`lib/common\`, ${why}; not drawn`]);
    }
  });

  it('says a listen\'s file does not check, once, when the snapshot holds it but it does not check', async () => {
    const root = `import { \`Deal Intake\` as intake } from "lib/common"

listen to manual-[:Invocations]-> fire intake
`;
    const broken = COMMON.replace('Notify(run.Text)', 'Notify(run.Missing)');
    const { warnings } = await renderImporting(root, await withLibraries({ 'lib/common': { source: broken } }));
    expect(warnings).toEqual([
      expect.stringMatching(/^`lib\/common` does not check \(MOV_\w+ .+\); /),
      'listen fires `intake`, imported from `lib/common`, which does not check; not drawn',
    ]);
  });

  it('draws an opaque call, and says so, when the snapshot lacks the file', async () => {
    const root = `import { \`Upsert Deal\` } from "lib/deals"

function Go(run: <manual-[:Invocations]->>) {
  \`Upsert Deal\`(run.Text)
  \`Upsert Deal\`(run.Text)
}

listen to manual-[:Invocations]-> fire Go
`;
    for (const drawWith of [undefined, await withLibraries({ 'lib/common': { source: COMMON } })]) {
      const { xml, warnings, reading } = await renderImporting(root, drawWith);
      expect(callsIn(xml)).toEqual([
        { name: 'Upsert Deal', calledElement: undefined },
        { name: 'Upsert Deal', calledElement: undefined },
      ]);
      expect(processesIn(xml).map((process) => process.name)).toEqual(['Go']);
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain('lib/deals');
      expect(reading.orphans).toEqual([]);
    }
  });
});

// Upsert Deal's skip path: a helper that only builds a record, and a one-item
// map that means "post it, and if that fails, only warn".
const SKIP_LOG = `chat = connect \`@lf/slack\` using team_workspace

function \`Post Change Log\`(text: <text>) {
  ch = only(chat-[c:Channels WHERE c.Name == "changes"]->)
  if (ch == null) { fail("no #changes channel") }
  write ch-[:Messages]-> { Message: text }
}

function \`Upsert Deal\`(run: <manual-[:Invocations]->>) {
  name = run.Text
  skip = "skipped"
  by_name = [count(name)]
  org_log = () => {
    was_name = "was \${name}"
    lines = filter([was_name, name], (l: <text>) => l != "")
    return node { lines: lines, kept: [was_name], link: "https://example.com/deals", verb: "skipped", tag: "[deals] " }
  }
  skip_log = (why: <text>) => {
    map([why], (w: <text>) => {
      o = org_log()
      lines = List.compact(o.lines, o.kept)
      body = count(lines) == 0 ? "" : "\\n\${Text.join(map(lines, (x) => "\${x}"), "\\n")}"
      \`Post Change Log\`("\${o.tag}*Upsert Deal* · \${w} · \${body}")
    }, { onError: 'warn' })
  }
  if (Number.sum(by_name) > 0) {
    skip_log("in Master Deals List within 240d (by name)")
    return skip
  }
  \`Post Change Log\`("upserted \${name}")
}

listen to manual-[:Invocations]-> fire \`Upsert Deal\`
`;

/** A program whose one function runs \`body\`, with a Slack channel \`ch\` in hand. */
const posting = (body: string) => `chat = connect \`@lf/slack\` using team_workspace

function Go(run: <manual-[:Invocations]->>) {
  ch = only(chat-[c:Channels WHERE c.Name == "general"]->)
  if (ch == null) { fail("no #general channel") }
  ${body}
}

listen to manual-[:Invocations]-> fire Go
`;

/** A deal folded from an Attio read, handed to \`body\`, which posts through \`Log\`. */
const dealing = (body: string) => `crm = connect \`@lf/attio\` using acme_main
chat = connect \`@lf/slack\` using team_workspace

function Log(text: <text>) {
  ch = only(chat-[c:Channels WHERE c.Name == "deals"]->)
  if (ch == null) { fail("no #deals channel") }
  write ch-[:Messages]-> { Message: text }
}

function Go(run: <manual-[:Invocations]->>) {
  companies = filter(crm-[c:Companies]->, (c) => c.Name != "")
  deal = only(companies)
  if (deal == null) { fail("no deal") }
  ${body}
}

listen to manual-[:Invocations]-> fire Go
`;

describe('calls that only shape data, and one-item maps', () => {
  it('draws Upsert Deal\'s skip path as the decision, the guarded post, and the return', async () => {
    const { reading, steps, xml, warnings } = await renderImporting(SKIP_LOG, undefined);
    expect(warnings).toEqual([]);
    expect(reading.orphans).toEqual([]);
    expect(reading.overlaps).toEqual([]);
    expect(reading.labelClashes).toEqual([]);
    const subprocesses = names(reading, 'bpmn:SubProcess');
    expect(subprocesses.filter((name) => /org_log|skip_log|For each/.test(name))).toEqual([]);
    expect(processesIn(xml).map((process) => process.name)).toEqual(['Upsert Deal', 'Post Change Log']);
    const upsert = processesIn(xml).find((process) => process.name === 'Upsert Deal');
    expect(callsIn(upsert?.body ?? '').map((call) => call.name)).toEqual(['Post Change Log (failure only warns)', 'Post Change Log']);
    const guarded = steps.find((step) => step.title === 'Post Change Log (failure only warns)');
    expect(guarded?.source).toMatch(/^`Post Change Log`\("/);
    expect(guarded?.uses?.map((use) => use.name)).toContain('o');
    expect(guarded?.uses?.find((use) => use.name === 'o')).toMatchObject({ source: 'o = org_log()' });
    // decision → guarded post → Return skip, along the decision's own arm.
    const id = (name: string) => reading.nodes.find((n) => n.name === name)?.id;
    const flows = [...xml.matchAll(/<bpmn:sequenceFlow id="[^"]+"(?: name="[^"]*")? sourceRef="([^"]+)" targetRef="([^"]+)"/g)].map(([, from, to]) => ({ from, to }));
    const gateway = reading.nodes.find((n) => n.type === 'bpmn:ExclusiveGateway')?.id;
    expect(flows).toContainEqual({ from: gateway, to: id('Post Change Log (failure only warns)') });
    expect(flows).toContainEqual({ from: id('Post Change Log (failure only warns)'), to: id('Return skip') });
  });

  it('draws no call of a same-file or imported function that only reshapes, and no process for it', async () => {
    const root = `import { Shout } from "lib/common"
chat = connect \`@lf/slack\` using team_workspace

function Label(name: <text>) {
  return "[deal] \${name}"
}

function Go(run: <manual-[:Invocations]->>) {
  label = Label(run.Text)
  loud = Shout(label)
  ch = only(chat-[c:Channels WHERE c.Name == "general"]->)
  if (ch == null) { fail("no #general channel") }
  write ch-[:Messages]-> { Message: loud }
}

listen to manual-[:Invocations]-> fire Go
`;
    const { xml, steps, warnings, reading } = await renderImporting(root, await withLibraries());
    expect(warnings).toEqual([]);
    expect(reading.orphans).toEqual([]);
    expect(callsIn(xml)).toEqual([]);
    expect(processesIn(xml).map((process) => process.name)).toEqual(['Go']);
    expect(steps.find((step) => step.kind === 'write')?.uses).toEqual([{ name: 'loud', source: 'loud = Shout(label)' }]);
  });

  it('draws the step of a one-item map without onError alone, with no suffix', async () => {
    const { reading } = await renderImporting(posting('map([run.Text], (t) => { write ch-[:Messages]-> { Message: t } })'), undefined);
    expect(names(reading, 'bpmn:SubProcess')).toEqual([]);
    expect(names(reading, 'bpmn:ServiceTask')).toContain('Write Slack Messages');
  });

  it('draws a one-item map with a two-step body as a box that does not repeat', async () => {
    const { reading, xml } = await renderImporting(
      posting('map([run.Text], (t) => {\n    write ch-[:Messages]-> { Message: t }\n    write ch-[:Messages]-> { Message: "again \\${t}" }\n  }, { onError: \'warn\' })'),
      undefined,
    );
    expect(names(reading, 'bpmn:SubProcess')).toEqual(['Failure only warns']);
    const box = /<bpmn:subProcess[^>]*>[\s\S]*?<\/bpmn:subProcess>/.exec(xml)?.[0] ?? '';
    expect(box).not.toContain('LoopCharacteristics');
    expect(callsIn(xml)).toEqual([]);
  });

  it("draws a one-item map with onError: 'ignore' as 'warn' is drawn, saying the failure is ignored", async () => {
    const one = await renderImporting(posting('map([run.Text], (t) => { write ch-[:Messages]-> { Message: t } }, { onError: \'ignore\' })'), undefined);
    expect(names(one.reading, 'bpmn:SubProcess')).toEqual([]);
    expect(names(one.reading, 'bpmn:ServiceTask')).toContain('Write Slack Messages (failure ignored)');
    const two = await renderImporting(
      posting('map([run.Text], (t) => {\n    write ch-[:Messages]-> { Message: t }\n    write ch-[:Messages]-> { Message: "again \\${t}" }\n  }, { onError: \'ignore\' })'),
      undefined,
    );
    expect(names(two.reading, 'bpmn:SubProcess')).toEqual(['Failure ignored']);
    expect(/<bpmn:subProcess[^>]*>[\s\S]*?<\/bpmn:subProcess>/.exec(two.xml)?.[0]).not.toContain('LoopCharacteristics');
  });

  describe('a step drawn in place of its box keeps where the box\'s values came from', () => {
    const deal = { name: 'deal', source: 'deal = only(companies)', from: ['Attio Companies'] };

    it.each([
      ['a closure around one call', 'post = (t: <text>) => { Log(t) }\n  post(deal.Name)', 'Log'],
      ['a one-item map drawn as its one step', "map([deal.Name], (t) => { Log(t) }, { onError: 'warn' })", 'Log (failure only warns)'],
    ])('%s', async (_, body, title) => {
      const { steps, reading, warnings } = await renderImporting(dealing(body), undefined);
      expect(warnings).toEqual([]);
      expect(names(reading, 'bpmn:SubProcess')).toEqual([]);
      expect(steps.find((step) => step.title === title)?.uses).toEqual([deal]);
      expect(reading.nodes.find((n) => n.name === title)?.documentation).toContain('where deal = only(companies)');
    });

    it('a one-item map drawn inline, on its first step', async () => {
      const { steps } = await renderImporting(dealing('map([deal.Name], (t) => {\n    Log(t)\n    Log("again \\${t}")\n  })'), undefined);
      expect(steps.filter((step) => step.title === 'Log').map((step) => step.uses)).toEqual([[deal], undefined]);
    });
  });

  it('still draws a map over a two-item literal list as a loop', async () => {
    const { reading, xml } = await renderImporting(posting('map([run.Text, "x"], (t) => { write ch-[:Messages]-> { Message: t } }, { onError: \'warn\' })'), undefined);
    expect(names(reading, 'bpmn:SubProcess')).toEqual(['For each [run.Text, "x"] (failures skipped)']);
    expect(xml).toContain('LoopCharacteristics');
  });

  it('still draws the box of a closure that writes', async () => {
    const { reading } = await renderImporting(
      posting('post = (t: <text>) => {\n    write ch-[:Messages]-> { Message: t }\n    write ch-[:Messages]-> { Message: "again \\${t}" }\n  }\n  post(run.Text)'),
      undefined,
    );
    expect(names(reading, 'bpmn:SubProcess')).toEqual(['post']);
  });
});

// ai(…) is gone in 0.17; its replacement reads an extraction through `?.` and
// gives it a fallback with `??`, so the extraction is not a statement of its own.
describe('an extraction written inside an expression', () => {
  const program = `crm = connect \`@lf/attio\` using acme_main

node Headline: "a headline" {
  text: <text> "the headline"
}

function Go(run: <manual-[:Invocations]->>) {
  co = only(crm-[c:Companies WHERE c.Name == run.Text]->)
  if (co == null) { fail("no company") }
  title = extractOne([co.Name], Headline)?.text ?? "n/a"
  write co-[:Notes]-> { Title: extractOne([co.Name], Headline)?.text ?? title, Content: "x" }
}

listen to manual-[:Invocations]-> fire Go
`;

  it('is drawn as an AI step before the step that uses it, once for each place it is written', async () => {
    const { reading, steps } = await renderImporting(program, undefined);
    expect(names(reading, 'bpmn:ServiceTask')).toEqual([
      'Read Attio Companies\n→ co',
      'Extract Headline (AI)\n→ title',
      'Extract Headline (AI)',
      'Write Attio Notes',
    ]);
    expect(steps.filter((step) => step.title.startsWith('Extract Headline'))).toHaveLength(2);
  });
});
