// What the diagram draws, before it is laid out: one tree per process, in
// program order. listen-fire's control flow is structured (no loops but
// collections, no jumps), so a tree of sequences, branches and scopes is
// enough; layout and XML are both a walk over it.

/** A system the program connects to (`gh = connect \`@lf/github\` using …`). */
export interface System {
  binding: string;
  /** The adapter, as the story analysis names it (`github`). */
  adapter: string;
  /** What the diagram calls it: the vocabulary's name ("GitHub"), with the
   *  binding added when two connections share an adapter ("Slack (ops)"). */
  display: string;
  icon?: string;
  /** The sentence its module declares for a listen on it, when one renders. */
  startPhrase?: string;
}

/** What makes two systems one pool: files that each connect a system name
 *  their bindings for themselves, so the binding alone cannot say. */
export function systemKey(system: System): string {
  return `${system.adapter}\u0000${system.display}`;
}

/** A step's reach into a connected system, drawn as a message flow labelled
 *  "reads Channels" or "writes Messages". */
export interface Touch {
  system: System;
  direction: 'read' | 'write';
  /** The edges walked or written along, as the program names them. */
  what: string;
}

/** The kind of step, for its colour: written into the file as BPMN in Color
 *  and as `lf:kind`, which the viewer stylesheet keys on. */
export type Look = 'ai' | 'read' | 'write' | 'decision' | 'failure' | 'plain';

export type TaskKind = 'service' | 'user' | 'call' | 'unmapped';

/** Where a step was written: its lines and the statement's text. A step
 *  without one (a synthetic "Done") has no fact sheet. */
export interface Origin {
  lines: { start: number; end: number };
  source: string;
  /** The import path of the file it was written in; absent for the
   *  program's own file. */
  file?: string;
}

/** How a write's field line lands: `:`, `?:`, `+:`, `+?:`. */
export type FieldMode = 'replace' | 'fill' | 'append' | 'append-missing';

export interface FieldSet {
  field: string;
  /** The value as written. */
  value: string;
  mode: FieldMode;
  /** The record a `...e` spread writes every field of. */
  from?: string;
}

/** A shaped value a step reads, whose own statement is not drawn. */
export interface Use {
  name: string;
  /** The folded assignment as the program writes it. */
  source: string;
  /** The reads the value was built from, traced back through the folded
   *  values it is made of, named as read steps name what they read
   *  ("Evertrace Signals"). Absent when no read feeds it. */
  from?: string[];
}

export interface TaskStep {
  kind: 'task';
  task: TaskKind;
  name: string;
  /** The name the program binds this step's result to, drawn as "→ result". */
  result?: string;
  look: Look;
  doc: string[];
  touches: Touch[];
  /** The process a call activity calls. */
  calls?: string;
  at?: Origin;
  /** A write's field lines, in order. */
  sets?: FieldSet[];
  /** An AI extraction's fields, with their types as written. */
  extracts?: Array<{ field: string; type?: string }>;
  uses?: Use[];
}

export type Trigger =
  /** `key` tells apart messages that share a name; it defaults to the name. */
  | { kind: 'message'; message: string; key?: string }
  | { kind: 'timer'; isoDuration: string }
  | { kind: 'condition'; condition: string };

export interface WaitStep {
  kind: 'wait';
  trigger: Trigger;
  name: string;
  result?: string;
  doc: string[];
  /** The system whose arrival ends the wait, when there is one. */
  touches: Touch[];
  at?: Origin;
  uses?: Use[];
}

export interface EndStep {
  kind: 'end';
  /** `none` ends its own path; `terminate` ends its whole scope (a race arm
   *  finishing first); `error` ends the run (`fail`). */
  end: 'none' | 'terminate' | 'error';
  name: string;
  /** An error end's error: the failure message as written. */
  error?: string;
  doc: string[];
  at?: Origin;
}

export interface ChoiceArm {
  /** The condition as the program writes it: the flow's condition expression. */
  condition: string;
  /** What the flow is labelled: the condition, or the null rule's words. */
  label: string;
  flow: Flow;
}

export interface ChoiceStep {
  kind: 'choice';
  arms: ChoiceArm[];
  /** The `else` arm. Absent: the gateway's default flow carries straight on. */
  otherwise?: Flow;
  doc: string[];
  at?: Origin;
  uses?: Use[];
}

/** `all(f, g)`: a parallel split and join. */
export interface AllStep {
  kind: 'all';
  arms: Flow[];
  doc: string[];
  at?: Origin;
}

/** `race(…)` whose arms are each one wait: an event-based gateway. */
export interface FirstEventStep {
  kind: 'firstEvent';
  arms: Array<{ wait: WaitStep; result?: string }>;
  doc: string[];
  at?: Origin;
}

/** A subprocess: a traversal block, a `map`, a race of several steps, or an
 *  `all` arm that returns early. */
