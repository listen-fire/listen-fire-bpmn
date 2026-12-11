// The mapping: a checked program to the diagram's tree (flow.ts). One process
// per function a `listen` fires, plus one per function those call, in this
// file or in a file it imports (read from the catalog snapshot). The parse
// tree gives the order and nesting of statements and the text of conditions;
// the story analysis gives which system each step reads or writes, what each
// listen and wait is on, and which calls are calls of functions.
// Expressions and plain assignments fold into the steps that use them.

import {
  RustCheckRefused,
  constructionAsCall,
  diagnosticSeverity,
  parseProgram,
  storyAnalysisInRust,
  treeOfSlot,
  writtenArms,
  type ArmExpression,
  type AwaitExpression,
  type CallArg,
  type CallStatement,
  type CatalogSnapshot,
  type ClosureExpression,
  type CollectionOpExpression,
  type CombinatorExpression,
  type ExprSlot,
  type Expression,
  type ExtractCallExpression,
  type ExtractExpression,
  type FireStatement,
  type IfStatement,
  type LanguageVersion,
  type LinkExpression,
  type ListenDeclaration,
  type MExpr,
  type MatchExpression,
  type MovementDeclaration,
  type PathRoot,
  type Program,
  type RValue,
  type Span,
  type Statement,
  type StoryAnalysis,
  type StoryExtractNode,
  type StoryWalk,
  type TraversalBlock,
  type WriteExpression,
} from '@listen-fire/movement-lang';

import { AnalysisIndex, aliasesOf, edgesOf, type Read } from './analysis.js';
import { describeDuration, isoDuration } from './durations.js';
import { emptyFacts, factsOfSlot, mergeFacts, type ExpressionFacts } from './expressions.js';
import {
  beforeClosingEnd,
  fireNote,
  flowEnds,
  reshapesOnly,
  soleStep,
  systemKey,
  unreachable,
  type Diagram,
  type EndStep,
  type FieldSet,
  type FireArgument,
  type FireStep,
  type Flow,
  type Origin,
  type FirstEventStep,
  type ProcessFlow,
  type ScopeStep,
  type Start,
  type Step,
  type System,
  type TaskStep,
  type Touch,
  type Use,
  type WaitStep,
} from './flow.js';
import { conditionLabel, joinWords, oneLine, shorten, templateLabel } from './labels.js';
import type { Vocabulary } from './vocabulary.js';

/** What the diagram keeps about a name: a closure bound to it, the
 *  assignment folded into the steps that read it, and the reads its value
 *  came from. */
interface Binding {
  closure?: ClosureExpression;
  folded?: string;
  /** A read step's labels ("GitHub Notifications") when one produced the
   *  value; for a folded value, those of the names it is made of. */
  from?: string[];
}

/** One file of the program: the root, or a file it imports. */
interface ProgramIndex {
  /** The import path; absent for the program's own file. */
  path?: string;
  source: string[];
  languageVersion: LanguageVersion;
  analysis: AnalysisIndex;
  functions: Map<string, MovementDeclaration>;
  fileScope: Map<string, Binding>;
  /** Each name imported from another file, as it is called here (its alias
   *  applied), to that file and the name it exports. */
  imports: Map<string, { path: string; name: string }>;
  drawing: Drawing;
  /** The drawing's warnings, so every file's steps say theirs in one list. */
  warnings: string[];
}

/** An imported file that cannot be drawn. Its own warning gives the detail;
 *  `why` is the reason a listen on one of its movements repeats in brief. */
interface Undrawable {
  why: 'which no catalog snapshot was given to read' | 'which the catalog snapshot does not hold' | 'which does not check';
}

/** What the files drawn into one diagram share. */
interface Drawing {
  /** Each function's process id, by `processKey`. */
  processIds: Map<string, string>;
  /** Functions reached by a call or a fire, still to be drawn. */
  calledQueue: Array<{ file: ProgramIndex; name: string; by: 'call' | 'fire' }>;
  /** The functions some drawn call activity calls, by `processKey`: a
   *  function that is also fired keeps the start a call gives it. */
  called: Set<string>;
  /** Each function's body as drawn, by `processKey`, lowered once: a call
   *  asks whether it only reshapes data before its process is drawn, and its
   *  warnings and the calls it queues must not repeat. `lowering` while its
   *  own body is being lowered, so a call of itself is work. */
  bodies: Map<string, Flow | 'lowering'>;
  warnings: string[];
  /** Each imported file read so far, by path, or why it cannot be drawn, so
   *  it is tried, and warned about, once. */
  files: Map<string, ProgramIndex | Undrawable>;
  /** What an imported file is read with: the root's own pin, snapshot and
   *  words. */
  input: LowerInput;
}

interface Context {
  index: ProgramIndex;
  scope: Map<string, Binding>;
  /** What `return` draws here: an end event, or a terminate end event in a
   *  race arm (the first arm to finish ends the race). */
  returns: 'none' | 'terminate';
  /** The function being lowered, by `processKey`. */
  within: string;
}

const COLLECTION_OPS = new Set(['map', 'filter', 'reduce', 'groupby', 'keyby', 'sort']);

export interface LowerInput {
  program: Program;
  source: string;
  analysis: AnalysisIndex;
  languageVersion: LanguageVersion;
  /** The words each imported file's systems are named with, as the root's are. */
  vocabulary: Vocabulary;
  /** Where imported files are read from; without it, a call of an imported
   *  movement is drawn as a call with no process. */
  snapshot?: CatalogSnapshot;
  /** The file's name, for the process documentation. */
  fileName?: string;
}

export function lowerProgram(input: LowerInput): Diagram {
  const drawing: Drawing = { processIds: new Map(), calledQueue: [], called: new Set(), bodies: new Map(), warnings: [], files: new Map(), input };
  const index = indexFile({ program: input.program, source: input.source, analysis: input.analysis }, drawing);
  const processes: ProcessFlow[] = [];
  // By `processKey`: a listen may fire a movement of an imported file.
  const fired = new Map<string, { file: ProgramIndex; fn: MovementDeclaration; starts: Start[] }>();
  for (const statement of input.program.statements) {
    if (statement.kind !== 'listen') continue;
    const target = functionNamed(statement.movement, index);
    const fn = target?.file.functions.get(target.name);
    if (target === undefined || fn === undefined) {
      const imported = index.imports.get(statement.movement);
      const why = imported === undefined ? 'which is not declared in this file' : `imported from \`${imported.path}\`, ${undrawnWhy(imported, index)}`;
      index.warnings.push(`listen fires \`${statement.movement}\`, ${why}; not drawn`);
      continue;
    }
    const key = processKey(target.file.path, target.name);
    const entry = fired.get(key) ?? { file: target.file, fn, starts: [] };
    entry.starts.push(startOf(statement, fn, index));
    fired.set(key, entry);
  }
  for (const { file, fn, starts } of fired.values()) processes.push(lowerFunction(fn, starts, file, file.path ?? input.fileName));
  const drawn = new Set(fired.keys());
  const reached: Array<{ key: string; process: ProcessFlow }> = [];
  for (let next = drawing.calledQueue.shift(); next !== undefined; next = drawing.calledQueue.shift()) {
    const fn = next.file.functions.get(next.name);
    const key = processKey(next.file.path, next.name);
    // A function only ever called to reshape data gets no process; a fire is
    // an effect, so a function it starts is always drawn.
    if (fn === undefined || drawn.has(key) || (next.by === 'call' && onlyReshapes(next))) continue;
    drawn.add(key);
    reached.push({ key, process: lowerFunction(fn, [], next.file, next.file.path ?? input.fileName) });
  }
  // Whether a call also reaches a function is only known once every body is
  // lowered, so the start is chosen after: a call's wins over a fire's.
  for (const { key, process } of reached) processes.push({ ...process, starts: [drawing.called.has(key) ? CALLED_START : firedStart(process)] });
  // An imported file's other movements are its own program's to draw. A
  // function only called to reshape data was reached, and rightly not drawn.
  for (const name of index.functions.keys()) {
    if (!drawing.bodies.has(processKey(undefined, name))) index.warnings.push(`function \`${name}\` is never started by a listen, a call or a fire; not drawn`);
  }
  const touched = new Map<string, System>();
  for (const process of processes) systemsTouched(process.flow, process.starts, touched);
  return { processes, systems: systemsOf(input.analysis.systems, touched), warnings: drawing.warnings };
}

const CALLED_START: Start = { kind: 'none', name: 'Called', doc: ['Started by a call from another function.'] };

function firedStart(process: ProcessFlow): Start {
  return { kind: 'fired', name: 'Fired', message: fireMessage(process.name), messageKey: fireMessageKey(process.id), doc: ['Started by a fire from another run, which does not wait for it.'] };
}

/** What a fire sends and the fired function's start receives. */
const fireMessage = (name: string): string => `Fire ${name}`;

