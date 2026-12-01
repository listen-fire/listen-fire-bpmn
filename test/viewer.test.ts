// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';

import { styleDiagram, type BpmnViewer } from '../src/viewer.js';

interface Element {
  id: string;
  type: string;
  businessObject?: { $attrs?: Record<string, string> };
  source?: Element;
  target?: Element;
}

function fakeViewer(elements: Element[]) {
  const added: Array<{ id: string; type: string; position: object; className: string }> = [];
  const container = document.createElement('div');
  const viewer = {
    get: (service: string) => {
      switch (service) {
        case 'elementRegistry':
          return { forEach: (visit: (element: Element) => void) => elements.forEach(visit) };
        case 'canvas':
          return { addMarker: () => undefined, getContainer: () => container };
        case 'overlays':
          return {
            add: (id: string, type: string, overlay: { position: object; html: HTMLElement }) =>
              added.push({ id, type, position: overlay.position, className: overlay.html.className }),
          };
        default:
          throw new Error(service);
      }
    },
  } as unknown as BpmnViewer;
  return { viewer, added };
}

const pool = (id: string, icon: string): Element => ({ id, type: 'bpmn:Participant', businessObject: { $attrs: { 'lf:kind': 'system', 'lf:icon': icon } } });
const task: Element = { id: 'T1', type: 'bpmn:ServiceTask', businessObject: { $attrs: { 'lf:kind': 'write' } } };

describe('task icons', () => {
  it('puts the one system icon a task reaches in its top right corner', () => {
    const p1 = pool('P1', 'data:image/svg+xml,a');
    const { viewer, added } = fakeViewer([task, p1, { id: 'M1', type: 'bpmn:MessageFlow', source: task, target: p1 }]);
    styleDiagram(viewer);
    expect(added.filter((o) => o.id === 'T1')).toEqual([{ id: 'T1', type: 'lf-icon', position: { top: 6, right: 22 }, className: 'lf-icon lf-task-icon' }]);
  });

  it('puts none on a task that reaches two systems with icons', () => {
    const p1 = pool('P1', 'data:image/svg+xml,a');
    const p2 = pool('P2', 'data:image/svg+xml,b');
    const { viewer, added } = fakeViewer([
      task,
      p1,
      p2,
      { id: 'M1', type: 'bpmn:MessageFlow', source: task, target: p1 },
      { id: 'M2', type: 'bpmn:MessageFlow', source: p2, target: task },
    ]);
    styleDiagram(viewer);
    expect(added.filter((o) => o.id === 'T1')).toEqual([]);
  });
});