export interface ScopeStep {
  kind: 'scope';
  name: string;
  result?: string;
  doc: string[];
  touches: Touch[];
  repeat?: { sequential: boolean };
  flow: Flow;
  at?: Origin;
  uses?: Use[];
}

/** One argument of a fire: the value as written, and the parameter of the
 *  fired function it lands in (absent past the function's last parameter). */
export interface FireArgument {
  value: string;
  parameter?: string;
}

/** What a fire's fact sheet and documentation say it does. */
export const fireNote = (callee: string, options: { ofItself: boolean }): string =>
  options.ofItself
    ? `Starts another run of this same function, \`${callee}\`; this run carries on without waiting for it.`
    : `Starts a new run of \`${callee}\`; this run carries on without waiting for it.`;

/** `fire Name(…)`: a message throw event. The firing run carries straight on;
 *  the function it starts is its own process, joined by a message flow. */
export interface FireStep {
  kind: 'fire';
  name: string;
  /** The function fired, as the program names it. */
  callee: string;
  /** The process the fire starts; absent when that function is not drawn
   *  (an imported file the snapshot does not give) or is the function the
   *  fire is in, leaving the event alone. */
  fires?: string;
  /** The message the throw event and the fired process's start both carry. */
  message: string;
  /** Keeps the message of a same named function of another file apart. */
  messageKey: string;
  /** The sentence the fact sheet and documentation say. */
  note: string;
  arguments: FireArgument[];
  doc: string[];
  at?: Origin;
  uses?: Use[];
}

export type Step = TaskStep | WaitStep | EndStep | ChoiceStep | AllStep | FirstEventStep | ScopeStep | FireStep;

export type Flow = Step[];

export type Start =
  | { kind: 'timer'; name: string; result?: string; cycle?: string; doc: string[]; at?: Origin }
  | { kind: 'none'; name: string; result?: string; doc: string[]; at?: Origin }
  | { kind: 'message'; name: string; result?: string; message: string; touch?: Touch; doc: string[]; at?: Origin }
  /** A function only ever started by a `fire`: nothing waits for its run. */
  | { kind: 'fired'; name: string; result?: string; message: string; messageKey: string; doc: string[]; at?: Origin };

export interface ProcessFlow {
  id: string;
  name: string;
  doc: string[];
  starts: Start[];
  flow: Flow;
}

export interface Diagram {
  processes: ProcessFlow[];
  systems: System[];
  warnings: string[];
}

/** Whether no path through `flow` reaches its end (each path ended at an
 *  end event). */
export function flowEnds(flow: Flow): boolean {
  return flow.some(stepEnds);
}

export function stepEnds(step: Step): boolean {
  switch (step.kind) {
    case 'end':
      return true;
    case 'choice':
      return step.otherwise !== undefined && flowEnds(step.otherwise) && step.arms.every((arm) => flowEnds(arm.flow));
    case 'all':
      return step.arms.length > 0 && step.arms.every(flowEnds);
    case 'task':
    case 'wait':
    case 'firstEvent':
    case 'scope':
    case 'fire':
      return false;
    default:
      return unreachable(step);
  }
}

/** Whether `flow` only reshapes data: it ends, or branches, among paths that
 *  end quietly, and does no work a process reader would map (a read, a write,
 *  a wait, a failure, a fire). A loop with such a body adds nothing to the picture. */
export function reshapesOnly(flow: Flow): boolean {
  return flow.every(stepReshapesOnly);
}

function stepReshapesOnly(step: Step): boolean {
  switch (step.kind) {
    case 'end':
      return step.end !== 'error';
    case 'choice':
      return step.arms.every((arm) => reshapesOnly(arm.flow)) && (step.otherwise === undefined || reshapesOnly(step.otherwise));
    case 'all':
      return step.arms.every(reshapesOnly);
    case 'scope':
      return step.touches.length === 0 && reshapesOnly(step.flow);
    case 'task':
    case 'wait':
    case 'firstEvent':
    case 'fire':
      return false;
    default:
      return unreachable(step);
  }
}

/** `flow` without its final `return` (or the synthetic "Done"), which only
 *  finishes it. */
export function beforeClosingEnd(flow: Flow): Flow {
  const last = flow.at(-1);
  return last?.kind === 'end' && last.end === 'none' ? flow.slice(0, -1) : flow;
}

/** The one step `flow` draws before it finishes, when it draws one. */
export function soleStep(flow: Flow): Step | undefined {
  const body = beforeClosingEnd(flow);
  return body.length === 1 ? body[0] : undefined;
}

/** A step's name as drawn: its result on a line of its own. */
export function withResult(name: string, result: string | undefined): string {
  return result === undefined ? name : `${name}\n→ ${result}`;
}

export function unreachable(value: never): never {
  throw new Error(`unhandled case: ${JSON.stringify(value)}`);
}