/** Keyed by the fired process, so a same named function of another file has its own message. */
const fireMessageKey = (processId: string): string => `fire:${processId}`;

/** The root's systems, touched or not, then each system a drawn step of an
 *  imported file touches: one pool each, so a library that writes a system
 *  the root connects writes the same pool. A library's other connections
 *  serve movements this diagram does not draw. */
function systemsOf(root: System[], touched: Map<string, System>): System[] {
  const systems = new Map(root.map((system) => [systemKey(system), system]));
  for (const [key, system] of touched) if (!systems.has(key)) systems.set(key, system);
  return [...systems.values()];
}

function undrawnWhy(imported: { path: string; name: string }, index: ProgramIndex): string {
  const file = fileIndex(imported.path, index.drawing);
  return 'why' in file ? file.why : `which does not declare \`${imported.name}\``;
}

function processKey(path: string | undefined, name: string): string {
  return `${path ?? ''}\u0000${name}`;
}

function indexFile(file: { program: Program; source: string; analysis: AnalysisIndex; path?: string }, drawing: Drawing): ProgramIndex {
  const index: ProgramIndex = {
    ...(file.path === undefined ? {} : { path: file.path }),
    source: file.source.split('\n'),
    languageVersion: drawing.input.languageVersion,
    analysis: file.analysis,
    functions: new Map(),
    fileScope: new Map(),
    imports: new Map(),
    drawing,
    warnings: drawing.warnings,
  };
  for (const statement of file.program.statements) {
    if (statement.kind === 'movement') {
      index.functions.set(statement.name, statement);
      const id = file.path === undefined ? `Process_${slug(statement.name)}` : `Process_${slug(file.path)}_${slug(statement.name)}`;
      drawing.processIds.set(processKey(file.path, statement.name), id);
    } else if (statement.kind === 'import' && statement.source.kind === 'file') {
      for (const imported of statement.names) index.imports.set(imported.alias ?? imported.name, { path: statement.source.path, name: imported.name });
    } else if (statement.kind === 'assign' && statement.value.kind === 'closure') {
      index.fileScope.set(statement.name, { closure: statement.value.closure });
    } else if (statement.kind === 'assign' && statement.value.kind !== 'construct') {
      index.fileScope.set(statement.name, { folded: sourceOf(index, statement.span) });
    }
  }
  return index;
}

/** An imported file, read once from the snapshot and analysed under the
 *  root's pin, as the checker checked it. */
function fileIndex(path: string, drawing: Drawing): ProgramIndex | Undrawable {
  const known = drawing.files.get(path);
  if (known !== undefined) return known;
  const file = readImportedFile(path, drawing);
  drawing.files.set(path, file);
  return file;
}

function readImportedFile(path: string, drawing: Drawing): ProgramIndex | Undrawable {
  const { snapshot, vocabulary, languageVersion } = drawing.input;
  const opaque = 'its movements are drawn as calls without their processes';
  if (snapshot === undefined) {
    drawing.warnings.push(`\`${path}\` is imported, but no catalog snapshot was given to read it from; ${opaque}`);
    return { why: 'which no catalog snapshot was given to read' };
  }
  const saved = snapshot.files?.[path];
  if (saved === undefined) {
    drawing.warnings.push(`\`${path}\` is imported, but the catalog snapshot does not hold it; ${opaque}`);
    return { why: 'which the catalog snapshot does not hold' };
  }
  let analysis: StoryAnalysis;
  try {
    analysis = storyAnalysisInRust(saved.source, snapshot, { languageVersion });
  } catch (error) {
    if (!(error instanceof RustCheckRefused)) throw error;
    drawing.warnings.push(`\`${path}\` does not check (${error.message}); ${opaque}`);
    return { why: 'which does not check' };
  }
  const error = analysis.diagnostics.find((diagnostic) => diagnosticSeverity(diagnostic) === 'error');
  if (analysis.scopes.length === 0 || error !== undefined) {
    drawing.warnings.push(`\`${path}\` does not check${error === undefined ? '' : ` (${error.code} ${error.message})`}; ${opaque}`);
    return { why: 'which does not check' };
  }
  const program = parseProgram(saved.source, { languageVersion });
  return indexFile({ program, source: saved.source, analysis: new AnalysisIndex(analysis, vocabulary), path }, drawing);
}

// ── Starts ──

function startOf(listen: ListenDeclaration, fn: MovementDeclaration, index: ProgramIndex): Start {
  if (listen.path === undefined) {
    throw new Error(`line ${listen.span.start.line}: a settings listen reached the renderer; the checker refuses it from 0.13`);
  }
  const node = index.analysis.node('listen', listen.span);
  const walk = index.analysis.walkAt(listen.path.span);
  const edges = walk === undefined ? [] : edgesOf(walk.steps);
  const result = fn.params[0]?.name;
  const at = origin(index, listen.span);
  const doc = [at.source, ...(listen.alias === undefined ? [] : [`Listen lane: ${listen.alias}`])];
  switch (node?.adapterType) {
    case 'cron': {
      const schedule = scheduleOf(walk?.steps[0]);
      const zone = schedule.zone === undefined ? '' : ` (${schedule.zone})`;
      const name = schedule.cycle === undefined ? 'On schedule' : `On schedule ${schedule.cycle}${zone}`;
      return { kind: 'timer', name, result, doc, at, ...(schedule.cycle === undefined ? {} : { cycle: schedule.cycle }) };
    }
    case 'manual':
      return { kind: 'none', name: 'Started manually', result, doc, at };
    default: {
      const system = index.analysis.system(listen.instance);
      const what = edges.join(' › ');
      const where = system?.display ?? listen.instance;
      const touch: Touch | undefined = system === undefined ? undefined : { system, direction: 'read', what };
      return { kind: 'message', name: system?.startPhrase ?? `On ${where} ${what}`, result, message: `${where} ${what}`, doc, at, ...(touch === undefined ? {} : { touch }) };
    }
  }
}

/** A cron listen's schedule and zone, read from its hop's WHERE
 *  (`cron-[t:Ticks WHERE t.Schedule == "0 9 * * 1"]->`): each is an equality
 *  of the hop's field to a literal, alone or among others joined by `and`. */
function scheduleOf(step: StoryWalk['steps'][number] | undefined): { cycle?: string; zone?: string } {
  if (step?.type !== 'edge' || step.expressionFilter === undefined) return {};
  const equalities = new Map<string, string>();
  const visit = (expr: Expression): void => {
    if (expr.type === 'logical' && expr.op === 'and') expr.operands.forEach(visit);
    if (expr.type !== 'compare' || expr.op !== 'eq') return;
    equality(expr.left, expr.right);
    equality(expr.right, expr.left);
  };
  const equality = (field: Expression, value: Expression): void => {
    if ((field.type === 'edge_property' || field.type === 'property') && value.type === 'static' && typeof value.value === 'string') {
      equalities.set(field.propertyTypeId, value.value);
    }
  };
  visit(step.expressionFilter);
  const cycle = equalities.get('Schedule');
  const zone = equalities.get('Zone');
  return { ...(cycle === undefined ? {} : { cycle }), ...(zone === undefined ? {} : { zone }) };
}

function lowerFunction(fn: MovementDeclaration, starts: Start[], index: ProgramIndex, fileName: string | undefined): ProcessFlow {
  const body = bodyOf({ file: index, fn });
  if (body === 'lowering') throw new Error(`function \`${fn.name}\` is drawn while its own body is being lowered`);
  const flow = closed(body, 'Done');
  const touched = new Map<string, System>();
  systemsTouched(flow, starts, touched);
  const doc = [
    `Function \`${fn.name}\`${fileName === undefined ? '' : ` in ${fileName}`}, drawn by @listen-fire/bpmn from the checked program.`,
    touched.size > 0 ? `Connected systems it touches: ${[...touched.values()].map((system) => system.display).join(', ')}.` : 'It touches no connected system.',
    'Queries are carried as text, types are dropped, and expressions are folded into the steps that use them; the program is the authority.',
  ];
  return { id: index.drawing.processIds.get(processKey(index.path, fn.name)) ?? `Process_${slug(fn.name)}`, name: fn.name, doc, starts, flow };
}

function bodyOf(callee: { file: ProgramIndex; fn: MovementDeclaration }): Flow | 'lowering' {
  const { file, fn } = callee;
  const key = processKey(file.path, fn.name);
  const known = file.drawing.bodies.get(key);
  if (known !== undefined) return known;
  file.drawing.bodies.set(key, 'lowering');
  const flow = lowerBody(fn.body, { index: file, scope: new Map(file.fileScope), returns: 'none', within: key });
  file.drawing.bodies.set(key, flow);
  return flow;
}

/** The systems a process's starts and steps read or write, by `systemKey`. */
function systemsTouched(flow: Flow, starts: Start[], into: Map<string, System>): void {
  collectSystems(flow, into);
  for (const start of starts) if (start.kind === 'message' && start.touch !== undefined) touchSystem(start.touch, into);
}

