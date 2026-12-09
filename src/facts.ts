// A plain fact sheet per drawn step, beside the XML rather than inside it: a
// host shows a selected step's fields without reading them back out of the
// documentation text. Every value is the program's own text or the analysis's
// own fact, keyed by the id the element carries in the XML.

import type { FieldMode, FieldSet, FireArgument, Look, Origin, Touch, Use } from './flow.js';

export type { FieldMode };

/** What a fire does: it starts a run of its own and its caller carries on. */
export interface FireFacts {
  /** The function started. */
  function: string;
  /** The arguments as written, each with the parameter it lands in. */
  arguments: FireArgument[];
  /** The sentence saying the new run starts and this one does not wait. */
  note: string;
}

export interface StepFacts {
  /** The element's id in the XML. */
  id: string;
  kind: Look;
  /** The step's name as drawn, without its result line. */
  title: string;
  /** The name the program binds the step's result to. */
  result?: string;
  lines: { start: number; end: number };
  /** The import path of the file the step was written in; absent for the
   *  program's own file. */
  file?: string;
  /** The statement as written. */
  source: string;
  /** The one system the step reads or writes, when it reaches exactly one. */
  system?: { name: string; icon?: string };
  sets?: FieldSet[];
  extracts?: Array<{ field: string; type?: string }>;
  /** The shaped values the step reads, with the statements that built them. */
  uses?: Use[];
  /** A decision's conditions, as written. */
  branches?: string[];
  /** A fire's function and arguments. */
  fires?: FireFacts;
}

export interface FactsInput {
  id: string;
  kind: Look;
  title: string;
  result?: string;
  at: Origin;
  touches: readonly Touch[];
  sets?: FieldSet[];
  extracts?: Array<{ field: string; type?: string }>;
  uses?: Use[];
  branches?: string[];
  fires?: FireFacts;
}

export function factsOf(input: FactsInput): StepFacts {
  const systems = new Map(input.touches.map((touch) => [touch.system.binding, touch.system]));
  const [system] = systems.values();
  return {
    id: input.id,
    kind: input.kind,
    title: input.title,
    ...(input.result === undefined ? {} : { result: input.result }),
    lines: input.at.lines,
    ...(input.at.file === undefined ? {} : { file: input.at.file }),
    source: input.at.source,
    ...(systems.size === 1 && system !== undefined ? { system: { name: system.display, ...(system.icon === undefined ? {} : { icon: system.icon }) } } : {}),
    ...(input.sets === undefined ? {} : { sets: input.sets }),
    ...(input.extracts === undefined ? {} : { extracts: input.extracts }),
    ...(input.uses === undefined ? {} : { uses: input.uses }),
    ...(input.branches === undefined ? {} : { branches: input.branches }),
    ...(input.fires === undefined ? {} : { fires: input.fires }),
  };
}
