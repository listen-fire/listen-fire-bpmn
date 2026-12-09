import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { BpmnModdle, type ModdleElement } from 'bpmn-moddle';
import { initParser, storyAnalysisInRust, type CatalogSnapshot } from '@listen-fire/movement-lang';
import { describe, expect, it } from 'vitest';

import { renderProgram, type RenderInput } from '../src/render.js';
import { readBack, type Reading } from './check.js';

const PIN = '0.16.1';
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
      { name: 'starts a run', from: 'Fire Decide', to: 'Fired' },
    ]);
  });

  it('a function that fires itself is drawn once, and its flow points back at its own start', async () => {
    const { reading, warnings } = await render('fire_itself');
    expect(warnings).toEqual([]);
    expect(shown(reading)).toEqual({ clean: [] });
    expect(reading.participants).toEqual(['Poll']);
    expect(reading.messageFlows).toEqual([{ name: 'starts a run', from: 'Fire Poll', to: 'Poll' }]);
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
    expect(warnings).toEqual([
      expect.stringMatching(/^line 2: no BPMN mapping yet for a fire of `Decide`/),
      'function `Decide` is never started by a listen, a call or a fire; not drawn',
    ]);
    expect(reading.messageFlows).toEqual([]);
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

  async function read(name: string) {
    const { xml } = await render(name);
    const { rootElement, elementsById } = await new BpmnModdle().fromXML(xml);
    const collaboration = many(rootElement, 'rootElements').find((root) => root.$type === 'bpmn:Collaboration');
    if (collaboration === undefined) throw new Error('no collaboration');
    const planeElements = many(one(many(rootElement, 'diagrams')[0] ?? rootElement, 'plane'), 'planeElement');
    return { flows: many(collaboration, 'messageFlows'), elementsById, planeElements };
  }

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
    const boundsOf = (element: ModdleElement) => {
      const shape = planeElements.find((candidate) => candidate.$type === 'bpmndi:BPMNShape' && candidate.bpmnElement === element);
      if (shape === undefined) throw new Error(`${element.id} is not drawn`);
      const bounds = one(shape, 'bounds');
      return { x: num(bounds, 'x'), y: num(bounds, 'y'), width: num(bounds, 'width'), height: num(bounds, 'height') };
    };
    for (const flow of flows) {
      const edge = planeElements.find((candidate) => candidate.$type === 'bpmndi:BPMNEdge' && candidate.bpmnElement === flow);
      if (edge === undefined) throw new Error(`${flow.id} has no edge`);
      const points = many(edge, 'waypoint').map((point) => ({ x: num(point, 'x'), y: num(point, 'y') }));
      for (const [index, point] of points.entries()) {
        const next = points[index + 1];
        if (next !== undefined) expect(point.x === next.x || point.y === next.y).toBe(true);
      }
      const source = boundsOf(one(flow, 'sourceRef'));
      const target = boundsOf(one(flow, 'targetRef'));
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