function touchSystem(touch: Touch, into: Map<string, System>): void {
  into.set(systemKey(touch.system), touch.system);
}

function collectSystems(flow: Flow, into: Map<string, System>): void {
  for (const step of flow) {
    switch (step.kind) {
      case 'task':
      case 'wait':
        for (const touch of step.touches) touchSystem(touch, into);
        break;
      case 'scope':
        for (const touch of step.touches) touchSystem(touch, into);
        collectSystems(step.flow, into);
        break;
      case 'choice':
        for (const arm of step.arms) collectSystems(arm.flow, into);
        if (step.otherwise !== undefined) collectSystems(step.otherwise, into);
        break;
      case 'all':
        for (const arm of step.arms) collectSystems(arm, into);
        break;
      case 'firstEvent':
        for (const arm of step.arms) for (const touch of arm.wait.touches) touchSystem(touch, into);
        break;
      case 'end':
      case 'fire':
        break;
      default:
        unreachable(step);
    }
  }
}

// ── Bodies and statements ──

function lowerBody(statements: Statement[], ctx: Context): Flow {
  const flow: Flow = [];
  for (const [position, statement] of statements.entries()) {
    if (flowEnds(flow)) {
      const rest = statements.slice(position).filter((s) => !isDeclaration(s));
      if (rest.length > 0) {
        ctx.index.warnings.push(`${lineOf(ctx.index, statement.span)}: ${rest.length} statement(s) after a path that always ends are unreachable; not drawn`);
      }
      break;
    }
    flow.push(...lowerStatement(statement, ctx));
  }
  return flow;
}

function isDeclaration(statement: Statement): boolean {
  return statement.kind === 'import' || statement.kind === 'shape' || statement.kind === 'type';
}

function lowerStatement(statement: Statement, ctx: Context): Step[] {
  switch (statement.kind) {
    case 'import':
    case 'shape':
    case 'type':
      return [];
    case 'movement':
    case 'listen':
      return [unmapped(`${statement.kind} inside a function`, statement.span, ctx)];
    case 'assign':
      return lowerValue(statement.value, statement.name, statement.span, ctx);
    case 'write':
      return lowerWrite(statement.write, undefined, ctx);
    case 'match':
      return lowerMatch(statement.match, undefined, ctx);
    case 'call':
      return lowerCall(statement, undefined, statement.span, ctx);
    case 'fire':
      return lowerFire(statement, ctx);
    case 'block':
      return lowerBlock(statement.block, undefined, ctx);
    case 'link':
      return lowerLink(statement.link, undefined, statement.span, ctx);
    case 'unlink':
      return [recordTask(ctx, statement.span, { verb: 'Unlink', name: statement.from, edge: statement.edge, direction: 'write' })];
    case 'delete':
      return [recordTask(ctx, statement.span, { verb: 'Delete', name: statement.name, direction: 'write' })];
    case 'refresh':
      return [recordTask(ctx, statement.span, { verb: 'Refresh', name: statement.name, direction: 'read' })];
    case 'if':
      return lowerIf(statement, ctx);
    case 'await':
      return lowerAwait(statement.await, undefined, ctx);
    case 'combinator':
      return lowerCombinator(statement.combinator, undefined, statement.span, ctx);
    case 'collection':
      return lowerCollection(statement.collection, undefined, statement.span, ctx);
    case 'return':
      return lowerReturn(statement.value, statement.span, ctx);
    case 'error': {
      const before = effectsOf([statement.message], ctx, {});
      const message = templateLabel(statement.message, ctx.index.languageVersion);
      const at = origin(ctx.index, statement.span);
      const end: EndStep = { kind: 'end', end: 'error', name: `Fail: ${message}`, error: message, doc: [at.source], at };
      return [...before, end];
    }
    default:
      return unreachable(statement);
  }
}

/** A right-hand side, bound to `binding` when there is one. */
function lowerValue(value: RValue, binding: string | undefined, span: Span, ctx: Context): Step[] {
  switch (value.kind) {
    case 'construct':
      return lowerCall(constructionAsCall(value.construct), binding, span, ctx);
    case 'call':
      return lowerCall(value.call, binding, span, ctx);
    case 'write':
      return lowerWrite(value.write, binding, ctx);
    case 'match':
      return lowerMatch(value.match, binding, ctx);
    case 'link':
      return lowerLink(value.link, binding, span, ctx);
    case 'extract':
      return lowerExtract(value.extract, binding, ctx);
    case 'extractCall':
      return lowerExtractCall(value.extractCall, binding, ctx);
    case 'block':
      return lowerBlock(value.block, binding, ctx);
    case 'await':
      return lowerAwait(value.await, binding, ctx);
    case 'combinator':
      return lowerCombinator(value.combinator, binding, span, ctx);
    case 'collection':
      return lowerCollection(value.collection, binding, span, ctx);
    case 'closure':
      if (binding !== undefined) ctx.scope.set(binding, { closure: value.closure });
      return [];
    case 'members':
    case 'node':
      fold(binding, ctx, { span, from: [] });
      return [];
    case 'inlineBlock':
      return [unmapped('inline block (a retired form)', span, ctx)];
    case 'callback':
      throw new Error(`line ${span.start.line}: callback(…) reached the renderer; the checker refuses it from 0.13`);
    case 'lazy':
      throw new Error(`line ${span.start.line}: lazy reached the renderer; the checker refuses it from 0.14`);
    case 'expr':
      return lowerExpression(value.expr, binding, span, ctx);
    default:
      return unreachable(value);
  }
}

function lowerExpression(slot: ExprSlot, binding: string | undefined, span: Span, ctx: Context): Step[] {
  const steps = effectsOf([slot], ctx, { at: origin(ctx.index, span), result: binding });
  if (steps.length === 0) fold(binding, ctx, { span, from: originsOf(factsOfSlots([slot], ctx).names, ctx) });
  else produced(binding, steps, ctx);
  return steps;
}

function fold(binding: string | undefined, ctx: Context, value: { span: Span; from: string[] }): void {
  if (binding !== undefined) ctx.scope.set(binding, { folded: sourceOf(ctx.index, value.span), ...fromMember(value.from) });
}

/** `binding` is the result of `steps`: its value came from what they read. */
function produced(binding: string | undefined, steps: Step[], ctx: Context): void {
  const from = readLabels(steps);
  if (binding !== undefined && from.length > 0) ctx.scope.set(binding, { from });
}

/** What read steps read, as each names it: "GitHub Notifications". */
function readLabels(steps: Step[]): string[] {
  const labels = new Set<string>();
  for (const step of steps) {
    if (step.kind !== 'task' || step.look !== 'read') continue;
    for (const touch of step.touches) if (touch.direction === 'read') labels.add(`${touch.system.display} ${touch.what}`);
  }
  return [...labels];
}

/** The reads the values bound to `names` came from, in the order named. */
function originsOf(names: Iterable<string>, ctx: Context): string[] {
  const labels = new Set<string>();
  for (const name of names) for (const label of ctx.scope.get(name)?.from ?? []) labels.add(label);
  return [...labels];
}

const fromMember = (from: string[]): { from?: string[] } => (from.length === 0 ? {} : { from });

interface EffectOptions {
  /** The statement, for a step that IS the statement. */
  at?: Origin;
  /** The name the statement binds: the last read or AI step produces it. */
  result?: string;
}

/** The steps evaluating `slots` draws: one read of the connected systems
 *  their walks reach, a model call per `ai(…)` and per extraction written inside them, and an unmapped marker per
 *  function body written inside them. */
function effectsOf(slots: ExprSlot[], ctx: Context, options: EffectOptions): TaskStep[] {
  const facts = factsOfSlots(slots, ctx);
  const steps: TaskStep[] = [];
  const statement = options.at?.source;
  const at = options.at ?? originOfSlots(ctx.index, slots);
  const reads = ctx.index.analysis.readsWithin(slots.map((slot) => slot.span));
  if (reads.length > 0) {
    const doc = statement !== undefined ? [statement] : slots.map((slot) => oneLine(slot.raw));
    const uses = usesOf(facts.names, ctx);
    steps.push({ ...readTask(reads, [...doc, ...whereLines(uses)], at), ...usesMember(uses) });
  }
  for (const extract of ctx.index.analysis.extractsWithin(slots.map((slot) => slot.span))) {
    steps.push({
      kind: 'task',
      task: 'service',
      look: 'ai',
      name: `Extract ${extract.node === undefined ? 'fields' : extract.node.name} (AI)`,
      doc: ['AI step.', sourceOf(ctx.index, extract.span)],
      touches: [],
      at: origin(ctx.index, extract.span),
      ...extractsOf(extract.node),
    });
  }
  for (const prompt of facts.aiPrompts) {
    steps.push({
      kind: 'task',
      task: 'service',
      look: 'ai',
      name: `AI: ${shorten(prompt, 60)}`,
      doc: [`AI step: ${prompt}`, ...(statement === undefined ? [] : [statement])],
      touches: [],
      ...(at === undefined ? {} : { at }),
    });
  }
  const producer = steps.at(-1);
  if (producer !== undefined && options.result !== undefined) producer.result = options.result;
  for (const closure of facts.blockClosures) {
    ctx.index.warnings.push(`a function body written inside an expression is not drawn: ${shorten(oneLine(closure), 80)}`);
    steps.push({ kind: 'task', task: 'unmapped', look: 'plain', name: 'Unmapped: function inside an expression', doc: [closure], touches: [], ...(at === undefined ? {} : { at }) });
  }
  return steps;
}

