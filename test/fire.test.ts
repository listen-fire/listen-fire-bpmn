import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { BpmnModdle, type ModdleElement } from 'bpmn-moddle';
import { initParser, storyAnalysisInRust, type CatalogSnapshot } from '@listen-fire/movement-lang';
import { describe, expect, it } from 'vitest';

import { renderProgram, type RenderInput } from '../src/render.js';
import { readBack, type Reading } from './check.js';

const PIN = '0.17.0';
const fixtures = join(import.meta.dirname, 'fixtures');

async function handbook(): Promise<CatalogSnapshot> {
  const parsed: CatalogSnapshot = JSON.parse(await readFile(join(fixtures, 'catalogs', 'handbook.json'), 'utf8'));
  return parsed;
}

async function renderSource(source: string, adjust: (analysis: RenderInput['analysis']) => RenderInput['analysis'] = (analysis) => analysis) {
  await initParser();
  const analysis = adjust(storyAnalysisInRust(source, await handbook(), { languageVersion: PIN }));
  const rendering = await renderProgram(source, { analysis, languageVersion: PIN, fileName: 'fire.mvt' });
  if (!rendering.ok) throw new Error(`does not check: ${JSON.stringify(rendering.diagnostics)}`);
  return { ...rendering, reading: await readBack(rendering.xml) };
}

const render = async (name: string) => renderSource(await readFile(join(fixtures, `${name}.mvt`), 'utf8'));

const names = (reading: Reading, type: string) => reading.nodes.filter((node) => node.type === type).map((node) => node.name);

const processBodies = (xml: string) =>
  new Map([...xml.matchAll(/<bpmn:process id="([^"]+)" name="([^"]+)"[^>]*>([\s\S]*?)<\/bpmn:process>/g)].map(([, , name, body]) => [name ?? '', body ?? '']));

const shown = (reading: Reading) => ({ clean: [...reading.warnings, ...reading.orphans, ...reading.undrawn, ...reading.overlaps, ...reading.labelClashes] });

const isElement = (value: unknown): value is ModdleElement => typeof value === 'object' && value !== null && '$type' in value;
const many = (element: ModdleElement, property: string): ModdleElement[] => {
  const value = element[property];
  return Array.isArray(value) ? value.filter(isElement) : [];
};
const one = (element: ModdleElement, property: string): ModdleElement => {
  const value = element[property];
  if (!isElement(value)) throw new Error(`${element.$type} has no ${property}`);
  return value;
};
const num = (element: ModdleElement, property: string): number => {
  const value = element[property];
  if (typeof value !== 'number') throw new Error(`${element.$type} has no number ${property}`);
  return value;
};


async function collaboration(xml: string) {
  const { rootElement, elementsById } = await new BpmnModdle().fromXML(xml);
  const root = many(rootElement, 'rootElements').find((candidate) => candidate.$type === 'bpmn:Collaboration');
  if (root === undefined) throw new Error('no collaboration');
  const planeElements = many(one(many(rootElement, 'diagrams')[0] ?? rootElement, 'plane'), 'planeElement');
  return { flows: many(root, 'messageFlows'), elementsById, planeElements };
}

const edgeOf = (planeElements: ModdleElement[], flow: ModdleElement): ModdleElement => {
  const edge = planeElements.find((candidate) => candidate.$type === 'bpmndi:BPMNEdge' && candidate.bpmnElement === flow);
  if (edge === undefined) throw new Error(`${flow.id} has no edge`);
  return edge;
};

const waypointsOf = (planeElements: ModdleElement[], flow: ModdleElement) =>
  many(edgeOf(planeElements, flow), 'waypoint').map((point) => ({ x: num(point, 'x'), y: num(point, 'y') }));

const lastWaypoint = (planeElements: ModdleElement[], flow: ModdleElement) => {
  const last = waypointsOf(planeElements, flow).at(-1);
  if (last === undefined) throw new Error('no waypoints');
  return last;
};