/** One task reading every system `reads` reach: "Read Attio People". */
function readTask(reads: Read[], doc: string[], at: Origin | undefined): TaskStep {
  const bySystem = new Map<string, { system: System; paths: string[] }>();
  for (const read of reads) {
    const entry = bySystem.get(read.system.binding) ?? { system: read.system, paths: [] };
    const path = read.edges.join(' › ');
    if (!entry.paths.includes(path)) entry.paths.push(path);
    bySystem.set(read.system.binding, entry);
  }
  const systems = [...bySystem.values()];
  return {
    kind: 'task',
    task: 'service',
    look: 'read',
    name: `Read ${joinWords(systems.map(({ system, paths }) => `${system.display} ${joinWords(paths)}`))}`,
    doc,
    touches: systems.map(({ system, paths }) => ({ system, direction: 'read', what: joinWords(paths) })),
    ...(at === undefined ? {} : { at }),
  };
}

/** The folded assignments a step reads, shown in its documentation. */
function usesOf(names: Iterable<string>, ctx: Context): Use[] {
  const uses: Use[] = [];
  for (const name of names) {
    const binding = ctx.scope.get(name);
    if (binding?.folded !== undefined) uses.push({ name, source: oneLine(binding.folded), ...fromMember(binding.from ?? []) });
  }
  return uses;
}

/** The folded assignments a path's root reads: `xs-[…]->` or `(expr)-[…]->`. */
function usesOfHead(root: PathRoot | undefined, ctx: Context): Use[] {
  if (root === undefined) return [];
  return usesOf(root.kind === 'name' ? [root.name] : factsOfSlots([root.expr], ctx).names, ctx);
}

const whereLines = (uses: Use[]): string[] => uses.map((use) => `where ${use.source}`);

/** A step carries `uses` only when it has some, as the fact sheet leaves out
 *  what a step does not have. */
const usesMember = (uses: Use[]): { uses?: Use[] } => (uses.length === 0 ? {} : { uses });

function factsOfSlots(slots: ExprSlot[], ctx: Context): ExpressionFacts {
  const facts = emptyFacts();
  for (const slot of slots) mergeFacts(facts, factsOfSlot(slot, ctx.index.languageVersion, warner(ctx.index)));
  return facts;
}

// ── Writes and other record operations ──

function lowerWrite(write: WriteExpression, binding: string | undefined, ctx: Context): Step[] {
  const slots = write.fields.map((field) => field.value);
  const before = effectsOf(slots, ctx, {});
  const recorded = ctx.index.analysis.write(write.span);
  const system = recorded?.target === undefined ? undefined : ctx.index.analysis.system(recorded.target.instance);
  const edge = recorded?.parents.at(-1)?.edge;
  const record = recorded?.target?.recordType;
  const at = origin(ctx.index, write.span);
  const uses = usesOf(factsOfSlots(slots, ctx).names, ctx);
  const doc = [at.source, ...whereLines(uses)];
  const what = edge ?? record ?? 'records';
  const sets = setsOf(write);
  const touches: Touch[] = system === undefined ? [] : [{ system, direction: 'write', what }];
  const result = binding === undefined ? {} : { result: binding };
  if (system?.adapter === 'ask') {
    const prompt = write.fields.find((field) => field.name === 'Prompt');
    const asked = prompt === undefined ? what : templateLabel(prompt.value, ctx.index.languageVersion);
    return [...before, { kind: 'task', task: 'user', look: 'write', name: `Ask: ${shorten(asked, 80)}`, ...result, doc, touches, at, sets, ...usesMember(uses) }];
  }
  const where = system === undefined ? '' : `${system.display} `;
  const name = recorded?.action === 'update' ? `Update ${where}${record ?? nameOfTarget(write)}` : `Write ${where}${what}`;
  // A write onto records this run built reaches no system.
  const look = system === undefined ? 'plain' : 'write';
  return [...before, { kind: 'task', task: 'service', look, name, ...result, doc, touches, at, sets, ...usesMember(uses) }];
}

/** The field lines and spreads, in the order written. */
function setsOf(write: WriteExpression): FieldSet[] {
  const lines = write.fields.map((field) => ({
    span: field.span,
    set: {
      field: field.name,
      value: oneLine(field.value.raw),
      mode: field.semantics ?? 'replace',
      ...(field.spread === undefined ? {} : { from: field.spread }),
    } satisfies FieldSet,
  }));
  const spreads = (write.spreads ?? []).map((spread) => ({
    span: spread.span,
    set: { field: `...${spread.source}`, value: spread.source, mode: spread.semantics ?? 'replace', from: spread.source } satisfies FieldSet,
  }));
  return [...lines, ...spreads]
    .sort((a, b) => a.span.start.line - b.span.start.line || a.span.start.col - b.span.start.col)
    .map(({ set }) => set);
}

function nameOfTarget(write: WriteExpression): string {
  const target = write.target;
  if (target.kind !== 'position') return 'record';
  return target.root.kind === 'name' ? target.root.name : oneLine(target.root.expr.raw);
}

function lowerMatch(match: MatchExpression, binding: string | undefined, ctx: Context): Step[] {
  const recorded = ctx.index.analysis.write(match.span);
  const system = recorded?.target === undefined ? undefined : ctx.index.analysis.system(recorded.target.instance);
  const what = recorded?.target?.recordType ?? recorded?.parents.at(-1)?.edge ?? 'record';
  const unique = match.uniqueBy.map((clause) => `unique by ${oneLine(clause.predicate.raw)}`);
  const steps: Step[] = [
    {
      kind: 'task',
      task: 'service',
      look: 'read',
      name: `Find ${system === undefined ? '' : `${system.display} `}${what}`,
      ...(binding === undefined ? {} : { result: binding }),
      doc: [sourceOf(ctx.index, match.span), ...unique],
      touches: system === undefined ? [] : [{ system, direction: 'read', what }],
      at: origin(ctx.index, match.span),
    },
  ];
  produced(binding, steps, ctx);
  return steps;
}

function lowerLink(link: LinkExpression, binding: string | undefined, span: Span, ctx: Context): Step[] {
  return [recordTask(ctx, span, { verb: 'Link', name: link.from, edge: link.edge, direction: 'write', result: binding })];
}

/** A step on a record the run holds: its system is where the analysis says
 *  that record lives. */
function recordTask(
  ctx: Context,
  span: Span,
  op: { verb: string; name: string; edge?: string; direction: Touch['direction']; result?: string },
): TaskStep {
  const address = ctx.index.analysis.addressAt(op.name, span);
  const system = address === undefined ? undefined : ctx.index.analysis.system(address.instance);
  const what = op.edge ?? address?.position ?? op.name;
  return {
    kind: 'task',
    task: 'service',
    look: system === undefined ? 'plain' : op.direction,
    name: `${op.verb} ${system === undefined ? '' : `${system.display} `}${what}`,
    ...(op.result === undefined ? {} : { result: op.result }),
    doc: [sourceOf(ctx.index, span)],
    touches: system === undefined ? [] : [{ system, direction: op.direction, what }],
    at: origin(ctx.index, span),
  };
}

// ── Model calls ──

function lowerExtract(extract: ExtractExpression, binding: string | undefined, ctx: Context): Step[] {
  const analysed = ctx.index.analysis.node('extract', extract.span)?.node;
  const written = extract.stages.flatMap((stage) => stage.children.map((child) => child.name));
  const nodes = analysed === undefined ? written : [analysed.name];
  const doc = [`AI step${extract.tier === undefined ? '' : `, tier ${extract.tier}`}.`, sourceOf(ctx.index, extract.span)];
  return [
    ...effectsOf(extract.from, ctx, {}).filter((step) => step.look !== 'ai'),
    {
      kind: 'task',
      task: 'service',
      look: 'ai',
      name: `Extract ${nodes.length > 0 ? joinWords(nodes) : 'fields'} (AI)`,
      ...(binding === undefined ? {} : { result: binding }),
      doc,
      touches: [],
      at: origin(ctx.index, extract.span),
      ...extractsOf(analysed),
    },
  ];
}

function lowerExtractCall(call: ExtractCallExpression, binding: string | undefined, ctx: Context): Step[] {
  const analysed = ctx.index.analysis.node('extract', call.span)?.node;
  const shape = analysed?.name ?? writtenShape(call);
  const settings = call.config === undefined ? '' : ` Settings: ${oneLine(call.config.raw)}.`;
  const output = call.finds === 'one' ? `one ${shape} or nothing` : `a list of ${shape}`;
  return [
    ...effectsOf([call.content], ctx, {}),
    {
      kind: 'task',
      task: 'service',
      look: 'ai',
      name: `Extract ${call.finds === 'one' ? '' : 'each '}${shape} (AI)`,
      ...(binding === undefined ? {} : { result: binding }),
      doc: [`AI step. Output: ${output}.${settings}`, sourceOf(ctx.index, call.span)],
      touches: [],
      at: origin(ctx.index, call.span),
      ...extractsOf(analysed),
    },
  ];
}

/** The fields an extraction asks the AI for, as the analysis typed them. */
function extractsOf(node: StoryExtractNode | undefined): { extracts?: TaskStep['extracts'] } {
  if (node === undefined) return {};
  return { extracts: node.fields.map((field) => ({ field: field.name, ...(field.type === undefined ? {} : { type: field.type }) })) };
}

function writtenShape(call: ExtractCallExpression): string {
  switch (call.shape.kind) {
    case 'named':
      return call.shape.name;
    case 'inline':
      return call.shape.declaration.name;
    case 'computed':
      return oneLine(call.shape.expr.raw);
    default:
      return unreachable(call.shape);
  }
}

// ── Calls ──

function lowerCall(call: CallStatement, binding: string | undefined, span: Span, ctx: Context): Step[] {
  if (COLLECTION_OPS.has(call.callee.toLowerCase())) {
    const collection = collectionOfCall(call);
    if (collection !== undefined) return lowerCollection(collection, binding, span, ctx);
  }
  const callee = ctx.index.analysis.symbol(call.callee, call.span);
  const local = ctx.scope.get(call.callee)?.closure;
  const movement = callee?.kind === 'movement' || callee?.kind === 'fileImport';
  const declared = movement ? functionNamed(call.callee, ctx.index) : undefined;
  // An imported movement whose file cannot be drawn is still a call.
  const external = callee?.kind === 'plugin' || (movement && (callee.kind === 'fileImport' || ctx.index.imports.has(call.callee)));
  if (declared === undefined && !external && local === undefined) {
    // A built-in (`only`, `count`, `Text.join`): an expression.
    if (call.expression !== undefined) return lowerExpression(call.expression, binding, span, ctx);
    return [unmapped(`a call of \`${call.callee}\``, span, ctx)];
  }
  const { slots, argSteps } = argumentsOf(call, span, ctx);
  const before = [...effectsOf(slots, ctx, {}), ...argSteps];
  const argNames = factsOfSlots(slots, ctx).names;
  // A callee that only reshapes data adds nothing a process reader maps: its
  // result folds into the steps that read it, as an expression's does.
  const folded = (): Step[] => {
    fold(binding, ctx, { span, from: [...new Set([...readLabels(before), ...originsOf(argNames, ctx)])] });
    return before;
  };
  const at = origin(ctx.index, span);
  const uses = usesOf(argNames, ctx);
  const doc = [at.source, ...whereLines(uses)];
  const result = binding === undefined ? {} : { result: binding };
  if (declared !== undefined) {
    const calls = calling(declared, ctx);
    if (onlyReshapes(declared)) return folded();
    ctx.index.drawing.called.add(processKey(declared.file.path, declared.name));
    return [...before, { kind: 'task', task: 'call', look: 'plain', name: call.callee, ...result, doc, touches: [], at, ...calls, ...usesMember(uses) }];
  }
  if (local !== undefined) {
    const scope = closureScope(call.callee, local, doc, at, ctx);
    if (reshapesOnly(scope.flow)) return folded();
    // A box around one call says nothing the call does not.
    const sole = soleStep(scope.flow);
    if (sole?.kind === 'task' && sole.task === 'call') {
      const step = { ...sole, ...(sole.result === undefined ? result : {}) };
      return [...before, ...carryingUses([step], uses)];
    }
    return [...before, { ...scope, ...usesMember(uses) }];
  }
  if (callee?.kind === 'plugin') {
    return [...before, { kind: 'task', task: 'service', look: 'plain', name: `Run plugin ${call.callee}`, ...result, doc, touches: [], at, ...usesMember(uses) }];
  }
  // A function imported from a file the snapshot does not give: its own
  // diagram draws it.
  return [...before, { kind: 'task', task: 'call', look: 'plain', name: call.callee, ...result, doc, touches: [], at, ...usesMember(uses) }];
}

/** `fire Name(…)`: a message throw event the firing run carries straight on
 *  from. The fired function is queued to be drawn as a process of its own,
 *  as a called one is; one the diagram cannot draw leaves the event alone, and
 *  so does a fire of the function it is in (a pool cannot send to itself). */
function lowerFire(statement: FireStatement, ctx: Context): Step[] {
  const { call } = statement;
  const { slots, argSteps } = argumentsOf(call, call.span, ctx);
  const before = [...effectsOf(slots, ctx, {}), ...argSteps];
  // The program text names the function even where the analysis has no node.
  const target = functionNamed(call.callee, ctx.index);
  const ofItself = target !== undefined && processKey(target.file.path, target.name) === ctx.within;
  if (target !== undefined && !ofItself) ctx.index.drawing.calledQueue.push({ ...target, by: 'fire' });
  // The analysis names the fire by its call's span.
  const node = ctx.index.analysis.node('fire', call.span);
  if (node === undefined) return [...before, unmapped(`a fire of \`${call.callee}\`, which the story analysis does not describe`, statement.span, ctx)];
  if (target === undefined && !ctx.index.imports.has(node.callee)) {
    ctx.index.warnings.push(`${lineOf(ctx.index, statement.span)}: fire of \`${node.callee}\`, a function this diagram cannot find; its process is not drawn`);
  }
  const fires = target === undefined || ofItself ? undefined : ctx.index.drawing.processIds.get(processKey(target.file.path, target.name));
  const at = origin(ctx.index, statement.span);
  const uses = usesOf(factsOfSlots(slots, ctx).names, ctx);
  const args = call.args.map((arg, position): FireArgument => {
    const parameter = node.argParams?.[position];
    return { value: argumentText(arg, ctx), ...(parameter === null || parameter === undefined ? {} : { parameter }) };
  });
  const note = fireNote(node.callee, { ofItself });
  const step: FireStep = {
    kind: 'fire',
    name: `Fire ${node.callee}`,
    callee: node.callee,
    ...(fires === undefined ? {} : { fires }),
    message: fireMessage(target?.name ?? node.callee),
    messageKey: fires === undefined ? fireMessage(node.callee) : fireMessageKey(fires),
    note,
    arguments: args,
    doc: [at.source, note, ...whereLines(uses)],
    at,
    ...usesMember(uses),
  };
  return [...before, step];
}

function argumentText(arg: CallArg, ctx: Context): string {
  switch (arg.kind) {
    case 'expr':
      return oneLine(arg.expr.raw);
    case 'call':
      return oneLine(sourceOf(ctx.index, arg.call.span));
    case 'write':
      return oneLine(sourceOf(ctx.index, arg.write.span));
    case 'closure':
      return oneLine(sourceOf(ctx.index, arg.closure.span));
    case 'node':
      return 'a node written in place';
    case 'type':
      return 'a type';
    default:
      return unreachable(arg);
  }
}

/** What a call's arguments hold: the expressions to fold into the steps that
 *  use them, and the steps drawn for the arguments that are calls or writes. */
function argumentsOf(call: CallStatement, span: Span, ctx: Context): { slots: ExprSlot[]; argSteps: Step[] } {
  const slots: ExprSlot[] = [];
  const argSteps: Step[] = [];
  for (const arg of call.args) {
    switch (arg.kind) {
      case 'expr':
        slots.push(arg.expr);
        break;
      case 'call':
        argSteps.push(...lowerCall(arg.call, undefined, span, ctx));
        break;
      case 'write':
        argSteps.push(...lowerWrite(arg.write, undefined, ctx));
        break;
      case 'node':
      case 'type':
        break;
      case 'closure':
        argSteps.push(unmapped('function passed to a call', arg.closure.span, ctx));
        break;
      default:
        unreachable(arg);
    }
  }
  return { slots, argSteps };
}

/** The function `name` calls from `index`'s file: one declared there, or one
 *  it imports from a file that can be drawn. */
function functionNamed(name: string, index: ProgramIndex): { file: ProgramIndex; name: string } | undefined {
  if (index.functions.has(name)) return { file: index, name };
  const imported = index.imports.get(name);
  if (imported === undefined) return undefined;
  const file = fileIndex(imported.path, index.drawing);
  return 'why' in file || !file.functions.has(imported.name) ? undefined : { file, name: imported.name };
}