const boundsOf = (planeElements: ModdleElement[], element: ModdleElement) => {
  const shape = planeElements.find((candidate) => candidate.$type === 'bpmndi:BPMNShape' && candidate.bpmnElement === element);
  if (shape === undefined) throw new Error(`${element.id} is not drawn`);
  const bounds = one(shape, 'bounds');
  return { x: num(bounds, 'x'), y: num(bounds, 'y'), width: num(bounds, 'width'), height: num(bounds, 'height') };
};

describe('fire', () => {
  it('a fire is a message throw event; the fired function is a process of its own, joined by one message flow', async () => {
    const { reading, xml, warnings } = await render('fire_intake');
    expect(warnings).toEqual([]);
    expect(shown(reading)).toEqual({ clean: [] });
    expect(reading.participants).toEqual(['Intake', 'Decide']);
    expect(names(reading, 'bpmn:IntermediateThrowEvent')).toEqual(['Fire Decide']);
    expect(names(reading, 'bpmn:CallActivity')).toEqual([]);
    const bodies = processBodies(xml);
    expect(bodies.get('Decide')).toContain('<bpmn:startEvent id="StartEvent_2" name="Fired"');
    expect(bodies.get('Decide')).toContain('<bpmn:messageEventDefinition');
    expect(reading.messageFlows).toEqual([{ name: 'starts a run', from: 'Fire Decide', to: 'Fired' }]);
  });

  it('the firing run carries straight on: the throw event leads to its function\'s end', async () => {
    const { xml } = await render('fire_intake');
    const intake = processBodies(xml).get('Intake') ?? '';
    expect(intake).toMatch(/<bpmn:intermediateThrowEvent id="[^"]+" name="Fire Decide"/);
    expect(intake).toMatch(/<bpmn:endEvent id="[^"]+" name="Done"/);
    expect(intake.match(/<bpmn:sequenceFlow /g)).toHaveLength(2);
  });

  it('a chain of three draws each function once, with a message flow per fire', async () => {
    const { reading, warnings } = await render('fire_chain');
    expect(warnings).toEqual([]);
    expect(shown(reading)).toEqual({ clean: [] });
    expect(reading.participants).toEqual(['A', 'B', 'C']);
    expect(names(reading, 'bpmn:StartEvent')).toEqual(['Started manually\n→ run', 'Fired', 'Fired']);
    expect(names(reading, 'bpmn:IntermediateThrowEvent')).toEqual(['Fire B', 'Fire C']);
    expect(reading.messageFlows).toEqual([
      { name: 'starts a run', from: 'Fire B', to: 'Fired' },
      { name: 'starts a run', from: 'Fire C', to: 'Fired' },
    ]);
  });

  it('a function a listen also starts keeps the listen\'s start, and the flow ends on its pool', async () => {
    const { reading, warnings } = await render('fire_and_listen');
    expect(warnings).toEqual([]);
    expect(shown(reading)).toEqual({ clean: [] });
    expect(reading.participants).toEqual(['Intake', 'Decide']);
    expect(names(reading, 'bpmn:StartEvent')).toEqual(['Started manually\n→ run', 'Started manually\n→ run']);
    expect(reading.messageFlows).toEqual([{ name: 'starts a run', from: 'Fire Decide', to: 'Decide' }]);
  });

  it('a function both called and fired keeps its Called start, and the flow ends on its pool', async () => {
    const { reading, warnings } = await render('fire_and_call');
    expect(warnings).toEqual([]);
    expect(shown(reading)).toEqual({ clean: [] });
    expect(reading.participants).toEqual(['Intake', 'Decide']);
    expect(names(reading, 'bpmn:StartEvent')).toEqual(['Started manually\n→ run', 'Called']);
    expect(names(reading, 'bpmn:CallActivity')).toEqual(['Decide']);
    expect(reading.messageFlows).toEqual([{ name: 'starts a run', from: 'Fire Decide', to: 'Decide' }]);
  });

  it('a function fired from several places is one process with one message flow per fire', async () => {
    const { reading, warnings } = await render('fire_from_two');
    expect(warnings).toEqual([]);
    expect(shown(reading)).toEqual({ clean: [] });
    expect(reading.participants).toEqual(['One', 'Two', 'Decide']);
    expect(names(reading, 'bpmn:StartEvent').filter((name) => name === 'Fired')).toHaveLength(1);
    expect(reading.messageFlows).toEqual([
      { name: 'starts a run', from: 'Fire Decide', to: 'Fired' },
      { name: '', from: 'Fire Decide', to: 'Fired' },
    ]);
  });

  it('a function that fires itself draws the throw event alone: a pool cannot send a message to itself', async () => {
    const { reading, warnings, steps } = await render('fire_itself');
    expect(warnings).toEqual([]);
    expect(shown(reading)).toEqual({ clean: [] });
    expect(reading.participants).toEqual(['Poll']);
    expect(names(reading, 'bpmn:IntermediateThrowEvent')).toEqual(['Fire Poll']);
    expect(reading.messageFlows).toEqual([]);
    const note = 'Starts another run of this same function, `Poll`; this run carries on without waiting for it.';
    expect(steps.find((step) => step.title === 'Fire Poll')?.fires?.note).toBe(note);
    expect(reading.nodes.find((node) => node.name === 'Fire Poll')?.documentation).toContain(note);
  });

  it('a function only its own fire reaches is not started by anything, so it is not drawn, and says so', async () => {
    const { reading, warnings } = await renderSource(`function Go(run: <manual-[:Invocations]->>) {
  await sleep(1d)
}

function Loop(text: <text>) {
  fire Loop(text)
}

listen to manual-[:Invocations]-> fire Go
`);
    expect(warnings).toEqual(['function `Loop` is never started by a listen, a call or a fire; not drawn']);
    expect(reading.participants).toEqual(['Go']);
  });

  it('several fires of one function share the last run into it and carry one label between them', async () => {
    const { reading, warnings, xml } = await render('fire_repeated');
    expect(warnings).toEqual([]);
    expect(shown(reading)).toEqual({ clean: [] });
    expect(reading.participants).toEqual(['A', 'B', 'C']);
    expect(reading.messageFlows).toHaveLength(4);
    expect(reading.messageFlows.filter((flow) => flow.name === 'starts a run')).toHaveLength(2);
    const { flows, planeElements } = await collaboration(xml);
    expect(new Set(flows.map((flow) => flow.id)).size).toBe(4);
    const targets = flows.map((flow) => one(flow, 'targetRef').id);
    expect(targets.filter((id) => id === targets[0])).toHaveLength(3);
    expect(flows.filter((flow) => targets[0] === one(flow, 'targetRef').id && flow.name === 'starts a run')).toHaveLength(1);
    for (const flow of flows) expect(waypointsOf(planeElements, flow).length).toBeGreaterThanOrEqual(2);
  });

  it('flows from different functions into one function share its last run and one label', async () => {
    const { reading, xml } = await render('fire_from_two');
    expect(shown(reading)).toEqual({ clean: [] });
    expect(reading.messageFlows.filter((flow) => flow.name === 'starts a run')).toHaveLength(1);
    const { flows, planeElements } = await collaboration(xml);
    expect(flows).toHaveLength(2);
    for (const flow of flows) expect(waypointsOf(planeElements, flow).length).toBeGreaterThanOrEqual(2);
  });

  it('a fired pool drawn above its firers keeps every coordinate off the negative side, and the flows end on its start', async () => {
    const { reading, xml } = await render('fire_above');
    expect(shown(reading)).toEqual({ clean: [] });
    expect(reading.participants).toEqual(['Decide', 'Intake', 'Third']);
    expect(reading.messageFlows.filter((flow) => flow.name === 'starts a run')).toHaveLength(1);
    expect(reading.messageFlows.map((flow) => [flow.from, flow.to])).toEqual([
      ['Fire Decide', 'Decide'],
      ['Fire Decide', 'Decide'],
    ]);
    const { rootElement } = await new BpmnModdle().fromXML(xml);
    const coordinates: Array<[string, number]> = [];
    const visit = (value: unknown): void => {
      if (!isElement(value)) return;
      if (value.$type === 'dc:Point' || value.$type === 'dc:Bounds') {
        for (const property of ['x', 'y']) coordinates.push([`${value.$type}.${property}`, num(value, property)]);
      }
      for (const child of Object.values(value)) {
        if (Array.isArray(child)) child.forEach(visit);
        else visit(child);
      }
    };
    for (const diagram of many(rootElement, 'diagrams')) visit(one(diagram, 'plane'));
    expect(coordinates.length).toBeGreaterThan(0);
    expect(coordinates.filter(([, value]) => value < 0)).toEqual([]);
    const { flows, planeElements } = await collaboration(xml);
    for (const flow of flows) expect(lastWaypoint(planeElements, flow).y).toBe(boundsOf(planeElements, one(flow, 'targetRef')).y);
  });

  it('a function called where the call only reshapes data, and fired, starts with "Fired", in either order', async () => {
    for (const name of ['fire_after_folded_call', 'fire_before_folded_call']) {
      const { reading, warnings } = await render(name);
      expect(warnings).toEqual([]);
      expect(reading.participants).toEqual(['Intake', 'Shape']);
      expect(names(reading, 'bpmn:StartEvent')).toEqual(['Started manually\n→ run', 'Fired']);
      expect(reading.messageFlows).toEqual([{ name: 'starts a run', from: 'Fire Shape', to: 'Fired' }]);
    }
  });

  it('a fire in an if arm and a fire in a loop each send their flow from their own throw event', async () => {
    const arm = await renderSource(`function Go(run: <manual-[:Invocations]->>) {
  if (run.Text == "x") {
    fire Work(run.Text)
  } else {
    await sleep(1h)
  }
}

function Work(text: <text>) {
  await sleep(1d)
}

listen to manual-[:Invocations]-> fire Go
`);
    expect(shown(arm.reading)).toEqual({ clean: [] });
    expect(arm.reading.messageFlows).toEqual([{ name: 'starts a run', from: 'Fire Work', to: 'Fired' }]);
    const loop = await render('fire_in_loop');
    expect(loop.reading.messageFlows).toEqual([{ name: 'starts a run', from: 'Fire Work', to: 'Fired' }]);
    for (const { xml } of [arm, loop]) {
      const { flows, planeElements } = await collaboration(xml);
      expect(flows).toHaveLength(1);
      for (const flow of flows) {
        const source = one(flow, 'sourceRef');
        expect(source.$type).toBe('bpmn:IntermediateThrowEvent');
        const points = waypointsOf(planeElements, flow);
        expect(points.length).toBeGreaterThanOrEqual(2);
        const box = boundsOf(planeElements, source);
        const first = points[0];
        expect(first?.x).toBeGreaterThanOrEqual(box.x);
        expect(first?.x).toBeLessThanOrEqual(box.x + box.width);
        expect([box.y, box.y + box.height]).toContain(first?.y);
      }
    }
    expect(loop.xml).toMatch(/<bpmn:subProcess[^>]*>[\s\S]*Fire Work[\s\S]*<\/bpmn:subProcess>/);
  });

  it('a loop whose only effect is a fire is drawn; a loop that only reshapes data is not', async () => {
    const { reading, warnings } = await render('fire_in_loop');
    expect(warnings).toEqual([]);
    expect(shown(reading)).toEqual({ clean: [] });
    expect(reading.participants).toEqual(['Fan', 'Reshape', 'Work']);
    expect(names(reading, 'bpmn:SubProcess')).toEqual(['For each ["a", "b"]']);
    expect(names(reading, 'bpmn:IntermediateThrowEvent')).toEqual(['Fire Work']);
  });

  it('a function that does nothing but fire is drawn when it is called', async () => {
    const { reading, warnings } = await renderSource(`function Start(run: <manual-[:Invocations]->>) {
  Relay(run.Text)
}

function Relay(text: <text>) {
  fire Work(text)
}

function Work(text: <text>) {
  await sleep(1d)
}

listen to manual-[:Invocations]-> fire Start
`);
    expect(warnings).toEqual([]);
    expect(reading.participants).toEqual(['Start', 'Relay', 'Work']);
    expect(names(reading, 'bpmn:CallActivity')).toEqual(['Relay']);
  });

  it('says a function nothing starts is not drawn, and a fired one is not that', async () => {
    const { reading, warnings } = await renderSource(`function Go(run: <manual-[:Invocations]->>) {
  fire Fired(run.Text)
}

function Fired(text: <text>) {
  await sleep(1d)
}

function Lost(text: <text>) {
  await sleep(1d)
}

listen to manual-[:Invocations]-> fire Go
`);
    expect(warnings).toEqual(['function `Lost` is never started by a listen, a call or a fire; not drawn']);
    expect(reading.participants).toEqual(['Go', 'Fired']);
  });

  it('gives a fire step its facts: the function, its arguments by parameter, and that it does not wait', async () => {
    const { steps } = await render('fire_intake');
    expect(steps.find((step) => step.title === 'Fire Decide')).toMatchObject({
      kind: 'plain',
      source: 'fire Decide(run.Text)',
      lines: { start: 2, end: 2 },
      fires: {
        function: 'Decide',
        arguments: [{ value: 'run.Text', parameter: 'text' }],
        note: 'Starts a new run of `Decide`; this run carries on without waiting for it.',
      },
    });
  });

  it('draws an "Unmapped" task and warns when the analysis has no node for the fire, and does not throw', async () => {
    const { reading, warnings } = await renderSource(await readFile(join(fixtures, 'fire_intake.mvt'), 'utf8'), (analysis) => ({
      ...analysis,
      nodes: analysis.nodes.filter((node) => node.kind !== 'fire'),
    }));
    expect(names(reading, 'bpmn:Task')).toEqual(['Unmapped: a fire of `Decide`, which the story analysis does not describe']);
    expect(warnings).toEqual([expect.stringMatching(/^line 2: no BPMN mapping yet for a fire of `Decide`/)]);
    expect(reading.participants).toEqual(['Intake', 'Decide']);
    expect(reading.messageFlows).toEqual([]);
  });

  it('keeps the effects of a fire\'s arguments when the fire itself is unmapped', async () => {
    const { reading } = await renderSource(
      `function Intake(run: <manual-[:Invocations]->>) {
  fire Decide(Wait(run.Text))
}

function Wait(text: <text>) {
  await sleep(1h)
}

function Decide(text: <text>) {
  await sleep(1d)
}

listen to manual-[:Invocations]-> fire Intake
`,
      (analysis) => ({ ...analysis, nodes: analysis.nodes.filter((node) => node.kind !== 'fire') }),
    );
    expect(names(reading, 'bpmn:CallActivity')).toEqual(['Wait']);
    expect(reading.participants).toEqual(['Intake', 'Wait', 'Decide']);
  });

  it('gives same named functions of two files a message each', async () => {
    const source = `import { Decide } from "lib/a"
import { Decide as Other } from "lib/b"

function Go(run: <manual-[:Invocations]->>) {
  fire Decide(run.Text)
  fire Other(run.Text)
}

listen to manual-[:Invocations]-> fire Go
`;
    const body = 'export function Decide(text: <text>) {\n  await sleep(1d)\n}\n';
    await initParser();
    const base = await handbook();
    const snapshot: CatalogSnapshot = { ...base, files: { ...base.files, 'lib/a': { source: body }, 'lib/b': { source: body } } };
    const analysis = storyAnalysisInRust(source, snapshot, { languageVersion: PIN });
    const drawn = await renderProgram(source, { analysis, languageVersion: PIN, fileName: 'root.mvt', snapshot });
    if (!drawn.ok) throw new Error(JSON.stringify(drawn.diagnostics));
    expect(drawn.xml.match(/<bpmn:message id="[^"]+" name="Fire Decide"/g)).toHaveLength(2);
  });

  it('draws a fire of an imported function it cannot read as the throw event alone, with one warning', async () => {
    const source = `import { Decide } from "lib/decide"

function Go(run: <manual-[:Invocations]->>) {
  fire Decide(run.Text)
  fire Decide(run.Text)
}

listen to manual-[:Invocations]-> fire Go
`;
    const library = { files: { 'lib/decide': { source: 'export function Decide(text: <text>) {\n  await sleep(1d)\n}\n' } } };
    await initParser();
    const base = await handbook();
    const snapshot: CatalogSnapshot = { ...base, files: { ...base.files, ...library.files } };
    const analysis = storyAnalysisInRust(source, snapshot, { languageVersion: PIN });
    // No snapshot is given to draw with: the library cannot be read.
    const rendering = await renderProgram(source, { analysis, languageVersion: PIN, fileName: 'root.mvt' });
    if (!rendering.ok) throw new Error(JSON.stringify(rendering.diagnostics));
    const reading = await readBack(rendering.xml);
    expect(names(reading, 'bpmn:IntermediateThrowEvent')).toEqual(['Fire Decide', 'Fire Decide']);
    expect(reading.participants).toEqual(['Go']);
    expect(reading.messageFlows).toEqual([]);
    expect(rendering.warnings).toHaveLength(1);
    expect(rendering.warnings[0]).toContain('`lib/decide` is imported, but no catalog snapshot was given');

    const drawn = await renderProgram(source, { analysis, languageVersion: PIN, fileName: 'root.mvt', snapshot });
    if (!drawn.ok) throw new Error(JSON.stringify(drawn.diagnostics));
    const drawnReading = await readBack(drawn.xml);
    expect(drawn.warnings).toEqual([]);
    expect(drawnReading.participants).toEqual(['Go', 'Decide']);
    expect(drawnReading.messageFlows).toHaveLength(2);
  });
});

describe('the collaboration of a fire', () => {
  const read = async (name: string) => collaboration((await render(name)).xml);

  it('is well formed: every message flow joins ids that exist, and has an edge with waypoints', async () => {
    const { flows, elementsById, planeElements } = await read('fire_chain');
    expect(flows).toHaveLength(2);
    for (const flow of flows) {
      expect(elementsById[one(flow, 'sourceRef').id ?? '']).toBeDefined();
      expect(elementsById[one(flow, 'targetRef').id ?? '']).toBeDefined();
      const edge = planeElements.find((candidate) => candidate.$type === 'bpmndi:BPMNEdge' && candidate.bpmnElement === flow);
      expect(edge === undefined ? 0 : many(edge, 'waypoint').length).toBeGreaterThanOrEqual(2);
    }
  });

  it('draws each flow in right angles, from its source shape to its target shape', async () => {
    const { flows, planeElements } = await read('fire_chain');
    for (const flow of flows) {
      const edge = planeElements.find((candidate) => candidate.$type === 'bpmndi:BPMNEdge' && candidate.bpmnElement === flow);
      if (edge === undefined) throw new Error(`${flow.id} has no edge`);
      const points = many(edge, 'waypoint').map((point) => ({ x: num(point, 'x'), y: num(point, 'y') }));
      for (const [index, point] of points.entries()) {
        const next = points[index + 1];
        if (next !== undefined) expect(point.x === next.x || point.y === next.y).toBe(true);
      }
      const source = boundsOf(planeElements, one(flow, 'sourceRef'));
      const target = boundsOf(planeElements, one(flow, 'targetRef'));
      const first = points[0];
      const last = points.at(-1);
      if (first === undefined || last === undefined) throw new Error('no waypoints');
      expect(first.x).toBeGreaterThanOrEqual(source.x);
      expect(first.x).toBeLessThanOrEqual(source.x + source.width);
      expect([source.y, source.y + source.height]).toContain(first.y);
      expect(last.x).toBeGreaterThanOrEqual(target.x);
      expect(last.x).toBeLessThanOrEqual(target.x + target.width);
      expect(last.y).toBe(target.y);
    }
  });
});