/** Whether calling `callee` only reshapes data. A function reached by its own
 *  call, directly or in turn, is still being lowered: nothing yet says it only
 *  reshapes, so that call is drawn. */
function onlyReshapes(callee: { file: ProgramIndex; name: string }): boolean {
  const fn = callee.file.functions.get(callee.name);
  if (fn === undefined) return false;
  const body = bodyOf({ file: callee.file, fn });
  return body !== 'lowering' && reshapesOnly(body);
}

/** A call activity's link to the callee's process, which is queued to be
 *  drawn. Queued before its body is lowered, so processes are drawn in the
 *  order they are first called, ahead of the functions they call in turn. */
function calling(callee: { file: ProgramIndex; name: string }, ctx: Context): { calls?: string } {
  ctx.index.drawing.calledQueue.push({ ...callee, by: 'call' });
  const calls = ctx.index.drawing.processIds.get(processKey(callee.file.path, callee.name));
  return calls === undefined ? {} : { calls };
}

function closureScope(name: string, closure: ClosureExpression, doc: string[], at: Origin, ctx: Context): ScopeStep {
  const flow = closed(lowerBody(closure.body, { ...ctx, scope: new Map(ctx.scope), returns: 'none' }), 'Done');
  return { kind: 'scope', name, doc, touches: [], flow, at };
}

/** `map(xs, (x) => { … })` written as a call: its source, function and
 *  settings, as the collection form holds them. The source is the first
 *  value argument whatever its form (`coalesce(walk, [])` is a call), so the
 *  settings record after it is never taken for it. */
function collectionOfCall(call: CallStatement): CollectionOpExpression | undefined {
  const op = call.callee.toLowerCase();
  if (!isCollectionOp(op)) return undefined;
  let fn: ArmExpression | undefined;
  const values: CallArg[] = [];
  for (const arg of call.args) {
    if (arg.kind === 'closure') fn = { kind: 'closure', closure: arg.closure, span: arg.closure.span };
    else if (arg.kind !== 'type') values.push(arg);
  }
  const [first, ...rest] = values;
  const source = first === undefined ? undefined : slotOfArgument(first);
  if (source === undefined || fn === undefined) return undefined;
  const config = rest.map(slotOfArgument).find((slot) => slot?.raw.trim().startsWith('{') === true);
  return { op, source, fn, ...(config === undefined ? {} : { config }), span: call.span };
}

/** An argument read as one expression: a positional call of a built-in
 *  carries that reading; a node or a write has none. */
function slotOfArgument(arg: CallArg): ExprSlot | undefined {
  switch (arg.kind) {
    case 'expr':
      return arg.expr;
    case 'call':
      return arg.call.expression;
    case 'write':
    case 'node':
    case 'closure':
    case 'type':
      return undefined;
    default:
      return unreachable(arg);
  }
}

function isCollectionOp(op: string): op is CollectionOpExpression['op'] {
  return COLLECTION_OPS.has(op);
}

// ── Collections, traversal blocks ──

function lowerBlock(block: TraversalBlock, binding: string | undefined, ctx: Context): Step[] {
  const walk = ctx.index.analysis.walkAt(block.head.span);
  const read = walk === undefined ? undefined : ctx.index.analysis.readOf(walk);
  const edges = walk === undefined ? [] : edgesOf(walk.steps);
  const aliases = walk === undefined ? [] : aliasesOf(walk.steps);
  const head = headText(block);
  const what = read === undefined ? edges.join(' › ') || head : `${read.system.display} ${read.landing ?? edges.join(' › ')}`;
  const flow = closed(lowerBody(block.body, { ...ctx, scope: new Map(ctx.scope), returns: 'none' }), 'Done');
  const before = block.head.root?.kind === 'expression' ? effectsOf([block.head.root.expr], ctx, {}) : [];
  const uses = usesOfHead(block.head.root, ctx);
  if (reshapesOnly(flow)) {
    // The read is the work; the loop over its records only builds the value.
    if (read === undefined) {
      fold(binding, ctx, { span: block.span, from: originsOf(uses.map((use) => use.name), ctx) });
      return before;
    }
    const step: TaskStep = { ...readTask([read], [oneLine(head)], origin(ctx.index, block.span)), ...(binding === undefined ? {} : { result: binding }) };
    produced(binding, [step], ctx);
    return [...before, step];
  }
  return [
    ...before,
    {
      kind: 'scope',
      name: `For each ${what}`,
      ...(binding === undefined ? {} : { result: binding }),
      doc: [
        `Runs once per record of ${head}${aliases.length > 0 ? `, each held as ${joinWords(aliases)}` : ''}.`,
        ...(binding === undefined ? [] : [`Each run's return is collected into ${binding}.`]),
        ...whereLines(uses),
      ],
      touches: read === undefined ? [] : [{ system: read.system, direction: 'read', what: edges.join(' › ') }],
      repeat: { sequential: true },
      flow,
      at: origin(ctx.index, block.span),
      ...usesMember(uses),
    },
  ];
}

function headText(block: TraversalBlock): string {
  const root = block.head.root;
  if (root === undefined) return block.head.hopsRaw;
  return oneLine(`${root.kind === 'name' ? root.name : root.expr.raw}${block.head.hopsRaw}`);
}

interface CollectionSettings {
  concurrency?: number;
  onError?: string;
}

function lowerCollection(collection: CollectionOpExpression, binding: string | undefined, span: Span, ctx: Context): Step[] {
  const before = effectsOf([collection.source], ctx, {});
  const sourceNames = factsOfSlots([collection.source], ctx).names;
  const sourceName = oneLine(collection.source.raw);
  const settings = settingsOf(collection.config, ctx);
  const fn = collection.fn;
  let flow: Flow;
  let member: string | undefined;
  if (fn.kind === 'closure') {
    const param = fn.closure.params[0];
    if (param !== undefined) {
      const address = ctx.index.analysis.addressAt(param.name, fn.closure.span);
      const system = address === undefined ? undefined : ctx.index.analysis.system(address.instance);
      if (system !== undefined) member = `${system.display} ${address?.position ?? sourceName}`;
    }
    flow = lowerBody(fn.closure.body, { ...ctx, scope: new Map(ctx.scope), returns: 'none' });
  } else {
    flow = lowerArmRef(fn.name, fn.span, { ...ctx, scope: new Map(ctx.scope) });
  }
  if (flow.length === 0 || reshapesOnly(flow)) {
    // The source's read is the work the reader needs; the loop only builds a
    // value from it, so the read carries the loop's result, unless that step
    // already names a result of its own.
    const producer = before.at(-1);
    const carried = producer !== undefined && producer.result === undefined && binding !== undefined;
    if (carried) producer.result = binding;
    fold(binding, ctx, { span, from: carried ? readLabels(before) : originsOf(sourceNames, ctx) });
    return before;
  }
  const uses = usesOf(sourceNames, ctx);
  const failure = failureOf(settings);
  if (collection.op === 'map' && failure !== undefined && isOneItemList(collection.source, ctx)) {
    return [...before, ...lowerOnce(flow, failure, { binding, span, uses }, ctx)];
  }
  const verb = collection.op === 'map' ? 'For each' : `${capitalise(collection.op)} each`;
  const notes: string[] = [];
  if (settings.concurrency !== undefined && settings.concurrency > 1) notes.push(`up to ${settings.concurrency} at once`);
  if (settings.onError === 'warn') notes.push('failures skipped');
  const doc = [
    `${collection.op}(${sourceName}, …): runs once per member${binding === undefined ? '' : `, collected into ${binding}`}.`,
    settings.concurrency === undefined
      ? 'No concurrency setting: members run one at a time.'
      : `Concurrency limit ${settings.concurrency} (BPMN cannot express the limit; it is noted here).`,
    ...(settings.onError === undefined ? [] : [`onError: "${settings.onError}": a failing member is reported and the others carry on.`]),
    sourceOf(ctx.index, span),
    ...whereLines(uses),
  ];
  return [
    ...before,
    {
      kind: 'scope',
      name: `${verb} ${member ?? sourceName}${notes.length > 0 ? ` (${notes.join(', ')})` : ''}`,
      ...(binding === undefined ? {} : { result: binding }),
      doc,
      touches: [],
      repeat: { sequential: !(settings.concurrency !== undefined && settings.concurrency > 1) },
      flow: closed(flow, 'Done'),
      at: origin(ctx.index, span),
      ...usesMember(uses),
    },
  ];
}

/** `[x]`: a list written with one member, not spread from another list. */
function isOneItemList(slot: ExprSlot, ctx: Context): boolean {
  let tree: MExpr;
  try {
    tree = treeOfSlot(slot, ctx.index.languageVersion);
  } catch {
    // The source's facts have already said it cannot be read.
    return false;
  }
  return tree.kind === 'list' && tree.elements.length === 1 && tree.elements[0]?.kind !== 'spread';
}

/** What a failure inside a one-item map does: `error`, the default, fails
 *  the run as any step's failure would. */
type Failure = 'fails' | 'warns' | 'ignored';

/** A setting the diagram cannot name keeps the map's loop. */
function failureOf(settings: CollectionSettings): Failure | undefined {
  switch (settings.onError) {
    case undefined:
    case 'error':
      return 'fails';
    case 'warn':
      return 'warns';
    case 'ignore':
      return 'ignored';
    default:
      return undefined;
  }
}

/** How a one-item map that does not fail the run is named: the suffix on its
 *  one step, or the name and note of its box. */
function guardOf(failure: Failure): { suffix: string; box: string; note: string } | undefined {
  switch (failure) {
    case 'fails':
      return undefined;
    case 'warns':
      return { suffix: ' (failure only warns)', box: 'Failure only warns', note: 'onError: "warn": a failure is reported and the run carries on.' };
    case 'ignored':
      return { suffix: ' (failure ignored)', box: 'Failure ignored', note: 'onError: "ignore": a failure is dropped and the run carries on.' };
    default:
      return unreachable(failure);
  }
}

/** A map over a one-item list: authors write `map([x], (y) => { … }, {
 *  onError: 'warn' })` to mean "do this once, and do not fail on it", so it
 *  is drawn without a loop. One step stands alone, named for its guard.
 *  Several sit in a box that does not repeat when a failure does not fail
 *  the run, the box being where the failure stops; when it does fail the run
 *  they run inline, as they would outside a map, unless a `return` inside
 *  them would then end the caller. */
function lowerOnce(flow: Flow, failure: Failure, map: { binding: string | undefined; span: Span; uses: Use[] }, ctx: Context): Step[] {
  const { binding } = map;
  const guard = guardOf(failure);
  const sole = soleStep(flow);
  const alone = sole === undefined ? undefined : standalone(sole, guard?.suffix ?? '', binding);
  if (alone !== undefined) {
    produced(binding, [alone], ctx);
    return carryingUses([alone], map.uses);
  }
  const body = beforeClosingEnd(flow);
  if (guard === undefined && !containsReturn(body)) {
    produced(binding, body, ctx);
    return carryingUses(body, map.uses);
  }
  return [
    {
      kind: 'scope',
      name: guard?.box ?? 'Run once',
      ...(binding === undefined ? {} : { result: binding }),
      doc: [...(guard === undefined ? [] : [guard.note]), sourceOf(ctx.index, map.span), ...whereLines(map.uses)],
      touches: [],
      flow: closed(flow, 'Done'),
      at: origin(ctx.index, map.span),
      ...usesMember(map.uses),
    },
  ];
}

/** Steps drawn in place of the box around them, with the values the box
 *  used: the box's parameter is never a folded value itself, so only the box
 *  could say where its argument came from. The first step that lists values
 *  takes those it does not already list, with their `where` lines. */
function carryingUses(flow: Flow, uses: Use[]): Flow {
  const carrier = flow.findIndex(listsUses);
  const step = flow[carrier];
  if (step === undefined || uses.length === 0) return flow;
  const carried = [...flow];
  carried[carrier] = withUses(step, uses);
  return carried;
}

function listsUses(step: Step): boolean {
  switch (step.kind) {
    case 'task':
    case 'wait':
    case 'scope':
    case 'choice':
    case 'fire':
      return true;
    case 'end':
    case 'all':
    case 'firstEvent':
      return false;
    default:
      return unreachable(step);
  }
}

function withUses(step: Step, uses: Use[]): Step {
  switch (step.kind) {
    case 'task':
    case 'wait':
    case 'scope':
    case 'choice':
    case 'fire': {
      const own = step.uses ?? [];
      const added = uses.filter((use) => !own.some((listed) => listed.name === use.name));
      if (added.length === 0) return step;
      return { ...step, doc: [...step.doc, ...whereLines(added)], uses: [...own, ...added] };
    }
    case 'end':
    case 'all':
    case 'firstEvent':
      return step;
    default:
      return unreachable(step);
  }
}

/** A one-item map's one step, drawn in the map's place; its facts stay its
 *  own statement's. An end alone would end the caller, and a branch has no
 *  name to carry the guard, so those are drawn as a body of several steps. */
function standalone(step: Step, suffix: string, binding: string | undefined): Step | undefined {
  switch (step.kind) {
    case 'task':
    case 'wait':
    case 'scope':
      return {
        ...step,
        name: `${step.name}${suffix}`,
        ...(step.result === undefined && binding !== undefined ? { result: binding } : {}),
      };
    case 'end':
    case 'choice':
    case 'all':
    case 'firstEvent':
    case 'fire':
      return undefined;
    default:
      return unreachable(step);
  }
}

/** The settings record's `concurrency` and `onError`, where written as
 *  literals. */
function settingsOf(slot: ExprSlot | undefined, ctx: Context): CollectionSettings {
  if (slot === undefined) return {};
  try {
    const tree = treeOfSlot(slot, ctx.index.languageVersion);
    if (tree.kind !== 'map') return {};
    const settings: CollectionSettings = {};
    for (const member of tree.entries) {
      if ('kind' in member) continue;
      if (member.key.text === 'concurrency' && member.value.kind === 'literal' && typeof member.value.value === 'number') {
        settings.concurrency = member.value.value;
      }
      if (member.key.text === 'onError' && member.value.kind === 'string') {
        settings.onError = member.value.parts.filter((part): part is string => typeof part === 'string').join('');
      }
    }
    return settings;
  } catch {
    ctx.index.warnings.push(`could not read the settings \`${oneLine(slot.raw)}\``);
    return {};
  }
}

// ── Branching ──

function lowerIf(statement: IfStatement, ctx: Context): Step[] {
  const conditions = statement.arms.map((arm) => arm.condition);
  const before = effectsOf(conditions, ctx, {});
  const branch = (body: Statement[]): Flow => lowerBody(body, { ...ctx, scope: new Map(ctx.scope) });
  const uses = usesOf(factsOfSlots(conditions, ctx).names, ctx);
  return [
    ...before,
    {
      kind: 'choice',
      arms: statement.arms.map((arm) => ({
        condition: oneLine(arm.condition.raw),
        label: shorten(conditionLabel(arm.condition, ctx.index.languageVersion), 80),
        flow: branch(arm.body),
      })),
      ...(statement.elseArm === undefined ? {} : { otherwise: branch(statement.elseArm.body) }),
      doc: whereLines(uses),
      ...(conditions[0] === undefined ? {} : { at: origin(ctx.index, conditions[0].span) }),
      ...usesMember(uses),
    },
  ];
}

function lowerReturn(value: RValue, span: Span, ctx: Context): Step[] {
  const text = value.kind === 'expr' ? oneLine(value.expr.raw) : undefined;
  const before = value.kind === 'expr' ? effectsOf([value.expr], ctx, {}) : lowerValue(value, undefined, span, ctx);
  const end: EndStep = {
    kind: 'end',
    end: ctx.returns,
    name: text === undefined || text.length > 30 || text.includes('${') ? 'Return' : `Return ${text}`,
    doc: [sourceOf(ctx.index, span)],
    at: origin(ctx.index, span),
  };
  return [...before, end];
}

// ── Waits ──

function lowerAwait(expression: AwaitExpression, binding: string | undefined, ctx: Context): Step[] {
  const source = expression.source;
  const at = origin(ctx.index, expression.span);
  const doc = [at.source];
  const result = { ...(binding === undefined ? {} : { result: binding }), at };
  switch (source.kind) {
    case 'traversal': {
      const awaited = ctx.index.analysis.node('await', expression.span)?.source;
      const walk = ctx.index.analysis.walkAt(source.head.span);
      const read = walk === undefined ? undefined : ctx.index.analysis.readOf(walk);
      const edges = walk === undefined ? [] : edgesOf(walk.steps);
      const root = (awaited?.kind === 'traversal' ? awaited.root : undefined) ?? walk?.root ?? oneLine(source.head.hopsRaw);
      const edge = (awaited?.kind === 'traversal' ? awaited.edge : undefined) ?? edges.at(-1) ?? 'arrival';
      const uses = usesOfHead(source.head.root, ctx);
      const wait: WaitStep = {
        kind: 'wait',
        trigger: { kind: 'message', message: `${root} ${edge}` },
        name: `Wait for ${source.arrivalsOnly === true ? 'new ' : ''}${edge} on ${root}`,
        ...result,
        doc: [...doc, ...whereLines(uses)],
        touches: read === undefined ? [] : [{ system: read.system, direction: 'read', what: edge }],
        ...usesMember(uses),
      };
      return [wait];
    }
    case 'sleep':
      return [
        {
          kind: 'wait',
          trigger: { kind: 'timer', isoDuration: isoDuration(source.duration.raw) },
          name: `Wait ${describeDuration(source.duration.raw)}`,
          ...result,
          doc,
          touches: [],
        },
      ];
    case 'until': {
      const condition = source.condition;
      let written: ExprSlot | undefined;
      let spans: Span[];
      if (condition.kind === 'expr') {
        written = condition.expr;
        spans = [condition.expr.span];
      } else {
        const last = [...condition.closure.body].reverse().find((s) => s.kind === 'return');
        written = last?.kind === 'return' && last.value.kind === 'expr' ? last.value.expr : undefined;
        spans = [condition.closure.span];
      }
      const text = written === undefined ? 'the condition holds' : oneLine(written.raw);
      const label = written === undefined ? text : conditionLabel(written, ctx.index.languageVersion);
      const every = source.every === undefined ? 'every 1 hour (the default)' : `every ${describeDuration(source.every.raw)}`;
      const reads = ctx.index.analysis.readsWithin(spans).map((read) => `${read.system.display} ${read.edges.join(' › ')}`);
      const uses = written === undefined ? [] : usesOf(factsOfSlots([written], ctx).names, ctx);
      return [
        {
          kind: 'wait',
          trigger: { kind: 'condition', condition: text },
          name: `Wait until ${shorten(label, 60)}`,
          ...result,
          doc: [...doc, `Re-checked ${every}.`, ...(reads.length > 0 ? [`Each check reads ${joinWords([...new Set(reads)])}.`] : []), ...whereLines(uses)],
          touches: [],
          ...usesMember(uses),
        },
      ];
    }
    case 'combinator':
      return lowerCombinator(source.combinator, binding, expression.span, ctx);
    default:
      return unreachable(source);
  }
}

// ── race / all ──

function lowerCombinator(combinator: CombinatorExpression, binding: string | undefined, span: Span, ctx: Context): Step[] {
  if (binding !== undefined) ctx.scope.delete(binding);
  if (combinator.arms.kind === 'dynamic') return [unmapped(`${combinator.kind} over arms built at run time`, span, ctx)];
  const at = origin(ctx.index, span);
  const doc = [at.source];
  const arms = writtenArms(combinator.arms);
  switch (combinator.kind) {
    case 'race':
      return [{ ...lowerRace(arms, doc, ctx), at }];
    case 'all':
    case 'parallel': {
      const settings = settingsOf(combinator.settings, ctx);
      if (settings.concurrency !== undefined) doc.push(`Concurrency limit ${settings.concurrency} (BPMN cannot express the limit; it is noted here).`);
      return [{ kind: 'all', arms: arms.map((arm, position) => allArm(arm, position, ctx)), doc, at }];
    }
    default:
      return unreachable(combinator.kind);
  }
}

function lowerArm(arm: ArmExpression, ctx: Context): Flow {
  if (arm.kind === 'closure') return lowerBody(arm.closure.body, { ...ctx, scope: new Map(ctx.scope) });
  return lowerArmRef(arm.name, arm.span, ctx);
}

/** A function named where a function is expected: a declared function is a
 *  call activity; a closure bound earlier is its body. */
function lowerArmRef(name: string, span: Span, ctx: Context): Flow {
  const closure = ctx.scope.get(name)?.closure;
  if (closure !== undefined) return lowerBody(closure.body, { ...ctx, scope: new Map(ctx.scope) });
  const declared = functionNamed(name, ctx.index);
  if (declared !== undefined) {
    const calls = calling(declared, ctx);
    if (onlyReshapes(declared)) return [];
    const at = origin(ctx.index, span);
    return [{ kind: 'task', task: 'call', look: 'plain', name, doc: [at.source], touches: [], at, ...calls }];
  }
  return [unmapped(`function value \`${name}\``, span, ctx)];
}

/** An `all` arm. Its last `return` is just the arm finishing; an earlier one
 *  ends the arm early, which BPMN can only say inside a subprocess (a bare
 *  end event in a parallel branch would starve the join). */
function allArm(arm: ArmExpression, position: number, ctx: Context): Flow {
  const flow = lowerArm(arm, { ...ctx, returns: 'none' });
  const last = flow.at(-1);
  if (last?.kind === 'end' && last.end === 'none') flow.pop();
  if (!containsReturn(flow)) return flow;
  return [{ kind: 'scope', name: `Arm ${position + 1}`, doc: ['An arm of all(…) that can return early.'], touches: [], flow: closed(flow, 'Done') }];
}

function containsReturn(flow: Flow): boolean {
  return flow.some((step) => {
    switch (step.kind) {
      case 'end':
        return step.end === 'none';
      case 'choice':
        return step.arms.some((arm) => containsReturn(arm.flow)) || (step.otherwise !== undefined && containsReturn(step.otherwise));
      case 'all':
        return step.arms.some(containsReturn);
      case 'task':
      case 'wait':
      case 'firstEvent':
      case 'scope':
      case 'fire':
        return false;
      default:
        return unreachable(step);
    }
  });
}

function lowerRace(arms: ArmExpression[], doc: string[], ctx: Context): FirstEventStep | ScopeStep {
  const flows = arms.map((arm) => lowerArm(arm, { ...ctx, returns: 'terminate' }));
  const waits = flows.map(singleWait);
  const ties = 'Ties: when arms settle in the same moment listen-fire lands every one; BPMN takes one.';
  if (waits.every((wait) => wait !== undefined)) {
    return { kind: 'firstEvent', arms: waits.flatMap((wait) => (wait === undefined ? [] : [wait])), doc: [...doc, ties] };
  }
  const closedArms = flows.map((flow): Flow => (flowEnds(flow) ? flow : [...flow, { kind: 'end', end: 'terminate', name: 'Finished first', doc: [] }]));
  return {
    kind: 'scope',
    name: 'Race: first to finish wins',
    doc: [...doc, 'Every arm starts at once; the first to reach a terminate end event ends the race and stops the rest.', ties],
    touches: [],
    flow: [{ kind: 'all', arms: closedArms, doc: [] }],
  };
}

/** An arm that is one wait and then, at most, a plain return. */
function singleWait(flow: Flow): { wait: WaitStep; result?: string } | undefined {
  const [first, second, ...rest] = flow;
  if (first?.kind !== 'wait' || rest.length > 0) return undefined;
  if (second === undefined) return { wait: first };
  if (second.kind === 'end' && second.end === 'terminate') {
    return second.name === 'Return' ? { wait: first } : { wait: first, result: second.name.replace(/^Return /, '') };
  }
  return undefined;
}

// ── Helpers ──

function closed(flow: Flow, name: string): Flow {
  return flowEnds(flow) ? flow : [...flow, { kind: 'end', end: 'none', name, doc: [] }];
}

function unmapped(what: string, span: Span, ctx: Context): TaskStep {
  ctx.index.warnings.push(`${lineOf(ctx.index, span)}: no BPMN mapping yet for ${what}; drawn as an "Unmapped" task`);
  const at = origin(ctx.index, span);
  return { kind: 'task', task: 'unmapped', look: 'plain', name: `Unmapped: ${what}`, doc: [at.source], touches: [], at };
}

function warner(index: ProgramIndex): (message: string) => void {
  return (message) => index.warnings.push(message);
}

function origin(index: ProgramIndex, span: Span): Origin {
  return { lines: { start: span.start.line, end: span.end.line }, source: sourceOf(index, span), ...fileOf(index) };
}

/** Steps drawn from expressions inside a statement: where those expressions
 *  were written. */
function originOfSlots(index: ProgramIndex, slots: ExprSlot[]): Origin | undefined {
  const first = slots[0];
  const last = slots.at(-1);
  if (first === undefined || last === undefined) return undefined;
  return { lines: { start: first.span.start.line, end: last.span.end.line }, source: slots.map((slot) => oneLine(slot.raw)).join('\n'), ...fileOf(index) };
}

const fileOf = (index: ProgramIndex): { file?: string } => (index.path === undefined ? {} : { file: index.path });

/** Where a warning points: a line of an imported file names the file. */
function lineOf(index: ProgramIndex, span: Span): string {
  return `${index.path === undefined ? '' : `${index.path} `}line ${span.start.line}`;
}

/** The source text a span covers. */
function sourceOf(index: ProgramIndex, span: Span): string {
  const { start, end } = span;
  if (start.line === end.line) return (index.source[start.line - 1] ?? '').slice(start.col - 1, end.col - 1).trimEnd();
  const lines = [(index.source[start.line - 1] ?? '').slice(start.col - 1)];
  for (let line = start.line + 1; line < end.line; line++) lines.push(index.source[line - 1] ?? '');
  lines.push((index.source[end.line - 1] ?? '').slice(0, end.col - 1));
  return lines.join('\n').trimEnd();
}

function capitalise(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function slug(name: string): string {
  return name.replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '') || 'function';
}
